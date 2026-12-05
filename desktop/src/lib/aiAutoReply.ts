import { autoReplyDelayRange } from "./autoReplyDelay";
import { resolveAutoReplyScope, type AutoReplyChats } from "./autoReplyScope";
import { leadCandidatesForChats } from "./leadInbox";
import type { ChannelId } from "@/channels";
import type { ChatPreview, Contact, Message } from "@/types/crm";
import { useAppStore } from "@/store/appStore";
import { persist } from "@/store/persist";
import { deliveryAckRank } from "@/store/bridgeIngestHelpers";
import { retainMessageChats } from "@/store/messageMemory";
import { resolveSendTarget } from "@/lib/utils";
import { generateSuggestions, getSuggestionContextKey, hasRealAiKey } from "@/lib/aiSuggest";
import type { AiDecisionDetails } from "@/lib/aiDecisionDetails";
import { isManualSuggestionContext, SUGGESTION_MAX_AGE_MS } from "@/lib/aiSuggestionCache";
import { autoFollowUpPrompt, currentAutoReplyContext, hashAiReplyContext } from "@/lib/aiReplyContext";
import { sendTextMessage } from "@/components/chat/sendTextMessage";
import { refreshAiConversationSummary } from "@/lib/aiConversationSummary";
import {
  canSendAutoReply,
  evaluateAutoReplyDecision,
  getAutoReplyOutputBlockReason,
  resolveAutoReplyPolicy,
} from "@/lib/aiSafety";
import { isWaAccountConnected } from "@/lib/accountConnection";
import { abortable } from "./abortable";
import { setAutoReplyRuntime, useAutoReplyRuntime, type AutoReplyPhase } from "./autoReplyRuntime";
import { canContinueAutoReplyRetry, maxAutoReplyWaitMs, MUSE_AUTO_REPLY_MAX_RETRIES } from "./aiReliabilityPolicy";
import type { SettingsShape } from "@/store/settingsDefaults";

type AutoFollowUpSettings = Parameters<typeof canSendAutoReply>[0] & Pick<SettingsShape,
  "aiAutoFollowUpEnabled" | "aiAutoFollowUpEnabledAt" | "aiAutoFollowUpDelaysMinutes">;

/**
 * 实时入站消息事件总线：ingestSlice 在 live 消息入库后 emit，
 * AiAutoReplier 订阅处理。避免每次 store 变更全量扫描消息数组。
 */
type InboundHandler = (messages: Message[]) => void;
const inboundHandlers = new Set<InboundHandler>();

export function onLiveInboundMessages(
  handler: InboundHandler
): () => void {
  inboundHandlers.add(handler);
  return () => {
    inboundHandlers.delete(handler);
  };
}

export function emitLiveInboundMessages(messages: Message[]): void {
  if (!messages.length) return;
  for (const handler of [...inboundHandlers]) {
    try {
      handler(messages);
    } catch {
      /* 单个订阅方异常不影响其它逻辑 */
    }
  }
}

/** 同会话自动回复最小间隔（毫秒） */
const lastReplyAt = new Map<string, number>();
const lastTakeoverLogByChat = new Map<string, string>();
const lastSkipLogByChat = new Map<string, string>();
const inFlightChats = new Set<string>();
const pendingByChat = new Map<string, Message>();
const cooldownTimers = new Map<string, ReturnType<typeof setTimeout>>();
const takeoverWaits = new Map<string, { message: Message; timer: ReturnType<typeof setTimeout> }>();
const pausedByChat = new Map<string, Message>();
const debounceTimers = new Map<string, { message: Message; timer: ReturnType<typeof setTimeout> }>();
const activeRequests = new Map<string, { id: string; sentAt: string; controller: AbortController }>();
const retries = new Map<string, { id: string; attempts: number; startedAt: number }>();
const mediaResyncAt = new Map<string, number>();
const mediaInFlight = new Set<string>();
const followUpInFlight = new Map<string, AbortController>();
const FOLLOW_UP_RETRY_MS = 60_000;
const isVoiceMessage = (message: Message) => ["audio", "ptt"].includes(message.mediaType || "") || message.mediaPtt === true || Boolean(message.mediaMime?.toLowerCase().startsWith("audio/"));
const isGroupMessage = (message: Message, chat?: ChatPreview, contact?: Contact) =>
  !!(message.isGroup || chat?.isGroup || contact?.isGroup || contact?.channelAddress?.endsWith("@g.us"));

function canScheduleAutoReply(message: Message,ignorePause=false): boolean {
  const state=useAppStore.getState();
  const chat=state.chats.find(chat=>chat.id===message.chatId);
  const contact=state.contacts.find(contact=>contact.id===chat?.contactId);
  if(message.direction!=="in"||message.systemKind||message.mediaType==="system"||!chat||chat.localOnly||!contact)return false;
  const isGroup = isGroupMessage(message, chat, contact);
  if(isGroup&&state.settings.sendChannel!=="baileys")return false;
  const inbox=state.settings.leadInbox;
  if(!isGroup&&inbox.enabled&&!inbox.collectedChatIds.includes(chat.id)&&!inbox.dismissedChatIds.includes(chat.id)){
    const candidates=leadCandidatesForChats(state.chats,new Map(state.contacts.map(item=>[item.id,item])),state.messagesByChatId,{...inbox,enabled:true},chat.accountId||contact?.accountId||chat.phoneId||state.settings.liveBaileysAccountId||state.settings.activeAccountId||"wa-default");
    if(candidates.has(chat.id))state.updateSettings({leadInbox:{...inbox,collectedChatIds:[...new Set([...inbox.collectedChatIds,chat.id])].slice(-20_000)}});
  }
  return resolveAutoReplyScope(ignorePause?{...state.settings,aiAutoReplyPaused:false,aiAutoReplyDisabled:false}:state.settings,message.chatId,isGroup,state).mode==="auto";
}

