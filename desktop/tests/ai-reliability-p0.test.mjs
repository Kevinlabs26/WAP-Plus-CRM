import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import {
  canContinueAutoReplyRetry,
  FRESH_CATCHUP_AUTO_REPLY_WINDOW_MS,
  isEligibleForInboundAutoReply,
  isPreSubmissionOutreachRetryable,
  isRetryableMuseError,
  MUSE_AUTO_REPLY_MAX_RETRIES,
  MUSE_AUTO_REPLY_MAX_WAIT_MS,
  NON_MUSE_AUTO_REPLY_MAX_RETRIES,
  NON_MUSE_AUTO_REPLY_MAX_WAIT_MS,
  resolveOutreachTickBatchLimit,
} from "../src/lib/aiReliabilityPolicy.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

test("Muse login and quota errors stop retrying while transient errors remain bounded", () => {
  for (const blocking of [
    "请先登录 Muse 网页版",
    "Muse 当前需要登录，请在 AI 设置中打开 Muse 完成登录",
    "Muse 网页提示额度不足，请在 Muse 窗口查看",
    "insufficient credits",
    "Usage quota reached",
  ]) {
    assert.equal(isRetryableMuseError(new Error(blocking), blocking, false), false, blocking);
  }
  assert.equal(
    isRetryableMuseError(new Error("Muse 后台连接超时：Muse 正在恢复后台连接，请稍候"), "Muse 后台连接超时：Muse 正在恢复后台连接，请稍候", false),
    true
  );
  assert.equal(isRetryableMuseError(new Error("Muse 生成超时"), "Muse 生成超时", true), false);

  assert.equal(canContinueAutoReplyRetry("muse", MUSE_AUTO_REPLY_MAX_RETRIES - 1, MUSE_AUTO_REPLY_MAX_WAIT_MS - 1), true);
  assert.equal(canContinueAutoReplyRetry("muse", MUSE_AUTO_REPLY_MAX_RETRIES, 1000), false);
  assert.equal(canContinueAutoReplyRetry("muse", 1, MUSE_AUTO_REPLY_MAX_WAIT_MS), false);
  assert.equal(canContinueAutoReplyRetry("openai", NON_MUSE_AUTO_REPLY_MAX_RETRIES - 1, 1000), true);
  assert.equal(canContinueAutoReplyRetry("openai", NON_MUSE_AUTO_REPLY_MAX_RETRIES, 1000), false);
  assert.equal(canContinueAutoReplyRetry("openai", 0, NON_MUSE_AUTO_REPLY_MAX_WAIT_MS), false);
});

test("outreach retry policy and tick batch limit respect provider safety and pool capacity", () => {
  assert.equal(isPreSubmissionOutreachRetryable("muse", "Muse 后台连接超时：Muse 正在恢复后台连接，请稍候", false), true);
  assert.equal(isPreSubmissionOutreachRetryable("muse", "Muse 自动重连失败", false), true);
  assert.equal(isPreSubmissionOutreachRetryable("muse", "Muse 后台连接超时", true), false);
  assert.equal(isPreSubmissionOutreachRetryable("muse", "请先登录 Muse 网页版", false), false);
  assert.equal(isPreSubmissionOutreachRetryable("muse", "Muse 网页提示额度不足", false), false);
  for (const paid of ["openai", "custom", "gemini", "vertex", "openrouter", "groq", "ollama"]) {
    assert.equal(isPreSubmissionOutreachRetryable(paid, "Muse 后台连接超时", false), false, paid);
  }

  assert.equal(resolveOutreachTickBatchLimit("muse", 1), 2);
  assert.equal(resolveOutreachTickBatchLimit("muse", 3), 6);
  assert.equal(resolveOutreachTickBatchLimit("muse", 10), 8);
  assert.equal(resolveOutreachTickBatchLimit("ollama", 1), 2);
  for (const api of ["openai", "gemini", "vertex", "openrouter", "groq", "custom"]) {
    assert.equal(resolveOutreachTickBatchLimit(api, 1), 6, api);
  }
});

