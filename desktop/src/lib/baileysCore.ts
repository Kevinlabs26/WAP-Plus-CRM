import { bridgeInvoke, isTauri } from "@/lib/bridge";
import {
  BAILEYS_BRIDGE_PROTOCOL_VERSION,
  type BaileysBridgeStatus,
  type BaileysEventsResponse,
  type BaileysSyncResponse,
} from "@shared/baileysProtocol";
import { syncLog } from "@/lib/syncDebug";
import {
  awaitAccountReset,
  getBaileysRuntime,
  invalidateBaileysPoolRuntime,
  invalidateBaileysRuntime,
  resolveBaileysAccountId,
  setBaileysAccountIdResolver,
  trackAccountReset,
  type BaileysRuntime,
} from "./baileysRuntimeCache";
import {
  bumpBaileysSessionEpoch,
  getBaileysSessionEpoch,
  observeBaileysSessionStatus,
  resolveBaileysSessionIdentity,
  setBaileysSessionResolver,
} from "./baileysSessionObserver";
import { normalizeSessionResponsePayload, uploadWithProgress } from "./baileysUpload";

export {
  invalidateBaileysPoolRuntime,
  invalidateBaileysRuntime,
  resolveBaileysAccountId,
  setBaileysAccountIdResolver,
  setBaileysSessionResolver,
  uploadWithProgress,
};

export type BaileysStatus = BaileysBridgeStatus;

