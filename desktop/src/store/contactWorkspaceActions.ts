import type { ChatPreview, Contact, Message } from "@/types/crm";
import type { SettingsShape } from "./settingsDefaults";
import { setChatDraftValue } from "@/lib/chatDrafts";
import { buildPersonThreadRows } from "@/lib/personThreads";

export type OpenContactWorkspaceOptions = {
  focusMessageId?: string;
  prefillDraft?: string;
  chatId?: string;
  // A message can belong to a different account than its shared chat record.
  accountId?: string;
  // Search can lead to a synced contact copy without a conversation.
  preferConversation?: boolean;
};

type WorkspaceState = {
  contacts: Contact[];
  chats: ChatPreview[];
  messages: Message[];
  settings: SettingsShape;
  selectedPhoneId: string | null;
  selectedContactId: string | null;
  selectedChatId: string | null;
  selectedThreadAccount: { chatId: string; accountId: string } | null;
  activeNav: "chats";
  focusMessageId: string | null;
  draftReplyByChatId: Record<string, string>;
  crmPanelCollapsed: boolean;
};

type WorkspaceDeps = {
  getState: () => WorkspaceState;
  setState: (patch: Partial<WorkspaceState>) => void;
  scheduleStatsRecompute: () => void;
  persist: () => void;
};

export function createContactWorkspaceActions({
  getState,
  setState,
  scheduleStatsRecompute,
  persist,
}: WorkspaceDeps) {
  return {
    openContactWorkspace(
      contactId: string,
      opts?: OpenContactWorkspaceOptions
    ) {
      const state = getState();
      let contact = state.contacts.find((item) => item.id === contactId);
      if (!contact) return;

      const contactOwner = contact.accountId || contact.boundPhoneId;
      const requestedChat = opts?.chatId
        ? state.chats.find((item) => item.id === opts.chatId && item.contactId === contactId)
        : undefined;
      const requestedOwner = opts?.accountId || requestedChat?.accountId || requestedChat?.phoneId || contactOwner;
      let owner =
        requestedOwner ||
        state.settings.liveBaileysAccountId ||
        state.settings.activeAccountId ||
        "wa-default";
      let chats = state.chats;
      let chat = requestedChat || chats.find(
        (item) =>
          item.contactId === contactId &&
          (item.accountId || item.phoneId || owner) === owner
      );

      if (opts?.preferConversation && !opts.accountId && state.settings.sendChannel === "baileys" &&
          !(requestedOwner && chat?.hasMessageHistory === true)) {
        const isGroup = contact.isGroup || contact.channelAddress?.endsWith("@g.us");
        const activeThreads = buildPersonThreadRows({
          contacts: state.contacts,
          chats,
          messages: state.messages,
          seed: contact,
        })
          .filter((row) => row.hasActivity && (!isGroup || row.contactId === contactId));
        const thread = activeThreads.find((row) => row.chatId === chat?.id && row.accountId === requestedOwner)
          || activeThreads.find((row) => row.contactId === contactId && row.accountId === requestedOwner)
          || activeThreads[0];
        if (thread) {
          const threadChat = chats.find((item) => item.id === thread.chatId);
          const threadContact = state.contacts.find((item) => item.id === thread.contactId);
          if (threadChat && threadContact) {
            chat = threadChat;
            contact = threadContact;
            contactId = threadContact.id;
            owner = thread.accountId;
          }
        }
      }

      if (!chat) {
        const baseChatId = `bridge-chat-${contact.id}`;
        const requestedId = opts?.chatId;
        const availableRequestedId = !chats.some((item) => item.id === requestedId) ? requestedId : undefined;
        const fallbackChatId = chats.some((item) => item.id === baseChatId) ? `${baseChatId}-${owner}` : baseChatId;
        chat = {
          id: availableRequestedId || fallbackChatId,
          contactId: contact.id,
          contactName: contact.name,
          lastMessage: "",
          unread: 0,
          updatedAt: new Date().toISOString(),
          phoneId: owner,
          accountId: owner,
        };
        chats = [chat, ...chats];
      } else if (!chat.accountId && (chat.phoneId || contact.accountId || contact.boundPhoneId || owner) === owner) {
        chats = chats.map((item) =>
          item.id === chat!.id
            ? { ...item, accountId: owner, phoneId: owner }
            : item
        );
        chat = chats.find((item) => item.id === chat!.id)!;
      }

      const selectedContactOwner = contact.accountId || contact.boundPhoneId;
      const selectedChatId = chat.id;
      const opensSpecificThread = Boolean(opts?.chatId || opts?.preferConversation);
      const matchesOwner = (item: ChatPreview) =>
        item.contactId === contactId &&
        (!opensSpecificThread || item.id === selectedChatId) &&
        (item.accountId || item.phoneId || selectedContactOwner || owner) === owner;
      const shouldClearUnread = chats.some((item) => matchesOwner(item) && item.unread > 0);
      const nextChats = shouldClearUnread
        ? chats.map((item) =>
            matchesOwner(item) ? { ...item, unread: 0 } : item
          )
        : chats;
      const chatsChanged = nextChats !== state.chats;
      const draftReplyByChatId =
        opts?.prefillDraft === undefined
          ? state.draftReplyByChatId
          : setChatDraftValue(
              state.draftReplyByChatId,
              chat.id,
              opts.prefillDraft
            );

      setState({
        selectedContactId: contactId,
        selectedPhoneId: contact.boundPhoneId ?? state.selectedPhoneId,
        selectedChatId,
        selectedThreadAccount: { chatId: selectedChatId, accountId: owner },
        activeNav: "chats",
        focusMessageId: opts?.focusMessageId ?? null,
        draftReplyByChatId,
        crmPanelCollapsed: false,
        chats: nextChats,
      });
      scheduleStatsRecompute();
      if (chatsChanged) persist();
    },
  };
}
