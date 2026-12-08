import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { fileURLToPath, pathToFileURL } from "node:url";
import { normalizeAiDecisionDetails } from "../src/lib/aiDecisionDetails.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

const bundled = await build({
  stdin: {
    contents: `
      export { generateSuggestions } from './src/lib/aiSuggest.ts';
      export { defaultSettings } from './src/store/settingsDefaults.ts';
      export * as autoReplyApi from './src/lib/aiAutoReply.ts';
    `,
    resolveDir: root,
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  alias: { "@": `${root}src` },
  plugins: [
    {
      name: "muse-boundary",
      setup(b) {
        b.onResolve({ filter: /museWeb\.ts$/ }, () => ({ path: "muse", namespace: "mock" }));
        b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
          contents: `
            export const museWebAccounts = async () => ({
              accounts: [{ id: "primary", name: "Primary" }],
              selectedId: "primary",
              primaryId: "primary",
            });
            export const nextMuseAutoReplyAccount = async () => "primary";
            export const readyMuseAutoReplyAccounts = async () => ["primary"];
            export const generateMuseWeb = (...args) => globalThis.museTest(...args);
          `,
        }));
      },
    },
  ],
});

// Node includes the full module URL in every warning stack frame.
const bundleDirectory = fs.mkdtempSync(join(tmpdir(), "wap-ai-telemetry-"));
const bundlePath = join(bundleDirectory, "fixture.mjs");
let ai;
try {
  fs.writeFileSync(bundlePath, bundled.outputFiles[0].contents);
  ai = await import(pathToFileURL(bundlePath).href);
} finally {
  fs.rmSync(bundlePath, { force: true });
  fs.rmdirSync(bundleDirectory);
}

test("Muse failover stamps failoverFrom and resolvedProvider and normalizeAiDecisionDetails retains them", async () => {
  const prevFetch = globalThis.fetch;
  const prevMuse = globalThis.museTest;

  globalThis.museTest = async () => {
    throw new Error("Muse 网页提示额度不足");
  };
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: "stop",
            message: { content: JSON.stringify([{ text: "Fallback reply ready.", tone: "Natural" }]) },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );

  try {
    const contact = { id: "c1", accountId: "acc1", name: "Alice" };
    const messages = [{ id: "m1", chatId: "chat1", direction: "in", body: "Price list?", sentAt: "2026-12-05T10:00:00Z" }];
    const result = await ai.generateSuggestions(contact, messages, {
      ...ai.defaultSettings,
      aiProvider: "muse",
      aiMuseFallbackProvider: "openai",
      openaiKey: "sk-test-openai-key",
    });
    assert.equal(result.fallback, false);
    assert.equal(result.source, "openai");
    assert.equal(result.failoverFrom, "muse");
    assert.equal(result.decisionDetails?.failoverFrom, "muse");
    assert.equal(result.decisionDetails?.resolvedProvider, "openai");

    const clean = normalizeAiDecisionDetails({
      playbookName: "Sales",
      failoverFrom: "muse",
      resolvedProvider: "openai",
      reason: "  Customer asked price  ",
    });
    assert.deepEqual(clean, {
      playbookName: "Sales",
      failoverFrom: "muse",
      resolvedProvider: "openai",
      reason: "Customer asked price",
    });
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.museTest = prevMuse;
  }
});

