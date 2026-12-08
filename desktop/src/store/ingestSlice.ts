import { deferDuringRestore } from "./restoreGuard";
import { remapPlaybookBindings } from "@/lib/aiPlaybooks";
import { remapPromptPlanBindings } from "@/lib/promptPlans";
import { buildGroupWelcomeQueue, groupWelcomePendingWrites } from "@/lib/groupWelcome";
import type { AppState, SliceContext } from "./types";
import {
  applyMessagesAck,
  parseMessageAck,
  ingestObject,
  ingestString,
  withChatPreviewReceipt,
} from "./bridgeIngestHelpers";
import { applyPresenceUpdate } from "./presenceIngest";
import { applyDeviceHello, applyDeviceStatus } from "./deviceIngest";
import { applyContactsSync } from "./contactIngest";
import { resolveActiveSalesStage } from "@/lib/contactWorkflow";
import { applyMessagesSync } from "./messagesIngest";
import { applyMessagesDelete } from "./messagesDeleteIngest";
import { applyChatsDelete } from "./chatsDeleteIngest";
import {
  applyBlocklistUpdate,
  mergeBlocklistJids,
} from "./blocklistIngest";
import {
  getAccountBlocklist,
  resolveWaMetaAccountId,
  setAccountBlocklist,
  setAccountHistoryNote,
} from "@/lib/accountWaMeta";
import { applyOrderAutomation } from "./orderAutomation";
import { applyFollowUpAutomation } from "./followUpAutomation";
import { isEligibleForInboundNotification } from "./inboundNotifyPolicy";
import { isEligibleForInboundAutoReply } from "@/lib/aiReliabilityPolicy";
import type { Message } from "@/types/crm";
import {
  backfillChatPreviewFromMessages,
  reconcileChatsForContacts,
} from "./chatReconcile";
import { mergeImportedContactChatDuplicates, protectedGroupChatIds } from "./chatDuplicateMerge";
import { pruneChatFolderRefs } from "./chatFolderCleanup";
import { resolveFollowUpRules } from "@/lib/followUpRules";
import {
  bridgeMessageMediaCacheId,
  cacheMediaUrls,
} from "@/lib/mediaCache";
import {
  clearStoredRemoteMessages,
  updateStoredMessageAcks,
  updateStoredMessageEdits,
  deleteStoredMessagesByKeys,
  registerChatMessageReplacements,
  type StoredMessageAck,
} from "@/lib/storage";
import { noteMainThreadWork, syncLog } from "@/lib/syncDebug";
import { isComposerTypingBusy } from "@/lib/composerActivity";
import { isWindowBackgrounded } from "@/lib/windowFocus";
import type { BridgeEvent } from "@/lib/bridge";
import type { MessageAckItem, MessageEditItem } from "@shared/protocol";
import { androidVoiceAttachment } from "./androidVoiceAttachment";
import { persist, scheduleStatsRecompute } from "./persist";
import { notifyInboundMessages, type InboundNotifyItem } from "@/lib/inboundMessageNotify";
import { emitLiveInboundMessages } from "@/lib/aiAutoReply";
import { needsFullMessageReconcile } from "./messageReconcilePolicy";
import { isConversationMessage, withOutgoingChatHistory } from "@/lib/chatActivity";

/**
 * 单次同步 set() 的 item 预算：超出则切块、块间让出主线程，避免一次 ingest
 * 全量克隆 + 逐条查找占满主线程（历史同步一次 100ms+ 就是打字卡顿的根因）。
 */
const INGEST_SLICE_ITEMS = 60;
const INGEST_SLICE_EVENTS = 40;
const INGEST_SLICE_RETRY_MS = 120;

function sliceIngestEvents(events: BridgeEvent[]): BridgeEvent[][] {
  const slices: BridgeEvent[][] = [];
  let current: BridgeEvent[] = [];
  let currentItems = 0;
  const flush = () => {
    if (!current.length) return;
    slices.push(current);
    current = [];
    currentItems = 0;
  };
  // 不能给事件数设置硬上限：全量历史同步可能超过 2000 个事件，
  // 截断会让消息记录永久缺失。下面按事件和 item 分片，并在块之间让出主线程。
  for (const event of events) {
    const payload = ingestObject(event.payload) ?? {};
    const rawItems = Array.isArray(payload.items) ? payload.items : null;
    if (rawItems && rawItems.length > INGEST_SLICE_ITEMS) {
      // 单个大事件也切块：每片 ≤ INGEST_SLICE_ITEMS 个 item。
      // syncBatchFinal 只保留在最后一片，避免中途触发全量 reconcile（语义不变）。
      flush();
      const n = rawItems.length;
      for (let start = 0; start < n; start += INGEST_SLICE_ITEMS) {
        const items = rawItems.slice(start, start + INGEST_SLICE_ITEMS);
        const last = start + INGEST_SLICE_ITEMS >= n;
        const syncBatchFinal = last ? payload.syncBatchFinal : false;
        slices.push([
          {
            ...event,
            payload: {
              ...payload,
              items,
              ...(payload.syncBatchFinal !== undefined
                ? { syncBatchFinal }
                : {}),
            },
          },
        ]);
      }
      continue;
    }
    const cost = Math.max(1, rawItems ? rawItems.length : 1);
    if (
      current.length &&
      (current.length >= INGEST_SLICE_EVENTS ||
        currentItems + cost > INGEST_SLICE_ITEMS)
    ) {
      flush();
    }
    current.push(event);
    currentItems += cost;
  }
  flush();
  return slices;
}

