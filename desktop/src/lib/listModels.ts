import { readAiJson } from "./aiResponse.ts";
import type { AppSettings } from "@/store/appStore";
import { getOpenAiCompatibleConfig } from "./aiProviders.ts";
import { isChatModel, isTranscriptionModel, type ModelPurpose } from "./modelCapabilities.ts";
import { aiModelEndpoint, aiRedirectMode } from "./retiredAiServices.ts";
import { ollamaFetch } from "./ollamaTransport.ts";
import { listGroqModelIds } from "./groq.ts";

export interface ModelOption {
  id: string;
  label: string;
}

/** 从提供商 API 拉取可用模型列表（供设置页下拉选择）。失败抛错由调用方提示。 */
export async function listProviderModels(
  provider: AppSettings["aiProvider"],
  settings: AppSettings,
  purpose: ModelPurpose = "chat"
): Promise<ModelOption[]> {
  const models = await listAllProviderModels(provider, settings);
  const endpoint = aiModelEndpoint(settings, provider);
  return models.filter(model => purpose === "transcription" && (provider === "groq" || provider === "openai")
    ? isTranscriptionModel(model.id) : isChatModel(model.id, endpoint));
}

async function listAllProviderModels(provider: AppSettings["aiProvider"], settings: AppSettings): Promise<ModelOption[]> {
  switch (provider) {
    case "openai":
      return listOpenAiCompatible(
        "https://api.openai.com/v1/models",
        settings.openaiKey,
        "OpenAI"
      );
    case "groq":
      return (await listGroqModelIds(settings.groqKey)).map(id => ({ id, label: id }));
    case "gemini":
      return listGeminiModels(settings.geminiKey);
    case "ollama":
      return listOllamaModels(settings.ollamaUrl);
    default:
      {
        const config = getOpenAiCompatibleConfig(settings);
        if (!config?.baseUrl || !config.apiKey) return [];
        // baseUrl 是 OpenAI 兼容根（…/v1、…/v4），必须拼上 /models；
        // 直接请求根路径会 404，兼容服务需要 /models
        // 不将根路径当成模型列表地址。
        const base = config.baseUrl.replace(/\/+$/, "");
        const url = /\/models$/.test(base) ? base : `${base}/models`;
        return listOpenAiCompatible(url, config.apiKey, config.label);
      }
  }
}

async function listOpenAiCompatible(
  url: string,
  apiKey: string,
  label: string
): Promise<ModelOption[]> {
  const res = await fetch(url, {
    redirect: aiRedirectMode(url),
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`${label} 无法读取模型列表（${res.status}）`);
  const data = (await readAiJson(res)) as { data?: { id?: string }[] };
  const ids = [
    ...new Set(
      (Array.isArray(data?.data) ? data.data : []).map((m) => m?.id)
        .filter((id): id is string => typeof id === "string" && !!id.trim())
    ),
  ].sort();
  return ids.map((id) => ({ id, label: id }));
}

async function listGeminiModels(apiKey: string): Promise<ModelOption[]> {
  const res = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models",
    {
      headers: { "x-goog-api-key": apiKey },
      signal: AbortSignal.timeout(30_000),
    }
  );
  if (!res.ok) throw new Error(`Gemini 无法读取模型列表（${res.status}）`);
  const data = (await readAiJson(res)) as {
    models?: { name?: string; supportedGenerationMethods?: string[] }[];
  };
  return (Array.isArray(data?.models) ? data.models : [])
    .filter((m) => typeof m?.name === "string" && Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
    .map((m) => ({
      id: (m.name || "").replace(/^models\//, ""),
      label: m.name || "",
    }))
    .filter((m): m is ModelOption => Boolean(m.id))
    .sort((a, b) => a.id.localeCompare(b.id));
}

async function listOllamaModels(base: string): Promise<ModelOption[]> {
  const res = await ollamaFetch(base, "/api/tags", {
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Ollama 无法读取模型列表（${res.status}）`);
  const data = (await readAiJson(res)) as { models?: { name?: string }[] };
  return (Array.isArray(data?.models) ? data.models : [])
    .map((m) => m?.name)
    .filter((name): name is string => typeof name === "string" && !!name.trim())
    .map((name) => ({ id: name, label: name }))
    .sort((a, b) => a.id.localeCompare(b.id));
}
