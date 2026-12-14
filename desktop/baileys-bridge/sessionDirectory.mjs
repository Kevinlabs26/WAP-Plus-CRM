import { proto } from "baileys";
import { normalizeGroupMetadata } from "./groupMeta.mjs";
import { isHumanName, isLidJid, phoneFromJid } from "./jidUtils.mjs";
import { extractChatLastMessages } from "./messageIngest.mjs";
import { hydrateSessionGroupSubjects } from "./sessionGroupHydration.mjs";

/**
 * Pick the highest-priority human-readable display name from a Baileys contact or chat item.
 */
export function selectContactDisplayName(item) {
  const candidates = [
    item?.name,
    item?.displayName,
    item?.subject,
    item?.notify,
    item?.verifiedName,
    item?.pushName,
    item?.username,
  ];
  return (
    candidates.find((value) => isHumanName(value)) ||
    candidates.find((value) => typeof value === "string" && value.trim()) ||
    ""
  );
}

function mergeDedupedContactRow(previousRow, incomingRow) {
  const previousIsHuman = isHumanName(previousRow.displayName);
  const incomingIsHuman = isHumanName(incomingRow.displayName);
  return {
    ...previousRow,
    ...incomingRow,
    displayName: incomingIsHuman
      ? incomingRow.displayName
      : previousIsHuman
        ? previousRow.displayName
        : incomingRow.displayName || previousRow.displayName,
    phoneE164: incomingRow.phoneE164 || previousRow.phoneE164,
    channelAddress: previousRow.channelAddress?.includes("@lid")
      ? previousRow.channelAddress
      : incomingRow.channelAddress || previousRow.channelAddress,
    avatarUrl: incomingRow.avatarUrl || previousRow.avatarUrl,
    lastMessage: incomingRow.lastMessage || previousRow.lastMessage,
    updatedAt: Math.max(incomingRow.updatedAt || 0, previousRow.updatedAt || 0),
  };
}

/**
 * Manage contact/chat record normalization, snapshot deduplication, and group subject hydration.
 */
