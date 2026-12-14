import type { ChatPreview, Contact, SalesStage } from "../../types/crm.ts";
import { DEFAULT_ACCOUNT_ID, type WaAccount } from "../../types/account.ts";
import { formatAccountDisplay } from "../../lib/accountLabels.ts";
import { accountIdsInSameBucket, resolveEntityAccountId } from "../../store/accountScope.ts";
import { applyExistingContactMatch, type ExistingPhoneMatch } from "../../lib/contactImportRowHelpers.ts";
import {
  applyImportNameRule,
  type ContactImportResult,
  type DuplicateHandlingMode,
  type ImportContactInput,
  type ImportNameRule,
  type ImportRowResult,
} from "../../lib/contactImport.ts";

/** Select all contacts linked to the target account via contact.accountId, boundPhoneId, or active chats. */
export function selectContactsInAccountScope(
  allContacts: readonly Contact[],
  allChats: readonly ChatPreview[],
  targetAccountId?: string | null,
  liveAccountId?: string | null,
  hasDefaultAccountSlot = false
): Contact[] {
  const scopedAccountId = (targetAccountId || "").trim();
  if (!scopedAccountId) return [...allContacts];
  const fallback = liveAccountId || DEFAULT_ACCOUNT_ID;
  const accountIds = accountIdsInSameBucket(scopedAccountId, fallback, hasDefaultAccountSlot);
  const contactIdsFromChats = new Set<string>();
  for (const chat of allChats) {
    if (
      chat.contactId &&
      accountIds.has(resolveEntityAccountId(chat.accountId || chat.phoneId, fallback))
    ) {
      contactIdsFromChats.add(chat.contactId);
    }
  }
  return allContacts.filter(
    (contact) =>
      contact.boundPhoneId === scopedAccountId ||
      contactIdsFromChats.has(contact.id) ||
      accountIds.has(resolveEntityAccountId(contact.accountId, fallback))
  );
}

export type ImportPreviewFilter = "all" | "ready" | "duplicates" | "invalid";

export type PlannedContactUpdate = {
  targetContactIds: string[];
  patch: Partial<Contact>;
  mergeTags?: string[];
  finalName: string;
  phoneE164: string;
};

export type ImportExecutionPlan = {
  contactsToCreate: Omit<Contact, "id">[];
  contactsToUpdate: PlannedContactUpdate[];
  cloudContacts: { name: string; phoneE164: string }[];
  cloudGroups?: ReadonlyMap<string, ImportExecutionPlan["cloudContacts"]>;
};

export function distributeContactImport(
  unscoped: ContactImportResult,
  accounts: ReadonlyMap<string, ReadonlyMap<string, ExistingPhoneMatch>>,
  overrides: Readonly<Record<number, string>>,
  duplicateMode: DuplicateHandlingMode,
  limits?: ReadonlyMap<string, number>
) {
  const targets = Array.from(accounts, ([id, matches]) => ({
    id,
    matches,
    limit: limits?.get(id),
    count: 0,
  }));
  const targetsById = new Map(targets.map(target => [target.id, target]));
  const rowAccounts = new Map<number, string>();
  const matchedRows = new Map<number, ImportRowResult>();
  const unassigned: ImportRowResult[] = [];

  for (const row of unscoped.created) {
    const phone = row.input!.phone!;
    const pinned = targetsById.get(overrides[row.line] ?? "");
    const target = pinned ?? targets.find(candidate => candidate.matches.has(phone));
    if (!target) {
      unassigned.push(row);
      continue;
    }
    const matched = applyExistingContactMatch(row, target.matches.get(phone));
    rowAccounts.set(row.line, target.id);
    matchedRows.set(row.line, matched);
    if (matched.status === "ready" || shouldUpdateDuplicateRow(matched, duplicateMode)) target.count += 1;
  }

  const fixedTargets = targets.filter(target => target.limit !== undefined);
  const automaticTargets = targets.filter(target => target.limit === undefined);
  let pendingCount = 0;
  for (const row of unassigned) {
    // Fill the requested amounts first. Any remaining rows are split between automatic accounts.
    const cappedTarget = fixedTargets.find(target => target.count < target.limit!);
    const target = cappedTarget ?? automaticTargets.reduce<(typeof targets)[number] | undefined>(
      (best, candidate) => !best || candidate.count < best.count ? candidate : best,
      undefined,
    );
    if (!target) {
      pendingCount += 1;
      continue;
    }
    rowAccounts.set(row.line, target.id);
    target.count += 1;
  }
  const rows = unscoped.rows.map(row => matchedRows.get(row.line) ?? row);
  return {
    rowAccounts,
    counts: new Map(targets.map(target => [target.id, target.count])),
    pendingCount,
    overLimitCount: targets.filter(target => target.limit !== undefined && target.count > target.limit).length,
    analysis: {
      ...unscoped,
      rows,
      created: rows.filter(row => row.status === "ready" && rowAccounts.has(row.line)),
      skipped: rows.filter(row => row.status === "skip_dup" || row.status === "skip_no_phone"),
    },
  };
}

/** Format a WhatsApp account ID into a human-readable slot label such as '2: Alex'. */
export function resolveImportAccountDisplayName(
  accounts: readonly WaAccount[],
  targetAccountId?: string | null
): string {
  const trimmedAccountId = (targetAccountId || "").trim();
  if (!trimmedAccountId) return "";
  const accountIndex = accounts.findIndex((account) => account.id === trimmedAccountId);
  if (accountIndex < 0) return trimmedAccountId;
  const matchedAccount = accounts[accountIndex]!;
  return formatAccountDisplay({
    label: matchedAccount.label,
    userName: matchedAccount.userName,
    phoneE164: matchedAccount.phoneE164,
    index1: accountIndex + 1,
  });
}

