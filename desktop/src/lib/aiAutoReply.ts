import { autoReplyDelayRange } from "./autoReplyDelay";
import { resolveAutoReplyScope } from "./autoReplyScope";
import type { Message } from "@/types/crm";
import { useAppStore } from "@/store/appStore";
import { currentAutoReplyContext, hashAiReplyContext } from "@/lib/aiReplyContext";
import { canSendAutoReply } from "@/lib/aiSafety";
import { setAutoReplyRuntime, useAutoReplyRuntime } from "./autoReplyRuntime";
import { canContinueAutoReplyRetry, maxAutoReplyWaitMs, MUSE_AUTO_REPLY_MAX_RETRIES } from "./aiReliabilityPolicy";
import {
  activeRequests,
  canScheduleAutoReply,
  cooldownTimers,
  debounceTimers,
  inFlightChats,
  lastReplyAt,
  logAutoDecision,
  markAutoReplyReceived,
  pausedByChat,
  pendingByChat,
  retries,
  takeoverWaits,
} from "./aiAutoReplyState";
import { holdPausedReply, stopAutoReplyTask } from "./aiAutoReplyControl";
import { autoReplyInboundOnce } from "./aiAutoReplyProcessor";

export { onLiveInboundMessages, emitLiveInboundMessages } from "./aiAutoReplyState";
export { stopAutoReplies, stopAutoReplyTask, stopChatAutoReply } from "./aiAutoReplyControl";
export { sendAutoReplyText } from "./aiAutoReplyDispatch";
export { type PendingAiAutoFollowUp, canSendAiAutoFollowUp } from "./aiAutoFollowUpPolicy";
export {
  getPendingAiAutoFollowUps,
  cancelAiAutoFollowUpsForChat,
  stopAiAutoFollowUps,
  cancelInactiveAiAutoFollowUps,
  tickAiAutoFollowUps,
} from "./aiAutoFollowUp";

/** Wait before generating so a delayed reply does not expire in the send queue. */
export function scheduleAutoReplyInbound(message: Message): void {
  if (useAppStore.getState().settings.aiAutoReplyPaused) {
    holdPausedReply(message);
    return;
  }
  if (!canScheduleAutoReply(message)) return;
  if (useAppStore.getState().settings.aiTaskDismissedIds?.includes(`runtime:${message.chatId}:${message.id}`)) return;
  if (
    (activeRequests.get(message.chatId)?.sentAt || "") > message.sentAt ||
    (debounceTimers.get(message.chatId)?.message.sentAt || "") > message.sentAt
  ) {
    return;
  }
  message = markAutoReplyReceived(message);
  const takeover = takeoverWaits.get(message.chatId);
  if (takeover) {
    clearTimeout(takeover.timer);
    takeoverWaits.delete(message.chatId);
  }
  activeRequests.get(message.chatId)?.controller.abort();
  const previous = debounceTimers.get(message.chatId);
  if (previous) clearTimeout(previous.timer);
  const range = autoReplyDelayRange(useAppStore.getState().settings);
  const delay = Math.max(1200, range.min + Math.floor(Math.random() * (range.max - range.min + 1)));
  setAutoReplyRuntime(message.chatId, {
    phase: "waiting",
    inboundId: message.id,
    accountId: message.accountId,
    reason: "等待回复间隔",
    retryAt: Date.now() + delay,
  });
  debounceTimers.set(message.chatId, {
    message,
    timer: setTimeout(() => {
      debounceTimers.delete(message.chatId);
      return autoReplyInbound(message);
    }, delay),
  });
}

/** Synchronize held/active auto-replies when global pause state toggles. */
export function refreshAutoReplyPause(): void {
  const state = useAppStore.getState();
  if (state.settings.aiAutoReplyPaused || state.settings.aiAutoReplyDisabled) {
    for (const [chatId, runtime] of Object.entries(useAutoReplyRuntime.getState().byChat)) {
      if (runtime.phase === "human") continue;
      const message = state.messages.find((item) => item.id === runtime.inboundId && item.chatId === chatId);
      if (!message) continue;
      clearTimeout(debounceTimers.get(chatId)?.timer);
      debounceTimers.delete(chatId);
      clearTimeout(cooldownTimers.get(chatId));
      cooldownTimers.delete(chatId);
      clearTimeout(takeoverWaits.get(chatId)?.timer);
      takeoverWaits.delete(chatId);
      activeRequests.get(chatId)?.controller.abort();
      pendingByChat.delete(chatId);
      retries.delete(chatId);
      holdPausedReply(message);
    }
  } else {
    for (const message of pausedByChat.values()) scheduleAutoReplyInbound(message);
    pausedByChat.clear();
  }
}

