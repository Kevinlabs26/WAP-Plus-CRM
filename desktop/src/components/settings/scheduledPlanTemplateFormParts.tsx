import { Button, Input, Textarea } from "@/components/ui/primitives";
import { PlanVoiceRecorder } from "@/components/chat/PlanVoiceRecorder";
import type { TranslationKey } from "@/i18n";
import { MAX_PLAN_STEPS, type ScheduledPlanStep } from "@/lib/scheduledPlans";
import type { ScheduledPlanTemplate } from "@/lib/scheduledPlanTemplates";

export function readAttachmentKind(
  mimeType: string
): NonNullable<ScheduledPlanTemplate["media"]>["kind"] {
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("audio/")) return "audio";
  if (mimeType.startsWith("video/")) return "video";
  return "file";
}

export function renderMediaPreview(media: NonNullable<ScheduledPlanTemplate["media"]>) {
  if (media.kind === "image") {
    return <img src={media.dataUrl} alt={media.fileName} className="max-h-24 w-full object-contain" />;
  }
  if (media.kind === "audio") return <audio controls src={media.dataUrl} className="w-full" />;
  if (media.kind === "video") return <video controls src={media.dataUrl} className="max-h-28 w-full" />;
  return null;
}

export function renderTemplateStepCards(params: {
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  steps: readonly ScheduledPlanStep[];
  gapSec?: number;
  hasVideo: boolean;
  nativeMedia: boolean;
  busy: boolean;
  reading: boolean;
  recording: boolean;
  onUpdateStepText: (index: number, text: string) => void;
  onUpdateStepGap: (index: number, gapSec: number | undefined) => void;
  onRemoveStepMedia: (index: number) => void;
  onAttachStepMedia: (index: number) => void;
  onRecordedStepMedia: (index: number, attachment: NonNullable<ScheduledPlanTemplate["media"]>) => void;
  onMoveStep: (flatIndex: number, delta: number) => void;
  onDeleteStep: (index: number) => void;
  onAddStep: () => void;
  onToggleNativeMedia: (checked: boolean) => void;
  onRecordingBusyChange: (recording: boolean) => void;
}) {
  const { t, steps, gapSec, hasVideo, nativeMedia, busy, reading, recording } = params;
  return (
    <>
      {steps.map((step, index) => (
        <div key={index} className="space-y-2 rounded-lg border border-zinc-700 p-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs text-brand">{t("planQueue.stepNumber", { number: index + 2 })}</p>
            <div className="flex flex-wrap gap-1">
              <Button type="button" size="xs" variant="ghost" disabled={recording} onClick={() => params.onMoveStep(index + 1, -1)}>{t("planQueue.moveUp")}</Button>
              <Button type="button" size="xs" variant="ghost" disabled={recording || index === steps.length - 1} onClick={() => params.onMoveStep(index + 1, 1)}>{t("planQueue.moveDown")}</Button>
              <Button type="button" size="xs" variant="ghost" disabled={recording} onClick={() => params.onDeleteStep(index)}>{t("common.delete")}</Button>
            </div>
          </div>
          <Textarea
            rows={3}
            maxLength={4000}
            disabled={recording}
            aria-label={t("planQueue.stepText", { number: index + 2 })}
            value={step.text}
            onChange={(e) => params.onUpdateStepText(index, e.target.value)}
          />
          {step.media && (
            <div className="space-y-1">
              {renderMediaPreview(step.media)}
              <p className="break-all text-xs text-zinc-400">{step.media.fileName}</p>
              <Button type="button" size="sm" disabled={recording} onClick={() => params.onRemoveStepMedia(index)}>
                {t("settingsQuickReplies.removeMedia")}
              </Button>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={reading || recording} onClick={() => params.onAttachStepMedia(index)}>
              {t("settingsQuickReplies.addMedia")}
            </Button>
            {!step.media && (
              <PlanVoiceRecorder
                disabled={busy || reading || recording}
                onBusyChange={params.onRecordingBusyChange}
                onRecorded={(attachment) => params.onRecordedStepMedia(index, attachment)}
              />
            )}
          </div>
          <label className="block space-y-1 text-xs text-zinc-400">
            <span>{t("planQueue.gap")}</span>
            <Input
              type="number"
              min={20}
              max={3600}
              disabled={recording}
              aria-label={t("planQueue.stepGap", { number: index + 2 })}
              value={step.gapSec ?? gapSec ?? 30}
              onInput={(e) => {
                const value = Number(e.currentTarget.value);
                params.onUpdateStepGap(index, Number.isFinite(value) ? value : undefined);
              }}
            />
          </label>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" size="sm" disabled={steps.length >= MAX_PLAN_STEPS - 1 || reading || recording} onClick={params.onAddStep}>
          {t("planQueue.addStep")}
        </Button>
        {hasVideo && (
          <label className="flex items-center gap-2 text-xs text-zinc-400">
            <input type="checkbox" checked={nativeMedia} onChange={(e) => params.onToggleNativeMedia(e.target.checked)} />
            {t("planQueue.nativeVideo")}
          </label>
        )}
      </div>
    </>
  );
}

export function renderDefaultRhythmSection(params: {
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  gapSec?: number;
  gapMaxSec?: number;
  quiet: boolean;
  quietStart: string;
  quietEnd: string;
  onGapSecChange: (value?: number) => void;
  onGapMaxSecChange: (value?: number) => void;
  onQuietToggle: (checked: boolean) => void;
  onQuietStartChange: (value: string) => void;
  onQuietEndChange: (value: string) => void;
}) {
  const { t, gapSec, gapMaxSec, quiet, quietStart, quietEnd } = params;
  return (
    <details className="rounded-lg border border-zinc-800 px-3 py-2 text-xs text-zinc-400">
      <summary className="cursor-pointer font-medium text-zinc-300">{t("planTemplates.defaultRhythm")}</summary>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <label className="space-y-1">
          <span>{t("planQueue.gap")}</span>
          <Input
            type="number"
            min={20}
            max={3600}
            placeholder="30"
            value={gapSec ?? ""}
            onInput={(e) => params.onGapSecChange(e.currentTarget.value === "" ? undefined : Number(e.currentTarget.value))}
          />
        </label>
        <label className="space-y-1">
          <span>{t("planQueue.gapMax")}</span>
          <Input
            type="number"
            min={gapSec || 20}
            max={3600}
            placeholder={String(gapSec || 30)}
            value={gapMaxSec ?? ""}
            onInput={(e) => params.onGapMaxSecChange(e.currentTarget.value === "" ? undefined : Number(e.currentTarget.value))}
          />
        </label>
        <label className="col-span-full flex items-center gap-2">
          <input type="checkbox" checked={quiet} onChange={(e) => params.onQuietToggle(e.target.checked)} />
          {t("planQueue.quietHours")}
        </label>
        {quiet && (
          <div className="col-span-full flex gap-2">
            <Input type="time" aria-label={t("planQueue.quietStart")} value={quietStart} onInput={(e) => params.onQuietStartChange(e.currentTarget.value)} />
            <Input type="time" aria-label={t("planQueue.quietEnd")} value={quietEnd} onInput={(e) => params.onQuietEndChange(e.currentTarget.value)} />
          </div>
        )}
      </div>
    </details>
  );
}

export function moveTemplateStepList(
  text: string,
  media: ScheduledPlanTemplate["media"],
  gapSec: number | undefined,
  steps: readonly ScheduledPlanStep[],
  index: number,
  delta: number
): { text: string; media: ScheduledPlanTemplate["media"]; steps: ScheduledPlanStep[] } | null {
  const flat: ScheduledPlanStep[] = [{ text, media, gapSec }, ...steps.map((s) => ({ ...s }))];
  const target = index + delta;
  if (target < 0 || target >= flat.length) return null;
  [flat[index], flat[target]] = [flat[target], flat[index]];
  return { text: flat[0].text, media: flat[0].media, steps: flat.slice(1) };
}

export function renderTemplateMetaFields(params: {
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  title: string;
  category: string;
  categories: readonly string[];
  onTitleChange: (value: string) => void;
  onCategoryChange: (value: string) => void;
}) {
  const { t, title, category, categories } = params;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="block space-y-1 text-xs text-zinc-400">
        <span>{t("planQueue.name")}</span>
        <Input maxLength={80} required value={title} onChange={(e) => params.onTitleChange(e.target.value)} />
      </label>
      <label className="block space-y-1 text-xs text-zinc-400">
        <span>{t("planTemplates.category")}</span>
        <Input
          list="plan-template-category-list"
          maxLength={40}
          placeholder={t("planTemplates.categoryPlaceholder")}
          value={category}
          onChange={(e) => params.onCategoryChange(e.target.value)}
        />
        <datalist id="plan-template-category-list">
          {categories.map((item) => <option key={item} value={item} />)}
        </datalist>
      </label>
    </div>
  );
}

export function renderQuickReplyImportSelect(params: {
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  quickReplies: readonly { id: string; title: string; body: string; media?: ScheduledPlanTemplate["media"] }[];
  onPick: (item: { id: string; title: string; body: string; media?: ScheduledPlanTemplate["media"] }) => void;
}) {
  const { t, quickReplies, onPick } = params;
  if (!quickReplies.length) return null;
  return (
    <label className="block space-y-1 text-xs text-zinc-400">
      <span>{t("planTemplates.importQuickReply")}</span>
      <select
        className="ui-control w-full px-2"
        aria-label={t("planTemplates.importQuickReply")}
        value=""
        onChange={(e) => {
          const found = quickReplies.find((item) => item.id === e.target.value);
          if (found) onPick(found);
        }}
      >
        <option value="">{t("planQueue.pickTemplate")}</option>
        {quickReplies.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select>
    </label>
  );
}
