import type { AppSettings } from "@/store/appStore";
import type { ChatPreview, Contact, Message } from "@/types/crm";
import { resolveAutoReplyScope, type AutoReplyChats } from "../../../lib/autoReplyScope.ts";
import { hasAiCredentials } from "../../../lib/aiProviders.ts";
import { evaluateAutoReplyDecision, getRecentManualTakeover, isWithinAutoReplyHours, resolveAutoReplyPolicy } from "../../../lib/aiSafety.ts";
import type { AutoReplyRuntime, AutoReplyPhase } from "../../../lib/autoReplyRuntime";

export type MultiWindowReplyStatus = "auto" | "manual" | "paused" | "takeover" | "hours" | "offline" | "ai" | "risk" | "unavailable" | AutoReplyPhase;

export function multiWindowReplyStatus(
  settings: AppSettings, chat: ChatPreview, contact: Contact | undefined,
  messages: readonly Message[], accountId: string, connected: boolean, now = Date.now(), runtime?: AutoReplyRuntime, membership?: AutoReplyChats
) {
  const isGroup = !!(chat.isGroup || contact?.isGroup);
  const scope = resolveAutoReplyScope(settings, chat.id, isGroup, membership);
  let status: MultiWindowReplyStatus;
  if (scope.source === "paused") status = "paused";
  else if (chat.localOnly || isGroup && settings.sendChannel !== "baileys" || scope.mode === "manual") status = "manual";
  else if (!contact) status = "unavailable";
  else if (!connected) status = "offline";
  else if (!hasAiCredentials(settings)) status = "ai";
  else {
    const thread = messages.filter(message => message.chatId === chat.id)
      .sort((a, b) => a.sentAt.localeCompare(b.sentAt));
    const inbound = thread.filter(message => message.direction === "in").at(-1);
    const policy = resolveAutoReplyPolicy(settings.aiAutoReplyPolicy, settings.aiAutoReplyPolicyByAccountId, accountId);
    if (!isWithinAutoReplyHours(policy, new Date(now))) status = "hours";
    else if (getRecentManualTakeover(thread, inbound || { direction: "in", sentAt: new Date(now).toISOString() }, now, policy.takeoverMinutes * 60_000)) status = "takeover";
    else if (inbound && thread.at(-1)?.direction === "in" && !evaluateAutoReplyDecision(thread, inbound, now, policy).allow) status = "risk";
    else status = runtime && runtime.inboundId === inbound?.id && (!runtime.accountId || runtime.accountId === accountId) ? runtime.phase : "auto";
  }
  return { status, scope };
}
