import { resolveAutoReplyScope } from "./autoReplyScope";
import { leadCandidatesForChats } from "./leadInbox";
import type { ChatPreview, Contact, Message } from "@/types/crm";
import { useAppStore } from "@/store/appStore";
import { persist } from "@/store/persist";

type InboundHandler = (messages: Message[]) => void;
const inboundHandlers = new Set<InboundHandler>();

/** Subscribe to live inbound WhatsApp message batches emitted by store ingestion. */
export function onLiveInboundMessages(handler: InboundHandler): () => void {
  inboundHandlers.add(handler);
  return () => {
    inboundHandlers.delete(handler);
  };
}

/** Notify live inbound subscribers without allowing one listener failure to break others. */
export function emitLiveInboundMessages(messages: Message[]): void {
  if (!messages.length) return;
  for (const handler of [...inboundHandlers]) {
    try {
      handler(messages);
    } catch {
      /* Individual subscriber failures must not isolate other listeners. */
    }
  }
}

export const lastReplyAt = new Map<string, number>();
export const lastTakeoverLogByChat = new Map<string, string>();
export const lastSkipLogByChat = new Map<string, string>();
export const inFlightChats = new Set<string>();
export const pendingByChat = new Map<string, Message>();
export const cooldownTimers = new Map<string, ReturnType<typeof setTimeout>>();
export const takeoverWaits = new Map<string, { message: Message; timer: ReturnType<typeof setTimeout> }>();
export const pausedByChat = new Map<string, Message>();
export const debounceTimers = new Map<string, { message: Message; timer: ReturnType<typeof setTimeout> }>();
export const activeRequests = new Map<string, { id: string; sentAt: string; controller: AbortController }>();
export const retries = new Map<string, { id: string; attempts: number; startedAt: number }>();
export const mediaResyncAt = new Map<string, number>();
export const mediaInFlight = new Set<string>();
export const followUpInFlight = new Map<string, AbortController>();

export const isVoiceMessage = (message: Message) =>
  ["audio", "ptt"].includes(message.mediaType || "") ||
  message.mediaPtt === true ||
  Boolean(message.mediaMime?.toLowerCase().startsWith("audio/"));

export const isGroupMessage = (message: Message, chat?: ChatPreview, contact?: Contact) =>
  !!(message.isGroup || chat?.isGroup || contact?.isGroup || contact?.channelAddress?.endsWith("@g.us"));

export function canScheduleAutoReply(message: Message, ignorePause = false): boolean {
  const state = useAppStore.getState();
  const chat = state.chats.find((item) => item.id === message.chatId);
  const contact = state.contacts.find((item) => item.id === chat?.contactId);
  if (message.direction !== "in" || message.systemKind || message.mediaType === "system" || !chat || chat.localOnly || !contact) {
    return false;
  }
  const isGroup = isGroupMessage(message, chat, contact);
  if (isGroup && state.settings.sendChannel !== "baileys") return false;
  const inbox = state.settings.leadInbox;
  if (!isGroup && inbox.enabled && !inbox.collectedChatIds.includes(chat.id) && !inbox.dismissedChatIds.includes(chat.id)) {
    const candidates = leadCandidatesForChats(
      state.chats,
      new Map(state.contacts.map((item) => [item.id, item])),
      state.messagesByChatId,
      { ...inbox, enabled: true },
      chat.accountId || contact?.accountId || chat.phoneId || state.settings.liveBaileysAccountId || state.settings.activeAccountId || "wa-default"
    );
    if (candidates.has(chat.id)) {
      state.updateSettings({
        leadInbox: { ...inbox, collectedChatIds: [...new Set([...inbox.collectedChatIds, chat.id])].slice(-20_000) },
      });
    }
  }
  return resolveAutoReplyScope(
    ignorePause ? { ...state.settings, aiAutoReplyPaused: false, aiAutoReplyDisabled: false } : state.settings,
    message.chatId,
    isGroup,
    state
  ).mode === "auto";
}

export function markAutoReplyReceived(message: Message): Message {
  if (typeof message.aiAutoReplyReceivedAt === "number" && Number.isFinite(message.aiAutoReplyReceivedAt) && message.aiAutoReplyReceivedAt > 0) {
    return message;
  }
  const receivedAt = Date.now();
  const state = useAppStore.getState();
  if (state.patchMessage(message.id, { aiAutoReplyReceivedAt: receivedAt })) void persist(useAppStore.getState);
  return { ...message, aiAutoReplyReceivedAt: receivedAt };
}

export function logAutoDecision(contactId: string, title: string, detail?: string): void {
  useAppStore.getState().logActivity(contactId, "system", title, detail);
}

export function logAutoSkipOnce(chatId: string, contactId: string, key: string, title: string, detail: string): void {
  if (lastSkipLogByChat.get(chatId) === key) return;
  lastSkipLogByChat.set(chatId, key);
  logAutoDecision(contactId, title, detail);
}
