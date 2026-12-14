import { createContactDeltaPublisher } from "./contactStore.mjs";
import { isHumanName } from "./jidUtils.mjs";

const HISTORY_SPOOL_FLUSH_BYTES = 8 * 1024 * 1024;
const HISTORY_MSG_CHUNK = 80;
const HISTORY_CONTACT_CHUNK = 120;

function collectLightweightHistoryItems(historyMessages, ingestMessage) {
  const batchItems = [];
  for (const rawMessage of historyMessages) {
    const ingestedItem = ingestMessage(rawMessage);
    if (!ingestedItem) continue;
    // Never inline large base64 payloads onto the event stream; fetch on demand via /message/media.
    if (
      ingestedItem.mediaUrl &&
      typeof ingestedItem.mediaUrl === "string" &&
      ingestedItem.mediaUrl.startsWith("data:") &&
      ingestedItem.mediaUrl.length > 8_000
    ) {
      ingestedItem.mediaUrl = "";
      ingestedItem.mediaPending = true;
    }
    batchItems.push(ingestedItem);
  }
  return batchItems;
}

function backfillMissingDisplayNames(batchItems, { lookupStoredName, messages, contacts, mergeHumanName }) {
  for (const messageItem of batchItems) {
    if (isHumanName(messageItem.displayName)) continue;
    const resolvedName = lookupStoredName(messageItem.jid, messageItem.channelAddress);
    if (!resolvedName) continue;
    messageItem.displayName = resolvedName;
    messages.set(messageItem.id, messageItem);
    const contactRecord = contacts.get(messageItem.jid) || contacts.get(messageItem.channelAddress);
    if (contactRecord) mergeHumanName(contactRecord, resolvedName);
  }
}

/**
 * Attach Baileys contact, group, chat, LID mapping, and history sync listeners for one socket.
 */
