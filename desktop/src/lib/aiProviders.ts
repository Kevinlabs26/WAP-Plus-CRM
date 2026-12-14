import type { AppSettings } from "@/store/types";
import { aiModelEndpoint, isBlockedAiModel, isRetiredAiEndpoint } from "./retiredAiServices.ts";
import { GROQ_DEFAULT_MODEL, GROQ_URL, groqKeys, requestGroqChat } from "./groq.ts";

export type OpenAiCompatibleProvider =
  | "openai"
  | "groq"
  | "openrouter"
  | "custom";

export interface OpenAiCompatibleConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  label: string;
}

export function chatCompletionOptions(provider:string,model:string,temperature:number,maxTokens?:number) {
  const openai=provider==="openai";
  const reasoning=/^(?:gpt-(?:[5-9]|\d{2,})(?:[.-]|$)|o\d+(?:-|$))/i.test(model);
  // Luna supports none: keep the small chat budget available for the visible reply.
  const fast=openai&&/^gpt-5\.6-luna(?:-|$)/i.test(model);
  if (provider === "groq" && /^openai\/gpt-oss-(?:20b|120b)$/.test(model)) {
    return { temperature, reasoning_effort: "low", include_reasoning: false,
      ...(maxTokens === undefined ? {} : { max_completion_tokens: maxTokens + 512 }) };
  }
  return {
    ...(!openai||!reasoning||fast?{temperature}:{}),
    ...(fast?{reasoning_effort:"none" as const}:{}),
    ...(maxTokens===undefined?{}:openai?{max_completion_tokens:maxTokens}:{max_tokens:maxTokens}),
  };
}

export function getOpenAiCompatibleConfig(
  settings: Partial<AppSettings>
): OpenAiCompatibleConfig | null {
  if (isBlockedAiModel(settings.aiProvider === "custom" ? settings.customAiModel : settings.aiModel, aiModelEndpoint(settings))) return null;
  switch (settings.aiProvider) {
    case "openai":
      return {
        baseUrl: "https://api.openai.com/v1",
        apiKey: settings.openaiKey || "",
        model: (settings.aiModel || "").trim() || "gpt-4o-mini",
        label: "OpenAI",
      };
    case "groq":
      return {
        baseUrl: GROQ_URL,
        apiKey: groqKeys(settings.groqKey)[0] || "",
        model: (settings.aiModel || "").trim() || GROQ_DEFAULT_MODEL,
        label: "Groq",
      };
    case "openrouter":
      return {
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: settings.openrouterKey || "",
        model: (settings.aiModel || "").trim() || "openai/gpt-4o-mini",
        label: "OpenRouter",
      };
    case "custom":
      if (isRetiredAiEndpoint(settings.customAiBaseUrl)) return null;
      return {
        baseUrl: settings.customAiBaseUrl || "",
        apiKey: settings.customAiKey || "",
        model: (settings.customAiModel || "").trim(),
        label: "自定义",
      };
    default:
      return null;
  }
}

export function withCompatibleChat<T>(
  settings: AppSettings,
  config: OpenAiCompatibleConfig,
  send: (config: OpenAiCompatibleConfig, signal?: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (settings.aiProvider !== "groq") return send(config, signal);
  return requestGroqChat(settings.groqKey, settings.aiModel || "", (apiKey, model, deadline) =>
    send({ ...config, apiKey, model }, deadline), signal);
}

export function geminiCredentials(settings: AppSettings) {
  return settings.aiProvider === "vertex" ? { vertexCredential: settings.vertexCredential || "" } : { apiKey: settings.geminiKey };
}

export function hasAiCredentials(settings: AppSettings): boolean {
  if(settings.aiProvider==="muse")return true; // The native adapter checks the browser session on every request.
  if (isBlockedAiModel(settings.aiProvider === "custom" ? settings.customAiModel : settings.aiModel, aiModelEndpoint(settings))) return false;
  if (settings.aiProvider === "vertex") return !!settings.vertexCredential?.trim();
  if (settings.aiProvider === "gemini") return !!settings.geminiKey?.trim();
  if (settings.aiProvider === "ollama") return !!settings.ollamaUrl?.trim() && !isRetiredAiEndpoint(settings.ollamaUrl);
  const config = getOpenAiCompatibleConfig(settings);
  return !!config?.apiKey?.trim() &&
    (settings.aiProvider !== "custom" || !!config.baseUrl?.trim());
}
