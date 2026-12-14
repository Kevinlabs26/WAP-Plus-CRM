import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const require = createRequire(import.meta.url);
const source = readFileSync(require.resolve("baileys/lib/Socket/socket.js"), "utf8");
const start = source.indexOf("    const requestOfflineBatch =");
const end = source.indexOf("    // update credentials when required", start);
assert.ok(start >= 0 && end > start);
assert.match(source, /noteOfflineStanza\(frame\);/);

function offlineSocket() {
  const ws = new EventEmitter();
  ws.isOpen = true;
  const sent = [];
  const timers = new Map();
  const updates = [];
  let nextTimer = 0;
  let failNext = false;
  const observe = runInNewContext(`
    let offlineCatchUpActive = false, offlineStanzasSinceRequest = 0, offlineBatchTimer;
    ${source.slice(start, end)}
    noteOfflineStanza;
  `, {
    autoConnect: false, closed: false, OFFLINE_BATCH_SIZE: 100, OFFLINE_BATCH_DEBOUNCE_MS: 1,
    ws, getBinaryNodeChild: (node, tag) => node.content?.find(child => child.tag === tag),
    logger: { info() {}, warn() {}, trace() {}, debug() {} },
    ev: { emit: (name, value) => updates.push([name, value.receivedPendingNotifications]) },
    async sendNode(node) {
      if (failNext) {
        failNext = false;
        throw new Error("temporary send failure");
      }
      sent.push(Number(node.content[0].attrs.count));
    },
    setTimeout: fn => { timers.set(++nextTimer, fn); return nextTimer; },
    clearTimeout: id => timers.delete(id),
  });
  return {
    ws, sent, timers, updates,
    failNext: () => { failNext = true; },
    receiveBatch() { for (let i = 0; i < 100; i++) observe({ attrs: { offline: "1" } }); },
    async tick() {
      for (const [id, callback] of [...timers]) {
        timers.delete(id);
        callback();
      }
      await setImmediate();
    },
  };
}

test("7.2.1 requests successive offline batches and stops as soon as the backlog ends", async () => {
  const socket = offlineSocket();
  socket.ws.emit("CB:ib,,offline_preview", { content: [{ tag: "offline_preview", attrs: { count: "260" } }] });
  for (let i = 0; i < 2; i++) {
    socket.receiveBatch();
    assert.equal(socket.timers.size, 1);
    await socket.tick();
  }
  socket.receiveBatch();
  socket.ws.emit("CB:ib,,offline", { content: [{ tag: "offline", attrs: { count: "260" } }] });
  await socket.tick();
  assert.deepEqual(socket.sent, [100, 100, 100]);
  assert.deepEqual(socket.updates, [["connection.update", true]]);
});

test("7.2.1 retries a failed offline request without a second BridgeCRM request loop", async () => {
  const socket = offlineSocket();
  socket.failNext();
  socket.ws.emit("CB:ib,,offline_preview", {});
  await setImmediate();
  assert.deepEqual(socket.sent, []);
  await socket.tick();
  assert.deepEqual(socket.sent, [100]);
  await socket.tick();
  assert.deepEqual(socket.sent, [100]);
});
