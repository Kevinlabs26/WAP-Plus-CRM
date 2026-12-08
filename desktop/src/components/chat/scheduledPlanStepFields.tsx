import type { ReactNode } from "react";
import { Button, Input, Textarea } from "@/components/ui/primitives";
import { PlanVoiceRecorder } from "./PlanVoiceRecorder";
import type { TranslationKey } from "@/i18n";
import { MAX_PLAN_STEPS, type ScheduledPlan, type ScheduledPlanStep } from "@/lib/scheduledPlans";
import type { ScheduledPlanTemplate } from "@/lib/scheduledPlanTemplates";
import type { SettingsQuickReply } from "@/store/settingsDefaults";

export function renderPlanTemplateSelectField(params: {
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  locale: string;
  templateQuery: string;
  onTemplateQueryChange: (value: string) => void;
  savedTemplates: readonly ScheduledPlanTemplate[];
  quickReplies: readonly SettingsQuickReply[];
  savedPlans: readonly ScheduledPlan[];
  onSelectValue: (value: string) => void;
}) {
  const { t, locale, templateQuery, savedTemplates, quickReplies, savedPlans } = params;
  const normalizedQuery = templateQuery.toLocaleLowerCase();
  return (
    <label className="block space-y-1 text-xs text-zinc-400">
      <span>{t("planQueue.template")}</span>
      <Input placeholder={t("planQueue.searchTemplates")} value={templateQuery} onChange={(e) => params.onTemplateQueryChange(e.target.value)} />
      <select aria-label={t("planQueue.template")} className="ui-control w-full px-2" value="" onChange={(e) => params.onSelectValue(e.target.value)}>
        <option value="">{t("planQueue.pickTemplate")}</option>
        <optgroup label={t("planTemplates.groupLabel")}>
          {savedTemplates
            .filter((tpl) => `${tpl.title}\n${tpl.category || ""}\n${tpl.text}`.toLocaleLowerCase().includes(normalizedQuery))
            .map((tpl) => <option key={tpl.id} value={`tpl:${tpl.id}`}>{tpl.category ? `[${tpl.category}] ${tpl.title}` : tpl.title}</option>)}
        </optgroup>
        <optgroup label={t("planQueue.template")}>
          {quickReplies
            .filter((item) => `${item.title}\n${item.body}`.toLocaleLowerCase().includes(normalizedQuery))
            .map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
        </optgroup>
        <optgroup label={t("planQueue.sequenceTemplate")}>
          {savedPlans
            .filter((p) => !p.mediaUnavailable && p.title.toLocaleLowerCase().includes(normalizedQuery))
            .map((plan) => (
              <option key={plan.id} value={`plan:${plan.id}`}>
                {t("planQueue.templatePlanOption", {
                  title: plan.title,
                  created: new Date(plan.createdAt).toLocaleString(locale, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }),
                  count: plan.items.length,
                  status: t(`planQueue.status.${plan.status}` as TranslationKey),
                })}
              </option>
            ))}
        </optgroup>
      </select>
      <span className="block text-2xs text-zinc-500">{t("planQueue.templateReuseHint")}</span>
    </label>
  );
}

export function renderPlanReviewStepList(
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string,
  sequence: readonly ScheduledPlanStep[],
  pace: string
) {
  return (
    <div className="space-y-2 rounded border border-zinc-700 p-3">
      {sequence.map((s, index) => (
        <div key={index} className="border-b border-zinc-800 py-2 text-sm">
          <p className="text-brand">{t("planQueue.stepNumber", { number: index + 1 })} · {s.gapSec ?? pace}s</p>
          <p className="whitespace-pre-wrap">{s.text}</p>
          {s.media && (
            <>
              <p>{s.media.fileName}</p>
              {s.media.kind === "image" ? <img src={s.media.dataUrl} alt={s.media.fileName} className="max-h-32 object-contain" />
                : s.media.kind === "audio" ? <audio src={s.media.dataUrl} controls className="w-full" />
                  : s.media.kind === "video" ? <video src={s.media.dataUrl} controls className="max-h-32 w-full" /> : null}
            </>
          )}
        </div>
      ))}
    </div>
  );
}

