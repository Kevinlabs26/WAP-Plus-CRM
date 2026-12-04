import type { ChatPreview, Contact, PhoneDevice } from "@/types/crm";

type ContactCreationState = {
  contacts: Contact[];
  chats: ChatPreview[];
  phones: PhoneDevice[];
};

type ContactCreationDeps = {
  setState: (
    updater: (state: ContactCreationState) => Partial<ContactCreationState>
  ) => void;
  setSelection: (contactId: string, chatId: string) => void;
  setActiveChats: () => void;
  logActivity: (contactId: string, detail?: string) => void;
  recomputeStats: () => void;
  persist: (immediate?: boolean) => void;
  resolveStage: (stage: string | undefined) => string;
};

export function createLocalContact(input: Omit<Contact, "id">, stage: string): Contact {
  return { ...input, id: `c-${crypto.randomUUID()}`, stage };
}

export function localContactChat(contact: Contact, updatedAt: string, fallbackPhoneId = ""): ChatPreview {
  return {
    id: `chat-${contact.id}`,
    contactId: contact.id,
    contactName: contact.name,
    lastMessage: "",
    unread: 0,
    updatedAt,
    phoneId: contact.boundPhoneId || fallbackPhoneId,
    accountId: contact.accountId || contact.boundPhoneId || fallbackPhoneId,
  };
}

export function createContactCreationActions({
  setState,
  setSelection,
  setActiveChats,
  logActivity,
  recomputeStats,
  persist,
  resolveStage,
}: ContactCreationDeps) {
  return {
    addContact(input: Omit<Contact, "id">) {
      const contact = createLocalContact(input, resolveStage(input.stage));
      setState((state) => ({
        contacts: [...state.contacts, contact],
        chats: [localContactChat(contact, new Date().toISOString(), state.phones[0]?.id), ...state.chats],
      }));
      setSelection(contact.id, `chat-${contact.id}`);
      setActiveChats();
      logActivity(contact.id, input.source ? `来源 ${input.source}` : undefined);
      recomputeStats();
      persist();
    },
    /** 批量导入：静默建联系人+会话行，不跳转不逐条通知 */
    importContacts(contacts: Omit<Contact, "id">[]) {
      if (!contacts.length) return 0;
      const now = new Date().toISOString();
      const newContacts: Contact[] = contacts.map((input) => ({
        ...input,
        id: `c-import-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        stage: resolveStage(input.stage),
        tags: input.tags || [],
      }));
      const newChats = newContacts.map(contact => localContactChat(contact, now));
      setState((state) => ({
        contacts: [...state.contacts, ...newContacts],
        chats: [...newChats, ...state.chats],
      }));
      recomputeStats();
      // 批量导入完成后立即落盘，不能只依赖 1.4 秒防抖保存。
      persist(true);
      return newContacts.length;
    },
  };
}