function markAutoReplyReceived(message: Message): Message {
  if (typeof message.aiAutoReplyReceivedAt === "number" && Number.isFinite(message.aiAutoReplyReceivedAt) && message.aiAutoReplyReceivedAt > 0) return message;
  const receivedAt = Date.now();
  const state = useAppStore.getState();
  if (state.patchMessage(message.id, { aiAutoReplyReceivedAt: receivedAt })) void persist(useAppStore.getState);
  return { ...message, aiAutoReplyReceivedAt: receivedAt };
}

/** Wait before generating so a delayed reply does not expire in the send queue. */
export function scheduleAutoReplyInbound(message: Message): void {
  if(useAppStore.getState().settings.aiAutoReplyPaused){holdPausedReply(message);return;}
  if (!canScheduleAutoReply(message)) return;
  if (useAppStore.getState().settings.aiTaskDismissedIds?.includes(`runtime:${message.chatId}:${message.id}`)) return;
  if ((activeRequests.get(message.chatId)?.sentAt || "") > message.sentAt ||
      (debounceTimers.get(message.chatId)?.message.sentAt || "") > message.sentAt) return;
  message = markAutoReplyReceived(message);
  const takeover = takeoverWaits.get(message.chatId);
  if (takeover) { clearTimeout(takeover.timer); takeoverWaits.delete(message.chatId); }
  activeRequests.get(message.chatId)?.controller.abort();
  const previous = debounceTimers.get(message.chatId);
  if (previous) clearTimeout(previous.timer);
  const range=autoReplyDelayRange(useAppStore.getState().settings);
  const delay=Math.max(1200,range.min+Math.floor(Math.random()*(range.max-range.min+1)));
  setAutoReplyRuntime(message.chatId, { phase: "waiting", inboundId: message.id, accountId: message.accountId, reason:"等待回复间隔", retryAt:Date.now()+delay });
  debounceTimers.set(message.chatId, { message, timer: setTimeout(() => {
    debounceTimers.delete(message.chatId);
    return autoReplyInbound(message);
  }, delay) });
}

export function stopAutoReplies(): void {
  for (const timer of [...Array.from(debounceTimers.values(), item => item.timer), ...cooldownTimers.values()]) clearTimeout(timer);
  for (const request of activeRequests.values()) request.controller.abort();
  for (const wait of takeoverWaits.values()) clearTimeout(wait.timer);
  takeoverWaits.clear();
  pausedByChat.clear();
  debounceTimers.clear(); cooldownTimers.clear(); pendingByChat.clear(); retries.clear();
  useAutoReplyRuntime.setState({ byChat: {} });
}

function holdPausedReply(message: Message): void {
  const {settings}=useAppStore.getState();
  if(!canScheduleAutoReply(message,true)||settings.aiTaskDismissedIds?.includes(`runtime:${message.chatId}:${message.id}`))return;
  const previous=pausedByChat.get(message.chatId);
  if(previous&&previous.sentAt>message.sentAt)return;
  message=markAutoReplyReceived(message);
  pausedByChat.set(message.chatId,message);
  setAutoReplyRuntime(message.chatId,{phase:"waiting",inboundId:message.id,accountId:message.accountId,reason:settings.aiAutoReplyDisabled&&!settings.aiAutoReplyPaused?"自动回复总开关已关闭":"AI 总开关已暂停"});
}

export function refreshAutoReplyPause(): void {
  const state=useAppStore.getState();
  if(state.settings.aiAutoReplyPaused||state.settings.aiAutoReplyDisabled){
    for(const [chatId,runtime] of Object.entries(useAutoReplyRuntime.getState().byChat)){
      if(runtime.phase==="human")continue;
      const message=state.messages.find(message=>message.id===runtime.inboundId&&message.chatId===chatId);
      if(!message)continue;
      clearTimeout(debounceTimers.get(chatId)?.timer);debounceTimers.delete(chatId);
      clearTimeout(cooldownTimers.get(chatId));cooldownTimers.delete(chatId);
      clearTimeout(takeoverWaits.get(chatId)?.timer);takeoverWaits.delete(chatId);
      activeRequests.get(chatId)?.controller.abort();pendingByChat.delete(chatId);retries.delete(chatId);
      holdPausedReply(message);
    }
  }else{
    for(const message of pausedByChat.values())scheduleAutoReplyInbound(message);
    pausedByChat.clear();
  }
}

export function stopAutoReplyTask(chatId:string,inboundId?:string,messageId?:string):void{
  const state=useAppStore.getState(),keys=[...(state.settings.aiTaskDismissedIds||[])];
  if(inboundId){
    keys.push(`runtime:${chatId}:${inboundId}`);
    if(debounceTimers.get(chatId)?.message.id===inboundId){clearTimeout(debounceTimers.get(chatId)?.timer);debounceTimers.delete(chatId);}
    if(takeoverWaits.get(chatId)?.message.id===inboundId){clearTimeout(takeoverWaits.get(chatId)?.timer);takeoverWaits.delete(chatId);}
    if(useAutoReplyRuntime.getState().byChat[chatId]?.inboundId===inboundId||retries.get(chatId)?.id===inboundId){clearTimeout(cooldownTimers.get(chatId));cooldownTimers.delete(chatId);}
    if(pendingByChat.get(chatId)?.id===inboundId)pendingByChat.delete(chatId);
    if(pausedByChat.get(chatId)?.id===inboundId)pausedByChat.delete(chatId);
    if(retries.get(chatId)?.id===inboundId)retries.delete(chatId);
    if(activeRequests.get(chatId)?.id===inboundId)activeRequests.get(chatId)?.controller.abort();
    setAutoReplyRuntime(chatId,null,inboundId);
  }
  for(const message of state.messages)if(message.chatId===chatId&&message.systemKind==="ai_auto_reply"&&(message.id===messageId||inboundId&&message.aiReplyInboundId===inboundId)){
    keys.push(`reply:${message.id}`);
    if(["pending","queued","failed"].includes(message.deliveryStatus||"")&&!message.deliveryUncertain)state.updateMessageDelivery(message.id,{deliveryStatus:"failed",retryCount:5,nextAttemptAt:undefined,lastError:"本次自动回复已停止"});
  }
  state.updateSettings({aiTaskDismissedIds:[...new Set(keys)]});
}