export function renderPrimaryMediaBox(params: {
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  media: NonNullable<ScheduledPlan["media"]>;
  review: boolean;
  recording: boolean;
  onRemove: () => void;
}) {
  const { t, media, review, recording, onRemove } = params;
  return (
    <div className="space-y-2 rounded-lg border border-zinc-700 p-3">
      {media.kind === "image" ? <img src={media.dataUrl} alt={media.fileName} className="max-h-32 w-full object-contain" />
        : media.kind === "audio" ? <audio controls src={media.dataUrl} className="w-full" />
          : media.kind === "video" ? <video controls src={media.dataUrl} className="max-h-32 w-full" /> : null}
      <p className="break-all text-xs text-zinc-400">{media.fileName}</p>
      {!review && <Button size="sm" disabled={recording} onClick={onRemove}>{t("settingsQuickReplies.removeMedia")}</Button>}
    </div>
  );
}

export function renderPlanStepsEditor(params: {
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  steps: readonly ScheduledPlanStep[];
  quickReplies: readonly SettingsQuickReply[];
  templateQuery: string;
  gapSec: number;
  hasVideo: boolean;
  nativeMedia: boolean;
  busy: boolean;
  reading: boolean;
  recording: boolean;
  onCancelMediaRead: () => void;
  onStepsChange: (updater: (list: ScheduledPlanStep[]) => ScheduledPlanStep[]) => void;
  onAttachMedia: (stepNumber: number) => void;
  onAudioModeVoice: () => void;
  onMoveStep: (index: number, delta: number) => void;
  onAddStep: () => void;
  onNativeMediaChange: (checked: boolean) => void;
  onRecordingBusyChange: (busy: boolean) => void;
}) {
  const { t, steps, quickReplies, templateQuery, gapSec, hasVideo, nativeMedia, busy, reading, recording } = params;
  return (
    <>
      {steps.map((step, index) => (
        <div key={index} className="space-y-2 rounded-lg border border-zinc-700 p-3">
          <p className="text-xs text-brand">{t("planQueue.stepNumber", { number: index + 2 })}</p>
          <select
            disabled={recording}
            aria-label={t("planQueue.stepTemplate", { number: index + 2 })}
            className="ui-control w-full px-2"
            value=""
            onChange={(e) => {
              const q = quickReplies.find((item) => item.id === e.target.value);
              if (q) {
                params.onCancelMediaRead();
                params.onStepsChange((list) => list.map((s, i) => (i === index ? { ...s, text: q.body, media: q.media } : s)));
              }
            }}
          >
            <option value="">{t("planQueue.pickTemplate")}</option>
            {quickReplies
              .filter((q) => `${q.title}\n${q.body}`.toLocaleLowerCase().includes(templateQuery.toLocaleLowerCase()))
              .map((q) => <option key={q.id} value={q.id}>{q.title}</option>)}
          </select>
          <Textarea
            disabled={recording}
            rows={3}
            maxLength={4000}
            aria-label={t("planQueue.stepText", { number: index + 2 })}
            value={step.text}
            onChange={(e) => params.onStepsChange((list) => list.map((s, i) => (i === index ? { ...s, text: e.target.value } : s)))}
          />
          {step.media && (
            <>
              <p className="break-all text-xs text-zinc-400">{step.media.fileName}</p>
              {step.media.kind === "image" && <img src={step.media.dataUrl} alt={step.media.fileName} className="max-h-24 object-contain" />}
              {step.media.kind === "audio" && <audio controls src={step.media.dataUrl} aria-label={t("voice.previewAudio")} className="w-full" />}
              <Button size="sm" disabled={recording} onClick={() => { params.onCancelMediaRead(); params.onStepsChange((list) => list.map((s, i) => (i === index ? { ...s, media: undefined } : s))); }}>
                {t("settingsQuickReplies.removeMedia")}
              </Button>
            </>
          )}
          {!step.media && (
            <PlanVoiceRecorder
              disabled={busy || reading || recording}
              onBusyChange={params.onRecordingBusyChange}
              onRecorded={(attachment: NonNullable<ScheduledPlan["media"]>) => {
                params.onStepsChange((list) => list.map((value, i) => (i === index ? { ...value, media: attachment } : value)));
                params.onAudioModeVoice();
              }}
            />
          )}
          <label className="block space-y-1 text-xs text-zinc-400">
            <span>{t("planQueue.gap")}</span>
            <Input
              type="number"
              min={20}
              max={3600}
              disabled={recording}
              aria-label={t("planQueue.stepGap", { number: index + 2 })}
              value={step.gapSec ?? gapSec}
              onInput={(e) => {
                const value = Number(e.currentTarget.value);
                params.onStepsChange((list) => list.map((s, i) => (i === index ? { ...s, gapSec: value } : s)));
              }}
            />
          </label>
          <details className="text-xs text-zinc-500">
            <summary className="cursor-pointer py-1" aria-label={t("planQueue.stepTools", { number: index + 2 })}>•••</summary>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={reading || recording} onClick={() => params.onAttachMedia(index + 1)}>{t("settingsQuickReplies.addMedia")}</Button>
              <Button size="sm" disabled={recording} onClick={() => params.onMoveStep(index + 1, -1)}>{t("planQueue.moveUp")}</Button>
              <Button size="sm" disabled={recording || index === steps.length - 1} onClick={() => params.onMoveStep(index + 1, 1)}>{t("planQueue.moveDown")}</Button>
              <Button size="sm" disabled={recording} onClick={() => { params.onCancelMediaRead(); params.onStepsChange((list) => list.filter((_, i) => i !== index)); }}>{t("common.delete")}</Button>
            </div>
          </details>
        </div>
      ))}
      <Button size="sm" disabled={steps.length >= MAX_PLAN_STEPS - 1 || reading || recording} onClick={params.onAddStep}>
        {t("planQueue.addStep")}
      </Button>
      {hasVideo && (
        <label className="flex items-center gap-2 text-xs text-zinc-400">
          <input type="checkbox" checked={nativeMedia} onChange={(e) => params.onNativeMediaChange(e.target.checked)} />
          {t("planQueue.nativeVideo")}
        </label>
      )}
    </>
  );
}

