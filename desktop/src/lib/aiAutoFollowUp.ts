import type { Message } from "@/types/crm";
import { useAppStore } from "@/store/appStore";
import { deliveryAckRank } from "@/store/bridgeIngestHelpers";
import { retainMessageChats } from "@/store/messageMemory";
import { generateSuggestions, hasRealAiKey } from "@/lib/aiSuggest";
import { autoFollowUpPrompt, currentAutoReplyContext } from "@/lib/aiReplyContext";
import { getAutoReplyOutputBlockReason } from "@/lib/aiSafety";
import { isMuseAccountActionRequiredError } from "@/lib/aiReliabilityPolicy";
import { resolveAutoReplyScope } from "./autoReplyScope";
import { followUpInFlight } from "./aiAutoReplyState";
import {
  type PendingAiAutoFollowUp,
  followUpThread,
  followUpRoot,
  activeFollowUpContext,
} from "./aiAutoFollowUpPolicy";
import { sendAutoReplyText } from "./aiAutoReplyDispatch";

const FOLLOW_UP_RETRY_MS = 60_000;
const FOLLOW_UP_MAX_BACKOFF_MS = 10 * 60_000;
const FOLLOW_UP_ACCOUNT_ACTION_BACKOFF_MS = 15 * 60_000;
const FOLLOW_UP_ACCOUNT_ACTION_MAX_ATTEMPTS = 3;

type FollowUpFailureEntry = {
  attempts: number;
  nextRetryAt: number;
  blocked: boolean;
};

const followUpFailureState = new Map<string, FollowUpFailureEntry>();

function clearFollowUpFailureForChat(chatId: string): void {
  const prefix = `${chatId}\0`;
  for (const key of followUpFailureState.keys()) {
    if (key.startsWith(prefix)) followUpFailureState.delete(key);
  }
}

function recordFollowUpFailure(failureKey: string, errorMessage: string, nowMs: number): boolean {
  const isAccountActionRequired = isMuseAccountActionRequiredError(errorMessage);
  const previous = followUpFailureState.get(failureKey);
  const attempts = (previous?.attempts || 0) + 1;
  const nextRetryAt = isAccountActionRequired
    ? nowMs + FOLLOW_UP_ACCOUNT_ACTION_BACKOFF_MS
    : nowMs + Math.min(FOLLOW_UP_RETRY_MS * 2 ** (attempts - 1), FOLLOW_UP_MAX_BACKOFF_MS);
  followUpFailureState.set(failureKey, {
    attempts,
    nextRetryAt,
    blocked: isAccountActionRequired && attempts >= FOLLOW_UP_ACCOUNT_ACTION_MAX_ATTEMPTS,
  });
  return isAccountActionRequired;
}

/** Collect currently eligible automatic follow-up tasks across latest chat messages. */
export function getPendingAiAutoFollowUps(): PendingAiAutoFollowUp[] {
  const state = useAppStore.getState();
  const { settings } = state;
  if (
    !settings.aiAutoFollowUpEnabled ||
    !settings.aiAutoFollowUpEnabledAt ||
    !settings.aiAutoFollowUpDelaysMinutes?.length ||
    settings.aiAutoReplyPaused
  ) {
    return [];
  }
  const messages = state.messages;
  const latestByChat = new Map<string, Message>();
  for (const message of messages) {
    const previous = latestByChat.get(message.chatId);
    if (!previous || previous.sentAt < message.sentAt) latestByChat.set(message.chatId, message);
  }
  const tasks: PendingAiAutoFollowUp[] = [];
  for (const latest of latestByChat.values()) {
    const rootId = followUpRoot(latest);
    const thread = state.messagesByChatId?.[latest.chatId] || followUpThread(messages, latest.chatId);
    const last = [...thread].sort((a, b) => a.sentAt.localeCompare(b.sentAt)).at(-1);
    if (
      !rootId ||
      latest.id !== last?.id ||
      latest.systemKind !== "ai_auto_reply" ||
      latest.direction !== "out" ||
      deliveryAckRank(latest.deliveryStatus) === 0 ||
      !latest.aiAutoFollowUpSentAt ||
      resolveAutoReplyScope(settings, latest.chatId, false, state).mode !== "auto"
    ) {
      continue;
    }
    const step = (latest.aiAutoFollowUpStep || 0) + 1;
    const delay = settings.aiAutoFollowUpDelaysMinutes[step - 1];
    const dueAt = latest.aiAutoFollowUpSentAt + delay * 60_000;
    const message = { ...latest, aiAutoFollowUpRootId: rootId, aiAutoFollowUpStep: step };
    if (delay > 0 && activeFollowUpContext(settings, thread, message, state)) {
      tasks.push({ chatId: latest.chatId, accountId: latest.accountId, inboundId: rootId, step, dueAt, message: latest });
    }
  }
  return tasks;
}