export function stopChatAutoReply(chatId: string): void {
  const state=useAppStore.getState();
  const inbound=(state.messagesByChatId?.[chatId]||state.messages.filter(message=>message.chatId===chatId)).filter(message=>message.direction==="in").at(-1);
  if(inbound)state.updateSettings({aiTaskDismissedIds:[...new Set([...(state.settings.aiTaskDismissedIds||[]),`runtime:${chatId}:${inbound.id}`])]});
  clearTimeout(debounceTimers.get(chatId)?.timer);
  clearTimeout(cooldownTimers.get(chatId));
  clearTimeout(takeoverWaits.get(chatId)?.timer);
  debounceTimers.delete(chatId);cooldownTimers.delete(chatId);takeoverWaits.delete(chatId);
  pendingByChat.delete(chatId);retries.delete(chatId);
  pausedByChat.delete(chatId);
  activeRequests.get(chatId)?.controller.abort();
  for(const message of state.messages)if(message.chatId===chatId&&message.systemKind==="ai_auto_reply"&&["pending","queued","failed"].includes(message.deliveryStatus||"")&&!message.deliveryUncertain)
    state.updateMessageDelivery(message.id,{deliveryStatus:"failed",retryCount:5,nextAttemptAt:undefined,lastError:"本次自动回复已停止"});
  setAutoReplyRuntime(chatId,null);
}

export async function retryAutoReplyTask(chatId:string,inboundId?:string,messageId?:string,regenerate=false):Promise<boolean>{
  const state=useAppStore.getState();
  const message=messageId?state.messages.find(message=>message.id===messageId&&message.chatId===chatId&&message.systemKind==="ai_auto_reply"):undefined;
  if(messageId&&(!message||message.deliveryUncertain||message.deliveryStatus!=="failed"))return false;
  if(message&&!regenerate){
    const key=currentAutoReplyContext(state,message);
    if(!key||!message.aiReplyContextHash||!canSendAutoReply(state.settings,state.messages,message,message.aiReplyInboundId,state))return false;
    if(await hashAiReplyContext(key)!==message.aiReplyContextHash)return false;
    const fresh=useAppStore.getState(),current=fresh.messages.find(item=>item.id===message.id);
    if(!current||current.deliveryStatus!=="failed"||current.deliveryUncertain||currentAutoReplyContext(fresh,current)!==key||!canSendAutoReply(fresh.settings,fresh.messages,current,current.aiReplyInboundId,fresh))return false;
    fresh.updateMessageDelivery(current.id,{deliveryStatus:"queued",retryCount:0,nextAttemptAt:new Date().toISOString(),lastError:undefined});
    return true;
  }
  const thread=state.messagesByChatId?.[chatId]||state.messages.filter(item=>item.chatId===chatId);
  const latest=thread.filter(item=>item.direction==="in").at(-1);
  const targetId=inboundId||message?.aiReplyInboundId||thread.filter(item=>item.direction==="in"&&message&&item.sentAt<=message.sentAt).at(-1)?.id;
  if(!latest||latest.id!==targetId||!canScheduleAutoReply(latest))return false;
  stopAutoReplyTask(chatId,targetId,messageId);
  const current=useAppStore.getState();
  current.updateSettings({aiTaskDismissedIds:(current.settings.aiTaskDismissedIds||[]).filter(key=>key!==`runtime:${chatId}:${targetId}`)});
  await autoReplyInbound(latest);
  return true;
}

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
  takeoverWaits.set(message.chatId, { message, timer: setTimeout(() => {
    takeoverWaits.delete(message.chatId);
    void autoReplyInbound(message);
  }, Math.max(1, retryAt - Date.now())) });
  setAutoReplyRuntime(message.chatId, { phase: "waiting", inboundId: message.id,
    accountId: message.accountId, reason, retryAt });
}

function logAutoDecision(
  contactId: string,
  title: string,
  detail?: string
): void {
  useAppStore.getState().logActivity(contactId, "system", title, detail);
}

function logAutoSkipOnce(
  chatId: string,
  contactId: string,
  key: string,
  title: string,
  detail: string
): void {
  if (lastSkipLogByChat.get(chatId) === key) return;
  lastSkipLogByChat.set(chatId, key);
  logAutoDecision(contactId, title, detail);
}