export function renderPlanDialogFooter(params: {
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  recipientCount: number;
  stepCount: number;
  error: string;
  review: boolean;
  startNow: boolean;
  valid: boolean;
  contentValid: boolean;
  busy: boolean;
  reading: boolean;
  recording: boolean;
  hasDuplicateIds: boolean;
  bookmarkIcon: ReactNode;
  onSaveTemplate: () => void;
  onBack: () => void;
}) {
  const { t, recipientCount, stepCount, error, review, startNow, valid, contentValid, busy, reading, recording, hasDuplicateIds } = params;
  return (
    <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800 p-4">
      <div className="min-w-0 flex-1 basis-full text-xs sm:basis-auto">
        <p className="text-zinc-500">{t("planQueue.summary", { recipients: recipientCount, steps: stepCount, messages: recipientCount * stepCount })}</p>
        {error && <p role="alert" className="mt-1 text-rose-400">{error}</p>}
      </div>
      <div className="flex shrink-0 gap-2">
        {!review && (
          <Button type="button" variant="ghost" disabled={!contentValid || busy || reading || recording} className="inline-flex items-center gap-1.5" onClick={params.onSaveTemplate}>
            {params.bookmarkIcon}
            {t("planTemplates.saveAs")}
          </Button>
        )}
        {review && <Button disabled={busy} onClick={params.onBack}>{t("planQueue.back")}</Button>}
        <Button type="submit" variant="primary" disabled={!valid || busy || reading || recording}>
          {t(busy ? "common.saving" : hasDuplicateIds ? "planQueue.confirmDuplicate" : review ? (startNow ? "planQueue.confirmBulk" : "planQueue.confirm") : "planQueue.preview")}
        </Button>
      </div>
    </footer>
  );
}
