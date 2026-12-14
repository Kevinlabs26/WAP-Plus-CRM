import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ensureLocaleLoaded,
  getLocaleVersion,
  isLocaleLoaded,
  subscribeLocaleChanges,
  translate,
} from "../src/i18n/runtime.ts";

test("i18n runtime keeps en and fr dictionaries lazy-loaded", async () => {
  const runtimeSource = readFileSync(
    new URL("../src/i18n/runtime.ts", import.meta.url),
    "utf8"
  );
  assert.doesNotMatch(runtimeSource, /import\s+\w+\s+from\s+["']\.\/locales\/(?:en|fr)/);

  assert.equal(isLocaleLoaded("zh-CN"), true);
  assert.equal(isLocaleLoaded("en"), false);
  assert.equal(isLocaleLoaded("fr"), false);

  let notifications = 0;
  const unsub = subscribeLocaleChanges(() => {
    notifications += 1;
  });
  const beforeVersion = getLocaleVersion();

  await ensureLocaleLoaded("en");
  assert.equal(isLocaleLoaded("en"), true);
  assert.equal(getLocaleVersion(), beforeVersion + 1);
  assert.equal(notifications, 1);
  assert.equal(
    translate("en", "messageBubble.queuedWithReason", { reason: "Offline" }),
    "Queued · Offline"
  );

  await ensureLocaleLoaded("fr");
  assert.equal(isLocaleLoaded("fr"), true);
  assert.equal(getLocaleVersion(), beforeVersion + 2);
  assert.equal(notifications, 2);
  assert.equal(
    translate("fr", "messageBubble.queuedWithReason", { reason: "Hors ligne" }),
    "En file · Hors ligne"
  );

  // Subsequent calls for an already loaded locale are no-ops.
  await ensureLocaleLoaded("en");
  assert.equal(getLocaleVersion(), beforeVersion + 2);
  unsub();
});
