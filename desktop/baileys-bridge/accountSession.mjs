import { createAvatarService } from "./avatarService.mjs";
import { createBlocklistService } from "./blocklistService.mjs";
import { createContactStore } from "./contactStore.mjs";
import { createEventStreamHub } from "./eventStream.mjs";
import { createGroupService } from "./groupService.mjs";
import { createGroupWriteService } from "./groupWriteService.mjs";
import { createSelfJidChecker } from "./jidUtils.mjs";
import { createMediaDownloader } from "./mediaDownload.mjs";
import { createMessageIngest } from "./messageIngest.mjs";
import { messageTimestampMs } from "./messageTimestamp.mjs";
import { BAILEYS_BRIDGE_PROTOCOL_VERSION, BAILEYS_LIBRARY_VERSION } from "./protocol.mjs";
import { createSessionActions } from "./sessionActions.mjs";
import { createSessionDirectory } from "./sessionDirectory.mjs";
import { buildSessionHttpDeps } from "./sessionHttpAdapter.mjs";
import { createSessionStorage, isIgnoredJid } from "./sessionStorage.mjs";
import { createSessionTransport } from "./sessionTransport.mjs";

const MAX_EVENT_BUFFER_SIZE = 2000;

function safeJsonStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Instantiate an isolated per-account Baileys session (stores, socket, SSE hub, and HTTP deps adapter).
 */
