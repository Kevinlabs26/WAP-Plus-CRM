import { scheduledAudioMode, validScheduledGap, MAX_SCHEDULED_PLAN_ITEMS, type ScheduledPlan, type ScheduledPlanStep } from "@/lib/scheduledPlans";
import {
  cloneTemplateMedia,
  cloneTemplateSteps,
  type ScheduledPlanTemplate,
  type ScheduledPlanTemplateDraft,
} from "@/lib/scheduledPlanTemplates";

export interface PlanFormTemplateState {
  title: string;
  text: string;
  media: ScheduledPlan["media"];
  steps: ScheduledPlanStep[];
  nativeMedia: boolean;
  audioMode: NonNullable<ScheduledPlan["audioMode"]>;
  gapSec: number;
  gapMaxSec?: number;
  quiet: boolean;
  quietStart: string;
  quietEnd: string;
}

/** Build cloned form defaults when opening ScheduledPlanDialog (with optional blueprint template). */
export function buildInitialPlanFormState(
  initialText: string,
  initialTemplate?: ScheduledPlanTemplate
): PlanFormTemplateState {
  if (!initialTemplate) {
    return {
      title: "",
      text: initialText,
      media: undefined,
      steps: [],
      nativeMedia: false,
      audioMode: "voice",
      gapSec: 30,
      gapMaxSec: undefined,
      quiet: false,
      quietStart: "22:00",
      quietEnd: "08:00",
    };
  }
  return {
    title: initialTemplate.title,
    text: initialTemplate.text,
    media: cloneTemplateMedia(initialTemplate.media),
    steps: cloneTemplateSteps(initialTemplate.steps),
    nativeMedia: Boolean(initialTemplate.nativeMedia),
    audioMode: scheduledAudioMode(initialTemplate) as NonNullable<ScheduledPlan["audioMode"]>,
    gapSec: initialTemplate.gapSec ?? 30,
    gapMaxSec: initialTemplate.gapMaxSec,
    quiet: Boolean(initialTemplate.quietHours),
    quietStart: initialTemplate.quietHours?.start || "22:00",
    quietEnd: initialTemplate.quietHours?.end || "08:00",
  };
}

/** Move a step in the composite step 1 + follow-up steps sequence. */
export function reorderPlanSteps(
  text: string,
  media: ScheduledPlan["media"],
  gapSec: number,
  steps: readonly ScheduledPlanStep[],
  index: number,
  delta: number
): { text: string; media: ScheduledPlan["media"]; gapSec: number; steps: ScheduledPlanStep[] } | null {
  const flat: ScheduledPlanStep[] = [{ text, media, gapSec }, ...steps.map((s) => ({ ...s, gapSec: s.gapSec ?? gapSec }))];
  const other = index + delta;
  if (other < 0 || other >= flat.length) return null;
  [flat[index], flat[other]] = [flat[other], flat[index]];
  return {
    text: flat[0].text,
    media: flat[0].media,
    gapSec: flat[0].gapSec || gapSec,
    steps: flat.slice(1),
  };
}

/** Classify uploaded attachment mime type for scheduled plans. */
export function classifyPlanAttachmentKind(
  mimeType: string
): NonNullable<ScheduledPlan["media"]>["kind"] {
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("audio/")) return "audio";
  if (mimeType.startsWith("video/")) return "video";
  return "file";
}

/** Build a clean template draft from the active compose state in ScheduledPlanDialog. */
export function buildTemplateDraftFromDialog(input: {
  title: string;
  fallbackTitle: string;
  text: string;
  media?: ScheduledPlan["media"];
  steps: readonly ScheduledPlanStep[];
  gapSec: number;
  gapMaxSec?: number;
  quiet: boolean;
  quietStart: string;
  quietEnd: string;
  nativeMedia: boolean;
  audioMode: NonNullable<ScheduledPlan["audioMode"]>;
}): ScheduledPlanTemplateDraft {
  const resolvedTitle =
    input.title.trim() || input.text.trim().slice(0, 40) || input.fallbackTitle;
  return {
    title: resolvedTitle.slice(0, 80),
    text: input.text,
    media: cloneTemplateMedia(input.media),
    steps: input.steps.length ? cloneTemplateSteps(input.steps) : undefined,
    gapSec: input.gapSec,
    gapMaxSec: input.gapMaxSec,
    quietHours: input.quiet && input.quietStart !== input.quietEnd
      ? { start: input.quietStart, end: input.quietEnd }
      : undefined,
    nativeMedia: input.nativeMedia,
    audioMode: input.audioMode,
  };
}

/** Round-robin account allocation list for first-contact targets based on quota settings. */
export function buildFirstContactAccountSlots(
  waAccounts: readonly { id: string }[],
  firstContactQuotas: Record<string, number>,
  defaultAccountCount: number
): string[] {
  const quotas = waAccounts.map((account) => ({ id: account.id, count: firstContactQuotas[account.id] || 0 }));
  return Array.from(
    { length: Math.min(defaultAccountCount, Math.max(0, ...quotas.map((account) => account.count))) },
    (_, round) => quotas.filter((account) => account.count > round).map((account) => account.id)
  )
    .flat()
    .slice(0, defaultAccountCount);
}

