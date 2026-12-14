import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createSessionStorage,
  matchesProtocolMessageKey,
} from "../baileys-bridge/sessionStorage.mjs";

test("matchesProtocolMessageKey enforces fromMe ownership, remoteJid, and message id", () => {
  const storedOutgoing = {
    remoteJid: "33612345678:1@s.whatsapp.net",
    id: "MSG-OUT-1",
    fromMe: true,
  };
  const storedIncoming = {
    remoteJid: "33612345678@s.whatsapp.net",
    id: "MSG-IN-1",
    fromMe: false,
  };

  assert.equal(
    matchesProtocolMessageKey(storedOutgoing, {
      remoteJid: "33612345678@s.whatsapp.net",
      id: "MSG-OUT-1",
      fromMe: true,
    }),
    true
  );

  // GHSA-mchp-4q3r-rw7m: forged retry receipt asking fromMe:true must never receive an incoming message.
  assert.equal(
    matchesProtocolMessageKey(storedIncoming, {
      remoteJid: "33612345678@s.whatsapp.net",
      id: "MSG-IN-1",
      fromMe: true,
    }),
    false
  );

  // Cross-chat lookup must be rejected even if message id and fromMe happen to match.
  assert.equal(
    matchesProtocolMessageKey(storedOutgoing, {
      remoteJid: "33699999999@s.whatsapp.net",
      id: "MSG-OUT-1",
      fromMe: true,
    }),
    false
  );

  assert.equal(
    matchesProtocolMessageKey(storedIncoming, {
      remoteJid: "33612345678@s.whatsapp.net",
      id: "MSG-IN-1",
      fromMe: false,
    }),
    true
  );
});

test("getProtocolMessageForKey refuses to return mismatched fromMe or foreign-chat messages", async (t) => {
  const authDir = mkdtempSync(join(tmpdir(), "wap-session-storage-sec-"));
  t.after(() => rmSync(authDir, { recursive: true, force: true }));

  const storage = await createSessionStorage({
    authDir,
    masterKeyBuffer: randomBytes(32),
  });
  t.after(async () => {
    await storage.closeStores();
  });

  const incomingEnvelope = {
    key: {
      remoteJid: "33611112222@s.whatsapp.net",
      id: "SHARED-ID-1",
      fromMe: false,
    },
    message: { conversation: "Secret incoming customer message" },
  };
  const outgoingEnvelope = {
    key: {
      remoteJid: "33633334444@s.whatsapp.net",
      id: "OUT-ID-2",
      fromMe: true,
    },
    message: { conversation: "Own sent message" },
  };

  storage.rememberRawWa(incomingEnvelope.key.id, incomingEnvelope);
  storage.rememberRawWa(outgoingEnvelope.key.id, outgoingEnvelope);

  const spoofedRetry = await storage.getProtocolMessageForKey({
    remoteJid: "33611112222@s.whatsapp.net",
    id: "SHARED-ID-1",
    fromMe: true,
  });
  assert.equal(spoofedRetry, undefined);

  const crossChatLookup = await storage.getProtocolMessageForKey({
    remoteJid: "33655556666@s.whatsapp.net",
    id: "OUT-ID-2",
    fromMe: true,
  });
  assert.equal(crossChatLookup, undefined);

  const validRetry = await storage.getProtocolMessageForKey({
    remoteJid: "33633334444:2@s.whatsapp.net",
    id: "OUT-ID-2",
    fromMe: true,
  });
  assert.deepEqual(validRetry, { conversation: "Own sent message" });

  const validIncomingPollRef = await storage.getProtocolMessageForKey({
    remoteJid: "33611112222@s.whatsapp.net",
    id: "SHARED-ID-1",
    fromMe: false,
  });
  assert.deepEqual(validIncomingPollRef, { conversation: "Secret incoming customer message" });
});