/** Retry a failed automatic reply either by re-queueing existing text or regenerating safely. */
export async function retryAutoReplyTask(chatId: string, inboundId?: string, messageId?: string, regenerate = false): Promise<boolean> {
  const state = useAppStore.getState();
  const message = messageId ? state.messages.find((item) => item.id === messageId && item.chatId === chatId && item.systemKind === "ai_auto_reply") : undefined;
  if (messageId && (!message || message.deliveryUncertain || message.deliveryStatus !== "failed")) return false;
  if (message && !regenerate) {
    const key = currentAutoReplyContext(state, message);
    if (!key || !message.aiReplyContextHash || !canSendAutoReply(state.settings, state.messages, message, message.aiReplyInboundId, state)) return false;
    if ((await hashAiReplyContext(key)) !== message.aiReplyContextHash) return false;
    const fresh = useAppStore.getState();
    const current = fresh.messages.find((item) => item.id === message.id);
    if (!current || current.deliveryStatus !== "failed" || current.deliveryUncertain || currentAutoReplyContext(fresh, current) !== key || !canSendAutoReply(fresh.settings, fresh.messages, current, current.aiReplyInboundId, fresh)) {
      return false;
    }
    fresh.updateMessageDelivery(current.id, { deliveryStatus: "queued", retryCount: 0, nextAttemptAt: new Date().toISOString(), lastError: undefined });
    return true;
  }
  const thread = state.messagesByChatId?.[chatId] || state.messages.filter((item) => item.chatId === chatId);
  const latest = thread.filter((item) => item.direction === "in").at(-1);
  const targetId = inboundId || message?.aiReplyInboundId || thread.filter((item) => item.direction === "in" && message && item.sentAt <= message.sentAt).at(-1)?.id;
  if (!latest || latest.id !== targetId || !canScheduleAutoReply(latest)) return false;
  stopAutoReplyTask(chatId, targetId, messageId);
  const current = useAppStore.getState();
  current.updateSettings({ aiTaskDismissedIds: (current.settings.aiTaskDismissedIds || []).filter((key) => key !== `runtime:${chatId}:${targetId}`) });
  await autoReplyInbound(latest);
  return true;
}

/** Re-evaluate waiting manual-takeover timers after policy edits. */
export function refreshManualTakeovers(): void {
  for (const { message, timer } of [...takeoverWaits.values()]) {
    clearTimeout(timer);
    takeoverWaits.delete(message.chatId);
    void autoReplyInbound(message);
  }
}

function waitForManualTakeover(message: Message, retryAt: number, reason: string): void {
  const previous = takeoverWaits.get(message.chatId);
  if (previous) clearTimeout(previous.timer);
  takeoverWaits.set(message.chatId, {
    message,
    timer: setTimeout(() => {
      takeoverWaits.delete(message.chatId);
      void autoReplyInbound(message);
    }, Math.max(1, retryAt - Date.now())),
  });
  setAutoReplyRuntime(message.chatId, { phase: "waiting", inboundId: message.id, accountId: message.accountId, reason, retryAt });
}

