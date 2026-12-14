/**
 * Multi-account view and send scoping helpers (pure functions outside appStore).
 */
import type { AccountViewMode, FolderScope } from "../types/account.ts";
import type { ChatPreview, Contact } from "../types/crm.ts";
import { DEFAULT_ACCOUNT_ID } from "../types/account.ts";

const LEAD_INBOX_FOLDER_ID = "__lead_inbox__";

export function hasDedicatedDefaultAccountSlot(
  accounts?: readonly { id: string }[] | null
): boolean {
  return Boolean(accounts?.some((account) => account.id === DEFAULT_ACCOUNT_ID));
}

export function resolveEntityAccountId(
  accountId?: string | null,
  fallback = DEFAULT_ACCOUNT_ID
): string {
  const id = (accountId || "").trim();
  return id || fallback;
}

/**
 * Resolve the set of account IDs visible for a given view account.
 * Legacy single-session `wa-default` records are merged into `liveAccountId` only when
 * `wa-default` does not exist as a dedicated account slot.
 */
export function accountIdsInSameBucket(
  viewAccountId: string,
  liveAccountId?: string | null,
  hasDefaultAccountSlot = false
): Set<string> {
  const set = new Set<string>();
  const view = (viewAccountId || "").trim() || DEFAULT_ACCOUNT_ID;
  const live = (liveAccountId || "").trim();
  set.add(view);
  if (hasDefaultAccountSlot) return set;
  // Compatibility fallback only when no dedicated wa-default slot exists in waAccounts.
  const viewingLive = !live || view === live || view === DEFAULT_ACCOUNT_ID;
  if (viewingLive) {
    if (live) set.add(live);
    set.add(DEFAULT_ACCOUNT_ID);
  }
  return set;
}

export function contactInView(
  contact: Contact,
  view: AccountViewMode,
  fallbackAccountId = DEFAULT_ACCOUNT_ID,
  liveAccountId?: string | null,
  hasDefaultAccountSlot = false
): boolean {
  if (view.type === "all") return true;
  const owner = resolveEntityAccountId(contact.accountId, fallbackAccountId);
  const bucket = accountIdsInSameBucket(
    view.accountId,
    liveAccountId || fallbackAccountId,
    hasDefaultAccountSlot
  );
  return bucket.has(owner);
}

export function chatInView(
  chat: ChatPreview,
  view: AccountViewMode,
  fallbackAccountId = DEFAULT_ACCOUNT_ID,
  liveAccountId?: string | null,
  hasDefaultAccountSlot = false
): boolean {
  if (view.type === "all") return true;
  // Prefer accountId; legacy entries may still carry phoneId.
  const owner = resolveEntityAccountId(
    chat.accountId || chat.phoneId,
    fallbackAccountId
  );
  const bucket = accountIdsInSameBucket(
    view.accountId,
    liveAccountId || fallbackAccountId,
    hasDefaultAccountSlot
  );
  return bucket.has(owner);
}

export function folderScopesMatch(source?: FolderScope, target?: FolderScope): boolean {
  return source?.type === target?.type &&
    (source?.type !== "account" || (target?.type === "account" && source.accountId === target.accountId));
}

/** Determine whether a sidebar folder belongs in the active account view. */
export function folderVisibleInAccountView(opts: {
  scope: FolderScope | undefined;
  viewMode: AccountViewMode;
  dataAccountId: string;
  allowLegacyDefaultAlias?: boolean;
  isLeadTree?: boolean;
}): boolean {
  if (opts.isLeadTree) return true;
  if (opts.viewMode.type === "all") return true;
  if (!opts.scope || opts.scope.type === "account") {
    const ownerAccountId =
      opts.scope?.type === "account" ? opts.scope.accountId : opts.dataAccountId;
    const bucket = accountIdsInSameBucket(
      opts.viewMode.accountId,
      opts.dataAccountId,
      !opts.allowLegacyDefaultAlias
    );
    return bucket.has(ownerAccountId);
  }
  return false;
}

/**
 * Remove folders and clones scoped strictly to a deleted account slot.
 */
export function removeAccountScopedFolders<
  F extends { id: string; parentId?: string; systemType?: string; scope?: FolderScope },
  C extends { folderId: string },
>(
  folders: readonly F[],
  clones: readonly C[],
  accountId: string
): { chatFolders: F[]; chatFolderClones: C[]; removedCount: number } {
  const removedIds = new Set(
    folders
      .filter(
        (folder) =>
          folder.id !== LEAD_INBOX_FOLDER_ID &&
          folder.systemType !== "leadInbox" &&
          folder.scope?.type === "account" &&
          folder.scope.accountId === accountId
      )
      .map((folder) => folder.id)
  );
  if (!removedIds.size) {
    return {
      chatFolders: [...folders],
      chatFolderClones: [...clones],
      removedCount: 0,
    };
  }
  const chatFolders = folders
    .filter((folder) => !removedIds.has(folder.id))
    .map((folder) =>
      folder.parentId && removedIds.has(folder.parentId)
        ? { ...folder, parentId: undefined }
        : folder
    );
  const chatFolderClones = clones.filter((clone) => !removedIds.has(clone.folderId));
  return { chatFolders, chatFolderClones, removedCount: removedIds.size };
}

/** Send identity defaults to the chat's owner account unless locked. */
export function resolveSendAccountId(opts: {
  chatAccountId?: string | null;
  activeAccountId: string;
  lockSendToActive?: boolean;
}): string {
  if (opts.lockSendToActive) return opts.activeAccountId;
  return resolveEntityAccountId(opts.chatAccountId, opts.activeAccountId);
}
