import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pino from "pino";
import { createAccountSession } from "../baileys-bridge/accountSession.mjs";
import { createEventStreamHub } from "../baileys-bridge/eventStream.mjs";
import { isValidSessionAccountId, startMultiSessionServer } from "../baileys-bridge/multiSessionServer.mjs";

const TOKEN = "pool-test-token";

async function httpJson(url, { method = "GET", headers = {}, body } = {}) {
  const response = await fetch(url, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : {} };
}

test("isValidSessionAccountId matches Windows-safe lowercase desktop rules", () => {
  assert.equal(isValidSessionAccountId("wa-default"), true);
  assert.equal(isValidSessionAccountId("wa_2"), true);
  for (const invalid of ["", "wa-A", "../wa-a", "con", "com1", "lpt9", "a".repeat(65)]) {
    assert.equal(isValidSessionAccountId(invalid), false, `expected ${invalid} to fail`);
  }
});

test("multi-session server isolates routes, rejects missing session, and stops one account without affecting siblings", async (t) => {
  const disposedAccounts = [];
  const createdSessions = new Map();

  const poolServer = await startMultiSessionServer({
    port: 0,
    token: TOKEN,
    createSession: async ({ accountId, authDir }) => {
      let connection = "qr";
      const eventStream = createEventStreamHub({
        getSnapshot: () => ({ accountId, seq: 1, liveSeq: 0, statusRev: 1, connection }),
      });
      const session = {
        accountId,
        authDir,
        async connect() {
          connection = "connected";
        },
        async dispose() {
          connection = "logged_out";
          eventStream.closeAll();
          disposedAccounts.push(accountId);
        },
        getHttpDeps() {
          return {
            token: TOKEN,
            port: poolServer.port,
            accountId,
            connection,
            events: [{ seq: 1, type: "device.hello", accountId, payload: { accountId } }],
            sequence: 1,
            eventsDroppedThrough: 0,
            deletionEvents: [],
            eventStream,
            statusPayload: () => ({ accountId, connection, protocolVersion: 1, baileysVersion: "test" }),
          };
        },
      };
      createdSessions.set(accountId, session);
      return session;
    },
  });
  t.after(async () => {
    await poolServer.disposeAll();
    poolServer.server.close();
  });

  const baseUrl = `http://127.0.0.1:${poolServer.port}`;
  const unauthHealth = await httpJson(`${baseUrl}/_host/health`);
  assert.equal(unauthHealth.status, 401);

  const healthBefore = await httpJson(`${baseUrl}/_host/health`, {
    headers: { "X-Wap-Token": TOKEN },
  });
  assert.equal(healthBefore.status, 200);
  assert.equal(healthBefore.json.ok, true);
  assert.equal(healthBefore.json.mode, "multi-session");
  assert.equal(typeof healthBefore.json.pid, "number");
  assert.equal(typeof healthBefore.json.uptimeSec, "number");
  assert.ok(healthBefore.json.memory.rssBytes > 0);
  assert.equal(healthBefore.json.sessionCount, 0);
  assert.deepEqual(healthBefore.json.sessions, []);
  assert.deepEqual(healthBefore.json.sessionDetails, []);

  const keyHexA = randomBytes(32).toString("hex");
  const keyHexB = randomBytes(32).toString("hex");
  const ensureA = await httpJson(`${baseUrl}/_host/sessions/ensure`, {
    method: "POST",
    headers: { "X-Wap-Token": TOKEN },
    body: { accountId: "wa-a", authDir: "C:/tmp/wa-a", spoolKeyHex: keyHexA },
  });
  assert.equal(ensureA.status, 200);
  assert.equal(ensureA.json.reused, false);

  const ensureAReuse = await httpJson(`${baseUrl}/_host/sessions/ensure`, {
    method: "POST",
    headers: { "X-Wap-Token": TOKEN },
    body: { accountId: "wa-a", authDir: "C:/tmp/wa-a", spoolKeyHex: keyHexA },
  });
  assert.equal(ensureAReuse.status, 200);
  assert.equal(ensureAReuse.json.reused, true);

  const ensureAConflict = await httpJson(`${baseUrl}/_host/sessions/ensure`, {
    method: "POST",
    headers: { "X-Wap-Token": TOKEN },
    body: { accountId: "wa-a", authDir: "C:/tmp/other", spoolKeyHex: keyHexA },
  });
  assert.equal(ensureAConflict.status, 409);

  const ensureB = await httpJson(`${baseUrl}/_host/sessions/ensure`, {
    method: "POST",
    headers: { "X-Wap-Token": TOKEN },
    body: { accountId: "wa-b", authDir: "C:/tmp/wa-b", spoolKeyHex: keyHexB },
  });
  assert.equal(ensureB.status, 200);

  const missingHeader = await httpJson(`${baseUrl}/status`, {
    headers: { "X-Wap-Token": TOKEN },
  });
  assert.equal(missingHeader.status, 400);

  const unknownSession = await httpJson(`${baseUrl}/status`, {
    headers: { "X-Wap-Token": TOKEN, "X-Wap-Account-Id": "wa-c" },
  });
  assert.equal(unknownSession.status, 404);

  const statusA = await httpJson(`${baseUrl}/status`, {
    headers: { "X-Wap-Token": TOKEN, "X-Wap-Account-Id": "wa-a" },
  });
  const statusB = await httpJson(`${baseUrl}/status`, {
    headers: { "X-Wap-Token": TOKEN, "X-Wap-Account-Id": "wa-b" },
  });
  assert.equal(statusA.status, 200);
  assert.equal(statusA.json.accountId, "wa-a");
  assert.equal(statusB.status, 200);
  assert.equal(statusB.json.accountId, "wa-b");

  const healthBoth = await httpJson(`${baseUrl}/_host/health`, {
    headers: { "X-Wap-Token": TOKEN },
  });
  assert.equal(healthBoth.status, 200);
  assert.equal(healthBoth.json.sessionCount, 2);
  assert.equal(healthBoth.json.sessionDetails.length, 2);
  assert.ok(healthBoth.json.sessionDetails.some((item) => item.accountId === "wa-a"));
  assert.ok(healthBoth.json.sessionDetails.some((item) => item.accountId === "wa-b"));

  const stopA = await httpJson(`${baseUrl}/_host/sessions/stop`, {
    method: "POST",
    headers: { "X-Wap-Token": TOKEN },
    body: { accountId: "wa-a" },
  });
  assert.equal(stopA.status, 200);
  assert.equal(stopA.json.stopped, true);
  assert.deepEqual(disposedAccounts, ["wa-a"]);

  const statusAAfterStop = await httpJson(`${baseUrl}/status`, {
    headers: { "X-Wap-Token": TOKEN, "X-Wap-Account-Id": "wa-a" },
  });
  assert.equal(statusAAfterStop.status, 404);

  const statusBAfterStopA = await httpJson(`${baseUrl}/status`, {
    headers: { "X-Wap-Token": TOKEN, "X-Wap-Account-Id": "wa-b" },
  });
  assert.equal(statusBAfterStopA.status, 200);
  assert.equal(statusBAfterStopA.json.accountId, "wa-b");
});

