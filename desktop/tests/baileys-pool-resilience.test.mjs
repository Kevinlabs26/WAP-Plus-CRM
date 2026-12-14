import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const sourceRoot = fileURLToPath(new URL("../src", import.meta.url));
const mocks = {
  "@/lib/bridge": `export const isTauri = () => true;
    export const bridgeInvoke = (...args) => globalThis.poolBridgeInvoke(...args);`,
  "@/lib/syncDebug": "export const syncLog = () => {};",
};

const built = await build({
  stdin: {
    contents: `export { request, resetBaileysRuntimeCache } from "./src/lib/baileysCore.ts";`,
    resolveDir: fileURLToPath(new URL("../", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
  alias: {
    "@": sourceRoot,
    "@shared": fileURLToPath(new URL("../../shared", import.meta.url)),
  },
  plugins: [
    {
      name: "pool-resilience-boundary",
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /.*/ }, (args) =>
          mocks[args.path] ? { path: args.path, namespace: "mock" } : undefined
        );
        pluginBuild.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({
          contents: mocks[args.path],
        }));
      },
    },
  ],
});

const { request, resetBaileysRuntimeCache } = await import(
  "data:text/javascript;base64," + Buffer.from(built.outputFiles[0].text).toString("base64")
);

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;

beforeEach(() => {
  resetBaileysRuntimeCache();
  globalThis.window = {
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (id) => clearTimeout(id),
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.window = originalWindow;
  delete globalThis.poolBridgeInvoke;
});

test("401 unauthorized evicts sibling accounts sharing stale pool runtime and recovers GET /status", async () => {
  let generation = 1;
  let poolRestarted = false;
  const runtimeCalls = [];
  globalThis.poolBridgeInvoke = async (cmd, { accountId }) => {
    assert.equal(cmd, "baileys_runtime");
    runtimeCalls.push({ accountId, generation });
    return {
      accountId,
      baseUrl: `http://127.0.0.1:${generation === 1 ? 17001 : 17002}`,
      token: `tok-${generation}`,
    };
  };

  const fetchHistory = [];
  globalThis.fetch = async (url, init) => {
    const token = init.headers["X-Wap-Token"];
    const acct = init.headers["X-Wap-Account-Id"];
    fetchHistory.push({ url, token, acct });
    if (poolRestarted && token === "tok-1") {
      return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
    }
    return new Response(JSON.stringify({ accountId: acct, connection: "connected" }), { status: 200 });
  };

  // Warm cache for both sibling accounts on pool generation 1.
  await request("/status", undefined, "wa-a");
  await request("/status", undefined, "wa-b");
  assert.equal(runtimeCalls.length, 2);

  // Simulate pool restart issuing a new port/token on next runtime lookup.
  poolRestarted = true;
  generation = 2;

  // Trigger 401 on wa-a -> should evict both wa-a and wa-b, then recover wa-a automatically.
  const recoveredA = await request("/status", undefined, "wa-a");
  assert.equal(recoveredA.connection, "connected");
  assert.equal(fetchHistory.at(-1).token, "tok-2");

  // Sibling wa-b must also resolve fresh generation 2 without touching stale tok-1.
  await request("/status", undefined, "wa-b");
  assert.equal(fetchHistory.at(-1).token, "tok-2");
  assert.deepEqual(
    runtimeCalls.slice(2).map((c) => `${c.accountId}:${c.generation}`),
    ["wa-a:2", "wa-b:2"]
  );
});

test("404 session not started evicts only target session and self-heals GET /status", async () => {
  const runtimeCounts = { "wa-a": 0, "wa-b": 0 };
  globalThis.poolBridgeInvoke = async (_cmd, { accountId }) => {
    runtimeCounts[accountId] += 1;
    return {
      accountId,
      baseUrl: "http://127.0.0.1:17005",
      token: `tok-${accountId}-${runtimeCounts[accountId]}`,
    };
  };

  globalThis.fetch = async (_url, init) => {
    const token = init.headers["X-Wap-Token"];
    if (token === "tok-wa-a-1") {
      return new Response(JSON.stringify({ error: "session not started" }), { status: 404 });
    }
    return new Response(JSON.stringify({ accountId: init.headers["X-Wap-Account-Id"], connection: "connected" }), {
      status: 200,
    });
  };

  await request("/status", undefined, "wa-a");
  await request("/status", undefined, "wa-b");
  const recovered = await request("/status", undefined, "wa-a");
  await request("/status", undefined, "wa-b");

  assert.equal(recovered.connection, "connected");
  assert.equal(runtimeCounts["wa-a"], 2);
  assert.equal(runtimeCounts["wa-b"], 1);
});

test("network failure evicts sibling accounts sharing dead pool port", async () => {
  let port = 17101;
  let oldPoolDown = false;
  const runtimeCalls = [];
  globalThis.poolBridgeInvoke = async (_cmd, { accountId }) => {
    runtimeCalls.push({ accountId, port });
    return { accountId, baseUrl: `http://127.0.0.1:${port}`, token: `tok-${port}` };
  };

  globalThis.fetch = async (url, init) => {
    if (oldPoolDown && url.startsWith("http://127.0.0.1:17101")) {
      throw new TypeError("Failed to fetch");
    }
    return new Response(JSON.stringify({ accountId: init.headers["X-Wap-Account-Id"], ok: true }), { status: 200 });
  };

  // Warm cache for both accounts on port 17101, then take down the old pool port.
  await request("/status", undefined, "wa-a");
  await request("/status", undefined, "wa-b");
  oldPoolDown = true;
  port = 17102;

  await request("/status", undefined, "wa-a");
  await request("/status", undefined, "wa-b");

  assert.deepEqual(
    runtimeCalls.map((c) => `${c.accountId}:${c.port}`),
    ["wa-a:17101", "wa-b:17101", "wa-a:17102", "wa-b:17102"]
  );
});

test("POST /send on 401 does not replay without uncertainty and evicts stale pool entry", async () => {
  let gen = 1;
  const fetchCalls = [];
  globalThis.poolBridgeInvoke = async (_cmd, { accountId }) => ({
    accountId,
    baseUrl: `http://127.0.0.1:${gen === 1 ? 17201 : 17202}`,
    token: `tok-${gen}`,
  });

  globalThis.fetch = async (_url, init) => {
    fetchCalls.push(init.headers["X-Wap-Token"]);
    if (init.headers["X-Wap-Token"] === "tok-1") {
      gen = 2;
      return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
    }
    return new Response(JSON.stringify({ ok: true, id: "msg-2" }), { status: 200 });
  };

  await assert.rejects(
    () =>
      request("/send", { method: "POST", body: JSON.stringify({ to: "+12025550101", text: "hi" }) }, "wa-a"),
    (err) => {
      assert.equal(err.status, 401);
      assert.equal(err.deliveryUncertain, undefined);
      return true;
    }
  );
  assert.deepEqual(fetchCalls, ["tok-1"]);

  // Next call gets fresh generation 2 without manual reset.
  const sent = await request("/send", { method: "POST", body: JSON.stringify({ to: "+12025550101", text: "hi" }) }, "wa-a");
  assert.equal(sent.ok, true);
  assert.deepEqual(fetchCalls, ["tok-1", "tok-2"]);
});
