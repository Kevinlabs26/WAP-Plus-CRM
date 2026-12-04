import type { ChatPreview, Contact, Message } from "@/types/crm";
import { earliestConversationMessage, isConversationOutgoing } from "@/lib/leadInbox";
import { isConversationMessage, latestSuccessfulOutgoing } from "@/lib/chatActivity";
import { isInternalContactName } from "./contactIngestHelpers";

/**
 * 纯函数：一次 ingest 批后的会话协调。
 * - 清理空壳会话（无消息/预览/未读/钉选/有效联系人则丢）
 * - 联系人真名回填会话标题（解决 history 无 pushName、后到 notify 的情况）
 */
export function reconcileChatsForContacts(
  chats: ChatPreview[],
  messages: Message[],
  contacts: Contact[]
): ChatPreview[] {
  const chatIdsWithMsg = new Set(messages.map((m) => m.chatId));
  const contactIds = new Set(contacts.map((c) => c.id));
  const kept = chats.filter((c) => {
    if (chatIdsWithMsg.has(c.id)) return true;
    if ((c.unread || 0) > 0 || c.pinned || c.archived) return true;
    const lm = (c.lastMessage || "").trim();
    if (lm && lm !== " ") return true;
    if (c.contactId && contactIds.has(c.contactId)) return true;
    return false;
  });

  const contactById = new Map(contacts.map((c) => [c.id, c]));
  let changed = false;
  const reconciled = kept.map((ch) => {
    const c = contactById.get(ch.contactId);
    if (!c) return ch;
    const good = c.name && !isInternalContactName(c.name)
      ? c.name
      : c.phone
        ? c.phone
        : "";
    if (!good) return ch;
    if (!ch.contactName || isInternalContactName(ch.contactName)) {
      changed = true;
      return { ...ch, contactName: good };
    }
    return ch;
  });
  return changed ? reconciled : kept;
}

/**
 * 纯函数：用消息库回填会话预览时间与正文（对齐官方排序，修复陈旧 updatedAt）。
 * 系统消息不参与时间回填。
 */
export function backfillChatPreviewFromMessages(
  chats: ChatPreview[],
  messages: Message[]
): ChatPreview[] {
  const lastAt = new Map<string, string>();
  const lastBody = new Map<string, string>();
  const lastDirection = new Map<string, Message["direction"]>();
  const chatsWithOutgoing = new Set<string>();
  const chatsWithHistory = new Set<string>();
  const successfulAt=new Map<string,NonNullable<ChatPreview["lastSuccessfulOutgoing"]>>();
  const firstByChat = new Map(chats.map(chat => [chat.id, chat.firstConversationMessage]));
  const ownerByChat = new Map(chats.map((chat) => [chat.id, chat.accountId || chat.phoneId]));
  const pendingByChat = new Map<string, { at: string; incoming: boolean }>();
  for (const m of messages) {
    const successful = latestSuccessfulOutgoing(successfulAt.get(m.chatId), m);
    if (successful) successfulAt.set(m.chatId, successful);
    const owner = m.accountId || m.deviceId;
    const chatOwner = ownerByChat.get(m.chatId);
    if (owner && chatOwner && owner !== chatOwner) continue;
    firstByChat.set(m.chatId, earliestConversationMessage(firstByChat.get(m.chatId), m));
    if (isConversationMessage(m)) chatsWithHistory.add(m.chatId);
    if (isConversationOutgoing(m)) chatsWithOutgoing.add(m.chatId);
    if (m.mediaType === "system" || m.systemKind) continue;
    if (m.direction === "in" || isConversationOutgoing(m)) {
      if (!pendingByChat.has(m.chatId) || m.sentAt >= pendingByChat.get(m.chatId)!.at) {
        pendingByChat.set(m.chatId, { at: m.sentAt, incoming: m.direction === "in" });
      }
    }
    const prev = lastAt.get(m.chatId);
    if (!prev || m.sentAt >= prev) {
      lastAt.set(m.chatId, m.sentAt);
      lastBody.set(m.chatId, m.body || "");
      lastDirection.set(m.chatId, m.direction);
    }
  }
  if (!lastAt.size && !chatsWithOutgoing.size && !successfulAt.size) return chats;
  let changed = false;
  const next = chats.map((ch) => {
    const needOutgoing = chatsWithOutgoing.has(ch.id) && !ch.hasOutgoingHistory;
    const needHistory = chatsWithHistory.has(ch.id) && !ch.hasMessageHistory;
    const firstConversationMessage = firstByChat.get(ch.id);
    const needFirst = firstConversationMessage !== ch.firstConversationMessage;
    const lastSuccessfulOutgoing=successfulAt.get(ch.id);
    const needSuccessful=lastSuccessfulOutgoing&&(Date.parse(lastSuccessfulOutgoing.at)>(Date.parse(ch.lastSuccessfulOutgoing?.at||"")||0));
    const at = lastAt.get(ch.id);
    if (!at) {
      if (!needOutgoing && !needHistory && !needSuccessful && !needFirst) return ch;
      changed = true;
      return {
        ...ch,
        firstConversationMessage,
        hasOutgoingHistory: needOutgoing ? true : ch.hasOutgoingHistory,
        hasMessageHistory: needHistory ? true : ch.hasMessageHistory,
        lastSuccessfulOutgoing: needSuccessful ? lastSuccessfulOutgoing : ch.lastSuccessfulOutgoing,
      };
    }
    const body = lastBody.get(ch.id);
    const direction = lastDirection.get(ch.id);
    const needTime = !ch.updatedAt || at > ch.updatedAt;
    // A non-empty preview can still be stale (e.g. live message arrived after
    // the contact snapshot). Keep it aligned with the newest transcript row.
    const needBody = body &&
      (at >= (ch.updatedAt || "") && body !== ch.lastMessage ||
        !(ch.lastMessage || "").trim() ||
        (ch.lastMessage || "").startsWith("["));
    const needDirection = direction && ch.lastMessageDirection !== direction;
    const pending = pendingByChat.get(ch.id);
    const needPending = ch.replyPendingSince === undefined && pending;
    if (!needTime && !needBody && !needDirection && !needOutgoing && !needPending && !needHistory && !needSuccessful && !needFirst) return ch;
    changed = true;
    return {
      ...ch,
      updatedAt: needTime ? at : ch.updatedAt,
      lastMessage: needBody ? body! : ch.lastMessage,
      lastMessageDirection: needDirection ? direction : ch.lastMessageDirection,
      hasOutgoingHistory: needOutgoing ? true : ch.hasOutgoingHistory,
      firstConversationMessage,
      hasMessageHistory: needHistory ? true : ch.hasMessageHistory,
      lastSuccessfulOutgoing:needSuccessful?lastSuccessfulOutgoing:ch.lastSuccessfulOutgoing,
      replyPendingSince: needPending ? (pending.incoming ? pending.at : "") : ch.replyPendingSince,
    };
  });
  return changed ? next : chats;
}
