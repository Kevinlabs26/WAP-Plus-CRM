import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import test from "node:test";
import { proto } from "baileys";
import { sendWithAcknowledgement } from "../baileys-bridge/sendAcknowledgement.mjs";
import { createBaileysRequestHandler } from "../baileys-bridge/httpServer.mjs";
import { createRecentRecipientReceipts, historyRecipientReceipt } from "../baileys-bridge/deliveryReceipts.mjs";
import { attachRealtimeSocketHandlers } from "../baileys-bridge/sessionRealtimeHandlers.mjs";
import { createSessionActions } from "../baileys-bridge/sessionActions.mjs";

const target = "12025550101@s.whatsapp.net";
const ackEvent = "CB:ack,class:message";

function fakeSocket(handle) {
  const ws = new EventEmitter();
  let submissions = 0;
  return {
    ws, user: {id:"12025550100@s.whatsapp.net"},
    get submissions() { return submissions; },
    async sendMessage(jid, content, options) {
      assert.equal(jid, target);
      assert.equal(content.text, "synthetic");
      submissions++;
      handle(ws, options.messageId);
      return { key: { id: options.messageId, remoteJid: jid } };
    },
  };
}

test("a write is successful only after the server acknowledges that message ID", async () => {
  const socket = fakeSocket((ws, id) => {
    ws.emit(ackEvent, {attrs:{id:"other-message", error:"479"}});
    ws.emit(ackEvent, {attrs:{id}});
  });
  const result = await sendWithAcknowledgement(socket, target, {text:"synthetic"});
  assert.ok(result.key.id);
  assert.equal(socket.submissions, 1);
  assert.equal(socket.ws.listenerCount(ackEvent), 0);
});

test("server rejection preserves the concrete failure and never resends", async () => {
  const socket = fakeSocket((ws, id) => ws.emit(ackEvent, {attrs:{id,error:"463"}}));
  await assert.rejects(() => sendWithAcknowledgement(socket, target, {text:"synthetic"}), error => {
    assert.equal(error.status, 422);
    assert.equal(error.code, "wa_send_rejected");
    assert.equal(error.rejectionCode, "463");
    assert.equal(error.remoteJid, target);
    return true;
  });
  assert.equal(socket.submissions, 1);
  assert.equal(socket.ws.listenerCount(ackEvent), 0);
});

test("the normal HTTP send route returns a rejection instead of submitted success", async () => {
  const socket = fakeSocket((ws, id) => ws.emit(ackEvent, {attrs:{id,error:"479"}}));
  const handle = createBaileysRequestHandler({
    token:"fixture-token", port:17891, connection:"connected", socket,
    resolveSendJid: async () => target,
    sendMessage: (...args) => sendWithAcknowledgement(socket, ...args),
  });
  const request = Object.assign(Readable.from([JSON.stringify({phoneE164:"+12025550101",text:"synthetic"})]), {
    method:"POST", url:"/send", headers:{"x-wap-token":"fixture-token"},
  });
  let status, response;
  await handle(request,{setHeader(){},writeHead(value){status=value;},end(text){response=JSON.parse(text);}});
  assert.equal(status,422);
  assert.equal(response.code,"wa_send_rejected");
  assert.equal(response.rejectionCode,"479");
  assert.equal(response.jid,target);
  assert.equal(socket.submissions,1);
});

test("a disconnect or missing server acknowledgement is indeterminate and never resends", async () => {
  for (const handle of [(ws) => ws.emit("close"), () => {}]) {
    const socket = fakeSocket(handle);
    await assert.rejects(() => sendWithAcknowledgement(socket, target, {text:"synthetic"}, undefined, 5), {
      status: 502, code: "baileys_delivery_unknown", remoteJid: target,
    });
    assert.equal(socket.submissions, 1);
    assert.equal(socket.ws.listenerCount(ackEvent), 0);
    assert.equal(socket.ws.listenerCount("close"), 0);
  }
});

