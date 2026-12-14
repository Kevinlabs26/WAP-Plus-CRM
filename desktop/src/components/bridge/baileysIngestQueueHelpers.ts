// Pure batching, cursor storage, and typing-input helper utilities for Baileys ingest.

import type { BridgeEvent } from "@/lib/bridge";
export { isWindowBackgrounded } from "@/lib/windowFocus";

export const DURABLE_EVENT_TYPES = new Set([
  "messages.sync",
  "messages.delete",
  "messages.ack",
  "messages.edit",
  "contacts.sync",
  "chats.delete",
  "history.sync_status",
]);

export function hasDurableEvents(events: BridgeEvent[]): boolean {
  return events.some((event) => DURABLE_EVENT_TYPES.has(event.type));
}

export function readLegacySessionCursor(accountId: string): number {
  try {
    const parsed = Number(sessionStorage.getItem(`wap.baileys.eventCursor.${accountId}`) || "0");
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

export function writeLegacySessionCursor(accountId: string, cursor: number): void {
  try {
    sessionStorage.setItem(`wap.baileys.eventCursor.${accountId}`, String(cursor));
  } catch {
    /* ignore */
  }
}

export function hasPendingUserInput(): boolean {
  try {
    return (
      (navigator as unknown as {
        scheduling?: { isInputPending?: () => boolean };
      }).scheduling?.isInputPending?.() === true
    );
  } catch {
    return false;
  }
}

export function countBatchItems(events: BridgeEvent[]): number {
  let count = 0;
  for (const event of events) {
    const payload =
      event.payload && typeof event.payload === "object"
        ? (event.payload as Record<string, unknown>)
        : null;
    count += payload && Array.isArray(payload.items) ? payload.items.length : 1;
  }
  return count;
}

export function splitLargeEvents(events: BridgeEvent[], chunkSize: number): BridgeEvent[][] {
  const chunks: BridgeEvent[][] = [];
  let smallBatch: BridgeEvent[] = [];
  const flushSmallBatch = () => {
    if (!smallBatch.length) return;
    chunks.push(smallBatch);
    smallBatch = [];
  };

  for (const event of events) {
    const payload =
      event.payload && typeof event.payload === "object"
        ? (event.payload as Record<string, unknown>)
        : null;
    const items = payload && Array.isArray(payload.items) ? payload.items : null;
    if (!items || items.length <= chunkSize) {
      smallBatch.push(event);
      if (smallBatch.length >= chunkSize) flushSmallBatch();
      continue;
    }

    flushSmallBatch();
    for (let index = 0; index < items.length; index += chunkSize) {
      const end = Math.min(index + chunkSize, items.length);
      chunks.push([
        {
          ...event,
          payload: {
            ...payload,
            items: items.slice(index, end),
            syncBatchFinal: payload?.syncBatchFinal !== false && end === items.length,
          } as BridgeEvent["payload"],
        },
      ]);
    }
  }
  flushSmallBatch();
  return chunks;
}

export interface PendingCursorEntry {
  cursor: number;
  needsAck: boolean;
}

/** Collect durable cursors ready to checkpoint, including re-delivered batches needing ack recovery. */
export function collectReadyCursorCommits(
  pendingCursorByAccount: ReadonlyMap<string, PendingCursorEntry>,
  computePrefix: (accountId: string, cursor: number) => number,
  readSavedCursor: (accountId: string) => number
): Map<string, number> {
  const ready = new Map<string, number>();
  for (const [accountId, entry] of pendingCursorByAccount) {
    const prefix = computePrefix(accountId, entry.cursor);
    if (prefix <= 0) continue;
    const saved = readSavedCursor(accountId);
    if (prefix > saved || (entry.needsAck && prefix === entry.cursor)) {
      ready.set(accountId, prefix);
    }
  }
  return ready;
}

/** Persist one confirmed snapshot of account cursors and return the shortest retry delay needed, if any. */
export async function acknowledgeCursorSnapshot(params: {
  cursorSnapshot: ReadonlyMap<string, number>;
  epochs: ReadonlyMap<string, number>;
  pendingCursorByAccount: Map<string, PendingCursorEntry>;
  pendingHistoryComplete: Map<string, number>;
  isCancelled: () => boolean;
  getSessionEpoch: (accountId: string) => number;
  commitSavedCursor: (accountId: string, epoch: number, cursor: number) => void | number | Promise<number | void>;
  onHistoryComplete: (accountId: string) => void;
}): Promise<number> {
  let retryDelay = 0;
  const commits = await Promise.allSettled(
    [...params.cursorSnapshot].map(async ([accountId, cursor]) => {
      const epoch = params.epochs.get(accountId);
      if (epoch === undefined || epoch !== params.getSessionEpoch(accountId)) return;
      const confirmed = await params.commitSavedCursor(accountId, epoch, cursor);
      if (params.isCancelled() || epoch !== params.getSessionEpoch(accountId)) return;
      if (typeof confirmed === "number" && confirmed < cursor) {
        retryDelay = Math.max(retryDelay, 2_000);
        return;
      }
      const current = params.pendingCursorByAccount.get(accountId);
      if (current && current.cursor === cursor) params.pendingCursorByAccount.delete(accountId);
      const completeAt = params.pendingHistoryComplete.get(accountId);
      if (completeAt !== undefined && completeAt <= cursor) {
        params.pendingHistoryComplete.delete(accountId);
        params.onHistoryComplete(accountId);
      }
    })
  );
  if (commits.some((outcome) => outcome.status === "rejected")) {
    retryDelay = Math.max(retryDelay, 2_000);
  }
  return retryDelay;
}

export function computeSavedPrefix(
  accountId: string,
  cursor: number,
  queues: ReadonlyArray<ReadonlyArray<BridgeEvent>>
): number {
  let through = cursor;
  for (const queue of queues) {
    for (const event of queue) {
      if (event.deviceId !== accountId) continue;
      // Snapshot /sync payloads are independent of the ordered event log.
      if (typeof event.seq !== "number" && (event.payload as { source?: string })?.source === "snapshot") {
        continue;
      }
      through = typeof event.seq === "number" ? Math.min(through, event.seq - 1) : 0;
    }
  }
  return through;
}
