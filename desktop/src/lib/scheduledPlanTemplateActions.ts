import { translateCurrent } from "@/i18n";
import { flushPersist, useAppStore } from "@/store/appStore";
import { isDataRestoreActive } from "@/store/restoreGuard";
import { MAX_QUICK_REPLY_MEDIA_BYTES } from "./quickReplies";
import { MAX_PLAN_STEPS, MIN_SCHEDULED_GAP_SEC, scheduledMediaBytes, validScheduledGap } from "./scheduledPlans";
import {
  cloneTemplateMedia,
  cloneTemplateSteps,
  MAX_SCHEDULED_PLAN_TEMPLATES,
  MAX_TEMPLATE_MEDIA_TOTAL_BYTES,
  templateMediaTotalBytes,
  templateSteps,
  type ScheduledPlanTemplate,
  type ScheduledPlanTemplateDraft,
} from "./scheduledPlanTemplates";

const CLOCK_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

function assertTemplateReadyForMutation() {
  const state = useAppStore.getState();
  if (isDataRestoreActive() || !state.hydrated || !state.uiReady) {
    throw new Error(translateCurrent("planQueue.restoring"));
  }
  return state;
}

function validateTemplateDraft(
  draft: ScheduledPlanTemplateDraft,
  otherTemplates: readonly ScheduledPlanTemplate[],
  isNew: boolean
): number[] {
  if (isNew && otherTemplates.length >= MAX_SCHEDULED_PLAN_TEMPLATES) {
    throw new Error(translateCurrent("planTemplates.capacity"));
  }
  if (!String(draft.title || "").trim()) {
    throw new Error(translateCurrent("planTemplates.titleRequired"));
  }
  const steps = templateSteps(draft);
  if (!steps.length || steps.length > MAX_PLAN_STEPS) {
    throw new Error(translateCurrent("planQueue.invalidContent"));
  }
  const stepValid = steps.every(
    (step) =>
      typeof step.text === "string" &&
      step.text.length <= 4000 &&
      (Boolean(step.text.trim()) || Boolean(step.media)) &&
      (step.gapSec === undefined ||
        (Number.isFinite(step.gapSec) && step.gapSec >= MIN_SCHEDULED_GAP_SEC && step.gapSec <= 3600))
  );
  if (!stepValid) throw new Error(translateCurrent("planQueue.invalidContent"));
  if (draft.audioMode !== undefined && !["file", "audio", "voice"].includes(draft.audioMode)) {
    throw new Error(translateCurrent("planQueue.invalidContent"));
  }
  if (draft.gapSec !== undefined && !validScheduledGap(draft.gapSec, draft.gapMaxSec)) {
    throw new Error(translateCurrent("planQueue.invalidTime"));
  }
  if (
    draft.quietHours &&
    (!CLOCK_PATTERN.test(draft.quietHours.start) ||
      !CLOCK_PATTERN.test(draft.quietHours.end) ||
      draft.quietHours.start === draft.quietHours.end)
  ) {
    throw new Error(translateCurrent("planQueue.invalidTime"));
  }
  const mediaSizes = steps.map((step) => (step.media ? scheduledMediaBytes(step.media) : 0));
  if (mediaSizes.some((size) => size > MAX_QUICK_REPLY_MEDIA_BYTES)) {
    throw new Error(translateCurrent("settingsQuickReplies.mediaTooLarge"));
  }
  const existingBytes = otherTemplates.reduce((sum, item) => sum + templateMediaTotalBytes(item), 0);
  const incomingBytes = mediaSizes.reduce((sum, size) => sum + size, 0);
  if (existingBytes + incomingBytes > MAX_TEMPLATE_MEDIA_TOTAL_BYTES) {
    throw new Error(translateCurrent("planTemplates.mediaCapacity"));
  }
  return mediaSizes;
}

/** Create or update a reusable scheduled plan template with rollback if disk persistence fails. */
export async function saveScheduledPlanTemplate(
  draft: ScheduledPlanTemplateDraft,
  existingId?: string
): Promise<ScheduledPlanTemplate> {
  const state = assertTemplateReadyForMutation();
  const previous = state.settings.scheduledPlanTemplates || [];
  const existing = existingId ? previous.find((item) => item.id === existingId) : undefined;
  const others = existing ? previous.filter((item) => item.id !== existing.id) : previous;
  const mediaSizes = validateTemplateDraft(draft, others, !existing);
  const nowIso = new Date().toISOString();

  const saved: ScheduledPlanTemplate = {
    id: existing?.id || crypto.randomUUID(),
    title: draft.title.trim().slice(0, 80),
    category: draft.category?.trim().slice(0, 40) || undefined,
    text: draft.text.trim(),
    media: draft.media ? { ...cloneTemplateMedia(draft.media)!, size: mediaSizes[0] } : undefined,
    steps: draft.steps?.length
      ? cloneTemplateSteps(draft.steps).map((step, index) => ({
          text: step.text.trim(),
          media: step.media ? { ...step.media, size: mediaSizes[index + 1] } : undefined,
          gapSec: step.gapSec,
        }))
      : undefined,
    gapSec: draft.gapSec,
    gapMaxSec: draft.gapMaxSec,
    quietHours: draft.quietHours ? { ...draft.quietHours } : undefined,
    nativeMedia: draft.nativeMedia === true,
    audioMode: draft.audioMode,
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
  };

  const next = existing
    ? previous.map((item) => (item.id === existing.id ? saved : item))
    : [saved, ...previous];
  state.updateSettings({ scheduledPlanTemplates: next });
  try {
    await flushPersist(() => useAppStore.getState());
  } catch (error) {
    useAppStore.getState().updateSettings({ scheduledPlanTemplates: previous });
    throw error;
  }
  return saved;
}

/** Duplicate an existing template with a copied title while respecting storage limits. */
export async function duplicateScheduledPlanTemplate(
  templateId: string,
  copySuffix: string
): Promise<ScheduledPlanTemplate | null> {
  const state = assertTemplateReadyForMutation();
  const source = (state.settings.scheduledPlanTemplates || []).find((item) => item.id === templateId);
  if (!source) return null;
  const suffix = copySuffix || " (Copy)";
  const baseLimit = Math.max(1, 80 - suffix.length);
  return saveScheduledPlanTemplate({
    title: `${source.title.slice(0, baseLimit)}${suffix}`,
    category: source.category,
    text: source.text,
    media: cloneTemplateMedia(source.media),
    steps: source.steps?.length ? cloneTemplateSteps(source.steps) : undefined,
    gapSec: source.gapSec,
    gapMaxSec: source.gapMaxSec,
    quietHours: source.quietHours ? { ...source.quietHours } : undefined,
    nativeMedia: source.nativeMedia,
    audioMode: source.audioMode,
  });
}

/** Delete a saved template by id, rolling back if disk persistence fails. */
export async function deleteScheduledPlanTemplate(templateId: string): Promise<void> {
  const state = assertTemplateReadyForMutation();
  const previous = state.settings.scheduledPlanTemplates || [];
  if (!previous.some((item) => item.id === templateId)) return;
  state.updateSettings({ scheduledPlanTemplates: previous.filter((item) => item.id !== templateId) });
  try {
    await flushPersist(() => useAppStore.getState());
  } catch (error) {
    useAppStore.getState().updateSettings({ scheduledPlanTemplates: previous });
    throw error;
  }
}
