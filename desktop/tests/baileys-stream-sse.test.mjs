import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createBaileysRequestHandler } from "../baileys-bridge/httpServer.mjs";
import { createEventStreamHub } from "../baileys-bridge/eventStream.mjs";
import { BAILEYS_BRIDGE_PROTOCOL_VERSION, BAILEYS_LIBRARY_VERSION } from "../baileys-bridge/protocol.mjs";

function createTestServer() {
  let seq = 4;
  let liveSeq = 2;
  let statusRev = 1;
  let connection = "connected";
  const hub = createEventStreamHub({
    getSnapshot: () => ({
      accountId: "wa-a",
      protocolVersion: BAILEYS_BRIDGE_PROTOCOL_VERSION,
      baileysVersion: BAILEYS_LIBRARY_VERSION,
      seq,
      liveSeq,
      statusRev,
      connection,
    }),
    coalesceMs: 15,
    heartbeatMs: 5_000,
  });

  const handler = createBaileysRequestHandler(() => ({
    token: "secret-token",
    port: 0,
    accountId: "wa-a",
    sequence: seq,
    connection,
    eventStream: hub,
    statusPayload: () => ({
      accountId: "wa-a",
      protocolVersion: BAILEYS_BRIDGE_PROTOCOL_VERSION,
      baileysVersion: BAILEYS_LIBRARY_VERSION,
      connection,
      user: { id: "12025550100:1@s.whatsapp.net" },
    }),
  }));

  const server = http.createServer(handler);
  return {
    hub,
    server,
    setSeq(nextSeq, live = false) {
      seq = nextSeq;
      if (live) liveSeq = nextSeq;
      hub.notifyEvent({ seq: nextSeq, live });
    },
    setStatus(nextConnection) {
      connection = nextConnection;
      statusRev += 1;
      hub.notifyStatus({ statusRev, connection });
    },
  };
}

function parseSseFrames(buffer) {
  const frames = [];
  for (const rawBlock of buffer.split("\n\n")) {
    const trimmed = rawBlock.trim();
    if (!trimmed || trimmed.startsWith(":")) continue;
    let eventName = "message";
    const dataLines = [];
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    frames.push({ event: eventName, data: JSON.parse(dataLines.join("\n")) });
  }
  return frames;
}

test("GET /stream enforces auth/account headers and pushes ready, coalesced wake, and status frames", async () => {
  const ctx = createTestServer();
  await new Promise((resolve) => ctx.server.listen(0, "127.0.0.1", resolve));
  const { port } = ctx.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const unauthorized = await fetch(`${baseUrl}/stream`);
    assert.equal(unauthorized.status, 401);

    const mismatch = await fetch(`${baseUrl}/stream`, {
      headers: { "x-wap-token": "secret-token", "x-wap-account-id": "wa-b" },
    });
    assert.equal(mismatch.status, 409);

    const controller = new AbortController();
    const response = await fetch(`${baseUrl}/stream`, {
      headers: {
        "x-wap-token": "secret-token",
        "x-wap-account-id": "wa-a",
        "x-wap-expected-phone": "+19999999999",
      },
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") || "", /text\/event-stream/);

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let collected = "";
    const readUntil = async (predicate) => {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const frames = parseSseFrames(collected);
        if (predicate(frames)) return frames;
        const chunk = await Promise.race([
          reader.read(),
          new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 100)),
        ]);
        if (chunk.done) break;
        if (chunk.value) collected += decoder.decode(chunk.value, { stream: true });
      }
      return parseSseFrames(collected);
    };

    const initialFrames = await readUntil((frames) => frames.some((f) => f.event === "ready"));
    assert.equal(initialFrames[0].event, "ready");
    assert.equal(initialFrames[0].data.seq, 4);
    assert.equal(initialFrames[0].data.statusRev, 1);

    ctx.setSeq(5, false);
    ctx.setSeq(6, true);
    ctx.setSeq(7, false);
    const wakeFrames = await readUntil((frames) => frames.some((f) => f.event === "wake"));
    const wakes = wakeFrames.filter((f) => f.event === "wake");
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0].data.seq, 7);
    assert.equal(wakes[0].data.liveSeq, 6);

    ctx.setStatus("reconnecting");
    const statusFrames = await readUntil((frames) => frames.some((f) => f.event === "status"));
    const statusFrame = statusFrames.find((f) => f.event === "status");
    assert.equal(statusFrame.data.connection, "reconnecting");
    assert.equal(statusFrame.data.statusRev, 2);

    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(ctx.hub.clientCount, 0);
  } finally {
    ctx.hub.closeAll();
    await new Promise((resolve) => ctx.server.close(resolve));
  }
});
