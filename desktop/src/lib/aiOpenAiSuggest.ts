import type { Contact, Message } from "@/types/crm";
import type { AppSettings } from "@/store/appStore";
import { AI_OUTPUT_TRUNCATED, readAiJson } from "./aiResponse.ts";
import { trackAiRequest } from "./aiUsage.ts";
import { checkAiMessages } from "./aiPrivacy.ts";
import { chatCompletionOptions } from "./aiProviders.ts";
import { GroqHttpError } from "./groq.ts";
import { aiRedirectMode } from "./retiredAiServices.ts";
import { buildAiTimeContext } from "./aiTimeContext.ts";
import {
  SINGLE_REPLY_TOKENS,
  MULTI_REPLY_TOKENS,
  type SuggestionRewriteRequest,
  buildSystemPrompt,
  buildUserPrompt,
} from "./aiSuggestPrompts.ts";
import {
  type SuggestResult,
  parseSuggestionsJson,
  completedSuggestions,
} from "./aiSuggestParsers.ts";
import {
  extractInboundVisionImages,
  supportsOpenAiVision,
  buildOpenAiUserContent,
} from "./aiVisionInput.ts";

function isRejectedRequestError(error: unknown): boolean {
  return error instanceof Error && /\b(?:400|422)\b/.test(error.message);
}

