import { getBinaryNodeChildren, jidNormalizedUser, proto } from "baileys";
import { attachBlocklistEvents } from "./blocklistService.mjs";
import { attachChatLifecycleEvents } from "./chatLifecycleEvents.mjs";
import { directReceiptAlternate, strongerReceipt } from "./deliveryReceipts.mjs";
import { attachGroupParticipantEvents, liveGroupJoin } from "./groupEvents.mjs";
import { attachGroupJoinRequestEvents } from "./groupJoinRequestEvents.mjs";
import { attachHistoryStatusEvents } from "./historyStatusEvents.mjs";
import { attachMessageLifecycleEvents } from "./messageLifecycleEvents.mjs";
import { buildPresencePush } from "./presenceHandler.mjs";
import { sendRejectionCode, sendRejectionReason } from "./sendAcknowledgement.mjs";

function stripLargeInlineMedia(items) {
  return items.map((item) => {
    if (
      item?.mediaUrl &&
      typeof item.mediaUrl === "string" &&
      item.mediaUrl.startsWith("data:") &&
      item.mediaUrl.length > 8_000
    ) {
      return { ...item, mediaUrl: "", mediaPending: true };
    }
    return item;
  });
}

function collectUpsertContacts(items, contacts, contactPayload) {
  const contactItems = [];
  const seenKeys = new Set();
  for (const messageItem of items) {
    if (messageItem.kind === "reaction") continue;
    const contactRecord =
      contacts.get(messageItem.jid) ||
      contacts.get(messageItem.channelAddress) ||
      (messageItem.phoneE164 &&
        [...contacts.values()].find((entry) => entry.phoneE164 === messageItem.phoneE164));
    if (!contactRecord) continue;
    const dedupeKey = contactRecord.lidJid || contactRecord.phoneE164 || contactRecord.jid;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    const serialized = contactPayload(contactRecord);
    if (serialized) contactItems.push(serialized);
  }
  return contactItems;
}

function buildEditedMessageItem(updateEntry) {
  const key = updateEntry?.key;
  const edited = updateEntry?.update?.message?.editedMessage?.message;
  const body = edited?.conversation ?? edited?.extendedTextMessage?.text;
  if (!key?.id || !key.remoteJid || typeof body !== "string" || !body.trim()) return null;
  const timestamp = Number(updateEntry.update.messageTimestamp);
  const editedAt = Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0;
  return {
    id: key.id,
    remoteJid: key.remoteJid,
    fromMe: Boolean(key.fromMe),
    body: body.slice(0, 20_000),
    editedAt,
  };
}

function buildStatusAckItem(updateEntry) {
  const key = updateEntry?.key;
  const statusCode = updateEntry?.update?.status;
  if (!key?.id || !key.remoteJid || key.fromMe !== true) return null;
  const statusEnum = proto.WebMessageInfo.Status;
  const ack = {
    [statusEnum.ERROR]: "failed",
    [statusEnum.SERVER_ACK]: "server",
  }[statusCode];
  if (!ack) return null;
  const rejectionCode = sendRejectionCode(updateEntry.update.messageStubParameters?.[0]);
  return {
    id: key.id,
    remoteJid: jidNormalizedUser(key.remoteJid),
    fromMe: true,
    status: statusCode,
    ack,
    ...(ack === "failed" ? { rejectionCode, error: sendRejectionReason(rejectionCode) } : {}),
  };
}

/**
 * Attach Baileys realtime socket listeners (groups, messages, receipts, labels, presence).
 */
