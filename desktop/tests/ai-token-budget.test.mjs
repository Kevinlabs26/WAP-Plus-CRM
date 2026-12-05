import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const gemini = await readFile(
  new URL("../src/lib/gemini.ts", import.meta.url),
  "utf8"
);
const prompts = await readFile(
  new URL("../src/lib/aiSuggestPrompts.ts", import.meta.url),
  "utf8"
);
const openAiSuggest = await readFile(
  new URL("../src/lib/aiOpenAiSuggest.ts", import.meta.url),
  "utf8"
);
const ollamaSuggest = await readFile(
  new URL("../src/lib/aiOllamaSuggest.ts", import.meta.url),
  "utf8"
);
const customerCard = await readFile(
  new URL("../src/lib/aiCustomerCard.ts", import.meta.url),
  "utf8"
);

assert.match(gemini, /maxOutputTokens/);
assert.match(prompts, /const SINGLE_REPLY_TOKENS = 512/);
assert.match(prompts, /const MULTI_REPLY_TOKENS = 1536/);
assert.match(
  openAiSuggest,
  /chatCompletionOptions\([^\n]+opts\.auto \|\| opts\.replyTo \|\| opts\.count === 1 \? SINGLE_REPLY_TOKENS : MULTI_REPLY_TOKENS\)/
);
assert.equal(
  [...openAiSuggest.matchAll(/signal: .*AbortSignal\.timeout\(60_000\)/g)].length,
  2
);
assert.match(
  ollamaSuggest,
  /async function requestOllamaReply\([\s\S]*?const timeout = AbortSignal\.timeout\(timeoutMs \?\? 60_000\);[\s\S]*?for \(;;\)/
);
assert.equal(
  [...customerCard.matchAll(/signal: [^\n]*AbortSignal\.timeout\(60_000\)/g)].length,
  4
);

console.log("ai-token-budget.test.mjs ok");
