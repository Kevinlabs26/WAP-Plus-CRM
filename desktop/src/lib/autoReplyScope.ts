import type { ChatPreview, Contact } from "../types/crm";
import { displayPhone } from "./utils.ts";

export type AutoReplyMode = "auto" | "manual";
export type AutoReplyChats = { chats: ChatPreview[]; contacts: Contact[] };
let cachedIdentities: { state: AutoReplyChats; ids: Map<string, string> } | undefined;

function chatIdentities(state?: AutoReplyChats) {
  if (!state?.chats || !state.contacts) return;
  if (cachedIdentities?.state.chats === state.chats && cachedIdentities.state.contacts === state.contacts) return cachedIdentities.ids;
  const contacts = new Map(state.contacts.map(contact => [contact.id, contact]));
  const ids = new Map<string, string>();
  for (const chat of state.chats) {
    const contact = contacts.get(chat.contactId);
    if (!contact || chat.localOnly || chat.isGroup || contact.isGroup || contact.channelAddress?.endsWith("@g.us")) continue;
    const phone = displayPhone(contact.phone?.replace(/[ ()-]/g, "")) || displayPhone(contact.channelAddress);
    if (phone) ids.set(chat.id, phone);
  }
  cachedIdentities = { state: { chats: state.chats, contacts: state.contacts }, ids };
  return ids;
}

export interface AutoReplyScopeSettings {
  aiReplyMode: string;
  aiAutoReplyPaused?: boolean;
  aiAutoReplyDisabled?: boolean;
  aiAutoReplyManualChatIds?: string[];
  aiAutoReplyModeByChatId?: Record<string, AutoReplyMode>;
  chatFolders?: { id: string; name: string; parentId?: string; chatIds: string[]; autoReplyMode?: AutoReplyMode; systemType?: string; scope?: { type: "all" | "account" } }[];
  chatFolderClones?: { folderId: string; sourceChatId: string }[];
  leadInbox?: { collectedChatIds?: string[]; dismissedChatIds?: string[] };
}

type AutoReplyScopeState = AutoReplyChats & { settings: AutoReplyScopeSettings };

/** Undefined means a policy change may affect the whole backlog. */
export function affectedAutoReplyChatIds(state: AutoReplyScopeState, previous: AutoReplyScopeState): ReadonlySet<string> | undefined {
  const before = previous.settings;
  const after = state.settings;
  if (after.aiReplyMode !== before.aiReplyMode || after.aiAutoReplyPaused !== before.aiAutoReplyPaused ||
      after.aiAutoReplyDisabled !== before.aiAutoReplyDisabled ||
      after.aiAutoReplyModeByChatId !== before.aiAutoReplyModeByChatId ||
      after.aiAutoReplyManualChatIds !== before.aiAutoReplyManualChatIds) return undefined;

  const affected = new Set<string>();
  const shared = new Set<string>();
  const oldFolders = before.chatFolders || [];
  const folders = after.chatFolders || [];
  if (folders.length !== oldFolders.length) return undefined;
  const oldById = new Map(oldFolders.map(folder => [folder.id, folder]));
  const sharedFolderIds = new Set<string>();
  for (const folder of folders) {
    const old = oldById.get(folder.id);
    if (!old || folder.autoReplyMode !== old.autoReplyMode || folder.parentId !== old.parentId ||
        folder.systemType !== old.systemType || folder.scope?.type !== old.scope?.type) return undefined;
    const sharesPerson = folder.scope?.type === "all" && !folder.systemType;
    if (sharesPerson) sharedFolderIds.add(folder.id);
    if (folder.chatIds === old.chatIds) continue;
    collectChangedMembers(old.chatIds, folder.chatIds, sharesPerson ? shared : affected);
  }
  if (after.chatFolderClones !== before.chatFolderClones) {
    const cloneKey = (clone: { folderId: string; sourceChatId: string }) => `${clone.folderId}\0${clone.sourceChatId}`;
    const changed = new Set<string>();
    collectChangedMembers((before.chatFolderClones || []).map(cloneKey), (after.chatFolderClones || []).map(cloneKey), changed);
    for (const key of changed) {
      const separator = key.indexOf("\0");
      const ids = sharedFolderIds.has(key.slice(0, separator)) ? shared : affected;
      ids.add(key.slice(separator + 1));
    }
  }
  if (after.leadInbox !== before.leadInbox) {
    collectChangedMembers(before.leadInbox?.collectedChatIds, after.leadInbox?.collectedChatIds, affected);
    collectChangedMembers(before.leadInbox?.dismissedChatIds, after.leadInbox?.dismissedChatIds, affected);
  }
  if (shared.size) {
    const oldIdentities = chatIdentities(previous);
    const identities = chatIdentities(state);
    const phones = new Set<string>();
    for (const id of shared) {
      affected.add(id);
      const oldPhone = oldIdentities?.get(id);
      const phone = identities?.get(id);
      if (oldPhone) phones.add(oldPhone);
      if (phone) phones.add(phone);
    }
    for (const [id, phone] of identities || []) if (phones.has(phone)) affected.add(id);
  }
  return affected;
}