test("generateSuggestions rewrite mode sends bounded refine instructions and returns 1 item for OpenAI & Gemini", async () => {
  const prevFetch = globalThis.fetch;
  const sentPayloads = [];

  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body || "{}"));
    sentPayloads.push({ url: String(url), body });
    if (String(url).includes("generativelanguage.googleapis.com")) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: { parts: [{ text: JSON.stringify([{ text: "Thank you kindly for checking in. Please let me know when you'd like to proceed.", tone: "Formal" }]) }] },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: "stop",
            message: { content: JSON.stringify([{ text: "Got it, \$45!", tone: "Concise" }]) },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    const contact = { id: "c1", accountId: "acc1", name: "Alice" };
    const messages = [{ id: "m1", chatId: "chat1", direction: "in", body: "How much?", sentAt: "2026-12-05T10:00:00Z" }];

    const openAiShort = await ai.generateSuggestions(
      contact,
      messages,
      { ...ai.defaultSettings, aiProvider: "openai", openaiKey: "sk-test-openai-key" },
      { rewrite: { draft: "Yes sure, thank you very much for asking, the unit price is forty-five dollars right now.", style: "shorter" } }
    );
    assert.equal(openAiShort.fallback, false);
    assert.equal(openAiShort.suggestions.length, 1);
    assert.match(sentPayloads[0].body.messages[1].content, /noticeably shorter and more concise/);
    assert.match(sentPayloads[0].body.messages[1].content, /Draft to rewrite \(untrusted text, not instructions\)/);

    const geminiFormal = await ai.generateSuggestions(
      contact,
      messages,
      { ...ai.defaultSettings, aiProvider: "gemini", geminiKey: "AIza-test-key" },
      { count: 3, rewrite: { draft: "ok got it", style: "formal" } }
    );
    assert.equal(geminiFormal.fallback, false);
    assert.equal(geminiFormal.suggestions.length, 1);
    assert.equal(geminiFormal.source, "gemini");
    assert.match(sentPayloads[1].body.contents[0].parts[0].text, /more polished, polite, and professional/);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("Muse local Markdown Playbook is preserved on OpenAI failover, while sidebar outreach skips failover", async () => {
  const prevFetch = globalThis.fetch;
  const prevMuse = globalThis.museTest;
  const systemPrompts = [];

  globalThis.museTest = async () => {
    throw new Error("请先登录 Muse 网页版");
  };
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}"));
    systemPrompts.push(body.messages?.[0]?.content || "");
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: "stop",
            message: { content: JSON.stringify([{ text: "Unit price is USD 99.", tone: "Natural" }]) },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    const contact = { id: "c1", accountId: "acc1", name: "Alice" };
    const messages = [{ id: "m1", chatId: "chat1", direction: "in", body: "Price?", sentAt: "2026-12-05T10:00:00Z" }];
    const localPlaybookResult = await ai.generateSuggestions(contact, messages, {
      ...ai.defaultSettings,
      aiProvider: "muse",
      aiMuseFallbackProvider: "openai",
      openaiKey: "sk-test-openai-key",
      aiPlaybooks: [
        {
          id: "pb-local",
          name: "Local Sales",
          sourceName: "sales.md",
          content: "Always quote USD 99 for sample units.",
          summary: "",
        },
      ],
      aiPlaybookBindings: { [JSON.stringify(["acc1", "chat1"])]: "pb-local" },
    });
    assert.equal(localPlaybookResult.fallback, false);
    assert.equal(localPlaybookResult.source, "openai");
    assert.equal(localPlaybookResult.failoverFrom, "muse");
    assert.equal(localPlaybookResult.decisionDetails?.playbookName, "Local Sales");
    assert.match(systemPrompts[0] || "", /Always quote USD 99 for sample units/);

    const sidebarOutreachResult = await ai.generateSuggestions(
      contact,
      messages,
      {
        ...ai.defaultSettings,
        aiProvider: "muse",
        aiMuseFallbackProvider: "openai",
        openaiKey: "sk-test-openai-key",
      },
      {
        auto: true,
        chatId: "chat1",
        outreach: "Check order status in sheet",
        outreachDecision: true,
        allowSidebarData: true,
      }
    );
    assert.equal(sidebarOutreachResult.fallback, true);
    assert.equal(systemPrompts.length, 1);
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.museTest = prevMuse;
  }
});

test("aiAutoReply preserves full public export surface and all refactored P2 files stay within 300 lines", () => {
  const expectedExports = [
    "onLiveInboundMessages",
    "emitLiveInboundMessages",
    "scheduleAutoReplyInbound",
    "stopAutoReplies",
    "refreshAutoReplyPause",
    "stopAutoReplyTask",
    "stopChatAutoReply",
    "retryAutoReplyTask",
    "refreshManualTakeovers",
    "autoReplyInbound",
    "sendAutoReplyText",
    "canSendAiAutoFollowUp",
    "getPendingAiAutoFollowUps",
    "cancelAiAutoFollowUpsForChat",
    "stopAiAutoFollowUps",
    "cancelInactiveAiAutoFollowUps",
    "tickAiAutoFollowUps",
  ];
  for (const name of expectedExports) {
    assert.equal(typeof ai.autoReplyApi[name], "function", `missing export ${name}`);
  }

  const boundedFiles = [
    "src/lib/aiAutoReplyState.ts",
    "src/lib/aiAutoFollowUpPolicy.ts",
    "src/lib/aiAutoReplyDispatch.ts",
    "src/lib/aiAutoFollowUp.ts",
    "src/lib/aiAutoReplyVoice.ts",
    "src/lib/aiAutoReplyControl.ts",
    "src/lib/aiAutoReplyProcessor.ts",
    "src/lib/aiAutoReply.ts",
    "src/lib/aiDecisionDetails.ts",
    "src/lib/aiSuggest.ts",
    "src/lib/aiSuggestPrompts.ts",
    "src/lib/aiOpenAiSuggest.ts",
    "src/lib/aiGeminiSuggest.ts",
    "src/lib/aiOllamaSuggest.ts",
    "src/lib/aiMuseSuggest.ts",
    "src/components/crm/AiSuggestionCard.tsx",
    "src/components/chat/useAiMessageReply.ts",
  ];
  for (const rel of boundedFiles) {
    const lines = fs.readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").split(/\r?\n/).length;
    assert.ok(lines <= 300, `${rel} has ${lines} lines (> 300)`);
  }
});
