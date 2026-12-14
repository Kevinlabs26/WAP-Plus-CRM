import { abortable } from "./abortable.ts";
import { isTauri } from "./bridge.ts";
import { aiRedirectMode, OLLAMA_DEFAULT_URL } from "./retiredAiServices.ts";

type Route = "/api/tags" | "/api/chat" | "/api/pull" | "/api/delete";
type NativeEvent = { kind: "started" | "finished" } | { kind: "data"; bytes: number[] };

export function isDefaultOllamaEndpoint(base: string) {
  const endpoint = base.trim().replace(/\/+$/, "");
  return endpoint === OLLAMA_DEFAULT_URL || endpoint === "http://localhost:11434";
}

export async function ollamaFetch(
  base: string,
  route: Route,
  init: RequestInit = {},
  onChunk?: (chunk: Uint8Array) => void,
): Promise<Response> {
  const endpoint = base.trim().replace(/\/+$/, "");
  const signal = init.signal ?? undefined;
  signal?.throwIfAborted();
  // Windows WebView2's packaged origin is rejected by a default Ollama install.
  if (isTauri() && isDefaultOllamaEndpoint(endpoint)) {
    const { Channel, invoke } = await import("@tauri-apps/api/core");
    signal?.throwIfAborted();
    const id = crypto.randomUUID();
    const cancel = () => { void invoke("ollama_local_cancel", { id }).catch(() => undefined); };
    const channel = new Channel<NativeEvent>();
    let finishStream: () => void = () => undefined;
    const streamed = new Promise<void>(resolve => { finishStream = resolve; });
    let streamError: unknown;
    channel.onmessage = event => {
      if (event.kind === "started" && signal?.aborted) cancel();
      if (event.kind === "finished") finishStream();
      if (event.kind !== "data" || signal?.aborted || streamError) return;
      try { onChunk?.(Uint8Array.from(event.bytes)); }
      catch (error) { streamError = error; cancel(); }
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const result = await abortable(invoke<{ status: number; body: string }>("ollama_local_request", {
        id, route, body: init.body ?? null, onEvent: channel,
      }), signal);
      if (onChunk && result.status >= 200 && result.status < 300) await abortable(streamed, signal);
      if (streamError) throw streamError;
      const body = [204, 205, 304].includes(result.status) ? null : result.body;
      return new Response(body, { status: result.status });
    } catch (error) {
      throw streamError ?? error;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  const response = await fetch(`${endpoint}${route}`, { ...init, redirect: aiRedirectMode(endpoint) });
  if (onChunk && response.ok) {
    if (!response.body) throw Error("Empty Ollama response");
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        onChunk(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
  return response;
}
