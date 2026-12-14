import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const bundled = await build({
  stdin: {
    contents: `
      export { generateSuggestions, getSuggestionContextKey } from './src/lib/aiSuggest.ts';
      export { extractInboundVisionImages, buildOpenAiUserContent, supportsOpenAiVision, MAX_SINGLE_IMAGE_BASE64_CHARS } from './src/lib/aiVisionInput.ts';
      export { resolveMuseFallbackSettings, normalizeMuseFallbackProvider } from './src/lib/aiFailover.ts';
      export { checkAiMessages, setAiPrivacyPolicyProvider } from './src/lib/aiPrivacy.ts';
      export { defaultSettings } from './src/store/settingsDefaults.ts';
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

const ai = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`
);

const PNG_1PX =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const JPG_STUB = Buffer.from("ffd8ffe000104a46", "hex").toString("base64");

test("Muse fails over cleanly to configured OpenAI API on login/quota failure and invokes beforeSubmit once", async () => {
  const prevFetch = globalThis.fetch;
  const prevMuse = globalThis.museTest;
  let beforeSubmitCalls = 0;
  let openAiCalls = 0;

  globalThis.museTest = async (_prompt, _signal, _key, _context, _priority, onStart) => {
    await onStart?.();
    throw new Error("请先登录 Muse 网页版");
  };
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /api\.openai\.com\/v1\/chat\/completions/);
    openAiCalls++;
    assert.ok(init?.body);
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: "stop",
            message: { content: JSON.stringify([{ text: "Sure, let me help you check that.", tone: "Natural" }]) },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    const contact = { id: "c1", accountId: "acc1", name: "Alice" };
    const messages = [{ id: "m1", chatId: "chat1", direction: "in", body: "Hello!", sentAt: "2026-12-05T10:00:00Z" }];
    const settings = {
      ...ai.defaultSettings,
      aiProvider: "muse",
      aiMuseFallbackProvider: "auto",
      openaiKey: "sk-test-openai-key",
    };

    const result = await ai.generateSuggestions(contact, messages, settings, {
      auto: true,
      beforeSubmit: () => {
        beforeSubmitCalls++;
      },
    });
    assert.equal(result.fallback, false);
    assert.equal(result.source, "openai");
    assert.equal(result.suggestions[0]?.text, "Sure, let me help you check that.");
    assert.equal(openAiCalls, 1);
    assert.equal(beforeSubmitCalls, 1);
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.museTest = prevMuse;
  }
});

test("Muse never fails over when disabled (default), when submission is uncertain, or when Workspace Playbook requires Muse files", async () => {
  const prevFetch = globalThis.fetch;
  const prevMuse = globalThis.museTest;
  let apiCalled = false;
  globalThis.fetch = async () => {
    apiCalled = true;
    throw new Error("API should not be called");
  };

  try {
    const contact = { id: "c1", accountId: "acc1", name: "Bob" };
    const messages = [{ id: "m1", chatId: "chat1", direction: "in", body: "Price?", sentAt: "2026-12-05T10:00:00Z" }];

    // 1) Default aiMuseFallbackProvider = "" must keep error local and never call paid API
    globalThis.museTest = async () => {
      throw new Error("请先登录 Muse 网页版");
    };
    const offResult = await ai.generateSuggestions(contact, messages, {
      ...ai.defaultSettings,
      aiProvider: "muse",
      openaiKey: "sk-test-openai-key",
    });
    assert.equal(offResult.fallback, true);
    assert.equal(apiCalled, false);

    // 2) Submission-uncertain timeout must NEVER fail over even if auto failover is enabled
    globalThis.museTest = async () => {
      throw Object.assign(new Error("Muse 生成超时"), { museSubmissionUncertain: true });
    };
    const uncertainResult = await ai.generateSuggestions(contact, messages, {
      ...ai.defaultSettings,
      aiProvider: "muse",
      aiMuseFallbackProvider: "auto",
      openaiKey: "sk-test-openai-key",
    });
    assert.equal(uncertainResult.fallback, true);
    assert.equal(uncertainResult.submissionUncertain, true);
    assert.equal(apiCalled, false);

    // 3) Muse-Workspace-only Playbook with no local text content must NEVER fail over to external API
    globalThis.museTest = async () => {
      throw new Error("Muse 当前需要登录");
    };
    const workspaceOnlyResult = await ai.generateSuggestions(contact, messages, {
      ...ai.defaultSettings,
      aiProvider: "muse",
      aiMuseFallbackProvider: "openai",
      openaiKey: "sk-test-openai-key",
      aiPlaybookMuseMode: "workspace",
      aiPlaybookMuseWorkspaceLinked: true,
      aiPlaybooks: [
        {
          id: "pb1",
          name: "Workspace Only",
          content: "",
          summary: "",
          musePath: "/Playbooks/rules.md",
          museAccountId: "primary",
        },
      ],
      aiPlaybookBindings: { [JSON.stringify(["acc1", "chat1"])]: "pb1" },
    });
    assert.equal(workspaceOnlyResult.fallback, true);
    assert.equal(apiCalled, false);
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.museTest = prevMuse;
  }
});

