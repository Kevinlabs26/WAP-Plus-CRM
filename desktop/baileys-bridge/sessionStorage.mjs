import { rename, stat } from "node:fs/promises";
import { createDeletionJournal } from "./deletionJournal.mjs";
import { createRecentRecipientReceipts } from "./deliveryReceipts.mjs";
import { createEventSpool } from "./eventSpool.mjs";
import { BoundedMessageMap, detachMessageBuffers } from "./messageStore.mjs";
import { createRawMediaStore } from "./rawMediaStore.mjs";

const MAX_RAW_CACHE_BYTES_PER_INDEX = 512 * 1024 * 1024;
const GROUP_METADATA_TTL_MS = 5 * 60_000;

/**
 * Migrate legacy `<authDir>/sync-events` to `<authDir>-sync-events` before opening the spool.
 */
export async function prepareSyncDirectory(authDir) {
  const syncDirectory = `${authDir}-sync-events`;
  try {
    await stat(`${authDir}/sync-events`);
    let targetExists = false;
    try {
      await stat(syncDirectory);
      targetExists = true;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (targetExists) {
      throw Error("Two sync caches exist; keeping original files until the directory conflict is resolved");
    }
    await rename(`${authDir}/sync-events`, syncDirectory);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return syncDirectory;
}

/**
 * Create a bounded in-memory TTL cache compatible with Baileys retry counters.
 */
export function createMemoryCache(ttlMs, maxEntries = 5000) {
  const cachedEntries = new Map();
  const cacheApi = {
    get(cacheKey) {
      const entryKey = String(cacheKey);
      const entry = cachedEntries.get(entryKey);
      if (!entry || entry.expiresAt <= Date.now()) {
        cachedEntries.delete(entryKey);
        return undefined;
      }
      return entry.value;
    },
    set(cacheKey, value) {
      const entryKey = String(cacheKey);
      cachedEntries.delete(entryKey);
      cachedEntries.set(entryKey, { value, expiresAt: Date.now() + ttlMs });
      while (cachedEntries.size > maxEntries) {
        cachedEntries.delete(cachedEntries.keys().next().value);
      }
      return cacheApi;
    },
    delete(cacheKey) {
      return cachedEntries.delete(String(cacheKey));
    },
    clear() {
      cachedEntries.clear();
    },
    flushAll() {
      cachedEntries.clear();
    },
  };
  return cacheApi;
}

/**
 * Ignore broadcast stories and newsletter JIDs during sync and realtime handling.
 */
export function isIgnoredJid(jid) {
  const normalizedJid = String(jid || "").toLowerCase();
  return (
    normalizedJid === "status@broadcast" ||
    normalizedJid.endsWith("@broadcast") ||
    normalizedJid.endsWith("@newsletter")
  );
}

function buildRawWaLookupKey(messageKey) {
  const messageId = String(messageKey?.id || "").trim();
  if (!messageId) return "";
  return messageKey?.remoteJid ? `${messageKey.remoteJid}:${messageId}` : messageId;
}

function normalizeCompareJid(rawJid) {
  const normalized = String(rawJid || "").trim().toLowerCase();
  const atIndex = normalized.indexOf("@");
  if (atIndex <= 0) return normalized;
  const userPart = normalized.slice(0, atIndex).split(":")[0];
  return `${userPart}${normalized.slice(atIndex)}`;
}

/**
 * Verify that a cached Baileys message key matches the chat, ID, and ownership requested by protocol lookups.
 * Prevents retry receipt spoofing (GHSA-mchp-4q3r-rw7m) and cross-chat message leakage via getMessage.
 */
export function matchesProtocolMessageKey(storedKey, requestedKey) {
  if (!storedKey || !requestedKey) return false;
  const requestedId = String(requestedKey.id || "").trim();
  const storedId = String(storedKey.id || "").trim();
  const requestedChat = normalizeCompareJid(requestedKey.remoteJid);
  const storedChat = normalizeCompareJid(storedKey.remoteJid);
  if (!requestedId || !storedId || !requestedChat || !storedChat) return false;
  if (storedId !== requestedId || storedChat !== requestedChat) return false;
  if (typeof requestedKey.fromMe === "boolean" && Boolean(storedKey.fromMe) !== requestedKey.fromMe) {
    return false;
  }
  return true;
}

/**
 * Allocate isolated per-account encrypted spools, journals, and bounded caches.
 */
export async function createSessionStorage({ authDir, masterKeyBuffer, onPause }) {
  const syncDirectory = await prepareSyncDirectory(authDir);
  const eventSpool = await createEventSpool(syncDirectory, masterKeyBuffer, { onPause });
  const deletionJournal = createDeletionJournal(authDir);

  const contacts = new Map();
  // Runtime cache only; SQLite owns full CRM history, so cap to bound sidecar RAM.
  const messages = new BoundedMessageMap(20_000);
  const recentRecipientReceipts = createRecentRecipientReceipts();
  const labels = new Map();
  const chatLabelIds = new Map();
  const products = new Map();
  const rawWaByMsgId = new BoundedMessageMap(2000, 32 * 1024 * 1024);
  const rawMediaStore = createRawMediaStore(
    `${authDir}/media-index`,
    4000,
    MAX_RAW_CACHE_BYTES_PER_INDEX
  );
  const rawWaStore = createRawMediaStore(
    `${authDir}/message-index`,
    20_000,
    MAX_RAW_CACHE_BYTES_PER_INDEX
  );
  const msgRetryCounterCache = createMemoryCache(10 * 60_000, 10_000);
  const groupMetadataCache = new Map();

  function rememberRawWa(cacheKey, waMessage) {
    if (!cacheKey || !waMessage) return;
    const compactMessage = detachMessageBuffers(waMessage);
    rawWaByMsgId.set(cacheKey, compactMessage);
    void rawWaStore.save(cacheKey, compactMessage);
  }

  function rememberRawMedia(messageId, waMessage) {
    if (messageId && waMessage) {
      void rawMediaStore.save(messageId, waMessage);
    }
  }

  async function getRawWaByKey(messageKey) {
    const compositeKey = buildRawWaLookupKey(messageKey);
    const directHit = rawWaByMsgId.get(compositeKey) || rawWaByMsgId.get(messageKey?.id);
    if (directHit) return directHit;
    const storedMessage =
      (await rawWaStore.load(compositeKey)) ||
      (await rawWaStore.load(messageKey?.id));
    if (storedMessage) {
      rawWaByMsgId.set(compositeKey || messageKey?.id, storedMessage);
    }
    return storedMessage;
  }

  async function getProtocolMessageForKey(messageKey) {
    const rawEnvelope = await getRawWaByKey(messageKey);
    if (!rawEnvelope || !matchesProtocolMessageKey(rawEnvelope.key, messageKey)) {
      return undefined;
    }
    return rawEnvelope.message || undefined;
  }

  function findStoredMessageByKey(messageKey) {
    if (!messageKey?.id) return null;
    const directHit = messages.get(messageKey.id);
    if (directHit) return directHit;
    for (const storedItem of messages.values()) {
      if (storedItem?.waKey?.id === messageKey.id || storedItem?.id === messageKey.id) {
        return storedItem;
      }
    }
    return null;
  }

  async function closeStores() {
    msgRetryCounterCache.clear();
    groupMetadataCache.clear();
    contacts.clear();
    messages.clear();
    labels.clear();
    chatLabelIds.clear();
    products.clear();
    rawWaByMsgId.clear();
    try {
      await eventSpool.flush?.();
    } catch {
      /* ignore flush error during session teardown */
    }
  }

  return {
    authDir,
    syncDirectory,
    eventSpool,
    deletionJournal,
    contacts,
    messages,
    recentRecipientReceipts,
    labels,
    chatLabelIds,
    products,
    rawWaByMsgId,
    rawMediaStore,
    rawWaStore,
    msgRetryCounterCache,
    groupMetadataCache,
    groupMetadataTtlMs: GROUP_METADATA_TTL_MS,
    rememberRawWa,
    rememberRawMedia,
    getRawWaByKey,
    getProtocolMessageForKey,
    findStoredMessageByKey,
    closeStores,
  };
}
