import type { AiDecisionDetails } from "./aiDecisionDetails.ts";

export interface SuggestResult {
  id: string;
  text: string;
  tone?: string;
  imageAssetId?: string;
}

export type AiSource =
  | "mock"
  | "openai"
  | "groq"
  | "openrouter"
  | "gemini"
  | "vertex"
  | "muse"
  | "ollama"
  | "custom";

export interface GenerateSuggestionsResult {
  suggestions: SuggestResult[];
  source: AiSource;
  museAccountId?: string;
  museAccountName?: string;
  failoverFrom?: AiSource;
  decisionDetails?: AiDecisionDetails;
  outreachDecision?:
    | { action: "send" | "draft"; text: string; reason?: string; evidence?: string }
    | { action: "skip"; reason: string };
  groupReplyDecision?:
    | { action: "reply"; text: string; reason?: string; imageAssetId?: string }
    | { action: "skip"; reason: string };
  /** true when a real AI provider failed or fell back */
  fallback: boolean;
  error?: string;
  retryable?: boolean;
  submissionUncertain?: boolean;
}

export function suggestionsJsonSchema(maxSuggestions: number) {
  return {
    type: "array",
    minItems: 1,
    maxItems: maxSuggestions,
    items: {
      type: "object",
      properties: {
        text: { type: "string" },
        tone: { type: "string" },
        imageAssetId: { type: "string" },
      },
      required: ["text", "tone"],
      additionalProperties: false,
    },
  };
}

export function parseSuggestionsJson(
  raw: string,
  toneFallback: string,
  maxSuggestions = 3
): SuggestResult[] {
  let text = raw.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start >= 0 && end > start) text = text.slice(start, end + 1);

  const arr = JSON.parse(text) as unknown;
  if (!Array.isArray(arr)) throw new Error("AI 返回不是数组");

  const out: SuggestResult[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < arr.length && out.length < maxSuggestions; i++) {
    const item = arr[i];
    const replyText =
      typeof item === "string"
        ? item.trim()
        : item && typeof item.text === "string"
        ? item.text.trim()
        : "";
    const key = replyText.replace(/\s+/gu, " ").toLowerCase();
    if (!replyText || seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: `ai-${Date.now()}-${i}`,
      text: replyText,
      tone: typeof item?.tone === "string" ? item.tone.trim() || toneFallback : toneFallback,
      ...(item && typeof item === "object" && typeof item.imageAssetId === "string"
        ? { imageAssetId: item.imageAssetId }
        : {}),
    });
  }
  if (out.length < 1) throw new Error("AI 未返回有效建议");
  return out.slice(0, maxSuggestions);
}

export function parseOutreachDecision(
  raw: string
): NonNullable<GenerateSuggestionsResult["outreachDecision"]> {
  let text = raw.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(text);
  if (fence) text = fence[1]!.trim();
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Muse 未返回有效的主动联系决策");
  }
  const record = value as Record<string, unknown>;
  if (
    (record.action === "send" || record.action === "draft") &&
    Object.keys(record).every((key) => ["action", "text", "reason", "evidence"].includes(key)) &&
    typeof record.text === "string"
  ) {
    const message = record.text.trim();
    if (!message || Array.from(message).length > 4000) {
      throw new Error("Muse 返回的主动联系消息为空或过长");
    }
    const reason =
      typeof record.reason === "string" && Array.from(record.reason.trim()).length <= 500
        ? record.reason.trim()
        : undefined;
    const evidence =
      typeof record.evidence === "string" && Array.from(record.evidence.trim()).length <= 500
        ? record.evidence.trim()
        : undefined;
    return { action: record.action, text: message, reason, evidence };
  }
  if (record.action === "skip" && Object.keys(record).length === 2 && typeof record.reason === "string") {
    const reason = record.reason.trim();
    if (!reason || Array.from(reason).length > 500) {
      throw new Error("Muse 返回的跳过原因为空或过长");
    }
    return { action: "skip", reason };
  }
  throw new Error("Muse 主动联系决策格式无效；本次未发送");
}

export function parseGroupReplyDecision(
  raw: string,
  allowedImageAssetIds: ReadonlySet<string> = new Set()
): NonNullable<GenerateSuggestionsResult["groupReplyDecision"]> {
  let text = raw.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(text);
  if (fence) text = fence[1]!.trim();
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("群聊自动回复决策格式无效；本次未发送");
  }
  const record = value as Record<string, unknown>;
  if (
    record.action === "skip" &&
    Object.keys(record).every((key) => ["action", "reason"].includes(key)) &&
    typeof record.reason === "string"
  ) {
    const reason = record.reason.trim();
    if (!reason || Array.from(reason).length > 500) {
      throw new Error("群聊自动回复跳过原因为空或过长");
    }
    return { action: "skip", reason };
  }
  if (
    record.action === "reply" &&
    Object.keys(record).every((key) => ["action", "text", "reason", "imageAssetId"].includes(key)) &&
    typeof record.text === "string"
  ) {
    const message = record.text.trim();
    if (!message || Array.from(message).length > 4000) {
      throw new Error("群聊自动回复内容为空或过长");
    }
    if (
      record.imageAssetId !== undefined &&
      (typeof record.imageAssetId !== "string" || !allowedImageAssetIds.has(record.imageAssetId))
    ) {
      throw new Error("群聊自动回复选择了未关联的图片素材；本次未发送");
    }
    const reason =
      typeof record.reason === "string" && Array.from(record.reason.trim()).length <= 500
        ? record.reason.trim()
        : undefined;
    return {
      action: "reply",
      text: message,
      reason,
      ...(typeof record.imageAssetId === "string" ? { imageAssetId: record.imageAssetId } : {}),
    };
  }
  throw new Error("群聊自动回复决策无效；本次未发送");
}

export function finishGroupReplyDecision(
  raw: string,
  source: AiSource,
  decisionDetails: AiDecisionDetails | undefined,
  finish: (suggestions: SuggestResult[], source: AiSource) => GenerateSuggestionsResult,
  allowedImageAssetIds: ReadonlySet<string> = new Set()
): GenerateSuggestionsResult {
  const decision = parseGroupReplyDecision(raw, allowedImageAssetIds);
  if (decision.action === "skip") {
    return {
      suggestions: [],
      source,
      fallback: false,
      groupReplyDecision: decision,
      decisionDetails: { ...decisionDetails, reason: decision.reason },
    };
  }
  const result = finish(
    [{ id: `ai-${Date.now()}-group-reply`, text: decision.text, imageAssetId: decision.imageAssetId }],
    source
  );
  return result.fallback
    ? result
    : {
        ...result,
        groupReplyDecision: decision,
        decisionDetails: {
          ...decisionDetails,
          reason: decision.reason || "模型判断群聊中有值得回复的内容",
        },
      };
}

export function completedSuggestions(raw: string, toneLabel: string, maxSuggestions: number): SuggestResult[] {
  const start = raw.indexOf("[");
  if (start < 0) return [];
  let quoted = false;
  let escaped = false;
  let depth = 0;
  let end = -1;
  for (let i = start + 1; i < raw.length; i++) {
    const char = raw[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') {
      quoted = true;
    } else if (char === "{") {
      depth++;
    } else if (char === "}" && --depth === 0) {
      end = i;
    }
  }
  if (end < 0) return [];
  try {
    return parseSuggestionsJson(raw.slice(start, end + 1) + "]", toneLabel, maxSuggestions);
  } catch {
    return [];
  }
}
