/**
 * Rate limiter — behavioral send protection independent of Bridge/API transport.
 * Keys prefer WhatsApp accountId; falls back to device + recipient phone.
 * Separates batch (20s+) cooldown ceilings from manual reply cooldowns while sharing
 * minute/hour budgets and activity timestamps.
 */

import type { SendRateLimits } from "./types";
import {
  canUseRateLimitStorage,
  loadPersistedRateLimitState,
  removePersistedRateLimitState,
  savePersistedRateLimitState,
  type PersistedRateLimitPayload,
  type RateLimitStamp,
  type StoredRateLimitKeyState,
} from "./rateLimitStorage";

export const DEFAULT_RATE_LIMITS: SendRateLimits = {
  perPhonePerMinute: 8,
  perPhonePerHour: 80,
  minIntervalSec: 4,
};

const byKey: Map<string, RateLimitStamp[]> = new Map();
/** Per-key next allowed timestamp for manual sends. */
const nextAllowedAt: Map<string, RateLimitStamp> = new Map();
/** Per-key next allowed timestamp for batch/scheduled sends. */
const batchNextAllowedAt: Map<string, RateLimitStamp> = new Map();
/** Cross-account cooldown ceiling for batch/scheduled sends (persisted as globalNextAllowedAt). */
let globalNextAllowedAt = 0;
/** Cross-account cooldown ceiling for manual sends. */
let manualGlobalNextAllowedAt = 0;
let globalLastActivityAt = 0;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let hydrated = false;

export type RateLimitKeyInput = {
  accountId?: string | null;
  phoneE164?: string | null;
  deviceId?: string | null;
};

function keyOf(input: RateLimitKeyInput): string {
  const aid = (input.accountId || "").trim();
  if (aid) return `acct::${aid}`;
  return `dev::${input.deviceId || "default"}::${input.phoneE164 || "unknown"}`;
}

function hydrateFromStorage() {
  if (hydrated) return;
  hydrated = true;
  const loaded = loadPersistedRateLimitState(Date.now());
  if (!loaded) return;
  globalLastActivityAt = loaded.globalLastActivityAt;
  globalNextAllowedAt = loaded.globalNextAllowedAt;
  manualGlobalNextAllowedAt = loaded.manualGlobalNextAllowedAt;
  for (const [key, row] of loaded.keys) {
    if (row.stamps?.length) byKey.set(key, row.stamps);
    if (row.nextAllowedAt) nextAllowedAt.set(key, row.nextAllowedAt);
    if (row.batchNextAllowedAt) batchNextAllowedAt.set(key, row.batchNextAllowedAt);
  }
}

function buildPersistedPayload(now: number): PersistedRateLimitPayload {
  const keys: Record<string, StoredRateLimitKeyState> = {};
  const keySet = new Set<string>([
    ...byKey.keys(),
    ...nextAllowedAt.keys(),
    ...batchNextAllowedAt.keys(),
  ]);
  for (const key of keySet) {
    const stamps = (byKey.get(key) || []).filter((t) => now - t < 3600_000);
    const manualNext = nextAllowedAt.get(key) || 0;
    const batchNext = batchNextAllowedAt.get(key) || 0;
    if (!stamps.length && manualNext <= now && batchNext <= now) {
      byKey.delete(key);
      nextAllowedAt.delete(key);
      batchNextAllowedAt.delete(key);
      continue;
    }
    if (stamps.length) byKey.set(key, stamps);
    keys[key] = {
      stamps,
      nextAllowedAt: manualNext > now ? manualNext : 0,
      ...(batchNext > now ? { batchNextAllowedAt: batchNext } : {}),
    };
  }
  return {
    v: 1,
    globalLastActivityAt,
    globalNextAllowedAt: globalNextAllowedAt > now ? globalNextAllowedAt : 0,
    manualGlobalNextAllowedAt:
      manualGlobalNextAllowedAt > now ? manualGlobalNextAllowedAt : 0,
    keys,
  };
}

