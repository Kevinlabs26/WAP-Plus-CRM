import type { ChannelId } from "@/channels";
import type { Message } from "@/types/crm";
import { useAppStore } from "@/store/appStore";
import { generateSuggestions, getSuggestionContextKey, hasRealAiKey } from "@/lib/aiSuggest";
import type { AiDecisionDetails } from "@/lib/aiDecisionDetails";
import { isManualSuggestionContext, SUGGESTION_MAX_AGE_MS } from "@/lib/aiSuggestionCache";
import { evaluateAutoReplyDecision, getAutoReplyOutputBlockReason, resolveAutoReplyPolicy } from "@/lib/aiSafety";
import { isWaAccountConnected } from "@/lib/accountConnection";
import { resolveAutoReplyScope } from "./autoReplyScope";
import { setAutoReplyRuntime, type AutoReplyPhase } from "./autoReplyRuntime";
import {
  isGroupMessage,
  isVoiceMessage,
  lastReplyAt,
  lastSkipLogByChat,
  lastTakeoverLogByChat,
  logAutoDecision,
  logAutoSkipOnce,
  pendingByChat,
} from "./aiAutoReplyState";
import { transcribeUnansweredVoices } from "./aiAutoReplyVoice";
import { sendAutoReplyText } from "./aiAutoReplyDispatch";

