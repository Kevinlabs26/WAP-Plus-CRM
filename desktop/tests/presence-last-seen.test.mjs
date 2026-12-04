import assert from "node:assert/strict";
import test from "node:test";
import { applyPresenceUpdate } from "../src/store/presenceIngest.ts";

const jid = "12025550101@s.whatsapp.net";
const now = 1_796_331_480_000;

function update(previous, at, ...items) {
  return applyPresenceUpdate(previous, {
    contacts: [],
    chats: [],
    selectedChatId: null,
    selectedContactId: null,
    items: items.map(item => ({ jid, ...item })),
    now: at,
  });
}

test("offline presence shows a last-seen time only when WhatsApp supplies one", () => {
  const seen = now - 60_000;
  for (const lastSeen of [seen / 1000, String(seen)]) {
    const known = update({}, now, { presence: "unavailable", lastSeen });
    assert.equal(known[jid].lastSeen, seen);
    const unknown = update(known, now + 1000, { presence: "unavailable" });
    assert.equal(unknown[jid].lastSeen, undefined);
  }
  const unknown = update({}, now, { presence: "unavailable" });
  assert.equal(unknown[jid].lastSeen, undefined);
});

test("an expired online event never becomes a last-seen timestamp", () => {
  const known = update({}, now, { presence: "unavailable", lastSeen: now - 60_000 });
  const online = update(known, now + 1000, { presence: "available" });
  assert.equal(online[jid].presence, "available");

  const expired = update(online, now + 92_000);
  assert.equal(expired[jid].presence, "unavailable");
  assert.equal(expired[jid].lastSeen, undefined);
});
