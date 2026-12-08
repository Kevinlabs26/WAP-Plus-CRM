import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const mocks = {
  react:
    "export const useRef = current => ({ current }); export const useEffect = fn => { globalThis.streamWatcherCleanup = fn(); };",
  "@/store/appStore":
    "export const useAppStore = f => f(globalThis.streamState); useAppStore.getState = () => globalThis.streamState; useAppStore.setState = p => Object.assign(globalThis.streamState, typeof p === 'function' ? p(globalThis.streamState) : p); useAppStore.subscribe = fn => { globalThis.streamSubscribers.push(fn); return () => {}; };",
  "@/lib/baileys":
    "export const baileysSessionEpoch = id => globalThis.streamEpochs.get(id) || 0; export const baileysEvents = async () => { throw new Error('Legacy poll should not run in stream mode'); }; export const baileysStatus = async () => { throw new Error('Legacy poll should not run in stream mode'); }; export const baileysSync = async () => ({ contacts: [], messages: [] }); export const baileysLabels = async () => ({ labels: [] }); export const baileysFetchAvatar = async () => null;",
  "@/lib/baileysStreamClient":
    `export const isBaileysStreamEnabled = () => true;
     export const getBaileysStreamIdentity = id => ({ accountId: id, sessionAccountId: id, phoneE164: '+12025550100', epoch: globalThis.streamEpochs.get(id) || 0 });
     export const observePushedBaileysStatus = (id, status) => { globalThis.streamObservedStatuses.push({ id, status }); return status; };
     export const configureBaileysStream = async specs => { globalThis.streamConfigured.push(specs); };
     export const acknowledgeBaileysStreamCursor = async (id, epoch, cursor) => { globalThis.streamAcks.push({ id, epoch, cursor }); return cursor; };
     export const refreshBaileysStream = async () => { globalThis.streamRefreshes += 1; };
     export const subscribeBaileysStream = async handlers => { globalThis.streamHandlers = handlers; return () => { globalThis.streamUnlistened = true; }; };`,
  "@/store/persist":
    "export const prunePersistedMessageMemory = () => {}; export const persist = () => {}; export const flushPersist = () => new Promise(resolve => { globalThis.streamFlushResolve = resolve; });",
  "@/lib/composerActivity": "export const isComposerTypingBusy = () => false;",
  "@/lib/groupJoinNotify": "export const notifyGroupJoinRequests = () => {};",
  "@/lib/syncDebug": "export const syncLog = () => {};",
  "@/i18n": "export const useI18n = () => ({ t: key => key });",
};

