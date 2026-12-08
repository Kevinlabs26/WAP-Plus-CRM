// Coordinator projecting Baileys status updates and incoming event batches into store state.

import type { TranslationKey } from "@/i18n";
import { baileysSessionEpoch } from "@/lib/baileys";
import { resolveAccountIdentity } from "@/lib/accountIdentity";
import { notifyGroupJoinRequests } from "@/lib/groupJoinNotify";
import type { BridgeEvent } from "@/lib/bridge";
import { useAppStore } from "@/store/appStore";
import type { AppState } from "@/store/types";
import { persist } from "@/store/persist";
import { hasDurableEvents } from "./baileysIngestScheduler";
import {
  extractStatusLabels,
  mapRawConnectionStatus,
  refreshSelfAvatarIfNeeded,
  resolveLiveAccountId,
  tagAccountEvent,
  triggerAccountAutoSync,
  triggerAccountLabelsSync,
  type AccountRuntimeTracker,
  type EventsResultLike,
  type StatusPayloadLike,
} from "./baileysAccountSyncHelpers";

export {
  LABELS_REFRESH_MS,
  createEmptyAccountRuntime,
  resolveFocusedAccountId,
  resolveLiveAccountId,
  resolvePolledAccountIds,
  type AccountRuntimeTracker,
  type EventsResultLike,
  type StatusPayloadLike,
} from "./baileysAccountSyncHelpers";