async function consumeOpenAiSseStream(
  res: Response,
  toneLabel: string,
  maxSuggestions: number,
  observe: (chunk: unknown) => void,
  onProgress: (suggestions: SuggestResult[]) => void
): Promise<SuggestResult[]> {
  if (!res.body) throw new Error(`${toneLabel} 空响应`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let bytes = 0;
  let published = 0;
  let complete = false;
  let truncated = false;

  const consume = (event: string) => {
    const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart()).join("\n");
    if (!data) return;
    if (data === "[DONE]") { complete = true; return; }
    const chunk = JSON.parse(data);
    observe(chunk);
    if (chunk.error) throw new Error(`${toneLabel} 流式响应失败`);
    const choice = chunk.choices?.find((item: { index?: number }) => item.index === 0 || item.index === undefined);
    if (choice?.finish_reason) {
      if (!["stop", "length"].includes(choice.finish_reason)) throw new Error(`${toneLabel} 回复被阻止或未正常完成`);
      if (choice.finish_reason === "length") truncated = true;
      complete = true;
    }
    const delta = choice?.delta?.content;
    if (typeof delta !== "string" || !delta) return;
    content += delta;
    const suggestions = completedSuggestions(content, toneLabel, maxSuggestions);
    if (!truncated && suggestions.length > published) {
      published = suggestions.length;
      onProgress(suggestions);
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1_000_000) throw new Error(`${toneLabel} 回复过大`);
      buffer += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        consume(buffer.slice(0, boundary.index));
        buffer = buffer.slice(boundary.index + boundary[0].length);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) consume(buffer);
    if (!complete) throw new Error(`${toneLabel} 流式响应未完整结束`);
    if (truncated) throw new Error(AI_OUTPUT_TRUNCATED);
    return parseSuggestionsJson(content, toneLabel, maxSuggestions);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readOpenAiErrorAndThrow(
  res: Response,
  toneLabel: string,
  groq: boolean,
  observe: (chunk: unknown) => void
): Promise<never> {
  let detail = res.statusText;
  try {
    const errBody = (await readAiJson(res, observe)) as { error?: { message?: string } };
    detail = errBody.error?.message || detail;
  } catch { /* ignore */ }
  throw groq ? new GroqHttpError(res, detail) : new Error(`${toneLabel} ${res.status}: ${detail}`);
}

/** Execute raw JSON/decision request against OpenAI-compatible endpoints with vision fallback. */
export async function openAiCompatibleSuggestRaw(opts: {
  baseUrl: string;
  apiKey: string;
  model: string;
  contact?: Contact;
  messages: Message[];
  toneLabel: string;
  settings?: AppSettings;
  auto?: boolean;
  count?: 1 | 3;
  replyTo?: Message;
  signal?: AbortSignal;
  outreach?: string;
  outreachDecision?: boolean;
  groupReplyDecision?: boolean;
  allowVision?: boolean;
}): Promise<string> {
  const allowVision = opts.allowVision ?? true;
  const provider = opts.settings?.aiProvider || "custom";
  const visionImages = allowVision && supportsOpenAiVision(provider, opts.model)
    ? extractInboundVisionImages(opts.messages, opts.replyTo)
    : [];
  const url = `${opts.baseUrl.replace(/\/$/, "")}/chat/completions`;
  const groq = provider === "groq";

  try {
    return await trackAiRequest(
      { provider, model: opts.model, endpoint: opts.baseUrl, feature: opts.outreach ? "outreach" : opts.auto ? "autoReply" : "suggestion" },
      async (observe) => {
        const userText = buildUserPrompt(opts.contact, opts.messages, opts.auto, opts.replyTo, buildAiTimeContext(opts.contact, opts.settings || {}), {
          count: opts.count, outreach: opts.outreach, outreachDecision: opts.outreachDecision,
          groupReplyDecision: opts.groupReplyDecision, compact: opts.settings?.aiContextMode === "compact",
        });
        const res = await fetch(url, {
          method: "POST",
          redirect: groq ? "error" : aiRedirectMode(url),
          signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.apiKey}` },
          body: JSON.stringify({
            model: opts.model,
            ...chatCompletionOptions(provider, opts.model, opts.auto ? 0.3 : 0.7, SINGLE_REPLY_TOKENS),
            messages: checkAiMessages([
              {
                role: "system",
                content: buildSystemPrompt(opts.contact, opts.settings, opts.auto, opts.replyTo, opts.count, true, opts.outreachDecision, opts.groupReplyDecision, false, visionImages.length > 0),
              },
              { role: "user", content: buildOpenAiUserContent(userText, visionImages) },
            ]),
          }),
        });
        if (!res.ok) await readOpenAiErrorAndThrow(res, opts.toneLabel, groq, observe);
        const data = (await readAiJson(res, observe)) as { choices?: { finish_reason?: string; message?: { content?: string } }[] };
        if (data.choices?.[0]?.finish_reason === "length") throw new Error(AI_OUTPUT_TRUNCATED);
        if (data.choices?.[0]?.finish_reason && data.choices[0].finish_reason !== "stop") throw new Error(`${opts.toneLabel} 回复被阻止或未正常完成`);
        const content = data.choices?.[0]?.message?.content;
        if (!content) throw new Error(`${opts.toneLabel} 空响应`);
        return content;
      }
    );
  } catch (error) {
    if (allowVision && visionImages.length > 0 && !opts.signal?.aborted && isRejectedRequestError(error)) {
      return openAiCompatibleSuggestRaw({ ...opts, allowVision: false });
    }
    throw error;
  }
}

/** Execute reply suggestion request against OpenAI-compatible endpoints with stream and vision fallback. */
export async function openAiCompatibleSuggest(opts: {
  baseUrl: string;
  apiKey: string;
  model: string;
  contact?: Contact;
  messages: Message[];
  toneLabel: string;
  settings?: AppSettings;
  auto?: boolean;
  count?: 1 | 3;
  replyTo?: Message;
  signal?: AbortSignal;
  onProgress?: (suggestions: SuggestResult[]) => void;
  outreach?: string;
  rewrite?: SuggestionRewriteRequest;
  allowVision?: boolean;
}): Promise<SuggestResult[]> {
  const allowVision = opts.allowVision ?? true;
  const provider = opts.settings?.aiProvider || "custom";
  const visionImages = allowVision && supportsOpenAiVision(provider, opts.model)
    ? extractInboundVisionImages(opts.messages, opts.replyTo)
    : [];
  const url = `${opts.baseUrl.replace(/\/$/, "")}/chat/completions`;
  const groq = provider === "groq";
  const maxSuggestions = opts.auto || opts.replyTo || opts.rewrite ? 1 : opts.count || 3;

  return trackAiRequest(
    { provider, model: opts.model, endpoint: opts.baseUrl, feature: opts.outreach ? "outreach" : opts.auto ? "autoReply" : "suggestion" },
    async (observe) => {
      const userText = buildUserPrompt(opts.contact, opts.messages, opts.auto, opts.replyTo, buildAiTimeContext(opts.contact, opts.settings || {}), {
        count: opts.count, outreach: opts.outreach, rewrite: opts.rewrite, compact: opts.settings?.aiContextMode === "compact",
      });
      const res = await fetch(url, {
        method: "POST",
        redirect: groq ? "error" : aiRedirectMode(url),
        signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.apiKey}` },
        body: JSON.stringify({
          model: opts.model,
          ...chatCompletionOptions(provider, opts.model, opts.auto ? 0.3 : 0.7, opts.auto || opts.replyTo || opts.count === 1 ? SINGLE_REPLY_TOKENS : MULTI_REPLY_TOKENS),
          messages: checkAiMessages([
            {
              role: "system",
              content: buildSystemPrompt(opts.contact, opts.settings, opts.auto, opts.replyTo, opts.count, true, false, false, false, visionImages.length > 0),
            },
            { role: "user", content: buildOpenAiUserContent(userText, visionImages) },
          ]),
          ...(opts.onProgress ? { stream: true, stream_options: { include_usage: true } } : {}),
        }),
      });
      if (!res.ok) await readOpenAiErrorAndThrow(res, opts.toneLabel, groq, observe);
      if (opts.onProgress && res.headers.get("content-type")?.includes("text/event-stream")) {
        return consumeOpenAiSseStream(res, opts.toneLabel, maxSuggestions, observe, opts.onProgress);
      }
      const data = (await readAiJson(res, observe)) as { choices?: { finish_reason?: string; message?: { content?: string } }[] };
      if (data.choices?.[0]?.finish_reason === "length") throw new Error(AI_OUTPUT_TRUNCATED);
      if (data.choices?.[0]?.finish_reason && data.choices[0].finish_reason !== "stop") throw new Error(`${opts.toneLabel} 回复被阻止或未正常完成`);
      const content = data.choices?.[0]?.message?.content;
      if (!content) throw new Error(`${opts.toneLabel} 空响应`);
      return parseSuggestionsJson(content, opts.toneLabel, maxSuggestions);
    }
  ).catch((error) => {
    if (allowVision && visionImages.length > 0 && !opts.signal?.aborted && isRejectedRequestError(error)) {
      return openAiCompatibleSuggest({ ...opts, allowVision: false });
    }
    if (opts.onProgress && error instanceof Error && /\b(?:400|422):[\s\S]*stream/i.test(error.message)) {
      return openAiCompatibleSuggest({ ...opts, onProgress: undefined });
    }
    throw error;
  });
}
