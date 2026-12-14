import { phoneFromJid } from "./jidUtils.mjs";
import { BAILEYS_BRIDGE_PROTOCOL_VERSION, BAILEYS_LIBRARY_VERSION } from "./protocol.mjs";
import { hasPendingPhonePairing } from "./sessionActions.mjs";

/**
 * Derive all JID and phone variants representing the logged-in account owner.
 */
export function collectSelfJidCandidates(socket) {
  const user = socket?.user;
  if (!user) return [];
  const candidates = [];
  for (const rawKey of [user.id, user.lid, user.phoneNumber, user.jid]) {
    if (typeof rawKey === "string" && rawKey.trim()) candidates.push(rawKey.trim());
  }
  for (const jid of [...candidates]) {
    if (jid.includes(":")) {
      const bareJid = jid.replace(/:\d+@/, "@");
      if (bareJid !== jid) candidates.push(bareJid);
    }
    const digits = phoneFromJid(jid);
    if (digits) candidates.push(`${digits.replace(/\D/g, "")}@s.whatsapp.net`);
  }
  return candidates;
}

/**
 * Build the /status payload for a single Baileys account session.
 */
export function buildSessionStatusPayload({
  accountId,
  socket,
  authMe,
  connection,
  qrDataUrl,
  lastError,
  reconnectAttempts,
  lastDisconnectAt,
  storage,
  presenceStats,
  eventCursor,
}) {
  const syncStorage = storage.eventSpool.health;
  const pendingPairing = hasPendingPhonePairing(socket?.authState?.creds);
  const socketUser = pendingPairing ? null : socket?.user || null;
  const credentialUser = pendingPairing ? null : authMe || null;
  const user = socketUser || credentialUser
    ? { ...(credentialUser || {}), ...(socketUser || {}), name: credentialUser?.name || socketUser?.name || undefined }
    : null;
  const activeIdentity = user?.id || user?.name || null;
  return {
    accountId,
    protocolVersion: BAILEYS_BRIDGE_PROTOCOL_VERSION,
    baileysVersion: BAILEYS_LIBRARY_VERSION,
    connection,
    capabilities: { nativeVideo: true, nativeVideoStream: true, documentStream: true },
    qrDataUrl: connection === "qr" ? qrDataUrl : "",
    user,
    lastError: syncStorage.receivingPaused ? syncStorage.warning : lastError,
    hasQr: connection === "qr" && Boolean(qrDataUrl),
    reconnectAttempts,
    lastDisconnectAt,
    signedIn: connection !== "logged_out" && (Boolean(activeIdentity) || connection === "connected"),
    presenceEventCount: presenceStats.presenceEventCount,
    lastPresenceDebug: presenceStats.lastPresenceDebug,
    eventCursor,
    syncStorage,
  };
}

/**
 * Create group metadata lookup and caching helpers scoped to one session storage.
 */
export function createGroupMetadataCacheHelpers(storage, getSocket) {
  async function getCachedGroupMetadata(jid) {
    const groupId = String(jid || "").trim();
    if (!groupId.endsWith("@g.us")) return undefined;
    const cached = storage.groupMetadataCache.get(groupId);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    try {
      const meta = await getSocket()?.groupMetadata?.(groupId);
      if (meta) {
        storage.groupMetadataCache.set(groupId, {
          value: meta,
          expiresAt: Date.now() + storage.groupMetadataTtlMs,
        });
      }
      return meta;
    } catch {
      return undefined;
    }
  }

  function cacheGroupMetadata(meta) {
    if (meta?.id && Array.isArray(meta.participants)) {
      storage.groupMetadataCache.set(meta.id, {
        value: meta,
        expiresAt: Date.now() + storage.groupMetadataTtlMs,
      });
    }
  }

  return { getCachedGroupMetadata, cacheGroupMetadata };
}