test("reconnect catch-up auto-reply triggers only for fresh 1:1 non-history inbound messages", () => {
  const now = Date.parse("2026-12-05T18:00:00Z");
  assert.equal(isEligibleForInboundAutoReply({ direction: "in", isGroup: true, sentAt: "2020-01-01T00:00:00Z" }, true, now, "events"), true);
  assert.equal(isEligibleForInboundAutoReply({ direction: "in", isGroup: false, sentAt: now - 30_000 }, false, now, "snapshot"), true);
  assert.equal(isEligibleForInboundAutoReply({ direction: "in", isGroup: false, sentAt: now - FRESH_CATCHUP_AUTO_REPLY_WINDOW_MS }, false, now, "snapshot"), true);
  assert.equal(isEligibleForInboundAutoReply({ direction: "in", isGroup: false, sentAt: now - FRESH_CATCHUP_AUTO_REPLY_WINDOW_MS - 1 }, false, now, "snapshot"), false);
  assert.equal(isEligibleForInboundAutoReply({ direction: "in", isGroup: false, sentAt: now - 10_000 }, false, now, "history"), false);
  assert.equal(isEligibleForInboundAutoReply({ direction: "in", isGroup: true, sentAt: now - 10_000 }, false, now, "snapshot"), false);
  assert.equal(isEligibleForInboundAutoReply({ direction: "out", isGroup: false, sentAt: now - 10_000 }, true, now, "events"), false);
  assert.equal(isEligibleForInboundAutoReply({ direction: "in", systemKind: "ai_auto_reply", sentAt: now - 10_000 }, true, now, "events"), false);
});

const built = await build({
  stdin: {
    contents: 'export * from "./src/lib/aiAutoReply.ts"; export * from "./src/lib/autoReplyRuntime.ts";',
    resolveDir: root,
  },
  bundle: true,
  format: "esm",
  platform: "browser",
  write: false,
  plugins: [
    {
      name: "p0-auto-reply-mocks",
      setup(b) {
        const mocks = {
          "@/store/appStore": "export const useAppStore = { getState: () => globalThis.p0FlowState };",
          "@/store/persist": "export const persist = async () => {};",
          "@/lib/aiSuggest": `
            export const getSuggestionContextKey = () => "ctx-p0";
            export const hasRealAiKey = () => true;
            export const generateSuggestions = (...args) => globalThis.p0Generate(...args);
          `,
          "@/lib/accountConnection": "export const isWaAccountConnected = () => true;",
          "@/lib/aiSuggestionCache": "export const SUGGESTION_MAX_AGE_MS = 5 * 60_000; export const isManualSuggestionContext = () => false;",
          "@/lib/aiSafety": `
            export const canSendAutoReply = () => true;
            export const evaluateAutoReplyDecision = () => ({ allow: true, reason: "ok" });
            export const getAutoReplyOutputBlockReason = () => null;
            export const resolveAutoReplyPolicy = () => ({ takeoverMinutes: 30 });
          `,
          "@/lib/aiConversationSummary": "export const refreshAiConversationSummary = async () => {};",
          "@/components/chat/sendTextMessage": `
            export const sendTextMessage = async (opts) => {
              if (globalThis.p0BeforeSend) await globalThis.p0BeforeSend();
              if (opts.canSend && !opts.canSend()) return;
              globalThis.p0Sent.push(opts.text);
              opts.updateMessageDelivery(opts.msgId, { deliveryStatus: "sent" });
            };
          `,
        };
        b.onResolve({ filter: /.*/ }, (args) => (mocks[args.path] ? { path: args.path, namespace: "mock" } : undefined));
        b.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({ contents: mocks[args.path] }));
      },
    },
  ],
});

test("Muse queue wait time does not expire a freshly generated auto-reply", async () => {
  const originalNow = Date.now;
  let now = Date.parse("2026-12-05T18:00:00Z");
  Date.now = () => now;
  const api = await import(
    "data:text/javascript;base64," + Buffer.from(built.outputFiles[0].text).toString("base64")
  );
  try {
    const inbound = {
      id: "in-queue-1",
      chatId: "chat-queue-1",
      contactId: "c-1",
      accountId: "wa",
      direction: "in",
      body: "Bonjour",
      sentAt: new Date(now).toISOString(),
    };
    const messages = [inbound];
    globalThis.p0Sent = [];
    globalThis.p0FlowState = {
      settings: {
        leadInbox: { enabled: false, collectedChatIds: [], dismissedChatIds: [] },
        aiProvider: "muse",
        aiReplyMode: "auto",
        sendChannel: "baileys",
        liveBaileysAccountId: "wa",
        activeAccountId: "wa",
        waAccounts: [{ id: "wa", label: "WA", status: "connected" }],
        chatFolders: [],
        aiAutoReplyManualChatIds: [],
      },
      contacts: [{ id: "c-1", accountId: "wa", name: "Alice", phone: "+33600000001" }],
      chats: [{ id: "chat-queue-1", accountId: "wa", contactId: "c-1" }],
      messages,
      messagesByChatId: { "chat-queue-1": messages },
      baileysUi: { connection: "open" },
      bridge: { connected: true },
      draftReply: "",
      updateSettings() {},
      logActivity() {},
      pushToast() {},
      setDraftReply(value) { this.draftReply = value; },
      patchMessage(id, patch) {
        const idx = messages.findIndex((m) => m.id === id);
        if (idx >= 0) messages[idx] = { ...messages[idx], ...patch };
      },
      enqueueOutgoingMessage(input) {
        const msg = { id: "out-" + messages.length, sentAt: new Date(now).toISOString(), direction: "out", ...input };
        messages.push(msg);
        return msg.id;
      },
      updateMessageDelivery(id, patch) {
        const idx = messages.findIndex((m) => m.id === id);
        if (idx >= 0) messages[idx] = { ...messages[idx], ...patch };
      },
    };
    globalThis.p0Generate = async (_c, _t, _s, opts) => {
      opts.onMuseQueue(false);
      // Wait 4.5 minutes in queue before Muse actually starts generating.
      now += 4.5 * 60_000;
      opts.onMuseQueue(true);
      // Generation itself takes 60s (5.5m total, but only 60s active < 5m max age).
      now += 60_000;
      return { source: "muse", fallback: false, suggestions: [{ text: "Bonjour, je regarde cela tout de suite." }] };
    };
    await api.autoReplyInbound(inbound);
    assert.deepEqual(globalThis.p0Sent, ["Bonjour, je regarde cela tout de suite."]);
  } finally {
    api.stopAutoReplies();
    Date.now = originalNow;
  }
});