export function attachHistoryAndContactEvents(sock, ctx) {
  const {
    contacts,
    messages,
    directory,
    rememberLidPn,
    enrichContact,
    mergeHumanName,
    lookupStoredName,
    contactPayload,
    ingestMessage,
    cacheGroupMetadata,
    scheduleAvatarsForActive,
    eventSpool,
    push,
    syncDbg,
    isDisposed,
  } = ctx;

  let contactsPushTimer = null;
  let postHistoryTimer = null;
  let historySyncQueue = Promise.resolve();
  const publishContacts = createContactDeltaPublisher((items) => {
    push("contacts.sync", { items, source: "contacts" });
  });

  function scheduleContactsPush() {
    if (isDisposed()) return;
    clearTimeout(contactsPushTimer);
    contactsPushTimer = setTimeout(() => {
      contactsPushTimer = null;
      if (isDisposed()) return;
      const snap = directory.snapshot();
      publishContacts(snap.contacts);
    }, 400);
  }

  directory.setLiveScheduleContactsPush(scheduleContactsPush);

  function clearTimers() {
    clearTimeout(contactsPushTimer);
    contactsPushTimer = null;
    clearTimeout(postHistoryTimer);
    postHistoryTimer = null;
  }

  function pushContactUpdate(contactRecord, source = "enrich") {
    if (!contactRecord) return;
    const payload = contactPayload(contactRecord);
    if (payload) push("contacts.sync", { items: [payload], source });
  }

  async function publishChunkedHistoryContacts(contactRows, flushHistory) {
    const contactTotal = Math.max(1, Math.ceil(contactRows.length / HISTORY_CONTACT_CHUNK));
    for (let offset = 0; offset < contactRows.length; offset += HISTORY_CONTACT_CHUNK) {
      push("contacts.sync", {
        items: contactRows.slice(offset, offset + HISTORY_CONTACT_CHUNK),
        source: "history",
        historyChunk: { index: Math.floor(offset / HISTORY_CONTACT_CHUNK), total: contactTotal },
      });
      if (eventSpool.health.pendingBytes >= HISTORY_SPOOL_FLUSH_BYTES) await flushHistory();
    }
  }

  async function publishChunkedHistoryMessages(batchItems, flushHistory) {
    if (!batchItems.length) {
      // Emit an empty batch marker so the frontend knows the history event arrived.
      push("messages.sync", {
        items: [],
        source: "history",
        live: false,
        historyChunk: { index: 0, total: 1 },
      });
      return;
    }
    const msgTotal = Math.max(1, Math.ceil(batchItems.length / HISTORY_MSG_CHUNK));
    for (let offset = 0; offset < batchItems.length; offset += HISTORY_MSG_CHUNK) {
      push("messages.sync", {
        items: batchItems.slice(offset, offset + HISTORY_MSG_CHUNK),
        source: "history",
        live: false,
        historyChunk: { index: Math.floor(offset / HISTORY_MSG_CHUNK), total: msgTotal },
      });
      if (eventSpool.health.pendingBytes >= HISTORY_SPOOL_FLUSH_BYTES) await flushHistory();
    }
  }

  function schedulePostHistoryEnrich() {
    clearTimeout(postHistoryTimer);
    postHistoryTimer = setTimeout(() => {
      postHistoryTimer = null;
      if (isDisposed()) return;
      void runPostHistoryEnrich();
    }, 800);
    postHistoryTimer.unref?.();
  }

  async function runPostHistoryEnrich() {
    const recentContacts = [...contacts.values()]
      .filter((item) => item.lastMessage || item.updatedAt)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, 80);
    for (const item of recentContacts) {
      if (isDisposed()) return;
      await enrichContact(item.jid, item.displayName, item.pnJid || item.phoneE164 || "");
    }
    if (isDisposed()) return;
    scheduleAvatarsForActive(24);
    const enrichedSnap = directory.snapshot();
    const enrichedRows = (enrichedSnap.contacts || []).slice(0, 200);
    for (let offset = 0; offset < enrichedRows.length; offset += HISTORY_CONTACT_CHUNK) {
      push("contacts.sync", {
        items: enrichedRows.slice(offset, offset + HISTORY_CONTACT_CHUNK),
        source: "enrich",
      });
    }
  }

  async function handleHistorySync(historyPayload) {
    if (isDisposed()) return;
    let canFlushHistory = true;
    const flushHistory = async () => {
      if (!canFlushHistory) return;
      try {
        await eventSpool.flush();
      } catch (error) {
        canFlushHistory = false;
        syncDbg("history spool flush failed", { error: String(error) });
      }
    };
    const { chats = [], contacts: people = [], messages: history = [], lidPnMappings = [] } = historyPayload || {};
    syncDbg("messaging-history.set", {
      chats: chats.length,
      people: people.length,
      history: history.length,
      lidMaps: (lidPnMappings || []).length,
      memContactsBefore: contacts.size,
      memMessagesBefore: messages.size,
    });
    for (const mapping of lidPnMappings || []) {
      if (mapping?.lid && mapping?.pn) rememberLidPn(mapping.lid, mapping.pn);
    }
    for (const person of people) directory.upsertWaContact(person);
    for (const chat of chats) directory.applyChatRecord(chat);
    const batchItems = collectLightweightHistoryItems(history, ingestMessage);
    for (const person of people) directory.upsertWaContact(person);
    backfillMissingDisplayNames(batchItems, { lookupStoredName, messages, contacts, mergeHumanName });
    const historySnap = directory.snapshot();
    await publishChunkedHistoryContacts(historySnap.contacts || [], flushHistory);
    await publishChunkedHistoryMessages(batchItems, flushHistory);
    await flushHistory();
    schedulePostHistoryEnrich();
  }

  function handleUpsertMany(items, handler) {
    let updatedCount = 0;
    for (const entry of items || []) {
      if (handler(entry)) updatedCount += 1;
    }
    if (updatedCount) scheduleContactsPush();
  }

  sock.ev.on("contacts.upsert", (items) => handleUpsertMany(items, directory.upsertWaContact));
  sock.ev.on("contacts.update", (items) => handleUpsertMany(items, directory.upsertWaContact));
  sock.ev.on("groups.upsert", (items) => {
    handleUpsertMany(items, (group) => {
      cacheGroupMetadata(group);
      return directory.upsertWaGroup(group);
    });
  });
  sock.ev.on("groups.update", (items) => {
    handleUpsertMany(items, (group) => {
      cacheGroupMetadata(group);
      return directory.upsertWaGroup(group);
    });
  });
  sock.ev.on("group-participants.update", ({ id }) => {
    if (id) void sock.groupMetadata(id).then(cacheGroupMetadata).catch(() => {});
  });
  sock.ev.on("lid-mapping.update", ({ lid, pn }) => {
    if (!lid || !pn) return;
    rememberLidPn(lid, pn);
    void enrichContact(lid, "", pn).then((contactRecord) => pushContactUpdate(contactRecord, "lid-map"));
  });
  sock.ev.on("chats.upsert", (items) => {
    let appliedCount = 0;
    for (const chat of items || []) {
      if (directory.applyChatRecord(chat)) appliedCount += 1;
    }
    const recoveredItems = directory.recoverChatLastMessages(items, "chats.upsert");
    if (appliedCount) {
      push("contacts.sync", { items: directory.snapshot().contacts.slice(0, 200), source: "chats" });
    }
    if (recoveredItems.length) {
      push("messages.sync", { items: recoveredItems, live: false, source: "chats.upsert" });
    }
  });
  sock.ev.on("chats.update", (items) => {
    for (const chat of items || []) directory.applyChatRecord(chat);
    const recoveredItems = directory.recoverChatLastMessages(items, "chats.update");
    if (recoveredItems.length) {
      push("messages.sync", { items: recoveredItems, live: true, source: "chats.update" });
    }
  });
  sock.ev.on("messaging-history.set", (historyPayload) => {
    historySyncQueue = historySyncQueue
      .then(() => handleHistorySync(historyPayload))
      .catch((error) => console.error("[sync] history processing failed", error));
  });

  return { clearTimers, scheduleContactsPush };
}