/** Resolve any template dropdown selection (`tpl:*`, `plan:*`, or quick-reply id) into dialog state patches. */
export function resolvePlanTemplateSelection(
  value: string,
  sources: {
    templates: readonly ScheduledPlanTemplate[];
    plans: readonly ScheduledPlan[];
    quickReplies: readonly { id: string; title: string; body: string; media?: ScheduledPlan["media"] }[];
  }
): Partial<PlanFormTemplateState> & { hasGap?: boolean; hasQuiet?: boolean } | null {
  if (value.startsWith("tpl:")) {
    const tpl = sources.templates.find((item) => item.id === value.slice(4));
    if (!tpl) return null;
    const patch = buildInitialPlanFormState("", tpl);
    return { ...patch, hasGap: Boolean(tpl.gapSec), hasQuiet: Boolean(tpl.quietHours) };
  }
  if (value.startsWith("plan:")) {
    const plan = sources.plans.find((item) => item.id === value.slice(5));
    if (!plan) return null;
    return {
      title: plan.title,
      text: plan.text,
      media: cloneTemplateMedia(plan.media),
      steps: cloneTemplateSteps(plan.steps),
      nativeMedia: Boolean(plan.nativeMedia),
      audioMode: scheduledAudioMode(plan) as NonNullable<ScheduledPlan["audioMode"]>,
    };
  }
  const quickReply = sources.quickReplies.find((item) => item.id === value);
  if (!quickReply) return null;
  return {
    title: quickReply.title,
    text: quickReply.body,
    media: cloneTemplateMedia(quickReply.media),
    steps: [],
  };
}

/** Trap focus inside the modal form and allow Escape to close when idle. */
export function handleScheduledDialogKeyDown(
  event: { key: string; shiftKey?: boolean; preventDefault: () => void; stopPropagation: () => void },
  formEl: HTMLFormElement | null,
  busy: boolean,
  onClose: () => void
) {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    if (!busy) onClose();
    return;
  }
  if (event.key !== "Tab") return;
  const controls = Array.from(
    formEl?.querySelectorAll<HTMLElement>(
      'input:not(:disabled):not([type="file"]),button:not(:disabled),textarea:not(:disabled),select:not(:disabled)'
    ) || []
  ).filter((node) => node.getClientRects().length > 0);
  const first = controls[0];
  const last = controls.at(-1);
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last?.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first?.focus();
  }
}

/** Read a chosen media attachment as a bounded data URL using a cancelable FileReader. */
export function startPlanMediaFileRead(params: {
  file: File;
  targetStep: number;
  readerRef: { current: FileReader | null };
  sizeErrorMessage: string;
  readErrorMessage: string;
  onStart: () => void;
  onError: (msg: string) => void;
  onLoaded: (targetStep: number, media: NonNullable<ScheduledPlan["media"]>) => void;
}) {
  if (params.file.size > 8 * 1024 * 1024) {
    params.onError(params.sizeErrorMessage);
    return;
  }
  params.onStart();
  const reader = new FileReader();
  params.readerRef.current = reader;
  reader.onload = () => {
    if (params.readerRef.current !== reader) return;
    params.onLoaded(params.targetStep, {
      dataUrl: String(reader.result),
      fileName: params.file.name.slice(0, 180),
      mimeType: params.file.type || "application/octet-stream",
      size: params.file.size,
      kind: classifyPlanAttachmentKind(params.file.type || ""),
    });
  };
  reader.onerror = () => {
    if (params.readerRef.current === reader) params.onError(params.readErrorMessage);
  };
  reader.readAsDataURL(params.file);
}

/** Validate native DOM commit values before entering the review step. */
export function validatePlanPreviewInputs(params: {
  dueAtValue: string;
  gapValue: number;
  gapMaxRaw: string | number | undefined;
  startNow: boolean;
  endAt: string;
  needsAllocation: boolean;
  chosenCount: number;
  contentValid: boolean;
}): { ok: true; dueAt: string; gapSec: number; gapMaxSec?: number } | { ok: false; errorKey?: "planQueue.invalidTime" | "planQueue.invalidDeadline" } {
  const maxGap = params.gapMaxRaw === "" || params.gapMaxRaw === undefined ? undefined : Number(params.gapMaxRaw);
  if ((!params.startNow && !(Date.parse(params.dueAtValue) > Date.now())) || !validScheduledGap(params.gapValue, maxGap)) {
    return { ok: false, errorKey: "planQueue.invalidTime" };
  }
  if (params.needsAllocation || !params.chosenCount || params.chosenCount > MAX_SCHEDULED_PLAN_ITEMS || !params.contentValid) {
    return { ok: false };
  }
  if (params.endAt && !(Date.parse(params.endAt) > Math.max(Date.now(), params.startNow ? Date.now() : Date.parse(params.dueAtValue)))) {
    return { ok: false, errorKey: "planQueue.invalidDeadline" };
  }
  return { ok: true, dueAt: params.dueAtValue, gapSec: params.gapValue, gapMaxSec: maxGap };
}