/** Cancel and permanently dismiss pending automatic follow-ups for one conversation. */
export function cancelAiAutoFollowUpsForChat(chatId: string): void {
  followUpInFlight.get(chatId)?.abort();
  followUpInFlight.delete(chatId);
  clearFollowUpFailureForChat(chatId);
  const state = useAppStore.getState();
  for (const message of state.messages) {
    if (message.chatId === chatId && message.systemKind === "ai_auto_reply" && followUpRoot(message) && !message.aiAutoFollowUpCancelled) {
      state.patchMessage(message.id, { aiAutoFollowUpCancelled: true });
    }
  }
}

/** Abort all in-flight automatic follow-up generation requests. */
export function stopAiAutoFollowUps(): void {
  for (const controller of followUpInFlight.values()) controller.abort();
  followUpInFlight.clear();
  followUpFailureState.clear();
  retainMessageChats("ai-auto-follow-up", []);
}

/** Mark follow-up chains cancelled whenever their chat leaves auto-reply scope or pauses. */
export function cancelInactiveAiAutoFollowUps(affectedChatIds?: ReadonlySet<string>): void {
  if (affectedChatIds?.size === 0) return;
  const state = useAppStore.getState();
  const roots = new Map<string, string>();
  const messages =
    affectedChatIds && state.messagesByChatId
      ? [...affectedChatIds].flatMap((chatId) => state.messagesByChatId[chatId] || [])
      : state.messages;
  for (const message of messages) {
    if (affectedChatIds && !affectedChatIds.has(message.chatId)) continue;
    const rootId = followUpRoot(message);
    if (message.systemKind === "ai_auto_reply" && rootId && !message.aiAutoFollowUpCancelled) {
      roots.set(`${message.chatId}\0${rootId}`, message.chatId);
    }
  }
  for (const [key, chatId] of roots) {
    if (!state.settings.aiAutoFollowUpEnabled || state.settings.aiAutoReplyPaused || resolveAutoReplyScope(state.settings, chatId, false, state).mode !== "auto") {
      const rootId = key.slice(key.indexOf("\0") + 1);
      followUpInFlight.get(chatId)?.abort();
      followUpInFlight.delete(chatId);
      for (const message of messages) {
        if (message.chatId === chatId && followUpRoot(message) === rootId && !message.aiAutoFollowUpCancelled) {
          state.patchMessage(message.id, { aiAutoFollowUpCancelled: true });
        }
      }
    }
  }
}

