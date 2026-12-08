/**
 * 克制版群发引擎：单飞、走 dispatchSendText 门闸，不与普通队列混池。
 * 支持媒体：按 campaign.media + mediaMode 分配，走 sendImageMessage/sendFileMessage
 * （Baileys 与 Android Bridge 双通道）。
 */
import { useEffect, useRef } from "react";
import { dispatchSendText, normalizeChannelId } from "@/channels";
import { flushPersist, useAppStore } from "@/store/appStore";
import type { AppState } from "@/store/appStore";
import type { BroadcastCampaign, BroadcastItem } from "@/types/broadcast";
import { readMediaCache } from "@/lib/mediaCache";
import { sendImageMessage } from "../chat/sendImageMessage";
import { sendFileMessage } from "../chat/sendFileMessage";
import { openAndroidMediaShare as openAndroidMediaShareAction } from "../chat/openAndroidMediaShare";
import { canBatchSendWithAccount, isWaAccountConnected } from "@/lib/accountConnection";
import { decodeBroadcastMediaBlob } from "@/lib/broadcastMediaDecode";
import { indexTrackedMessages } from "@/lib/messageLookupIndex";
import { isDeliveryUncertain } from "@/store/outgoingRetry";
import { gatedMediaSend, MediaGateBlockedError } from "@/channels/mediaGate";
import { baileysSendVoice } from "@/lib/baileys";
import { broadcastCoolingAccounts, nextBatchTask, recipientKey } from "@/lib/scheduledPlans";
import { firstContactHistory } from "@/lib/aiOutreachAllocation";
import { isAppLockActive } from "@/lib/appLockRuntime";
import { broadcastItemMedia, campaignHasMedia, confirmedBroadcastMessage } from "@/lib/broadcastCampaign";
import { translateCurrent } from "@/i18n";
import { alternateSendAccounts } from "@/lib/alternateSendAccounts";
import { globalSendReadyAt } from "@/channels/rateLimit";
import { findAccountPrivateChat } from "@/store/chatDuplicateMerge";
import { isComposerTypingBusy, isVoiceRecordingActive } from "@/lib/composerActivity";

type CampaignSendResult = {
  ok: boolean;
  status?: string;
  message?: string;
  error?: string;
  deliveryUncertain?: boolean;
  deviceId?: string;
  retryAfterMs?: number;
  raw?: unknown;
};