function collectChangedMembers(before: string[] | undefined, after: string[] | undefined, changed: Set<string>) {
  if (before === after) return;
  const old = new Set(before);
  const current = new Set(after);
  for (const id of old) if (!current.has(id)) changed.add(id);
  for (const id of current) if (!old.has(id)) changed.add(id);
}

export function resolveAutoReplyScope(settings: AutoReplyScopeSettings, chatId: string, isGroup = false, state?: AutoReplyChats) {
  if (settings.aiAutoReplyPaused || settings.aiAutoReplyDisabled) return { mode: "manual" as const, source: "paused" as const };
  const override = settings.aiAutoReplyManualChatIds?.includes(chatId)
    ? "manual" : settings.aiAutoReplyModeByChatId?.[chatId];
  if (override === "auto" || override === "manual") return { mode: override, source: "chat" as const };
  // Group automation must be enabled per chat; inheriting global/folder auto would surprise existing users.
  if (isGroup) return { mode: "manual" as const, source: "group" as const };
  const cloneFolders = new Set(settings.chatFolderClones?.filter(item => item.sourceChatId === chatId).map(item => item.folderId));
  const all = settings.chatFolders || [];
  const byId = new Map(all.map(folder => [folder.id, folder]));
  const identities = chatIdentities(state);
  const identity = identities?.get(chatId);
  const matches = (id: string) => !!identity && identities?.get(id) === identity;
  const siblingCloneFolders = new Set(settings.chatFolderClones?.filter(item => matches(item.sourceChatId)).map(item => item.folderId));
  const memberFolders = all.filter(folder => folder.chatIds.includes(chatId) || cloneFolders.has(folder.id) ||
    folder.scope?.type === "all" && !folder.systemType && (folder.chatIds.some(matches) || siblingCloneFolders.has(folder.id)));
  const leadRoot = all.find(folder => folder.systemType === "leadInbox");
  const inLeadTree = (folderId: string) => {
    let folder = byId.get(folderId);
    const seen = new Set<string>();
    while (folder && !seen.has(folder.id)) {
      if (folder.id === leadRoot?.id) return true;
      seen.add(folder.id);
      folder = folder.parentId ? byId.get(folder.parentId) : undefined;
    }
    return false;
  };
  const assignedOutsideLead = memberFolders.some(folder => folder.chatIds.includes(chatId) && !inLeadTree(folder.id));
  if (leadRoot && settings.leadInbox?.collectedChatIds?.includes(chatId) &&
      !settings.leadInbox.dismissedChatIds?.includes(chatId) && !assignedOutsideLead) {
    memberFolders.push(leadRoot);
  }
  const folders = memberFolders.flatMap(member => {
    const seen = new Set<string>();
    let folder: typeof member | undefined = member;
    while (folder && !seen.has(folder.id)) {
      seen.add(folder.id);
      if (folder.autoReplyMode === "auto" || folder.autoReplyMode === "manual") return [folder];
      folder = folder.parentId ? byId.get(folder.parentId) : undefined;
    }
    return [];
  });
  const folder = folders.find(item => item.autoReplyMode === "manual") || folders[0];
  if (folder) return { mode: folder.autoReplyMode!, source: "folder" as const, folderName: folder.name };
  return { mode: settings.aiReplyMode === "auto" ? "auto" as const : "manual" as const, source: "default" as const };
}