/** Check whether an existing-account duplicate row should be updated under the chosen mode. */
export function shouldUpdateDuplicateRow(
  row: ImportRowResult,
  duplicateMode: DuplicateHandlingMode
): boolean {
  if (
    row.status !== "skip_dup" ||
    row.duplicateSource !== "existing_account" ||
    !row.existingContactId
  ) {
    return false;
  }
  if (duplicateMode === "overwrite") return true;
  if (duplicateMode === "fill_unnamed") return !row.existingContactHasHumanName;
  return false;
}

/** Filter parsed import rows according to the selected summary pill and duplicate policy. */
export function filterImportRowsForPreview(
  importAnalysis: ContactImportResult,
  activeFilter: ImportPreviewFilter,
  duplicateMode: DuplicateHandlingMode = "skip"
): ImportRowResult[] {
  if (activeFilter === "ready") {
    return importAnalysis.rows.filter(
      (row) => row.status === "ready" || shouldUpdateDuplicateRow(row, duplicateMode)
    );
  }
  if (activeFilter === "duplicates") {
    return importAnalysis.skipped.filter(
      (row) => row.status === "skip_dup" && !shouldUpdateDuplicateRow(row, duplicateMode)
    );
  }
  if (activeFilter === "invalid") {
    return [
      ...importAnalysis.skipped.filter((row) => row.status === "skip_no_phone"),
      ...importAnalysis.errors,
    ];
  }
  return importAnalysis.rows;
}

function buildUpdatePayloadForDuplicate(
  row: ImportRowResult,
  finalName: string,
  duplicateMode: DuplicateHandlingMode
): PlannedContactUpdate {
  const rowInput = row.input as ImportContactInput;
  const targetIds = row.existingContactIds?.length
    ? row.existingContactIds
    : [row.existingContactId!];
  const patch: Partial<Contact> = { name: finalName };
  if (duplicateMode === "overwrite") {
    if (rowInput.company) patch.company = rowInput.company;
    if (rowInput.country) patch.country = rowInput.country;
    if (rowInput.notes) patch.notes = rowInput.notes;
    if (rowInput.stage) patch.stage = rowInput.stage as SalesStage;
  } else if (rowInput.company) {
    patch.company = rowInput.company;
  }
  return {
    targetContactIds: targetIds,
    patch,
    mergeTags: rowInput.tags?.length ? rowInput.tags : undefined,
    finalName,
    phoneE164: rowInput.phone || "",
  };
}

/** Build the concrete creation, local update, and cloud-sync lists before executing import. */
export function buildImportExecutionPlan(opts: {
  importAnalysis: ContactImportResult;
  duplicateMode: DuplicateHandlingMode;
  nameOverrides: Record<number, string>;
  nameRule: ImportNameRule;
  targetAccountId?: string;
  rowAccounts?: ReadonlyMap<number, string>;
  defaultSourceLabel: string;
}): ImportExecutionPlan {
  const {
    importAnalysis,
    duplicateMode,
    nameOverrides,
    nameRule,
    targetAccountId,
    rowAccounts,
    defaultSourceLabel,
  } = opts;

  const contactsToCreate: Omit<Contact, "id">[] = importAnalysis.created.map((row, index) => {
    const rowInput = row.input as ImportContactInput;
    const finalName = applyImportNameRule(
      nameOverrides[row.line] ?? rowInput.name,
      rowInput.phone,
      index,
      nameRule
    );
    return {
      name: finalName,
      phone: rowInput.phone || "",
      stage: (rowInput.stage || "new") as SalesStage,
      tags: rowInput.tags || [],
      notes: rowInput.notes,
      aiChatInstructions: rowInput.aiChatInstructions,
      company: rowInput.company,
      country: rowInput.country,
      source: rowInput.source || defaultSourceLabel,
      owner: rowInput.owner,
      nextFollowUpAt: rowInput.nextFollowUpAt,
      accountId: rowAccounts?.get(row.line) || targetAccountId || rowInput.accountId,
    };
  });

  const updatableRows = importAnalysis.skipped.filter((row) =>
    shouldUpdateDuplicateRow(row, duplicateMode)
  );
  const contactsToUpdate: PlannedContactUpdate[] = updatableRows.map((row, index) => {
    const rowInput = row.input as ImportContactInput;
    const finalName = applyImportNameRule(
      nameOverrides[row.line] ?? rowInput.name,
      rowInput.phone,
      contactsToCreate.length + index,
      nameRule
    );
    return buildUpdatePayloadForDuplicate(row, finalName, duplicateMode);
  });

  const cloudContacts: ImportExecutionPlan["cloudContacts"] = [];
  const cloudGroups = rowAccounts && new Map<string, ImportExecutionPlan["cloudContacts"]>();
  const addCloudContact = (line: number, name: string, phoneE164: string) => {
    if (!phoneE164) return;
    const item = { name: name.slice(0, 100), phoneE164 };
    cloudContacts.push(item);
    const accountId = rowAccounts?.get(line);
    if (!cloudGroups || !accountId) return;
    const group = cloudGroups.get(accountId);
    if (group) group.push(item);
    else cloudGroups.set(accountId, [item]);
  };
  contactsToCreate.forEach((item, index) => addCloudContact(importAnalysis.created[index]!.line, item.name, item.phone));
  contactsToUpdate.forEach((item, index) => addCloudContact(updatableRows[index]!.line, item.finalName, item.phoneE164));
  return { contactsToCreate, contactsToUpdate, cloudContacts, ...(cloudGroups && { cloudGroups }) };
}