/** Process due automatic follow-up tasks once per scheduler tick. */
export async function tickAiAutoFollowUps(): Promise<void> {
  cancelInactiveAiAutoFollowUps();
  const tasks = getPendingAiAutoFollowUps();
  const outbox = useAppStore
    .getState()
    .messages.filter(
      (message) =>
        message.systemKind === "ai_auto_reply" &&
        message.aiAutoFollowUpStep &&
        (["pending", "queued"].includes(message.deliveryStatus || "") || message.nextAttemptAt)
    );
  retainMessageChats("ai-auto-follow-up", [...tasks.map((task) => task.chatId), ...outbox.map((message) => message.chatId)]);
  let accountActionTripped = false;
  for (const task of tasks) {
    if (accountActionTripped) break;
    const failureKey = `${task.chatId}\0${task.message.id}`;
    const failure = followUpFailureState.get(failureKey);
    if (failure?.blocked || (failure && Date.now() < failure.nextRetryAt)) {
      continue;
    }
    if (Date.now() < task.dueAt || Date.now() - (task.message.aiAutoFollowUpAttemptAt || 0) < FOLLOW_UP_RETRY_MS || followUpInFlight.has(task.chatId)) {
      continue;
    }
    const current = useAppStore.getState();
    const thread = current.messagesByChatId?.[task.chatId] || followUpThread(current.messages, task.chatId);
    const source = thread.find((message) => message.id === task.message.id);
    const chat = current.chats.find((item) => item.id === task.chatId);
    const contact = chat && current.contacts.find((item) => item.id === chat.contactId);
    const accountId =
      source?.accountId || chat?.accountId || contact?.accountId || current.settings.liveBaileysAccountId || current.settings.activeAccountId;
    if (!source || !chat || !contact || !accountId || !hasRealAiKey(current.settings) || !activeFollowUpContext(current.settings, thread, { ...source, aiAutoFollowUpStep: task.step }, current)) {
      continue;
    }
    const pendingContext = {
      id: "",
      chatId: chat.id,
      contactId: contact.id,
      accountId,
      channelId: current.settings.sendChannel,
      aiAutoFollowUpStep: task.step,
    };
    const contextKey = currentAutoReplyContext(current, pendingContext);
    if (!contextKey) continue;
    const controller = new AbortController();
    followUpInFlight.set(task.chatId, controller);
    current.patchMessage(source.id, { aiAutoFollowUpAttemptAt: Date.now(), lastError: undefined });
    try {
      const result = await generateSuggestions(contact, thread, current.settings, {
        auto: true,
        count: 1,
        accountId,
        chatId: task.chatId,
        signal: controller.signal,
        outreach: autoFollowUpPrompt,
      });
      if (controller.signal.aborted) continue;
      const fresh = useAppStore.getState();
      const freshThread = fresh.messagesByChatId?.[task.chatId] || followUpThread(fresh.messages, task.chatId);
      const freshSource = freshThread.find((message) => message.id === source.id);
      const freshContact = fresh.contacts.find((item) => item.id === contact.id);
      const freshChat = fresh.chats.find((item) => item.id === chat.id);
      const reply = result.suggestions[0]?.text?.trim();
      if (!freshSource || !activeFollowUpContext(fresh.settings, freshThread, { ...freshSource, aiAutoFollowUpStep: task.step }, fresh)) continue;
      if (result.fallback || !reply) {
        const failureMessage = result.error || "AI 没有生成有效的跟进内容";
        if (recordFollowUpFailure(failureKey, failureMessage, Date.now())) {
          accountActionTripped = true;
        }
        fresh.patchMessage(source.id, {
          lastError: failureMessage,
          ...(result.submissionUncertain ? { aiAutoFollowUpCancelled: true } : {}),
        });
        continue;
      }
      if (!freshContact || !freshChat || currentAutoReplyContext(fresh, { ...pendingContext, aiReplyMuseAccountId: result.museAccountId }) !== contextKey) {
        fresh.patchMessage(source.id, { lastError: "生成期间聊天、提示词计划、Playbook 或 AI 配置已变化，将重新生成" });
        continue;
      }
      const blocked = getAutoReplyOutputBlockReason(reply);
      if (blocked) {
        fresh.patchMessage(source.id, { lastError: blocked, aiAutoFollowUpCancelled: true });
        continue;
      }
      const queued = await sendAutoReplyText({
        text: reply,
        contact: freshContact,
        chat: freshChat,
        accountId,
        channelId: pendingContext.channelId,
        phoneId: freshChat.phoneId,
        inboundId: task.inboundId,
        followUpStep: task.step,
        contextKey,
        museAccountId: result.museAccountId,
        museAccountName: result.museAccountName,
        decisionDetails: { ...result.decisionDetails, reason: "对方尚未回复，符合已设置的自动跟进规则" },
      });
      if (queued) followUpFailureState.delete(failureKey);
    } catch (error) {
      if (!controller.signal.aborted) {
        const failureMessage = error instanceof Error ? error.message.slice(0, 400) : String(error).slice(0, 400);
        if (recordFollowUpFailure(failureKey, failureMessage, Date.now())) {
          accountActionTripped = true;
        }
        useAppStore.getState().patchMessage(source.id, {
          lastError: failureMessage,
        });
      }
    } finally {
      followUpInFlight.delete(task.chatId);
    }
  }
}
