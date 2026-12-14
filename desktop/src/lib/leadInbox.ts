import type { ChatPreview, Contact, Message } from "@/types/crm";
import type { LeadInboxSettings } from "@/store/settingsDefaults";
import { buildPersonKey } from "./utils.ts";

export interface LeadCandidate {
  chatId: string;
  firstInboundAt: string;
  lastMessageAt: string;
  accountId: string;
}

export function earliestConversationMessage(
  current: ChatPreview["firstConversationMessage"],
  message: Pick<Message, "direction" | "sentAt" | "mediaType" | "systemKind" | "deliveryStatus" | "deliveryUncertain">
) {
  const outgoing = isConversationOutgoing(message) && message.deliveryStatus !== "local" && !message.deliveryUncertain;
  if (message.mediaType === "system" || !(outgoing || message.direction === "in" && !message.systemKind)) return current;
  const at = Date.parse(message.sentAt);
  if (!Number.isFinite(at)) return current;
  const previous = Date.parse(current?.at || "");
  return !Number.isFinite(previous) || at < previous || at === previous && outgoing && current?.direction === "in"
    ? { at: new Date(at).toISOString(), direction: message.direction } : current;
}

const EMPTY_MESSAGES: Message[] = [];
type ConversationHistory = {
  chatId: string;
  accountId: string;
  first: ChatPreview["firstConversationMessage"];
  replied: boolean;
  latest: string;
  latestTime: number;
};
const historyByMessages = new WeakMap<Message[], ConversationHistory>();

function summarizeConversation(messages: Message[], chatId: string, accountId: string): ConversationHistory {
  const cached = historyByMessages.get(messages);
  if (cached?.chatId === chatId && cached.accountId === accountId) return cached;
  let first: ConversationHistory["first"];
  let replied = false;
  let latest = "";
  let latestTime = -Infinity;
  for (const message of messages) {
    const owner = message.accountId || message.deviceId;
    if (message.chatId !== chatId || owner && owner !== accountId) continue;
    first = earliestConversationMessage(first, message);
    replied ||= isConversationOutgoing(message);
    const time = Date.parse(message.sentAt);
    if (time > latestTime) {
      latestTime = time;
      latest = message.sentAt;
    }
  }
  const summary = { chatId, accountId, first, replied, latest, latestTime };
  if (messages.length) historyByMessages.set(messages, summary);
  return summary;
}

function firstWithHistory(chat: ChatPreview, history: ConversationHistory) {
  return history.first ? earliestConversationMessage(chat.firstConversationMessage, {
    direction: history.first.direction, sentAt: history.first.at,
  }) : chat.firstConversationMessage;
}

export function isConversationOutgoing(
  message: Pick<Message, "direction" | "mediaType" | "deliveryStatus">
) {
  return (
    message.direction === "out" &&
    message.mediaType !== "system" &&
    message.deliveryStatus !== "pending" &&
    message.deliveryStatus !== "queued" &&
    message.deliveryStatus !== "failed"
  );
}

export function leadCandidateForChat(
  chat: ChatPreview,
  contact: Contact | undefined,
  messages: Message[],
  settings: LeadInboxSettings,
  accountId: string
): LeadCandidate | null {
  if (!settings.enabled || chat.localOnly) return null;
  if (!settings.includeGroups && (chat.isGroup || contact?.isGroup)) return null;

  const history = summarizeConversation(messages, chat.id, accountId);
  return candidateFromHistory(chat, history, firstWithHistory(chat, history), settings);
}

function candidateFromHistory(
  chat: ChatPreview,
  history: ConversationHistory,
  first: ChatPreview["firstConversationMessage"],
  settings: LeadInboxSettings
): LeadCandidate | null {
  if (settings.removeAfterReply && (chat.hasOutgoingHistory || history.replied)) return null;
  if (!first || first.direction !== "in") return null;

  const captureSince = Date.parse(settings.captureSince || "");
  const firstAt = Date.parse(first.at);
  if (Number.isFinite(captureSince) && Number.isFinite(firstAt) && firstAt < captureSince) {
    return null;
  }

  const baseline = chat.updatedAt || first.at;
  const lastAt = history.latestTime > Date.parse(baseline) ? history.latest : baseline;
  return {
    chatId: chat.id,
    firstInboundAt: first.at,
    lastMessageAt: lastAt,
    accountId: history.accountId,
  };
}

