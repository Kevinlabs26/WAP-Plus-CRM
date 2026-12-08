export const RATE_LIMIT_STORAGE_KEY = "bridgecrm.rateLimit.v1";

export type RateLimitStamp = number;

export type StoredRateLimitKeyState = {
  stamps?: number[];
  nextAllowedAt?: number;
  batchNextAllowedAt?: number;
};

export type PersistedRateLimitPayload = {
  v: 1;
  globalLastActivityAt: number;
  globalNextAllowedAt: number;
  manualGlobalNextAllowedAt: number;
  keys: Record<string, StoredRateLimitKeyState>;
};

export function canUseRateLimitStorage(): boolean {
  try {
    return typeof localStorage !== "undefined";
  } catch {
    return false;
  }
}

export function loadPersistedRateLimitState(now = Date.now()): {
  globalLastActivityAt: number;
  globalNextAllowedAt: number;
  manualGlobalNextAllowedAt: number;
  keys: [string, StoredRateLimitKeyState][];
} | null {
  if (!canUseRateLimitStorage()) return null;
  try {
    const raw = localStorage.getItem(RATE_LIMIT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedRateLimitPayload>;
    if (parsed.v !== 1 || !parsed.keys) return null;
    let globalLastActivityAt = Number.isFinite(parsed.globalLastActivityAt)
      ? parsed.globalLastActivityAt!
      : 0;
    const keys: [string, StoredRateLimitKeyState][] = [];
    for (const [key, row] of Object.entries(parsed.keys)) {
      const stamps = (row.stamps || []).filter(
        (stamp) => Number.isFinite(stamp) && now - stamp < 3600_000
      );
      if (stamps.length) {
        globalLastActivityAt = Math.max(globalLastActivityAt, ...stamps);
      }
      keys.push([
        key,
        {
          stamps,
          nextAllowedAt:
            typeof row.nextAllowedAt === "number" && row.nextAllowedAt > now
              ? row.nextAllowedAt
              : 0,
          batchNextAllowedAt:
            typeof row.batchNextAllowedAt === "number" &&
            row.batchNextAllowedAt > now
              ? row.batchNextAllowedAt
              : 0,
        },
      ]);
    }
    return {
      globalLastActivityAt,
      globalNextAllowedAt:
        typeof parsed.globalNextAllowedAt === "number" &&
        parsed.globalNextAllowedAt > now
          ? parsed.globalNextAllowedAt
          : 0,
      manualGlobalNextAllowedAt:
        typeof parsed.manualGlobalNextAllowedAt === "number" &&
        parsed.manualGlobalNextAllowedAt > now
          ? parsed.manualGlobalNextAllowedAt
          : 0,
      keys,
    };
  } catch {
    return null;
  }
}

export function savePersistedRateLimitState(
  payload: PersistedRateLimitPayload
): boolean {
  if (!canUseRateLimitStorage()) return false;
  try {
    localStorage.setItem(RATE_LIMIT_STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export function removePersistedRateLimitState(): void {
  if (!canUseRateLimitStorage()) return;
  try {
    localStorage.removeItem(RATE_LIMIT_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}