test("extractInboundVisionImages enforces raster allowlist, bounds, direction, and replyTo scoping", () => {
  const messages = [
    { id: "out-1", chatId: "c1", direction: "out", body: "[image]", mediaUrl: `data:image/png;base64,${PNG_1PX}`, sentAt: "2026-12-05T09:00:00Z" },
    { id: "http-1", chatId: "c1", direction: "in", body: "[image]", mediaUrl: "https://evil.example/a.png", sentAt: "2026-12-05T09:01:00Z" },
    { id: "svg-1", chatId: "c1", direction: "in", body: "[image]", mediaUrl: "data:image/svg+xml;base64,PHN2Zz4=", sentAt: "2026-12-05T09:02:00Z" },
    { id: "big-1", chatId: "c1", direction: "in", body: "[image]", mediaUrl: `data:image/png;base64,${"A".repeat(ai.MAX_SINGLE_IMAGE_BASE64_CHARS + 10)}`, sentAt: "2026-12-05T09:03:00Z" },
    { id: "in-1", chatId: "c1", direction: "in", body: "[image]", mediaUrl: `data:image/jpg;base64,${JPG_STUB}`, sentAt: "2026-12-05T09:04:00Z" },
    { id: "in-2", chatId: "c1", direction: "in", body: "[image]", mediaUrl: `data:image/png;base64,${PNG_1PX}`, sentAt: "2026-12-05T09:05:00Z" },
    { id: "in-3", chatId: "c1", direction: "in", body: "[image]", mediaUrl: `data:image/webp;base64,${PNG_1PX}`, sentAt: "2026-12-05T09:06:00Z" },
  ];

  const extracted = ai.extractInboundVisionImages(messages);
  assert.equal(extracted.length, 2);
  assert.deepEqual(extracted.map((img) => img.messageId), ["in-2", "in-3"]);
  assert.equal(extracted[0].mimeType, "image/png");
  assert.equal(extracted[1].mimeType, "image/webp");

  const scoped = ai.extractInboundVisionImages(messages, messages[4]);
  assert.deepEqual(scoped.map((img) => img.messageId), ["in-1"]);
  assert.equal(scoped[0].mimeType, "image/jpeg");
});

test("checkAiMessages redacts blocked terms in multimodal text parts without touching image_url", () => {
  ai.setAiPrivacyPolicyProvider(() => ({ terms: "SECRET-SKU\n" }));
  try {
    const content = ai.buildOpenAiUserContent("Customer asks about SECRET-SKU product.", [
      {
        messageId: "m1",
        mimeType: "image/png",
        data: PNG_1PX,
        dataUrl: `data:image/png;base64,${PNG_1PX}`,
        sentAt: "2026-12-05T10:00:00Z",
      },
    ]);
    const checked = ai.checkAiMessages([
      { role: "system", content: "Helper for SECRET-SKU" },
      { role: "user", content },
    ]);
    assert.equal(checked[0].content, "Helper for [REDACTED LOCALLY]");
    assert.ok(Array.isArray(checked[1].content));
    assert.equal(checked[1].content[0].text, "Customer asks about [REDACTED LOCALLY] product.");
    assert.equal(checked[1].content[1].image_url.url, `data:image/png;base64,${PNG_1PX}`);
  } finally {
    ai.setAiPrivacyPolicyProvider(undefined);
  }
});

