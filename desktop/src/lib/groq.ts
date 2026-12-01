import { readAiJson } from "./aiResponse.ts";
import { isChatModel } from "./modelCapabilities.ts";

export const GROQ_URL = "https://api.groq.com/openai/v1";
export const GROQ_DEFAULT_MODEL = "openai/gpt-oss-120b";
const AUTO_MODELS = [GROQ_DEFAULT_MODEL, "openai/gpt-oss-20b"];
const CATALOG_TTL = 5 * 60_000;
const catalogs = new Map<string, { models: Set<string>; expires: number }>();
let nextKey = 0;
let retryAt = 0;

export function groqKeys(value: string | undefined): string[] {
  return [...new Set((value || "").split(/[\s,;]+/).filter(Boolean))];
}

export class GroqHttpError extends Error {
  readonly status: number;

  constructor(response: Response, detail = response.statusText) {
    super(`Groq ${response.status}${detail ? `: ${detail}` : ""}`);
    this.status = response.status;
    if (response.status === 429) {
      // A set of keys may share the same organization quota.
      const header = response.headers.get("retry-after");
      const now = Date.now();
      const retry = header && /^\d+(?:\.\d+)?$/.test(header) ? now + Number(header) * 1000 : Date.parse(header || "");
      retryAt = Math.max(retryAt, Number.isFinite(retry) && retry > now ? retry : now + 1000);
    }
  }
}

function checkCooldown() {
  if (retryAt > Date.now()) throw Error(`Groq 429: ${Math.ceil((retryAt - Date.now()) / 1000)} 秒后可重试`);
}

async function modelCatalog(apiKey: string, signal: AbortSignal, refresh = false): Promise<Set<string>> {
  signal.throwIfAborted();
  checkCooldown();
  const now = Date.now();
  for (const [key, catalog] of catalogs) if (catalog.expires <= now) catalogs.delete(key);
  const saved = catalogs.get(apiKey);
  if (saved && !refresh) return saved.models;
  const response = await fetch(`${GROQ_URL}/models`, {
    headers: { Authorization: `Bearer ${apiKey}` }, redirect: "error", signal,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new GroqHttpError(response);
  }
  const data = await readAiJson(response) as { data?: { id?: unknown; active?: boolean }[] } | null;
  const models = new Set((Array.isArray(data?.data) ? data.data : []).flatMap(entry =>
    typeof entry?.id === "string" && entry.id.trim() && entry.active !== false ? [entry.id.trim()] : []));
  catalogs.set(apiKey, { models, expires: Date.now() + CATALOG_TTL });
  return models;
}

export async function listGroqModelIds(value: string): Promise<string[]> {
  const signal = AbortSignal.timeout(30_000);
  let lastError: GroqHttpError | undefined;
  for (const apiKey of groqKeys(value)) {
    try {
      return [...await modelCatalog(apiKey, signal, true)].sort();
    } catch (error) {
      if (!(error instanceof GroqHttpError) || (error.status !== 401 && error.status !== 403)) throw error;
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  return [];
}

export async function requestGroqChat<T>(
  value: string,
  selectedModel: string,
  send: (apiKey: string, model: string, signal: AbortSignal) => Promise<T>,
  callerSignal?: AbortSignal,
): Promise<T> {
  checkCooldown();
  const keys = groqKeys(value);
  if (!keys.length) throw Error("Groq 缺少 API Key");
  const start = nextKey++ % keys.length;
  const order = [...keys.slice(start), ...keys.slice(0, start)];
  const timeout = AbortSignal.timeout(60_000);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  const unavailableKeys = new Set<string>();
  let lastError: GroqHttpError | undefined;

  for (const model of new Set([selectedModel.trim(), ...AUTO_MODELS])) {
    if (!model || !isChatModel(model)) continue;
    for (const apiKey of order) {
      if (unavailableKeys.has(apiKey)) continue;
      let available: Set<string> | undefined;
      try {
        available = await modelCatalog(apiKey, signal);
        if (!available.has(model)) continue;
        signal.throwIfAborted();
        checkCooldown();
        return await send(apiKey, model, signal);
      } catch (error) {
        if (!(error instanceof GroqHttpError) || ![401, 403, 404].includes(error.status)) throw error;
        lastError = error;
        if (error.status === 401 || !available) {
          unavailableKeys.add(apiKey);
          catalogs.delete(apiKey);
        } else {
          available.delete(model);
        }
      }
    }
  }
  if (lastError) throw lastError;
  throw Error("Groq 当前没有可自动使用的模型，请在 AI 设置中选择可用模型");
}
