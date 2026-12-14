import { proto } from "baileys";

/**
 * Return true when phone-number pairing credentials are still waiting for completion.
 */
export function hasPendingPhonePairing(creds) {
  return Boolean(creds?.pairingCode && !creds.account && !creds.registered);
}

function normalizePhoneDigits(phoneNumber) {
  return String(phoneNumber || "").replace(/\D/g, "");
}

/**
 * Create per-session high-level WhatsApp actions (JID resolution, pairing, privacy, number check, full history).
 */
export function createSessionActions({
  accountId,
  eventSpool,
  push,
  findContactByAnyJid,
  resolvePnJid,
  getSocket,
  getConnection,
  getConnectPromise,
  isDisposed = () => false,
}) {
  let lastFullHistoryRequestAt = 0;
  let deferredFullHistoryTimer;
  let deferredFullHistoryPending = false;

  function resolveSendJid(address) {
    const trimmedAddress = String(address || "").trim();
    if (!trimmedAddress) return Promise.resolve("");
    if (trimmedAddress.endsWith("@g.us")) return Promise.resolve(trimmedAddress);
    if (/^\+[1-9]\d{6,14}$/.test(trimmedAddress)) {
      return Promise.resolve(`${trimmedAddress.slice(1)}@s.whatsapp.net`);
    }
    const strippedDigits = normalizePhoneDigits(trimmedAddress);
    if (
      trimmedAddress.includes("@lid") ||
      (!trimmedAddress.includes("@") && /^\d{14,}$/.test(strippedDigits) && strippedDigits.length >= 14)
    ) {
      const lidJid = trimmedAddress.includes("@lid") ? trimmedAddress : `${strippedDigits}@lid`;
      return resolveLidToSendJid(lidJid, trimmedAddress);
    }
    if (trimmedAddress.includes("@s.whatsapp.net") || trimmedAddress.includes("@c.us")) {
      return Promise.resolve(trimmedAddress.replace(/@c\.us$/, "@s.whatsapp.net"));
    }
    if (!strippedDigits || strippedDigits.length < 7) return Promise.resolve("");
    return Promise.resolve(`${strippedDigits}@s.whatsapp.net`);
  }

  async function resolveLidToSendJid(lidJid, originalAddress) {
    const knownContact = findContactByAnyJid(lidJid) || findContactByAnyJid(originalAddress);
    if (knownContact?.pnJid) return knownContact.pnJid;
    if (knownContact?.phoneE164) {
      const phoneDigits = normalizePhoneDigits(knownContact.phoneE164);
      if (phoneDigits) return `${phoneDigits}@s.whatsapp.net`;
    }
    const resolvedPn = await resolvePnJid(lidJid);
    return resolvedPn || lidJid;
  }

  async function requestPairingCode(phoneNumber) {
    const rawPhone = String(phoneNumber || "").trim();
    const digits = normalizePhoneDigits(rawPhone);
    if (!/^\d{7,15}$/.test(digits) || /[^\d+\s().-]/.test(rawPhone)) {
      throw new Error("手机号必须包含国家码，且只允许数字、空格、+、括号或短横线");
    }
    const activeConnect = getConnectPromise();
    if (activeConnect) await activeConnect;
    const currentSocket = getSocket();
    const currentConnection = getConnection();
    const creds = currentSocket?.authState?.creds;
    if (
      currentConnection === "connected" ||
      creds?.account ||
      creds?.registered ||
      (currentSocket?.user && !hasPendingPhonePairing(creds))
    ) {
      throw new Error("当前会话已经登录");
    }
    if (!currentSocket || !["starting", "qr", "reconnecting"].includes(currentConnection)) {
      throw new Error("WhatsApp 登录会话尚未就绪，请重试");
    }
    if (getConnection() !== "qr") {
      try {
        await currentSocket.waitForConnectionUpdate(
          (update) => Boolean(update.qr || update.isNewLogin || update.connection === "open"),
          20_000
        );
      } catch {
        throw new Error("WhatsApp 登录连接尚未就绪，请重试");
      }
    }
    if (currentSocket !== getSocket() || getConnection() !== "qr" || !currentSocket.ws.isOpen) {
      throw new Error("WhatsApp 登录会话已变化，请重试");
    }
    return { phoneNumber: digits, code: await currentSocket.requestPairingCode(digits) };
  }

  async function checkWhatsAppNumbers(numbers) {
    const currentSocket = getSocket();
    if (!currentSocket || getConnection() !== "connected") {
      throw new Error("WhatsApp 尚未连接");
    }
    const normalizedNumbers = [
      ...new Set(
        (Array.isArray(numbers) ? numbers : [numbers])
          .map((value) => normalizePhoneDigits(value))
          .filter((value) => /^\d{7,15}$/.test(value))
      ),
    ].slice(0, 50);
    if (!normalizedNumbers.length) return [];
    const checkResults = await currentSocket.onWhatsApp(...normalizedNumbers);
    return normalizedNumbers.map((phoneNumber) => {
      const matchedRow = checkResults.find(
        (item) => normalizePhoneDigits(item?.jid) === phoneNumber
      );
      return {
        phoneNumber,
        exists: Boolean(matchedRow?.exists),
        jid: matchedRow?.jid || "",
      };
    });
  }

  async function getPrivacySettings(force = true) {
    const currentSocket = getSocket();
    if (!currentSocket || getConnection() !== "connected") {
      throw new Error("WhatsApp 尚未连接");
    }
    return currentSocket.fetchPrivacySettings(Boolean(force));
  }

  async function updatePrivacySettings(patch = {}) {
    const currentSocket = getSocket();
    if (!currentSocket || getConnection() !== "connected") {
      throw new Error("WhatsApp 尚未连接");
    }
    const privacyMethods = {
      lastSeen: "updateLastSeenPrivacy",
      online: "updateOnlinePrivacy",
      profilePicture: "updateProfilePicturePrivacy",
      status: "updateStatusPrivacy",
      readReceipts: "updateReadReceiptsPrivacy",
      groupsAdd: "updateGroupsAddPrivacy",
    };
    for (const [settingKey, methodName] of Object.entries(privacyMethods)) {
      if (patch[settingKey] !== undefined && typeof currentSocket[methodName] === "function") {
        await currentSocket[methodName](String(patch[settingKey]));
      }
    }
    if (patch.defaultDisappearing !== undefined) {
      await currentSocket.updateDefaultDisappearingMode(
        Math.max(0, Number(patch.defaultDisappearing) || 0)
      );
    }
    return getPrivacySettings(true);
  }

  async function requestFullHistorySync() {
    if (eventSpool.health.blocked) {
      scheduleDeferredFullHistorySync();
      throw Error(eventSpool.health.warning);
    }
    const currentSocket = getSocket();
    if (getConnection() !== "connected" || !currentSocket) {
      throw new Error("WhatsApp 尚未连接");
    }
    const now = Date.now();
    const cooldownMs = Math.max(0, 120_000 - (now - lastFullHistoryRequestAt));
    if (cooldownMs > 0) {
      scheduleDeferredFullHistorySync(cooldownMs);
      return {
        requested: false,
        deferred: true,
        cooldownMs,
        warning: `历史同步请求处于冷却期，已排队，约 ${Math.ceil(cooldownMs / 1000)} 秒后重试。`,
      };
    }
    const requestId = `wap-${accountId}-${now}`;
    const peerMessageId = await currentSocket.sendPeerDataOperationMessage({
      peerDataOperationRequestType:
        proto.Message.PeerDataOperationRequestType.FULL_HISTORY_SYNC_ON_DEMAND,
      fullHistorySyncOnDemandRequest: {
        requestMetadata: { requestId },
        historySyncConfig: {
          storageQuotaMb: 10240,
          inlineInitialPayloadInE2EeMsg: true,
          onDemandReady: true,
          completeOnDemandReady: true,
        },
      },
    });
    lastFullHistoryRequestAt = now;
    deferredFullHistoryPending = false;
    clearTimeout(deferredFullHistoryTimer);
    deferredFullHistoryTimer = undefined;
    push("history.sync_status", {
      status: "requested",
      explicit: true,
      requestId,
      source: "manual.full-history",
    });
    return { requested: true, requestId, peerMessageId };
  }

  function scheduleDeferredFullHistorySync(delayMs = 30_000) {
    if (isDisposed()) return;
    deferredFullHistoryPending = true;
    if (deferredFullHistoryTimer) return;
    deferredFullHistoryTimer = setTimeout(async () => {
      deferredFullHistoryTimer = undefined;
      if (isDisposed() || !deferredFullHistoryPending) return;
      if (eventSpool.health.blocked || getConnection() !== "connected" || !getSocket()) {
        scheduleDeferredFullHistorySync();
        return;
      }
      try {
        const syncOutcome = await requestFullHistorySync();
        if (!syncOutcome?.requested) {
          scheduleDeferredFullHistorySync(Math.max(30_000, syncOutcome?.cooldownMs || 0));
        }
      } catch {
        scheduleDeferredFullHistorySync();
      }
    }, Math.max(1_000, delayMs));
    deferredFullHistoryTimer.unref?.();
  }

  function clearActionTimers() {
    deferredFullHistoryPending = false;
    clearTimeout(deferredFullHistoryTimer);
    deferredFullHistoryTimer = undefined;
  }

  return {
    resolveSendJid,
    requestPairingCode,
    checkWhatsAppNumbers,
    getPrivacySettings,
    updatePrivacySettings,
    requestFullHistorySync,
    scheduleDeferredFullHistorySync,
    clearActionTimers,
  };
}
