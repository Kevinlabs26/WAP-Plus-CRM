import type { Message } from "@/types/crm";
import { useAppStore } from "@/store/appStore";
import { setAutoReplyRuntime, useAutoReplyRuntime } from "./autoReplyRuntime";
import {
  activeRequests,
  canScheduleAutoReply,
  cooldownTimers,
  debounceTimers,
  markAutoReplyReceived,
  pausedByChat,
  pendingByChat,
  retries,
  takeoverWaits,
} from "./aiAutoReplyState";

export function holdPausedReply(message: Message): void {
  const { settings } = useAppStore.getState();
  if (!canScheduleAutoReply(message, true) || settings.aiTaskDismissedIds?.includes(`runtime:${message.chatId}:${message.id}`)) return;
  const previous = pausedByChat.get(message.chatId);
  if (previous && previous.sentAt > message.sentAt) return;
  message = markAutoReplyReceived(message);
  pausedByChat.set(message.chatId, message);
  setAutoReplyRuntime(message.chatId, {
    phase: "waiting",
    inboundId: message.id,
    accountId: message.accountId,
    reason: settings.aiAutoReplyDisabled && !settings.aiAutoReplyPaused ? "自动回复总开关已关闭" : "AI 总开关已暂停",
  });
}

/** Stop all pending, retrying, and active auto-reply timers across chats. */
export function stopAutoReplies(): void {
  for (const timer of [...Array.from(debounceTimers.values(), (item) => item.timer), ...cooldownTimers.values()]) {
    clearTimeout(timer);
  }
  for (const request of activeRequests.values()) request.controller.abort();
  for (const wait of takeoverWaits.values()) clearTimeout(wait.timer);
  takeoverWaits.clear();
  pausedByChat.clear();
  debounceTimers.clear();
  cooldownTimers.clear();
  pendingByChat.clear();
  retries.clear();
  useAutoReplyRuntime.setState({ byChat: {} });
}

/** Cancel and permanently dismiss one auto-reply task for a chat/inbound message. */
export function stopAutoReplyTask(chatId: string, inboundId?: string, messageId?: string): void {
  const state = useAppStore.getState();
  const keys = [...(state.settings.aiTaskDismissedIds || [])];
  if (inboundId) {
    keys.push(`runtime:${chatId}:${inboundId}`);
    if (debounceTimers.get(chatId)?.message.id === inboundId) {
      clearTimeout(debounceTimers.get(chatId)?.timer);
      debounceTimers.delete(chatId);
    }
    if (takeoverWaits.get(chatId)?.message.id === inboundId) {
      clearTimeout(takeoverWaits.get(chatId)?.timer);
      takeoverWaits.delete(chatId);
    }
    if (useAutoReplyRuntime.getState().byChat[chatId]?.inboundId === inboundId || retries.get(chatId)?.id === inboundId) {
      clearTimeout(cooldownTimers.get(chatId));
      cooldownTimers.delete(chatId);
    }
    if (pendingByChat.get(chatId)?.id === inboundId) pendingByChat.delete(chatId);
    if (pausedByChat.get(chatId)?.id === inboundId) pausedByChat.delete(chatId);
    if (retries.get(chatId)?.id === inboundId) retries.delete(chatId);
    if (activeRequests.get(chatId)?.id === inboundId) activeRequests.get(chatId)?.controller.abort();
    setAutoReplyRuntime(chatId, null, inboundId);
  }
  for (const message of state.messages) {
    if (message.chatId === chatId && message.systemKind === "ai_auto_reply" && (message.id === messageId || (inboundId && message.aiReplyInboundId === inboundId))) {
      keys.push(`reply:${message.id}`);
      if (["pending", "queued", "failed"].includes(message.deliveryStatus || "") && !message.deliveryUncertain) {
        state.updateMessageDelivery(message.id, { deliveryStatus: "failed", retryCount: 5, nextAttemptAt: undefined, lastError: "本次自动回复已停止" });
      }
    }
  }
  state.updateSettings({ aiTaskDismissedIds: [...new Set(keys)] });
}

/** Stop active or queued automatic replies for an entire conversation. */
export function stopChatAutoReply(chatId: string): void {
  const state = useAppStore.getState();
  const inbound = (state.messagesByChatId?.[chatId] || state.messages.filter((message) => message.chatId === chatId)).filter((message) => message.direction === "in").at(-1);
  if (inbound) state.updateSettings({ aiTaskDismissedIds: [...new Set([...(state.settings.aiTaskDismissedIds || []), `runtime:${chatId}:${inbound.id}`])] });
  clearTimeout(debounceTimers.get(chatId)?.timer);
  clearTimeout(cooldownTimers.get(chatId));
  clearTimeout(takeoverWaits.get(chatId)?.timer);
  debounceTimers.delete(chatId);
  cooldownTimers.delete(chatId);
  takeoverWaits.delete(chatId);
  pendingByChat.delete(chatId);
  retries.delete(chatId);
  pausedByChat.delete(chatId);
  activeRequests.get(chatId)?.controller.abort();
  for (const message of state.messages) {
    if (message.chatId === chatId && message.systemKind === "ai_auto_reply" && ["pending", "queued", "failed"].includes(message.deliveryStatus || "") && !message.deliveryUncertain) {
      state.updateMessageDelivery(message.id, { deliveryStatus: "failed", retryCount: 5, nextAttemptAt: undefined, lastError: "本次自动回复已停止" });
    }
  }
  setAutoReplyRuntime(chatId, null);
}