/** Process one inbound WhatsApp message for automatic reply; group chats decide reply-or-skip. */
export async function autoReplyInboundOnce(
  m: Message,
  signal: AbortSignal,
  waitForManualTakeover: (message: Message, retryAt: number, reason: string) => void
): Promise<"retry" | void> {
  const autoReplyReceivedAt = m.aiAutoReplyReceivedAt;
  let state = useAppStore.getState();
  const settings = state.settings;
  const chat = state.chats.find((c) => c.id === m.chatId);
  const contact = state.contacts.find((c) => c.id === (m.contactId || chat?.contactId));
  const isGroup = isGroupMessage(m, chat, contact);
  const scope = resolveAutoReplyScope(settings, m.chatId, isGroup, state);
  if (scope.mode !== "auto") {
    if (m.contactId) {
      const detail =
        scope.source === "folder"
          ? `来自文件夹「${scope.folderName}」`
          : scope.source === "chat"
          ? "该会话已单独设置为只人工处理"
          : scope.source === "paused"
          ? "全局自动回复已暂停"
          : "默认回复模式为仅人工；检查全局或文件夹回复模式";
      logAutoSkipOnce(m.chatId, m.contactId, `scope:${scope.source}:${scope.mode}`, "自动回复：仅人工", detail);
    }
    return;
  }
  if (!m.chatId || !m.contactId || (isGroup && settings.sendChannel !== "baileys")) return;
  const chatId = m.chatId;
  const contactId = m.contactId;
  let conversation = state.messagesByChatId?.[chatId] || state.messages.filter((x) => x.chatId === chatId).sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  if (
    conversation.filter((x) => x.direction === "in").at(-1)?.id !== m.id ||
    conversation.some((x) => x.direction === "out" && !x.systemKind && x.sentAt >= m.sentAt) ||
    conversation.some((x) => x.direction === "out" && x.systemKind === "ai_auto_reply" && x.sentAt >= m.sentAt && (x.deliveryStatus !== "failed" || x.deliveryUncertain))
  ) {
    return;
  }
  m = { ...(conversation.find((x) => x.id === m.id) || m), aiAutoReplyReceivedAt: autoReplyReceivedAt };

  const interval = Math.max(5000, Number(settings.aiAutoReplyIntervalMs) || 30000);
  const now = Date.now();
  if (now - (lastReplyAt.get(chatId) || 0) < interval) {
    const remaining = Math.max(1, Math.ceil((interval - (now - (lastReplyAt.get(chatId) || 0))) / 1000));
    logAutoSkipOnce(chatId, contactId, `cooldown:${Math.floor(now / interval)}`, "自动回复：冷却中", `同会话最小间隔尚未结束，约 ${remaining} 秒后再处理`);
    return;
  }
  if (!contact || !chat || chat.localOnly) return;

  const accountId = m.accountId || chat.accountId || contact.accountId || settings.liveBaileysAccountId || settings.activeAccountId;
  let decisionDetails: AiDecisionDetails | undefined;
  const runtime = (phase: AutoReplyPhase, reason?: string) =>
    setAutoReplyRuntime(m.chatId, { phase, inboundId: m.id, accountId, reason, decisionDetails }, m.id);
  const channelId: ChannelId = settings.sendChannel === "android_bridge" ? "android_bridge" : "baileys";
  if (channelId === "baileys" && !isWaAccountConnected(settings.waAccounts, accountId, settings.liveBaileysAccountId, state.baileysUi.connection)) {
    logAutoSkipOnce(m.chatId, contact.id, `offline:${accountId || "default"}`, "自动回复：未发送", "WhatsApp 账号未连接，将限次重试并重新核对上下文");
    runtime("waiting", "WhatsApp 账号未连接");
    return "retry";
  }
  if (channelId === "android_bridge" && !state.bridge.connected) {
    logAutoSkipOnce(m.chatId, contact.id, "bridge-offline", "自动回复：未发送", "手机桥接未连接，将限次重试并重新核对上下文");
    runtime("waiting", "手机桥接未连接");
    return "retry";
  }
  if (!hasRealAiKey(settings)) {
    logAutoSkipOnce(m.chatId, contact.id, "missing-ai-key", "自动回复：未发送", "未配置真实 AI Key；演示模板不会自动发送");
    runtime("human", "未配置 AI 服务");
    return;
  }

  const policy = resolveAutoReplyPolicy(settings.aiAutoReplyPolicy, settings.aiAutoReplyPolicyByAccountId, accountId);
  const beforeVoice = evaluateAutoReplyDecision(conversation, m, Date.now(), policy);
  if (!beforeVoice.allow && (beforeVoice.kind !== "risk" || !isVoiceMessage(m) || !!m.transcript?.trim())) {
    logAutoSkipOnce(m.chatId, contact.id, `decision:${beforeVoice.kind}`, "自动回复：暂停", beforeVoice.reason);
    if (beforeVoice.kind === "manual_takeover" && beforeVoice.retryAt) waitForManualTakeover(m, beforeVoice.retryAt, beforeVoice.reason);
    else runtime("human", beforeVoice.reason);
    return;
  }
  const lastOut = conversation.map((x) => x.direction === "out" && !["pending", "queued", "failed", "local"].includes(x.deliveryStatus || "")).lastIndexOf(true);
  const unansweredVoices = conversation.slice(lastOut + 1).filter((x) => x.direction === "in" && isVoiceMessage(x));
  const voicesToTranscribe = unansweredVoices.filter((x) => !x.transcript?.trim());
  if (voicesToTranscribe.length > 0) {
    const voiceStatus = await transcribeUnansweredVoices({
      chatId: m.chatId,
      contact,
      accountId,
      channelId,
      voices: voicesToTranscribe,
      signal,
      runtime,
    });
    if (voiceStatus === "retry") return "retry";
    if (voiceStatus === "stop" || signal.aborted) return;
  }

  state = useAppStore.getState();
  conversation = state.messagesByChatId?.[m.chatId] || state.messages.filter((x) => x.chatId === m.chatId).sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  m = { ...(conversation.find((x) => x.id === m.id) || m), aiAutoReplyReceivedAt: autoReplyReceivedAt };
  if (resolveAutoReplyScope(state.settings, m.chatId, isGroup, state).mode !== "auto") return;
  const pendingVoiceIds = new Set(unansweredVoices.map((x) => x.id));
  const decision =
    conversation.filter((x) => x.id === m.id || pendingVoiceIds.has(x.id)).map((inbound) => evaluateAutoReplyDecision(conversation, inbound, Date.now(), policy)).find((item) => !item.allow) ||
    evaluateAutoReplyDecision(conversation, m, Date.now(), policy);
  if (!decision.allow) {
    if (decision.kind !== "manual_takeover" || lastTakeoverLogByChat.get(m.chatId) !== decision.takeoverKey) {
      if (decision.takeoverKey) lastTakeoverLogByChat.set(m.chatId, decision.takeoverKey);
      logAutoDecision(contact.id, decision.kind === "manual_takeover" ? "自动回复：人工接管" : decision.kind === "outside_hours" ? "自动回复：非生效时段" : "自动回复：转人工", decision.reason);
    }
    if (decision.kind === "manual_takeover" && decision.retryAt) waitForManualTakeover(m, decision.retryAt, decision.reason);
    else runtime("human", decision.reason);
    return;
  }
  const contextKey = getSuggestionContextKey(contact, conversation, settings, accountId, { auto: true, groupReplyDecision: isGroup });
  if (isManualSuggestionContext(getSuggestionContextKey(contact, conversation, settings, accountId))) {
    runtime("human", "当前消息需要人工处理");
    return;
  }
  runtime("generating");
  let activeGenerationStartedAt = Date.now();
  const result = await generateSuggestions(contact, conversation, settings, {
    auto: true,
    accountId,
    signal,
    groupReplyDecision: isGroup,
    onMuseQueue: (running) => {
      if (!signal.aborted) {
        if (running) activeGenerationStartedAt = Date.now();
        runtime(running ? "generating" : "waiting", running ? "Muse 正在生成" : "等待 Muse 排队");
      }
    },
  });
  if (signal.aborted) return;
  decisionDetails = result.decisionDetails;
  if (result.submissionUncertain) {
    runtime("human", result.error);
    return;
  }
  if (Date.now() < activeGenerationStartedAt || Date.now() - activeGenerationStartedAt >= SUGGESTION_MAX_AGE_MS) {
    if (settings.aiProvider === "muse") {
      runtime("waiting", "Muse 生成耗时过长，正在重新生成");
      return "retry";
    }
    runtime("human", "生成的回复已过期，请重新生成");
    return;
  }
  if (result.fallback || result.source === "mock") {
    if (!result.retryable) logAutoDecision(contact.id, "自动回复：未发送", result.error || "AI 不可用");
    runtime(result.retryable ? "waiting" : "human", result.error || "AI 不可用");
    return result.retryable ? "retry" : undefined;
  }
  if (isGroup && result.groupReplyDecision?.action === "skip") {
    const reason = result.groupReplyDecision.reason || "模型判断当前无需回复";
    logAutoDecision(contact.id, "群聊自动回复：本轮跳过", reason);
    runtime("waiting", `${reason}；等待群内新消息`);
    return;
  }
  const reply = isGroup ? (result.groupReplyDecision?.action === "reply" ? result.groupReplyDecision.text.trim() : "") : result.suggestions[0]?.text?.trim();
  const imageAssetId = isGroup ? (result.groupReplyDecision?.action === "reply" ? result.groupReplyDecision.imageAssetId : undefined) : result.suggestions[0]?.imageAssetId;
  if (!reply) {
    logAutoDecision(contact.id, "自动回复：未发送", "AI 没有返回有效内容");
    runtime("human", "AI 没有返回有效内容");
    return;
  }
  const fresh = useAppStore.getState();
  const freshThread = fresh.messagesByChatId?.[m.chatId] || fresh.messages.filter((x) => x.chatId === m.chatId).sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  const latestInbound = freshThread.filter((x) => x.direction === "in").at(-1);
  const freshContact = fresh.contacts.find((x) => x.id === contact.id);
  const freshChat = fresh.chats.find((x) => x.id === chat.id);
  const originalIds = new Set(conversation.map((x) => x.id));
  if (
    resolveAutoReplyScope(fresh.settings, m.chatId, isGroup, fresh).mode !== "auto" ||
    pendingByChat.has(m.chatId) ||
    latestInbound?.id !== m.id ||
    !freshContact ||
    !freshChat ||
    freshChat.localOnly ||
    getSuggestionContextKey(freshContact, freshThread, fresh.settings, accountId, { auto: true, groupReplyDecision: isGroup }) !== contextKey ||
    isManualSuggestionContext(getSuggestionContextKey(freshContact, freshThread, fresh.settings, accountId)) ||
    freshThread.some((x) => x.direction === "out" && !x.systemKind && !originalIds.has(x.id)) ||
    fresh.settings.sendChannel !== settings.sendChannel ||
    fresh.settings.aiProvider !== settings.aiProvider ||
    fresh.settings.customAiBaseUrl !== settings.customAiBaseUrl ||
    fresh.settings.ollamaUrl !== settings.ollamaUrl ||
    (freshChat.accountId || freshContact.accountId || fresh.settings.liveBaileysAccountId || fresh.settings.activeAccountId) !== accountId
  ) {
    runtime("human", "生成后会话、Playbook 或发送配置已变化，请重新核对");
    return;
  }
  const freshPolicy = resolveAutoReplyPolicy(fresh.settings.aiAutoReplyPolicy, fresh.settings.aiAutoReplyPolicyByAccountId, accountId);
  const sendDecision = evaluateAutoReplyDecision(freshThread, m, Date.now(), freshPolicy);
  if (!sendDecision.allow) {
    runtime("human", sendDecision.reason);
    return;
  }
  lastSkipLogByChat.delete(m.chatId);
  const outputBlockReason = getAutoReplyOutputBlockReason(reply);
  if (outputBlockReason) {
    logAutoDecision(contact.id, "自动回复：输出转人工", outputBlockReason);
    runtime("human", outputBlockReason);
    return;
  }
  const sendQueuedAt = Date.now();
  lastReplyAt.set(m.chatId, sendQueuedAt);
  const queued = await sendAutoReplyText({
    text: reply,
    imageAssetId,
    contact: freshContact,
    chat: freshChat,
    accountId,
    channelId,
    phoneId: freshChat.phoneId,
    inboundId: m.id,
    contextKey,
    validUntil: sendQueuedAt + SUGGESTION_MAX_AGE_MS,
    replyReceivedAt: autoReplyReceivedAt,
    museAccountId: result.museAccountId,
    museAccountName: result.museAccountName,
    decisionDetails: { ...decisionDetails, reason: sendDecision.reason },
  });
  if (!queued) runtime("human", "收件人、会话或发送状态需要检查");
  const modelNote = result.failoverFrom
    ? `模型：${result.source}（已从 ${result.failoverFrom} 自动切换）`
    : `模型：${result.source}`;
  logAutoDecision(contact.id, queued ? "自动回复：已加入发送队列" : "自动回复：发送失败", queued ? modelNote : "收件人或会话信息不完整");
}
