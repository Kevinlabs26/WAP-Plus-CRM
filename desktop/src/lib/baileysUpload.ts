/** XHR exposes real upload bytes; response and account checks remain in request(). */
export function uploadWithProgress(
  url: string,
  init: RequestInit,
  progress?: (loaded: number, total: number) => void
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    const cleanup = () => init.signal?.removeEventListener("abort", abort);
    xhr.open(init.method || "POST", url);
    new Headers(init.headers).forEach((value, key) => xhr.setRequestHeader(key, value));
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) progress?.(event.loaded, event.total);
    };
    xhr.upload.onload = () => {
      if (init.body instanceof Blob) progress?.(init.body.size, init.body.size);
    };
    xhr.onload = () => {
      cleanup();
      try {
        resolve(new Response(xhr.responseText, { status: xhr.status }));
      } catch (error) {
        reject(error);
      }
    };
    xhr.onerror = () => {
      cleanup();
      reject(new TypeError("Failed to fetch"));
    };
    xhr.onabort = () => {
      cleanup();
      reject(init.signal?.reason || new DOMException("上传已取消", "AbortError"));
    };
    init.signal?.addEventListener("abort", abort, { once: true });
    if (init.signal?.aborted) {
      cleanup();
      reject(init.signal.reason);
      return;
    }
    try {
      if (init.body instanceof Blob) progress?.(0, init.body.size);
      xhr.send(init.body as Blob);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

/**
 * Rewrite sidecar physical sessionAccountId fields back to the logical slot ID before frontend ingestion.
 */
export function normalizeSessionResponsePayload<T>(
  parsedBody: Record<string, unknown>,
  logicalId: string,
  sessionId: string,
  isSendRequest: boolean,
  sendStarted: boolean
): T {
  if (parsedBody?.accountId && parsedBody.accountId !== sessionId) {
    throw Object.assign(new Error("Baileys 返回了其他账号的数据，已阻止同步"), {
      status: 409,
      deliveryUncertain: sendStarted || undefined,
    });
  }
  if (isSendRequest && (!parsedBody || typeof parsedBody !== "object" || parsedBody.ok !== true)) {
    throw new Error("Baileys 发送响应未确认成功");
  }
  if (parsedBody?.accountId) parsedBody.accountId = logicalId;
  for (const listKey of ["events", "deletionEvents", "realtimeEvents", "recentEvents"]) {
    if (Array.isArray(parsedBody?.[listKey])) {
      parsedBody[listKey] = parsedBody[listKey].map((event: Record<string, unknown>) => ({
        ...event,
        accountId: logicalId,
        deviceId: logicalId,
        payload: { ...(event.payload as Record<string, unknown>), accountId: logicalId },
      }));
    }
  }
  return parsedBody as T;
}
