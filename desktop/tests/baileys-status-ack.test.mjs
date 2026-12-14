import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { makeOfflineNodeProcessor } from "baileys/lib/Utils/offline-node-processor.js";
import { buildAckStanza } from "baileys/lib/Utils/stanza-ack.js";

const require = createRequire(import.meta.url);
const receiver = readFileSync(require.resolve("baileys/lib/Socket/messages-recv.js"), "utf8");
const ackStart = receiver.indexOf("    const sendMessageAck =");
const queueStart = receiver.indexOf("    const processNodeWithBuffer =");
assert.ok(ackStart >= 0 && queueStart >= 0);

function startReceiver({ handleMessage = async () => {}, failAck = false } = {}) {
  const ws = new EventEmitter();
  ws.isOpen = true;
  const sent = [];
  const errors = [];
  runInNewContext([
    receiver.slice(ackStart, receiver.indexOf("    const rejectCall =", ackStart)),
    receiver.slice(queueStart, receiver.indexOf("    ev.on('call'", queueStart)),
  ].join("\n"), {
    authState: { creds: { me: { id: "12025550100@s.whatsapp.net" } } },
    buildAckStanza,
    ev: { buffer() {}, flush() {} },
    handleMessage,
    handleCall: async () => {},
    handleReceipt: async () => {},
    handleNotification: async () => {},
    logger: { debug() {} },
    makeOfflineNodeProcessor,
    onUnexpectedError: (error, context) => errors.push([error.message, context]),
    S_WHATSAPP_NET: "s.whatsapp.net",
    async sendNode(node) {
      if (failAck && node.attrs.id === "failed") throw new Error("socket closed");
      sent.push(node);
    },
    setImmediate: globalThis.setImmediate,
    shouldIgnoreJid: jid => jid === "status@broadcast",
    ws,
  });
  return { ws, sent, errors };
}

function status(id, from = "12025550101@s.whatsapp.net", offline) {
  return { tag: "status", attrs: { id, from, type: "media", offline } };
}

test("live Status and ignored broadcast Status are both acknowledged without becoming chat messages", async () => {
  const { ws, sent, errors } = startReceiver({ handleMessage: async () => assert.fail("Status entered chat ingest") });
  ws.emit("CB:status", status("live"));
  ws.emit("CB:status", status("broadcast", "status@broadcast"));
  await setImmediate();
  assert.deepEqual(sent, [
    { tag: "ack", attrs: { id: "live", class: "status", type: "media", to: "12025550101@s.whatsapp.net" } },
    { tag: "ack", attrs: { id: "broadcast", class: "status", type: "media", to: "status@broadcast" } },
  ]);
  assert.deepEqual(errors, []);
});

test("offline Status stays in receive order and an ACK failure does not stall the queue", async () => {
  const earlierMessage = Promise.withResolvers();
  const { ws, sent, errors } = startReceiver({ handleMessage: () => earlierMessage.promise, failAck: true });
  ws.emit("CB:message", { tag: "message", attrs: { from: "12025550101@s.whatsapp.net", offline: "1" } });
  ws.emit("CB:status", status("failed", undefined, "1"));
  ws.emit("CB:status", status("next", undefined, "1"));
  await setImmediate();
  assert.deepEqual(sent, []);
  earlierMessage.resolve();
  await setImmediate();
  assert.deepEqual(sent.map(ack => ack.attrs.id), ["next"]);
  assert.deepEqual(errors, [["socket closed", "processing offline status"]]);
});