/**
 * 需要预克隆的集合：applyContactsSync / applyMessagesSync 会原地改写 contacts/chats/messages；
 * 其它集合（phones/followUps/activities）的辅助函数都是 copy-on-write，未改动时保持 state 引用。
 */
function ingestTouchSet(
  events: BridgeEvent[]
): Set<"contacts" | "chats" | "messages"> {
  const touch = new Set<"contacts" | "chats" | "messages">();
  for (const event of events) {
    if (event.type === "messages.sync") {
      touch.add("contacts");
      touch.add("chats");
      touch.add("messages");
    } else if (event.type === "contacts.sync") {
      touch.add("contacts");
      touch.add("chats");
    }
  }
  return touch;
}

export function createIngestSlice({
  set,
  get,
}: SliceContext): Pick<AppState, "ingestBridgeEvents"> {
  return {
    ingestBridgeEvents: (events) => new Promise<void>((resolve, reject) => {
      if (!events.length) { resolve(); return; }
      if (deferDuringRestore(() => { get().ingestBridgeEvents(events).then(resolve, reject); })) return;
      const ingestStarted = performance.now();
      const mediaCacheEntries: { messageId: string; url: string }[] = [];
      const voiceCacheEntries: { messageId: string; url: string }[] = [];
      for (const event of events) {
        const payload = ingestObject(event.payload) ?? {};
        if (payload.source === "android-media-share") continue;
        const ownerAccountId =
          ingestString(
            (event as { accountId?: string }).accountId ??
              payload.accountId ??
              event.deviceId ??
              payload.id ??
              payload.deviceId,
            200
          ) || "android-bridge";
        const items = Array.isArray(payload.items) ? payload.items : [];
        for (const item of items) {
          const mediaUrl = ingestString(item.mediaUrl, 5_000_000);
          if (!mediaUrl) continue;
          const targetId = ingestString(item.targetMessageId, 300);
          const rawId = ingestString(item.id, 300);
          const id =
            targetId ||
            (event.type === "messages.sync"
              ? bridgeMessageMediaCacheId(rawId, ownerAccountId)
              : rawId);
          if (id) mediaCacheEntries.push({ messageId: id, url: mediaUrl });
        }
      }
      if (mediaCacheEntries.length) void cacheMediaUrls(mediaCacheEntries);

      // presence 很密：只 patch 窄字段，禁止克隆 phones/contacts/chats/messages
      const onlyPresence =
        events.length > 0 &&
        events.every((e) => e.type === "presence.update");
      if (onlyPresence) {
        set((state) => {
          let peerPresenceByKey = state.peerPresenceByKey;
          let changed = false;
          for (const event of events.slice(0, 200)) {
            const payload = ingestObject(event.payload) ?? {};
            const items = Array.isArray(payload.items)
              ? payload.items.slice(0, 100)
              : [];
            if (!items.length) continue;
            const next = applyPresenceUpdate(peerPresenceByKey, {
              contacts: state.contacts,
              chats: state.chats,
              selectedChatId: state.selectedChatId,
              selectedContactId: state.selectedContactId,
              items,
            });
            if (next !== peerPresenceByKey) {
              peerPresenceByKey = next;
              changed = true;
            }
          }
          return changed ? { peerPresenceByKey } : state;
        });
        resolve();
        return;
      }

      let ingestChanged = false;
      let mergedChatHistory = false;
      const clearedRemoteTargets = new Map<
        string,
        { remoteJid: string; accountId: string; before?: string }
      >();
      const ackItemsByAccount = new Map<string, MessageAckItem[]>();
      const editsByAccount = new Map<string, MessageEditItem[]>();
      const deletedRemoteMessageKeys = new Map<string, Set<string>>();
      // 本批新增入站消息（用于桌面通知，set 之外触发）
      let inboundNotifies: InboundNotifyItem[] | null = null;
      // 本批实时新增入站消息（用于 AI 自动回复，仅 live 不收集历史回填）
      let liveInboundForAuto: Message[] | null = null;
      // —— 大批次切成小块，块间让出主线程（打字时再延后），避免一次 set 卡 100ms+ ——
      const slices = sliceIngestEvents(events);
      const runSlice = (sliceEvents: BridgeEvent[]) => {
        const shouldReconcileAllMessages = needsFullMessageReconcile(sliceEvents);
        // 只克隆会被原地改写的数组（applyContactsSync/applyMessagesSync 是唯一原地变更方）；
        // 其它数组走 copy-on-write 辅助函数，未改动时保持 state 引用，避免每批全量克隆。
        const touch = ingestTouchSet(sliceEvents);
        set((state) => {
        let phones = state.phones;
        let contacts = touch.has("contacts") ? [...state.contacts] : state.contacts;
        let chats = touch.has("chats") ? [...state.chats] : state.chats;
        let messages = touch.has("messages") ? [...state.messages] : state.messages;
        let messageIndexSource = state.messages;
        let followUps = state.followUps;
        let activities = state.activities;
        let peerPresenceByKey = state.peerPresenceByKey;
        let nextSelectedChatId = state.selectedChatId;
        let nextSelectedContactId = state.selectedContactId;

        const string = ingestString;
        const object = ingestObject;
        const selfName = (() => {
          const n = (state.baileysUi?.userName || "").trim();
          return n && n.length <= 40 ? n : "";
        })();
        const contactBag = {
          defaultStage: resolveActiveSalesStage("new", state.settings.salesStageOrder),
          contacts,
          chats,
          messages,
          nextSelectedChatId,
          nextSelectedContactId,
          _chatReplacements: new Map<string, string>(),
        };

        for (const event of sliceEvents) {
          const payload = object(event.payload) ?? {};
          // 多号：归属优先 accountId（事件/payload），避免全进 "baileys"
          const ownerAccountId =
            string(
              (event as { accountId?: string }).accountId ??
                payload.accountId ??
                event.deviceId ??
                payload.id ??
                payload.deviceId,
              200
            ) || "android-bridge";
          const deviceId = ownerAccountId;

          if (event.type === "device.hello") {
            phones = applyDeviceHello(phones, deviceId, payload);
            continue;
          }

          if (event.type === "device.status" || event.type === "device.battery") {
            phones = applyDeviceStatus(phones, deviceId, payload);
            continue;
          }

          const items = Array.isArray(payload.items)
            ? payload.items.slice(0, 500)
            : [];
          if (event.type === "contacts.sync") {
            contactBag.contacts = contacts;
            contactBag.chats = chats;
            contactBag.messages = messages;
            contactBag.nextSelectedChatId = nextSelectedChatId;
            contactBag.nextSelectedContactId = nextSelectedContactId;
            applyContactsSync(
              contactBag,
              items,
              ownerAccountId,
              selfName,
              typeof event.ts === "number" ? event.ts : undefined,
              payload.syncBatchFinal !== false
            );
            contacts = contactBag.contacts;
            chats = contactBag.chats;
            messages = contactBag.messages;
            nextSelectedChatId = contactBag.nextSelectedChatId;
            nextSelectedContactId = contactBag.nextSelectedContactId;
            continue;
          }
          // 混在其它事件批里的 presence：只更新 map，不克隆大数组
          if (event.type === "presence.update") {
            peerPresenceByKey = applyPresenceUpdate(peerPresenceByKey, {
              contacts,
              chats,
              selectedChatId: state.selectedChatId,
              selectedContactId: state.selectedContactId,
              items,
            });
            continue;
          }
          if (event.type === "messages.delete") {
            if (payload.all && typeof payload.jid === "string" && payload.jid) {
              clearedRemoteTargets.set(`${deviceId}\0${payload.jid}`, {
                remoteJid: payload.jid,
                accountId: deviceId,
                before: typeof payload.deletedBefore === "string" ? payload.deletedBefore : undefined,
              });
            }
            if (Array.isArray(payload.items)) {
              for (const item of payload.items) {
                if (!item || typeof item !== "object") continue;
                const id = (item as { id?: unknown }).id;
                if (typeof id === "string" && id.trim()) {
                  let keys = deletedRemoteMessageKeys.get(deviceId);
                  if (!keys) {
                    keys = new Set<string>();
                    deletedRemoteMessageKeys.set(deviceId, keys);
                  }
                  keys.add(id.trim());
                }
              }
            }
            const del = applyMessagesDelete(messages, chats, payload as never, {
              deviceId,
            });
            messages = del.messages;
            chats = del.chats;
            continue;
          }
          if (event.type === "chats.delete") {
            const jids = Array.isArray((payload as { jids?: string[] }).jids)
              ? ((payload as { jids: string[] }).jids || [])
              : [];
            const out = applyChatsDelete(
              chats,
              messages,
              contacts,
              jids,
              ownerAccountId || deviceId,
              typeof payload.deletedBefore === "string" ? payload.deletedBefore : undefined
            );
            chats = out.chats;
            messages = out.messages;
            for (const jid of jids) {
              clearedRemoteTargets.set(`${deviceId}\0${jid}`, { remoteJid: jid, accountId: deviceId,
                before: typeof payload.deletedBefore === "string" ? payload.deletedBefore : undefined });
              messages = applyMessagesDelete(messages, chats, { all: true, jid, deletedBefore: typeof payload.deletedBefore === "string" ? payload.deletedBefore : undefined }, { deviceId }).messages;
            }
            if (out.clearedSelection) {
              if (
                nextSelectedChatId &&
                !chats.some((c) => c.id === nextSelectedChatId)
              ) {
                nextSelectedChatId = null;
              }
            }
            continue;
          }
          if (event.type === "blocklist.sync") {
            const jids = Array.isArray((payload as { jids?: string[] }).jids)
              ? ((payload as { jids: string[] }).jids || [])
              : [];
            const aid = resolveWaMetaAccountId(ownerAccountId || deviceId, {
              liveBaileysAccountId: state.settings.liveBaileysAccountId,
              activeAccountId: state.settings.activeAccountId,
              deviceId,
            });
            (
              contactBag as { _blocklist?: string[]; _blocklistAccountId?: string }
            )._blocklist = mergeBlocklistJids(undefined, jids);
            (
              contactBag as { _blocklistAccountId?: string }
            )._blocklistAccountId = aid;
            continue;
          }
          if (event.type === "blocklist.update") {
            const jids = Array.isArray((payload as { jids?: string[] }).jids)
              ? ((payload as { jids: string[] }).jids || [])
              : [];
            const typ = String((payload as { type?: string }).type || "add");
            const aid = resolveWaMetaAccountId(ownerAccountId || deviceId, {
              liveBaileysAccountId: state.settings.liveBaileysAccountId,
              activeAccountId: state.settings.activeAccountId,
              deviceId,
            });
            const prev =
              (contactBag as { _blocklist?: string[] })._blocklist ||
              getAccountBlocklist(
                state.settings.blocklistByAccountId,
                aid,
                state.settings.blocklistJids
              );
            (
              contactBag as { _blocklist?: string[]; _blocklistAccountId?: string }
            )._blocklist = applyBlocklistUpdate(prev, jids, typ);
            (
              contactBag as { _blocklistAccountId?: string }
            )._blocklistAccountId = aid;
            continue;
          }
          if (event.type === "history.sync_status") {
            const st = String((payload as { status?: string }).status || "");
            const note =
              st === "complete"
                ? "历史同步完成"
                : st === "paused"
                  ? "历史同步暂停/等待"
                  : st
                    ? `历史同步：${st}`
                    : "";
            if (note) {
              const aid = resolveWaMetaAccountId(ownerAccountId || deviceId, {
                liveBaileysAccountId: state.settings.liveBaileysAccountId,
                activeAccountId: state.settings.activeAccountId,
                deviceId,
              });
              (
                contactBag as {
                  _historyNote?: string;
                  _historyAccountId?: string;
                }
              )._historyNote = note;
              (
                contactBag as { _historyAccountId?: string }
              )._historyAccountId = aid;
            }
            continue;
          }
          if (event.type === "messages.edit") {
            const edits = editsByAccount.get(deviceId) || [];
            for (const raw of items) {
              const item = ingestObject(raw);
              const id = ingestString(item?.id, 300);
              const remoteJid = ingestString(item?.remoteJid, 300);
              const body = typeof item?.body === "string" ? item.body.slice(0, 20_000) : "";
              if (!id || !remoteJid || !body.trim() || typeof item?.fromMe !== "boolean" || typeof item.editedAt !== "number" || !Number.isFinite(item.editedAt) || item.editedAt < 0) continue;
              const { fromMe, editedAt } = item;
              edits.push({ id, remoteJid, body, fromMe, editedAt });
              const index = messages.findIndex(message => (message.accountId || message.deviceId) === deviceId &&
                (message.id === id || message.waMessageId === id || message.waKey?.id === id) &&
                (!message.waKey?.remoteJid || message.waKey.remoteJid === remoteJid) && (message.direction === "out") === fromMe);
              if (index < 0) continue;
              const previous = messages[index];
              if ((previous.remoteEditedAt ?? 0) > editedAt) continue;
              messages[index] = { ...previous, body, edited: true, remoteEditedAt: editedAt,
                ...(body !== previous.body ? { translation: undefined, translationLang: undefined } : {}) };
              chats = chats.map(chat => chat.id === previous.chatId && chat.updatedAt === previous.sentAt && chat.lastMessage === previous.body
                ? { ...chat, lastMessage: body } : chat);
            }
            editsByAccount.set(deviceId, edits);
            continue;
          }
          // 出站回执：送达 / 已读
          if (event.type === "messages.ack") {
            const outgoingByChat = new Map<string, Message[]>();
            const acks = items.map(parseMessageAck).filter(ack => ack !== undefined);
            messages = applyMessagesAck(messages, acks, deviceId, message => {
              if (message.deliveryStatus === "failed" || !isConversationMessage(message)) return;
              const outgoing = outgoingByChat.get(message.chatId);
              if (outgoing) outgoing.push(message);
              else outgoingByChat.set(message.chatId, [message]);
            });
            if (outgoingByChat.size) {
              chats = chats.map(chat => outgoingByChat.get(chat.id)?.reduce(withOutgoingChatHistory, chat) ?? chat);
            }
            if (acks.length) ackItemsByAccount.set(deviceId, [...ackItemsByAccount.get(deviceId) || [], ...acks]);
            continue;
          }

          if (event.type === "messages.sync" && payload.source === "android-media-share") {
            for (const raw of items) {
              const item = object(raw);
              if (!item || !event.deviceId || !item.targetMessageId) continue;
              const index = messages.findIndex((message) => message.id === item.targetMessageId);
              if (index < 0) continue;
              const patch = androidVoiceAttachment(messages[index], item, event.deviceId);
              if (!patch) continue;
              messages[index] = { ...messages[index], ...patch };
              voiceCacheEntries.push({ messageId: messages[index].id, url: patch.mediaUrl });
            }
            continue;
          }
          if (event.type === "messages.sync") {
            contactBag.contacts = contacts;
            contactBag.chats = chats;
            contactBag.messages = messages;
            contactBag.nextSelectedChatId = nextSelectedChatId;
            contactBag.nextSelectedContactId = nextSelectedContactId;
            const syncRes = applyMessagesSync({
              bag: contactBag,
              items,
              payload,
              deviceId,
              accountPhoneE164: state.settings.waAccounts.find(a => a.id === ownerAccountId)?.historyPhoneE164,
              selfName,
              eventTs: typeof event.ts === "number" ? event.ts : undefined,
              sourceMessages: messageIndexSource,
            });
            contacts = contactBag.contacts;
            chats = contactBag.chats;
            messages = contactBag.messages;
            messageIndexSource = messages;
            nextSelectedChatId = contactBag.nextSelectedChatId;
            nextSelectedContactId = contactBag.nextSelectedContactId;
            // 本批新增入站消息（applyMessagesSync 内部增量收集，免全量重扫）
            const addedInbound = syncRes.addedInbound;
            if (addedInbound.length) {
              const isLivePayload = payload.live === true;
              const autoNowMs = Date.now();
              const payloadSource = typeof payload.source === "string" ? payload.source : undefined;
              const autoInbound = addedInbound.filter((msg) =>
                isEligibleForInboundAutoReply(msg, isLivePayload, autoNowMs, payloadSource)
              );
              if (autoInbound.length) {
                liveInboundForAuto = liveInboundForAuto || [];
                liveInboundForAuto.push(...autoInbound);
              }
            }
            // Collect newly added inbound messages for desktop notifications outside set().
            if (addedInbound.length) {
              const isLivePayload = payload.live === true;
              const notifyNowMs = Date.now();
              const eligibleInbound = addedInbound.filter((msg) =>
                isEligibleForInboundNotification(msg, isLivePayload, notifyNowMs)
              );
              if (eligibleInbound.length) {
                const contactNameById = new Map(
                  contacts.map((c) => [c.id, c])
                );
                const unreadByChatId = new Map(
                  chats.map((chat) => [chat.id, chat.unread || 0])
                );
                for (const m of eligibleInbound) {
                  const c = m.contactId ? contactNameById.get(m.contactId) : undefined;
                  inboundNotifies = inboundNotifies || [];
                  inboundNotifies.push({
                    messageId: m.id,
                    chatId: m.chatId,
                    contactId: m.contactId,
                    contactName: c?.name || m.senderName || "",
                    senderName: m.isGroup ? m.senderName : undefined,
                    avatarUrl: c?.avatarUrl,
                    unreadCount: unreadByChatId.get(m.chatId),
                    body: m.body || "",
                    accountId: deviceId,
                    isGroup: m.isGroup,
                  });
                }
              }
            }
            if (payload.live === true) {
              const newOrders = addedInbound.filter(
                (message) => message.mediaType === "order"
              );
              if (newOrders.length) {
                const automated = applyOrderAutomation(
                  contacts,
                  followUps,
                  activities,
                  newOrders
                );
                contacts = automated.contacts;
                followUps = automated.followUps;
                activities = automated.activities;
                contactBag.contacts = contacts;
              }
            }
            continue;
          }
        }


        // 未回/超时 → 自动跟进（仅本批含消息类事件时跑，避免 presence 拖垮）
        const shouldAutoFollow = shouldReconcileAllMessages;
        if (shouldAutoFollow && state.settings.autoFollowUpEnabled !== false) {
          try {
            const fu = applyFollowUpAutomation({
              contacts,
              messages,
              followUps,
              rules: resolveFollowUpRules(state.settings.followUpRuleSettings),
            });
            followUps = fu.followUps;
            contacts = fu.contacts;
          } catch {
            /* ignore automation errors */
          }
        }

        const mergedLocalChats = shouldReconcileAllMessages
          ? mergeImportedContactChatDuplicates(
              chats,
              messages,
              nextSelectedChatId,
              { contacts, protectedIds: protectedGroupChatIds(state.settings, state.draftReplyByChatId) }
            )
          : null;
        if (mergedLocalChats?.changed) {
          chats = mergedLocalChats.chats;
          messages = mergedLocalChats.messages;
          const selectedWasMerged = mergedLocalChats.replacements.has(nextSelectedChatId || "");
          nextSelectedChatId = mergedLocalChats.selectedChatId ?? null;
          if (selectedWasMerged) nextSelectedContactId = chats.find(chat => chat.id === nextSelectedChatId)?.contactId ?? nextSelectedContactId;
        }

        // 会话清理 + 标题回填（有消息/预览/未读/钉选/有效联系人则保留）
        if (shouldReconcileAllMessages) {
          chats = reconcileChatsForContacts(chats, messages, contacts);
        }

        if (
          nextSelectedChatId &&
          !chats.some((c) => c.id === nextSelectedChatId)
        ) {
          nextSelectedChatId = null;
        }

        const blocklist =
          (contactBag as { _blocklist?: string[]; _blocklistAccountId?: string })
            ._blocklist;
        // ownerAccountId/deviceId 只在 for 循环内；循环后用 stash 或 settings 回退
        const blocklistAccountId =
          (contactBag as { _blocklistAccountId?: string })._blocklistAccountId ||
          resolveWaMetaAccountId(null, {
            liveBaileysAccountId: state.settings.liveBaileysAccountId,
            activeAccountId: state.settings.activeAccountId,
          });
        const historyNote =
          (contactBag as { _historyNote?: string })._historyNote;
        const historyAccountId =
          (contactBag as { _historyAccountId?: string })._historyAccountId ||
          blocklistAccountId;

        let settingsPatch: Record<string, unknown> | null = null;
        const chatReplacements = contactBag._chatReplacements;
        if (mergedLocalChats?.changed) {
          for (const [oldId, targetId] of chatReplacements) {
            chatReplacements.set(oldId, mergedLocalChats.replacements.get(targetId) || targetId);
          }
          for (const [oldId, targetId] of mergedLocalChats.replacements) {
            chatReplacements.set(oldId, targetId);
          }
        }
        if (chatReplacements.size) {
          registerChatMessageReplacements(chatReplacements, chats);
          mergedChatHistory = true;
          const folderRefs = pruneChatFolderRefs(
            state.settings.chatFolders || [],
            state.settings.chatFolderClones || [],
            new Set(chats.map((chat) => chat.id)),
            chatReplacements
          );
          if (folderRefs.changed) {
            settingsPatch = {
              chatFolders: folderRefs.folders,
              chatFolderClones: folderRefs.clones,
            };
          }
          const aiPlaybookBindings = remapPlaybookBindings(state.settings.aiPlaybookBindings || {}, chatReplacements);
          if (aiPlaybookBindings !== state.settings.aiPlaybookBindings) settingsPatch = {...settingsPatch, aiPlaybookBindings};
          const aiPromptPlanByChat = remapPromptPlanBindings(state.settings.aiPromptPlanByChat || {}, chatReplacements);
          if (aiPromptPlanByChat !== state.settings.aiPromptPlanByChat) settingsPatch = { ...settingsPatch, aiPromptPlanByChat };
        }
        if (blocklist) {
          const byAcc = setAccountBlocklist(
            state.settings.blocklistByAccountId,
            blocklistAccountId,
            blocklist
          );
          const liveId =
            state.settings.liveBaileysAccountId ||
            state.settings.activeAccountId ||
            "";
          settingsPatch = {
            ...(settingsPatch || {}),
            blocklistByAccountId: byAcc,
            blocklistJids:
              blocklistAccountId === liveId
                ? blocklist
                : state.settings.blocklistJids,
          };
        }
        if (historyNote) {
          const byHn = setAccountHistoryNote(
            state.settings.historySyncNoteByAccountId,
            historyAccountId,
            historyNote
          );
          const liveId =
            state.settings.liveBaileysAccountId ||
            state.settings.activeAccountId ||
            "";
          settingsPatch = {
            ...(settingsPatch || {}),
            historySyncNoteByAccountId: byHn,
            historySyncNote:
              historyAccountId === liveId
                ? historyNote
                : state.settings.historySyncNote,
          };
        }

        // 选中态：只在明确 next* 时切换；禁止回退到 contacts[0]/chats[0]
        // （否则同步/入库会把用户正在看的会话拽走，像「列表乱跳/空白」）
        let selContact =
          nextSelectedContactId !== undefined && nextSelectedContactId !== null
            ? nextSelectedContactId
            : state.selectedContactId;
        let selChat =
          nextSelectedChatId !== undefined && nextSelectedChatId !== null
            ? nextSelectedChatId
            : state.selectedChatId;
        if (selChat && !chats.some((c) => c.id === selChat)) selChat = null;
        if (selContact && !contacts.some((c) => c.id === selContact))
          selContact = null;
        // 若仍有选中会话，补齐 contact
        if (selChat && !selContact) {
          selContact = chats.find((c) => c.id === selChat)?.contactId ?? null;
        }

        // 用消息库回填会话预览时间（对齐官方排序，修复陈旧 updatedAt）
        if (shouldReconcileAllMessages) {
          try {
            chats = backfillChatPreviewFromMessages(chats, messages);
          } catch {
            /* ignore reconcile */
          }
        }

        if (
          contacts.length === state.contacts.length &&
          contacts.every((contact, index) => contact === state.contacts[index])
        ) {
          contacts = state.contacts;
        }
        if (
          chats.length === state.chats.length &&
          chats.every((chat, index) => chat === state.chats[index])
        ) {
          chats = state.chats;
        }

        const sameRefs = <T>(a: T[], b: T[]) =>
          a.length === b.length && a.every((item, index) => item === b[index]);        if (sameRefs(phones, state.phones)) phones = state.phones;
        if (sameRefs(messages, state.messages)) messages = state.messages;
        if (sameRefs(followUps, state.followUps)) followUps = state.followUps;
        if (sameRefs(activities, state.activities)) activities = state.activities;
        const nextSelectedPhoneId = state.selectedPhoneId ?? phones[0]?.id ?? null;
        if (
          phones === state.phones &&
          contacts === state.contacts &&
          chats === state.chats &&
          messages === state.messages &&
          followUps === state.followUps &&
          activities === state.activities &&
          peerPresenceByKey === state.peerPresenceByKey &&
          nextSelectedPhoneId === state.selectedPhoneId &&
          selContact === state.selectedContactId &&
          selChat === state.selectedChatId &&
          !settingsPatch
        ) {
          return state;
        }
        ingestChanged = true;

        return {
          phones,
          contacts,
          chats,
          messages,
          followUps,
          activities,
          peerPresenceByKey,
          selectedPhoneId: nextSelectedPhoneId,
          selectedContactId: selContact,
          selectedChatId: selChat,
          ...(state.selectedThreadAccount && chatReplacements.has(state.selectedThreadAccount.chatId)
            ? { selectedThreadAccount: { ...state.selectedThreadAccount, chatId: chatReplacements.get(state.selectedThreadAccount.chatId)! } }
            : {}),
          ...(settingsPatch
            ? {
                settings: {
                  ...state.settings,
                  ...settingsPatch,
                },
              }
            : {}),
        };
      });
      };

      // 全部块跑完后统一收尾（通知 / 统计 / 落盘），只跑一次
      const finish = async () => {
        const writes: Promise<void>[] = [];
        const batchReceipts: StoredMessageAck[] = [];
        if (voiceCacheEntries.length) writes.push(cacheMediaUrls(voiceCacheEntries));
        for (const target of clearedRemoteTargets.values()) {
          writes.push(clearStoredRemoteMessages(target.remoteJid, target.accountId, target.before));
        }
        for (const [accountId, keys] of deletedRemoteMessageKeys) {
          writes.push(deleteStoredMessagesByKeys([...keys], accountId));
        }
        for (const [accountId, items] of ackItemsByAccount) {
          writes.push(updateStoredMessageAcks(items, accountId).then(updated => {
            if (updated?.length) batchReceipts.push(...updated);
          }));
        }
        for (const [accountId, items] of editsByAccount) {
          writes.push(updateStoredMessageEdits(items, accountId));
        }
        try { if (writes.length) await Promise.all(writes); }
        catch (error) { get().pushToast(error instanceof Error ? error.message : "同步落盘失败", "error"); throw error; }
        if (batchReceipts.length) set(state => {
          const known = new Set(state.messages.map(message => message.id));
          const tracked = new Set([
            ...(state.broadcastCampaigns || []).flatMap(campaign => campaign.items.map(item => item.messageId)),
            ...(state.settings.scheduledPlans || []).flatMap(plan => plan.items.flatMap(item => [item.messageId, ...(item.messageIds || [])])),
          ]);
          const additions = [];
          const receiptsByChat = new Map<string, Message[]>();
          for (const message of batchReceipts) {
            if (message.sidebarTail === true) {
              const receipts = receiptsByChat.get(message.chatId);
              if (receipts) receipts.push(message);
              else receiptsByChat.set(message.chatId, [message]);
            }
            if ((message.systemKind !== "scheduled_plan" && message.systemKind !== "broadcast_campaign") ||
                !tracked.has(message.id) || known.has(message.id)) continue;
            known.add(message.id);
            additions.push(message);
          }
          let chatsChanged = false;
          const chats = receiptsByChat.size ? state.chats.map(chat => {
            const next = receiptsByChat.get(chat.id)?.reduce(withChatPreviewReceipt, chat) ?? chat;
            if (next !== chat) chatsChanged = true;
            return next;
          }) : state.chats;
          return additions.length || chatsChanged ? {
            ...(additions.length ? { messages: [...state.messages, ...additions] } : {}),
            ...(chatsChanged ? { chats } : {}),
          } : state;
        });
        const welcome = buildGroupWelcomeQueue(get(), events);
        if (welcome?.capacitySkipped) get().pushToast(`入群欢迎队列已满，${welcome.capacitySkipped} 次入群未安排发送`, "error");
        if (welcome?.added.length) {
          const ids = new Set(welcome.added.map(task => task.id));
          ids.forEach(id => groupWelcomePendingWrites.add(id));
          set(state => ({
            scheduledMessages: welcome.tasks,
            settings: { ...state.settings, scheduledMessages: welcome.tasks, groupWelcomeSeen: welcome.seen },
          }));
          try {
            await persist(get, true);
          } catch (error) {
            set(state => {
              const scheduledMessages = state.settings.scheduledMessages.filter(task => !ids.has(task.id));
              const groupWelcomeSeen = { ...state.settings.groupWelcomeSeen };
              ids.forEach(id => delete groupWelcomeSeen[id]);
              return { scheduledMessages, settings: { ...state.settings, scheduledMessages, groupWelcomeSeen } };
            });
            throw error;
          } finally {
            ids.forEach(id => groupWelcomePendingWrites.delete(id));
          }
        }
        if (!ingestChanged) { resolve(); return; }
        // 桌面通知（入站新消息）：复用已入库的 chats 构建静音表
        const notifyItems: InboundNotifyItem[] = inboundNotifies
          ? inboundNotifies
          : [];
        if (notifyItems.length) {
          const st = get();
          const mutedUntilByChatId: Record<string, number | null | undefined> = {};
          for (const ch of st.chats) {
            if (ch.mutedUntil) mutedUntilByChatId[ch.id] = ch.mutedUntil;
          }
          notifyInboundMessages(notifyItems, {
            selectedChatId: st.selectedChatId,
            mutedUntilByChatId,
            enabled: st.settings.desktopNotifyEnabled !== false,
            privacy: st.settings.notificationPrivacy,
            groupMessagesEnabled: st.settings.notifyGroupMessagesEnabled === true,
            openChat: ({ chatId, contactId, messageId, accountId }) => {
              const a = get();
              const message = a.messages.find((item) => item.id === messageId);
              const target = a.chats.find((item) => item.id === (message?.chatId || chatId));
              if (target) {
                a.setSelectedChat(target.id, message?.accountId || message?.deviceId || accountId);
                a.setFocusMessageId(message?.id || messageId || null);
                a.setCrmPanelCollapsed(false);
              } else if (contactId) {
                a.openContactWorkspace(contactId, {
                  focusMessageId: messageId || undefined,
                });
              }
              a.setActiveNav("chats");
            },
          });
        }
        if (liveInboundForAuto?.length) {
          emitLiveInboundMessages(liveInboundForAuto);
        }
        scheduleStatsRecompute(get);
        const hasDurableMessageChange = events.some((event) =>
          event.type === "messages.sync" ||
          event.type === "messages.delete" ||
          event.type === "messages.ack" ||
          event.type === "messages.edit" ||
          event.type === "chats.delete"
        );
        if (mergedChatHistory) await persist(get, true);
        else if (hasDurableMessageChange) persist(get, false, 6000);
        const messageItems = events.reduce((count, event) => {
          const payload = ingestObject(event.payload) ?? {};
          return count + (Array.isArray(payload.items) ? payload.items.length : 0);
        }, 0);
        const durationMs = Math.round(performance.now() - ingestStarted);
        noteMainThreadWork("bridge ingest", ingestStarted);
        if (durationMs >= 16 || messageItems >= 50) {
          syncLog(
            "ingest",
            "bridge batch",
            { events: events.length, items: messageItems, durationMs },
            durationMs >= 80 ? "warn" : "debug"
          );
        }
        resolve();
      };

      if (slices.length <= 1) {
        runSlice(slices[0] ?? events);
        void finish().catch(reject);
        return;
      }
      // Yield between slices; use microtasks when backgrounded so Chromium timer throttling cannot stall ingest.
      runSlice(slices[0]);
      let sliceIdx = 1;
      let lastSliceAt = Date.now();
      const step = () => {
        if (deferDuringRestore(step)) return;
        if (sliceIdx >= slices.length) {
          void finish().catch(reject);
          return;
        }
        if (isComposerTypingBusy() && Date.now() - lastSliceAt < INGEST_SLICE_RETRY_MS) {
          window.setTimeout(step, 16);
          return;
        }
        try { runSlice(slices[sliceIdx]); } catch (error) { reject(error); return; }
        lastSliceAt = Date.now();
        sliceIdx += 1;
        if (isWindowBackgrounded()) queueMicrotask(step);
        else window.setTimeout(step, 0);
      };
      if (isWindowBackgrounded()) queueMicrotask(step);
      else window.setTimeout(step, 0);
    }),
  };
}
