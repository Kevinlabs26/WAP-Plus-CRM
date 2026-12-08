// Account selection, snapshot sync, labels sync, and self-avatar refresh helpers.

import {
  baileysFetchAvatar,
  baileysLabels,
  baileysSessionEpoch,
  baileysSync,
} from "@/lib/baileys";
import { extractAccountHumanName } from "@/lib/accountLabels";
import type { BridgeEvent } from "@/lib/bridge";
import { useAppStore } from "@/store/appStore";
import type { AppState } from "@/store/types";

export const LABELS_REFRESH_MS = 300_000;

export type AccountRuntimeTracker = {
  sessionEpoch: number;
  cursor: number;
  realtimeCursor: number;
  prevConnected: boolean;
  syncing: boolean;
  lastEventAt: number;
  lastCatchupAt: number;
  catchupComplete: boolean;
  failStreak: number;
  lastConfirmedConnectedAt: number;
  labelsSyncing: boolean;
  lastLabelsAt: number;
  lastSelfAvatarAt: number;
  selfAvatarInFlight: boolean;
  pollInFlight: boolean;
  lastPollAt: number;
  slowUntil: number;
};

export interface StatusPayloadLike {
  connection: string;
  user?: {
    name?: string;
    notify?: string;
    verifiedName?: string;
    id?: string;
  } | null;
  qrDataUrl?: string;
  hasQr?: boolean;
  signedIn?: boolean;
  syncStorage?: { warning?: string; warningCode?: string; blocked?: boolean };
}

export interface EventsResultLike {
  cursor?: number;
  events?: Array<Record<string, unknown>>;
  realtimeEvents?: Array<Record<string, unknown>>;
  recentEvents?: Array<Record<string, unknown>>;
  realtimeCursor?: number;
  gap?: { after: number; from: number; to: number; count: number };
}

export function createEmptyAccountRuntime(): AccountRuntimeTracker {
  return {
    sessionEpoch: 0,
    cursor: 0,
    realtimeCursor: 0,
    prevConnected: false,
    syncing: false,
    lastEventAt: Date.now(),
    lastCatchupAt: 0,
    catchupComplete: false,
    failStreak: 0,
    lastConfirmedConnectedAt: 0,
    labelsSyncing: false,
    lastLabelsAt: 0,
    lastSelfAvatarAt: 0,
    selfAvatarInFlight: false,
    pollInFlight: false,
    lastPollAt: 0,
    slowUntil: 0,
  };
}

export function resolveLiveAccountId(): string {
  const settings = useAppStore.getState().settings;
  return settings.liveBaileysAccountId || settings.activeAccountId || "wa-default";
}

export function resolveFocusedAccountId(): string {
  const state = useAppStore.getState();
  const chat = state.chats.find((c) => c.id === state.selectedChatId);
  const contact = state.contacts.find((c) => c.id === state.selectedContactId);
  return chat?.accountId || contact?.accountId || contact?.boundPhoneId || "";
}

export function resolvePolledAccountIds(): string[] {
  const settings = useAppStore.getState().settings;
  const ids = new Set<string>();
  const live = settings.liveBaileysAccountId || settings.activeAccountId || "";
  if (live) ids.add(live);
  for (const account of settings.waAccounts || []) {
    if (
      account.id === live ||
      account.status === "connected" ||
      account.status === "connecting" ||
      account.status === "qr" ||
      !!account.phoneE164 ||
      !!account.historyPhoneE164 ||
      !!account.sessionAccountId ||
      !!(account.userName && account.userName.trim())
    ) {
      ids.add(account.id);
    }
  }
  if (!ids.size && (settings.waAccounts || []).length) {
    ids.add(settings.waAccounts![0]!.id);
  }
  return [...ids];
}

export function extractStatusLabels(status: StatusPayloadLike) {
  const statusPhoneE164 =
    typeof status.user?.id === "string"
      ? (() => {
          const digits = status.user.id.split("@")[0]?.split(":")[0] || "";
          return /^\d{7,15}$/u.test(digits) ? `+${digits}` : "";
        })()
      : "";
  const statusHumanName =
    extractAccountHumanName(status.user?.name) ||
    extractAccountHumanName(status.user?.notify) ||
    extractAccountHumanName(status.user?.verifiedName) ||
    "";
  return { statusPhoneE164, statusHumanName };
}

export function mapRawConnectionStatus(
  raw: string,
  needScan: boolean,
  prevStatus: string | undefined
): string {
  if (raw === "connected") return "connected";
  if (needScan) return raw === "qr" ? "qr" : "disconnected";
  if (raw === "reconnecting" || raw === "starting") return "connecting";
  if (raw === "close") {
    return prevStatus === "connected" || prevStatus === "connecting" ? "connecting" : (prevStatus || "disconnected");
  }
  return raw === "error" ? "error" : (prevStatus || raw);
}

export function tagAccountEvent<T extends Record<string, unknown>>(ev: T, accountId: string): T {
  const payload =
    ev.payload && typeof ev.payload === "object"
      ? { ...(ev.payload as object), accountId }
      : { accountId };
  return {
    ...ev,
    deviceId: accountId,
    accountId,
    sessionEpoch: baileysSessionEpoch(accountId),
    payload,
  } as T;
}

