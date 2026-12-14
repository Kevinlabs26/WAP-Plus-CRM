import type { Message } from "@/types/crm";

/**
 * Indexes only the specified message IDs, scanning newest-first and stopping
 * as soon as every tracked ID is found so large histories stay off the hot path.
 */
export function indexTrackedMessages(
  messages: readonly Message[],
  trackedIds: ReadonlySet<string>
): Map<string, Message> {
  const matched = new Map<string, Message>();
  if (!trackedIds.size || !messages.length) return matched;

  for (let index = messages.length - 1; index >= 0; index--) {
    const entry = messages[index];
    if (!entry || !trackedIds.has(entry.id) || matched.has(entry.id)) continue;
    matched.set(entry.id, entry);
    if (matched.size === trackedIds.size) break;
  }
  return matched;
}
