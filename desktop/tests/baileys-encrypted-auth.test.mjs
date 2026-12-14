import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import makeWASocket from "baileys";
import pino from "pino";
import {
  AUTH_FILE_MAGIC,
  decryptAuthDirectoryToPlaintext,
  sanitizeAuthFileName,
  useEncryptedMultiFileAuthState,
} from "../baileys-bridge/encryptedAuthState.mjs";

test("useEncryptedMultiFileAuthState encrypts creds and keys at rest and round-trips", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "wap-auth-enc-"));
  const masterKey = randomBytes(32);
  try {
    const first = await useEncryptedMultiFileAuthState(workDir, masterKey);
    first.state.creds.me = { id: "243810000001@s.whatsapp.net", name: "BridgeTester" };
    await first.saveCreds();
    await first.state.keys.set({
      "app-state-sync-key": {
        "key-1": { keyData: new Uint8Array([1, 2, 3, 4]) },
      },
      session: {
        "peer:1/2": { token: Buffer.from("secret-session") },
      },
    });

    const rawCreds = await readFile(join(workDir, "creds.json"));
    assert.ok(rawCreds.subarray(0, AUTH_FILE_MAGIC.length).equals(AUTH_FILE_MAGIC));
    assert.equal(rawCreds.toString("utf8").includes("BridgeTester"), false);

    const reloaded = await useEncryptedMultiFileAuthState(workDir, masterKey);
    assert.equal(reloaded.state.creds.me?.name, "BridgeTester");
    const syncKeys = await reloaded.state.keys.get("app-state-sync-key", ["key-1"]);
    assert.deepEqual(Array.from(syncKeys["key-1"].keyData), [1, 2, 3, 4]);
    const sessions = await reloaded.state.keys.get("session", ["peer:1/2"]);
    assert.equal(Buffer.from(sessions["peer:1/2"].token).toString("utf8"), "secret-session");

    const keys = reloaded.state.keys;
    for (const invalidId of ["invalid\\key", "bad\0key"]) {
      await assert.rejects(keys.get("session", [invalidId]), /Invalid Baileys auth file name/);
      await assert.rejects(keys.set({ session: { [invalidId]: { token: Buffer.alloc(1) } } }), /Invalid Baileys auth file name/);
      await assert.rejects(keys.set({ session: { [invalidId]: null } }), /Invalid Baileys auth file name/);
    }
    for (const invalidFile of ["", " ", ".", "..", "...", "bad\\name", "bad\0name"]) {
      assert.throws(() => sanitizeAuthFileName(invalidFile), /Invalid Baileys auth file name/);
    }

    const blockedPath = join(workDir, "session-blocked.json");
    await mkdir(blockedPath);
    const pendingKeys = { session: { blocked: { token: Buffer.from("retry") } } };
    await assert.rejects(keys.set(pendingKeys));
    await rm(blockedPath, { recursive: true });
    await keys.set(pendingKeys);
    assert.deepEqual((await keys.get("session", ["blocked"])).blocked, pendingKeys.session.blocked);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("useEncryptedMultiFileAuthState migrates legacy plaintext files and supports rollback", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "wap-auth-mig-"));
  const masterKey = randomBytes(32);
  try {
    const legacyCreds = {
      registrationId: 12345,
      me: { id: "225070000001@s.whatsapp.net", name: "LegacyUser" },
    };
    await writeFile(join(workDir, "creds.json"), JSON.stringify(legacyCreds), "utf8");

    const loaded = await useEncryptedMultiFileAuthState(workDir, masterKey);
    assert.equal(loaded.state.creds.me?.name, "LegacyUser");

    const migratedBytes = await readFile(join(workDir, "creds.json"));
    assert.ok(migratedBytes.subarray(0, AUTH_FILE_MAGIC.length).equals(AUTH_FILE_MAGIC));
    assert.equal(migratedBytes.toString("utf8").includes("LegacyUser"), false);

    // Wrong key must fail GCM authentication.
    await assert.rejects(() => useEncryptedMultiFileAuthState(workDir, randomBytes(32)));

    // Rollback helper restores valid plaintext JSON.
    const rollback = await decryptAuthDirectoryToPlaintext(workDir, masterKey);
    assert.equal(rollback.restored, 1);
    const plainText = await readFile(join(workDir, "creds.json"), "utf8");
    assert.equal(JSON.parse(plainText).me.name, "LegacyUser");
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("7.2.1 opens two existing encrypted account states without changing their login identities", async () => {
  const root = await mkdtemp(join(tmpdir(), "wap-auth-upgrade-"));
  const masterKey = randomBytes(32);
  const sockets = [];
  const accounts = ["12025550100", "12025550101"];
  try {
    const savedAccounts = await Promise.all(accounts.map(async (phone, index) => {
      const directory = join(root, phone);
      const { state, saveCreds } = await useEncryptedMultiFileAuthState(directory, masterKey);
      const me = { id: `${phone}:1@s.whatsapp.net`, name: `Account ${index + 1}` };
      Object.assign(state.creds, { me, registered: true });
      await saveCreds();
      await state.keys.set({ session: { "12025550102.1": Buffer.from([index]) } });
      return { directory, me, registrationId: state.creds.registrationId, index };
    }));

    for (const { directory, me, registrationId, index } of savedAccounts) {
      const priorBytes = await readFile(join(directory, "creds.json"));
      const { state } = await useEncryptedMultiFileAuthState(directory, masterKey);
      const socket = makeWASocket({ auth: state, autoConnect: false, logger: pino({ level: "silent" }) });
      sockets.push(socket);
      assert.deepEqual(socket.authState.creds.me, me);
      assert.equal(socket.authState.creds.registered, true);
      assert.equal(socket.authState.creds.registrationId, registrationId);
      assert.deepEqual(await readFile(join(directory, "creds.json")), priorBytes);
      assert.deepEqual(await Array.fromAsync(state.keys.listIds("session")), ["12025550102.1"]);
      assert.deepEqual((await state.keys.get("session", ["12025550102.1"]))["12025550102.1"], Buffer.from([index]));

      const secretId = `12025550102@s.whatsapp.net_${me.id.split(":")[0]}@s.whatsapp.net_same-message`;
      await state.keys.set({ "message-secret": { [secretId]: { secret: Buffer.from([index]) } } });
      assert.deepEqual(await Array.fromAsync(socket.authState.keys.listIds("message-secret")), [secretId]);
      await state.keys.set({ "message-secret": { [secretId]: null } });
      assert.deepEqual(await Array.fromAsync(state.keys.listIds("message-secret")), []);
    }
  } finally {
    for (const socket of sockets) await socket.end();
    await rm(root, { recursive: true, force: true });
  }
});
