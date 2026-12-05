// Multi-account Baileys watcher: subscribes to Rust push streams in Tauri or legacy poller otherwise.

import { useEffect, useRef } from "react";
import { baileysSessionEpoch } from "@/lib/baileys";
import {
  acknowledgeBaileysStreamCursor,
  configureBaileysStream,
  getBaileysStreamIdentity,
  isBaileysStreamEnabled,
  observePushedBaileysStatus,
  refreshBaileysStream,
  subscribeBaileysStream,
  type StreamAccountSpec,
} from "@/lib/baileysStreamClient";
import { useI18n } from "@/i18n";
import { useAppStore } from "@/store/appStore";
import {
  createBaileysIngestScheduler,
  readLegacySessionCursor,
  writeLegacySessionCursor,
} from "./baileysIngestScheduler";
import { startBaileysLegacyPoller } from "./baileysLegacyPoller";
import {
  createBaileysStatusCoordinator,
  createEmptyAccountRuntime,
  LABELS_REFRESH_MS,
  resolveFocusedAccountId,
  resolveLiveAccountId,
  resolvePolledAccountIds,
  type AccountRuntimeTracker,
  type EventsResultLike,
  type StatusPayloadLike,
} from "./baileysStatusSync";

const FAIL_DEMOTE_AFTER = 3;

