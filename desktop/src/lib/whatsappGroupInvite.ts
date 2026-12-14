const INVITE_RE =
  /(?:https?:\/\/)?(?:www\.)?chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9_-]+)/i;
const INVITES_RE =
  /(?:https?:\/\/)?(?:www\.)?chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9_-]+)/gi;

export function whatsAppGroupInviteUrl(link: string): string | undefined {
  try {
    const url = new URL(link);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.port ||
        (url.hostname !== "chat.whatsapp.com" && url.hostname !== "www.chat.whatsapp.com")) return;
    const code = url.pathname.match(/^\/(?:invite\/)?([A-Za-z0-9_-]{8,64})\/?$/i)?.[1];
    if (code) return `https://chat.whatsapp.com/${code}`;
  } catch {
    return undefined;
  }
}

export function extractWhatsAppInvite(text: string): string {
  const match = String(text || "").match(INVITE_RE);
  return match?.[0] || "";
}

export function extractWhatsAppInvites(text: string): string[] {
  const seen = new Set<string>();
  const links: string[] = [];
  for (const match of String(text || "").matchAll(INVITES_RE)) {
    const code = match[1];
    const key = code.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    links.push(`https://chat.whatsapp.com/${code}`);
  }
  return links;
}
