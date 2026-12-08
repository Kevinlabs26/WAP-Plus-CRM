import { bridgeInvoke, isTauri } from "@/lib/bridge";

export type BaileysRuntime = {
  baseUrl: string;
  token: string;
  accountId?: string;
};

type CachedRuntimeEntry = {
  promise: Promise<BaileysRuntime>;
  resolved?: BaileysRuntime;
};

/** Per-account cached pool runtime handle and pending resolution state. */
const runtimeEntriesByAccount = new Map<string, CachedRuntimeEntry>();
const resetByAccount = new Map<string, Promise<void>>();

/** Injected by App on startup to avoid circular dependency between baileysCore and appStore. */
let accountIdResolver: (() => string) | null = null;

export function setBaileysAccountIdResolver(resolverFn: () => string) {
  accountIdResolver = resolverFn;
}

/** Resolve target account ID: explicit > active slot resolver > wa-default. */
export function resolveBaileysAccountId(explicit?: string | null): string {
  const trimmed = (explicit || "").trim();
  if (trimmed) return trimmed;
  try {
    const resolved = accountIdResolver?.()?.trim();
    if (resolved) return resolved;
  } catch {
    /* ignore resolver error */
  }
  return "wa-default";
}

export function awaitAccountReset(sessionAccountId: string): Promise<void> | undefined {
  return resetByAccount.get(sessionAccountId);
}

export function trackAccountReset(sessionAccountId: string, resetPromise: Promise<void>): Promise<void> {
  const tracked = resetPromise.finally(() => {
    if (resetByAccount.get(sessionAccountId) === tracked) {
      resetByAccount.delete(sessionAccountId);
    }
  });
  resetByAccount.set(sessionAccountId, tracked);
  return tracked;
}

async function fetchFreshRuntime(sessionAccountId: string): Promise<BaileysRuntime> {
  const runtime = await bridgeInvoke<BaileysRuntime>("baileys_runtime", {
    accountId: sessionAccountId,
  });
  if (!runtime || typeof runtime !== "object") {
    throw new Error("baileys_runtime 返回无效");
  }
  const legacyRuntime = runtime as BaileysRuntime & {
    mock?: boolean;
    base_url?: string;
    account_id?: string;
  };
  if (legacyRuntime.mock) {
    throw new Error("当前为浏览器预览，未连接 Tauri Baileys");
  }
  const baseUrl = legacyRuntime.baseUrl || legacyRuntime.base_url;
  const token = legacyRuntime.token;
  if (!baseUrl || !token) {
    throw new Error(`Baileys runtime 缺少 baseUrl/token：${JSON.stringify(runtime)}`);
  }
  const runtimeAccountId = legacyRuntime.accountId || legacyRuntime.account_id || sessionAccountId;
  if (runtimeAccountId !== sessionAccountId) {
    throw Object.assign(new Error("Baileys 后台账号与请求账号不一致，已阻止连接"), { status: 409 });
  }
  return { baseUrl, token, accountId: runtimeAccountId };
}

export async function getBaileysRuntime(accountId?: string | null): Promise<BaileysRuntime> {
  if (!isTauri()) {
    throw new Error("请使用桌面壳（npm run tauri dev）。浏览器无法启动 Baileys 后台。");
  }
  const sessionAccountId = resolveBaileysAccountId(accountId);
  await resetByAccount.get(sessionAccountId);
  let entry = runtimeEntriesByAccount.get(sessionAccountId);
  if (!entry) {
    const newEntry: CachedRuntimeEntry = { promise: Promise.resolve({ baseUrl: "", token: "" }) };
    newEntry.promise = fetchFreshRuntime(sessionAccountId)
      .then((resolvedRuntime) => {
        if (runtimeEntriesByAccount.get(sessionAccountId) === newEntry) {
          newEntry.resolved = resolvedRuntime;
        }
        return resolvedRuntime;
      })
      .catch((error) => {
        if (runtimeEntriesByAccount.get(sessionAccountId) === newEntry) {
          runtimeEntriesByAccount.delete(sessionAccountId);
        }
        throw error;
      });
    runtimeEntriesByAccount.set(sessionAccountId, newEntry);
    entry = newEntry;
  }
  return entry.promise;
}

/** Invalidate one account's cached runtime handle, or all entries when omitted. */
export function invalidateBaileysRuntime(accountId?: string | null) {
  if (accountId) {
    runtimeEntriesByAccount.delete(resolveBaileysAccountId(accountId));
  } else {
    runtimeEntriesByAccount.clear();
  }
}

/**
 * Evict every cached account runtime pointing to a stale/dead shared pool port or token.
 */
export function invalidateBaileysPoolRuntime(
  baseUrl: string,
  token?: string,
  fallbackAccountId?: string
) {
  for (const [cachedId, entry] of [...runtimeEntriesByAccount.entries()]) {
    const resolved = entry.resolved;
    if (resolved && resolved.baseUrl === baseUrl && (!token || resolved.token === token)) {
      runtimeEntriesByAccount.delete(cachedId);
    }
  }
  if (fallbackAccountId) {
    runtimeEntriesByAccount.delete(resolveBaileysAccountId(fallbackAccountId));
  }
}