export function attachRealtimeSocketHandlers(sock, ctx) {
  const {
    contacts,
    messages,
    labels,
    chatLabelIds,
    recentRecipientReceipts,
    groupMetadataCache,
    groupService,
    blocklistService,
    isSelfJid,
    isIgnoredJid,
    upsertContact,
    resolvePnJid,
    findContactByAnyJid,
    contactPayload,
    ingestMessage,
    scheduleContactsPush,
    push,
    logger,
    recordPresenceDebug,
    getGeneration,
    activeGeneration,
  } = ctx;

  const lookupName = (jid) => contacts.get(jid)?.displayName || "";
  const applyGroupSummary = (norm) => groupService.applyGroupSummary(norm);

  attachGroupParticipantEvents(sock, {
    getSocket: () => sock,
    resolvePnJid,
    getCachedParticipants: (jid) => groupMetadataCache.get(jid)?.value?.participants,
    contacts,
    messages,
    upsertContact,
    applyGroupSummary,
    scheduleContactsPush,
    push,
    lookupName,
  });
  attachGroupJoinRequestEvents(sock, {
    contacts,
    messages,
    upsertContact,
    applyGroupSummary,
    scheduleContactsPush,
    push,
    lookupName,
  });
  attachMessageLifecycleEvents(sock, { push, messages });
  attachChatLifecycleEvents(sock, { push, contacts });
  attachHistoryStatusEvents(sock, { push });
  attachBlocklistEvents(sock, blocklistService);

  sock.ev.on("labels.edit", (label) => {
    if (!label?.id) return;
    if (label.deleted) {
      labels.delete(label.id);
      for (const ids of chatLabelIds.values()) ids.delete(label.id);
      return;
    }
    labels.set(label.id, {
      id: label.id,
      name: String(label.name || "").trim(),
      color: Number(label.color) || 0,
      predefinedId: label.predefinedId,
    });
  });

  sock.ev.on("labels.association", ({ association, type }) => {
    if (association?.type !== "label_jid") return;
    const { chatId: jid, labelId } = association;
    if (!jid || !labelId) return;
    const ids = chatLabelIds.get(jid) || new Set();
    if (type === "remove") ids.delete(labelId);
    else ids.add(labelId);
    if (ids.size) chatLabelIds.set(jid, ids);
    else chatLabelIds.delete(jid);
  });

  sock.ev.on("messages.upsert", ({ messages: incoming, type }) => {
    for (const message of incoming || []) {
      const joinEvent = liveGroupJoin(message, type, proto.WebMessageInfo.StubType, isSelfJid);
      if (joinEvent) push("messages.sync", { ...joinEvent, items: [], live: true, source: "group-welcome-live" });
    }
    const items = (incoming || []).map(ingestMessage).filter(Boolean);
    if (!items.length) return;
    const contactItems = collectUpsertContacts(items, contacts, contactPayload);
    if (contactItems.length) push("contacts.sync", { items: contactItems, source: "message" });
    push("messages.sync", {
      items: stripLargeInlineMedia(items),
      live: type === "notify" || type === "append" || !type,
      source: type || "upsert",
    });
  });

  // Use messages.update for server ACKs. Keep recipient ACKs on CB:receipt,
  // where sender/read-self can be excluded before publishing delivery state.
  sock.ev.on("messages.update", (updates) => {
    if (!Array.isArray(updates) || !updates.length) return;
    const ackItems = [];
    const editedItems = [];
    for (const entry of updates) {
      const editedItem = buildEditedMessageItem(entry);
      if (editedItem) editedItems.push(editedItem);
      const ackItem = buildStatusAckItem(entry);
      if (ackItem) ackItems.push(ackItem);
    }
    if (editedItems.length) push("messages.edit", { items: editedItems });
    if (ackItems.length) push("messages.ack", { items: ackItems, source: "messages.update" });
  });

  // Raw receipts distinguish recipient delivery from sender and read-self updates.
  sock.ws.on("CB:receipt", async (node) => {
    const { id, from, type, participant, recipient } = node.attrs;
    if (!id || !from || recipient || isSelfJid(participant || from)) return;
    if (isIgnoredJid(from) || (from.endsWith("@g.us") && !participant)) return;
    const ack = type === undefined ? "delivered" : type === "read" ? "read" : type === "played" ? "played" : "";
    if (!ack) return;
    const remoteJid = jidNormalizedUser(from);
    if (!remoteJid) return;
    const ids = [id, ...getBinaryNodeChildren(node.content?.[0], "item").map((child) => child.attrs.id).filter(Boolean)];
    const publishAck = (targetJid, messageIds) => {
      const items = messageIds.map((msgId) => {
        const verified = recentRecipientReceipts.remember(targetJid, msgId, ack);
        const cachedMsg = messages.get(msgId);
        if (
          cachedMsg?.waKey?.fromMe === true &&
          [cachedMsg.waKey.remoteJid, cachedMsg.waKey.remoteJidAlt].some((j) => jidNormalizedUser(j) === targetJid)
        ) {
          cachedMsg.waReceiptStatus = strongerReceipt(cachedMsg.waReceiptStatus, verified);
        }
        return { id: msgId, remoteJid: targetJid, fromMe: true, ack: verified };
      });
      push("messages.ack", { items, source: "receipt" });
    };
    publishAck(remoteJid, ids);
    if (from.endsWith("@g.us")) return;
    try {
      const lid = remoteJid.endsWith("@lid")
        ? remoteJid
        : jidNormalizedUser(contacts.get(remoteJid)?.lidJid || messages.get(id)?.waKey?.remoteJid);
      if (!lid.endsWith("@lid")) return;
      const pn = jidNormalizedUser(await resolvePnJid(lid));
      if (activeGeneration() !== getGeneration()) return;
      const alternate = directReceiptAlternate(remoteJid, lid === remoteJid ? pn : pn === remoteJid ? lid : undefined);
      if (alternate && !isSelfJid(alternate)) publishAck(alternate, ids);
    } catch {
      /* direct receipt already reached the desktop */
    }
  });

  // Presence updates (typing, recording, online).
  sock.ev.on("presence.update", (update) => {
    try {
      const built = buildPresencePush(update, { findContactByAnyJid });
      if (!built) return;
      recordPresenceDebug(built);
      if (built.items.length) push("presence.update", { items: built.items, source: "baileys" });
    } catch (error) {
      logger?.debug?.({ err: String(error) }, "presence.update handler");
    }
  });
}