/** 媒体与文本共用任务状态检查及“结果未知”处理。 */
async function sendBroadcastMedia(opts: {
  state: AppState;
  campaign: BroadcastCampaign;
  item: BroadcastItem;
  channelId: string;
  chatId: string;
  canSend: () => boolean;
}): Promise<CampaignSendResult> {
  const { state, campaign, item, channelId, chatId } = opts;
  const accountId = item.accountId || campaign.accountId;
  const media = broadcastItemMedia(campaign, item);
  if (!media.length) return { ok: false, message: "战役没有媒体" };
  const isBaileys = normalizeChannelId(channelId) === "baileys";

  let picked = media[0];
  if (media.length > 1) {
    if (campaign.mediaMode === "random") {
      picked = media[Math.floor(Math.random() * media.length)];
    } else if (campaign.mediaMode === "roundrobin") {
      const idx = campaign.items.findIndex((i) => i.id === item.id);
      picked = media[Math.max(0, idx) % media.length];
    }
  }
  if (!picked) return { ok: false, message: "媒体选择失败" };

  const dataUrl = await readMediaCache(picked.id);
  if (!dataUrl) return { ok: false, message: "媒体缓存已失效，请重建战役" };
  let file: File;
  try {
    const blob = decodeBroadcastMediaBlob(
      picked.id,
      dataUrl,
      picked.mime,
      14 * 1024 * 1024
    );
    file = new File([blob], picked.fileName || "broadcast-media", {
      type: picked.mime || "application/octet-stream",
    });
  } catch {
    return { ok: false, message: "读取媒体失败" };
  }

  const deps = {
    requiredMinGapSec: Math.max(20, campaign.extraGapSec || 20),
    persistBeforeSend: () => flushPersist(() => useAppStore.getState()),
    canSend: opts.canSend,
    sending: false,
    stickToBottom: () => {},
    resolveRecipient: () => ({
      contact: { id: state.chats.find(chat => chat.id === chatId)?.contactId || item.contactId },
      recipient: item.phoneE164,
    }),
    // 广播逐条不弹 toast（进度面板可见），失败靠 item.error 记录
    pushToast: () => {},
    isBaileys,
    chatConnected: isBaileys
      ? isWaAccountConnected(
          state.settings.waAccounts,
          accountId,
          state.settings.liveBaileysAccountId,
          state.baileysUi.connection
        )
      : state.bridge.connected,
    setBaileysLoginOpen: state.setBaileysLoginOpen,
    setSending: () => {},
    toStickerDataUrl: async () => "",
    getDraftReply: () => "",
    setDraftReply: () => {},
    enqueueOutgoingMessage: (input: Parameters<AppState["enqueueOutgoingMessage"]>[0]) => {
      const latest=useAppStore.getState();
      const previousId=latest.broadcastCampaigns.find(c=>c.id===campaign.id)?.items.find(i=>i.id===item.id)?.messageId;
      if (previousId && confirmedBroadcastMessage(campaign,{...item,messageId:previousId},latest.messages.find(m=>m.id===previousId))) return null;
      if(previousId&&latest.messages.some(m=>m.id===previousId&&m.systemKind==="broadcast_campaign"&&!isDeliveryUncertain(m)&&!["sent","server","delivered","read","played"].includes(m.deliveryStatus||""))){
        latest.updateMessageDelivery(previousId,{deliveryStatus:"pending",lastError:undefined,deliveryUncertain:false,waSendRejected:undefined,waMessageId:undefined,waKey:undefined});return previousId;
      }
      const id = state.enqueueOutgoingMessage({ ...input, systemKind: "broadcast_campaign" });
      if (id) state.patchBroadcastItem(campaign.id, item.id, { messageId: id });
      return id;
    },
    chatId,
    patchMessage: state.patchMessage,
    updateMessageDelivery: state.updateMessageDelivery,
    channelId: normalizeChannelId(channelId),
    selectedPhoneId: state.selectedPhoneId,
    chatAccountId: accountId,
    openAndroidMediaShare: (
      f: File,
      d: string,
      caption: string,
      phoneE164: string
    ) =>
      openAndroidMediaShareAction({
        file: f,
        dataUrl: d,
        caption,
        phoneE164,
        selectedPhoneId: state.selectedPhoneId,
      }),
  };

  const caption = item.bodyRendered || undefined;
  let voiceMessageId: string | null = null;
  try {
    let ok: boolean;
    if (picked.kind === "audio" && picked.voiceNote) {
      if (!isBaileys || caption?.trim()) return { ok: false, message: "语音条需使用 WhatsApp 通道且不能附带文字" };
      voiceMessageId = deps.enqueueOutgoingMessage({ body: "[语音]", chatId, contactId: item.contactId,
        phoneE164: item.phoneE164, channelId: normalizeChannelId(channelId), accountId,
        deviceId: state.selectedPhoneId, deliveryStatus: "pending" });
      if (!voiceMessageId) return { ok: false, message: "无法创建语音消息" };
      state.patchMessage(voiceMessageId, { mediaType: "audio", mediaUrl: dataUrl, mediaMime: picked.mime,
        mediaPtt: true, mediaFileName: picked.fileName });
      await deps.persistBeforeSend();
      const raw = await gatedMediaSend({ phoneE164: item.phoneE164, accountId },
        () => baileysSendVoice(item.phoneE164, dataUrl, { mimetype: picked.mime, ptt: true, accountId }),
        opts.canSend, deps.requiredMinGapSec);
      state.updateMessageDelivery(voiceMessageId, { deliveryStatus: "server", waMessageId: raw?.id, lastError: undefined,
        ...(raw.id && raw.jid ? { waKey: { id: raw.id, remoteJid: raw.jid, fromMe: true } } : {}) });
      ok = true;
    } else {
      ok = picked.kind === "image"
        ? await sendImageMessage(file, false, caption, deps)
        : await sendFileMessage(file, caption, deps);
    }
    const latest = useAppStore.getState();
    const messageId = latest.broadcastCampaigns.find(c => c.id === campaign.id)?.items.find(i => i.id === item.id)?.messageId;
    const message = latest.messages.find(m => m.id === messageId);
    if (ok) return { ok: true, status: message?.deliveryStatus === "local" ? "local" : "sent" };
    return { ok: false, message: message?.lastError || "媒体发送失败",
      error: message && isDeliveryUncertain(message) ? "baileys_delivery_unknown"
        : !opts.canSend() ? "automation_cancelled" : "send_failed" };
  } catch (error) {
    if (voiceMessageId) state.updateMessageDelivery(voiceMessageId, { deliveryStatus: "failed",
      lastError: error instanceof Error ? error.message : "语音发送失败",
      deliveryUncertain: !!error && typeof error === "object" && "deliveryUncertain" in error && error.deliveryUncertain === true });
    return { ok: false, message: error instanceof Error ? error.message : "媒体发送异常", raw:error,
      error: error instanceof MediaGateBlockedError ? error.gateError
        : error && typeof error === "object" && "code" in error && error.code === "wa_send_rejected" ? error.code
        : error && typeof error === "object" && "deliveryUncertain" in error && error.deliveryUncertain
          ? "baileys_delivery_unknown" : "send_failed",
      retryAfterMs: error instanceof MediaGateBlockedError ? error.retryAfterMs : undefined };
  }
}

