import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { createSocketLivenessMonitor } from "../baileys-bridge/socketLiveness.mjs";

test("socket liveness monitor probes after sleep gaps and reconnects dead or stale sockets", async () => {
  let clock = 1_000_000;
  let connection = "connected";
  let disposed = false;
  let paused = false;
  let staleReasons = [];
  let wakeReasons = [];
  let socket = {
    ws: { isOpen: true },
    query: async () => ({ tag: "iq" }),
  };

  const monitor = createSocketLivenessMonitor({
    getConnection: () => connection,
    getSocket: () => socket,
    isDisposed: () => disposed,
    isPaused: () => paused,
    onStaleSocket: (reason) => staleReasons.push(reason),
    onWakeReconnect: (reason) => wakeReasons.push(reason),
    now: () => clock,
    sleepGapMs: 45_000,
    pingTimeoutMs: 20,
  });

  // Normal tick does nothing.
  clock += 15_000;
  await monitor.checkNow();
  assert.deepEqual(staleReasons, []);

  // Sleep jump with healthy ping keeps connection alive.
  clock += 60_000;
  await monitor.checkNow();
  assert.deepEqual(staleReasons, []);

  // Sleep jump with hung ping detects silent dead socket.
  socket = { ws: { isOpen: true }, query: () => new Promise(() => {}) };
  clock += 60_000;
  await monitor.checkNow();
  assert.deepEqual(staleReasons, ["ping-timeout-after-sleep"]);

  // Sleep jump when ws already closed reconnects immediately.
  socket = { ws: { isOpen: false }, query: async () => {} };
  clock += 60_000;
  await monitor.checkNow();
  assert.deepEqual(staleReasons, ["ping-timeout-after-sleep", "socket-closed-after-sleep"]);

  // Sleep jump while reconnecting clears long backoff via wake reconnect.
  connection = "reconnecting";
  clock += 60_000;
  await monitor.checkNow();
  assert.deepEqual(wakeReasons, ["sleep-resume"]);

  // Disposed or paused never trigger.
  paused = true;
  clock += 60_000;
  await monitor.checkNow();
  assert.equal(wakeReasons.length, 1);
  paused = false;
  connection = "logged_out";
  clock += 60_000;
  await monitor.checkNow();
  assert.equal(staleReasons.length, 2);
});

const builtIngest = await build({
  stdin: {
    contents: `export { createIngestSlice } from "./src/store/ingestSlice.ts";`,
    resolveDir: fileURLToPath(new URL("../", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
  alias: {
    "@": fileURLToPath(new URL("../src", import.meta.url)),
    "@shared": fileURLToPath(new URL("../../shared", import.meta.url)),
  },
  plugins: [
    {
      name: "ingest-bg-slice-mocks",
      setup(pluginBuild) {
        const mocks = {
          "@/lib/composerActivity": "export const isComposerTypingBusy = () => false;",
          "@/lib/storage": "export const clearStoredRemoteMessages=async()=>{};export const updateStoredMessageAcks=async()=>[];export const updateStoredMessageEdits=async()=>{};export const deleteStoredMessagesByKeys=async()=>{};export const registerChatMessageReplacements=()=>{};export const getStorageEngine=()=>'sqlite';export const canPersistRowDeltas=()=>false;export const saveAppState=async()=>{};",
          "@/lib/syncDebug": "export const noteMainThreadWork=()=>{};export const syncLog=()=>{};export const isSyncDebugEnabled=()=>false;",
          "@/lib/mediaCache": "export const bridgeMessageMediaCacheId=(a,b)=>a+':'+b;export const cacheMediaUrls=async()=>{};",
          "@/lib/inboundMessageNotify": "export const notifyInboundMessages=()=>{};",
          "@/lib/aiAutoReply": "export const emitLiveInboundMessages=()=>{};",
        };
        pluginBuild.onResolve({ filter: /.*/ }, (args) =>
          mocks[args.path] ? { path: args.path, namespace: "mock" } : undefined
        );
        pluginBuild.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({
          contents: mocks[args.path],
          loader: "js",
        }));
      },
    },
  ],
});

const { createIngestSlice } = await import(
  "data:text/javascript;base64," + Buffer.from(builtIngest.outputFiles[0].text).toString("base64")
);

test("backgrounded ingestSlice drains multi-slice batches via microtask without relying on setTimeout", async () => {
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  let zeroTimers = 0;
  try {
    globalThis.window = {
      setTimeout() {
        zeroTimers += 1;
        return zeroTimers;
      },
      clearTimeout() {},
    };
    globalThis.document = { hidden: true, hasFocus: () => false };

    let state = {
      hydrated: false,
      phones: [],
      contacts: [],
      chats: [],
      messages: [],
      followUps: [],
      scheduledMessages: [],
      activities: [],
      peerPresenceByKey: {},
      selectedPhoneId: null,
      selectedContactId: null,
      selectedChatId: null,
      settings: { waAccounts: [{ id: "wa-a", status: "connected" }], groupWelcomeSeen: {}, scheduledMessages: [] },
      pushToast() {},
      recomputeStats() {},
    };
    const set = (patch) => {
      const next = typeof patch === "function" ? patch(state) : patch;
      if (next && next !== state) state = { ...state, ...next };
    };
    const slice = createIngestSlice({ set, get: () => state });

    const events = Array.from({ length: 130 }, (_, index) => ({
      type: "contacts.sync",
      deviceId: "wa-a",
      payload: { items: [{ id: `c-${index}`, name: `Contact ${index}`, phoneE164: `+1202555${String(index).padStart(4, "0")}` }] },
    }));
    await slice.ingestBridgeEvents(events);
    assert.equal(state.contacts.length, 130);
    assert.equal(zeroTimers, 0);
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDoc;
  }
});
