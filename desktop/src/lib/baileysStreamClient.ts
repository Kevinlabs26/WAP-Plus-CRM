// Tauri IPC client and event subscription helpers for the Rust Baileys background stream.

import { bridgeInvoke, isTauri } from "@/lib/bridge";
import {
  getBaileysSessionEpoch,
  observeBaileysSessionStatus,
  resolveBaileysSessionIdentity,
  type BaileysSessionStatusLike,
} from "@/lib/baileysSessionObserver";

export const BAILEYS_STREAM_EVENT_STATUS = "baileys://status";
export const BAILEYS_STREAM_EVENT_EVENTS = "baileys://events";
export const BAILEYS_STREAM_EVENT_ERROR = "baileys://error";

export interface StreamAccountSpec {
  accountId: string;
  sessionAccountId: string;
  expectedPhone?: string;
  epoch: number;
  priority: boolean;
  legacyCursor?: number;
}

export interface BaileysStreamStatusEvent {
  accountId: string;
  sessionAccountId: string;
  epoch: number;
  status: BaileysSessionStatusLike & Record<string, unknown>;
}

export interface BaileysStreamEventsEvent {
  accountId: string;
  sessionAccountId: string;
  epoch: number;
  response: {
    cursor?: number;
    events?: Array<Record<string, unknown>>;
    realtimeEvents?: Array<Record<string, unknown>>;
    recentEvents?: Array<Record<string, unknown>>;
    realtimeCursor?: number;
    gap?: { after: number; from: number; to: number; count: number };
  };
}

export interface BaileysStreamErrorEvent {
  accountId: string;
  sessionAccountId: string;
  epoch: number;
  status?: number;
  message: string;
}

export function isBaileysStreamEnabled(): boolean {
  if (!isTauri()) return false;
  try {
    return localStorage.getItem("wap.baileys.disableStream") !== "1";
  } catch {
    return true;
  }
}

export function getBaileysStreamIdentity(accountId: string) {
  const identity = resolveBaileysSessionIdentity(accountId);
  return {
    accountId,
    sessionAccountId: identity.sessionAccountId,
    phoneE164: identity.phoneE164,
    epoch: getBaileysSessionEpoch(accountId),
  };
}

export function observePushedBaileysStatus<T extends BaileysSessionStatusLike>(
  accountId: string,
  status: T
): T {
  return observeBaileysSessionStatus(accountId, status);
}

export async function configureBaileysStream(
  accounts: StreamAccountSpec[],
  reattach = false
): Promise<void> {
  if (!isBaileysStreamEnabled()) return;
  await bridgeInvoke("baileys_stream_configure", { accounts, reattach });
}

export async function acknowledgeBaileysStreamCursor(
  accountId: string,
  epoch: number,
  cursor: number
): Promise<number> {
  if (!isBaileysStreamEnabled()) return cursor;
  const saved = await bridgeInvoke<number>("baileys_stream_ack", {
    accountId,
    epoch,
    cursor,
  });
  return typeof saved === "number" ? saved : cursor;
}

export async function refreshBaileysStream(accountId?: string): Promise<void> {
  if (!isBaileysStreamEnabled()) return;
  await bridgeInvoke("baileys_stream_refresh", { accountId: accountId ?? null });
}

export async function resetBaileysStreamCursor(
  accountId: string,
  epoch: number
): Promise<void> {
  if (!isBaileysStreamEnabled()) return;
  await bridgeInvoke("baileys_stream_reset_cursor", { accountId, epoch });
}

export async function subscribeBaileysStream(handlers: {
  onStatus: (event: BaileysStreamStatusEvent) => void;
  onEvents: (event: BaileysStreamEventsEvent) => void;
  onError: (event: BaileysStreamErrorEvent) => void;
}): Promise<() => void> {
  const { listen } = await import("@tauri-apps/api/event");
  const unlistenStatus = await listen<BaileysStreamStatusEvent>(
    BAILEYS_STREAM_EVENT_STATUS,
    (ev) => handlers.onStatus(ev.payload)
  );
  const unlistenEvents = await listen<BaileysStreamEventsEvent>(
    BAILEYS_STREAM_EVENT_EVENTS,
    (ev) => handlers.onEvents(ev.payload)
  );
  const unlistenError = await listen<BaileysStreamErrorEvent>(
    BAILEYS_STREAM_EVENT_ERROR,
    (ev) => handlers.onError(ev.payload)
  );
  return () => {
    unlistenStatus();
    unlistenEvents();
    unlistenError();
  };
}
