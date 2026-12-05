/** Maximum age (ms) for a non-live catch-up 1:1 inbound message to still trigger a desktop notification. */
export const FRESH_CATCHUP_NOTIFY_WINDOW_MS = 2 * 60_000;
const FUTURE_CLOCK_SKEW_MS = 60_000;

/**
 * Determine whether a newly ingested inbound message should raise a desktop notification.
 * Live messages always notify (unless missing a group sender name); non-live catch-up paths
 * (`snapshot` / `chats.upsert` / `history`) notify only for fresh 1:1 user messages.
 */
export function isEligibleForInboundNotification(
  message: {
    isGroup?: boolean;
    senderName?: string;
    systemKind?: string;
    sentAt?: string | number;
  },
  isLivePayload: boolean,
  nowMs = Date.now()
): boolean {
  if (message.isGroup && !message.senderName) return false;
  if (isLivePayload) return true;
  if (message.isGroup || Boolean(message.systemKind)) return false;
  const sentMs =
    typeof message.sentAt === "number"
      ? message.sentAt
      : Date.parse(String(message.sentAt || ""));
  return (
    Number.isFinite(sentMs) &&
    nowMs - sentMs >= -FUTURE_CLOCK_SKEW_MS &&
    nowMs - sentMs <= FRESH_CATCHUP_NOTIFY_WINDOW_MS
  );
}