test("real createAccountSession instances keep encrypted spools and contacts isolated in one process", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "wap-multi-session-"));
  const logger = pino({ level: "silent" });
  const sessions = new Map();
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));

  const server = await startMultiSessionServer({
    port: 0,
    token: TOKEN,
    createSession: async ({ accountId, authDir, spoolKeyHex }) => {
      const realSession = await createAccountSession({
        accountId,
        authDir,
        spoolKeyHex,
        token: TOKEN,
        logger,
        whatsAppWebVersion: { resolve: async () => [2, 3000, 1], rejected() {} },
      });
      const wrapped = {
        ...realSession,
        // Avoid outbound WhatsApp network handshakes during offline pool isolation tests.
        async connect() {},
      };
      sessions.set(accountId, wrapped);
      return wrapped;
    },
  });
  t.after(async () => {
    await server.disposeAll();
    server.server.close();
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  await httpJson(`${baseUrl}/_host/sessions/ensure`, {
    method: "POST",
    headers: { "X-Wap-Token": TOKEN },
    body: {
      accountId: "wa-alpha",
      authDir: join(rootDir, "wa-alpha"),
      spoolKeyHex: randomBytes(32).toString("hex"),
    },
  });
  await httpJson(`${baseUrl}/_host/sessions/ensure`, {
    method: "POST",
    headers: { "X-Wap-Token": TOKEN },
    body: {
      accountId: "wa-beta",
      authDir: join(rootDir, "wa-beta"),
      spoolKeyHex: randomBytes(32).toString("hex"),
    },
  });

  sessions.get("wa-alpha").getHttpDeps().push("device.hello", { id: "alpha" });
  const eventsAlpha = await httpJson(`${baseUrl}/events?after=0`, {
    headers: { "X-Wap-Token": TOKEN, "X-Wap-Account-Id": "wa-alpha" },
  });
  const eventsBeta = await httpJson(`${baseUrl}/events?after=0`, {
    headers: { "X-Wap-Token": TOKEN, "X-Wap-Account-Id": "wa-beta" },
  });
  assert.equal(eventsAlpha.status, 200);
  assert.equal(eventsAlpha.json.events.length, 1);
  assert.equal(eventsAlpha.json.events[0].accountId, "wa-alpha");
  assert.equal(eventsBeta.status, 200);
  assert.equal(eventsBeta.json.events.length, 0);
});

test("multi-session server confines session authDir to configured authRoot and rejects traversal", async (t) => {
  const authRoot = mkdtempSync(join(tmpdir(), "wap-pool-auth-root-"));
  t.after(() => rmSync(authRoot, { recursive: true, force: true }));

  const poolServer = await startMultiSessionServer({
    port: 0,
    token: TOKEN,
    authRoot,
    createSession: async ({ accountId, authDir }) => ({
      accountId,
      authDir,
      async connect() {},
      async dispose() {},
      getHttpDeps: () => ({ token: TOKEN, accountId }),
    }),
  });
  t.after(async () => {
    await poolServer.disposeAll();
    poolServer.server.close();
  });

  const baseUrl = `http://127.0.0.1:${poolServer.port}`;
  const validKeyHex = randomBytes(32).toString("hex");

  const validResponse = await httpJson(`${baseUrl}/_host/sessions/ensure`, {
    method: "POST",
    headers: { "X-Wap-Token": TOKEN },
    body: {
      accountId: "wa-a",
      authDir: join(authRoot, "wa-a"),
      spoolKeyHex: validKeyHex,
    },
  });
  assert.equal(validResponse.status, 200);

  for (const unsafeAuthDir of [
    join(authRoot, "wa-b"),
    join(authRoot, "..", "escape"),
    join(tmpdir(), "outside-auth-root"),
    `${join(authRoot, "wa-a")}\0evil`,
    "relative/wa-a",
  ]) {
    const rejected = await httpJson(`${baseUrl}/_host/sessions/ensure`, {
      method: "POST",
      headers: { "X-Wap-Token": TOKEN },
      body: {
        accountId: "wa-a",
        authDir: unsafeAuthDir,
        spoolKeyHex: validKeyHex,
      },
    });
    assert.equal(rejected.status, 400, `expected 400 for authDir=${unsafeAuthDir}`);
  }
});
