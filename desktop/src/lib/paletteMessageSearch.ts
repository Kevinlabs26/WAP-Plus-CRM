import type { Message } from "@/types/crm";

type SearchText = { body: string; caption: string; file: string; recency: number };
type RankedMessage = { message: Message; score: number };
const searchTextByMessage = new WeakMap<Message, SearchText>();

function searchText(message: Message): SearchText {
  const cached = searchTextByMessage.get(message);
  if (cached) return cached;
  const timestamp = Date.parse(message.sentAt || "");
  const text = {
    body: (message.body || "").toLowerCase(),
    caption: (message.mediaCaption || "").toLowerCase(),
    file: (message.mediaFileName || "").toLowerCase(),
    recency: Number.isFinite(timestamp) ? Math.min(1.5, timestamp / 1e15) : 0,
  };
  searchTextByMessage.set(message, text);
  return text;
}

function compareRank(a: RankedMessage, b: RankedMessage) {
  return b.score - a.score || (b.message.sentAt || "").localeCompare(a.message.sentAt || "");
}

export function findPaletteMessages(memory: readonly Message[], disk: readonly Message[], query: string): Message[] {
  const byId = new Map<string, RankedMessage>();
  const maySpanFields = query.includes(" ");
  for (const message of memory) {
    const { body, caption, file, recency } = searchText(message);
    const bodyMatch = body.includes(query);
    const fileMatch = file.includes(query);
    const captionMatch = caption.includes(query);
    if (!bodyMatch && !fileMatch && !captionMatch &&
        !(maySpanFields && `${body} ${caption} ${file}`.includes(query))) continue;
    byId.set(message.id, {
      message, score: (fileMatch ? 4 : 0) + (bodyMatch ? body.startsWith(query) ? 3 : 2 : 0) + Number(captionMatch) + recency,
    });
  }
  for (const message of disk) {
    if (!message?.id || byId.has(message.id)) continue;
    const { body, caption, file, recency } = searchText(message);
    byId.set(message.id, {
      message, score: (file.includes(query) ? 4 : 0) +
        (body.startsWith(query) ? 3 : body.includes(query) ? 2 : 0) + Number(caption.includes(query)) + recency,
    });
  }

  const top: RankedMessage[] = [];
  const limit = 24;
  for (const entry of byId.values()) {
    if (top.length === limit && compareRank(entry, top[limit - 1]!) >= 0) continue;
    let low = 0;
    let high = top.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (compareRank(entry, top[middle]!) < 0) high = middle;
      else low = middle + 1;
    }
    top.splice(low, 0, entry);
    if (top.length > limit) top.pop();
  }
  return top.map(({ message }) => message);
}
