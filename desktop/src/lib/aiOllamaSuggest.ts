import type { Contact, Message } from "@/types/crm";
import type { AppSettings } from "@/store/appStore";
import { AI_OUTPUT_TRUNCATED, readAiJson } from "./aiResponse.ts";
import { trackAiRequest } from "./aiUsage.ts";
import { checkAiMessages } from "./aiPrivacy.ts";
import { isLocalAiEndpoint } from "./retiredAiServices.ts";
import { ollamaReplyOptions } from "./ollamaSetup.ts";
import { ollamaFetch } from "./ollamaTransport.ts";
import { buildAiTimeContext } from "./aiTimeContext.ts";
import {
  SINGLE_REPLY_TOKENS,
  MULTI_REPLY_TOKENS,
  type ReplyContextOptions,
  type SuggestionRewriteRequest,
  buildSystemPrompt,
  buildUserContext,
} from "./aiSuggestPrompts.ts";
import {
  type SuggestResult,
  suggestionsJsonSchema,
  parseSuggestionsJson,
} from "./aiSuggestParsers.ts";

/** Estimate multilingual tokens locally so Ollama context can be trimmed before overflow. */
export function estimateOllamaTokens(text: string): number {
  const runs = text.match(/[\p{Script=Latin}\p{M}]+|[0-9]+|[^\s]/gu) ?? [];
  return runs.reduce((total, run) => total + Math.ceil(run.length / (/^[0-9]/.test(run) ? 3 : 4)), 0);
}

async function requestOllamaReply(
  base: string,
  model: string,
  contact: Contact | undefined,
  messages: Message[],
  settings: AppSettings | undefined,
  request: ReplyContextOptions & {
    auto?: boolean;
    replyTo?: Message;
    signal?: AbortSignal;
    format: "json" | ReturnType<typeof suggestionsJsonSchema>;
    outputTokens: number;
  },
  observe: (data: unknown) => void
): Promise<string> {
  const { auto, replyTo, outreach, count, outreachDecision, groupReplyDecision, rewrite, format, outputTokens } = request;
  const local = isLocalAiEndpoint(base);
  const conciseReply = local && format !== "json" && !outreach;
  const system = buildSystemPrompt(contact, settings, auto, replyTo, count, true, outreachDecision, groupReplyDecision, conciseReply);
  const context = buildUserContext(contact, messages, auto, replyTo, buildAiTimeContext(contact, settings || {}), {
    count, outreach, outreachDecision, groupReplyDecision, rewrite, compact: settings?.aiContextMode === "compact", conciseReply,
  });
  let { prefix, history } = context;
  const latestId = history.at(-1)?.id;
  const latest = messages.find((message) => message.id === latestId);
  const protectedIds = new Set([latestId, latest?.quoted?.id, replyTo?.id, replyTo?.quoted?.id]);
  const replyReserve = outputTokens + 32;
  const requiredTokens = local
    ? estimateOllamaTokens(system) +
      estimateOllamaTokens(context.prefixWithoutDetails) +
      estimateOllamaTokens(context.suffix) +
      history.reduce((total, entry) => total + (protectedIds.has(entry.id) ? estimateOllamaTokens(entry.text) : 0), 0) +
      replyReserve
    : 0;
  const { think, numCtx, keepAlive, timeoutMs } = local ? ollamaReplyOptions(model, requiredTokens) : {};
  const timeout = AbortSignal.timeout(timeoutMs ?? 60_000);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
  const inputBudget = (numCtx ?? 4096) - replyReserve;
  const requiredContextError = "Ollama 上下文不足以容纳当前身份、规则和必需消息，请缩短提示词或必需消息后重试";

  function shorten(tokensToRemove: number) {
    let removed = 0;
    if (prefix === context.prefix && prefix !== context.prefixWithoutVoice) {
      removed = estimateOllamaTokens(prefix) - estimateOllamaTokens(context.prefixWithoutVoice);
      prefix = context.prefixWithoutVoice;
    }
    history = history.filter((entry) => {
      if (removed >= tokensToRemove || protectedIds.has(entry.id)) return true;
      removed += estimateOllamaTokens(entry.text);
      return false;
    });
    if (removed < tokensToRemove && prefix !== context.prefixWithoutDetails) {
      removed += estimateOllamaTokens(prefix) - estimateOllamaTokens(context.prefixWithoutDetails);
      prefix = context.prefixWithoutDetails;
    }
    return removed > 0;
  }

  function promptMessages() {
    return checkAiMessages([
      { role: "system", content: system },
      { role: "user", content: prefix + history.map((item) => item.text).join("\n") + context.suffix },
    ]);
  }
  const estimate = (prompt: ReturnType<typeof promptMessages>) =>
    prompt.reduce((total, message) => total + estimateOllamaTokens(message.content), 0);

  if (local) {
    const excess = estimate(promptMessages()) - inputBudget;
    if (excess > 0) shorten(excess);
  }
  for (;;) {
    signal.throwIfAborted();
    const prompt = promptMessages();
    const res = await ollamaFetch(base, "/api/chat", {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        think,
        keep_alive: keepAlive,
        ...(local ? { truncate: false, shift: false } : {}),
        stream: false,
        format,
        options: { num_predict: outputTokens, num_ctx: numCtx },
        messages: prompt,
      }),
    });
    if (!res.ok) {
      if (local && (res.status === 400 || res.status === 413)) {
        const failure = (await readAiJson(res).catch(() => null)) as { error?: string } | null;
        const error = typeof failure?.error === "string" ? failure.error : "";
        const overflow = /request \((\d+) tokens\) exceeds the available context size \((\d+) tokens\)/i.exec(error);
        if (overflow || /prompt is longer than the context length|exceeds the available context size|exceed_context_size_error/i.test(error)) {
          const estimated = estimate(prompt);
          const remove = overflow && Number(overflow[1]) > 0
            ? Math.max(1, Math.ceil((estimated * (Number(overflow[1]) - Number(overflow[2]) + outputTokens)) / Number(overflow[1])))
            : Math.ceil(estimated / 4);
          if (shorten(remove)) continue;
          throw new Error(requiredContextError);
        }
      }
      throw new Error(`Ollama ${res.status}`);
    }
    const data = (await readAiJson(res, observe)) as {
      message?: { content?: string };
      response?: string;
      done_reason?: string;
      prompt_eval_count?: number;
      eval_count?: number;
    };
    if (data.done_reason === "length") {
      // A runner with shifting disabled may reach its context end before the output cap.
      const generated = data.eval_count;
      const input = data.prompt_eval_count;
      if (
        local &&
        typeof generated === "number" &&
        generated >= 0 &&
        generated < outputTokens &&
        typeof input === "number" &&
        input > 0 &&
        shorten(Math.max(1, Math.ceil((estimate(prompt) * (outputTokens - generated)) / input)))
      ) {
        continue;
      }
      throw new Error(AI_OUTPUT_TRUNCATED);
    }
    const content = data.message?.content ?? data.response;
    if (!content) throw new Error("Ollama 空响应");
    return content;
  }
}

