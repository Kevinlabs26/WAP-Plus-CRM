import assert from "node:assert/strict";
import test from "node:test";
import { applyMessagesAck } from "../src/store/bridgeIngestHelpers.ts";

test("delivery ack only updates the source account", () => {
  const messages = [
    {
      id: "a-local",
      accountId: "account-a",
      chatId: "chat-a",
      direction: "out",
      body: "A",
      sentAt: "2026-08-12T10:00:00.000Z",
      deliveryStatus: "sent",
      waMessageId: "shared-key",
      phoneE164: "+12025550101",
    },
    {
      id: "b-local",
      accountId: "account-b",
      chatId: "chat-b",
      direction: "out",
      body: "B",
      sentAt: "2026-08-12T10:00:00.000Z",
      deliveryStatus: "sent",
      waMessageId: "shared-key",
      phoneE164: "+12025550101",
    },
  ];

  const result = applyMessagesAck(
    messages,
    [{ id: "shared-key", ack: "read", fromMe: true, remoteJid: "12025550101@s.whatsapp.net" }],
    "account-a"
  );
  assert.equal(result[0].deliveryStatus, "read");
  assert.equal(result[1].deliveryStatus, "sent");
});

test("confirmed pending sends report activity only for the source account", () => {
  const touched = [];
  const messages = [
    {id: "a", accountId: "wa-a", chatId: "chat-a", direction: "out", deliveryStatus: "pending", waMessageId: "shared", phoneE164: "+12025550101"},
    {id: "b", deviceId: "wa-b", chatId: "chat-b", direction: "out", deliveryStatus: "pending", waMessageId: "shared"},
  ];
  applyMessagesAck(messages, [{id: "shared", ack: "server", fromMe: true, remoteJid: "12025550101@s.whatsapp.net"}], "wa-a", m => touched.push(m.chatId));
  assert.deepEqual(touched, ["chat-a"]);
});

test("a rejection stays failed until a matching recipient delivery receipt is received", () => {
  const outbound = {id:"msg-a", accountId:"a", direction:"out", deliveryStatus:"sent",
    waKey:{id:"shared", remoteJid:"12025550101@s.whatsapp.net", fromMe:true}};
  const other = { ...outbound, id: "msg-other", waKey:{ ...outbound.waKey, remoteJid:"12025550102@s.whatsapp.net" } };
  const item = {id:"shared", remoteJid:"12025550101:5@c.us", fromMe:true};
  const original = [outbound, other];
  const rejected = applyMessagesAck(original, [{...item,status:0,ack:"sent",error:"WhatsApp 拒绝消息（479）"}], "a");
  assert.equal(rejected[0].deliveryStatus,"failed");
  assert.equal(rejected[0].lastError,"WhatsApp 拒绝消息（479）");
  assert.equal(rejected[0].waSendRejected,true);
  assert.deepEqual(rejected[1],other);
  assert.equal(applyMessagesAck(rejected,[{...item,ack:"server"}],"a"),rejected);
  assert.equal(applyMessagesAck(rejected,[{...item,ack:"read",fromMe:false}],"a"),rejected);
  assert.equal(applyMessagesAck(rejected,[{...item,ack:"read",remoteJid:undefined}],"a"),rejected);
  assert.equal(applyMessagesAck(rejected,[{...item,ack:"read"}],"b"),rejected);
  const delivered = applyMessagesAck(rejected,[{...item,ack:"delivered"}],"a");
  assert.equal(delivered[0].waReceiptStatus,"delivered");
  assert.equal(delivered[0].lastError,undefined);
  assert.equal(applyMessagesAck(delivered,[{...item,ack:"failed"}],"a"),delivered);
});