function schedulePersist(immediate = false) {
  if (!canUseRateLimitStorage()) return false;
  if (persistTimer) clearTimeout(persistTimer);
  const save = () => {
    persistTimer = null;
    return savePersistedRateLimitState(buildPersistedPayload(Date.now()));
  };
  if (immediate) return save();
  persistTimer = setTimeout(save, 400);
  return true;
}

/** Clears rate-limit memory and storage state (settings reset or tests). */
export function clearRateLimitState() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  byKey.clear();
  nextAllowedAt.clear();
  batchNextAllowedAt.clear();
  globalNextAllowedAt = 0;
  manualGlobalNextAllowedAt = 0;
  globalLastActivityAt = 0;
  removePersistedRateLimitState();
}

export function globalSendReadyAt(globalMinGapSec = 0, scope: "batch" | "manual" = "batch"): number {
  hydrateFromStorage();
  const activityReady = globalLastActivityAt ? globalLastActivityAt + globalMinGapSec * 1000 : 0;
  return scope === "manual"
    ? Math.max(manualGlobalNextAllowedAt, activityReady)
    : Math.max(globalNextAllowedAt, manualGlobalNextAllowedAt, activityReady);
}

export function checkRateLimit(
  phoneE164: string,
  deviceId: string | null | undefined,
  limits: SendRateLimits = DEFAULT_RATE_LIMITS,
  opts?: { accountId?: string | null; globalMinGapSec?: number; isBatch?: boolean }
): { ok: true } | { ok: false; reason: string; retryAfterMs?: number } {
  const key = keyOf({ accountId: opts?.accountId, phoneE164, deviceId });
  const now = Date.now();
  const isBatch = opts?.isBatch === true;

  // Apply the current policy even when the preceding send used a shorter gap.
  const globalNext = globalSendReadyAt(opts?.globalMinGapSec, isBatch ? "batch" : "manual");
  if (globalNext > now) {
    const retryAfterMs = globalNext - now;
    return { ok: false, reason: `多号全局冷却中，请 ${Math.ceil(retryAfterMs / 1000)}s 后再发（避免多号齐射）`, retryAfterMs };
  }

  const stamps = (byKey.get(key) ?? []).filter((t) => now - t < 3600_000);
  const lastSentAt = Math.max(0, ...stamps);
  const nextAt = Math.max(
    nextAllowedAt.get(key) ?? 0,
    isBatch ? batchNextAllowedAt.get(key) ?? 0 : 0,
    lastSentAt ? lastSentAt + limits.minIntervalSec * 1000 : 0
  );
  if (nextAt > now) {
    const retryAfterMs = nextAt - now;
    return {
      ok: false,
      reason: `发送过快，请 ${Math.ceil(retryAfterMs / 1000)}s 后再试（最小间隔 ${limits.minIntervalSec}s + 节奏抖动）`,
      retryAfterMs,
    };
  }

  const min1 = stamps.filter((t) => now - t < 60_000);
  if (min1.length >= limits.perPhonePerMinute) {
    const oldestInWindow = [...min1].sort((a, b) => a - b)[0];
    const retryAfterMs = oldestInWindow ? Math.max(1000, 60_000 - (now - oldestInWindow) + 200) : 15_000;
    return { ok: false, reason: `已达每分钟上限（${limits.perPhonePerMinute} 条/分钟）`, retryAfterMs };
  }
  if (stamps.length >= limits.perPhonePerHour) {
    const oldest = [...stamps].sort((a, b) => a - b)[0];
    const retryAfterMs = oldest ? Math.max(5000, 3600_000 - (now - oldest) + 200) : 60_000;
    return { ok: false, reason: `已达每小时上限（${limits.perPhonePerHour} 条/小时）`, retryAfterMs };
  }
  return { ok: true };
}

