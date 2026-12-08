// Fallback polling loop used only outside Tauri desktop (browser preview and unit tests).

import type { TranslationKey } from "@/i18n";
import { baileysEvents, baileysSessionEpoch, baileysStatus } from "@/lib/baileys";
import { syncLog } from "@/lib/syncDebug";
import { useAppStore } from "@/store/appStore";
import { readLegacySessionCursor } from "./baileysIngestScheduler";
import {
  LABELS_REFRESH_MS,
  resolveFocusedAccountId,
  resolveLiveAccountId,
  resolvePolledAccountIds,
  type AccountRuntimeTracker,
  type EventsResultLike,
  type StatusPayloadLike,
} from "./baileysStatusSync";

const TICK_MS = 1000;
const INTERVAL_LIVE_MS = 2000;
const INTERVAL_BUSY_MS = 3500;
const INTERVAL_FOCUSED_MS = 2000;
const INTERVAL_ONLINE_MS = 3000;
const INTERVAL_IDLE_MS = 30_000;
const SLOW_POLL_MS = 4_000;
const SLOW_BACKOFF_MS = 15_000;
const MAX_CONCURRENT_POLLS = 4;
const FAIL_DEMOTE_AFTER = 3;

export interface LegacyPollerDeps {
  getRuntime: (accountId: string) => AccountRuntimeTracker;
  hasPendingCursor: (accountId: string) => boolean;
  applyAccountStatus: (
    runtime: AccountRuntimeTracker,
    accountId: string,
    status: StatusPayloadLike
  ) => { connected: boolean; storageBacklog: boolean; userName: string | null };
  handleIncomingEventsBatch: (
    runtime: AccountRuntimeTracker,
    accountId: string,
    result: EventsResultLike,
    userName: string | null
  ) => number;
  runAutoSync: (
    runtime: AccountRuntimeTracker,
    accountId: string,
    userLabel: string | null,
    opts?: { quiet?: boolean }
  ) => Promise<void>;
  runLabelsSync: (runtime: AccountRuntimeTracker, accountId: string) => Promise<void>;
  setBaileysUi: (patch: { connection: string; userName?: string | null; hasQr: boolean }) => void;
  pushToast: (message: string, tone?: "info" | "success" | "error") => void;
  translate: (key: TranslationKey) => string;
}

function minIntervalFor(accountId: string): number {
  if (accountId === resolveLiveAccountId()) return INTERVAL_LIVE_MS;
  const focused = resolveFocusedAccountId();
  if (focused && accountId === focused) return INTERVAL_FOCUSED_MS;
  const account = (useAppStore.getState().settings.waAccounts || []).find((x) => x.id === accountId);
  if (!account) return INTERVAL_IDLE_MS;
  if (account.status === "qr" || account.status === "connecting") return INTERVAL_BUSY_MS;
  if (account.status === "connected" || account.userName?.trim()) return INTERVAL_ONLINE_MS;
  return INTERVAL_IDLE_MS;
}

