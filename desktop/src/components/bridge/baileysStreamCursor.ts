// Confirmed cursor tracking and stream configuration spec builder for BaileysWatcher.

import {
  acknowledgeBaileysStreamCursor,
  getBaileysStreamIdentity,
  type StreamAccountSpec,
} from "@/lib/baileysStreamClient";
import {
  readLegacySessionCursor,
  writeLegacySessionCursor,
} from "./baileysIngestQueueHelpers";
import {
  resolveFocusedAccountId,
  resolveLiveAccountId,
  resolvePolledAccountIds,
} from "./baileysStatusSync";

export function buildStreamSpecs(
  hasConfirmed: (accountId: string) => boolean
): StreamAccountSpec[] {
  const ids = resolvePolledAccountIds();
  const live = resolveLiveAccountId();
  const focused = resolveFocusedAccountId();
  return ids.map((accountId) => {
    const identity = getBaileysStreamIdentity(accountId);
    const legacy = hasConfirmed(accountId) ? undefined : readLegacySessionCursor(accountId);
    return {
      accountId,
      sessionAccountId: identity.sessionAccountId,
      expectedPhone: identity.phoneE164,
      epoch: identity.epoch,
      priority: accountId === live || accountId === focused,
      legacyCursor: legacy && legacy > 0 ? legacy : undefined,
    };
  });
}

export function createBaileysStreamCursorStore(deps: {
  streamEnabled: boolean;
  isCancelled: () => boolean;
  getSessionEpoch: (accountId: string) => number;
}) {
  const confirmedCursorByAccount = new Map<string, number>();

  const readSavedCursor = (accountId: string): number =>
    deps.streamEnabled
      ? confirmedCursorByAccount.get(accountId) ?? 0
      : readLegacySessionCursor(accountId);

  const clearAccount = (accountId: string): void => {
    confirmedCursorByAccount.delete(accountId);
    if (!deps.streamEnabled) writeLegacySessionCursor(accountId, 0);
  };

  // Only advance confirmedCursorByAccount after Rust confirms the durable cursor in SQLite.
  const commitDurableCursor = async (
    accountId: string,
    epoch: number,
    cursor: number
  ): Promise<number | void> => {
    if (!deps.streamEnabled) {
      writeLegacySessionCursor(accountId, cursor);
      return undefined;
    }
    if (cursor <= 0) {
      confirmedCursorByAccount.delete(accountId);
      return 0;
    }
    const saved = await acknowledgeBaileysStreamCursor(accountId, epoch, cursor);
    if (!deps.isCancelled() && epoch === deps.getSessionEpoch(accountId)) {
      confirmedCursorByAccount.set(accountId, saved);
      if (saved >= cursor) writeLegacySessionCursor(accountId, 0);
    }
    return saved;
  };

  const commitEphemeralCursor = (accountId: string, epoch: number, cursor: number): void => {
    if (!deps.streamEnabled) {
      writeLegacySessionCursor(accountId, cursor);
      return;
    }
    if ((confirmedCursorByAccount.get(accountId) ?? 0) >= cursor) return;
    void acknowledgeBaileysStreamCursor(accountId, epoch, cursor)
      .then((saved) => {
        if (!deps.isCancelled() && epoch === deps.getSessionEpoch(accountId)) {
          confirmedCursorByAccount.set(accountId, saved);
        }
      })
      .catch(() => undefined);
  };

  return {
    readSavedCursor,
    clearAccount,
    hasConfirmed: (accountId: string) => confirmedCursorByAccount.has(accountId),
    commitDurableCursor,
    commitEphemeralCursor,
  };
}
