import { readAiJson } from "./aiResponse.ts";
import { ollamaFetch } from "./ollamaTransport.ts";
import { OLLAMA_DEFAULT_URL } from "./retiredAiServices.ts";
import { isTauri } from "./bridge.ts";
import catalog from "./ollamaCatalog.json" with { type: "json" };

type ModelRole = "baseline" | "balanced" | "multilingual" | "heavy";
export const OLLAMA_CATALOG = catalog as (typeof catalog[number] & { role: ModelRole })[];
export type OllamaFit = "accelerated" | "cpu" | "memory" | "acceleration" | "unknown";
export type OllamaHardwareReport = {
  hardware: { ramBytes: number | null; freeRamBytes: number | null; vramBytes: number | null; freeDiskBytes: number | null; unifiedMemory: boolean };
  models: { id: string; fit: OllamaFit; diskBytesNeeded: number }[];
};

export function ollamaModelFit(report: OllamaHardwareReport | null, id: string, installed: boolean) {
  const fit = report?.models.find(model => model.id === id);
  if (!fit) return "unknown";
  if (!installed) {
    const disk = report?.hardware.freeDiskBytes;
    if (disk == null) return "unknown";
    if (disk < fit.diskBytesNeeded) return "disk";
  }
  return fit.fit;
}

export function ollamaReplyOptions(model: string, requiredTokens: number): {
  keepAlive: string;
  think?: false;
  numCtx?: number;
  timeoutMs?: number;
} {
  const entry = OLLAMA_CATALOG.find(entry => entry.id.toLowerCase() === model.toLowerCase());
  if (entry?.id === "qwen2.5:7b" && requiredTokens > 4096) {
    if (requiredTokens <= 8192) return { keepAlive: "30s", numCtx: 8192, timeoutMs: 120_000 };
    if (requiredTokens <= 16384) return { keepAlive: "30s", numCtx: 16384, timeoutMs: 240_000 };
    return { keepAlive: "30s", numCtx: 32768, timeoutMs: 420_000 };
  }
  return {
    keepAlive: "30s",
    ...(entry && entry.role !== "baseline" ? { think: false, numCtx: 8192 } : {}),
  };
}

export async function inspectOllamaHardware(): Promise<OllamaHardwareReport | null> {
  if (!isTauri()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<OllamaHardwareReport>("ollama_hardware_report");
}

export async function listInstalledOllamaModels(signal?: AbortSignal): Promise<string[]> {
  const timeout = AbortSignal.timeout(5_000);
  const response = await ollamaFetch(OLLAMA_DEFAULT_URL, "/api/tags", {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw Error(`Ollama HTTP ${response.status}`);
  const data = await readAiJson(response) as { models?: { name?: string; remote_model?: string; remote_host?: string }[] };
  if (!Array.isArray(data.models)) throw Error("Invalid Ollama model list");
  return data.models.flatMap(model => typeof model?.name === "string" && !model.remote_model && !model.remote_host ? [model.name] : []);
}

export function ollamaModelKey(name: string) {
  const key = name.trim().toLowerCase();
  return key && !key.slice(key.lastIndexOf("/") + 1).includes(":") ? `${key}:latest` : key;
}

export async function deleteOllamaModel(model: string) {
  const response = await ollamaFetch(OLLAMA_DEFAULT_URL, "/api/delete", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw Error(`Ollama HTTP ${response.status}`);
}

export async function pullOllamaModel(model: string, signal: AbortSignal, onProgress: (percent: number) => void) {
  if (!OLLAMA_CATALOG.some(entry => entry.id === model)) throw Error("Ollama model is outside the curated list");
  const decoder = new TextDecoder();
  let tail = "", complete = false, received = 0;
  const consume = (line: string) => {
    if (!line.trim()) return;
    if (line.length > 16_384) throw Error("Invalid Ollama download progress");
    const data = JSON.parse(line) as { error?: string; status?: string; total?: number; completed?: number };
    if (data.error) throw Error(data.error);
    if (data.status === "success") complete = true;
    // The largest blob is the weights. Skip metadata blobs so progress stays meaningful.
    if (typeof data.total === "number" && data.total > 1_000_000_000 && typeof data.completed === "number") {
      onProgress(Math.max(0, Math.min(100, Math.floor(data.completed / data.total * 100))));
    }
  };
  const response = await ollamaFetch(OLLAMA_DEFAULT_URL, "/api/pull", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, stream: true }),
    signal,
  }, chunk => {
    received += chunk.byteLength;
    if (received > 16_000_000) throw Error("Ollama download progress exceeded its size limit");
    const lines = (tail + decoder.decode(chunk, { stream: true })).split("\n");
    tail = lines.pop() ?? "";
    if (tail.length > 16_384) throw Error("Invalid Ollama download progress");
    for (const line of lines) consume(line);
  });
  if (!response.ok) throw Error(`Ollama HTTP ${response.status}`);
  consume(tail + decoder.decode());
  if (!complete || !(await listInstalledOllamaModels(signal)).some(id => id.toLowerCase() === model.toLowerCase())) {
    throw Error("Ollama did not finish installing the model");
  }
}
