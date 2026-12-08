import type { SettingsQuickReply } from "../store/settingsDefaults";
import { MAX_QUICK_REPLY_MEDIA_BYTES } from "./quickReplies";
import {
  MAX_PLAN_STEPS,
  MIN_SCHEDULED_GAP_SEC,
  scheduledMediaBytes,
  validScheduledGap,
  type ScheduledPlan,
  type ScheduledPlanStep,
} from "./scheduledPlans";

export const MAX_SCHEDULED_PLAN_TEMPLATES = 100;
export const MAX_TEMPLATE_MEDIA_TOTAL_BYTES = 64 * 1024 * 1024;

export type ScheduledPlanTemplate = {
  id: string;
  title: string;
  category?: string;
  text: string;
  media?: SettingsQuickReply["media"];
  steps?: ScheduledPlanStep[];
  gapSec?: number;
  gapMaxSec?: number;
  quietHours?: { start: string; end: string };
  nativeMedia?: boolean;
  audioMode?: "file" | "audio" | "voice";
  createdAt: string;
  updatedAt: string;
};

export type ScheduledPlanTemplateDraft = Omit<ScheduledPlanTemplate, "id" | "createdAt" | "updatedAt">;

const VALID_CLOCK = (value: unknown): value is string =>
  typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

/** Deep-clone a media attachment so plan runs and templates stay isolated. */
export function cloneTemplateMedia(media?: SettingsQuickReply["media"]): SettingsQuickReply["media"] | undefined {
  return media ? { ...media } : undefined;
}

/** Deep-clone step entries so editing one never mutates the other. */
export function cloneTemplateSteps(steps?: readonly ScheduledPlanStep[]): ScheduledPlanStep[] {
  return (steps || []).map((step) => ({
    text: step.text,
    media: cloneTemplateMedia(step.media),
    gapSec: step.gapSec,
  }));
}

/** Return the ordered flat list of message steps for a template. */
export function templateSteps(
  template: Pick<ScheduledPlanTemplate, "text" | "media" | "steps">
): ScheduledPlanStep[] {
  return [{ text: template.text, media: template.media }, ...(template.steps || [])];
}

/** Sum the decoded byte sizes across step 1 and follow-up steps of a template. */
export function templateMediaTotalBytes(
  template: Pick<ScheduledPlanTemplate, "text" | "media" | "steps">
): number {
  return templateSteps(template).reduce(
    (total, step) => total + (step.media ? step.media.size || scheduledMediaBytes(step.media) : 0),
    0
  );
}

function normalizeTemplateMedia(
  media: unknown,
  usedBytes: number
): SettingsQuickReply["media"] | undefined {
  if (!media || typeof media !== "object") return undefined;
  const raw = media as NonNullable<SettingsQuickReply["media"]>;
  if (typeof raw.dataUrl !== "string" || !/^data:[^,]*;base64,/.test(raw.dataUrl)) return undefined;
  const size = scheduledMediaBytes(raw);
  if (!Number.isFinite(size) || size > MAX_QUICK_REPLY_MEDIA_BYTES) return undefined;
  if (usedBytes + size > MAX_TEMPLATE_MEDIA_TOTAL_BYTES) return undefined;
  return {
    dataUrl: raw.dataUrl,
    fileName: String(raw.fileName || "attachment").slice(0, 180),
    mimeType: String(raw.mimeType || "application/octet-stream").slice(0, 120),
    kind: ["image", "audio", "video", "file"].includes(raw.kind) ? raw.kind : "file",
    size,
  };
}

