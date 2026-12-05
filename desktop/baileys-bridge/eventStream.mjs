// Coalesced Server-Sent Events (SSE) signal hub for Baileys sidecar consumers.

function formatSseFrame(eventName, payload) {
  return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function writeSseChunk(client, chunk) {
  if (client.writableEnded || client.destroyed) return false;
  try {
    client.write(chunk);
    return true;
  } catch {
    return false;
  }
}

export function createEventStreamHub({
  getSnapshot,
  maxClients = 8,
  coalesceMs = 20,
  heartbeatMs = 20_000,
}) {
  const clients = new Set();
  let wakeTimer = null;
  let heartbeatTimer = null;
  let pendingSeq = 0;
  let pendingLiveSeq = 0;
  let hasPendingWake = false;

  const stopHeartbeat = () => {
    if (!heartbeatTimer) return;
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  };

  const removeClient = (client) => {
    if (!clients.delete(client)) return;
    try {
      if (!client.writableEnded && !client.destroyed) client.end();
    } catch {
      /* ignore closed socket */
    }
    if (clients.size === 0) stopHeartbeat();
  };

  const broadcastChunk = (chunk) => {
    for (const client of [...clients]) {
      if (!writeSseChunk(client, chunk)) removeClient(client);
    }
  };

  const ensureHeartbeat = () => {
    if (heartbeatTimer || clients.size === 0) return;
    heartbeatTimer = setInterval(() => {
      broadcastChunk(": ping\n\n");
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  };

  const flushWake = () => {
    wakeTimer = null;
    if (!hasPendingWake) return;
    hasPendingWake = false;
    const snap = getSnapshot();
    const payload = {
      seq: Math.max(pendingSeq, Number(snap.seq) || 0),
      liveSeq: Math.max(pendingLiveSeq, Number(snap.liveSeq) || 0),
      statusRev: Number(snap.statusRev) || 0,
    };
    broadcastChunk(formatSseFrame("wake", payload));
  };

  const attachClient = (req, res) => {
    while (clients.size >= maxClients) {
      const oldest = clients.values().next().value;
      if (!oldest) break;
      removeClient(oldest);
    }

    req?.setTimeout?.(0);
    req?.socket?.setTimeout?.(0);
    res?.setTimeout?.(0);

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();

    const cleanup = () => removeClient(res);
    req?.on?.("close", cleanup);
    res.on?.("close", cleanup);
    res.on?.("error", cleanup);

    clients.add(res);
    ensureHeartbeat();

    const readyChunk = formatSseFrame("ready", getSnapshot());
    if (!writeSseChunk(res, readyChunk)) removeClient(res);
  };

  const notifyEvent = ({ seq, live }) => {
    const nextSeq = Number(seq) || 0;
    if (nextSeq > pendingSeq) pendingSeq = nextSeq;
    if (live && nextSeq > pendingLiveSeq) pendingLiveSeq = nextSeq;
    if (clients.size === 0) return;
    hasPendingWake = true;
    if (wakeTimer) return;
    wakeTimer = setTimeout(flushWake, coalesceMs);
    wakeTimer.unref?.();
  };

  const notifyStatus = ({ statusRev, connection }) => {
    if (clients.size === 0) return;
    const snap = getSnapshot();
    const payload = {
      statusRev: Number(statusRev) || Number(snap.statusRev) || 0,
      connection: connection ?? snap.connection,
      seq: Number(snap.seq) || 0,
    };
    broadcastChunk(formatSseFrame("status", payload));
  };

  const closeAll = () => {
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
    hasPendingWake = false;
    stopHeartbeat();
    for (const client of [...clients]) removeClient(client);
  };

  return {
    attachClient,
    notifyEvent,
    notifyStatus,
    closeAll,
    get clientCount() {
      return clients.size;
    },
  };
}
