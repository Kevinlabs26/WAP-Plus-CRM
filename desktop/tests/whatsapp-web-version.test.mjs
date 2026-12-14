import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CONNECTION_CONFIG } from "baileys";
import { createWhatsAppWebVersionResolver } from "../baileys-bridge/whatsappWebVersion.mjs";

test("uses the SDK version during an outage and refreshes after a WhatsApp rejection", async () => {
  let now = 0;
  let requests = 0;
  let candidate;
  const resolver = createWhatsAppWebVersionResolver(async ({ signal, redirect }) => {
    assert.ok(signal instanceof AbortSignal);
    assert.equal(redirect, "error");
    requests++;
    if (!candidate) throw new Error("offline");
    return { isLatest: true, version: candidate };
  }, () => now);

  const fallback = await resolver.resolve();
  assert.deepEqual(fallback, DEFAULT_CONNECTION_CONFIG.version);
  candidate = [2, 3000, fallback[2] + 1];
  now += 60_000;
  assert.deepEqual(await resolver.resolve(), candidate);

  resolver.rejected();
  now += 59_999;
  assert.deepEqual(await resolver.resolve(), candidate);
  assert.equal(requests, 2);

  candidate = [2, 3000, fallback[2] - 1];
  now++;
  assert.deepEqual(await resolver.resolve(), [2, 3000, fallback[2] + 1]);
  assert.equal(requests, 3);
});
