import type { ChatPreview, Contact } from "@/types/crm";
import { createLocalContact, localContactChat } from "./contactCreationActions.ts";

/** 一行一个号码；允许号码内部出现空格、横线、括号。 */
export function parseFolderPhoneEntries(rawText: string): string[] {
  return String(rawText || "")
    .split(/\r?\n|[,;，；]+/)
    .map((entry) => entry.replace(/\D/g, ""))
    .filter(Boolean);
}

export function planFolderPhoneImport(rawText: string, options: {
  contacts: Contact[];
  chats: ChatPreview[];
  folderAccountId?: string;
  defaultAccountId: string;
  selectedPhoneId: string | null;
  stage: string;
}) {
  const { folderAccountId, selectedPhoneId } = options;
  const contactsByNumber = new Map<string, Contact[]>();
  for (const contact of options.contacts) {
    if (folderAccountId && (contact.accountId || contact.boundPhoneId) !== folderAccountId) continue;
    const digits = (contact.phone || "").replace(/\D/g, "");
    if (!digits) continue;
    const matches = contactsByNumber.get(digits);
    if (matches) matches.push(contact);
    else contactsByNumber.set(digits, [contact]);
  }
  const chatsByContact = new Map<string, ChatPreview[]>();
  for (const chat of options.chats) {
    const matches = chatsByContact.get(chat.contactId);
    if (matches) matches.push(chat);
    else chatsByContact.set(chat.contactId, [chat]);
  }

  const seen = new Set<string>();
  const newContacts: Contact[] = [];
  const newChats: ChatPreview[] = [];
  const chatIds = new Set<string>();
  const now = new Date().toISOString();
  let matched = 0;
  let skipped = 0;
  for (const digits of parseFolderPhoneEntries(rawText)) {
    if (digits.length < 7 || digits.length > 15 || seen.has(digits)) {
      skipped++;
      continue;
    }
    seen.add(digits);
    const phone = `+${digits}`;
    const contacts = contactsByNumber.get(digits);
    if (!contacts) {
      const accountId = folderAccountId || options.defaultAccountId || selectedPhoneId || "baileys";
      const contact = createLocalContact({
        name: phone, phone, stage: options.stage, tags: [], notes: "",
        boundPhoneId: accountId, accountId, source: "分组导入",
      }, options.stage);
      const chat = localContactChat(contact, now);
      newContacts.push(contact);
      newChats.push(chat);
      chatIds.add(chat.id);
      continue;
    }

    matched++;
    // Move every matching thread, including placeholders and cross-account duplicates.
    for (const contact of contacts) {
      const existing = chatsByContact.get(contact.id) || [];
      const chats = existing.filter(chat => !folderAccountId ||
        (chat.accountId || chat.phoneId || contact.accountId || contact.boundPhoneId) === folderAccountId);
      if (chats.length) {
        for (const chat of chats) chatIds.add(chat.id);
        continue;
      }
      const bridgeChatId = `bridge-chat-${contact.id}`;
      const chat: ChatPreview = {
        ...localContactChat(contact, now, selectedPhoneId || "baileys"),
        id: existing.some(chat => chat.id === bridgeChatId) ? `${bridgeChatId}-${folderAccountId}` : bridgeChatId,
        contactName: contact.name || phone,
      };
      newChats.push(chat);
      chatIds.add(chat.id);
    }
  }
  return { newContacts, newChats, chatIds, result: { matched, created: newContacts.length, skipped } };
}