function assertProtocol(value: { protocolVersion?: number }) {
  if (value.protocolVersion !== BAILEYS_BRIDGE_PROTOCOL_VERSION) {
    throw new Error(
      `Baileys Bridge 协议不兼容：桌面端 v${BAILEYS_BRIDGE_PROTOCOL_VERSION}，后台 v${value.protocolVersion ?? "旧版"}`
    );
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

export async function baileysStopAccount(accountId: string) {
  if (!isTauri()) return;
  bumpBaileysSessionEpoch(accountId);
  const sessionId = resolveBaileysSessionIdentity(accountId).sessionAccountId;
  invalidateBaileysRuntime(sessionId);
  await bridgeInvoke("baileys_stop_account", { accountId: sessionId });
}

export function baileysSessionEpoch(accountId: string): number {
  return getBaileysSessionEpoch(accountId);
}

export async function baileysResetAccount(accountId?: string | null) {
  const logicalId = resolveBaileysAccountId(accountId);
  const sessionId = resolveBaileysSessionIdentity(logicalId).sessionAccountId;
  const pendingReset = awaitAccountReset(sessionId);
  if (pendingReset) return pendingReset;
  bumpBaileysSessionEpoch(logicalId);
  invalidateBaileysRuntime(sessionId);
  return trackAccountReset(
    sessionId,
    bridgeInvoke<void>("baileys_reset_account", { accountId: sessionId })
  );
}

export async function baileysPoolHealth(): Promise<Record<string, unknown>> {
  return bridgeInvoke<Record<string, unknown>>("baileys_pool_health");
}

function buildBaileysHttpError(
  path: string,
  status: number,
  payloadData: Record<string, unknown>,
  isSendRequest: boolean,
  runtime: BaileysRuntime,
  sessionId: string
): Error & { status?: number; stalePoolRecovery?: boolean } {
  const errorMessage = String(payloadData.error || `Baileys HTTP ${status}`);
  const error = new Error(errorMessage) as Error & {
    status?: number;
    stalePoolRecovery?: boolean;
    retryable?: boolean;
  };
  error.status = status;
  if (isSendRequest && (payloadData.code === "wa_send_rejected" || payloadData.code === "baileys_delivery_unknown")) {
    Object.assign(error, {
      code: payloadData.code,
      rejectionCode: payloadData.rejectionCode,
      remoteId: payloadData.id,
      remoteJid: payloadData.jid,
    });
  }
  if (path === "/message/media" && typeof payloadData.retryable === "boolean") {
    error.retryable = payloadData.retryable;
  }
  // Evict stale pool credentials on 401 or a stopped/restarted session on 404.
  if (status === 401) {
    invalidateBaileysPoolRuntime(runtime.baseUrl, runtime.token, sessionId);
    error.stalePoolRecovery = true;
  } else if (status === 404 && errorMessage === "session not started") {
    invalidateBaileysRuntime(sessionId);
    error.stalePoolRecovery = true;
  }
  return error;
}

export async function request<T>(
  path: string,
  init?: RequestInit,
  accountId?: string | null,
  onUploadProgress?: (loaded: number, total: number) => void
): Promise<T> {
  let lastError: unknown;
  const logicalId = resolveBaileysAccountId(accountId);
  const identity = resolveBaileysSessionIdentity(logicalId);
  const sessionId = identity.sessionAccountId;
  const requestEpoch = baileysSessionEpoch(logicalId);
  const method = (init?.method || "GET").toUpperCase();
  const isSendRequest = method === "POST" && /^\/(?:send|catalog\/send)(?:[/?-]|$)/.test(path);
  const signal =
    init?.signal ||
    AbortSignal.timeout(method === "GET" || method === "HEAD" ? 15_000 : 30_000);
  // Replay writes on the wire can duplicate outbound messages; GETs retry on transient failures.
  const maxAttempts = (method === "GET" || method === "HEAD") && !path.startsWith("/events?") ? 8 : 1;
  let staleRecoveryCount = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let sendStarted = false;
    let resolvedRuntime: BaileysRuntime | null = null;
    try {
      await awaitAccountReset(sessionId);
      const epoch = baileysSessionEpoch(logicalId);
      if (epoch !== requestEpoch || resolveBaileysSessionIdentity(logicalId).sessionAccountId !== sessionId) {
        throw Object.assign(new Error("账号登录位置已切换，请重试"), { status: 409 });
      }
      resolvedRuntime = await getBaileysRuntime(sessionId);
      if (epoch !== baileysSessionEpoch(logicalId)) {
        throw Object.assign(new Error("账号会话已重置，请重试"), { status: 409 });
      }
      signal.throwIfAborted();
      sendStarted = isSendRequest;
      const sendRequest = onUploadProgress ? uploadWithProgress : fetch;
      const response = await sendRequest(`${resolvedRuntime.baseUrl}${path}`, {
        ...init,
        signal,
        headers: {
          "Content-Type": "application/json",
          "X-Wap-Token": resolvedRuntime.token,
          "X-Wap-Account-Id": sessionId,
          ...(identity.phoneE164 ? { "X-Wap-Expected-Phone": identity.phoneE164 } : {}),
          ...init?.headers,
        },
      }, onUploadProgress);
      const parsedBody = await response.json().catch((parseError) => {
        if (isSendRequest && response.ok) throw parseError;
        return {};
      });
      if (epoch !== baileysSessionEpoch(logicalId)) {
        throw Object.assign(new Error("账号会话已重置，已丢弃旧会话响应"), {
          status: 409,
          deliveryUncertain: sendStarted || undefined,
        });
      }
      if (!response.ok) {
        throw buildBaileysHttpError(path, response.status, parsedBody || {}, isSendRequest, resolvedRuntime, sessionId);
      }
      return normalizeSessionResponsePayload<T>(parsedBody || {}, logicalId, sessionId, isSendRequest, sendStarted);
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (sendStarted && !(status && status >= 400 && status < 500)) {
        error = Object.assign(error instanceof Error ? error : new Error(String(error)), {
          deliveryUncertain: true,
        });
      }
      lastError = error;
      const canRecoverStale =
        Boolean((error as { stalePoolRecovery?: boolean })?.stalePoolRecovery) &&
        maxAttempts > 1 &&
        staleRecoveryCount < 1;
      if (canRecoverStale) {
        staleRecoveryCount += 1;
        await sleep(150);
        continue;
      }
      if (status && status >= 400 && status < 500) break;
      const errorName = (error as { name?: string })?.name || "";
      if (signal.aborted || errorName === "AbortError" || errorName === "TimeoutError") break;
      if (resolvedRuntime) {
        invalidateBaileysPoolRuntime(resolvedRuntime.baseUrl, undefined, sessionId);
      } else {
        invalidateBaileysRuntime(sessionId);
      }
      const messageText = error instanceof Error ? error.message : String(error);
      if (
        messageText.includes("桌面壳") ||
        messageText.includes("尚未连接") ||
        messageText.includes("unauthorized") ||
        messageText.includes("找不到 Baileys")
      ) {
        break;
      }
      if (attempt + 1 < maxAttempts) await sleep(400 + attempt * 200);
    }
  }
  const finalMessage = lastError instanceof Error ? lastError.message : String(lastError);
  if (finalMessage === "Failed to fetch" || finalMessage.includes("fetch")) {
    const wrapped = new Error(
      "无法连接 Baileys 后台（Failed to fetch）。请确认用 npm run tauri dev 启动，并查看本机是否拦截 127.0.0.1。",
      { cause: lastError }
    );
    if (lastError && typeof lastError === "object") Object.assign(wrapped, lastError);
    throw wrapped;
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export const baileysStatus = async (accountId?: string | null) => {
  const status = await request<BaileysStatus>(
    "/status",
    { signal: AbortSignal.timeout(10_000) },
    accountId
  );
  assertProtocol(status);
  return observeBaileysSessionStatus(resolveBaileysAccountId(accountId), status);
};

export const baileysEvents = async (
  after = 0,
  accountId?: string | null,
  acknowledged = 0,
  realtimeAfter = 0,
  opts?: { eventLimit?: number }
) => {
  const eventLimit = opts?.eventLimit === undefined
    ? undefined
    : opts.eventLimit === 0 ? 0 : Math.min(200, Math.max(40, Math.round(opts.eventLimit)));
  const response = await request<BaileysEventsResponse>(
    `/events?after=${after}&ack=${acknowledged}&realtimeAfter=${realtimeAfter}${eventLimit !== undefined ? `&limit=${eventLimit}` : ""}${realtimeAfter === 0 ? "&recent=1&recentLimit=1000" : ""}`,
    undefined,
    accountId
  );
  assertProtocol(response);
  return response;
};

export const baileysSync = async (
  accountId?: string | null,
  opts?: { hydrateGroups?: boolean; requestHistory?: boolean }
) => {
  const resolvedAccountId = resolveBaileysAccountId(accountId);
  const startedAt = performance.now?.() ?? Date.now();
  syncLog("baileys.sync", "POST /sync start", { accountId: resolvedAccountId });
  const query = new URLSearchParams();
  if (opts?.hydrateGroups) query.set("hydrateGroups", "1");
  if (opts?.requestHistory) query.set("requestHistory", "1");
  const syncResponse = await request<BaileysSyncResponse>(
    `/sync${query.size ? `?${query}` : ""}`,
    { method: "POST", signal: AbortSignal.timeout(120_000) },
    accountId
  );
  assertProtocol(syncResponse);
  const elapsedMs = Math.round((performance.now?.() ?? Date.now()) - startedAt);
  const extra = syncResponse as BaileysSyncResponse & {
    contactCount?: number;
    messageCount?: number;
    note?: string;
    connection?: string;
    storeChatN?: number;
    storeContactN?: number;
  };
  syncLog("baileys.sync", "POST /sync done", {
    accountId: resolvedAccountId,
    ms: elapsedMs,
    contacts: syncResponse.contacts?.length ?? extra.contactCount ?? 0,
    messages: syncResponse.messages?.length ?? extra.messageCount ?? 0,
    note: extra.note,
    connection: extra.connection,
    storeChatN: extra.storeChatN,
    storeContactN: extra.storeContactN,
  });
  return syncResponse;
};

export function resetBaileysRuntimeCache() {
  invalidateBaileysRuntime();
}