/** Execute raw JSON/decision request against Ollama. */
export async function ollamaSuggestRaw(
  base: string,
  contact: Contact | undefined,
  messages: Message[],
  settings?: AppSettings,
  auto?: boolean,
  replyTo?: Message,
  signal?: AbortSignal,
  outreach?: string,
  count?: 1 | 3,
  outreachDecision?: boolean,
  groupReplyDecision?: boolean
): Promise<string> {
  const model = settings?.aiModel.trim() || "llama3.2";
  return trackAiRequest({ provider: "ollama", model, endpoint: base, feature: outreach ? "outreach" : auto ? "autoReply" : "suggestion" }, (observe) =>
    requestOllamaReply(base, model, contact, messages, settings, {
      auto, replyTo, signal, outreach, count, outreachDecision, groupReplyDecision,
      format: "json", outputTokens: SINGLE_REPLY_TOKENS,
    }, observe)
  );
}

/** Execute reply suggestion request against Ollama. */
export async function ollamaSuggest(
  base: string,
  contact: Contact | undefined,
  messages: Message[],
  settings?: AppSettings,
  auto?: boolean,
  replyTo?: Message,
  signal?: AbortSignal,
  outreach?: string,
  count?: 1 | 3,
  rewrite?: SuggestionRewriteRequest
): Promise<SuggestResult[]> {
  const effectiveCount = rewrite ? 1 : count;
  const maxSuggestions = auto || replyTo || rewrite ? 1 : effectiveCount ?? 3;
  const model = settings?.aiModel.trim() || "llama3.2";
  return trackAiRequest({ provider: "ollama", model, endpoint: base, feature: outreach ? "outreach" : auto ? "autoReply" : "suggestion" }, async (observe) => {
    const content = await requestOllamaReply(base, model, contact, messages, settings, {
      auto, replyTo, signal, outreach, count: effectiveCount, rewrite, format: suggestionsJsonSchema(maxSuggestions),
      outputTokens: maxSuggestions === 1 ? SINGLE_REPLY_TOKENS : MULTI_REPLY_TOKENS,
    }, observe);
    // Support Ollama responses that wrap the suggestion array in a top-level object.
    try {
      return parseSuggestionsJson(content, "Ollama", maxSuggestions);
    } catch {
      const parsed = JSON.parse(content) as { suggestions?: unknown; replies?: unknown };
      const arr = parsed.suggestions ?? parsed.replies;
      if (arr) return parseSuggestionsJson(JSON.stringify(arr), "Ollama", maxSuggestions);
      throw new Error("无法解析 Ollama 输出");
    }
  });
}