function buildStreamSpecs(
  confirmedCursorByAccount: ReadonlyMap<string, number>
): StreamAccountSpec[] {
  const ids = resolvePolledAccountIds();
  const live = resolveLiveAccountId();
  const focused = resolveFocusedAccountId();
  return ids.map((accountId) => {
    const identity = getBaileysStreamIdentity(accountId);
    const legacy = confirmedCursorByAccount.has(accountId)
      ? undefined
      : readLegacySessionCursor(accountId);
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

export function BaileysWatcher() {
  const { t } = useI18n();
  const translateRef = useRef(t);
  translateRef.current = t;
  const enabled = useAppStore((state) => state.settings.sendChannel !== "android_bridge");
  const ingest = useAppStore((state) => state.ingestBridgeEvents);
  const pushToast = useAppStore((state) => state.pushToast);
  const setBaileysUi = useAppStore((state) => state.setBaileysUi);
  const setBaileysLoginOpen = useAppStore((state) => state.setBaileysLoginOpen);
  const syncWhatsAppLabels = useAppStore((state) => state.syncWhatsAppLabels);

  const byAccount = useRef(new Map<string, AccountRuntimeTracker>());
  const toastedFail = useRef(false);

  useEffect(() => {
    if (!enabled) return;

    let cancelled = false;
    const streamEnabled = isBaileysStreamEnabled();
    const confirmedCursorByAccount = new Map<string, number>();

    let scheduler: ReturnType<typeof createBaileysIngestScheduler>;
    const rt = (accountId: string): AccountRuntimeTracker => {
      let tracker = byAccount.current.get(accountId);
      const epoch = baileysSessionEpoch(accountId);
      if (tracker && tracker.sessionEpoch !== epoch) {
        tracker = undefined;
        scheduler.clearAccountSession(accountId);
        if (!streamEnabled) writeLegacySessionCursor(accountId, 0);
      }
      if (!tracker) {
        tracker = createEmptyAccountRuntime();
        tracker.sessionEpoch = epoch;
        tracker.cursor = streamEnabled
          ? confirmedCursorByAccount.get(accountId) ?? 0
          : readLegacySessionCursor(accountId);
        byAccount.current.set(accountId, tracker);
      }
      return tracker;
    };

    scheduler = createBaileysIngestScheduler({
      ingest,
      pushToast,
      getSessionEpoch: baileysSessionEpoch,
      readSavedCursor: (accountId) =>
        streamEnabled
          ? confirmedCursorByAccount.get(accountId) ?? 0
          : readLegacySessionCursor(accountId),
      commitSavedCursor: (accountId, epoch, cursor) => {
        if (!streamEnabled) {
          writeLegacySessionCursor(accountId, cursor);
          return;
        }
        confirmedCursorByAccount.set(accountId, cursor);
        if (cursor > 0) writeLegacySessionCursor(accountId, 0);
        return acknowledgeBaileysStreamCursor(accountId, epoch, cursor).then((saved) => {
          confirmedCursorByAccount.set(accountId, Math.max(confirmedCursorByAccount.get(accountId) || 0, saved));
        });
      },
      onHistoryComplete: () => pushToast(translateRef.current("runtime.historySyncComplete"), "success"),
    });

    const coordinator = createBaileysStatusCoordinator({
      isCancelled: () => cancelled,
      translate: (key) => translateRef.current(key),
      pushToast,
      setBaileysUi,
      setBaileysLoginOpen,
      syncWhatsAppLabels,
      queueEvents: scheduler.queueEvents,
      queueIngestBatch: scheduler.queueIngestBatch,
      markPendingCursor: scheduler.markPendingCursor,
      hasPendingCursor: scheduler.hasPendingCursor,
      markHistoryComplete: scheduler.markHistoryComplete,
      commitEphemeralCursor: (accountId, epoch, cursor) => {
        if (!streamEnabled) {
          writeLegacySessionCursor(accountId, cursor);
          return;
        }
        if ((confirmedCursorByAccount.get(accountId) ?? 0) >= cursor) return;
        confirmedCursorByAccount.set(accountId, cursor);
        void acknowledgeBaileysStreamCursor(accountId, epoch, cursor).catch(() => undefined);
      },
    });

    if (import.meta.env?.DEV) {
      Object.assign(window, {
        __wapInspectSync: () => ({
          ...scheduler.getDebugInfo(),
          streamEnabled,
          accounts: [...byAccount.current].map(([id, tracker]) => ({
            id,
            cursor: tracker.cursor,
            saved: streamEnabled ? confirmedCursorByAccount.get(id) ?? 0 : readLegacySessionCursor(id),
          })),
        }),
      });
    }

    if (!streamEnabled) {
      const stopPoller = startBaileysLegacyPoller({
        getRuntime: rt,
        hasPendingCursor: scheduler.hasPendingCursor,
        applyAccountStatus: coordinator.applyAccountStatus,
        handleIncomingEventsBatch: coordinator.handleIncomingEventsBatch,
        runAutoSync: coordinator.runAutoSync,
        runLabelsSync: coordinator.runLabelsSync,
        setBaileysUi,
        pushToast,
        translate: (key) => translateRef.current(key),
      });
      return () => {
        cancelled = true;
        stopPoller();
        scheduler.dispose();
        coordinator.dispose();
        byAccount.current.clear();
      };
    }

    let lastConfigSignature = "";
    let initialConfigurePending = true;
    let unlistenStream: (() => void) | null = null;
    const syncStreamConfiguration = () => {
      if (cancelled || !useAppStore.getState().uiReady) return;
      const specs = buildStreamSpecs(confirmedCursorByAccount);
      const signature = JSON.stringify(specs.map(({ legacyCursor: _omit, ...rest }) => rest));
      if (signature === lastConfigSignature && !initialConfigurePending) return;
      const shouldReattach = initialConfigurePending;
      initialConfigurePending = false;
      lastConfigSignature = signature;
      void configureBaileysStream(specs, shouldReattach).catch((err) => {
        if (!cancelled) {
          pushToast(err instanceof Error ? err.message : String(err), "error");
        }
      });
    };

    void subscribeBaileysStream({
      onStatus: (pushed) => {
        if (cancelled || pushed.epoch !== baileysSessionEpoch(pushed.accountId)) return;
        const tracker = rt(pushed.accountId);
        try {
          observePushedBaileysStatus(pushed.accountId, pushed.status);
        } catch (error) {
          syncStreamConfiguration();
          if (pushed.accountId === resolveLiveAccountId()) {
            pushToast(error instanceof Error ? error.message : String(error), "error");
          }
          return;
        }
        tracker.failStreak = 0;
        const isLive = pushed.accountId === resolveLiveAccountId();
        if (isLive) toastedFail.current = false;
        const applied = coordinator.applyAccountStatus(
          tracker,
          pushed.accountId,
          pushed.status as StatusPayloadLike
        );
        if (applied.connected && !tracker.prevConnected) {
          void coordinator.runAutoSync(tracker, pushed.accountId, applied.userName);
        }
        if (applied.connected && isLive && Date.now() - tracker.lastLabelsAt > LABELS_REFRESH_MS) {
          void coordinator.runLabelsSync(tracker, pushed.accountId);
        }
        tracker.prevConnected = applied.connected;
      },
      onEvents: (pushed) => {
        if (cancelled || pushed.epoch !== baileysSessionEpoch(pushed.accountId)) return;
        const tracker = rt(pushed.accountId);
        const slot = (useAppStore.getState().settings.waAccounts || []).find(
          (a) => a.id === pushed.accountId
        );
        const userName = slot?.userName || null;
        coordinator.handleIncomingEventsBatch(
          tracker,
          pushed.accountId,
          pushed.response as EventsResultLike,
          userName
        );
      },
      onError: (pushed) => {
        if (cancelled || pushed.epoch !== baileysSessionEpoch(pushed.accountId)) return;
        const tracker = rt(pushed.accountId);
        tracker.failStreak += 1;
        const isLive = pushed.accountId === resolveLiveAccountId();
        if (pushed.status === 409 || tracker.failStreak >= FAIL_DEMOTE_AFTER) {
          tracker.prevConnected = false;
          if (isLive && Date.now() - tracker.lastConfirmedConnectedAt > 15_000) {
            setBaileysUi({ connection: "error", hasQr: false });
          }
        }
        if (
          !toastedFail.current &&
          isLive &&
          (pushed.status === 409 || useAppStore.getState().baileysLoginOpen)
        ) {
          toastedFail.current = true;
          pushToast(
            pushed.message.includes("Failed to fetch") || pushed.message.includes("无法连接")
              ? translateRef.current("runtime.baileysNotReady")
              : pushed.message.slice(0, 120),
            "error"
          );
        }
      },
    }).then((unlisten) => {
      if (cancelled) unlisten();
      else {
        unlistenStream = unlisten;
        syncStreamConfiguration();
      }
    });

    const unsubscribeStore = useAppStore.subscribe(() => syncStreamConfiguration());
    const onRefresh = () => {
      syncStreamConfiguration();
      void refreshBaileysStream().catch(() => undefined);
    };
    const onVisible = () => {
      if (!document.hidden) onRefresh();
    };
    window.addEventListener("wap:refresh-account-status", onRefresh);
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      cancelled = true;
      unsubscribeStore();
      unlistenStream?.();
      window.removeEventListener("wap:refresh-account-status", onRefresh);
      document.removeEventListener("visibilitychange", onVisible);
      scheduler.dispose();
      coordinator.dispose();
      byAccount.current.clear();
    };
  }, [enabled, ingest, pushToast, setBaileysUi, setBaileysLoginOpen, syncWhatsAppLabels]);

  return null;
}