export function createBaileysStatusCoordinator(deps: {
  isCancelled: () => boolean;
  translate: (key: TranslationKey) => string;
  pushToast: (message: string, tone?: "info" | "success" | "error") => void;
  setBaileysUi: (patch: { connection: string; userName?: string | null; hasQr: boolean }) => void;
  setBaileysLoginOpen: (open: boolean) => void;
  syncWhatsAppLabels: AppState["syncWhatsAppLabels"];
  queueEvents: (events: BridgeEvent[]) => void;
  queueIngestBatch: (events: BridgeEvent[], realtime?: boolean) => void;
  markPendingCursor: (accountId: string, cursor: number) => void;
  hasPendingCursor: (accountId: string) => boolean;
  markHistoryComplete: (accountId: string, seq: number) => void;
  commitEphemeralCursor: (accountId: string, epoch: number, cursor: number) => void;
}) {
  let accountsPersistTimer: ReturnType<typeof setTimeout> | null = null;
  const storageWarningByAccount = new Map<string, string>();

  const scheduleAccountsPersist = () => {
    if (accountsPersistTimer) clearTimeout(accountsPersistTimer);
    accountsPersistTimer = setTimeout(() => {
      accountsPersistTimer = null;
      const state = useAppStore.getState();
      if (!state.hydrated) return;
      persist(() => useAppStore.getState());
    }, 18_000);
  };

  const runAutoSync = (
    runtime: AccountRuntimeTracker,
    accountId: string,
    userLabel: string | null,
    opts?: { quiet?: boolean }
  ) =>
    triggerAccountAutoSync(
      runtime,
      accountId,
      userLabel,
      {
        isCancelled: deps.isCancelled,
        queueIngestBatch: deps.queueIngestBatch,
        pushToast: deps.pushToast,
        setBaileysLoginOpen: deps.setBaileysLoginOpen,
      },
      opts
    );

  const runLabelsSync = (runtime: AccountRuntimeTracker, accountId: string) =>
    triggerAccountLabelsSync(runtime, accountId, {
      isCancelled: deps.isCancelled,
      syncWhatsAppLabels: deps.syncWhatsAppLabels,
    });

  const projectAccountSlot = (
    runtime: AccountRuntimeTracker,
    accountId: string,
    epoch: number,
    status: StatusPayloadLike,
    raw: string,
    needScan: boolean,
    connectedNow: boolean
  ) => {
    try {
      const state = useAppStore.getState();
      const accounts = state.settings.waAccounts || [];
      const idx = accounts.findIndex((a) => a.id === accountId);
      if (idx < 0) return;
      const prev = accounts[idx]!;
      const nextStatus = mapRawConnectionStatus(raw, needScan, prev.status);
      const identity = resolveAccountIdentity(prev, {
        connection: raw as Parameters<typeof resolveAccountIdentity>[1]["connection"],
        user: status.user,
      });
      const nextWarning = status.syncStorage?.warning || undefined;
      if (
        prev.status !== nextStatus ||
        prev.userName !== identity.userName ||
        prev.phoneE164 !== identity.phoneE164 ||
        prev.avatarUrl !== identity.avatarUrl ||
        prev.syncStorageWarning !== nextWarning
      ) {
        const next = accounts.map((a, i) =>
          i === idx
            ? {
                ...a,
                status: nextStatus as typeof a.status,
                userName: identity.userName,
                phoneE164: identity.phoneE164,
                avatarUrl: identity.avatarUrl,
                syncStorageWarning: nextWarning,
                updatedAt: new Date().toISOString(),
              }
            : a
        );
        useAppStore.setState({ settings: { ...state.settings, waAccounts: next } });
        if (["connected", "disconnected", "qr", "error"].includes(nextStatus)) {
          scheduleAccountsPersist();
        }
      }
      if (connectedNow && !needScan) {
        refreshSelfAvatarIfNeeded(
          runtime,
          accountId,
          epoch,
          status,
          identity.phoneE164,
          identity.avatarUrl,
          identity.changed,
          deps.isCancelled,
          scheduleAccountsPersist
        );
      }
    } catch {
      /* ignore store projection errors */
    }
  };

  const applyAccountStatus = (
    runtime: AccountRuntimeTracker,
    accountId: string,
    status: StatusPayloadLike
  ): { connected: boolean; storageBacklog: boolean; userName: string | null } => {
    const raw = status.connection;
    const epoch = baileysSessionEpoch(accountId);
    const syncStorage = status.syncStorage;
    const warning = syncStorage?.warning || "";
    const warningCode = syncStorage?.warningCode || warning;
    if (warning && storageWarningByAccount.get(accountId) !== warningCode) {
      deps.pushToast(`${accountId}：${warning}`, "error");
    }
    if (warning) storageWarningByAccount.set(accountId, warningCode);
    else storageWarningByAccount.delete(accountId);

    const { statusPhoneE164, statusHumanName } = extractStatusLabels(status);
    const needScan = raw === "qr" || raw === "logged_out" || raw === "error";
    const connectedNow = raw === "connected";
    if (connectedNow) runtime.lastConfirmedConnectedAt = Date.now();

    projectAccountSlot(runtime, accountId, epoch, status, raw, needScan, connectedNow);

    const uiLabel = statusHumanName || statusPhoneE164 || null;
    if (accountId === resolveLiveAccountId()) {
      const ui = useAppStore.getState().baileysUi;
      const patchUi = (connection: string, name: string | null, hasQr: boolean) => {
        if (ui.connection === connection && ui.userName === name && ui.hasQr === hasQr) return;
        deps.setBaileysUi({ connection, userName: name, hasQr });
      };
      if (raw === "connected") patchUi("connected", uiLabel, false);
      else if (raw === "reconnecting" || raw === "starting" || raw === "close") {
        patchUi("reconnecting", uiLabel, false);
      } else {
        patchUi(needScan ? raw : raw === "error" ? "error" : raw, uiLabel, Boolean(status.hasQr ?? status.qrDataUrl) && needScan);
      }
    }
    return {
      connected: connectedNow,
      storageBacklog: syncStorage?.blocked === true,
      userName: uiLabel || status.user?.id || null,
    };
  };

  const handleIncomingEventsBatch = (
    runtime: AccountRuntimeTracker,
    accountId: string,
    result: EventsResultLike,
    userName: string | null
  ): number => {
    const events = Array.isArray(result.events) ? result.events : [];
    const epoch = baileysSessionEpoch(accountId);
    let eventCount = 0;
    if (typeof result.cursor === "number") {
      runtime.cursor = result.cursor < runtime.cursor && events.length === 0 ? 0 : result.cursor;
      if (events.length && hasDurableEvents(events as unknown as BridgeEvent[])) {
        deps.markPendingCursor(accountId, runtime.cursor);
      } else if (!deps.hasPendingCursor(accountId)) {
        deps.commitEphemeralCursor(accountId, epoch, runtime.cursor);
      }
    }

    if (events.length) {
      eventCount = events.length;
      const tagged = events.map((ev) => tagAccountEvent(ev, accountId));
      const stSettings = useAppStore.getState().settings;
      if (stSettings.desktopNotifyEnabled !== false && stSettings.notifyGroupJoinEnabled !== false) {
        notifyGroupJoinRequests(tagged as { type?: string; payload?: Record<string, unknown>; deviceId?: string }[], {
          pushToast: deps.pushToast,
          openGroup: (groupJid) => {
            const st = useAppStore.getState();
            const chat = st.chats.find(
              (c) =>
                c.isGroup &&
                (c.id.includes(encodeURIComponent(groupJid)) ||
                  c.id.includes(groupJid) ||
                  String(c.contactId || "").includes(groupJid))
            );
            if (chat) st.setSelectedChat(chat.id);
          },
        });
      }
      for (const ev of tagged) {
        if ((ev as { type?: string }).type === "history.sync_status") {
          const syncState = String(((ev as { payload?: { status?: string } }).payload || {}).status || "");
          if (syncState === "complete") {
            deps.markHistoryComplete(accountId, typeof ev.seq === "number" ? ev.seq : (result.cursor ?? runtime.cursor));
          } else if (syncState === "paused") {
            deps.pushToast(deps.translate("runtime.historySyncPaused"), "info");
          }
        }
      }
      deps.queueEvents(tagged as unknown as BridgeEvent[]);
      runtime.lastEventAt = Date.now();
    }

    if (result.realtimeEvents?.length) {
      deps.queueIngestBatch(result.realtimeEvents.map((e) => tagAccountEvent(e, accountId)) as unknown as BridgeEvent[], true);
      eventCount += result.realtimeEvents.length;
      runtime.lastEventAt = Date.now();
    }
    if (typeof result.realtimeCursor === "number") runtime.realtimeCursor = result.realtimeCursor;
    if (result.recentEvents?.length) {
      deps.queueIngestBatch(result.recentEvents.map((e) => tagAccountEvent(e, accountId)) as unknown as BridgeEvent[], true);
      eventCount += result.recentEvents.length;
    }
    if (result.gap && result.gap.count > 0) {
      deps.pushToast(`Baileys 事件缓冲已溢出，缺少 ${result.gap.count} 条，正在全量同步`, "info");
      void runAutoSync(runtime, accountId, userName);
    }
    return eventCount;
  };

  return {
    applyAccountStatus,
    handleIncomingEventsBatch,
    runAutoSync,
    runLabelsSync,
    dispose() {
      if (accountsPersistTimer) {
        clearTimeout(accountsPersistTimer);
        accountsPersistTimer = null;
      }
    },
  };
}
