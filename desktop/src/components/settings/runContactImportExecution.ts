import { savePhoneContacts } from "@/lib/bridge";
import { baileysSaveContacts } from "@/lib/baileys";
import type { BaileysSaveContactsProgress } from "@/lib/baileysChatActions";
import type { ContactImportResult } from "@/lib/contactImport";
import type { Contact } from "@/types/crm";
import type { useI18n } from "@/i18n";
import type { ImportExecutionPlan } from "./contactImportModalHelpers";

type TranslateFn = ReturnType<typeof useI18n>["t"];

async function saveDistributedCloudContacts(
  groups: NonNullable<ImportExecutionPlan["cloudGroups"]>,
  onProgress?: (progress: BaileysSaveContactsProgress) => void
) {
  const total = Array.from(groups.values()).reduce((sum, contacts) => sum + contacts.length, 0);
  let completed = 0;
  let saved = 0;
  let failed = 0;
  const accountsWithIssues: string[] = [];
  for (const [accountId, contacts] of groups) {
    let progress: BaileysSaveContactsProgress | undefined;
    try {
      const result = await baileysSaveContacts(accountId, contacts, {
        chunkSize: 5,
        onProgress: update => {
          progress = update;
          onProgress?.({
            total, completed: completed + update.completed, saved: saved + update.saved, failed: failed + update.failed,
          });
        },
      });
      saved += result.saved;
      failed += result.failed;
      if (result.failed) accountsWithIssues.push(accountId);
    } catch {
      saved += progress?.saved ?? 0;
      failed += progress?.failed ?? 0;
      accountsWithIssues.push(accountId);
    }
    completed += contacts.length;
    onProgress?.({ completed, total, saved, failed });
  }
  return { saved, failed, unconfirmed: total - saved - failed, accountsWithIssues };
}

export function resolveImportPrimaryButtonLabel(opts: {
  importing: boolean;
  saveProgress?: BaileysSaveContactsProgress | null;
  createdCount: number;
  updatedCount: number;
  hasExternalSync: boolean;
  t: TranslateFn;
}): string {
  const { importing, saveProgress, createdCount, updatedCount, hasExternalSync, t } = opts;
  if (importing) {
    if (saveProgress && saveProgress.total > 0) {
      return t("contactImport.savingProgress", {
        completed: saveProgress.completed,
        total: saveProgress.total,
      });
    }
    return t("common.saving");
  }
  return t(hasExternalSync ? "contactImport.saveAndSync" : "contactImport.import", {
    count: createdCount + updatedCount,
  });
}

export async function performContactImportExecution(opts: {
  importAnalysis: ContactImportResult;
  executionPlan: ImportExecutionPlan;
  saveToWhatsappCloud: boolean;
  selectedAccountId: string;
  accountLabels?: ReadonlyMap<string, string>;
  syncToPhone: boolean;
  targetPhoneId: string;
  onCloudProgress?: (progress: BaileysSaveContactsProgress) => void;
  importContacts: (rows: Omit<Contact, "id">[]) => number;
  batchUpdateContacts?: (
    ids: string[],
    patch: Partial<Contact>,
    extra?: { mergeTags?: string[] }
  ) => number;
  pushToast: (message: string, tone?: "info" | "success" | "error") => void;
  t: TranslateFn;
}): Promise<void> {
  const {
    importAnalysis,
    executionPlan,
    saveToWhatsappCloud,
    selectedAccountId,
    accountLabels,
    syncToPhone,
    targetPhoneId,
    onCloudProgress,
    importContacts,
    batchUpdateContacts,
    pushToast,
    t,
  } = opts;

  const createdCount = executionPlan.contactsToCreate.length
    ? importContacts(executionPlan.contactsToCreate)
    : 0;

  // Count unique pasted contacts updated (1 per phone), even if multiple legacy duplicate records share the phone.
  let updatedCount = 0;
  if (typeof batchUpdateContacts === "function") {
    for (const updateItem of executionPlan.contactsToUpdate) {
      const touched = batchUpdateContacts(updateItem.targetContactIds, updateItem.patch, {
        mergeTags: updateItem.mergeTags,
      });
      if (touched > 0) updatedCount += 1;
    }
  }

  try {
    const summaryMessages: string[] = [];
    const remainingSkipped = Math.max(
      0,
      importAnalysis.skipped.length - executionPlan.contactsToUpdate.length
    );
    if (updatedCount > 0) {
      summaryMessages.push(
        t("contactImport.resultWithUpdates", {
          created: createdCount,
          updated: updatedCount,
          skipped: remainingSkipped,
        })
      );
    } else if (!syncToPhone) {
      summaryMessages.push(
        t("contactImport.result", {
          count: createdCount,
          skipped: importAnalysis.skipped.length,
          failed: importAnalysis.errors.length,
        })
      );
    }

    let hasSyncFailure = false;
    if (saveToWhatsappCloud && executionPlan.cloudGroups?.size) {
      const result = await saveDistributedCloudContacts(executionPlan.cloudGroups, onCloudProgress);
      summaryMessages.push(t("contactImport.cloudSummary", { saved: result.saved, failed: result.failed }));
      if (result.unconfirmed > 0) {
        summaryMessages.push(t("contactImport.distributionCloudUnconfirmed", { count: result.unconfirmed }));
      }
      if (result.accountsWithIssues.length > 0) {
        hasSyncFailure = true;
        summaryMessages.push(t("contactImport.distributionCloudIssues", {
          accounts: result.accountsWithIssues.map(id => accountLabels?.get(id) || id).join(", "),
        }));
      }
    } else if (saveToWhatsappCloud && !executionPlan.cloudGroups && executionPlan.cloudContacts.length > 0) {
      const cloudSaveSummary = await baileysSaveContacts(
        selectedAccountId,
        executionPlan.cloudContacts,
        { onProgress: onCloudProgress }
      );
      summaryMessages.push(
        t("contactImport.cloudSummary", {
          saved: cloudSaveSummary.saved,
          failed: cloudSaveSummary.failed,
        })
      );
      if (cloudSaveSummary.failed > 0) hasSyncFailure = true;
    }

    if (syncToPhone && executionPlan.cloudContacts.length > 0) {
      const phoneSaveSummary = await savePhoneContacts(
        targetPhoneId,
        executionPlan.cloudContacts
      );
      summaryMessages.push(
        t("contactImport.phoneResult", {
          count: createdCount,
          saved: phoneSaveSummary.saved,
          exists: phoneSaveSummary.exists,
          failed: phoneSaveSummary.failed,
        })
      );
      if (phoneSaveSummary.failed > 0) hasSyncFailure = true;
    }

    pushToast(summaryMessages.join(" · "), hasSyncFailure ? "info" : "success");
  } catch (syncError) {
    pushToast(
      t("contactImport.phoneSyncFailed", {
        count: createdCount,
        error: syncError instanceof Error ? syncError.message : String(syncError),
      }),
      "error"
    );
  }
}
