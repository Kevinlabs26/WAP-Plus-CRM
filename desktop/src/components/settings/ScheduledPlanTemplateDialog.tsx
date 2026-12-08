import { X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Textarea } from "@/components/ui/primitives";
import { PlanVoiceRecorder } from "@/components/chat/PlanVoiceRecorder";
import { useI18n } from "@/i18n";
import { MAX_PLAN_STEPS, type ScheduledPlanStep } from "@/lib/scheduledPlans";
import { saveScheduledPlanTemplate } from "@/lib/scheduledPlanTemplateActions";
import {
  cloneTemplateMedia,
  cloneTemplateSteps,
  collectTemplateCategories,
  type ScheduledPlanTemplate,
} from "@/lib/scheduledPlanTemplates";
import { useAppStore } from "@/store/appStore";
import {
  moveTemplateStepList,
  readAttachmentKind,
  renderDefaultRhythmSection,
  renderMediaPreview,
  renderQuickReplyImportSelect,
  renderTemplateMetaFields,
  renderTemplateStepCards,
} from "./scheduledPlanTemplateFormParts";

export function ScheduledPlanTemplateDialog({
  template,
  onClose,
}: {
  template?: ScheduledPlanTemplate;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const quickReplies = useAppStore((s) => s.settings.quickReplies || []);
  const savedTemplates = useAppStore((s) => s.settings.scheduledPlanTemplates || []);
  const pushToast = useAppStore((s) => s.pushToast);

  const [title, setTitle] = useState(() => template?.title || "");
  const [category, setCategory] = useState(() => template?.category || "");
  const [text, setText] = useState(() => template?.text || "");
  const [media, setMedia] = useState(() => cloneTemplateMedia(template?.media));
  const [steps, setSteps] = useState<ScheduledPlanStep[]>(() => cloneTemplateSteps(template?.steps));
  const [audioMode, setAudioMode] = useState<NonNullable<ScheduledPlanTemplate["audioMode"]>>(
    () => template?.audioMode || (template?.nativeMedia ? "audio" : "voice")
  );
  const [nativeMedia, setNativeMedia] = useState(() => Boolean(template?.nativeMedia));
  const [gapSec, setGapSec] = useState<number | undefined>(() => template?.gapSec);
  const [gapMaxSec, setGapMaxSec] = useState<number | undefined>(() => template?.gapMaxSec);
  const [quiet, setQuiet] = useState(() => Boolean(template?.quietHours));
  const [quietStart, setQuietStart] = useState(() => template?.quietHours?.start || "22:00");
  const [quietEnd, setQuietEnd] = useState(() => template?.quietHours?.end || "08:00");
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState("");

  const formRef = useRef<HTMLFormElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const fileStepRef = useRef(0);
  const readerRef = useRef<FileReader | null>(null);
  const categories = useMemo(() => collectTemplateCategories(savedTemplates), [savedTemplates]);
  const allSteps = [{ text, media }, ...steps];
  const hasAudio = allSteps.some((item) => item.media?.kind === "audio");
  const hasVideo = allSteps.some((item) => item.media?.kind === "video");
  const contentValid =
    Boolean(title.trim()) &&
    allSteps.length <= MAX_PLAN_STEPS &&
    allSteps.every((item) => Boolean(item.text.trim()) || Boolean(item.media));

  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    formRef.current?.querySelector<HTMLElement>("input,textarea")?.focus();
    return () => {
      readerRef.current?.abort();
      readerRef.current = null;
      previousFocus?.focus();
    };
  }, []);

  function cancelMediaRead() {
    readerRef.current?.abort();
    readerRef.current = null;
    setReading(false);
  }

  function handleMediaFile(file: File) {
    if (recording) return;
    if (file.size > 8 * 1024 * 1024) {
      setError(t("settingsQuickReplies.mediaTooLarge"));
      return;
    }
    setReading(true);
    setError("");
    const stepTarget = fileStepRef.current;
    const reader = new FileReader();
    readerRef.current = reader;
    reader.onload = () => {
      if (readerRef.current !== reader) return;
      const attachment: ScheduledPlanTemplate["media"] = {
        dataUrl: String(reader.result),
        fileName: file.name.slice(0, 180),
        mimeType: file.type || "application/octet-stream",
        size: file.size,
        kind: readAttachmentKind(file.type || ""),
      };
      if (stepTarget === 0) setMedia(attachment);
      else setSteps((list) => list.map((s, idx) => (idx === stepTarget - 1 ? { ...s, media: attachment } : s)));
      setReading(false);
    };
    reader.onerror = () => {
      if (readerRef.current !== reader) return;
      setError(t("settingsQuickReplies.mediaReadFailed"));
      setReading(false);
    };
    reader.readAsDataURL(file);
  }

  function moveStep(index: number, delta: number) {
    if (recording) return;
    cancelMediaRead();
    const next = moveTemplateStepList(text, media, gapSec, steps, index, delta);
    if (!next) return;
    setText(next.text);
    setMedia(next.media);
    setSteps(next.steps);
  }

  async function handleSubmit() {
    if (!contentValid || busy || reading || recording) return;
    setBusy(true);
    setError("");
    try {
      await saveScheduledPlanTemplate(
        {
          title: title.trim(),
          category: category.trim() || undefined,
          text,
          media,
          steps: steps.length ? steps : undefined,
          gapSec: gapSec && Number.isFinite(gapSec) ? gapSec : undefined,
          gapMaxSec: gapSec && gapMaxSec && Number.isFinite(gapMaxSec) ? gapMaxSec : undefined,
          quietHours: quiet ? { start: quietStart, end: quietEnd } : undefined,
          nativeMedia,
          audioMode: hasAudio ? audioMode : template?.audioMode,
        },
        template?.id
      );
      pushToast(t("planTemplates.saved"), "success");
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("planQueue.failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="plan-template-dialog-title"
      className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/70 p-4"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (!busy) onClose();
        }
      }}
    >
      <form
        ref={formRef}
        className="flex max-h-[90vh] w-full max-w-2xl flex-col rounded-xl border border-zinc-800 bg-zinc-900 shadow-2xl"
        onSubmit={(event) => { event.preventDefault(); void handleSubmit(); }}
      >
        <header className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
          <h2 id="plan-template-dialog-title" className="font-semibold text-zinc-100">
            {t(template ? "planTemplates.edit" : "planTemplates.create")}
          </h2>
          <Button type="button" size="xs" variant="ghost" disabled={busy} aria-label={t("common.close")} onClick={onClose}>
            <X className="h-4 w-4" />
          </Button>
        </header>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          {renderTemplateMetaFields({
            t, title, category, categories,
            onTitleChange: setTitle,
            onCategoryChange: setCategory,
          })}

          {renderQuickReplyImportSelect({
            t, quickReplies,
            onPick: (found) => {
              cancelMediaRead();
              if (!title.trim()) setTitle(found.title);
              setText(found.body);
              setMedia(cloneTemplateMedia(found.media));
            },
          })}

          {hasAudio && (
            <label className="flex items-center justify-between gap-2 text-xs text-zinc-400">
              <span>{t("planQueue.audioMode")}</span>
              <select
                aria-label={t("planQueue.audioMode")}
                className="ui-control px-2"
                value={audioMode}
                onChange={(e) => setAudioMode(e.target.value as NonNullable<ScheduledPlanTemplate["audioMode"]>)}
              >
                {(["voice", "audio", "file"] as const).map((mode) => (
                  <option key={mode} value={mode}>{t(`planQueue.audioMode.${mode}`)}</option>
                ))}
              </select>
            </label>
          )}

          <label className="block space-y-1 text-xs text-zinc-400">
            <span>{t("scheduled.message")} · {text.length}/4000</span>
            <Textarea rows={4} maxLength={4000} value={text} onChange={(e) => setText(e.target.value)} />
          </label>

          {media && (
            <div className="space-y-2 rounded-lg border border-zinc-700 p-3">
              {renderMediaPreview(media)}
              <p className="break-all text-xs text-zinc-400">{media.fileName}</p>
              <Button type="button" size="sm" disabled={recording} onClick={() => { cancelMediaRead(); setMedia(undefined); }}>
                {t("settingsQuickReplies.removeMedia")}
              </Button>
            </div>
          )}

          <input
            ref={fileInputRef}
            type="file"
            className="hidden"
            aria-label={t("settingsQuickReplies.addMedia")}
            onChange={(e) => { const file = e.target.files?.[0]; e.currentTarget.value = ""; if (file) handleMediaFile(file); }}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={reading || recording} onClick={() => { fileStepRef.current = 0; fileInputRef.current?.click(); }}>
              {t(reading ? "quickLibrary.readingMedia" : "settingsQuickReplies.addMedia")}
            </Button>
            {!media && (
              <PlanVoiceRecorder
                disabled={busy || reading || recording}
                onBusyChange={setRecording}
                onRecorded={(attachment) => { setMedia(attachment); setAudioMode("voice"); }}
              />
            )}
            {!!steps.length && (
              <Button type="button" size="xs" variant="ghost" disabled={recording} onClick={() => moveStep(0, 1)}>
                {t("planQueue.moveDown")}
              </Button>
            )}
          </div>

          {renderTemplateStepCards({
            t, steps, gapSec, hasVideo, nativeMedia, busy, reading, recording,
            onUpdateStepText: (index, nextText) => setSteps((list) => list.map((s, i) => (i === index ? { ...s, text: nextText } : s))),
            onUpdateStepGap: (index, nextGap) => setSteps((list) => list.map((s, i) => (i === index ? { ...s, gapSec: nextGap } : s))),
            onRemoveStepMedia: (index) => { cancelMediaRead(); setSteps((list) => list.map((s, i) => (i === index ? { ...s, media: undefined } : s))); },
            onAttachStepMedia: (index) => { fileStepRef.current = index + 1; fileInputRef.current?.click(); },
            onRecordedStepMedia: (index, attachment) => { setSteps((list) => list.map((s, i) => (i === index ? { ...s, media: attachment } : s))); setAudioMode("voice"); },
            onMoveStep: moveStep,
            onDeleteStep: (index) => { cancelMediaRead(); setSteps((list) => list.filter((_, i) => i !== index)); },
            onAddStep: () => setSteps((list) => [...list, { text: "" }]),
            onToggleNativeMedia: setNativeMedia,
            onRecordingBusyChange: setRecording,
          })}

          {renderDefaultRhythmSection({
            t, gapSec, gapMaxSec, quiet, quietStart, quietEnd,
            onGapSecChange: setGapSec,
            onGapMaxSecChange: setGapMaxSec,
            onQuietToggle: setQuiet,
            onQuietStartChange: setQuietStart,
            onQuietEndChange: setQuietEnd,
          })}
          {error && <p role="alert" className="text-xs text-rose-400">{error}</p>}
        </div>

        <footer className="flex justify-end gap-2 border-t border-zinc-800 px-4 py-3">
          <Button type="button" disabled={busy} variant="ghost" onClick={onClose}>{t("common.cancel")}</Button>
          <Button type="submit" variant="primary" disabled={!contentValid || busy || reading || recording}>
            {t(busy ? "common.saving" : "dialog.save")}
          </Button>
        </footer>
      </form>
    </div>
  );
}