/** Enqueue or execute automatic reply processing for an inbound message with bounded retries. */
export async function autoReplyInbound(m: Message): Promise<void> {
  if (!m.chatId) return;
  if (useAppStore.getState().settings.aiAutoReplyPaused) {
    holdPausedReply(m);
    return;
  }
  if (!canScheduleAutoReply(m)) {
    setAutoReplyRuntime(m.chatId, null, m.id);
    return;
  }
  if (useAppStore.getState().settings.aiTaskDismissedIds?.includes(`runtime:${m.chatId}:${m.id}`)) return;
  const active = activeRequests.get(m.chatId);
  if (active && !active.controller.signal.aborted && (active.id === m.id || active.sentAt > m.sentAt)) return;
  const pending = pendingByChat.get(m.chatId);
  if (pending && pending.sentAt > m.sentAt) return;
  m = markAutoReplyReceived(m);
  if (!pending || m.sentAt >= pending.sentAt) pendingByChat.set(m.chatId, m);
  setAutoReplyRuntime(m.chatId, { phase: "waiting", inboundId: m.id, accountId: m.accountId });
  active?.controller.abort();
  if (inFlightChats.has(m.chatId)) return;
  const timer = cooldownTimers.get(m.chatId);
  if (timer) clearTimeout(timer);
  cooldownTimers.delete(m.chatId);
  inFlightChats.add(m.chatId);
  try {
    while (pendingByChat.has(m.chatId)) {
      const next = pendingByChat.get(m.chatId)!;
      pendingByChat.delete(m.chatId);
      if (useAppStore.getState().settings.aiAutoReplyPaused) {
        holdPausedReply(next);
        break;
      }
      const queueState = useAppStore.getState();
      const settings = queueState.settings;
      const recovery = retries.get(m.chatId);
      if (recovery?.id === next.id && Date.now() - recovery.startedAt >= maxAutoReplyWaitMs(settings.aiProvider)) {
        retries.delete(m.chatId);
        const timeoutReason = settings.aiProvider === "muse" ? "Muse 恢复超时，请人工检查登录或额度" : "等待超过 5 分钟";
        if (next.contactId) logAutoDecision(next.contactId, "自动回复：需要人工处理", `${timeoutReason}，停止恢复旧消息`);
        setAutoReplyRuntime(m.chatId, { phase: "human", inboundId: next.id, accountId: next.accountId, reason: timeoutReason }, next.id);
        continue;
      }
      const wait = (lastReplyAt.get(m.chatId) || 0) + Math.max(5000, Number(settings.aiAutoReplyIntervalMs) || 30000) - Date.now();
      if (resolveAutoReplyScope(settings, next.chatId, next.isGroup, queueState).mode === "auto" && wait > 0) {
        setAutoReplyRuntime(m.chatId, { phase: "waiting", inboundId: next.id, accountId: next.accountId, reason: "等待发送间隔", retryAt: Date.now() + wait });
        pendingByChat.set(m.chatId, next);
        cooldownTimers.set(m.chatId, setTimeout(() => autoReplyInbound(next), wait));
        break;
      }
      const controller = new AbortController();
      activeRequests.set(m.chatId, { id: next.id, sentAt: next.sentAt, controller });
      let retry = false;
      try {
        retry = (await autoReplyInboundOnce(next, controller.signal, waitForManualTakeover)) === "retry";
      } catch (error) {
        if (!controller.signal.aborted) {
          const reason = error instanceof Error ? error.message : String(error);
          if (next.contactId) logAutoDecision(next.contactId, "自动回复：未发送", reason);
          setAutoReplyRuntime(m.chatId, { phase: "human", inboundId: next.id, accountId: next.accountId, reason }, next.id);
        }
      } finally {
        activeRequests.delete(m.chatId);
      }
      if (retry && !controller.signal.aborted && !pendingByChat.has(m.chatId)) {
        const previous = retries.get(m.chatId);
        const attempt = previous?.id === next.id ? previous : { id: next.id, attempts: 0, startedAt: Date.now() };
        const activeProvider = useAppStore.getState().settings.aiProvider;
        const museRecovery = activeProvider === "muse";
        if (canContinueAutoReplyRetry(activeProvider, attempt.attempts, Date.now() - attempt.startedAt)) {
          const delay = Math.min(10_000 * 2 ** attempt.attempts, 5 * 60_000);
          attempt.attempts += 1;
          retries.set(m.chatId, attempt);
          cooldownTimers.set(m.chatId, setTimeout(() => autoReplyInbound(next), delay));
          setAutoReplyRuntime(m.chatId, { phase: "retry", inboundId: next.id, accountId: next.accountId, retryAt: Date.now() + delay, reason: useAutoReplyRuntime.getState().byChat[m.chatId]?.reason }, next.id);
          if (next.contactId && (!museRecovery || !previous)) {
            logAutoDecision(
              next.contactId,
              museRecovery ? "自动回复：等待 Muse 自动恢复" : "自动回复：等待重试",
              `${useAutoReplyRuntime.getState().byChat[m.chatId]?.reason || "服务暂时不可用"}；${
                museRecovery ? `将自动重试，最多 ${MUSE_AUTO_REPLY_MAX_RETRIES} 次（20 分钟内）` : `${Math.ceil(delay / 1000)} 秒后重新检查，最多重试 3 次`
              }`
            );
          }
          break;
        }
        if (next.contactId) logAutoDecision(next.contactId, "自动回复：需要人工处理", "重试次数或等待时间已达上限");
        setAutoReplyRuntime(m.chatId, { phase: "human", inboundId: next.id, accountId: next.accountId, reason: "重试次数或等待时间已达上限" }, next.id);
      }
      const runtime = useAutoReplyRuntime.getState().byChat[m.chatId];
      if (!controller.signal.aborted && runtime?.inboundId === next.id && runtime.phase !== "human" && !takeoverWaits.has(m.chatId)) {
        setAutoReplyRuntime(m.chatId, null, next.id);
      }
      retries.delete(m.chatId);
    }
  } finally {
    inFlightChats.delete(m.chatId);
  }
}