export function createSessionDirectory({
  contacts,
  messages,
  isSelfJid,
  upsertContact,
  rememberLidPn,
  contactPayload,
  ingestMessage,
  groupService,
  getSocket,
  getConnection,
  push,
  syncDbg,
}) {
  let liveScheduleContactsPush = null;

  function setLiveScheduleContactsPush(schedulerFn) {
    liveScheduleContactsPush = schedulerFn;
  }

  function invokeScheduleContactsPush() {
    if (typeof liveScheduleContactsPush !== "function") return false;
    liveScheduleContactsPush();
    return true;
  }

  function upsertWaContact(item) {
    if (!item?.id) return null;
    const contactJid = item.id;
    const phoneHint =
      item.phoneNumber ||
      (String(contactJid).endsWith("@s.whatsapp.net") || String(contactJid).endsWith("@c.us")
        ? contactJid
        : "");
    if (isLidJid(contactJid) && item.phoneNumber) rememberLidPn(contactJid, item.phoneNumber);
    else if (item.lid && item.phoneNumber) rememberLidPn(item.lid, item.phoneNumber);
    else if (item.lid && !isLidJid(contactJid)) rememberLidPn(item.lid, contactJid);
    return upsertContact(contactJid, selectContactDisplayName(item), phoneHint);
  }

  function upsertWaGroup(groupItem) {
    const groupId = groupItem?.id || groupItem?.jid;
    if (!String(groupId || "").endsWith("@g.us")) return null;
    const normalized = normalizeGroupMetadata(groupItem);
    if (normalized) return groupService.applyGroupSummary(normalized) || null;
    const contactRecord = upsertContact(
      groupId,
      groupItem.subject || groupItem.name || groupItem.displayName || ""
    );
    if (!contactRecord) return null;
    contactRecord.isGroup = true;
    if (Array.isArray(groupItem.participants)) {
      contactRecord.participantCount = groupItem.participants.length;
    }
    if (groupItem.owner) contactRecord.groupOwner = groupItem.owner;
    contacts.set(groupId, contactRecord);
    return contactRecord;
  }

  function applyChatRecord(chatItem) {
    if (!chatItem) return null;
    const chatId = chatItem.id || chatItem.jid;
    if (!chatId) return null;
    const pnJid = chatItem.pnJid || chatItem.phoneNumber || chatItem.pn || "";
    const lidJid = chatItem.lidJid || chatItem.accountLid || "";
    const displayName = selectContactDisplayName(chatItem);
    if (isLidJid(chatId) && pnJid) rememberLidPn(chatId, pnJid);
    else if (lidJid && (pnJid || String(chatId).endsWith("@s.whatsapp.net"))) {
      rememberLidPn(lidJid, pnJid || chatId);
    }
    const contactRecord = upsertContact(chatId, displayName, pnJid || phoneFromJid(chatId) || "");
    if (!contactRecord) return null;
    const rawTimestamp =
      Number(chatItem.conversationTimestamp) ||
      Number(chatItem.conversationTimestampMs) ||
      Number(chatItem.lastMsgTimestamp) ||
      0;
    const previewText =
      (typeof chatItem.lastMessage === "string" && chatItem.lastMessage) ||
      chatItem.lastMsg?.message?.conversation ||
      chatItem.lastMsg?.message?.extendedTextMessage?.text ||
      "";
    if (previewText && String(previewText).trim()) {
      contactRecord.lastMessage = String(previewText).trim().slice(0, 500);
    }
    if (rawTimestamp) {
      const epochMs = rawTimestamp < 1e12 ? rawTimestamp * 1000 : rawTimestamp;
      contactRecord.updatedAt = Math.max(contactRecord.updatedAt || 0, epochMs);
    }
    contacts.set(contactRecord.jid || chatId, contactRecord);
    if (pnJid) {
      const fullPnJid = String(pnJid).includes("@") ? pnJid : `${String(pnJid).replace(/\D/g, "")}@s.whatsapp.net`;
      const pnContact = upsertContact(fullPnJid, displayName, pnJid);
      if (pnContact) {
        if (!pnContact.lastMessage) pnContact.lastMessage = contactRecord.lastMessage;
        pnContact.updatedAt = Math.max(pnContact.updatedAt || 0, contactRecord.updatedAt || 0);
      }
    }
    return contactRecord;
  }

  function recoverChatLastMessages(chats, source) {
    const recoveredItems = [];
    for (const rawMessage of extractChatLastMessages(chats)) {
      const msgId = rawMessage.key.id;
      const cachedMsg = messages.get(msgId);
      const ingestedItem =
        rawMessage.status >= proto.WebMessageInfo.Status.DELIVERY_ACK || rawMessage.userReceipt?.length
          ? ingestMessage(rawMessage) || cachedMsg
          : cachedMsg || ingestMessage(rawMessage);
      if (ingestedItem) recoveredItems.push(ingestedItem);
    }
    if (recoveredItems.length) {
      syncDbg("recover chat last messages", {
        source,
        chats: chats?.length || 0,
        recovered: recoveredItems.length,
      });
    }
    return recoveredItems;
  }

  function purgeSelfContacts() {
    for (const [entryKey, contactItem] of [...contacts.entries()]) {
      if (
        isSelfJid(entryKey) ||
        isSelfJid(contactItem?.jid) ||
        isSelfJid(contactItem?.pnJid) ||
        isSelfJid(contactItem?.lidJid)
      ) {
        contacts.delete(entryKey);
      }
    }
  }

  function snapshot() {
    const mapSizeBefore = contacts.size;
    purgeSelfContacts();
    const dedupedByKey = new Map();
    let skippedSelfCount = 0;
    let skippedPayloadCount = 0;
    for (const contactItem of contacts.values()) {
      if (isSelfJid(contactItem.jid) || isSelfJid(contactItem.lidJid) || isSelfJid(contactItem.pnJid)) {
        skippedSelfCount += 1;
        continue;
      }
      const dedupeKey = contactItem.lidJid || contactItem.phoneE164 || contactItem.pnJid || contactItem.jid;
      const serializedRow = contactPayload(contactItem);
      if (!serializedRow) {
        skippedPayloadCount += 1;
        continue;
      }
      const previousRow = dedupedByKey.get(dedupeKey);
      dedupedByKey.set(
        dedupeKey,
        previousRow ? mergeDedupedContactRow(previousRow, serializedRow) : serializedRow
      );
    }
    const outputContacts = [...dedupedByKey.values()];
    syncDbg("snapshot", {
      mapBefore: mapSizeBefore,
      mapAfter: contacts.size,
      deduped: outputContacts.length,
      withLastMessage: outputContacts.filter((c) => c.lastMessage && String(c.lastMessage).trim()).length,
      messages: messages.size,
      skippedSelf: skippedSelfCount,
      skippedPayload: skippedPayloadCount,
      sample: outputContacts.slice(0, 3).map((c) => ({
        name: c.displayName,
        phone: c.phoneE164,
        jid: c.jid,
        lm: c.lastMessage ? String(c.lastMessage).slice(0, 30) : "",
      })),
    });
    return {
      contacts: outputContacts.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)),
      messages: [...messages.values()].sort((a, b) => a.sentAt - b.sentAt),
    };
  }

  function hydrateGroupSubjects(opts = {}) {
    return hydrateSessionGroupSubjects(opts, {
      contacts, upsertWaGroup, getSocket, getConnection,
      snapshot, invokeScheduleContactsPush, push, syncDbg,
    });
  }

  return {
    setLiveScheduleContactsPush,
    invokeScheduleContactsPush,
    upsertWaContact,
    upsertWaGroup,
    applyChatRecord,
    recoverChatLastMessages,
    snapshot,
    purgeSelfContacts,
    hydrateGroupSubjects,
  };
}
