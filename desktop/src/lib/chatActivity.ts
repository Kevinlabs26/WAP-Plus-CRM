import type { ChatPreview, Contact, Message } from "@/types/crm";
import { earliestConversationMessage, isConversationOutgoing } from "./leadInbox.ts";

export function latestSuccessfulOutgoing(current: ChatPreview["lastSuccessfulOutgoing"], message: Pick<Message,"direction"|"mediaType"|"deliveryStatus"|"deliveryUncertain"|"sentAt"|"accountId"|"deviceId">) {
  if(!isConversationOutgoing(message)||message.deliveryStatus==="local"||message.deliveryUncertain||!Number.isFinite(Date.parse(message.sentAt)))return current;
  return Date.parse(message.sentAt)>(Date.parse(current?.at||"")||0)?{at:message.sentAt,accountId:message.accountId||message.deviceId||undefined}:current;
}

export function isConversationMessage(message: Pick<Message, "direction" | "mediaType" | "systemKind" | "deliveryStatus" | "deliveryUncertain">) {
  const batchSend = (message.systemKind === "broadcast_campaign" || message.systemKind === "scheduled_plan") && message.direction === "out" &&
    !message.deliveryUncertain &&
    ["sent", "server", "delivered", "read", "played"].includes(message.deliveryStatus || "");
  return (!message.systemKind || batchSend) && message.mediaType !== "system" &&
    (message.direction === "in" || isConversationOutgoing(message));
}

export function withOutgoingChatHistory(chat: ChatPreview, message: Message): ChatPreview {
  if (!isConversationOutgoing(message) || message.deliveryUncertain) return chat;
  const lastSuccessfulOutgoing = latestSuccessfulOutgoing(chat.lastSuccessfulOutgoing, message);
  // A folder plan can send through another account while keeping the original chat ID.
  const owner = chat.accountId || chat.phoneId;
  const sender = message.accountId || message.deviceId;
  if (owner && sender && owner !== sender) {
    return lastSuccessfulOutgoing === chat.lastSuccessfulOutgoing ? chat : { ...chat, lastSuccessfulOutgoing };
  }
  const firstConversationMessage = earliestConversationMessage(chat.firstConversationMessage, message);
  if (chat.hasOutgoingHistory && chat.hasMessageHistory &&
      firstConversationMessage === chat.firstConversationMessage && lastSuccessfulOutgoing === chat.lastSuccessfulOutgoing) return chat;
  return { ...chat, hasOutgoingHistory: true, hasMessageHistory: true, firstConversationMessage, lastSuccessfulOutgoing };
}

/** SQLite 在启动时核对完整历史；旧备份尚无此字段时保留预览兼容。 */
export function chatHasMessageHistory(chat?: Pick<ChatPreview, "hasMessageHistory" | "lastMessage" | "unread"> | null) {
  return chat?.hasMessageHistory ?? Boolean((chat?.lastMessage || "").trim() || (chat?.unread || 0) > 0);
}

export function hideEmptySiblingChats(
  visibleChats: ChatPreview[],
  allChats: ChatPreview[],
  contactById: ReadonlyMap<string, Contact>,
  folderChatIds?: ReadonlySet<string>
) {
  const activeAccountsByPhone = new Map<string, Set<string>>();
  for (const chat of allChats) {
    if (!chatHasMessageHistory(chat)) continue;
    const contact = contactById.get(chat.contactId);
    const digits = (contact?.phone || "").replace(/\D/g, "");
    if (contact?.isGroup || digits.length < 7) continue;
    const accountId = chat.accountId || chat.phoneId || contact?.accountId || chat.id;
    let accounts = activeAccountsByPhone.get(digits);
    if (!accounts) activeAccountsByPhone.set(digits, (accounts = new Set()));
    accounts.add(accountId);
  }
  return visibleChats.filter((chat) => {
    // 文件夹依赖原会话 ID；跨号首次聊天后仍需保留这个归属入口。
    if (chatHasMessageHistory(chat) || folderChatIds?.has(chat.id)) return true;
    const contact = contactById.get(chat.contactId);
    const digits = (contact?.phone || "").replace(/\D/g, "");
    if (contact?.isGroup || digits.length < 7) return true;
    const accountId = chat.accountId || chat.phoneId || contact?.accountId || chat.id;
    return ![...(activeAccountsByPhone.get(digits) || [])].some((id) => id !== accountId);
  });
}