/** Sanitize persisted scheduled plan templates loaded from disk or backups. */
export function normalizeScheduledPlanTemplates(raw: unknown): ScheduledPlanTemplate[] {
  if (!Array.isArray(raw)) return [];
  let totalMediaBytes = 0;
  const seenIds = new Set<string>();
  const normalized: ScheduledPlanTemplate[] = [];

  for (const entry of raw) {
    if (normalized.length >= MAX_SCHEDULED_PLAN_TEMPLATES) break;
    if (!entry || typeof entry !== "object") continue;
    const item = entry as ScheduledPlanTemplate;
    if (typeof item.id !== "string" || !item.id.trim() || seenIds.has(item.id)) continue;
    seenIds.add(item.id);

    const text = typeof item.text === "string" ? item.text.slice(0, 4000) : "";
    const media = normalizeTemplateMedia(item.media, totalMediaBytes);
    if (media) totalMediaBytes += media.size;

    const steps: ScheduledPlanStep[] = [];
    for (const rawStep of (Array.isArray(item.steps) ? item.steps : []).slice(0, MAX_PLAN_STEPS - 1)) {
      if (!rawStep || typeof rawStep !== "object") continue;
      const stepText = typeof rawStep.text === "string" ? rawStep.text.slice(0, 4000) : "";
      const stepMedia = normalizeTemplateMedia(rawStep.media, totalMediaBytes);
      if (stepMedia) totalMediaBytes += stepMedia.size;
      if (!stepText.trim() && !stepMedia) continue;
      const stepGap = Number(rawStep.gapSec);
      steps.push({
        text: stepText,
        media: stepMedia,
        gapSec: Number.isFinite(stepGap) ? Math.max(MIN_SCHEDULED_GAP_SEC, Math.min(3600, stepGap)) : undefined,
      });
    }
    if (!text.trim() && !media && !steps.length) continue;

    const parsedGap = Number(item.gapSec);
    const gapSec =
      Number.isFinite(parsedGap) && validScheduledGap(parsedGap) ? parsedGap : undefined;
    const parsedGapMax = Number(item.gapMaxSec);
    const gapMaxSec =
      gapSec !== undefined && Number.isFinite(parsedGapMax) && validScheduledGap(gapSec, parsedGapMax)
        ? parsedGapMax
        : undefined;
    const quietHours =
      item.quietHours &&
      VALID_CLOCK(item.quietHours.start) &&
      VALID_CLOCK(item.quietHours.end) &&
      item.quietHours.start !== item.quietHours.end
        ? { start: item.quietHours.start, end: item.quietHours.end }
        : undefined;
    const nowIso = new Date().toISOString();
    const createdAt = Number.isFinite(Date.parse(item.createdAt)) ? item.createdAt : nowIso;
    const updatedAt = Number.isFinite(Date.parse(item.updatedAt)) ? item.updatedAt : createdAt;

    normalized.push({
      id: item.id,
      title: String(item.title || "").trim().slice(0, 80) || "Untitled template",
      category: String(item.category || "").trim().slice(0, 40) || undefined,
      text,
      media,
      steps: steps.length ? steps : undefined,
      gapSec,
      gapMaxSec,
      quietHours,
      nativeMedia: item.nativeMedia === true,
      audioMode: ["file", "audio", "voice"].includes(item.audioMode || "") ? item.audioMode : undefined,
      createdAt,
      updatedAt,
    });
  }
  return normalized;
}

/** Build an isolated template draft from a scheduled or historical plan (without recipients/dueAt). */
export function buildTemplateDraftFromPlan(
  plan: Pick<
    ScheduledPlan,
    "title" | "text" | "media" | "steps" | "gapSec" | "gapMaxSec" | "quietHours" | "nativeMedia" | "audioMode"
  >
): ScheduledPlanTemplateDraft {
  return {
    title: String(plan.title || "").trim().slice(0, 80),
    text: String(plan.text || "").slice(0, 4000),
    media: cloneTemplateMedia(plan.media),
    steps: plan.steps?.length ? cloneTemplateSteps(plan.steps) : undefined,
    gapSec: plan.gapSec,
    gapMaxSec: plan.gapMaxSec,
    quietHours: plan.quietHours ? { ...plan.quietHours } : undefined,
    nativeMedia: plan.nativeMedia === true,
    audioMode: plan.audioMode,
  };
}

/** Filter templates by exact optional category and search query, sorted newest updated first. */
export function filterScheduledPlanTemplates(
  templates: readonly ScheduledPlanTemplate[],
  query: string,
  category: string
): ScheduledPlanTemplate[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const normalizedCategory = category.trim();
  return [...templates]
    .filter((template) => {
      if (normalizedCategory && normalizedCategory !== "all" && (template.category || "") !== normalizedCategory) {
        return false;
      }
      if (!normalizedQuery) return true;
      const haystack = [
        template.title,
        template.category || "",
        template.text,
        ...(template.steps || []).map((step) => step.text),
      ]
        .join("\n")
        .toLocaleLowerCase();
      return haystack.includes(normalizedQuery);
    })
    .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || a.id.localeCompare(b.id));
}

/** Collect unique sorted non-empty category labels from saved templates. */
export function collectTemplateCategories(templates: readonly ScheduledPlanTemplate[]): string[] {
  return [...new Set(templates.map((template) => (template.category || "").trim()).filter(Boolean))].sort(
    (a, b) => a.localeCompare(b)
  );
}