test("OpenAI provider sends image_url multimodal payload and retries text-only on HTTP 400", async () => {
  const prevFetch = globalThis.fetch;
  const capturedBodies = [];

  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}"));
    capturedBodies.push(body);
    if (capturedBodies.length === 1) {
      return new Response(
        JSON.stringify({ error: { message: "image_url is not supported by this deployment" } }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: "stop",
            message: { content: JSON.stringify([{ text: "I received your message.", tone: "Natural" }]) },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    const contact = { id: "c1", accountId: "acc1", name: "Alice" };
    const messages = [
      {
        id: "img1",
        chatId: "chat1",
        direction: "in",
        body: "[image]",
        mediaType: "image",
        mediaUrl: `data:image/png;base64,${PNG_1PX}`,
        sentAt: "2026-12-05T10:00:00Z",
      },
    ];
    const result = await ai.generateSuggestions(
      contact,
      messages,
      { ...ai.defaultSettings, aiProvider: "openai", openaiKey: "sk-test-openai-key" },
      { auto: true }
    );
    assert.equal(result.fallback, false);
    assert.equal(capturedBodies.length, 2);
    assert.ok(Array.isArray(capturedBodies[0].messages[1].content));
    assert.equal(capturedBodies[0].messages[1].content[1].type, "image_url");
    assert.equal(typeof capturedBodies[1].messages[1].content, "string");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("Gemini provider sends inlineData image parts while Groq text model stays text-only", async () => {
  const prevFetch = globalThis.fetch;
  const bodies = [];

  globalThis.fetch = async (url, init) => {
    const endpoint = String(url);
    if (endpoint.endsWith("/models")) {
      return new Response(
        JSON.stringify({ data: [{ id: "openai/gpt-oss-120b", active: true }] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    bodies.push({ url: endpoint, body: JSON.parse(String(init?.body || "{}")) });
    if (endpoint.includes("generativelanguage.googleapis.com")) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: { parts: [{ text: JSON.stringify([{ text: "This blue jacket is $45.", tone: "Natural" }]) }] },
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
            message: { content: JSON.stringify([{ text: "Please describe the photo details.", tone: "Natural" }]) },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    const contact = { id: "c1", accountId: "acc1", name: "Alice" };
    const messages = [
      {
        id: "img1",
        chatId: "chat1",
        direction: "in",
        body: "[image] How much is this?",
        mediaType: "image",
        mediaUrl: `data:image/png;base64,${PNG_1PX}`,
        sentAt: "2026-12-05T10:00:00Z",
      },
    ];
    const geminiResult = await ai.generateSuggestions(
      contact,
      messages,
      { ...ai.defaultSettings, aiProvider: "gemini", geminiKey: "AIza-test-key" },
      { auto: true }
    );
    assert.equal(geminiResult.fallback, false);
    const geminiParts = bodies[0].body.contents[0].parts;
    assert.equal(geminiParts.length, 2);
    assert.deepEqual(geminiParts[1].inlineData, { mimeType: "image/png", data: PNG_1PX });

    const groqResult = await ai.generateSuggestions(
      contact,
      messages,
      { ...ai.defaultSettings, aiProvider: "groq", groqKey: "gsk-test-key" },
      { auto: true }
    );
    assert.equal(groqResult.fallback, false);
    assert.equal(typeof bodies[1].body.messages[1].content, "string");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("all refactored AI Suggest and Failover/Vision modules stay within 300 lines", () => {
  const files = [
    "src/lib/aiVisionInput.ts",
    "src/lib/aiFailover.ts",
    "src/lib/aiSuggestPrompts.ts",
    "src/lib/aiSuggestParsers.ts",
    "src/lib/aiSuggestOutreach.ts",
    "src/lib/aiSuggestContext.ts",
    "src/lib/aiOpenAiSuggest.ts",
    "src/lib/aiGeminiSuggest.ts",
    "src/lib/aiOllamaSuggest.ts",
    "src/lib/aiMuseSuggest.ts",
    "src/lib/aiSuggest.ts",
    "src/components/settings/MuseWebFields.tsx",
  ];
  for (const rel of files) {
    const lines = fs.readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").split(/\r?\n/).length;
    assert.ok(lines <= 300, `${rel} has ${lines} lines (> 300)`);
  }
});
