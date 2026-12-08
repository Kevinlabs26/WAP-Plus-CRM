import { rm } from "node:fs/promises";
import makeWASocket, { Browsers, DisconnectReason } from "baileys";
import QRCode from "qrcode";
import { useEncryptedMultiFileAuthState } from "./encryptedAuthState.mjs";
import { continueOfflineCatchup } from "./offlineCatchup.mjs";
import { hasPendingPhonePairing } from "./sessionActions.mjs";
import { attachHistoryAndContactEvents } from "./sessionHistoryHandlers.mjs";
import { attachRealtimeSocketHandlers } from "./sessionRealtimeHandlers.mjs";
import { createSocketLivenessMonitor } from "./socketLiveness.mjs";
import {
  buildSessionStatusPayload,
  collectSelfJidCandidates,
  createGroupMetadataCacheHelpers,
} from "./sessionStatus.mjs";

const RECONNECT_BACKOFF_MAX_MS = 45_000;

/**
 * Manage the per-account Baileys socket lifecycle, reconnection backoff, QR/status state, and teardown.
 */
export function createSessionTransport(ctx) {
  const {
    accountId, authDir, masterKeyBuffer, whatsAppWebVersion, logger, storage,
    eventStream, contacts, messages, isIgnoredJid, scheduleAvatarsForActive,
    directory, getHistoryDeps, getRealtimeDeps, getClearActionTimers,
    notifyStatusChanged, getStatusSnapshot, push, syncDbg, getPresenceStats,
  } = ctx;

  let socket;
  let authMe;
  let connection = "starting";
  let qrDataUrl = "";
  let lastError = "";
  let reconnectTimer;
  let connectGeneration = 0;
  let connecting = false;
  let reconnectAttempts = 0;
  let lastDisconnectAt = 0;
  let connectPromise = null;
  let disposed = false;
  let clearSocketTimers = null;
  const maintenanceTimers = new Set();
  const { getCachedGroupMetadata, cacheGroupMetadata } = createGroupMetadataCacheHelpers(storage, () => socket);

  function trackTimer(fn, delayMs) {
    const timer = setTimeout(() => {
      maintenanceTimers.delete(timer);
      if (!disposed) fn();
    }, delayMs);
    maintenanceTimers.add(timer);
    timer.unref?.();
    return timer;
  }

  function clearAllTimers() {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    getClearActionTimers?.();
    if (typeof clearSocketTimers === "function") clearSocketTimers();
    for (const timer of maintenanceTimers) clearTimeout(timer);
    maintenanceTimers.clear();
  }

  function pauseForStorage() {
    ++connectGeneration;
    clearTimeout(reconnectTimer);
    connection = "error";
    qrDataUrl = "";
    lastError = storage.eventSpool.health.warning;
    notifyStatusChanged();
    void endSocketQuietly(true);
  }

  async function endSocketQuietly(keepIdentity = false) {
    const current = socket;
    socket = undefined;
    if (!keepIdentity) authMe = undefined;
    if (!current) return;
    try { current.ev?.removeAllListeners?.(); } catch { /* ignore */ }
    try { current.ws?.close?.(); } catch { /* ignore */ }
    try { await current.end?.(undefined); } catch { /* ignore */ }
  }

  function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    if (disposed || storage.eventSpool.health.receivingPaused || connection === "logged_out") return;
    reconnectAttempts += 1;
    const delay = Math.min(RECONNECT_BACKOFF_MAX_MS, Math.round(1500 * Math.pow(1.7, Math.min(reconnectAttempts, 8))));
    reconnectTimer = setTimeout(() => { if (!disposed) void connect({ clearAuth: false }).catch(() => {}); }, delay);
  }

  async function connect(opts = {}) {
    if (disposed) return;
    if (storage.eventSpool.health.receivingPaused) await storage.eventSpool.recover();
    if (connectPromise) {
      if (!opts.clearAuth) return connectPromise;
      await connectPromise.catch(() => {});
    }
    const next = connectInternal(opts);
    connectPromise = next.catch((error) => {
      scheduleReconnect();
      throw error;
    }).finally(() => {
      if (connectPromise === wrapped) connectPromise = null;
    });
    const wrapped = connectPromise;
    return wrapped;
  }

  async function handleConnectionUpdate(update, sock, myGen, version) {
    if (disposed || myGen !== connectGeneration) return;
    if (update.qr && !(Boolean(sock.user) && !hasPendingPhonePairing(sock.authState?.creds))) {
      connection = "qr";
      lastError = "";
      try { qrDataUrl = await QRCode.toDataURL(update.qr, { margin: 1, width: 280 }); }
      catch (err) { lastError = `二维码生成失败：${err}`; }
      notifyStatusChanged();
    }
    if (update.isNewLogin) {
      connection = "starting";
      qrDataUrl = "";
      lastError = "";
      notifyStatusChanged();
    }
    if (update.connection === "open") {
      connection = "connected";
      qrDataUrl = "";
      lastError = "";
      reconnectAttempts = 0;
      notifyStatusChanged();
      syncDbg("connection open", {
        user: sock.user?.id || sock.user?.name || null,
        authName: authMe?.name || null,
        memContacts: contacts.size,
        memMessages: messages.size,
      });
      directory.purgeSelfContacts();
      push("device.hello", {
        id: "baileys",
        name: authMe?.name || sock.user?.name || "WhatsApp",
        model: "Baileys",
        battery: 100,
      });
      trackTimer(() => scheduleAvatarsForActive(24), 2500);
      trackTimer(() => void directory.hydrateGroupSubjects(), 2500);
    }
    if (update.connection === "close") handleConnectionClose(update, myGen, version);
  }

  function handleConnectionClose(update, myGen, version) {
    const disconnectError = update.lastDisconnect?.error;
    const statusCode = disconnectError?.output?.statusCode;
    lastError = disconnectError?.message || String(disconnectError || "Connection Terminated");
    lastDisconnectAt = Date.now();
    if (statusCode === 405) {
      whatsAppWebVersion.rejected();
      logger.warn({ statusCode, version: version.join(".") }, "WhatsApp Web version rejected");
    }
    if (statusCode === DisconnectReason.connectionReplaced) {
      connection = "error";
      qrDataUrl = "";
      lastError = "此登录会话已被其他进程接管，已停止自动抢连。请退出重复运行的 CRM 后点击安全重连";
      notifyStatusChanged();
      clearTimeout(reconnectTimer);
      return;
    }
    const statusAck = disconnectError?.data?.tag === "ack" && disconnectError.data.attrs?.class === "status";
    const sessionRejected = statusCode === DisconnectReason.loggedOut ||
      (statusCode === DisconnectReason.badSession && !statusAck);
    connection = sessionRejected ? "logged_out" : "reconnecting";
    qrDataUrl = "";
    notifyStatusChanged();
    clearTimeout(reconnectTimer);
    if (!sessionRejected && myGen === connectGeneration && !disposed) scheduleReconnect();
  }

  async function connectInternal(opts = {}) {
    const myGen = ++connectGeneration;
    if (connecting) await new Promise((resolve) => setTimeout(resolve, 300));
    connecting = true;
    clearTimeout(reconnectTimer);
    try {
      await endSocketQuietly();
      if (opts.clearAuth) await rm(authDir, { recursive: true, force: true });
      qrDataUrl = "";
      if (opts.clearAuth) lastError = "";
      connection = opts.clearAuth ? "starting" : connection === "connected" ? "reconnecting" : "starting";
      notifyStatusChanged();

      const { state, saveCreds } = await useEncryptedMultiFileAuthState(authDir, masterKeyBuffer);
      if (disposed || myGen !== connectGeneration) return;
      if (hasPendingPhonePairing(state.creds)) {
        delete state.creds.me;
        delete state.creds.pairingCode;
        await saveCreds();
        if (disposed || myGen !== connectGeneration) return;
      }
      authMe = state.creds.me || undefined;
      const version = await whatsAppWebVersion.resolve();
      if (disposed || myGen !== connectGeneration) return;

      const sock = makeWASocket({
        auth: state, logger, version,
        browser: Browsers.ubuntu("Chrome"),
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => true,
        markOnlineOnConnect: false,
        msgRetryCounterCache: storage.msgRetryCounterCache,
        cachedGroupMetadata: getCachedGroupMetadata,
        shouldIgnoreJid: isIgnoredJid,
        getMessage: async (key) => {
          const raw = await storage.getRawWaByKey(key);
          return raw?.message || raw || undefined;
        },
      });
      socket = sock;
      continueOfflineCatchup(sock, () => !storage.eventSpool.health.blocked, logger);
      sock.ev.on("creds.update", (update) => {
        if (update?.me) authMe = { ...(authMe || {}), ...update.me };
        void saveCreds(update);
      });
      const historyHooks = attachHistoryAndContactEvents(sock, {
        ...getHistoryDeps(),
        cacheGroupMetadata,
        eventSpool: storage.eventSpool,
        isDisposed: () => disposed,
      });
      clearSocketTimers = historyHooks.clearTimers;
      attachRealtimeSocketHandlers(sock, {
        ...getRealtimeDeps(),
        scheduleContactsPush: historyHooks.scheduleContactsPush,
        getGeneration: () => myGen,
        activeGeneration: () => connectGeneration,
      });
      sock.ev.on("connection.update", (update) => void handleConnectionUpdate(update, sock, myGen, version));
    } catch (error) {
      if (myGen === connectGeneration && !disposed) {
        connection = "error";
        lastError = error instanceof Error ? error.message : String(error);
        notifyStatusChanged();
        push("baileys.error", { message: lastError });
      }
      throw error;
    } finally {
      if (myGen === connectGeneration) connecting = false;
    }
  }

  async function dispose() {
    disposed = true;
    ++connectGeneration;
    livenessMonitor.stop();
    clearAllTimers();
    await endSocketQuietly(true);
    eventStream.closeAll?.();
    await storage.closeStores();
  }

  const livenessMonitor = createSocketLivenessMonitor({
    getConnection: () => connection,
    getSocket: () => socket,
    isDisposed: () => disposed,
    isPaused: () => storage.eventSpool.health.receivingPaused,
    logger,
    onStaleSocket: (reason) => {
      if (disposed || storage.eventSpool.health.receivingPaused || connection !== "connected") return;
      logger?.warn?.({ accountId, reason }, "Reconnecting stale WhatsApp socket");
      reconnectAttempts = 0;
      void connect({ clearAuth: false }).catch(() => {});
    },
    onWakeReconnect: () => {
      if (disposed || storage.eventSpool.health.receivingPaused || connection !== "reconnecting") return;
      reconnectAttempts = 0;
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      void connect({ clearAuth: false }).catch(() => {});
    },
  });
  livenessMonitor.start();

  return {
    pauseForStorage, connect, dispose,
    selfJidCandidates: () => collectSelfJidCandidates(socket),
    statusPayload: () => buildSessionStatusPayload({
      accountId, socket, authMe, connection, qrDataUrl, lastError,
      reconnectAttempts, lastDisconnectAt, storage,
      presenceStats: getPresenceStats(),
      eventCursor: getStatusSnapshot().seq,
    }),
    isDisposed: () => disposed,
    getSocket: () => socket,
    getConnection: () => connection,
    setConnection: (value) => { connection = value; notifyStatusChanged(); },
    getQrDataUrl: () => qrDataUrl,
    setQrDataUrl: (value) => { qrDataUrl = value; notifyStatusChanged(); },
    getLastError: () => lastError,
    setLastError: (value) => { lastError = value; notifyStatusChanged(); },
    getConnectPromise: () => connectPromise,
  };
}