export async function autoReplyInbound(m: Message): Promise<void> {
  if (!m.chatId) return;
  if(useAppStore.getState().settings.aiAutoReplyPaused){holdPausedReply(m);return;}
  if (!canScheduleAutoReply(m)) { setAutoReplyRuntime(m.chatId,null,m.id);return; }
  if (useAppStore.getState().settings.aiTaskDismissedIds?.includes(`runtime:${m.chatId}:${m.id}`)) return;
  const active = activeRequests.get(m.chatId);
  if (active && !active.controller.signal.aborted && (active.id === m.id || active.sentAt > m.sentAt)) return;
  const pending = pendingByChat.get(m.chatId);
  if (pending && pending.sentAt > m.sentAt) return;
  m=markAutoReplyReceived(m);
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
      if(useAppStore.getState().settings.aiAutoReplyPaused){holdPausedReply(next);break;}
      const queueState = useAppStore.getState(); const settings = queueState.settings;
      const recovery = retries.get(m.chatId);
      if (recovery?.id === next.id && Date.now() - recovery.startedAt >= maxAutoReplyWaitMs(settings.aiProvider)) {
        retries.delete(m.chatId);
        const timeoutReason = settings.aiProvider === "muse"
          ? "Muse 恢复超时，请人工检查登录或额度"
          : "等待超过 5 分钟";
        if (next.contactId) logAutoDecision(next.contactId, "自动回复：需要人工处理", `${timeoutReason}，停止恢复旧消息`);
        setAutoReplyRuntime(m.chatId, { phase: "human", inboundId: next.id, accountId: next.accountId, reason: timeoutReason }, next.id);
        continue;
      }
      const wait = (lastReplyAt.get(m.chatId) || 0) +
        Math.max(5000, Number(settings.aiAutoReplyIntervalMs) || 30000) - Date.now();
      if (resolveAutoReplyScope(settings, next.chatId, next.isGroup, queueState).mode === "auto" && wait > 0) {
        setAutoReplyRuntime(m.chatId,{phase:"waiting",inboundId:next.id,accountId:next.accountId,reason:"等待发送间隔",retryAt:Date.now()+wait});
        pendingByChat.set(m.chatId, next);
        cooldownTimers.set(m.chatId, setTimeout(() => autoReplyInbound(next), wait));
        break;
      }
      const controller = new AbortController();
      activeRequests.set(m.chatId, { id: next.id, sentAt: next.sentAt, controller });
      let retry = false;
      try { retry = await autoReplyInboundOnce(next, controller.signal) === "retry"; }
      catch (error) {
        if (!controller.signal.aborted) {
          const reason = error instanceof Error ? error.message : String(error);
          if (next.contactId) logAutoDecision(next.contactId, "自动回复：未发送", reason);
          setAutoReplyRuntime(m.chatId, { phase: "human", inboundId: next.id, accountId: next.accountId, reason }, next.id);
        }
      } finally { activeRequests.delete(m.chatId); }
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
          setAutoReplyRuntime(m.chatId, { phase: "retry", inboundId: next.id, accountId: next.accountId, retryAt: Date.now() + delay,
            reason: useAutoReplyRuntime.getState().byChat[m.chatId]?.reason }, next.id);
          if (next.contactId && (!museRecovery || !previous)) logAutoDecision(next.contactId,
            museRecovery ? "自动回复：等待 Muse 自动恢复" : "自动回复：等待重试",
            `${useAutoReplyRuntime.getState().byChat[m.chatId]?.reason || "服务暂时不可用"}；${museRecovery ? `将自动重试，最多 ${MUSE_AUTO_REPLY_MAX_RETRIES} 次（20 分钟内）` : `${Math.ceil(delay / 1000)} 秒后重新检查，最多重试 3 次`}`);
          break;
        }
        if (next.contactId) logAutoDecision(next.contactId, "自动回复：需要人工处理", "重试次数或等待时间已达上限");
        setAutoReplyRuntime(m.chatId, { phase: "human", inboundId: next.id, accountId: next.accountId, reason: "重试次数或等待时间已达上限" }, next.id);
      }
      const runtime = useAutoReplyRuntime.getState().byChat[m.chatId];
      if (!controller.signal.aborted && runtime?.inboundId === next.id && runtime.phase !== "human" && !takeoverWaits.has(m.chatId)) setAutoReplyRuntime(m.chatId, null, next.id);
      retries.delete(m.chatId);
    }
  } finally {
    inFlightChats.delete(m.chatId);
  }
}

/**
 * 自动回复一条实时入站消息；群聊由模型决定是否值得回应。
 */
