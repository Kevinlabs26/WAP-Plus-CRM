import type { ChannelId } from "@/channels";
import type { ChatPreview, Contact } from "@/types/crm";
import { useAppStore } from "@/store/appStore";
import { deliveryAckRank } from "@/store/bridgeIngestHelpers";
import { resolveSendTarget } from "@/lib/utils";
import type { AiDecisionDetails } from "@/lib/aiDecisionDetails";
import { currentAutoReplyContext, hashAiReplyContext } from "@/lib/aiReplyContext";
import { sendTextMessage } from "@/components/chat/sendTextMessage";
import { refreshAiConversationSummary } from "@/lib/aiConversationSummary";
import { canSendAutoReply } from "@/lib/aiSafety";
import { resolveAutoReplyScope } from "./autoReplyScope";
import { canSendAiAutoFollowUp } from "./aiAutoFollowUpPolicy";

/** Enqueue an automatic reply (with optional image asset) and dispatch it via the standard queue. */
export async function sendAutoReplyText(opts: {
  text: string;
  imageAssetId?: string;
  validUntil?: number;
  inboundId?: string;
  contextKey: string;
  replyReceivedAt?: number;
  contact: Contact;
  chat: ChatPreview | undefined;
  accountId?: string;
  channelId: ChannelId;
  phoneId?: string;
  followUpStep?: number;
  museAccountId?: string;
  museAccountName?: string;
  decisionDetails?: AiDecisionDetails;
}): Promise<boolean> {
  let state = useAppStore.getState();
  const isGroup = !!(opts.chat?.isGroup || opts.contact.isGroup || opts.contact.channelAddress?.endsWith("@g.us"));
  if (!opts.chat || resolveAutoReplyScope(state.settings, opts.chat.id, isGroup, state).mode !== "auto" || (isGroup && opts.channelId !== "baileys")) {
    return false;
  }
  const isBaileys = opts.channelId === "baileys";
  const recipient = resolveSendTarget({
    phone: opts.contact.phone,
    channelAddress: isBaileys ? opts.contact.channelAddress : undefined,
    jid: isBaileys ? opts.contact.channelAddress : undefined,
    entityId: isBaileys ? opts.contact.id : undefined,
  });
  if (!recipient || !opts.chat) return false;
  let imageAsset: { id: string; thumbnail: string } | undefined;
  const imageAssetId = opts.imageAssetId;
  if (imageAssetId && isBaileys && (state.settings.aiPlaybooks || []).some((book) => book.imageAssetIds?.includes(imageAssetId))) {
    try {
      const { readLibraryThumbnail } = await import("./imageLibrary.ts");
      imageAsset = { id: imageAssetId, thumbnail: await readLibraryThumbnail(imageAssetId) };
    } catch {
      /* The reply can still be sent as text if an optional asset is unavailable. */
    }
  }
  const pendingContext = {
    id: "",
    chatId: opts.chat.id,
    contactId: opts.contact.id,
    accountId: opts.accountId,
    channelId: opts.channelId,
    aiReplyMuseAccountId: opts.museAccountId,
    aiAutoFollowUpStep: opts.followUpStep,
  };
  const contextKey = currentAutoReplyContext(state, pendingContext);
  if (!contextKey || opts.contextKey !== contextKey) return false;
  const aiReplyContextHash = await hashAiReplyContext(contextKey);
  if (opts.validUntil && Date.now() >= opts.validUntil) return false;
  state = useAppStore.getState();
  if (resolveAutoReplyScope(state.settings, opts.chat.id, isGroup, state).mode !== "auto" || currentAutoReplyContext(state, pendingContext) !== contextKey) {
    return false;
  }

  const aiReplyReceivedAt =
    !opts.followUpStep && typeof opts.replyReceivedAt === "number" && Number.isFinite(opts.replyReceivedAt)
      ? opts.replyReceivedAt
      : undefined;
  const draftBefore = state.draftReply;
  const msgId = state.enqueueOutgoingMessage({
    chatId: opts.chat.id,
    body: opts.text,
    phoneE164: recipient,
    contactId: opts.contact.id,
    channelId: opts.channelId,
    deviceId: opts.phoneId ?? null,
    accountId: opts.accountId,
    deliveryStatus: imageAsset ? "queued" : "pending",
    systemKind: "ai_auto_reply",
    aiReplyContextHash,
    aiReplyImageAssetId: imageAsset?.id,
    aiReplyInboundId: opts.inboundId,
    aiReplyReceivedAt,
    aiReplyMuseAccountId: opts.museAccountId,
    aiReplyMuseAccountName: opts.museAccountName,
    aiDecisionDetails: opts.decisionDetails,
    aiAutoFollowUpRootId: opts.inboundId,
    aiAutoFollowUpStep: opts.followUpStep || 0,
    ...(imageAsset ? { mediaType: "image" as const, mediaThumbUrl: imageAsset.thumbnail } : {}),
  });
  if (!msgId) return false;
  // Preserve any active human draft typed in another chat after enqueueOutgoingMessage clears draftReply.
  const st2 = useAppStore.getState();
  if (st2.draftReply !== draftBefore) {
    st2.setDraftReply(draftBefore);
  }
  if (imageAsset) return true;

  await sendTextMessage({
    msgId,
    canSend: () => {
      if (opts.validUntil && Date.now() >= opts.validUntil) return false;
      const latest = useAppStore.getState();
      const message = latest.messages.find((item) => item.id === msgId);
      if (!message || message.deliveryStatus !== "pending") return false;
      return (
        latest.settings.sendChannel === opts.channelId &&
        latest.chats.some((item) => item.id === message.chatId && !item.localOnly) &&
        latest.contacts.some((item) => item.id === message.contactId) &&
        currentAutoReplyContext(latest, message) === contextKey &&
        canSendAutoReply(latest.settings, latest.messages, message, opts.inboundId, latest) &&
        canSendAiAutoFollowUp(latest.settings, latest.messages, message, latest)
      );
    },
    text: opts.text,
    recipient,
    contact: opts.contact,
    activeChat: opts.chat,
    selectedPhoneId: opts.phoneId ?? null,
    channelId: opts.channelId,
    chatAccountId: opts.accountId ?? "",
    settings: st2.settings,
    messages: st2.messages,
    quoted: undefined,
    mentionedJid: undefined,
    updateMessageDelivery: st2.updateMessageDelivery,
    setBaileysLoginOpen: () => {},
    setReplyTo: () => {},
    clearDraft: () => {},
    clearMentions: () => {},
    setSending: () => {},
    pushToast: (message, tone) => {
      if (tone === "error") useAppStore.getState().pushToast(message, "error");
    },
  });
  const sentState = useAppStore.getState();
  const sentMessage = sentState.messages.find((item) => item.id === msgId);
  const status = sentMessage?.deliveryStatus;
  if (deliveryAckRank(status) > 0) {
    if (!sentMessage?.aiAutoFollowUpSentAt) sentState.patchMessage(msgId, { aiAutoFollowUpSentAt: Date.now() });
    void refreshAiConversationSummary(msgId);
  }
  return !!status && status !== "failed";
}
