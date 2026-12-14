import assert from "node:assert/strict";
import test from "node:test";
import { findAccountPrivateChat, mergeImportedContactChatDuplicates } from "../src/store/chatDuplicateMerge.ts";

const address = "123456789012345@lid";
const contact = { id: "original", accountId: "wa-4", channelAddress: address };
const imported = { id: "campaign-contact", accountId: "wa-3", channelAddress: address };
const nativeChat = { id: "bridge-chat-original", contactId: contact.id, accountId: "wa-4", unread: 0 };
const split = {
  id: "bridge-chat-campaign-contact-wa-4", contactId: imported.id, accountId: "wa-4",
  updatedAt: "2026-12-03T23:26:27.000Z", lastMessage: "hello", lastMessageDirection: "out", hasMessageHistory: true, unread: 0,
};
const text = {
  id: "msg-text", chatId: split.id, contactId: imported.id, accountId: "wa-4", direction: "out",
  body: "hello", sentAt: split.updatedAt, deliveryStatus: "delivered", waReceiptStatus: "delivered",
  waMessageId: "original-whatsapp-id", systemKind: "broadcast_campaign",
};

test("campaign routing finds the exact private chat owned by the sending account", () => {
  assert.equal(findAccountPrivateChat([split, nativeChat], [imported, contact], imported, "wa-4"), nativeChat);
  assert.equal(findAccountPrivateChat([nativeChat], [imported, contact], imported, "wa-3"), undefined);
  assert.equal(findAccountPrivateChat([nativeChat], [imported, contact], { ...imported, channelAddress: "other@lid" }, "wa-4"), undefined);
});

test("the legacy campaign history moves to the existing chat with its original receipt and message ID", () => {
  const chats = [split, nativeChat];
  const options = { contacts: [contact, imported], protectedIds: new Set() };
  const repaired = mergeImportedContactChatDuplicates(chats, [text], split.id, options);
  assert.equal(repaired.replacements.get(split.id), nativeChat.id);
  assert.equal(repaired.selectedChatId, nativeChat.id);
  assert.equal(repaired.chats.length, 1);
  assert.equal(repaired.chats[0].lastMessage, "hello");
  assert.deepEqual(repaired.messages, [{ ...text, chatId: nativeChat.id, contactId: contact.id }]);
  assert.equal(mergeImportedContactChatDuplicates(repaired.chats, repaired.messages, nativeChat.id, options).changed, false);
  assert.equal(mergeImportedContactChatDuplicates(chats, [text], split.id, {
    ...options, protectedIds: new Set([split.id]),
  }).changed, false);
  assert.equal(mergeImportedContactChatDuplicates([{ ...split, historyRemapBlocked: true }, nativeChat], [text], split.id, options).changed, false);
});