test("live receipts match verified private addresses and exclude sender and own devices", async () => {
  const events = [];
  const sock = { ev: new EventEmitter(), ws: new EventEmitter() };
  const recentRecipientReceipts = createRecentRecipientReceipts();
  attachRealtimeSocketHandlers(sock, {
    contacts: new Map([[target, { lidJid: "123456789012345@lid" }]]),
    messages: new Map(),
    labels: new Map(),
    chatLabelIds: new Map(),
    recentRecipientReceipts,
    groupMetadataCache: new Map(),
    groupService: { applyGroupSummary() {} },
    blocklistService: { applyBlocklistSnapshot() {}, applyBlocklistUpdate() {} },
    isSelfJid: (jid) => jid === "12025550100@s.whatsapp.net",
    isIgnoredJid: (jid) => jid.endsWith("@broadcast"),
    upsertContact() {},
    async resolvePnJid() { return target; },
    findContactByAnyJid() {},
    contactPayload() {},
    ingestMessage() {},
    scheduleContactsPush() {},
    push(type, payload) { events.push({ type, ...payload }); },
    logger: { debug() {} },
    recordPresenceDebug() {},
    getGeneration: () => 1,
    activeGeneration: () => 1,
  });
  for (const type of ["sender", "read-self", "retry"]) {
    sock.ws.emit("CB:receipt", { attrs: { id: "one", from: target, type } });
  }
  sock.ws.emit("CB:receipt", { attrs: { id: "one", from: "12025550100@s.whatsapp.net" } });
  sock.ws.emit("CB:receipt", { attrs: { id: "one", from: "1-2@g.us" } });
  assert.equal(events.length, 0);
  const key = { id: "one", remoteJid: target, fromMe: true };
  sock.ev.emit("messages.update", [{ key, update: { status: proto.WebMessageInfo.Status.READ } }]);
  sock.ev.emit("message-receipt.update", [{ key, receipt: { userJid: target, readTimestamp: 123 } }]);
  assert.equal(events.length, 0, "only the verified raw recipient receipt advances delivery");
  sock.ev.emit("messages.update", [{ key, update: { status: proto.WebMessageInfo.Status.ERROR, messageStubParameters: ["479"] } }]);
  assert.equal(events[0].items[0].ack, "failed");
  assert.match(events[0].items[0].error, /479/);
  sock.ws.emit("CB:receipt", { attrs: { id: "one", from: target }, content: [{ tag: "list", content: [{ tag: "item", attrs: { id: "two" } }] }] });
  assert.equal(events[1].items.map((item) => item.id).join(","), "one,two");
  assert.equal(events[1].items[0].ack, "delivered");
  assert.equal(events[1].items[0].remoteJid, target);
  await new Promise(setImmediate);
  assert.equal(events[2].items[0].remoteJid, "123456789012345@lid");
  assert.equal(recentRecipientReceipts.get(target, "one"), "delivered");
  assert.equal(recentRecipientReceipts.get("123456789012345@lid", "one"), "delivered");
  assert.equal(recentRecipientReceipts.get("123456789012346@lid", "one"), undefined);
  sock.ws.emit("CB:receipt", { attrs: { id: "one", from: target, type: "read", t: "123" } });
  assert.equal(events[3].items[0].ack, "read");
  assert.equal(recentRecipientReceipts.get(target, "one"), "read");
});

test("history restores confirmed one-to-one voice receipts and ignores unrelated or missing proof", () => {
  const { Status } = proto.WebMessageInfo;
  const key = {id:"voice",remoteJid:target,fromMe:true};
  const voice = {key,message:{audioMessage:{seconds:10,ptt:true}},status:Status.DELIVERY_ACK};
  assert.equal(historyRecipientReceipt(voice),"delivered");
  assert.equal(historyRecipientReceipt({...voice,status:Status.SERVER_ACK}),undefined);
  assert.equal(historyRecipientReceipt({...voice,key:{...key,fromMe:false}}),undefined);
  assert.equal(historyRecipientReceipt({...voice,key:{...key,remoteJid:"1-2@g.us"}}),undefined);
  const waiting = {...voice,status:Status.SERVER_ACK};
  assert.equal(historyRecipientReceipt({...waiting,userReceipt:[{userJid:"12025550102@s.whatsapp.net",playedTimestamp:10}]}),undefined);
  assert.equal(historyRecipientReceipt({...waiting,userReceipt:[{userJid:target,playedTimestamp:10}]}),"played");
  assert.equal(historyRecipientReceipt({...waiting,userReceipt:[{userJid:target,readTimestamp:0}]}),undefined);
  assert.equal(historyRecipientReceipt({...waiting,key:{...key,remoteJid:"123456789012345@lid"},userReceipt:[{userJid:target,receiptTimestamp:10}]},target),"delivered");
});

test("an early recipient receipt expires and cannot downgrade or move to another message", () => {
  let time = 0;
  const receipts = createRecentRecipientReceipts(() => time);
  receipts.remember(target,"voice","read");
  assert.equal(receipts.remember(target,"voice","delivered"),"read");
  assert.equal(receipts.get(target,"other-voice"),undefined);
  time = 120_000;
  assert.equal(receipts.get(target,"voice"),undefined);
});

test("explicit international numbers are never routed as WhatsApp internal IDs", async () => {
  const { resolveSendJid } = createSessionActions({
    accountId: "wa-test",
    eventSpool: { health: { blocked: false } },
    push() {},
    findContactByAnyJid() {},
    async resolvePnJid() { return ""; },
    getSocket: () => null,
    getConnection: () => "starting",
    getConnectPromise: () => null,
  });
  assert.equal(await resolveSendJid("+12025550101001"), "12025550101001@s.whatsapp.net");
  assert.equal(await resolveSendJid("12025550101001@lid"), "12025550101001@lid");
});