export function buildSnapshotSyncEvents(
  accountId: string,
  result: { contacts?: unknown[]; messages?: unknown[]; deletionEvents?: BridgeEvent[] },
  source: string
): BridgeEvent[] {
  const stampItems = (items: unknown[]) =>
    (items || []).map((item) =>
      item && typeof item === "object" ? { ...(item as object), accountId } : item
    );
  return [
    tagAccountEvent(
      {
        type: "contacts.sync",
        deviceId: accountId,
        payload: { items: stampItems(result.contacts ?? []), source },
      },
      accountId
    ),
    tagAccountEvent(
      {
        type: "messages.sync",
        deviceId: accountId,
        payload: { items: stampItems(result.messages ?? []), source, live: false },
      },
      accountId
    ),
    ...(result.deletionEvents || []).map((event) =>
      tagAccountEvent(event as unknown as Record<string, unknown>, accountId)
    ),
  ] as BridgeEvent[];
}

export async function triggerAccountAutoSync(
  runtime: AccountRuntimeTracker,
  accountId: string,
  userLabel: string | null,
  deps: { isCancelled: () => boolean; queueIngestBatch: (events: BridgeEvent[], realtime?: boolean) => void; pushToast: (message: string, tone?: "info" | "success" | "error") => void; setBaileysLoginOpen: (open: boolean) => void },
  opts?: { quiet?: boolean }
) {
  if (runtime.syncing || deps.isCancelled()) return;
  runtime.syncing = true;
  runtime.catchupComplete = false;
  runtime.lastCatchupAt = Date.now();
  const epoch = baileysSessionEpoch(accountId);
  try {
    await new Promise((resolve) => window.setTimeout(resolve, opts?.quiet ? 400 : 1500));
    if (deps.isCancelled() || epoch !== baileysSessionEpoch(accountId)) return;
    const syncResult = await baileysSync(accountId);
    if (deps.isCancelled() || epoch !== baileysSessionEpoch(accountId)) return;
    runtime.lastCatchupAt = Date.now();
    runtime.catchupComplete = true;
    const contactCount = syncResult.contacts?.length ?? 0;
    const messageCount = syncResult.messages?.length ?? 0;
    if (contactCount > 0 || messageCount > 0 || syncResult.deletionEvents?.length) {
      deps.queueIngestBatch(buildSnapshotSyncEvents(accountId, syncResult, "snapshot"));
      runtime.lastEventAt = Date.now();
      if (!opts?.quiet) {
        deps.pushToast(
          `已连接${userLabel ? ` · ${userLabel}` : ""}，同步 ${contactCount} 联系人 / ${messageCount} 消息`,
          "success"
        );
      }
    } else if (!opts?.quiet) {
      deps.pushToast(`已连接${userLabel ? ` · ${userLabel}` : ""}，正在拉取历史会话…`, "info");
    }
    if (accountId === resolveLiveAccountId() && useAppStore.getState().baileysLoginOpen) {
      deps.setBaileysLoginOpen(false);
    }
  } catch (error) {
    if (!deps.isCancelled() && !opts?.quiet) {
      const message = error instanceof Error ? error.message : String(error);
      deps.pushToast(`已连接，但自动同步失败：${message.slice(0, 80)}。可在侧栏手动同步。`, "error");
    }
  } finally {
    runtime.syncing = false;
  }
}

export async function triggerAccountLabelsSync(
  runtime: AccountRuntimeTracker,
  accountId: string,
  deps: { isCancelled: () => boolean; syncWhatsAppLabels: AppState["syncWhatsAppLabels"] }
) {
  if (runtime.labelsSyncing || deps.isCancelled()) return;
  runtime.labelsSyncing = true;
  try {
    const labelResult = await baileysLabels(accountId);
    if (!deps.isCancelled() && accountId === resolveLiveAccountId()) {
      deps.syncWhatsAppLabels(labelResult.labels || [], labelResult.chatLabelIds || {}, accountId);
      runtime.lastLabelsAt = Date.now();
    }
  } catch {
    /* Business labels are optional */
  } finally {
    runtime.labelsSyncing = false;
  }
}

export function refreshSelfAvatarIfNeeded(
  runtime: AccountRuntimeTracker,
  accountId: string,
  epoch: number,
  status: StatusPayloadLike,
  nextPhoneE164: string | undefined,
  nextAvatar: string | undefined,
  identityChanged: boolean,
  isCancelled: () => boolean,
  scheduleAccountsPersist: () => void
) {
  const now = Date.now();
  const state = useAppStore.getState();
  const interval = !nextAvatar || state.activeNav === "phones" ? 45_000 : 300_000;
  if (runtime.selfAvatarInFlight) return;
  if (runtime.lastSelfAvatarAt && !identityChanged && now - runtime.lastSelfAvatarAt < interval) return;
  runtime.lastSelfAvatarAt = now;
  runtime.selfAvatarInFlight = true;
  const bare = typeof status.user?.id === "string" ? status.user.id.replace(/:\d+@/, "@") : undefined;
  void baileysFetchAvatar({ jid: bare || status.user?.id, self: true, quality: "preview", force: true, accountId })
    .then((avatarRes) => {
      const url = avatarRes?.avatarUrl || avatarRes?.avatarFullUrl || "";
      if (!url || !String(url).startsWith("data:")) return;
      const cur = useAppStore.getState();
      const list = cur.settings.waAccounts || [];
      const at = list.findIndex((a) => a.id === accountId);
      if (isCancelled() || epoch !== baileysSessionEpoch(accountId) || at < 0 || list[at]?.status !== "connected" || list[at]?.phoneE164 !== nextPhoneE164 || list[at]?.avatarUrl === url) return;
      const patched = list.map((a, idx) => (idx === at ? { ...a, avatarUrl: url, phoneE164: nextPhoneE164, updatedAt: new Date().toISOString() } : a));
      useAppStore.setState({ settings: { ...cur.settings, waAccounts: patched } });
      scheduleAccountsPersist();
    })
    .catch(() => undefined)
    .finally(() => {
      runtime.selfAvatarInFlight = false;
    });
}
