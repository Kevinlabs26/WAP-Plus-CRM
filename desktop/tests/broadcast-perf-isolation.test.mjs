import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const sourceRoot = fileURLToPath(new URL("../src", import.meta.url));
const mocks = {
  "@/lib/idb": `
    export const clearAppState = async () => {};
    export const idbDelPrefix = async () => 0;
    export const loadAppState = async () => null;
    export const saveAppState = async () => {};
  `,
  "@/lib/bridge": `export const isTauri = () => false;`,
  "@/lib/mediaCache": `export const clearMediaCache = async () => 0;`,
};

const built = await build({
  stdin: {
    contents: `
      export { normalizeSnapshotText } from './src/lib/storage.ts';
      export { decodeBroadcastMediaBlob, clearBroadcastMediaBlobCache } from './src/lib/broadcastMediaDecode.ts';
      export { indexTrackedMessages } from './src/lib/messageLookupIndex.ts';
      export { setVoiceRecordingActive, isVoiceRecordingActive, clearVoiceRecordingActive } from './src/lib/composerActivity.ts';
    `,
    resolveDir: fileURLToPath(new URL("../", import.meta.url)),
  },
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  alias: { "@": sourceRoot },
  plugins: [
    {
      name: "broadcast-perf-mocks",
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) =>
          mocks[args.path] ? { path: args.path, namespace: "mock" } : undefined
        );
        builder.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({
          contents: mocks[args.path],
        }));
      },
    },
  ],
});

const {
  normalizeSnapshotText,
  decodeBroadcastMediaBlob,
  clearBroadcastMediaBlobCache,
  indexTrackedMessages,
  setVoiceRecordingActive,
  isVoiceRecordingActive,
  clearVoiceRecordingActive,
} = await import(
  `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`
);

test("normalizeSnapshotText preserves identity when clean, fixes surrogates, and skips large ASCII base64 URLs", () => {
  const cleanPayload = {
    text: "hello world",
    items: [{ id: "1", note: "ok" }],
  };
  assert.equal(normalizeSnapshotText(cleanPayload), cleanPayload);

  const largeBase64 = `data:image/png;base64,${"A".repeat(2048)}`;
  const withSurrogate = {
    media: largeBase64,
    bad: `prefix-\uD83D-suffix`,
    list: ["clean", `bad-\uDC00`],
  };
  const normalized = normalizeSnapshotText(withSurrogate);
  assert.equal(normalized.media, largeBase64);
  assert.equal(normalized.bad, "prefix-\uFFFD-suffix");
  assert.deepEqual(normalized.list, ["clean", "bad-\uFFFD"]);
});

test("decodeBroadcastMediaBlob caches repeated media IDs and evicts oldest beyond capacity", () => {
  clearBroadcastMediaBlobCache();
  const sampleUrl = "data:image/png;base64,Zml4dHVyZQ==";
  const first = decodeBroadcastMediaBlob("media-1", sampleUrl, "image/png");
  const second = decodeBroadcastMediaBlob("media-1", sampleUrl, "image/png");
  assert.equal(first, second);

  for (let index = 2; index <= 9; index++) {
    decodeBroadcastMediaBlob(`media-${index}`, sampleUrl, "image/png");
  }
  const redecoded = decodeBroadcastMediaBlob("media-1", sampleUrl, "image/png");
  assert.notEqual(redecoded, first);
  clearBroadcastMediaBlobCache();
});

test("indexTrackedMessages returns empty on no tracked IDs and finds tail matches without scanning all items", () => {
  const history = Array.from({ length: 5000 }, (_, idx) => ({
    id: `msg-${idx}`,
    body: `text-${idx}`,
  }));
  assert.equal(indexTrackedMessages(history, new Set()).size, 0);

  let inspectedFirst = false;
  Object.defineProperty(history[0], "id", {
    get() {
      inspectedFirst = true;
      return "msg-0";
    },
  });
  const tracked = indexTrackedMessages(
    history,
    new Set(["msg-4998", "msg-4999"])
  );
  assert.equal(tracked.size, 2);
  assert.equal(tracked.get("msg-4999")?.body, "text-4999");
  assert.equal(inspectedFirst, false);
});

test("voice recording active state is ref-counted across multiple composer owners", () => {
  clearVoiceRecordingActive();
  const mainOwner = {};
  const multiOwner = {};
  assert.equal(isVoiceRecordingActive(), false);
  setVoiceRecordingActive(mainOwner, true);
  setVoiceRecordingActive(multiOwner, true);
  assert.equal(isVoiceRecordingActive(), true);
  setVoiceRecordingActive(mainOwner, false);
  assert.equal(isVoiceRecordingActive(), true);
  setVoiceRecordingActive(multiOwner, false);
  assert.equal(isVoiceRecordingActive(), false);
});