const TICK_MS = 900;

function androidCampaignReady(state: AppState, campaign: BroadcastCampaign) {
  return state.settings.sendChannel === "android_bridge" && state.bridge.connected && state.bridge.deviceId === campaign.accountId;
}

export function CampaignRunner() {
  const lock = useRef(false);

  useEffect(() => {
    let cancelled = false;
    let typingYieldStartedAt = 0;
    let receiptMessages: AppState["messages"] | undefined;
    let receiptCampaigns: AppState["broadcastCampaigns"] | undefined;

    const tick = async () => {
      if (cancelled || lock.current || isAppLockActive()) return;
      lock.current = true;
      try {
        let state = useAppStore.getState();
        if (!state.hydrated || !state.uiReady) return;

        if (receiptMessages !== state.messages || receiptCampaigns !== state.broadcastCampaigns) {
          receiptMessages = state.messages;
          receiptCampaigns = state.broadcastCampaigns;
          const trackedMessageIds = new Set<string>();
          for (const campaign of state.broadcastCampaigns) {
            for (const item of campaign.items) {
              if (item.messageId) trackedMessageIds.add(item.messageId);
            }
          }
          const messages = trackedMessageIds.size
            ? indexTrackedMessages(state.messages, trackedMessageIds)
            : new Map();
          for (const campaign of state.broadcastCampaigns) for (const item of campaign.items) {
            if (!item.messageId) continue;
            const message = messages.get(item.messageId);
            if (item.status === "sent" && message?.waSendRejected && message.direction === "out" &&
                message.accountId === (item.accountId || campaign.accountId)) {
              state.patchBroadcastItem(campaign.id,item.id,{status:"failed",sentAt:undefined,errorCode:"wa_send_rejected",error:message.lastError,deliveryUncertain:false});
              if (campaign.status === "running") state.pauseBroadcastCampaign(campaign.id);
              continue;
            }
            if (item.status === "sent" || (item.deliveryUncertain || item.errorCode === "wa_send_rejected") &&
                message?.deliveryStatus === "sent") continue;
            const receipt = confirmedBroadcastMessage(campaign,item,message);
            if (!receipt) continue;
            state.patchBroadcastItem(campaign.id,item.id,{status:"sent",sentAt:receipt.sentAt,error:undefined,errorCode:undefined,retryAt:undefined,deliveryUncertain:false});
          }
          state = useAppStore.getState();
        }

        const interrupted = state.broadcastCampaigns.flatMap(campaign =>
          campaign.items.filter(item => item.status === "sending").map(item => ({ campaign, item }))
        );
        if (interrupted.length) {
          const error = translateCurrent("broadcast.run.interruptedUnknown");
          for (const { campaign, item } of interrupted) {
            if (item.messageId) state.updateMessageDelivery(item.messageId, {
              deliveryStatus: "failed", deliveryUncertain: true, retryCount: 5,
              nextAttemptAt: undefined, lastError: error,
            });
            state.patchBroadcastItem(campaign.id, item.id, { status: "failed", deliveryUncertain: true, error });
            if (campaign.status === "running") state.pauseBroadcastCampaign(campaign.id);
          }
          await flushPersist(() => useAppStore.getState());
          return;
        }

        const campaign = (state.broadcastCampaigns || []).find(
          (c) => c.status === "running"
        );
        if (!campaign) return;
        const android = campaign.channelId === "android_bridge";
        if (android && !androidCampaignReady(state, campaign)) {
          state.pauseBroadcastCampaign(campaign.id);
          state.pushToast(translateCurrent("broadcast.connectBridge"), "info");
          return;
        }
        const accountReady = (id: string) => canBatchSendWithAccount(state,id);
        if (nextBatchTask(state.settings.scheduledPlans || [],state.broadcastCampaigns,Date.now(),accountReady) !== campaign.id) return;

        const pending = campaign.items.filter(item => item.status === "pending");
        if (!pending.length) {
          state.completeBroadcastCampaignIfIdle(campaign.id);
          return;
        }
        const accountFor = (item: BroadcastItem) => item.accountId || campaign.accountId;
        const previous = campaign.items.reduce<BroadcastItem | undefined>((latest, item) =>
          item.attemptedAt && (!latest?.attemptedAt || item.attemptedAt >= latest.attemptedAt) ? item : latest, undefined);
        const settings = state.settings;
        const available = android ? pending : pending.filter(item => accountReady(accountFor(item)));
        if (!available.length) {
          state.pauseBroadcastCampaign(campaign.id);
          state.pushToast(translateCurrent("broadcast.whatsappDisconnected"), "info");
          return;
        }
        const now = Date.now();
        const globalGap = Math.max(20, campaign.extraGapSec || 20, settings.globalMinGapSec || 0);
        if (globalSendReadyAt(globalGap) > now) return;
        const cooling = broadcastCoolingAccounts(campaign, now);
        const ready = available.filter(item => !cooling.has(android ? campaign.accountId : accountFor(item)));
        const item = android ? ready[0] : alternateSendAccounts(ready, accountFor, previous && accountFor(previous))[0];
        if (!item) return;
        const accountId = android ? campaign.accountId : item.accountId || campaign.accountId;
        const routeChanged = () => {
          if (android) return false;
          const latest = useAppStore.getState();
          const key = recipientKey("", item.phoneE164);
          const { known, unknown } = firstContactHistory(latest);
          const recipient = known.get(key);
          return recipient?.accountId ? recipient.accountId !== accountId : known.has(key) || unknown.has(key);
        };
        const routingError = "此收件人的原联系账号已变化或无法确认，请重新核对后创建发送任务";
        if (routeChanged()) {
          if (item.messageId) state.updateMessageDelivery(item.messageId, {deliveryStatus:"failed", retryCount:5, nextAttemptAt:undefined, lastError:routingError});
          state.patchBroadcastItem(campaign.id, item.id, {status:"failed", errorCode:"account_changed", error:routingError, retryAt:undefined});
          return;
        }

        if ((settings.sendPausedAccountIds || []).includes(accountId)) {
          state.pauseBroadcastCampaign(campaign.id);
          state.pushToast("群发已暂停：账号在监测中被暂停发送", "info");
          return;
        }

        const channelId = campaign.channelId ?? "baileys";
        const unsupportedMedia = android && campaignHasMedia(campaign);
        if (normalizeChannelId(settings.sendChannel) !== channelId || unsupportedMedia) {
          state.pauseBroadcastCampaign(campaign.id);
          state.pushToast(translateCurrent(unsupportedMedia ? "broadcast.bridgeUnsupported" : "broadcast.connectWhatsApp"), "info");
          return;
        }
        if (
          channelId === "baileys" &&
          !isWaAccountConnected(
            settings.waAccounts,
            accountId,
            settings.liveBaileysAccountId,
            state.baileysUi.connection
          )
        ) {
          state.pauseBroadcastCampaign(campaign.id);
          state.pushToast("群发已暂停：WhatsApp 未连接", "info");
          return;
        }

        // Yield briefly while the user is actively typing so persistence/decode does not stall keystrokes.
        if (isComposerTypingBusy()) {
          if (!typingYieldStartedAt) {
            typingYieldStartedAt = Date.now();
            return;
          }
          if (Date.now() - typingYieldStartedAt < 1500) {
            return;
          }
        }
        typingYieldStartedAt = 0;

        // 标记 sending
        state.patchBroadcastItem(campaign.id, item.id, {
          status: "sending",
          attemptedAt: new Date().toISOString(),
          errorCode: undefined,
          error: undefined,
          retryAt: undefined,
        });

        const contact = state.contacts.find(candidate => candidate.id === item.contactId);
        const existingChat = !android && contact
          ? findAccountPrivateChat(state.chats, state.contacts, contact, accountId)
          : undefined;
        const chatId = existingChat?.id ?? state.ensureChatForContact(item.contactId, accountId);
        if (!chatId) {
          state.patchBroadcastItem(campaign.id, item.id, {
            status: "failed",
            errorCode: "chat_create_failed",
            error: "无法创建会话",
          });
          state.pauseBroadcastCampaign(campaign.id);
          return;
        }
        const selectionState = useAppStore.getState();
        const selectedChat = selectionState.chats?.find(chat => chat.id === selectionState.selectedChatId);
        // In the collapsed multi-account sidebar, keep the open transcript on this campaign's account
        // unless a voice recording is active (switching chats cancels recording).
        const chatContactId = selectionState.chats.find(chat => chat.id === chatId)?.contactId || item.contactId;
        const alreadyViewingTargetChat =
          selectedChat?.id === chatId &&
          (selectedChat.accountId || selectedChat.phoneId) === accountId;
        if (
          selectedChat?.contactId === item.contactId &&
          !alreadyViewingTargetChat &&
          !isVoiceRecordingActive()
        ) {
          selectionState.setSelectedChat(chatId, accountId);
        }

        const hasMedia = broadcastItemMedia(campaign, item).length > 0;
        let blockedByLock = false;
        const canSend = () => {
          if (isAppLockActive()) {
            blockedByLock = true;
            return false;
          }
          if (blockedByLock) return false;
          const latest = useAppStore.getState();
          const current = latest.broadcastCampaigns.find(c => c.id === campaign.id);
          const entry = current?.items.find(i => i.id === item.id && i.status === "sending");
          return !cancelled && current?.status === "running" && !!entry &&
            !confirmedBroadcastMessage(campaign,entry,latest.messages.find(message => message.id === entry.messageId)) &&
            normalizeChannelId(latest.settings.sendChannel) === channelId && (!android || androidCampaignReady(latest, campaign)) && !routeChanged();
        };

        // 复用已有气泡（限速/暂停后再试），避免重复出站行；仅文本路径需要
        let msgId = hasMedia ? null : (item.messageId || null);
        const deviceId = android ? campaign.accountId : (msgId && state.messages.find(message => message.id === msgId)?.deviceId) || state.selectedPhoneId;
        if (!hasMedia && msgId) {
          state.updateMessageDelivery(msgId, {
            deliveryStatus: "pending",
            lastError: undefined,
            deliveryUncertain: false,
          });
        } else if (!hasMedia) {
          msgId = state.enqueueOutgoingMessage({
            body: item.bodyRendered,
            chatId,
            contactId: chatContactId,
            phoneE164: item.phoneE164,
            channelId,
            accountId,
            deviceId,
            deliveryStatus: "pending",
            // 禁止 SendQueueWatcher 自动重试（与战役 runner 双发）
            systemKind: "broadcast_campaign",
          });
          if (msgId) {
            state.patchBroadcastItem(campaign.id, item.id, {
              messageId: msgId,
            });
          }
        }

        if (!hasMedia && !msgId) throw new Error("无法保存出站消息，群发已停止");
        // Persist the in-flight marker before transport, so a crash cannot silently resend it.
        await flushPersist(() => useAppStore.getState());
        let result: CampaignSendResult;
        if (isAppLockActive() && !canSend()) {
          result = {ok:false, error:"automation_cancelled"};
        } else if (hasMedia) {
          result = await sendBroadcastMedia({
            state,
            campaign,
            item,
            channelId,
            chatId,
            canSend,
          });
          msgId = useAppStore.getState().broadcastCampaigns.find(c => c.id === campaign.id)?.items.find(i => i.id === item.id)?.messageId || null;
        } else {
          result = await dispatchSendText(
            {
              text: item.bodyRendered,
              phoneE164: item.phoneE164,
              displayName: item.contactName,
              contactId: item.contactId,
              accountId,
              deviceId,
              confirmPhoneSend: android,
            },
            {
              channelId,
              canSend,
              requiredMinGapSec: Math.max(20, campaign.extraGapSec || 20),
              rateLimitEnabled: settings.rateLimitEnabled !== false,
              rateLimits: {
                perPhonePerMinute: settings.ratePerMinute,
                perPhonePerHour: settings.ratePerHour,
                minIntervalSec: settings.rateMinIntervalSec,
              },
              blockSendWhenOverheated: settings.blockSendWhenOverheated !== false,
              sendPausedAccountIds: settings.sendPausedAccountIds || [],
              rateJitterSec: settings.rateJitterSec ?? 2,
              globalMinGapSec: settings.globalMinGapSec ?? 2,
              messages: useAppStore.getState().messages,
              waAccounts: settings.waAccounts,
            }
          );
        }

        if (cancelled) return;

        // 战役可能已被用户暂停/取消
        const latest = useAppStore
          .getState()
          .broadcastCampaigns.find((c) => c.id === campaign.id);
        if (!latest) {
          if (msgId) {
            useAppStore.getState().updateMessageDelivery(msgId, {
              deliveryStatus: "local",
              lastError: "群发记录不存在，发送结果未知",
            });
          }
          return;
        }

        // 取消只能阻止尚未发送的条目；在途请求成功则照实记 sent，
        // 失败则收口为 skipped，不能重新回到 pending。
        const currentMessage = useAppStore.getState().messages.find(message => message.id === msgId);
        const rejected = result.error === "wa_send_rejected" || currentMessage?.waSendRejected;
        const receipt = rejected || !result.ok && currentMessage?.deliveryStatus === "sent" && !android
          ? undefined : confirmedBroadcastMessage(campaign,{...item,messageId:msgId || undefined},currentMessage);
        const raw = result.raw as {id?: unknown; jid?: unknown; remoteId?: unknown; remoteJid?: unknown} | undefined;
        const waId = raw?.id ?? raw?.remoteId;
        const waJid = raw?.jid ?? raw?.remoteJid;
        const remoteKey = typeof waId === "string" && typeof waJid === "string"
          ? { waMessageId: waId, waKey: {id:waId, remoteJid:waJid, fromMe:true} } : {};
        const deliveryUnknown = !receipt && (result.deliveryUncertain || result.error === "baileys_delivery_unknown" ||
          (android && result.ok && result.status !== "sent"));
        if (!receipt && latest.status === "cancelled" && !result.ok && !deliveryUnknown) {
          if (msgId) {
            useAppStore.getState().updateMessageDelivery(msgId, {
              deliveryStatus: "local",
              lastError: "战役已取消",
            });
          }
          useAppStore.getState().patchBroadcastItem(campaign.id, item.id, {
            status: "skipped",
            errorCode: "campaign_cancelled",
            error: "战役已取消",
            messageId: msgId || undefined,
          });
          return;
        }

        if (!receipt && blockedByLock && !deliveryUnknown && !result.ok &&
            (result.error === "automation_cancelled" || result.error === "send_paused")) {
          const state = useAppStore.getState();
          if (msgId) state.updateMessageDelivery(msgId, {deliveryStatus:"pending", lastError:undefined});
          state.patchBroadcastItem(campaign.id, item.id, {status:"pending", errorCode:undefined, error:undefined});
          return;
        }

        if (receipt || result.ok && !deliveryUnknown && !rejected) {
          if (msgId && !receipt) {
            useAppStore.getState().updateMessageDelivery(msgId, {
              deliveryStatus: result.status === "local" ? "local" : android ? "sent" : "server",
              lastError: undefined,
              deliveryUncertain: false,
              ...remoteKey,
            });
          }
          useAppStore.getState().patchBroadcastItem(campaign.id, item.id, {
            status: "sent",
            sentAt: receipt?.sentAt || new Date().toISOString(),
            messageId: msgId || undefined,
            errorCode: undefined,
            error: undefined,
            deliveryUncertain: false,
          });
        } else {
          const err = rejected ? "wa_send_rejected" : !deliveryUnknown && routeChanged() ? "account_changed" : result.error || "";
          if (rejected && currentMessage?.lastError) result.message = currentMessage.lastError;
          if (err === "account_changed") result.message = routingError;
          const hard =
            err === "automation_cancelled" ||
            err === "overheated" ||
            err === "send_paused" ||
            err === "baileys_not_connected" ||
            deliveryUnknown;

          if (err === "rate_limited") {
            // 气泡保持 pending（队列不捡 pending）；战役 item 仍 pending 待 runner 再试
            if (msgId) {
              useAppStore.getState().updateMessageDelivery(msgId, {
                deliveryStatus: "pending",
                lastError: result.message || "限速冷却中",
              });
            }
            const wait = Math.min(
              result.retryAfterMs && result.retryAfterMs > 0
                ? result.retryAfterMs
                : 8000,
              120_000
            );
            const retryAt = globalSendReadyAt(globalGap) <= Date.now() ? new Date(Date.now() + wait).toISOString() : undefined;
            useAppStore.getState().patchBroadcastItem(campaign.id, item.id, {
              status: "pending", errorCode: err, error: result.message || "限速冷却中", retryAt,
            });
            return;
          }

          if (hard) {
            // 未知结果留在失败项，只能经人工核对重试；普通暂停项可继续。
            if (msgId) {
              useAppStore.getState().updateMessageDelivery(msgId, {
                deliveryStatus: "failed",
                lastError: result.message || err || "发送失败",
                deliveryUncertain: deliveryUnknown,
                ...remoteKey,
                ...(result.deviceId ? { deviceId: result.deviceId } : {}),
              });
            }
            useAppStore.getState().patchBroadcastItem(campaign.id, item.id, {
              status: deliveryUnknown ? "failed" : "pending",
              errorCode: err || (deliveryUnknown ? "baileys_delivery_unknown" : "send_blocked"),
              deliveryUncertain: deliveryUnknown,
              error: deliveryUnknown && result.deliveryUncertain
                ? translateCurrent("runtime.sendUnknown", { reason: result.message || err })
                : result.message || err,
            });
            if (!deliveryUnknown && err === "baileys_not_connected" &&
                pending.some(other => accountFor(other) !== accountId && accountReady(accountFor(other)))) return;
            useAppStore.getState().pauseBroadcastCampaign(campaign.id);
            useAppStore
              .getState()
              .pushToast(
                `群发已暂停：${result.message || err}`,
                "error"
              );
            return;
          }

          if (msgId) {
            useAppStore.getState().updateMessageDelivery(msgId, {
              deliveryStatus: "failed",
              lastError: result.message || err || "发送失败",
              waSendRejected: rejected || undefined,
              ...remoteKey,
            });
          }
          useAppStore.getState().patchBroadcastItem(campaign.id, item.id, {
            status: "failed",
            errorCode: err || "send_failed",
            error: (result.message || err || "发送失败").slice(0, 200),
          });
          if (err === "account_changed") return;
          useAppStore.getState().pauseBroadcastCampaign(campaign.id);
          useAppStore.getState().pushToast(`群发已暂停：${result.message || err || "发送失败"}`, "error");
          return;
        }

        // 每条重新抽取随机间隔，避免固定节奏。
        const gapMinSec = Math.max(20, campaign.extraGapSec || 20);
        const gapMaxSec = Math.max(gapMinSec, campaign.extraGapMaxSec || 30);
        const gapSec = gapMinSec + Math.random() * (gapMaxSec - gapMinSec);
        await new Promise((r) => setTimeout(r, Math.round(gapSec * 1000)));

        useAppStore.getState().completeBroadcastCampaignIfIdle(campaign.id);
      } catch (e) {
        const uncertain = !!e && typeof e === "object" && "deliveryUncertain" in e && e.deliveryUncertain === true;
        const detail = e instanceof Error ? e.message : String(e);
        const msg = uncertain ? `发送结果未知：${detail}` : detail;
        const state = useAppStore.getState();
        const campaign = (state.broadcastCampaigns || []).find((c) =>
          c.items.some((item) => item.status === "sending")
        );
        if (campaign) {
          const item = campaign.items.find((i) => i.status === "sending");
          if (item) {
            if (confirmedBroadcastMessage(campaign,item,state.messages.find(message => message.id === item.messageId))) return;
            state.pauseBroadcastCampaign(campaign.id);
            if (item.messageId) {
              state.updateMessageDelivery(item.messageId, {
                deliveryStatus: "failed",
                lastError: msg.slice(0, 160),
                deliveryUncertain: uncertain,
              });
            }
            state.patchBroadcastItem(campaign.id, item.id, {
              status: "failed",
              errorCode: uncertain ? "baileys_delivery_unknown" : "send_failed",
              deliveryUncertain: uncertain,
              error: msg.slice(0, 200),
            });
          }
        }
      } finally {
        lock.current = false;
      }
    };

    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.bridge === previous.bridge && state.settings.sendChannel === previous.settings.sendChannel) return;
      const campaign = state.broadcastCampaigns.find(item => item.status === "running" && item.channelId === "android_bridge");
      if (campaign && !androidCampaignReady(state, campaign)) {
        state.pauseBroadcastCampaign(campaign.id);
        state.pushToast(translateCurrent("broadcast.connectBridge"), "info");
      }
    });
    const id = window.setInterval(() => {
      void tick();
    }, TICK_MS);
    void tick();

    return () => {
      cancelled = true;
      unsubscribe();
      window.clearInterval(id);
    };
  }, []);

  return null;
}