/** Reserves cross-account cooldown before transport so parallel senders cannot bypass the gate. */
export function reserveGlobalSendGap(seconds = 0, opts?: { isBatch?: boolean; manualGlobalMinGapSec?: number }) {
  hydrateFromStorage();
  const gapSec = Math.max(0, seconds);
  const manualGapSec = Math.max(0, opts?.manualGlobalMinGapSec ?? 0);
  if (!gapSec && !manualGapSec) return true;
  const now = Date.now();
  globalLastActivityAt = now;
  const nextAt = gapSec > 0 ? now + (gapSec + Math.random() * Math.min(1.5, gapSec)) * 1000 : 0;
  if (nextAt > 0) globalNextAllowedAt = Math.max(globalNextAllowedAt, nextAt);
  if (opts?.isBatch) {
    if (manualGapSec > 0) {
      manualGlobalNextAllowedAt = Math.max(
        manualGlobalNextAllowedAt,
        now + (manualGapSec + Math.random() * Math.min(1.5, manualGapSec)) * 1000
      );
    }
  } else if (nextAt > 0) {
    manualGlobalNextAllowedAt = Math.max(manualGlobalNextAllowedAt, nextAt);
  }
  // Persist the reservation before transport; a restart must not erase batch cooldowns.
  return schedulePersist(true);
}

export function recordSend(
  phoneE164: string,
  deviceId?: string | null,
  accountId?: string | null,
  opts?: { minIntervalSec?: number; jitterSec?: number; globalMinGapSec?: number; isBatch?: boolean; manualMinIntervalSec?: number }
) {
  hydrateFromStorage();
  const key = keyOf({ accountId, phoneE164, deviceId });
  const now = Date.now();
  globalLastActivityAt = now;
  const minSec = Math.max(0, opts?.minIntervalSec ?? DEFAULT_RATE_LIMITS.minIntervalSec);
  const jitter = Math.max(0, opts?.jitterSec ?? 0);
  const gapMs = (minSec + Math.random() * jitter) * 1000;

  if (opts?.isBatch) {
    batchNextAllowedAt.set(key, Math.max(batchNextAllowedAt.get(key) ?? 0, now + gapMs));
    const manualMinSec = Math.max(0, opts.manualMinIntervalSec ?? 0);
    if (manualMinSec > 0) {
      const manualGapMs = (manualMinSec + Math.random() * jitter) * 1000;
      nextAllowedAt.set(key, Math.max(nextAllowedAt.get(key) ?? 0, now + manualGapMs));
    }
  } else {
    nextAllowedAt.set(key, now + gapMs);
  }

  const gSec = Math.max(0, opts?.globalMinGapSec ?? 0);
  if (gSec > 0) {
    const nextGlobal = now + (gSec + Math.random() * Math.min(1.5, gSec)) * 1000;
    globalNextAllowedAt = Math.max(globalNextAllowedAt, nextGlobal);
    if (!opts?.isBatch) manualGlobalNextAllowedAt = Math.max(manualGlobalNextAllowedAt, nextGlobal);
  }

  const stamps = (byKey.get(key) ?? []).filter((t) => now - t < 3600_000);
  stamps.push(now);
  byKey.set(key, stamps);
  schedulePersist();
}

export function rateLimitSnapshot(
  phoneE164: string,
  deviceId?: string | null,
  limits: SendRateLimits = DEFAULT_RATE_LIMITS,
  accountId?: string | null
) {
  hydrateFromStorage();
  const key = keyOf({ accountId, phoneE164, deviceId });
  const now = Date.now();
  const stamps = (byKey.get(key) ?? []).filter((t) => now - t < 3600_000);
  return {
    lastMinute: stamps.filter((t) => now - t < 60_000).length,
    lastHour: stamps.length,
    limits,
    nextAllowedInMs: Math.max(0, (nextAllowedAt.get(key) ?? 0) - now),
  };
}