async function autoReplyInboundOnce(m: Message, signal: AbortSignal): Promise<"retry" | void> {
  const autoReplyReceivedAt = m.aiAutoReplyReceivedAt;
  let state = useAppStore.getState();
  const settings = state.settings;
  const chat = state.chats.find((c) => c.id === m.chatId);
  const contact = state.contacts.find((c) => c.id === (m.contactId || chat?.contactId));
  const isGroup = isGroupMessage(m, chat, contact);
  const scope = resolveAutoReplyScope(settings, m.chatId, isGroup, state);
  if (scope.mode !== "auto") {
    if (m.contactId) {
      const detail = scope.source === "folder"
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
  if (!m.chatId || !m.contactId) return;
  if (isGroup && settings.sendChannel !== "baileys") return;
  let conversation = state.messagesByChatId?.[m.chatId] || state.messages.filter(x => x.chatId === m.chatId).sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  if (conversation.filter(x => x.direction === "in").at(-1)?.id !== m.id ||
      conversation.some(x => x.direction === "out" && !x.systemKind && x.sentAt >= m.sentAt) ||
      conversation.some(x => x.direction === "out" && x.systemKind === "ai_auto_reply" && x.sentAt >= m.sentAt &&
        (x.deliveryStatus !== "failed" || x.deliveryUncertain))) return;
  m = { ...(conversation.find(x => x.id === m.id) || m), aiAutoReplyReceivedAt: autoReplyReceivedAt };

  const interval = Math.max(
    5000,
    Number(settings.aiAutoReplyIntervalMs) || 30000
  );
  const now = Date.now();
  if (now - (lastReplyAt.get(m.chatId) || 0) < interval) {
    const remaining = Math.max(
      1,
      Math.ceil((interval - (now - (lastReplyAt.get(m.chatId) || 0))) / 1000)
    );
    logAutoSkipOnce(
      m.chatId,
      m.contactId!,
      `cooldown:${Math.floor(now / interval)}`,
      "自动回复：冷却中",
      `同会话最小间隔尚未结束，约 ${remaining} 秒后再处理`
    );
    return;
  }

  if (!contact || !chat) return;
  const accountId =
    m.accountId ||
    chat.accountId ||
    contact.accountId ||
    settings.liveBaileysAccountId ||
    settings.activeAccountId;
  let decisionDetails: AiDecisionDetails | undefined;
  const runtime = (phase: AutoReplyPhase, reason?: string) => setAutoReplyRuntime(m.chatId, { phase, inboundId: m.id, accountId, reason, decisionDetails }, m.id);
  if (chat.localOnly) return; // 本地会话不自动回

  const channelId: ChannelId =
    settings.sendChannel === "android_bridge" ? "android_bridge" : "baileys";
  if (channelId === "baileys") {
    if (
      !isWaAccountConnected(
        settings.waAccounts,
        accountId,
        settings.liveBaileysAccountId,
        state.baileysUi.connection
      )
    ) {
      logAutoSkipOnce(
        m.chatId,
        contact.id,
        `offline:${accountId || "default"}`,
        "自动回复：未发送",
        "WhatsApp 账号未连接，将限次重试并重新核对上下文"
      );
      runtime("waiting", "WhatsApp 账号未连接");
      return "retry";
    }
  } else {
    if (!state.bridge.connected) {
      logAutoSkipOnce(
        m.chatId,
        contact.id,
        "bridge-offline",
        "自动回复：未发送",
        "手机桥接未连接，将限次重试并重新核对上下文"
      );
      runtime("waiting", "手机桥接未连接");
      return "retry";
    }
  }
  if (!hasRealAiKey(settings)) {
    logAutoSkipOnce(
      m.chatId,
      contact.id,
      "missing-ai-key",
      "自动回复：未发送",
      "未配置真实 AI Key；演示模板不会自动发送"
    );
    runtime("human", "未配置 AI 服务");
    return;
  }

  const policy = resolveAutoReplyPolicy(settings.aiAutoReplyPolicy, settings.aiAutoReplyPolicyByAccountId, accountId);
  const beforeVoice = evaluateAutoReplyDecision(conversation, m, Date.now(), policy);
  if (!beforeVoice.allow && (beforeVoice.kind !== "risk" || !isVoiceMessage(m) || !!m.transcript?.trim())) {
    logAutoSkipOnce(m.chatId, contact.id, `decision:${beforeVoice.kind}`, "自动回复：暂停", beforeVoice.reason);
    if (beforeVoice.kind === "manual_takeover" && beforeVoice.retryAt) waitForManualTakeover(m, beforeVoice.retryAt, beforeVoice.reason);
    else runtime("human",beforeVoice.reason);
    return;
  }
  const lastOut = conversation.map(x => x.direction === "out" && !["pending", "queued", "failed", "local"].includes(x.deliveryStatus || "")).lastIndexOf(true);
  const unansweredVoices = conversation.slice(lastOut + 1).filter(x => x.direction === "in" && isVoiceMessage(x));
  const voices = unansweredVoices.filter(x => !x.transcript?.trim());
  for (const voice of voices) {
    if (signal.aborted) return;
    runtime("transcribing");
    if (!voice.mediaUrl) {
      const { reloadMedia } = await import("@/components/chat/reloadMediaAction");
      const { resolveMessageKeyFrom } = await import("@/components/chat/resolveMessageKey");
      await abortable(reloadMedia({ message: voice, sourceMessage: voice, isBaileys: channelId === "baileys", chatConnected: true,
        chatAccountId: accountId || "", activeContactName: contact.name, mediaResyncAt, mediaInFlight,
        setMediaBusyId: () => {}, resolveMessageKey: message => resolveMessageKeyFrom(message, [contact], contact.id),
        updateMessageDelivery: state.updateMessageDelivery, pushToast: () => {}, quiet: true, signal }), signal);
    }
    if (signal.aborted) return;
    const current = useAppStore.getState().messages.find(x => x.id === voice.id);
    if (!current?.mediaUrl) { runtime("waiting", current?.mediaError || "语音文件尚未加载，稍后重试"); return "retry"; }
    const { transcribeVoice } = await import("@/lib/transcribeVoice");
    const result = await abortable(transcribeVoice(current.mediaUrl, current.mediaMime || "audio/ogg", settings, { signal, language: "" }), signal);
    if (signal.aborted || !useAppStore.getState().messages.some(x => x.id === voice.id && x.chatId === m.chatId)) return;
    if (result.fallback || result.error || !result.text.trim()) {
      logAutoDecision(contact.id, "自动回复：语音未识别", result.error || "转写为空，请人工处理");
      runtime("human", result.error || "语音转写为空");
      return /正在转写|fetch|network|timeout|超时|\b(?:429|5\d\d)\b/i.test(result.error || "") ? "retry" : undefined;
    }
    useAppStore.getState().patchMessage(voice.id, { transcript: result.text.trim() });
  }
  if (signal.aborted) return;
  state = useAppStore.getState();
  conversation = state.messagesByChatId?.[m.chatId] || state.messages.filter(x => x.chatId === m.chatId).sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  m = { ...(conversation.find(x => x.id === m.id) || m), aiAutoReplyReceivedAt: autoReplyReceivedAt };
  if (resolveAutoReplyScope(state.settings, m.chatId, isGroup, state).mode !== "auto") return;
  const pendingVoiceIds = new Set(unansweredVoices.map(x => x.id));
  const decision = conversation.filter(x => x.id === m.id || pendingVoiceIds.has(x.id))
    .map(inbound => evaluateAutoReplyDecision(conversation, inbound, Date.now(), policy)).find(item => !item.allow)
    || evaluateAutoReplyDecision(conversation, m, Date.now(), policy);
  if (!decision.allow) {
    if (
      decision.kind !== "manual_takeover" ||
      lastTakeoverLogByChat.get(m.chatId) !== decision.takeoverKey
    ) {
      if (decision.takeoverKey) {
        lastTakeoverLogByChat.set(m.chatId, decision.takeoverKey);
      }
      logAutoDecision(
        contact.id,
        decision.kind === "manual_takeover"
          ? "自动回复：人工接管"
          : decision.kind === "outside_hours"
            ? "自动回复：非生效时段"
            : "自动回复：转人工",
        decision.reason
      );
    }
    if (decision.kind === "manual_takeover" && decision.retryAt) waitForManualTakeover(m, decision.retryAt, decision.reason);
    else runtime("human",decision.reason);
    return;
  }
  const contextKey = getSuggestionContextKey(contact, conversation, settings, accountId, { auto: true, groupReplyDecision: isGroup });
  if (isManualSuggestionContext(getSuggestionContextKey(contact, conversation, settings, accountId))) {runtime("human","当前消息需要人工处理");return;}
  runtime("generating");
  let activeGenerationStartedAt = Date.now();
  const result = await generateSuggestions(contact, conversation, settings, {
    auto: true,
    accountId,
    signal,
    groupReplyDecision: isGroup,
    onMuseQueue: running => {
      if (!signal.aborted) {
        // Queue waiting time should not consume the reply staleness budget.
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
  // API 失败回退的本地模板绝不能自动发给真实客户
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
  const reply = isGroup
    ? result.groupReplyDecision?.action === "reply" ? result.groupReplyDecision.text.trim() : ""
    : result.suggestions[0]?.text?.trim();
  const imageAssetId = isGroup
    ? result.groupReplyDecision?.action === "reply" ? result.groupReplyDecision.imageAssetId : undefined
    : result.suggestions[0]?.imageAssetId;
  if (!reply) {
    logAutoDecision(contact.id, "自动回复：未发送", "AI 没有返回有效内容");
    runtime("human", "AI 没有返回有效内容");
    return;
  }
  // 生成期间用户可能接管、关闭自动回复，或收到更新的消息。
  const fresh = useAppStore.getState();
  const freshThread = fresh.messagesByChatId?.[m.chatId] || fresh.messages.filter((x) => x.chatId === m.chatId)
    .sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  const latestInbound = freshThread.filter((x) => x.direction === "in").at(-1);
  const freshContact = fresh.contacts.find((x) => x.id === contact.id);
  const freshChat = fresh.chats.find((x) => x.id === chat.id);
  const originalIds = new Set(conversation.map((x) => x.id));
  if (resolveAutoReplyScope(fresh.settings, m.chatId, isGroup, fresh).mode !== "auto" ||
      pendingByChat.has(m.chatId) || latestInbound?.id !== m.id ||
      !freshContact || !freshChat || freshChat.localOnly ||
      getSuggestionContextKey(freshContact, freshThread, fresh.settings, accountId, { auto: true, groupReplyDecision: isGroup }) !== contextKey ||
      isManualSuggestionContext(getSuggestionContextKey(freshContact, freshThread, fresh.settings, accountId)) ||
      freshThread.some((x) => x.direction === "out" && !x.systemKind && !originalIds.has(x.id)) ||
      fresh.settings.sendChannel !== settings.sendChannel ||
      fresh.settings.aiProvider !== settings.aiProvider ||
      fresh.settings.customAiBaseUrl !== settings.customAiBaseUrl ||
      fresh.settings.ollamaUrl !== settings.ollamaUrl ||
      (freshChat.accountId || freshContact.accountId || fresh.settings.liveBaileysAccountId || fresh.settings.activeAccountId) !== accountId) {
    runtime("human", "生成后会话、Playbook 或发送配置已变化，请重新核对");
    return;
  }
  const freshPolicy = resolveAutoReplyPolicy(fresh.settings.aiAutoReplyPolicy,
    fresh.settings.aiAutoReplyPolicyByAccountId, accountId);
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
  lastReplyAt.set(m.chatId, Date.now());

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
    validUntil: activeGenerationStartedAt + SUGGESTION_MAX_AGE_MS,
    replyReceivedAt: autoReplyReceivedAt,
    museAccountId: result.museAccountId,
    museAccountName: result.museAccountName,
    decisionDetails:{...decisionDetails,reason:sendDecision.reason},
  });
  if (!queued) runtime("human", "收件人、会话或发送状态需要检查");
  logAutoDecision(
    contact.id,
    queued ? "自动回复：已加入发送队列" : "自动回复：发送失败",
    queued ? `模型：${result.source}` : "收件人或会话信息不完整"
  );
}

/** 自动回复发送：入队 + 走标准发送管线（保留限速/过热拦截），无成功打扰 */
export async function sendAutoReplyText(opts: {
  text: string;
  imageAssetId?: string;
  validUntil?: number;
  inboundId?: string;
  contextKey: string;
  replyReceivedAt?: number;
  contact: Contact;
  chat: ChatPreview | undefined;
  accountId?: string;
  channelId: ChannelId;
  phoneId?: string;
  followUpStep?: number;
  museAccountId?: string;
  museAccountName?: string;
  decisionDetails?: AiDecisionDetails;
}): Promise<boolean> {
  let state = useAppStore.getState();
  const isGroup = !!(opts.chat?.isGroup || opts.contact.isGroup || opts.contact.channelAddress?.endsWith("@g.us"));
  if (!opts.chat || resolveAutoReplyScope(state.settings, opts.chat.id, isGroup, state).mode !== "auto" || isGroup && opts.channelId !== "baileys") return false;
  const isBaileys = opts.channelId === "baileys";
  const recipient = resolveSendTarget({
    phone: opts.contact.phone,
    channelAddress: isBaileys ? opts.contact.channelAddress : undefined,
    jid: isBaileys ? opts.contact.channelAddress : undefined,
    entityId: isBaileys ? opts.contact.id : undefined,
  });
  if (!recipient || !opts.chat) return false;
  let imageAsset: {id:string;thumbnail:string} | undefined;
  const imageAssetId = opts.imageAssetId;
  if (imageAssetId && isBaileys && (state.settings.aiPlaybooks || []).some(book => book.imageAssetIds?.includes(imageAssetId))) {
    try {
      const {readLibraryThumbnail} = await import("./imageLibrary.ts");
      imageAsset = { id: imageAssetId, thumbnail: await readLibraryThumbnail(imageAssetId) };
    } catch { /* The reply can still be sent as text if an optional asset is unavailable. */ }
  }
  const pendingContext = { id: "", chatId: opts.chat.id, contactId: opts.contact.id,
    accountId: opts.accountId, channelId: opts.channelId, aiReplyMuseAccountId: opts.museAccountId, aiAutoFollowUpStep: opts.followUpStep };
  const contextKey = currentAutoReplyContext(state, pendingContext);
  if (!contextKey || opts.contextKey !== contextKey) return false;
  const aiReplyContextHash = await hashAiReplyContext(contextKey);
  if (opts.validUntil && Date.now() >= opts.validUntil) return false;
  state = useAppStore.getState();
  if (resolveAutoReplyScope(state.settings, opts.chat.id, isGroup, state).mode !== "auto" || currentAutoReplyContext(state, pendingContext) !== contextKey) return false;

  const aiReplyReceivedAt = !opts.followUpStep && typeof opts.replyReceivedAt === "number" && Number.isFinite(opts.replyReceivedAt)
    ? opts.replyReceivedAt : undefined;
  const draftBefore = state.draftReply;
  const msgId = state.enqueueOutgoingMessage({
    chatId: opts.chat.id,
    body: opts.text,
    phoneE164: recipient,
    contactId: opts.contact.id,
    channelId: opts.channelId,
    deviceId: opts.phoneId ?? null,
    accountId: opts.accountId,
    deliveryStatus: imageAsset ? "queued" : "pending",
    systemKind: "ai_auto_reply",
    aiReplyContextHash,
    aiReplyImageAssetId: imageAsset?.id,
    aiReplyInboundId: opts.inboundId,
    aiReplyReceivedAt,
    aiReplyMuseAccountId: opts.museAccountId,
    aiReplyMuseAccountName: opts.museAccountName,
    aiDecisionDetails: opts.decisionDetails,
    aiAutoFollowUpRootId: opts.inboundId,
    aiAutoFollowUpStep: opts.followUpStep || 0,
    ...(imageAsset ? {mediaType:"image" as const,mediaThumbUrl:imageAsset.thumbnail} : {}),
  });
  if (!msgId) return false;
  // enqueueOutgoingMessage 会清空 draftReply，恢复用户在其它会话正在打的草稿
  const st2 = useAppStore.getState();
  if (st2.draftReply !== draftBefore) {
    st2.setDraftReply(draftBefore);
  }
  // 图片回复由统一发送队列在校验上下文后读取原图并发送。
  if (imageAsset) return true;

  await sendTextMessage({
    msgId,
    canSend: () => {
      if (opts.validUntil && Date.now() >= opts.validUntil) return false;
      const latest = useAppStore.getState();
      const message = latest.messages.find((item) => item.id === msgId);
      if (!message || message.deliveryStatus !== "pending") return false;
      return latest.settings.sendChannel === opts.channelId &&
        latest.chats.some((item) => item.id === message.chatId && !item.localOnly) &&
        latest.contacts.some((item) => item.id === message.contactId) &&
        currentAutoReplyContext(latest, message) === contextKey &&
        canSendAutoReply(latest.settings, latest.messages, message, opts.inboundId, latest) &&
        canSendAiAutoFollowUp(latest.settings, latest.messages, message, latest);
    },
    text: opts.text,
    recipient,
    contact: opts.contact,
    activeChat: opts.chat,
    selectedPhoneId: opts.phoneId ?? null,
    channelId: opts.channelId,
    chatAccountId: opts.accountId ?? "",
    settings: st2.settings,
    messages: st2.messages,
    quoted: undefined,
    mentionedJid: undefined,
    updateMessageDelivery: st2.updateMessageDelivery,
    setBaileysLoginOpen: () => {},
    setReplyTo: () => {},
    clearDraft: () => {},
    clearMentions: () => {},
    setSending: () => {},
    pushToast: (message, tone) => {
      // 自动回复不弹成功/排队提示，只在彻底失败时提醒
      if (tone === "error") useAppStore.getState().pushToast(message, "error");
    },
  });
  const sentState = useAppStore.getState();
  const sentMessage = sentState.messages.find((item) => item.id === msgId);
  const status = sentMessage?.deliveryStatus;
  if (deliveryAckRank(status) > 0) {
    if (!sentMessage?.aiAutoFollowUpSentAt) sentState.patchMessage(msgId, { aiAutoFollowUpSentAt: Date.now() });
    void refreshAiConversationSummary(msgId);
  }
  return !!status && status !== "failed";
}

export interface PendingAiAutoFollowUp {
  chatId: string;
  accountId?: string;
  inboundId: string;
  step: number;
  dueAt: number;
  message: Message;
}

function followUpThread(messages: readonly Message[], chatId: string): Message[] {
  return messages.filter(message => message.chatId === chatId).sort((a, b) => a.sentAt.localeCompare(b.sentAt));
}

function followUpRoot(message: Message): string | undefined {
  return message.aiAutoFollowUpRootId || message.aiReplyInboundId || undefined;
}

function activeFollowUpContext(settings: AutoFollowUpSettings, messages: readonly Message[], message: Message, state?: AutoReplyChats): boolean {
  const step = message.aiAutoFollowUpStep || 0;
  if (step === 0) return true;
  const rootId = followUpRoot(message);
  const enabledAt = settings.aiAutoFollowUpEnabledAt;
  const thread = followUpThread(messages, message.chatId);
  if (thread.some(item => item.isGroup)) return false;
  const chain = thread.filter(item => item.systemKind === "ai_auto_reply" && followUpRoot(item) === rootId);
  const first = chain.find(item => (item.aiAutoFollowUpStep || 0) === 0);
  const delays = settings.aiAutoFollowUpDelaysMinutes;
  const latestInbound = thread.filter(item => item.direction === "in").at(-1);
  return !!rootId &&
    settings.aiAutoFollowUpEnabled === true &&
    Number.isFinite(enabledAt) && enabledAt > 0 &&
    Array.isArray(delays) && delays[step - 1] > 0 &&
    deliveryAckRank(first?.deliveryStatus) > 0 && (first?.aiAutoFollowUpSentAt || 0) >= enabledAt &&
    latestInbound?.id === rootId &&
    !settings.aiAutoReplyPaused &&
    resolveAutoReplyScope(settings, message.chatId, false, state).mode === "auto" &&
    !settings.aiTaskDismissedIds?.includes(`runtime:${message.chatId}:${rootId}`) &&
    !chain.some(item => item.aiAutoFollowUpCancelled);
}

export function canSendAiAutoFollowUp(settings: AutoFollowUpSettings, messages: readonly Message[], message: Message, state?: AutoReplyChats): boolean {
  return activeFollowUpContext(settings, messages, message, state);
}

export function getPendingAiAutoFollowUps(): PendingAiAutoFollowUp[] {
  const state = useAppStore.getState();
  const { settings } = state;
  if (!settings.aiAutoFollowUpEnabled || !settings.aiAutoFollowUpEnabledAt ||
      !settings.aiAutoFollowUpDelaysMinutes?.length || settings.aiAutoReplyPaused) return [];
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
    if (!rootId || latest.id !== last?.id || latest.systemKind !== "ai_auto_reply" || latest.direction !== "out" ||
        deliveryAckRank(latest.deliveryStatus) === 0 || !latest.aiAutoFollowUpSentAt ||
        resolveAutoReplyScope(settings, latest.chatId, false, state).mode !== "auto") continue;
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

export function cancelAiAutoFollowUpsForChat(chatId: string): void {
  followUpInFlight.get(chatId)?.abort();
  followUpInFlight.delete(chatId);
  const state = useAppStore.getState();
  for (const message of state.messages) {
    if (message.chatId === chatId && message.systemKind === "ai_auto_reply" && followUpRoot(message) && !message.aiAutoFollowUpCancelled) {
      state.patchMessage(message.id, { aiAutoFollowUpCancelled: true });
    }
  }
}

export function stopAiAutoFollowUps(): void {
  for (const controller of followUpInFlight.values()) controller.abort();
  followUpInFlight.clear();
  retainMessageChats("ai-auto-follow-up", []);
}

export function cancelInactiveAiAutoFollowUps(affectedChatIds?: ReadonlySet<string>): void {
  if (affectedChatIds?.size === 0) return;
  const state = useAppStore.getState();
  const roots = new Map<string, string>();
  const messages = affectedChatIds && state.messagesByChatId
    ? [...affectedChatIds].flatMap(chatId => state.messagesByChatId[chatId] || []) : state.messages;
  for (const message of messages) {
    if (affectedChatIds && !affectedChatIds.has(message.chatId)) continue;
    const rootId = followUpRoot(message);
    if (message.systemKind === "ai_auto_reply" && rootId && !message.aiAutoFollowUpCancelled) roots.set(`${message.chatId}\0${rootId}`, message.chatId);
  }
  for (const [key, chatId] of roots) {
    if (!state.settings.aiAutoFollowUpEnabled || state.settings.aiAutoReplyPaused || resolveAutoReplyScope(state.settings, chatId, false, state).mode !== "auto") {
      const rootId = key.slice(key.indexOf("\0") + 1);
      followUpInFlight.get(chatId)?.abort();
      followUpInFlight.delete(chatId);
      for (const message of messages) if (message.chatId === chatId && followUpRoot(message) === rootId && !message.aiAutoFollowUpCancelled) {
        state.patchMessage(message.id, { aiAutoFollowUpCancelled: true });
      }
    }
  }
}

export async function tickAiAutoFollowUps(): Promise<void> {
  cancelInactiveAiAutoFollowUps();
  const tasks = getPendingAiAutoFollowUps();
  const outbox = useAppStore.getState().messages.filter(message => message.systemKind === "ai_auto_reply" &&
    message.aiAutoFollowUpStep && (["pending", "queued"].includes(message.deliveryStatus || "") || message.nextAttemptAt));
  retainMessageChats("ai-auto-follow-up", [...tasks.map(task => task.chatId), ...outbox.map(message => message.chatId)]);
  for (const task of tasks) {
    if (Date.now() < task.dueAt || Date.now() - (task.message.aiAutoFollowUpAttemptAt || 0) < FOLLOW_UP_RETRY_MS || followUpInFlight.has(task.chatId)) continue;
    const current = useAppStore.getState();
    const thread = current.messagesByChatId?.[task.chatId] || followUpThread(current.messages, task.chatId);
    const source = thread.find(message => message.id === task.message.id);
    const chat = current.chats.find(item => item.id === task.chatId);
    const contact = chat && current.contacts.find(item => item.id === chat.contactId);
    const accountId = source?.accountId || chat?.accountId || contact?.accountId || current.settings.liveBaileysAccountId || current.settings.activeAccountId;
    if (!source || !chat || !contact || !accountId || !hasRealAiKey(current.settings) || !activeFollowUpContext(current.settings, thread, { ...source, aiAutoFollowUpStep: task.step }, current)) continue;
    const pendingContext = { id: "", chatId: chat.id, contactId: contact.id, accountId,
      channelId: current.settings.sendChannel, aiAutoFollowUpStep: task.step };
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
      const freshSource = freshThread.find(message => message.id === source.id);
      const freshContact = fresh.contacts.find(item => item.id === contact.id);
      const freshChat = fresh.chats.find(item => item.id === chat.id);
      const reply = result.suggestions[0]?.text?.trim();
      if (!freshSource || !activeFollowUpContext(fresh.settings, freshThread, { ...freshSource, aiAutoFollowUpStep: task.step }, fresh)) continue;
      if (result.fallback || !reply) {
        fresh.patchMessage(source.id, {
          lastError: result.error || "AI 没有生成有效的跟进内容",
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
      await sendAutoReplyText({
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
        decisionDetails:{...result.decisionDetails,reason:"对方尚未回复，符合已设置的自动跟进规则"},
      });
    } catch (error) {
      if (!controller.signal.aborted) {
        const fresh = useAppStore.getState();
        fresh.patchMessage(source.id, { lastError: error instanceof Error ? error.message.slice(0, 400) : String(error).slice(0, 400) });
      }
    } finally {
      if (followUpInFlight.get(task.chatId) === controller) followUpInFlight.delete(task.chatId);
    }
  }
}