export function startBaileysLegacyPoller(deps: LegacyPollerDeps): () => void {
  let cancelled = false;
  let toastedFail = false;
  let resumedAt = 0;
  let resumeTimer: number | null = null;
  let backgroundRotate = 0;
  const activePollRunners = new Set<AccountRuntimeTracker>();

  const pollOne = async (accountId: string, force = false) => {
    const runtime = deps.getRuntime(accountId);
    if (runtime.pollInFlight || cancelled) return;
    const now = Date.now();
    const priority = accountId === resolveLiveAccountId() || accountId === resolveFocusedAccountId();
    if (!force && runtime.failStreak && now - runtime.lastPollAt < Math.min(30_000, 2000 * 2 ** Math.min(runtime.failStreak - 1, 4))) {
      return;
    }
    if (!force && !priority && runtime.slowUntil > now) return;
    if (!force && runtime.lastPollAt && now - runtime.lastPollAt < minIntervalFor(accountId)) return;

    runtime.pollInFlight = true;
    activePollRunners.add(runtime);
    const pollGapMs = runtime.lastPollAt ? now - runtime.lastPollAt : 0;
    runtime.lastPollAt = now;
    const startedAt = performance.now();
    const epoch = baileysSessionEpoch(accountId);
    let eventCount = 0;
    try {
      const isLive = accountId === resolveLiveAccountId();
      const pullStatus = force || isLive || !runtime.prevConnected || Math.floor(now / 8000) % 2 === 0;
      const status = pullStatus ? await baileysStatus(accountId) : null;
      if (cancelled || epoch !== baileysSessionEpoch(accountId)) return;

      let connected = runtime.prevConnected;
      let storageBacklog = false;
      let userName: string | null = null;
      if (status) {
        const applied = deps.applyAccountStatus(runtime, accountId, status as StatusPayloadLike);
        connected = applied.connected;
        storageBacklog = applied.storageBacklog;
        userName = applied.userName;
      } else {
        const slot = (useAppStore.getState().settings.waAccounts || []).find((a) => a.id === accountId);
        connected = slot?.status === "connected" || runtime.prevConnected;
        userName = slot?.userName || null;
      }

      const result = await baileysEvents(
        runtime.cursor,
        accountId,
        readLegacySessionCursor(accountId),
        runtime.realtimeCursor,
        { eventLimit: deps.hasPendingCursor(accountId) ? 0 : storageBacklog ? 200 : 40 }
      );
      if (cancelled || epoch !== baileysSessionEpoch(accountId)) return;

      runtime.failStreak = 0;
      if (isLive) toastedFail = false;

      eventCount = deps.handleIncomingEventsBatch(
        runtime,
        accountId,
        result as unknown as EventsResultLike,
        userName
      );

      if (connected && !runtime.prevConnected) void deps.runAutoSync(runtime, accountId, userName);
      if (connected && isLive && Date.now() - runtime.lastLabelsAt > LABELS_REFRESH_MS) {
        void deps.runLabelsSync(runtime, accountId);
      }
      if (
        connected &&
        runtime.prevConnected &&
        !runtime.syncing &&
        Date.now() - runtime.lastEventAt > 180_000 &&
        !runtime.catchupComplete &&
        Date.now() - runtime.lastCatchupAt > 300_000
      ) {
        void deps.runAutoSync(runtime, accountId, userName, { quiet: true });
      }
      runtime.prevConnected = connected;
    } catch (error) {
      runtime.failStreak += 1;
      if (runtime.failStreak >= FAIL_DEMOTE_AFTER) {
        runtime.prevConnected = false;
        if (Date.now() - runtime.lastConfirmedConnectedAt > 15_000 && accountId === resolveLiveAccountId()) {
          deps.setBaileysUi({ connection: "error", hasQr: false });
        }
      }
      if (!toastedFail && !cancelled && accountId === resolveLiveAccountId() && useAppStore.getState().baileysLoginOpen) {
        toastedFail = true;
        const msg = error instanceof Error ? error.message : String(error);
        deps.pushToast(
          msg.includes("Failed to fetch") || msg.includes("无法连接") ? deps.translate("runtime.baileysNotReady") : msg.slice(0, 120),
          "error"
        );
      }
    } finally {
      runtime.pollInFlight = false;
      activePollRunners.delete(runtime);
      const durationMs = Math.round(performance.now() - startedAt);
      const slowBackoff = !priority && durationMs >= SLOW_POLL_MS && eventCount === 0;
      if (slowBackoff) runtime.slowUntil = Date.now() + SLOW_BACKOFF_MS;
      else if (durationMs < SLOW_POLL_MS || eventCount > 0) runtime.slowUntil = 0;
      syncLog(
        "watcher",
        "poll account",
        { accountId, pollGapMs, durationMs, events: eventCount, slowBackoff },
        durationMs >= SLOW_POLL_MS ? "warn" : "debug"
      );
    }
  };

  const pollAll = (force = false) => {
    if (cancelled || (!force && Date.now() - resumedAt < 1200) || !useAppStore.getState().uiReady) return;
    const bootUntil = (window as unknown as { __wapBootUntil?: number }).__wapBootUntil || 0;
    const ids = resolvePolledAccountIds();
    const live = resolveLiveAccountId();
    const focused = resolveFocusedAccountId();
    const primary = [...ids.filter((id) => id === live), ...ids.filter((id) => id === focused && id !== live)];
    const background = ids.filter((id) => id !== live && id !== focused);
    let ordered = [...primary];
    if (!force && bootUntil > Date.now()) {
      ordered = primary.length ? primary : live ? [live] : [];
    } else if (!force && background.length) {
      ordered.push(...background.slice(backgroundRotate), ...background.slice(0, backgroundRotate));
      backgroundRotate = (backgroundRotate + 1) % Math.max(1, background.length);
    } else if (force) {
      ordered = [...primary, ...background];
    }

    let room = MAX_CONCURRENT_POLLS - activePollRunners.size;
    for (const accountId of ordered) {
      if (room <= 0) break;
      const runtime = deps.getRuntime(accountId);
      if (runtime.pollInFlight) continue;
      void pollOne(accountId, force);
      if (runtime.pollInFlight) room -= 1;
    }
  };

  const onStatusRefresh = () => void pollAll(true);
  const onResume = () => {
    if (document.hidden) return;
    resumedAt = Date.now();
    if (resumeTimer) window.clearTimeout(resumeTimer);
    resumeTimer = window.setTimeout(() => void pollAll(true), 1200);
  };
  window.addEventListener("wap:refresh-account-status", onStatusRefresh);
  document.addEventListener("visibilitychange", onResume);
  const firstTimer = window.setTimeout(() => void pollAll(useAppStore.getState().activeNav === "phones"), 1500);
  const pollInterval = window.setInterval(() => void pollAll(), TICK_MS);

  return () => {
    cancelled = true;
    window.clearTimeout(firstTimer);
    window.clearInterval(pollInterval);
    if (resumeTimer) window.clearTimeout(resumeTimer);
    document.removeEventListener("visibilitychange", onResume);
    window.removeEventListener("wap:refresh-account-status", onStatusRefresh);
  };
}
