const WHATSAPP_SERVER_JID = "s.whatsapp.net";

/**
 * Monitor for OS sleep/suspend gaps and verify WebSocket liveness via WhatsApp ping IQ.
 */
export function createSocketLivenessMonitor({
  getConnection,
  getSocket,
  isDisposed,
  isPaused,
  onStaleSocket,
  onWakeReconnect,
  logger,
  now = Date.now,
  checkIntervalMs = 15_000,
  sleepGapMs = 45_000,
  pingTimeoutMs = 8_000,
}) {
  let checkTimer;
  let lastTickAt = now();
  let probing = false;

  async function probeSocket(sock) {
    if (!sock || !sock.ws?.isOpen) {
      onStaleSocket("socket-closed-after-sleep");
      return;
    }
    if (typeof sock.query !== "function") return;
    probing = true;
    let timeoutHandle;
    try {
      const pingPromise = sock.query(
        {
          tag: "iq",
          attrs: { to: WHATSAPP_SERVER_JID, type: "get", xmlns: "w:p" },
          content: [{ tag: "ping", attrs: {} }],
        },
        pingTimeoutMs
      );
      const timeoutPromise = new Promise((_, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error("sleep ping timeout")), pingTimeoutMs);
        timeoutHandle.unref?.();
      });
      await Promise.race([pingPromise, timeoutPromise]);
    } catch (error) {
      if (!isDisposed() && !isPaused() && getSocket() === sock) {
        logger?.warn?.({ err: String(error) }, "WhatsApp socket failed liveness probe after wake");
        onStaleSocket("ping-timeout-after-sleep");
      }
    } finally {
      clearTimeout(timeoutHandle);
      probing = false;
    }
  }

  async function checkNow() {
    const currentNow = now();
    const elapsedMs = currentNow - lastTickAt;
    lastTickAt = currentNow;
    if (elapsedMs < sleepGapMs || isDisposed() || isPaused() || probing) return;

    const currentConnection = getConnection();
    if (currentConnection === "reconnecting") {
      onWakeReconnect("sleep-resume");
      return;
    }
    if (currentConnection === "connected") {
      await probeSocket(getSocket());
    }
  }

  function start() {
    if (checkTimer || isDisposed()) return;
    lastTickAt = now();
    checkTimer = setInterval(() => {
      void checkNow();
    }, checkIntervalMs);
    checkTimer.unref?.();
  }

  function stop() {
    clearInterval(checkTimer);
    checkTimer = undefined;
  }

  return { start, stop, checkNow };
}