test("slow auto-reply generation followed by rate-limit wait uses completion time for send expiry", async () => {
  const originalNow = Date.now;
  let now = Date.parse("2026-12-05T19:00:00Z");
  Date.now = () => now;
  const api = await import(
    "data:text/javascript;base64," + Buffer.from(built.outputFiles[0].text).toString("base64")
  );
  try {
    const inbound = {
      id: "in-slow-send-1",
      chatId: "chat-slow-send-1",
      contactId: "c-slow",
      accountId: "wa",
      direction: "in",
      body: "Bonjour",
      sentAt: new Date(now).toISOString(),
    };
    const messages = [inbound];
    globalThis.p0Sent = [];
    globalThis.p0FlowState = {
      settings: {
        aiAutoReplyDisabled: false,
        aiAutoReplyPaused: false,
        aiAutoReplyIntervalMs: 5000,
        leadInbox: { enabled: false, collectedChatIds: [], dismissedChatIds: [] },
        aiProvider: "muse",
        aiReplyMode: "auto",
        sendChannel: "baileys",
        liveBaileysAccountId: "wa",
        activeAccountId: "wa",
        waAccounts: [{ id: "wa", label: "WA", status: "connected" }],
        chatFolders: [],
        aiAutoReplyManualChatIds: [],
      },
      contacts: [{ id: "c-slow", accountId: "wa", name: "Bob", phone: "+33600000002" }],
      chats: [{ id: "chat-slow-send-1", accountId: "wa", contactId: "c-slow" }],
      messages,
      messagesByChatId: { "chat-slow-send-1": messages },
      baileysUi: { connection: "open" },
      bridge: { connected: true },
      draftReply: "",
      updateSettings() {},
      logActivity() {},
      pushToast() {},
      setDraftReply(value) { this.draftReply = value; },
      patchMessage(id, patch) {
        const idx = messages.findIndex((m) => m.id === id);
        if (idx >= 0) messages[idx] = { ...messages[idx], ...patch };
      },
      enqueueOutgoingMessage(input) {
        const msg = { id: "out-" + messages.length, sentAt: new Date(now).toISOString(), direction: "out", ...input };
        messages.push(msg);
        return msg.id;
      },
      updateMessageDelivery(id, patch) {
        const idx = messages.findIndex((m) => m.id === id);
        if (idx >= 0) messages[idx] = { ...messages[idx], ...patch };
      },
    };
    globalThis.p0Generate = async (_c, _t, _s, opts) => {
      opts.onMuseQueue(true);
      // Active generation takes 3.5 minutes (< 5m max age).
      now += 3.5 * 60_000;
      return { source: "muse", fallback: false, suggestions: [{ text: "Merci, je vérifie votre commande." }] };
    };
    globalThis.p0BeforeSend = () => {
      // Rate-limit wait adds another 2 minutes after completion (5.5m since start, only 2m since completion).
      now += 2 * 60_000;
    };
    await api.autoReplyInbound(inbound);
    assert.deepEqual(globalThis.p0Sent, ["Merci, je vérifie votre commande."]);
  } finally {
    delete globalThis.p0BeforeSend;
    api.stopAutoReplies();
    Date.now = originalNow;
  }
});