const built = await build({
  entryPoints: [fileURLToPath(new URL("../src/components/bridge/BaileysWatcher.tsx", import.meta.url))],
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
  alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) },
  plugins: [
    {
      name: "stream-watcher-mocks",
      setup(pluginBuild) {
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

const { BaileysWatcher } = await import(
  "data:text/javascript;base64," + Buffer.from(built.outputFiles[0].text).toString("base64")
);

const settle = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

test("stream mode configures Rust push pumps with no setInterval and acks only after flushPersist", async () => {
  const timers = [];
  const frames = [];
  const intervals = [];
  const handlers = new Map();
  const ingested = [];
  globalThis.streamEpochs = new Map([["wa-a", 1]]);
  globalThis.streamSubscribers = [];
  globalThis.streamConfigured = [];
  globalThis.streamAcks = [];
  globalThis.streamObservedStatuses = [];
  globalThis.streamRefreshes = 0;
  globalThis.streamUnlistened = false;

  globalThis.window = {
    setTimeout(fn, ms) {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeout() {},
    setInterval(fn, ms) {
      intervals.push({ fn, ms });
      return intervals.length;
    },
    clearInterval() {},
    addEventListener(k, fn) {
      handlers.set(k, fn);
    },
    removeEventListener(k) {
      handlers.delete(k);
    },
  };
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
  globalThis.requestAnimationFrame = (fn) => {
    frames.push(fn);
    return frames.length;
  };
  globalThis.cancelAnimationFrame = () => {};
  globalThis.sessionStorage = { getItem: () => "5", setItem() {} };
  globalThis.streamState = {
    hydrated: true,
    uiReady: true,
    activeNav: "chats",
    settings: {
      sendChannel: "baileys",
      waAccounts: [{ id: "wa-a", label: "A", status: "connecting" }],
      activeAccountId: "wa-a",
      liveBaileysAccountId: "wa-a",
    },
    phones: [],
    contacts: [],
    chats: [],
    messages: [],
    baileysUi: {},
    ingestBridgeEvents: async (events) => {
      ingested.push(events);
    },
    pushToast() {},
    setBaileysUi(patch) {
      Object.assign(globalThis.streamState.baileysUi, patch);
    },
    setBaileysLoginOpen() {},
    syncWhatsAppLabels() {},
  };

  BaileysWatcher();
  await settle();
  try {
    assert.equal(intervals.length, 0);
    assert.equal(globalThis.streamConfigured.length, 1);
    assert.equal(globalThis.streamConfigured[0][0].legacyCursor, 5);

    globalThis.streamHandlers.onStatus({
      accountId: "wa-a",
      sessionAccountId: "wa-a",
      epoch: 1,
      status: { connection: "connected", user: { id: "12025550100:1@s.whatsapp.net", name: "Alice" } },
    });
    assert.equal(globalThis.streamObservedStatuses.length, 1);
    assert.equal(globalThis.streamState.settings.waAccounts[0].status, "connected");

    // Stale epoch events are dropped before reaching ingest or ack.
    globalThis.streamHandlers.onEvents({
      accountId: "wa-a",
      sessionAccountId: "wa-a",
      epoch: 0,
      response: { cursor: 99, events: [{ type: "messages.sync", seq: 99, payload: { items: [{ id: "stale" }] } }] },
    });
    assert.equal(timers.filter((t) => t.ms === 40).length, 0);

    globalThis.streamHandlers.onEvents({
      accountId: "wa-a",
      sessionAccountId: "wa-a",
      epoch: 1,
      response: {
        cursor: 12,
        events: [{ type: "messages.sync", seq: 12, payload: { items: [{ id: "msg-1" }], live: true } }],
      },
    });
    assert.equal(timers.filter((t) => t.ms === 40).length, 0);
    frames.shift()();
    await settle();
    assert.equal(ingested.flat().flatMap((e) => e.payload.items)[0].id, "msg-1");
    assert.equal(globalThis.streamAcks.length, 0);

    globalThis.streamFlushResolve();
    await settle();
    assert.deepEqual(globalThis.streamAcks, [{ id: "wa-a", epoch: 1, cursor: 12 }]);

    handlers.get("wap:refresh-account-status")();
    handlers.get("online")();
    assert.equal(globalThis.streamRefreshes, 2);
  } finally {
    globalThis.streamWatcherCleanup();
    assert.equal(globalThis.streamUnlistened, true);
  }
});

test("backgrounded or unfocused windows ingest live events via microtask without throttled idle or 40ms timers", async () => {
  for (const scenario of [
    { hidden: true, hasFocus: () => true },
    { hidden: false, hasFocus: () => false },
  ]) {
    const timers = [];
    const ingested = [];
    let ricCalls = 0;
    let rafCalls = 0;
    globalThis.streamEpochs = new Map([["wa-a", 1]]);
    globalThis.streamSubscribers = [];
    globalThis.streamConfigured = [];
    globalThis.streamAcks = [];
    globalThis.streamObservedStatuses = [];
    globalThis.streamRefreshes = 0;
    globalThis.streamUnlistened = false;

    globalThis.window = {
      setTimeout(fn, ms) {
        timers.push({ fn, ms });
        return timers.length;
      },
      clearTimeout() {},
      requestIdleCallback() {
        ricCalls += 1;
        return ricCalls;
      },
      cancelIdleCallback() {},
      addEventListener() {},
      removeEventListener() {},
    };
    globalThis.document = {
      hidden: scenario.hidden,
      hasFocus: scenario.hasFocus,
      addEventListener() {},
      removeEventListener() {},
    };
    globalThis.requestAnimationFrame = () => {
      rafCalls += 1;
      return rafCalls;
    };
    globalThis.cancelAnimationFrame = () => {};
    globalThis.sessionStorage = { getItem: () => "0", setItem() {} };
    globalThis.streamState = {
      hydrated: true,
      uiReady: true,
      activeNav: "chats",
      settings: {
        sendChannel: "baileys",
        waAccounts: [{ id: "wa-a", label: "A", status: "connected" }],
        activeAccountId: "wa-a",
        liveBaileysAccountId: "wa-a",
      },
      phones: [],
      contacts: [],
      chats: [],
      messages: [],
      baileysUi: {},
      ingestBridgeEvents: async (events) => {
        ingested.push(events);
      },
      pushToast() {},
      setBaileysUi() {},
      setBaileysLoginOpen() {},
      syncWhatsAppLabels() {},
    };

    BaileysWatcher();
    await settle();
    try {
      globalThis.streamHandlers.onEvents({
        accountId: "wa-a",
        sessionAccountId: "wa-a",
        epoch: 1,
        response: {
          cursor: 42,
          events: [{ type: "messages.sync", seq: 42, payload: { items: [{ id: "bg-live-1" }], live: true } }],
        },
      });
      // Do not fire any timers, requestIdleCallback, or requestAnimationFrame; microtasks alone must deliver.
      await settle();
      assert.equal(ricCalls, 0);
      assert.equal(rafCalls, 0);
      assert.equal(timers.filter((t) => t.ms === 40).length, 0);
      assert.equal(ingested.flat().flatMap((e) => e.payload.items)[0].id, "bg-live-1");
    } finally {
      globalThis.streamWatcherCleanup();
      delete globalThis.window.requestIdleCallback;
      delete globalThis.window.cancelIdleCallback;
    }
  }
});

test("rejected or rewound stream acks retry without optimistic livelock and epoch bumps clear confirmed state", async () => {
  const timers = [];
  const frames = [];
  const ackResponses = [() => Promise.reject(new Error("ipc busy")), (c) => Promise.resolve(c - 1), (c) => Promise.resolve(c)];
  globalThis.streamEpochs = new Map([["wa-a", 1]]);
  globalThis.streamSubscribers = [];
  globalThis.streamConfigured = [];
  globalThis.streamAcks = [];
  globalThis.streamObservedStatuses = [];
  globalThis.streamRefreshes = 0;

  mocks["@/lib/baileysStreamClient"] = `export const isBaileysStreamEnabled = () => true;
    export const getBaileysStreamIdentity = id => ({ accountId: id, sessionAccountId: id, phoneE164: '+12025550100', epoch: globalThis.streamEpochs.get(id) || 0 });
    export const observePushedBaileysStatus = (_id, status) => status;
    export const configureBaileysStream = async specs => { globalThis.streamConfigured.push(specs); };
    export const acknowledgeBaileysStreamCursor = async (id, epoch, cursor) => { globalThis.streamAcks.push({ id, epoch, cursor }); return globalThis.nextAckHandler(cursor); };
    export const refreshBaileysStream = async () => { globalThis.streamRefreshes += 1; };
    export const subscribeBaileysStream = async handlers => { globalThis.streamHandlers = handlers; return () => {}; };`;

  const rebuilt = await build({
    entryPoints: [fileURLToPath(new URL("../src/components/bridge/BaileysWatcher.tsx", import.meta.url))],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) },
    plugins: [
      {
        name: "stream-watcher-livelock-mocks",
        setup(pluginBuild) {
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
  const { BaileysWatcher: LivelockWatcher } = await import(
    "data:text/javascript;base64," + Buffer.from(rebuilt.outputFiles[0].text).toString("base64")
  );

  globalThis.window = {
    setTimeout(fn, ms) {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeout() {},
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
  globalThis.requestAnimationFrame = (fn) => {
    frames.push(fn);
    return frames.length;
  };
  globalThis.cancelAnimationFrame = () => {};
  globalThis.sessionStorage = { getItem: () => "0", setItem() {} };
  globalThis.streamState = {
    hydrated: true,
    uiReady: true,
    activeNav: "chats",
    settings: {
      sendChannel: "baileys",
      waAccounts: [{ id: "wa-a", label: "A", status: "connected" }],
      activeAccountId: "wa-a",
      liveBaileysAccountId: "wa-a",
    },
    phones: [],
    contacts: [],
    chats: [],
    messages: [],
    baileysUi: {},
    ingestBridgeEvents: async () => {},
    pushToast() {},
    setBaileysUi() {},
    setBaileysLoginOpen() {},
    syncWhatsAppLabels() {},
  };

  let ackIdx = 0;
  globalThis.nextAckHandler = (cursor) => ackResponses[Math.min(ackIdx++, ackResponses.length - 1)](cursor);

  LivelockWatcher();
  await settle();
  try {
    globalThis.streamHandlers.onEvents({
      accountId: "wa-a",
      sessionAccountId: "wa-a",
      epoch: 1,
      response: {
        cursor: 20,
        events: [{ type: "messages.sync", seq: 20, payload: { items: [{ id: "m-20" }], live: true } }],
      },
    });
    frames.shift()();
    await settle();
    globalThis.streamFlushResolve();
    await settle();
    assert.equal(globalThis.streamAcks.length, 1);

    // Retry #1 (2000ms) -> Rust returns lower saved cursor (19 < 20), so scheduler keeps retrying.
    timers.filter((t) => t.ms === 2000).at(-1).fn();
    await settle();
    globalThis.streamFlushResolve();
    await settle();
    assert.equal(globalThis.streamAcks.length, 2);

    // Retry #2 (2000ms) -> succeeds at 20.
    timers.filter((t) => t.ms === 2000).at(-1).fn();
    await settle();
    globalThis.streamFlushResolve();
    await settle();
    assert.equal(globalThis.streamAcks.length, 3);
    assert.equal(timers.filter((t) => t.ms === 2000).length, 2);

    // Re-delivered durable batch at cursor <= saved (e.g. spool rewind) must still re-ack!
    globalThis.streamHandlers.onEvents({
      accountId: "wa-a",
      sessionAccountId: "wa-a",
      epoch: 1,
      response: {
        cursor: 15,
        events: [{ type: "messages.sync", seq: 15, payload: { items: [{ id: "m-15" }], live: true } }],
      },
    });
    frames.shift()();
    await settle();
    globalThis.streamFlushResolve();
    await settle();
    assert.equal(globalThis.streamAcks.at(-1).cursor, 15);
  } finally {
    globalThis.streamWatcherCleanup();
  }
});
