/** Shared reliability policies for AI auto-reply, outreach retry bounds, and reconnect catch-up. */

export const MUSE_AUTO_REPLY_MAX_RETRIES = 6;
export const MUSE_AUTO_REPLY_MAX_WAIT_MS = 20 * 60_000;
export const NON_MUSE_AUTO_REPLY_MAX_RETRIES = 3;
export const NON_MUSE_AUTO_REPLY_MAX_WAIT_MS = 5 * 60_000;
export const OUTREACH_MAX_TRANSIENT_RETRIES = 2;
export const OUTREACH_RETRY_BASE_MS = 30_000;
export const FRESH_CATCHUP_AUTO_REPLY_WINDOW_MS = 2 * 60_000;
export const FUTURE_CLOCK_SKEW_MS = 60_000;

const MUSE_ACCOUNT_ACTION_REQUIRED_PATTERN =
  /请先登录|需要登录|完成登录|未登录|sign in|log in|额度不足|用完.{0,8}额度|已达.{0,8}上限|out of credits|insufficient credits|quota|配额/i;

const MUSE_TRANSIENT_ERROR_PATTERN =
  /连接|排队|稍后|暂时|超时|未返回|没有返回|网页已关闭|网页响应格式无效|桌面通信中断|busy|无法打开|无法读取|未就绪|尚未结束|输入框不可用|页面已切换或刷新|发送按钮尚未就绪|恢复后台连接/i;

const MUSE_OUTREACH_PRE_SUBMIT_PATTERN =
  /Muse 后台连接超时|Muse 自动重连失败|无法读取 Muse 后台窗口状态|Muse 正在恢复后台连接|Muse 排队|Muse 自动回复账号暂不可用|Muse 正在连接/i;

const FAST_API_PROVIDERS = new Set([
  "openai",
  "gemini",
  "vertex",
  "openrouter",
  "groq",
  "custom",
]);

/** Return true when Muse requires user intervention (sign-in or quota replenishment). */
export function isMuseAccountActionRequiredError(message: string): boolean {
  return MUSE_ACCOUNT_ACTION_REQUIRED_PATTERN.test(message);
}

/** Determine whether a failed Muse suggestion call can be retried automatically. */
export function isRetryableMuseError(
  error: unknown,
  message: string,
  submissionUncertain: boolean
): boolean {
  if (submissionUncertain || isMuseAccountActionRequiredError(message)) {
    return false;
  }
  return error instanceof SyntaxError || MUSE_TRANSIENT_ERROR_PATTERN.test(message);
}

/** Return the maximum total recovery wait time allowed for the active provider. */
export function maxAutoReplyWaitMs(provider: string | undefined): number {
  return provider === "muse" ? MUSE_AUTO_REPLY_MAX_WAIT_MS : NON_MUSE_AUTO_REPLY_MAX_WAIT_MS;
}

/** Bound automatic retry count and total duration across Muse and API providers. */
export function canContinueAutoReplyRetry(
  provider: string | undefined,
  attemptCount: number,
  elapsedMs: number
): boolean {
  const maxRetries = provider === "muse" ? MUSE_AUTO_REPLY_MAX_RETRIES : NON_MUSE_AUTO_REPLY_MAX_RETRIES;
  return attemptCount < maxRetries && elapsedMs < maxAutoReplyWaitMs(provider);
}

/** Only retry pre-submission Muse webview startup/queue hiccups; paid APIs stay manual. */
export function isPreSubmissionOutreachRetryable(
  provider: string | undefined,
  errorMessage: string,
  submissionUncertain = false
): boolean {
  if (provider !== "muse" || submissionUncertain || isMuseAccountActionRequiredError(errorMessage)) {
    return false;
  }
  return MUSE_OUTREACH_PRE_SUBMIT_PATTERN.test(errorMessage);
}

/** Scale outreach batch size per 30s tick by provider concurrency without overloading serial channels. */
export function resolveOutreachTickBatchLimit(
  provider: string | undefined,
  readyMuseAccountCount = 1
): number {
  if (provider === "muse") {
    return Math.min(Math.max(1, Math.floor(readyMuseAccountCount)) * 2, 8);
  }
  if (provider === "ollama") {
    return 2;
  }
  if (provider && FAST_API_PROVIDERS.has(provider)) {
    return 6;
  }
  return 2;
}

/** Allow live inbound messages and fresh 1:1 non-history catch-up messages to trigger AI auto-reply. */
export function isEligibleForInboundAutoReply(
  message: {
    direction?: string;
    isGroup?: boolean;
    systemKind?: string;
    sentAt?: string | number;
  },
  isLivePayload: boolean,
  nowMs = Date.now(),
  payloadSource?: string
): boolean {
  if ((message.direction && message.direction !== "in") || Boolean(message.systemKind)) {
    return false;
  }
  if (isLivePayload) {
    return true;
  }
  if (message.isGroup || payloadSource === "history") {
    return false;
  }
  const sentMs =
    typeof message.sentAt === "number"
      ? message.sentAt
      : Date.parse(String(message.sentAt || ""));
  return (
    Number.isFinite(sentMs) &&
    nowMs - sentMs >= -FUTURE_CLOCK_SKEW_MS &&
    nowMs - sentMs <= FRESH_CATCHUP_AUTO_REPLY_WINDOW_MS
  );
}
