import { resolveAutoReplyScope, type AutoReplyChats } from "./autoReplyScope";
import { canSendAutoReply } from "./aiSafety";
import { deliveryAckRank } from "@/store/bridgeIngestHelpers";
import type { SettingsShape } from "@/store/settingsDefaults";
import type { Message } from "@/types/crm";

export type AutoFollowUpSettings = Parameters<typeof canSendAutoReply>[0] &
  Pick<SettingsShape, "aiAutoFollowUpEnabled" | "aiAutoFollowUpEnabledAt" | "aiAutoFollowUpDelaysMinutes">;

export interface PendingAiAutoFollowUp {
  chatId: string;
  accountId?: string;
  inboundId: string;
  step: number;
  dueAt: number;
  message: Message;
}

export function followUpThread(messages: readonly Message[], chatId: string): Message[] {
  return messages.filter((message) => message.chatId === chatId).sort((a, b) => a.sentAt.localeCompare(b.sentAt));
}

export function followUpRoot(message: Message): string | undefined {
  return message.aiAutoFollowUpRootId || message.aiReplyInboundId || undefined;
}

export function activeFollowUpContext(
  settings: AutoFollowUpSettings,
  messages: readonly Message[],
  message: Message,
  state?: AutoReplyChats
): boolean {
  const step = message.aiAutoFollowUpStep || 0;
  if (step === 0) return true;
  const rootId = followUpRoot(message);
  const enabledAt = settings.aiAutoFollowUpEnabledAt;
  const thread = followUpThread(messages, message.chatId);
  if (thread.some((item) => item.isGroup)) return false;
  const chain = thread.filter((item) => item.systemKind === "ai_auto_reply" && followUpRoot(item) === rootId);
  const first = chain.find((item) => (item.aiAutoFollowUpStep || 0) === 0);
  const delays = settings.aiAutoFollowUpDelaysMinutes;
  const latestInbound = thread.filter((item) => item.direction === "in").at(-1);
  return (
    !!rootId &&
    settings.aiAutoFollowUpEnabled === true &&
    Number.isFinite(enabledAt) &&
    enabledAt > 0 &&
    Array.isArray(delays) &&
    delays[step - 1] > 0 &&
    deliveryAckRank(first?.deliveryStatus) > 0 &&
    (first?.aiAutoFollowUpSentAt || 0) >= enabledAt &&
    latestInbound?.id === rootId &&
    !settings.aiAutoReplyPaused &&
    resolveAutoReplyScope(settings, message.chatId, false, state).mode === "auto" &&
    !settings.aiTaskDismissedIds?.includes(`runtime:${message.chatId}:${rootId}`) &&
    !chain.some((item) => item.aiAutoFollowUpCancelled)
  );
}

/** Return true if a scheduled automatic follow-up step is still eligible to send. */
export function canSendAiAutoFollowUp(
  settings: AutoFollowUpSettings,
  messages: readonly Message[],
  message: Message,
  state?: AutoReplyChats
): boolean {
  return activeFollowUpContext(settings, messages, message, state);
}
