// Coalesced ingest queue, typing-aware scheduler, and post-persist cursor checkpointing.

import { isComposerTypingBusy } from "@/lib/composerActivity";
import { hasRealtimeIngestEvents } from "@/lib/ingestGate";
import type { BridgeEvent } from "@/lib/bridge";
import { useAppStore } from "@/store/appStore";
import { flushPersist, prunePersistedMessageMemory } from "@/store/persist";
import {
  computeSavedPrefix,
  countBatchItems,
  hasPendingUserInput,
  isWindowBackgrounded,
  splitLargeEvents,
} from "./baileysIngestQueueHelpers";

export {
  DURABLE_EVENT_TYPES,
  hasDurableEvents,
  readLegacySessionCursor,
  writeLegacySessionCursor,
} from "./baileysIngestQueueHelpers";

export interface IngestSchedulerDeps {
  ingest: (events: BridgeEvent[]) => Promise<void>;
  pushToast: (message: string, tone?: "info" | "success" | "error") => void;
  getSessionEpoch: (accountId: string) => number;
  readSavedCursor: (accountId: string) => number;
  commitSavedCursor: (accountId: string, epoch: number, cursor: number) => void | Promise<unknown>;
  onHistoryComplete: (accountId: string) => void;
}

export function createBaileysIngestScheduler(deps: IngestSchedulerDeps) {
  let cancelled = false;
  let pendingEvents: BridgeEvent[] = [];
  let eventFlushTimer: number | null = null;
  let ingestFrame: number | null = null;
  let ingestIdle: number | null = null;
  let ingestDelayTimer: number | null = null;
  let ingestMicrotaskPending = false;
  let ingestQueue: BridgeEvent[][] = [];
  let realtimeIngestQueue: BridgeEvent[][] = [];
  // Persist cursors only after events reach the store and flushPersist succeeds.
  const pendingCursorByAccount = new Map<string, number>();
  const pendingHistoryComplete = new Map<string, number>();
  const INGEST_CHUNK_SIZE = 4;
  let ingestInFlight = false;
  let ingestInFlightEvents: BridgeEvent[] = [];
  let lastIngestAt = Date.now();
  let checkpointInFlight = false;
  let checkpointRetryTimer: number | null = null;

  const savedPrefix = (accountId: string, cursor: number): number =>
    computeSavedPrefix(accountId, cursor, [
      pendingEvents,
      ingestInFlightEvents,
      ...ingestQueue,
      ...realtimeIngestQueue,
    ]);

  const commitPendingCursors = () => {
    if (
      cancelled ||
      checkpointInFlight ||
      checkpointRetryTimer != null ||
      !pendingCursorByAccount.size ||
      !useAppStore.getState().hydrated
    ) {
      return;
    }
    const cursorSnapshot = new Map(
      [...pendingCursorByAccount]
        .map(([accountId, cursor]): [string, number] => [accountId, savedPrefix(accountId, cursor)])
        .filter(([accountId, cursor]) => cursor > deps.readSavedCursor(accountId))
    );
    if (!cursorSnapshot.size) return;
    checkpointInFlight = true;
    let retryDelay = 0;
    const epochs = new Map([...cursorSnapshot.keys()].map((id) => [id, deps.getSessionEpoch(id)]));
    void flushPersist(() => useAppStore.getState())
      .then(() => {
        if (cancelled) return;
        for (const [accountId, cursor] of cursorSnapshot) {
          const epoch = epochs.get(accountId);
          if (epoch !== undefined && epoch === deps.getSessionEpoch(accountId)) {
            void Promise.resolve(deps.commitSavedCursor(accountId, epoch, cursor)).catch(() => undefined);
            if (pendingCursorByAccount.get(accountId) === cursor) {
              pendingCursorByAccount.delete(accountId);
            }
            const completeAt = pendingHistoryComplete.get(accountId);
            if (completeAt !== undefined && completeAt <= cursor) {
              pendingHistoryComplete.delete(accountId);
              deps.onHistoryComplete(accountId);
            }
          }
        }
        if (!pendingCursorByAccount.size) {
          prunePersistedMessageMemory(useAppStore.getState, useAppStore.setState);
        }
      })
      .catch(() => {
        retryDelay = 15_000;
      })
      .finally(() => {
        checkpointInFlight = false;
        const hasMore = [...pendingCursorByAccount].some(
          ([accountId, cursor]) => savedPrefix(accountId, cursor) > deps.readSavedCursor(accountId)
        );
        if (cancelled || !pendingCursorByAccount.size || !hasMore) return;
        checkpointRetryTimer = window.setTimeout(() => {
          checkpointRetryTimer = null;
          commitPendingCursors();
        }, retryDelay);
      });
  };

  const scheduleIngestPump = () => {
    if (
      cancelled ||
      ingestInFlight ||
      ingestFrame != null ||
      ingestIdle != null ||
      ingestDelayTimer != null ||
      ingestMicrotaskPending
    ) {
      return;
    }
    const realtimePending = realtimeIngestQueue.length > 0 || ingestQueue.some(hasRealtimeIngestEvents);
    if ((isComposerTypingBusy() || hasPendingUserInput()) && !realtimePending && Date.now() - lastIngestAt < 1000) {
      ingestDelayTimer = window.setTimeout(() => {
        ingestDelayTimer = null;
        scheduleIngestPump();
      }, 120);
      return;
    }
    // Chromium WebView2 heavily throttles rIC, rAF, and timers when hidden or unfocused.
    if (isWindowBackgrounded()) {
      ingestMicrotaskPending = true;
      queueMicrotask(() => {
        ingestMicrotaskPending = false;
        if (!cancelled) void pumpIngestQueue();
      });
    } else if (typeof window.requestIdleCallback === "function") {
      ingestIdle = window.requestIdleCallback(pumpIngestQueue, { timeout: realtimePending ? 50 : 500 });
    } else {
      ingestFrame = requestAnimationFrame(pumpIngestQueue);
    }
  };

  const pumpIngestQueue = async (deadline?: IdleDeadline | number) => {
    ingestFrame = null;
    ingestIdle = null;
    if (ingestInFlight) return;
    if (cancelled) {
      ingestQueue = [];
      realtimeIngestQueue = [];
      return;
    }
    const typing = isComposerTypingBusy() || hasPendingUserInput();
    const realtimePending = realtimeIngestQueue.length > 0 || ingestQueue.some(hasRealtimeIngestEvents);
    if (typing && !realtimePending && Date.now() - lastIngestAt < 1000) {
      scheduleIngestPump();
      return;
    }
    let merged: BridgeEvent[] = [];
    let mergedItems = 0;
    while (realtimeIngestQueue.length || ingestQueue.length) {
      const queue = realtimeIngestQueue.length ? realtimeIngestQueue : ingestQueue;
      const chunk = queue[0] as BridgeEvent[];
      const chunkItems = countBatchItems(chunk);
      if (merged.length && (mergedItems + chunkItems > (typing ? 48 : 480) || merged.length + chunk.length > 40)) {
        break;
      }
      merged.push(...(queue.shift() as BridgeEvent[]));
      mergedItems += chunkItems;
      if (
        typeof deadline === "object" &&
        deadline !== null &&
        typeof deadline.timeRemaining === "function" &&
        deadline.timeRemaining() < 6 &&
        mergedItems >= 48
      ) {
        break;
      }
    }
    merged = merged.filter((event) => {
      const epoch = (event as BridgeEvent & { sessionEpoch?: number }).sessionEpoch;
      const accountId = event.deviceId || "";
      if (epoch === undefined || epoch === deps.getSessionEpoch(accountId)) return true;
      pendingCursorByAccount.delete(accountId);
      pendingHistoryComplete.delete(accountId);
      void Promise.resolve(deps.commitSavedCursor(accountId, deps.getSessionEpoch(accountId), 0)).catch(() => undefined);
      return false;
    });
    if (merged.length) {
      ingestInFlight = true;
      ingestInFlightEvents = merged;
      try {
        await deps.ingest(merged);
        lastIngestAt = Date.now();
      } catch (error) {
        ingestQueue.unshift(merged);
        ingestDelayTimer = window.setTimeout(() => {
          ingestDelayTimer = null;
          scheduleIngestPump();
        }, 1000);
        deps.pushToast(error instanceof Error ? error.message : "同步处理失败，正在重试", "error");
        return;
      } finally {
        ingestInFlight = false;
        ingestInFlightEvents = [];
      }
      if (cancelled) return;
      if (pendingCursorByAccount.size) {
        if (!useAppStore.getState().hydrated) {
          scheduleIngestPump();
          return;
        }
        commitPendingCursors();
      }
      if (isComposerTypingBusy()) {
        scheduleIngestPump();
        return;
      }
    }
    if (!merged.length && pendingCursorByAccount.size) commitPendingCursors();
    if (realtimeIngestQueue.length || ingestQueue.length) scheduleIngestPump();
  };

  const queueIngestBatch = (events: BridgeEvent[], realtime = false) => {
    if (!events.length || cancelled) return;
    const chunks = splitLargeEvents(events, INGEST_CHUNK_SIZE);
    (realtime ? realtimeIngestQueue : ingestQueue).push(...chunks);
    scheduleIngestPump();
  };

  const queueEvents = (events: BridgeEvent[]) => {
    if (!events.length || cancelled) return;
    pendingEvents.push(...events);
    if (isWindowBackgrounded() && hasRealtimeIngestEvents(events)) {
      if (eventFlushTimer != null) {
        window.clearTimeout(eventFlushTimer);
        eventFlushTimer = null;
      }
      const batch = pendingEvents;
      pendingEvents = [];
      queueIngestBatch(batch, true);
      return;
    }
    if (eventFlushTimer != null) return;
    eventFlushTimer = window.setTimeout(() => {
      eventFlushTimer = null;
      const batch = pendingEvents;
      pendingEvents = [];
      if (batch.length && !cancelled) queueIngestBatch(batch);
    }, 40);
  };

  return {
    queueEvents,
    queueIngestBatch,
    markPendingCursor(accountId: string, cursor: number) {
      pendingCursorByAccount.set(accountId, Math.max(pendingCursorByAccount.get(accountId) || 0, cursor));
    },
    hasPendingCursor(accountId: string) {
      return pendingCursorByAccount.has(accountId);
    },
    markHistoryComplete(accountId: string, seq: number) {
      pendingHistoryComplete.set(accountId, seq);
    },
    clearAccountSession(accountId: string) {
      pendingCursorByAccount.delete(accountId);
      pendingHistoryComplete.delete(accountId);
    },
    getDebugInfo() {
      return {
        pending: pendingEvents.length,
        history: ingestQueue.length,
        realtime: realtimeIngestQueue.length,
        inFlight: ingestInFlightEvents.map((e) => ({ type: e.type, seq: e.seq, account: e.deviceId })),
        checkpointInFlight,
        cursors: Object.fromEntries(pendingCursorByAccount),
        first: ingestQueue.slice(0, 2).map((c) => c.map((e) => ({ type: e.type, seq: e.seq, account: e.deviceId }))),
      };
    },
    dispose() {
      cancelled = true;
      if (eventFlushTimer != null) window.clearTimeout(eventFlushTimer);
      if (ingestFrame != null) cancelAnimationFrame(ingestFrame);
      if (ingestIdle != null) window.cancelIdleCallback(ingestIdle);
      if (ingestDelayTimer != null) window.clearTimeout(ingestDelayTimer);
      if (checkpointRetryTimer != null) window.clearTimeout(checkpointRetryTimer);
      ingestMicrotaskPending = false;
      pendingEvents = [];
      ingestQueue = [];
      realtimeIngestQueue = [];
    },
  };
}
