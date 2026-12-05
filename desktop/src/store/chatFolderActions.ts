import type { FolderScope } from "@/types/account";
import type { SettingsChatFolder, SettingsShape } from "./settingsDefaults";
import { LEAD_INBOX_FOLDER_ID } from "./settingsDefaults";
import { normalizeLocale, translate, type TranslationKey } from "../i18n/runtime.ts";

type FolderSettings = Pick<SettingsShape, "chatFolders" | "chatFolderClones" | "leadInbox">;

type FolderStoreDeps = {
  getSettings: () => SettingsShape;
  updateSettings: (
    patch: Partial<FolderSettings>,
    options?: { deferPersist?: boolean }
  ) => void;
  pushToast: (message: string, tone?: "info" | "success" | "error") => void;
};

export function folderMembershipPatch(
  settings: FolderSettings,
  chatIds: ReadonlySet<string>,
  folderId: string | null,
  removeClones = false
): Partial<FolderSettings> | undefined {
  if (!chatIds.size) return;
  const folders = settings.chatFolders || [];
  const byId = new Map(folders.map(folder => [folder.id, folder]));
  if (folderId && !byId.has(folderId)) return;
  const insideLeadTree = (id: string | null) => {
    let current = id ? byId.get(id) : undefined;
    const seen = new Set<string>();
    while (current && !seen.has(current.id)) {
      if (current.id === LEAD_INBOX_FOLDER_ID) return true;
      seen.add(current.id);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return false;
  };
  const filed = new Set<string>();
  const filedUnderLead = new Set<string>();
  const nextFolders = folders.map(folder => {
    const inLeadTree = insideLeadTree(folder.id);
    const kept = folder.chatIds.filter(id => {
      if (!chatIds.has(id)) return true;
      filed.add(id);
      if (inLeadTree) filedUnderLead.add(id);
      return false;
    });
    const next = folder.id === folderId ? [...kept, ...chatIds] : kept;
    return next.length === folder.chatIds.length && next.every((id, index) => id === folder.chatIds[index])
      ? folder : { ...folder, chatIds: next };
  });
  const nextClones = (settings.chatFolderClones || []).filter(clone =>
    !chatIds.has(clone.sourceChatId) || (!removeClones && clone.folderId !== folderId)
  );
  const collected = new Set(settings.leadInbox.collectedChatIds);
  const movedLeads = new Set([...chatIds].filter(id => collected.has(id) && (filedUnderLead.has(id) || !filed.has(id))));
  const dismissed = settings.leadInbox.dismissedChatIds;
  const nextDismissed = movedLeads.size ? (insideLeadTree(folderId)
    ? dismissed.filter(id => !movedLeads.has(id))
    : [...new Set([...dismissed, ...movedLeads])].slice(-20_000)) : dismissed;
  return {
    ...(nextFolders.some((folder, index) => folder !== folders[index]) ? { chatFolders: nextFolders } : {}),
    ...(nextClones.length !== (settings.chatFolderClones || []).length ? { chatFolderClones: nextClones } : {}),
    ...(nextDismissed !== dismissed ? { leadInbox: { ...settings.leadInbox, dismissedChatIds: nextDismissed } } : {}),
  };
}

function sameFolderScope(source: SettingsChatFolder, target: SettingsChatFolder): boolean {
  return source.scope?.type === target.scope?.type &&
    (source.scope?.type !== "account" ||
      (target.scope?.type === "account" && source.scope.accountId === target.scope.accountId));
}

export function canMoveChatFolderToParent(
  folders: readonly SettingsChatFolder[],
  folderId: string,
  parentId?: string
): boolean {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const source = byId.get(folderId);
  const parent = parentId ? byId.get(parentId) : undefined;
  if (!source || (parentId && !parent) || source.parentId === parentId) return false;

  const isInLeadTree = (folder: SettingsChatFolder) => {
    const seen = new Set<string>();
    let current: SettingsChatFolder | undefined = folder;
    while (current && !seen.has(current.id)) {
      if (current.id === LEAD_INBOX_FOLDER_ID || current.systemType === "leadInbox") return true;
      seen.add(current.id);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return false;
  };
  if (isInLeadTree(source) || (parent && (isInLeadTree(parent) || !sameFolderScope(source, parent)))) return false;

  const seen = new Set<string>();
  let current: SettingsChatFolder | undefined = parent;
  while (current) {
    if (current.id === source.id || seen.has(current.id)) return false;
    seen.add(current.id);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return true;
}

export function canPlaceChatFolderBeside(
  folders: readonly SettingsChatFolder[],
  source: SettingsChatFolder,
  target: SettingsChatFolder
): boolean {
  return source.id !== target.id && !source.systemType && !target.systemType &&
    sameFolderScope(source, target) &&
    (source.parentId === target.parentId || canMoveChatFolderToParent(folders, source.id, target.parentId));
}

export function createChatFolderActions({
  getSettings,
  updateSettings,
  pushToast,
}: FolderStoreDeps) {
  const t = (
    key: TranslationKey,
    params?: Record<string, string | number>
  ) => translate(normalizeLocale(getSettings().uiLanguage), key, params);

  return {
    createChatFolder(name: string, parentId?: string | null): string | null {
      const title = name.trim();
      if (!title) {
        pushToast(t("folder.toastNameRequired"), "error");
        return null;
      }
      const folders = getSettings().chatFolders || [];
      const id = `folder-${crypto.randomUUID()}`;
      const nextSort =
        folders.reduce((max, folder) => Math.max(max, folder.sort || 0), -1) + 1;
      const settings = getSettings();
      const view = settings.accountViewMode || { type: "all" as const };
      const scope: FolderScope =
        view.type === "account"
          ? { type: "account", accountId: view.accountId }
          : view.type === "all"
            ? { type: "all" }
            : { type: "account", accountId: settings.activeAccountId };
      const parent = parentId
        ? folders.find((folder) => folder.id === parentId)
        : undefined;
      if (parentId && !parent) {
        pushToast(t("folder.toastNotFound"), "error");
        return null;
      }
      updateSettings({
        chatFolders: [
          ...folders.map(folder => folder.id === parent?.id ? { ...folder, collapsed: false } : folder),
          {
            id,
            name: title,
            ...(parent ? { parentId: parent.id } : {}),
            sort: nextSort,
            collapsed: false,
            chatIds: [],
            scope: parent?.scope || scope,
          },
        ],
      });
      pushToast(t("folder.toastCreated", { name: title }), "success");
      return id;
    },

    renameChatFolder(folderId: string, name: string) {
      const title = name.trim();
      if (!title) return;
      updateSettings({
        chatFolders: getSettings().chatFolders.map((folder) =>
          folder.id === folderId ? { ...folder, name: title } : folder
        ),
      });
    },

    deleteChatFolder(folderId: string) {
      if (folderId === LEAD_INBOX_FOLDER_ID) return;
      const folders = getSettings().chatFolders || [];
      const deleted = folders.find((folder) => folder.id === folderId);
      const nextFolders = folders
        .filter((folder) => folder.id !== folderId)
        .map((folder) =>
          folder.parentId === folderId
            ? {
                ...folder,
                ...(deleted?.parentId
                  ? { parentId: deleted.parentId }
                  : { parentId: undefined }),
              }
            : folder
        );
      const nextClones = (getSettings().chatFolderClones || []).filter(
        (clone) => clone.folderId !== folderId
      );
      updateSettings({ chatFolders: nextFolders, chatFolderClones: nextClones });
      pushToast(t("folder.toastDeleted"), "info");
    },

    clearChatFolder(folderId: string) {
      const settings = getSettings();
      const folder = (settings.chatFolders || []).find((item) => item.id === folderId);
      updateSettings({
        chatFolders: (settings.chatFolders || []).map((folder) =>
          folder.id === folderId ? { ...folder, chatIds: [] } : folder
        ),
        chatFolderClones: (settings.chatFolderClones || []).filter(
          (clone) => clone.folderId !== folderId
        ),
        ...(folderId === LEAD_INBOX_FOLDER_ID ? {
          leadInbox: {
            ...settings.leadInbox,
            dismissedChatIds: [...new Set([
              ...settings.leadInbox.dismissedChatIds,
              ...settings.leadInbox.collectedChatIds,
              ...(folder?.chatIds || []),
            ])].slice(-20_000),
          },
        } : {}),
      });
      pushToast(t("folder.toastCleared"), "info");
    },

    toggleChatFolderCollapsed(folderId: string) {
      updateSettings({
        chatFolders: getSettings().chatFolders.map((folder) =>
          folder.id === folderId
            ? { ...folder, collapsed: !folder.collapsed }
            : folder
        ),
      });
    },

    moveChatFolderToParent(folderId: string, parentId: string): boolean {
      const folders = getSettings().chatFolders || [];
      const source = folders.find((folder) => folder.id === folderId);
      const parent = folders.find((folder) => folder.id === parentId);
      if (!source || !parent || !canMoveChatFolderToParent(folders, folderId, parentId)) {
        pushToast(t("folder.toastMoveFailed"), "error");
        return false;
      }
      const sort = folders
        .filter((folder) => folder.parentId === parentId)
        .reduce((max, folder) => Math.max(max, folder.sort || 0), -1) + 1;
      updateSettings({
        chatFolders: folders.map((folder) =>
          folder.id === folderId ? { ...folder, parentId, sort } :
            folder.id === parentId ? { ...folder, collapsed: false } : folder
        ),
      });
      pushToast(t("folder.toastFolderMoved", { name: source.name, parent: parent.name }), "success");
      return true;
    },

    reorderChatFolder(folderId: string, targetFolderId: string, after = false) {
      if (!folderId || folderId === targetFolderId) return;
      const folders = getSettings().chatFolders || [];
      const source = folders.find((folder) => folder.id === folderId);
      const target = folders.find((folder) => folder.id === targetFolderId);
      if (!source || !target || !canPlaceChatFolderBeside(folders, source, target)) return;

      const parentId = target.parentId;
      const siblings = folders
        .filter(folder => folder.id !== source.id && !folder.systemType &&
          folder.parentId === parentId && sameFolderScope(folder, target))
        .sort((a, b) =>
          parentId
            ? (b.sort || 0) - (a.sort || 0) || a.name.localeCompare(b.name, "zh")
            : (a.sort || 0) - (b.sort || 0) || a.name.localeCompare(b.name, "zh")
        );
      const to = siblings.findIndex((folder) => folder.id === targetFolderId);
      if (to < 0) return;
      siblings.splice(to + (after ? 1 : 0), 0, source);
      const sortById = new Map(
        siblings.map((folder, index) => [
          folder.id,
          parentId ? siblings.length - index : index,
        ])
      );
      updateSettings({
        chatFolders: folders.map((folder) =>
          sortById.has(folder.id)
            ? { ...folder, ...(folder.id === folderId ? { parentId } : {}), sort: sortById.get(folder.id)! }
            : folder
        ),
      });
    },

    moveChatToFolder(chatId: string, folderId: string | null, options?: { removeClones?: boolean; deferPersist?: boolean }) {
      if (!chatId) return;
      const patch = folderMembershipPatch(getSettings(), new Set([chatId]), folderId, options?.removeClones);
      if (patch) updateSettings(patch, { deferPersist: options?.deferPersist });
    },

    removeChatFromFolder(chatId: string, folderId: string): boolean {
      const settings = getSettings();
      const byId = new Map(settings.chatFolders.map(folder => [folder.id, folder]));
      let folder = byId.get(folderId);
      const seen = new Set<string>();
      while (folder && !seen.has(folder.id)) {
        if (folder.systemType === "leadInbox") return false;
        seen.add(folder.id);
        folder = folder.parentId ? byId.get(folder.parentId) : undefined;
      }
      const target = byId.get(folderId);
      const wasPrimary = !!target?.chatIds.includes(chatId);
      const hadClone = (settings.chatFolderClones || []).some(clone => clone.folderId === folderId && clone.sourceChatId === chatId);
      if (!target || !chatId || !wasPrimary && !hadClone) return false;
      updateSettings({
        chatFolders: settings.chatFolders.map(item => item.id === folderId ? { ...item, chatIds: item.chatIds.filter(id => id !== chatId) } : item),
        chatFolderClones: (settings.chatFolderClones || []).filter(clone => !(clone.folderId === folderId && clone.sourceChatId === chatId)),
      });
      return true;
    },

    moveChatsToFolders(assignments: { chatId: string; folderId: string }[]) {
      const settings = getSettings();
      const folders = settings.chatFolders || [];
      const byId = new Map(folders.map(folder => [folder.id, folder]));
      const insideLeadTree = (id: string | null) => {
        let current = id ? byId.get(id) : undefined;
        const seen = new Set<string>();
        while (current && !seen.has(current.id)) {
          if (current.id === LEAD_INBOX_FOLDER_ID || current.systemType === "leadInbox") return true;
          seen.add(current.id);
          current = current.parentId ? byId.get(current.parentId) : undefined;
        }
        return false;
      };
      const targets = new Map<string, string>();
      for (const { chatId, folderId } of assignments) {
        if (chatId && byId.has(folderId) && !insideLeadTree(folderId)) targets.set(chatId, folderId);
      }
      if (!targets.size) return 0;

      const moving = new Set(targets.keys());
      const wasLead = new Set([...moving].filter(chatId =>
        settings.leadInbox.collectedChatIds.includes(chatId) &&
        (folders.some(folder => insideLeadTree(folder.id) && folder.chatIds.includes(chatId)) ||
          !folders.some(folder => folder.chatIds.includes(chatId)))
      ));
      const nextFolders = folders.map(folder => ({
        ...folder,
        chatIds: [
          ...folder.chatIds.filter(chatId => !moving.has(chatId)),
          ...[...targets].filter(([, targetId]) => targetId === folder.id).map(([chatId]) => chatId),
        ],
      }));
      const nextClones = (settings.chatFolderClones || []).filter(clone =>
        targets.get(clone.sourceChatId) !== clone.folderId
      );
      updateSettings({
        chatFolders: nextFolders,
        chatFolderClones: nextClones,
        ...(wasLead.size ? {
          leadInbox: {
            ...settings.leadInbox,
            dismissedChatIds: [...new Set([...settings.leadInbox.dismissedChatIds, ...wasLead])].slice(-20_000),
          },
        } : {}),
      });
      return targets.size;
    },

    cloneChatToFolder(chatId: string, folderId: string) {
      if (!chatId || !folderId) return;
      const folders = getSettings().chatFolders || [];
      const folder = folders.find((item) => item.id === folderId);
      if (!folder) {
        pushToast(t("folder.toastNotFound"), "error");
        return;
      }
      if (folder.chatIds.includes(chatId)) {
        pushToast(t("folder.toastAlreadyPrimary"), "info");
        return;
      }
      const clones = getSettings().chatFolderClones || [];
      if (clones.some((clone) => clone.folderId === folderId && clone.sourceChatId === chatId)) {
        pushToast(t("folder.toastCloneExists"), "info");
        return;
      }
      const id = `clone-${crypto.randomUUID()}`;
      updateSettings({
        chatFolderClones: [...clones, { id, folderId, sourceChatId: chatId }],
      });
      pushToast(t("folder.toastCloned", { name: folder.name }), "success");
    },

    removeChatFolderClone(cloneId: string) {
      updateSettings({
        chatFolderClones: (getSettings().chatFolderClones || []).filter(
          (clone) => clone.id !== cloneId
        ),
      });
    },
  };
}