/** 先核对全部账号的历史，再由调用方筛选显示范围。 */
export function leadCandidatesForChats(
  chats: ChatPreview[],
  contactById: ReadonlyMap<string, Contact>,
  messagesByChatId: Readonly<Record<string, Message[]>>,
  settings: LeadInboxSettings,
  fallbackAccountId: string
) {
  const candidates = new Map<string, LeadCandidate>();
  if (!settings.enabled) return candidates;
  const people = new Map<string, { chatId: string; first: ChatPreview["firstConversationMessage"]; unknown: boolean; replied: boolean }>();
  const byChat = new Map<string, { key: string; first: ChatPreview["firstConversationMessage"]; history: ConversationHistory }>();
  for (const chat of chats) {
    const contact = contactById.get(chat.contactId);
    if (chat.localOnly || !settings.includeGroups && (chat.isGroup || contact?.isGroup)) continue;
    const key = buildPersonKey({ phone: contact?.phone, channelAddress: contact?.channelAddress, isGroup: chat.isGroup || contact?.isGroup }) || contact?.personKey || chat.contactId || chat.id;
    const accountId = chat.accountId || contact?.accountId || chat.phoneId || fallbackAccountId;
    const history = summarizeConversation(messagesByChatId[chat.id] || EMPTY_MESSAGES, chat.id, accountId);
    const first = firstWithHistory(chat, history);
    byChat.set(chat.id, { key, first, history });
    const previous = people.get(key);
    const earlier = first && (!previous?.first || Date.parse(first.at) < Date.parse(previous.first.at) ||
      Date.parse(first.at) === Date.parse(previous.first.at) && (first.direction === "out" && previous.first.direction === "in" || first.direction === previous.first.direction && chat.id < previous.chatId));
    people.set(key, {
      chatId: earlier ? chat.id : previous?.chatId || chat.id,
      first: earlier ? first : previous?.first,
      unknown: !!previous?.unknown || !first && !!(chat.hasMessageHistory || chat.hasOutgoingHistory || chat.lastSuccessfulOutgoing),
      replied: !!previous?.replied || !!chat.hasOutgoingHistory || history.replied,
    });
  }
  for (const chat of chats) {
    const entry = byChat.get(chat.id);
    if (!entry) continue;
    const person = people.get(entry.key);
    if (!person || person.unknown || person.first?.direction !== "in" || person.chatId !== chat.id || settings.removeAfterReply && person.replied) continue;
    const candidate = candidateFromHistory(chat, entry.history, entry.first, settings);
    if (candidate) candidates.set(chat.id, candidate);
  }
  return candidates;
}

export function leadDateBucket(iso: string, grouping: LeadInboxSettings["dateGrouping"]): string {
  if (grouping === "none") return "";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  if (grouping === "month") {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
  }
  if (grouping === "week") {
    const monday = new Date(date);
    const day = monday.getDay() || 7;
    monday.setDate(monday.getDate() - day + 1);
    return `${monday.getFullYear()}-${String(monday.getMonth() + 1).padStart(2, "0")}-${String(monday.getDate()).padStart(2, "0")}`;
  }
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

const dateFormatters = new Map<string, Intl.DateTimeFormat>();

export function leadDateLabel(
  bucket: string,
  grouping: LeadInboxSettings["dateGrouping"],
  locale: string
) {
  if (!bucket || grouping === "none") return "";
  const date = new Date(`${bucket}${grouping === "month" ? "-01" : "T12:00:00"}`);
  if (!Number.isFinite(date.getTime())) return bucket;
  const key = `${locale}:${grouping}`;
  let formatter = dateFormatters.get(key);
  if (!formatter) {
    const options: Intl.DateTimeFormatOptions = grouping === "month"
      ? { year: "numeric", month: "long" }
      : { month: "short", day: "numeric", ...(grouping === "day" && { weekday: "long" }) };
    formatter = new Intl.DateTimeFormat(locale, options);
    dateFormatters.set(key, formatter);
  }
  return formatter.format(date);
}