export async function createAccountSession({
  accountId,
  authDir,
  spoolKeyHex,
  token,
  port = 0,
  logger,
  syncDebugOn = false,
  whatsAppWebVersion,
}) {
  if (!/^[a-f0-9]{64}$/i.test(String(spoolKeyHex || ""))) {
    throw Error("同步缓存密钥不可用，请通过 WAP Plus CRM 桌面版启动");
  }
  const masterKeyBuffer = Buffer.from(spoolKeyHex, "hex");
  const events = [];
  let lastSnapLogAt = 0;
  let lastPresenceDebug = null;
  let presenceEventCount = 0;
  let liveSequence = 0;
  let statusRevision = 0;
  let eventsDroppedThrough = 0;
  let transportRef = null;
  let actionsRef = null;

  function syncDbg(msg, payload, opts = {}) {
    if (!syncDebugOn && !opts.force) return;
    if (msg === "snapshot" && !opts.force) {
      const now = Date.now();
      if (now - lastSnapLogAt < 5000) return;
      lastSnapLogAt = now;
    }
    const formatted = payload !== undefined ? `${msg} ${safeJsonStringify(payload)}` : msg;
    try { console.log(`[wap-sync][${accountId}] ${formatted}`); } catch { /* ignore */ }
    try { logger.info(payload || {}, `[wap-sync] ${msg}`); } catch { /* ignore */ }
  }

  const storage = await createSessionStorage({
    authDir,
    masterKeyBuffer,
    onPause: () => transportRef?.pauseForStorage(),
  });
  let sequence = storage.eventSpool.sequence;

  const eventStream = createEventStreamHub({
    getSnapshot: () => ({
      accountId,
      protocolVersion: BAILEYS_BRIDGE_PROTOCOL_VERSION,
      baileysVersion: BAILEYS_LIBRARY_VERSION,
      seq: sequence,
      liveSeq: liveSequence,
      statusRev: statusRevision,
      connection: transportRef?.getConnection() || "starting",
    }),
  });

  function notifyStatusChanged() {
    statusRevision += 1;
    eventStream.notifyStatus({
      statusRev: statusRevision,
      connection: transportRef?.getConnection() || "starting",
    });
  }

  function push(type, payload) {
    if (Array.isArray(payload?.items) && payload.items.length > 120) {
      for (let offset = 0; offset < payload.items.length; offset += 80) {
        push(type, {
          ...payload,
          items: payload.items.slice(offset, offset + 80),
          syncBatchFinal: payload.syncBatchFinal !== false && offset + 80 >= payload.items.length,
        });
      }
      return;
    }
    const body = payload && typeof payload === "object" ? { ...payload } : { value: payload };
    if (!body.accountId) body.accountId = accountId;
    const stamp = Date.now();
    if (type === "messages.delete" || type === "chats.delete") {
      body.deletedBefore = new Date(stamp).toISOString();
      try {
        storage.deletionJournal.record({ type, ts: stamp, deviceId: accountId, accountId, payload: body });
      } catch (error) {
        console.error("[sync] deletion journal failed", error);
      }
    }
    const event = {
      seq: sequence + 1,
      protocolVersion: BAILEYS_BRIDGE_PROTOCOL_VERSION,
      type,
      ts: Date.now(),
      deviceId: accountId,
      accountId,
      payload: body,
    };
    storage.eventSpool.record(event);
    sequence = event.seq;
    if (type === "messages.sync" && body.live === true) liveSequence = event.seq;
    eventStream.notifyEvent({ seq: event.seq, live: Boolean(body.live) });
    events.push(event);
    if (events.length > MAX_EVENT_BUFFER_SIZE) {
      const removed = events.splice(0, events.length - MAX_EVENT_BUFFER_SIZE);
      eventsDroppedThrough = removed[removed.length - 1]?.seq || eventsDroppedThrough;
    }
    if (type === "contacts.sync" || type === "messages.sync" || type === "device.hello") {
      syncDbg(`push ${type}`, {
        source: body.source,
        items: Array.isArray(body.items) ? body.items.length : undefined,
        live: body.live,
        memContacts: storage.contacts.size,
        memMessages: storage.messages.size,
      });
    }
  }

  const getSocket = () => transportRef?.getSocket();
  const getConnection = () => transportRef?.getConnection() || "starting";
  const isSelfJid = createSelfJidChecker(() => transportRef?.selfJidCandidates() || []);

  const { mediaToDataUrl } = createMediaDownloader({ logger, getConnection, getSocket });
  const { mergeHumanName, rememberLidPn, upsertContact, resolvePnJid, enrichContact } = createContactStore({
    contacts: storage.contacts,
    getSocket,
    isSelfJid,
  });

  let avatarService = null;
  const { lookupStoredName, contactPayload, ingestMessage } = createMessageIngest({
    contacts: storage.contacts,
    messages: storage.messages,
    recentRecipientReceipts: storage.recentRecipientReceipts,
    isSelfJid, upsertContact, mergeHumanName, rememberLidPn,
    rememberRawWa: storage.rememberRawWa,
    rememberRawMedia: storage.rememberRawMedia,
    mediaToDataUrl,
    getOrderDetails: (orderId, orderToken) => getSocket()?.getOrderDetails(orderId, orderToken),
    enrichContact,
    enqueueAvatar: (...args) => avatarService?.enqueueAvatar(...args),
    push,
    timestamp: (value) => messageTimestampMs(value),
  });

  avatarService = createAvatarService({
    contacts: storage.contacts, getConnection, getSocket, logger, push, enrichContact, contactPayload,
  });

  const groupService = createGroupService({
    getSocket, getConnection, contacts: storage.contacts, upsertContact,
    scheduleContactsPush: () => directory.invokeScheduleContactsPush(),
    fetchAvatarDataUrl: avatarService.fetchAvatarDataUrl, syncDbg,
  });
  const groupWriteService = createGroupWriteService({
    getSocket, getConnection, groupService,
    resolveSendJid: (addr) => actionsRef.resolveSendJid(addr), syncDbg,
  });
  const blocklistService = createBlocklistService({ getSocket, getConnection, push, syncDbg });

  const directory = createSessionDirectory({
    contacts: storage.contacts, messages: storage.messages, isSelfJid,
    upsertContact, rememberLidPn, contactPayload, ingestMessage,
    groupService, getSocket, getConnection, push, syncDbg,
  });

  actionsRef = createSessionActions({
    accountId, eventSpool: storage.eventSpool, push,
    findContactByAnyJid: avatarService.findContactByAnyJid,
    resolvePnJid, getSocket, getConnection,
    getConnectPromise: () => transportRef?.getConnectPromise() || null,
    isDisposed: () => Boolean(transportRef?.isDisposed()),
  });

  transportRef = createSessionTransport({
    accountId, authDir, masterKeyBuffer, whatsAppWebVersion, logger, storage,
    eventStream, contacts: storage.contacts, messages: storage.messages,
    isIgnoredJid, scheduleAvatarsForActive: avatarService.scheduleAvatarsForActive,
    directory,
    getClearActionTimers: () => actionsRef.clearActionTimers(),
    getHistoryDeps: () => ({
      contacts: storage.contacts, messages: storage.messages, directory, rememberLidPn,
      enrichContact, mergeHumanName, lookupStoredName, contactPayload, ingestMessage,
      scheduleAvatarsForActive: avatarService.scheduleAvatarsForActive, push, syncDbg,
    }),
    getRealtimeDeps: () => ({
      contacts: storage.contacts, messages: storage.messages, labels: storage.labels,
      chatLabelIds: storage.chatLabelIds, recentRecipientReceipts: storage.recentRecipientReceipts,
      groupMetadataCache: storage.groupMetadataCache, groupService, blocklistService,
      isSelfJid, isIgnoredJid, upsertContact, resolvePnJid,
      findContactByAnyJid: avatarService.findContactByAnyJid,
      contactPayload, ingestMessage, push, logger,
      recordPresenceDebug: (built) => {
        presenceEventCount += 1;
        lastPresenceDebug = {
          at: Date.now(), chatJid: built.chatJid, rawKeys: built.rawKeys,
          items: built.items.map((item) => ({
            presence: item.presence, jid: item.jid, phoneE164: item.phoneE164, aliases: item.aliases,
          })),
        };
      },
    }),
    notifyStatusChanged,
    getStatusSnapshot: () => ({ seq: sequence }),
    push, syncDbg,
    getPresenceStats: () => ({ presenceEventCount, lastPresenceDebug }),
  });

  const httpDeps = buildSessionHttpDeps({
    accountId, token, port, storage, eventStream, events,
    getSequence: () => sequence,
    getEventsDroppedThrough: () => eventsDroppedThrough,
    transport: transportRef, directory, actions: actionsRef,
    avatarService, groupService, groupWriteService, blocklistService,
    mediaToDataUrl, upsertContact, push,
  });

  return {
    accountId,
    authDir,
    getHttpDeps: () => httpDeps,
    connect: transportRef.connect,
    dispose: transportRef.dispose,
  };
}
