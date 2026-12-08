import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { continueOfflineCatchup } from "../baileys-bridge/offlineCatchup.mjs";

const preview = count => ({ tag: "ib", attrs: {}, content: [{ tag: "offline_preview", attrs: { count } }] });
const frame = { tag: "message", attrs: { offline: "1" } };

function start(t) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const ws = new EventEmitter();
  ws.isOpen = true;
  const sent = [];
  const logged = [];
  let canReceive = true;
  let close;
  continueOfflineCatchup({
    ws,
    async sendNode(node) { sent.push(node); },
    registerSocketEndHandler(handler) { close = handler; },
  }, () => canReceive, { warn: (...args) => logged.push(args) });
  return {
    ws, sent, logged,
    close: () => close(),
    setCanReceive: value => { canReceive = value; },
    async tick() { t.mock.timers.tick(10_000); await Promise.resolve(); },
  };
}

test("requests the next offline batch on open connections, pauses for storage and stops at completion", async t => {
  const { ws, sent, logged, tick, setCanReceive } = start(t);
  ws.emit("CB:ib,,offline_preview", preview("258"));
  assert.equal(sent.length, 0, "Baileys owns the first request");
  for (let i = 0; i < 100; i++) ws.emit("frame", frame);
  setCanReceive(false);
  await tick();
  assert.equal(sent.length, 0);
  setCanReceive(true);
  await tick();
  assert.deepEqual(sent, [{ tag: "ib", attrs: {}, content: [{ tag: "offline_batch", attrs: { count: "100" } }] }]);
  ws.emit("CB:ib,,offline");
  assert.equal(ws.listenerCount("frame"), 0);
  await tick();
  assert.equal(sent.length, 1);
  assert.deepEqual(logged[0][0], { frames: 100, requests: 1 });
});

test("limits retries without progress, resumes on new offline items, and cleans up on socket end", async t => {
  const { ws, sent, tick, close } = start(t);
  ws.emit("CB:ib,,offline_preview", preview("0"));
  await tick();
  assert.equal(sent.length, 0);
  ws.emit("CB:ib,,offline_preview", preview("111"));
  for (let i = 0; i < 6; i++) await tick();
  assert.equal(sent.length, 3);
  ws.emit("frame", frame);
  await tick();
  assert.equal(sent.length, 4);
  close();
  await tick();
  assert.equal(ws.listenerCount("frame"), 0);
  assert.equal(sent.length, 4);
});
