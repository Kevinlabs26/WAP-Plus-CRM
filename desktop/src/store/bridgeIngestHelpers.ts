import type { MessageAckItem } from "@shared/protocol";
import type { ChatPreview, Message } from "@/types/crm";

export function ingestString(value: unknown, max = 500): string {
  return typeof value === "string"
    ? value.trim().slice(0, max).replace(/[\uD800-\uDBFF]$/u, "")
    : "";
}

export function ingestObject(
  value: unknown
): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function normalizeIngestPhone(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  // WhatsApp LID：不当作可拨打号码写入 CRM
  if (s.includes("@lid")) return "";
  if (s.includes("@s.whatsapp.net") || s.includes("@c.us")) {
    const d = s.split("@")[0].split(":")[0];
    return d && /^\d{7,15}$/.test(d) ? `+${d}` : "";
  }
  if (s.startsWith("+") && /^\+\d{7,15}$/.test(s)) return s;
  if (/^\d{7,15}$/.test(s)) return `+${s}`;
  // 超长数字串多半是内部 id
  if (/^\d{16,}$/.test(s)) return "";
  return "";
}

export function deliveryAckRank(s?: string): number {
  switch (s) {
    case "played":
      return 5;
    case "read":
      return 4;
    case "delivered":
      return 3;
    case "server":
      return 2;
    case "sent":
      return 1;
    default:
      return 0;
  }
}

export function withChatPreviewReceipt(chat: ChatPreview, message: Message): ChatPreview {
  const owner = chat.accountId || chat.phoneId;
  const status = message.deliveryStatus;
  if (!status || !owner || owner !== (message.accountId || message.deviceId) ||
      message.direction !== "out") return chat;
  const previous = chat.lastMessageReceipt;
  if (previous?.messageId === message.id &&
      (previous.status === status && previous.previewUpdatedAt === chat.updatedAt && previous.previewBody === chat.lastMessage ||
        deliveryAckRank(previous.status) >= 3 &&
        deliveryAckRank(previous.status) > deliveryAckRank(status))) return chat;
  return { ...chat, lastMessageReceipt: { messageId: message.id, sentAt: message.sentAt, body: message.body,
    status, previewUpdatedAt: chat.updatedAt, previewBody: chat.lastMessage } };
}

export function receiptRecipient(value?: string | null): string {
  const address = value?.trim().toLowerCase() || "";
  if (/^\+?\d{7,15}$/.test(address)) return address.replace(/^\+/, "") + "@s.whatsapp.net";
  return address.replace(/:\d+(?=@)/, "").replace(/@c\.us$/, "@s.whatsapp.net");
}

export function parseMessageAck(raw: unknown): MessageAckItem | undefined {
  const item = ingestObject(raw);
  if (!item || item.fromMe !== true) return;
  const id = ingestString(item.id, 300);
  const remoteJid = receiptRecipient(ingestString(item.remoteJid, 300));
  const ack = item.status === 0 ? "failed" : ingestString(item.ack, 20) ||
    (typeof item.status === "number" ? ["failed", "", "server", "delivered", "read", "played"][item.status] : "");
  if (!id || !remoteJid.includes("@") || (ack !== "failed" && !deliveryAckRank(ack))) return;
  return { id, remoteJid, fromMe: true, ack: ack as MessageAckItem["ack"],
    ...(ack === "failed" ? {error: ingestString(item.error, 200) || "WhatsApp 拒绝消息"} : {}) };
}

export function applyMessagesAck(
  messages: Message[],
  items: unknown[],
  accountId: string,
  onAck?: (message: Message) => void
): Message[] {
  if (!items.length || !accountId) return messages;
  const byKey = new Map<string, number>();
  for (const [index, message] of messages.entries()) {
    if (message.direction !== "out" || (message.accountId || message.deviceId) !== accountId) continue;
    const remoteId = message.waMessageId || message.waKey?.id;
    const id = remoteId || (!message.id.startsWith("msg-") ? message.id : "");
    if (!id) continue;
    for (const address of [message.waKey?.remoteJid || message.groupJid || message.phoneE164, message.waKey?.remoteJidAlt]) {
      const recipient = receiptRecipient(address);
      if (recipient) byKey.set(recipient + "\0" + id, index);
    }
  }

  let next = messages;
  for (const raw of items) {
    const item = parseMessageAck(raw);
    if (!item) continue;
    const index = byKey.get(item.remoteJid + "\0" + item.id);
    if (index === undefined) continue;
    const prev = next[index]!;
    const ack = item.ack;
    let message: Message;
    if (ack === "failed") {
      if (prev.waReceiptStatus || prev.waSendRejected && prev.lastError === item.error) continue;
      message = { ...prev, deliveryStatus: "failed", waSendRejected: true, lastError: item.error,
        deliveryUncertain: false, nextAttemptAt: undefined };
    } else if (ack === "delivered" || ack === "read" || ack === "played") {
      if (deliveryAckRank(ack) <= deliveryAckRank(prev.waReceiptStatus)) continue;
      message = { ...prev, deliveryStatus: ack, waReceiptStatus: ack, waSendRejected: undefined,
        lastError: undefined, deliveryUncertain: false, nextAttemptAt: undefined };
    } else {
      if (prev.waSendRejected || deliveryAckRank(ack) <= deliveryAckRank(prev.deliveryStatus)) continue;
      message = { ...prev, deliveryStatus: ack,
        ...(ack === "server" ? { lastError: undefined, deliveryUncertain: false, nextAttemptAt: undefined } : {}) };
    }
    if (next === messages) next = messages.slice();
    next[index] = message;
    onAck?.(message);
  }
  return next;
}
