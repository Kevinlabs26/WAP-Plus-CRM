import { Bookmark } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Input, Textarea } from "@/components/ui/primitives";
import { useAppStore } from "@/store/appStore";
import { useI18n } from "@/i18n";
import { DuplicateScheduledPlanError, saveScheduledPlan } from "@/lib/scheduledPlanActions";
import { saveScheduledPlanTemplate } from "@/lib/scheduledPlanTemplateActions";
import type { ScheduledPlanTemplate } from "@/lib/scheduledPlanTemplates";
import { parsePhoneEntries } from "@/lib/phoneEntries";
import { PlanVoiceRecorder } from "./PlanVoiceRecorder";
import {
  buildFirstContactAccountSlots, buildInitialPlanFormState, buildTemplateDraftFromDialog,
  handleScheduledDialogKeyDown, reorderPlanSteps, resolvePlanTemplateSelection,
  startPlanMediaFileRead, validatePlanPreviewInputs,
} from "./scheduledPlanDialogHelpers";
import {
  renderPlanDialogFooter, renderPlanReviewStepList, renderPlanStepsEditor, renderPlanTemplateSelectField, renderPrimaryMediaBox,
} from "./scheduledPlanStepFields";
import {
  renderAdvancedTimingOptions, renderBlockedTargetsNotice, renderFirstContactAllocationFieldset,
  renderPhoneMatchFilter, renderPlanNotesDetails, renderTargetCandidatesList,
} from "./scheduledPlanTargetFields";
import { scheduledPlanHistoryAccounts, recipientKey, scheduledFolderChatIds, inspectScheduledPlanTargets, MAX_SCHEDULED_PLAN_ITEMS, validScheduledGap, MAX_PLAN_STEPS, type ScheduledPlan, type ScheduledPlanStep } from "@/lib/scheduledPlans";

function localTime() {
  const date = new Date(Date.now() + 5 * 60_000);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function ScheduledPlanDialog({ chatIds, folderId, initialText = "", initialStartNow = false, initialTemplate, onClose }: {
  chatIds?: string[]; folderId?: string; initialText?: string; initialStartNow?: boolean; initialTemplate?: ScheduledPlanTemplate; onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const initialForm = useMemo(() => buildInitialPlanFormState(initialText, initialTemplate), [initialText, initialTemplate]);
  const settings = useAppStore(s => s.settings);
  const chats = useAppStore(s => s.chats);
  const contacts = useAppStore(s => s.contacts);
  const contactsById = useMemo(() => new Map(contacts.map(contact => [contact.id, contact])), [contacts]);
  const messages = useAppStore(s => s.messages);
  const pushToast = useAppStore(s => s.pushToast);
  const [includeChildren, setIncludeChildren] = useState(false);
  const [selected, setSelected] = useState(() => new Set(chatIds || (folderId ? scheduledFolderChatIds(settings, folderId, false) : [])));
  const [confirmedFirstContacts, setConfirmedFirstContacts] = useState(() => new Set<string>());
  const [firstContactQuotas, setFirstContactQuotas] = useState<Record<string, number>>();
  const [defaultAccountId, setDefaultAccountId] = useState(() => settings.waAccounts.find(account => account.id === settings.liveBaileysAccountId)?.id || settings.waAccounts.find(account => account.id === settings.activeAccountId)?.id || settings.waAccounts[0]?.id || "");
  const [query, setQuery] = useState("");
  const [numberQuery, setNumberQuery] = useState("");
  const [templateQuery, setTemplateQuery] = useState("");
  const [title, setTitle] = useState(initialForm.title);
  const [text, setText] = useState(initialForm.text);
  const [media, setMedia] = useState<ScheduledPlan["media"]>(initialForm.media);
  const [steps, setSteps] = useState<ScheduledPlanStep[]>(initialForm.steps);
  const [endAt, setEndAt] = useState("");
  const [quiet, setQuiet] = useState(initialForm.quiet);
  const [quietStart, setQuietStart] = useState(initialForm.quietStart);
  const [quietEnd, setQuietEnd] = useState(initialForm.quietEnd);
  const [nativeMedia, setNativeMedia] = useState(initialForm.nativeMedia);
  const [audioMode, setAudioMode] = useState<NonNullable<ScheduledPlan["audioMode"]>>(initialForm.audioMode);
  const [dueAt, setDueAt] = useState(localTime);
  const [startNow, setStartNow] = useState(initialStartNow);
  const [gapSec, setGapSec] = useState(initialForm.gapSec);
  const [gapMaxSec, setGapMaxSec] = useState<number | undefined>(initialForm.gapMaxSec);
  const [page, setPage] = useState(0);
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState("");
  const [duplicateIds,setDuplicateIds] = useState<string[]>([]);
  const formRef = useRef<HTMLFormElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const readerRef = useRef<FileReader | null>(null);
  const fileStep = useRef(0);
  const dueAtInput = useRef<HTMLInputElement>(null);
  const gapInput = useRef<HTMLInputElement>(null);
  const gapMaxInput = useRef<HTMLInputElement>(null);
  const folder = settings.chatFolders.find(item => item.id === folderId);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const lastContacted = useMemo(() => scheduledPlanHistoryAccounts({chats, contacts, messages}), [chats, contacts, messages]);
  const { items: candidates, blocked } = useMemo(() => {
    const ids = folderId ? scheduledFolderChatIds(settings, folderId, includeChildren) : chatIds;
    const result = inspectScheduledPlanTargets({ settings, chats, contacts, messages }, ids, defaultAccountId, confirmedFirstContacts);
    return { items: result.items, blocked: result.blocked.filter(item => item.reason !== "duplicate") };
  }, [settings, chats, contacts, messages, chatIds, folderId, includeChildren, defaultAccountId, confirmedFirstContacts]);
  const unconfirmed = blocked.filter(item => item.reason === "history");
  const selectedItems = candidates.filter(item => selected.has(item.chatId));
  const isFirstContact = (item: typeof selectedItems[number]) => !item.recipient.endsWith("@g.us") && !lastContacted.has(recipientKey("", item.recipient));
  const defaultAccountCount = selectedItems.filter(isFirstContact).length;
  const slots = firstContactQuotas && buildFirstContactAccountSlots(settings.waAccounts, firstContactQuotas, defaultAccountCount);
  let nextSlot = 0;
  const assigned = new Map(selectedItems.filter(isFirstContact).map(item => [item.chatId, slots ? slots[nextSlot++] : item.accountId]));
  const needsAllocation = !!slots && slots.length < defaultAccountCount;
  const chosen = selectedItems.map(item => ({ ...item, accountId: assigned.get(item.chatId) || item.accountId }));
  const numberEntries = useMemo(() => new Set(parsePhoneEntries(numberQuery)), [numberQuery]);
  const numberMatchIds = useMemo(() => new Set(candidates.filter(item =>
    /^\+?\d{7,15}$/.test(item.recipient) && numberEntries.has(item.recipient.replace(/\D/g, ""))
  ).map(item => item.chatId)), [candidates, numberEntries]);
  const visible = candidates.filter(item => (!review || selected.has(item.chatId)) && `${item.contactName}\n${item.recipient}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const currentPage = Math.min(page, Math.max(0, Math.ceil(visible.length / 50) - 1));
  const pageItems = visible.slice(currentPage * 50, currentPage * 50 + 50);
  const hasAudio = [media,...steps.map(step=>step.media)].some(attachment=>attachment?.kind==="audio");
  const hasVideo = [media,...steps.map(step=>step.media)].some(attachment=>attachment?.kind==="video");
  const sequence = [{text,media},...steps].flatMap(s=>audioMode!=="file"&&s.media?.kind==="audio"&&s.text.trim()?[{text:s.text,gapSec:s.gapSec},{...s,text:""}]:[s]);
  const contentValid = sequence.length<=MAX_PLAN_STEPS && sequence.every(s=>(!!s.text.trim()||!!s.media)&&s.text.length<=4000 && (s.gapSec===undefined||Number.isFinite(s.gapSec)&&s.gapSec>=20&&s.gapSec<=3600));
  const valid = !needsAllocation && chosen.length > 0 && chosen.length <= MAX_SCHEDULED_PLAN_ITEMS && contentValid && validScheduledGap(gapSec, gapMaxSec) && (startNow || Date.parse(dueAt) > Date.now()) && (!endAt||Date.parse(endAt)>(startNow?Date.now():Date.parse(dueAt))) && (!quiet||quietStart!==quietEnd);
  const pace = gapMaxSec !== undefined && gapMaxSec > gapSec ? `${gapSec}–${gapMaxSec}` : String(gapSec);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    formRef.current?.querySelector<HTMLElement>('input:not([type="file"]),textarea')?.focus();
    return () => { const reader = readerRef.current; readerRef.current = null; reader?.abort(); previous?.focus(); };
  }, []);

  return <div role="dialog" aria-modal="true" aria-labelledby="scheduled-plan-title" className="fixed inset-0 z-[10000] overflow-hidden bg-zinc-950"
    onKeyDown={(event) => handleScheduledDialogKeyDown(event, formRef.current, busy, onClose)}>
    <form ref={formRef} className="flex h-full w-full flex-col bg-zinc-900"
      onSubmit={event => {
        event.preventDefault(); if (busy || reading || recording) return;
        if (!review) {
          // Native date/number editors can commit their last segment on submit, after the last React change event.
          const preview = validatePlanPreviewInputs({
            dueAtValue: dueAtInput.current?.value || dueAt,
            gapValue: Number(gapInput.current?.value ?? gapSec),
            gapMaxRaw: gapMaxInput.current?.value ?? gapMaxSec,
            startNow, endAt, needsAllocation, chosenCount: chosen.length, contentValid,
          });
          if (!preview.ok) { if (preview.errorKey) setError(t(preview.errorKey)); return; }
          setDueAt(preview.dueAt); setGapSec(preview.gapSec); setGapMaxSec(preview.gapMaxSec);
          setReview(true); setQuery(""); setPage(0); setError(""); if (contentRef.current) contentRef.current.scrollTop = 0; return;
        }
        if (valid) void save();
      }}>
      <header className="flex items-center justify-between border-b border-zinc-800 p-4">
        <h2 id="scheduled-plan-title" className="font-semibold text-zinc-100">{t(review ? "planQueue.preview" : startNow ? "planQueue.bulkTitle" : "planQueue.create")}</h2>
        <Button disabled={busy} variant="ghost" onClick={onClose}>{t("common.close")}</Button>
      </header>
      <div className="grid min-h-0 flex-1 gap-4 overflow-y-auto p-4 md:grid-cols-2 md:overflow-hidden">
        <div ref={contentRef} className="min-w-0 space-y-3 md:overflow-y-auto md:pr-1">
          {!review ? <fieldset disabled={recording || busy} className="space-y-3">
            <label className="block space-y-1 text-xs text-zinc-400"><span>{t("planQueue.name")}</span><Input maxLength={80} value={title} onChange={event => setTitle(event.target.value)} /></label>
            {renderPlanTemplateSelectField({
              t, locale, templateQuery, onTemplateQueryChange: setTemplateQuery,
              savedTemplates: settings.scheduledPlanTemplates || [],
              quickReplies: settings.quickReplies,
              savedPlans: settings.scheduledPlans || [],
              onSelectValue: applyTemplateOption,
            })}
            {hasAudio&&<label className="flex items-center justify-between gap-2 text-xs text-zinc-400">{t("planQueue.audioMode")}<select className="ui-control px-2" aria-label={t("planQueue.audioMode")} value={audioMode} onChange={event=>setAudioMode(event.target.value as NonNullable<ScheduledPlan["audioMode"]>)}>{(["voice","audio","file"] as const).map(mode=><option key={mode} value={mode}>{t(`planQueue.audioMode.${mode}`)}</option>)}</select></label>}
            <label className="block space-y-1 text-xs text-zinc-400"><span>{t("scheduled.message")} · {text.length}/4000</span><Textarea rows={4} maxLength={4000} value={text} onChange={event => setText(event.target.value)} /></label>
          </fieldset> : <><h3 className="font-medium text-zinc-100">{title || t("planQueue.create")}</h3>{sequence.length===1&&<p className="whitespace-pre-wrap break-words text-sm text-zinc-300">{text}</p>}</>}
          {media && (!review || sequence.length === 1) && renderPrimaryMediaBox({
            t, media, review, recording,
            onRemove: () => { cancelMediaRead(); setMedia(undefined); },
          })}
          {!review && <><input ref={fileInput} type="file" className="hidden" aria-label={t("settingsQuickReplies.addMedia")} onChange={event => {
            const file = event.target.files?.[0]; event.currentTarget.value = ""; if (file) readMedia(file);
          }} /><div className="flex flex-wrap items-start gap-2"><Button size="sm" disabled={reading || recording} onClick={() => {fileStep.current=0;fileInput.current?.click();}}>{t(reading ? "quickLibrary.readingMedia" : "settingsQuickReplies.addMedia")}</Button>{!media && <PlanVoiceRecorder disabled={busy || reading || recording} onBusyChange={setRecording} onRecorded={attachment => { setMedia(attachment); setAudioMode("voice"); }} />}</div></>}
          {!review && !!steps.length && <details className="text-xs text-zinc-500"><summary className="cursor-pointer" aria-label={t("planQueue.stepTools", { number: 1 })}>•••</summary><Button size="sm" disabled={recording} onClick={()=>moveStep(0,1)}>{t("planQueue.moveDown")}</Button></details>}
          {!review && renderPlanStepsEditor({
            t, steps, quickReplies: settings.quickReplies, templateQuery, gapSec, hasVideo, nativeMedia, busy, reading, recording,
            onCancelMediaRead: cancelMediaRead,
            onStepsChange: setSteps,
            onAttachMedia: (stepNumber) => { fileStep.current = stepNumber; fileInput.current?.click(); },
            onAudioModeVoice: () => setAudioMode("voice"),
            onMoveStep: moveStep,
            onAddStep: () => setSteps(list => [...list, { text: "" }]),
            onNativeMediaChange: setNativeMedia,
            onRecordingBusyChange: setRecording,
          })}
          {review&&sequence.length>1&&renderPlanReviewStepList(t,sequence,pace)}

        </div>
        <aside className="flex min-h-0 min-w-0 flex-col gap-3 md:overflow-y-auto">
          <h3 className="text-sm font-medium text-zinc-200">{t("planQueue.targets", { count: chosen.length })} {folder ? "· " + folder.name : ""}</h3>
          {renderBlockedTargetsNotice({
            t, review, blocked, unconfirmedCount: unconfirmed.length, defaultAccountId,
            onConfirmAllFirstContacts: () => {
              const ids = unconfirmed.map(item => item.chatId);
              setConfirmedFirstContacts(previous => new Set([...previous, ...ids]));
              setSelected(previous => new Set([...previous, ...ids]));
            },
          })}
          {!firstContactQuotas && <label className="block space-y-1 text-xs text-zinc-400"><span>{t("planQueue.newContactAccount")}</span><select className="ui-control w-full px-2" value={defaultAccountId} onChange={event => setDefaultAccountId(event.target.value)}>{settings.waAccounts.map(account => <option key={account.id} value={account.id}>{account.label || account.id}</option>)}</select><span className="block">{t("planQueue.accountRoutingHint")}</span></label>}
          {!review && renderFirstContactAllocationFieldset({
            t, waAccounts: settings.waAccounts, firstContactQuotas, needsAllocation,
            slotsLength: slots?.length || 0, eligibleCount: defaultAccountCount,
            existingCount: selectedItems.length - defaultAccountCount,
            onToggleQuotas: (checked) => setFirstContactQuotas(checked ? {} : undefined),
            onChangeQuota: (id, value) => setFirstContactQuotas({ ...firstContactQuotas, [id]: value }),
          })}
          <p className="text-xs text-zinc-500">{t("planQueue.accountRoutingSummary", { contacted: chosen.length - defaultAccountCount, new: defaultAccountCount })}</p>
          {folderId && !review && <label className="flex items-center gap-2 text-xs text-zinc-400"><input type="checkbox" aria-label={t("planQueue.includeChildren")} checked={includeChildren} onChange={event => {
            const include = event.target.checked; setIncludeChildren(include); setSelected(new Set(scheduledFolderChatIds(settings, folderId, include))); setPage(0);
          }} />{t("planQueue.includeChildren")}</label>}
          <Input aria-label={t("planQueue.searchTargets")} placeholder={t("planQueue.searchTargets")} value={query} onChange={event => { setQuery(event.target.value); setPage(0); }} />
          {!review && renderPhoneMatchFilter({
            t, numberQuery, matchCount: numberMatchIds.size,
            onNumberQueryChange: setNumberQuery,
            onAddMatches: () => setSelected(previous => new Set([...previous, ...numberMatchIds])),
            onOnlyMatches: () => setSelected(new Set(numberMatchIds)),
            onRemoveMatches: () => setSelected(previous => new Set([...previous].filter(id => !numberMatchIds.has(id)))),
          })}
          {!review && !!pageItems.length && <label className="flex items-center gap-2 text-xs text-zinc-400"><input type="checkbox" checked={pageItems.every(item => selected.has(item.chatId))} onChange={event => {
            const next = new Set(selected); pageItems.forEach(item => event.target.checked ? next.add(item.chatId) : next.delete(item.chatId)); setSelected(next);
          }} />{t("quickLibrary.selectPage")}</label>}
          {renderTargetCandidatesList({
            t, review, pageItems, currentPage, totalVisible: visible.length, selected, contactsById,
            resolveAccountLabel: (item) => {
              const id = slots && isFirstContact(item) ? assigned.get(item.chatId) : item.accountId;
              return settings.waAccounts.find(account => account.id === id)?.label || id || "—";
            },
            onToggleTarget: (chatId, checked) => { const next = new Set(selected); if (checked) next.add(chatId); else next.delete(chatId); setSelected(next); },
            onPageChange: setPage,
          })}
          <section aria-label={t("planQueue.arrangement")} className="shrink-0 space-y-3 border-t border-zinc-800 pt-3">
          {!review ? <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2 flex flex-wrap gap-2">
              <Button size="sm" aria-pressed={startNow} variant={startNow ? "primary" : "secondary"} onClick={() => setStartNow(true)}>{t("planQueue.queueNow")}</Button>
              <Button size="sm" aria-pressed={!startNow} variant={!startNow ? "primary" : "secondary"} onClick={() => setStartNow(false)}>{t("scheduled.title")}</Button>
            </div>
            {!startNow && <label className="col-span-2 block space-y-1 text-xs text-zinc-400"><span>{t("planQueue.startTime")}</span><Input ref={dueAtInput} aria-label={t("planQueue.startTime")} type="datetime-local" required value={dueAt} onInput={event => setDueAt(event.currentTarget.value)} /></label>}
            <label className="block space-y-1 text-xs text-zinc-400"><span>{t("planQueue.gap")}</span><Input ref={gapInput} type="number" min={20} max={3600} required value={gapSec} onInput={event => setGapSec(Number(event.currentTarget.value))} /></label>
            <label className="block space-y-1 text-xs text-zinc-400"><span>{t("planQueue.gapMax")}</span><Input ref={gapMaxInput} type="number" min={gapSec} max={3600} placeholder={String(gapSec)} value={gapMaxSec ?? ""} onInput={event => setGapMaxSec(event.currentTarget.value === "" ? undefined : Number(event.currentTarget.value))} /></label>
          </div> : <p className="text-sm text-brand">{startNow ? t("planQueue.queueNow") : new Date(dueAt).toLocaleString(locale, { timeZone }) + " · " + timeZone}<br />{pace === String(gapSec) ? t(sequence.length>1?"planQueue.defaultPace":"planQueue.pace", { seconds: gapSec }) : t("planQueue.paceRange", { range: pace })}</p>}
          {renderAdvancedTimingOptions({
            t, locale, review, endAt, quiet, quietStart, quietEnd, timeZone,
            onEndAtChange: setEndAt, onQuietToggle: setQuiet,
            onQuietStartChange: setQuietStart, onQuietEndChange: setQuietEnd,
          })}

            {renderPlanNotesDetails({ t, review, nativeMedia, hasAudio, audioMode, startNow, timeZone })}
          </section>
          {chosen.length > 1000 && <p role="alert" className="text-xs text-rose-400">{t("planQueue.capacity")}</p>}
        </aside>
      </div>
      {renderPlanDialogFooter({
        t, recipientCount: chosen.length, stepCount: sequence.length, error, review, startNow, valid, contentValid,
        busy, reading, recording, hasDuplicateIds: duplicateIds.length > 0, bookmarkIcon: <Bookmark className="h-3.5 w-3.5" />,
        onSaveTemplate: () => void saveAsTemplate(),
        onBack: () => { setReview(false); setDuplicateIds([]); setError(""); },
      })}
    </form>
  </div>;

  function applyTemplateOption(value: string) {
    const patch = resolvePlanTemplateSelection(value, { templates: settings.scheduledPlanTemplates || [], plans: settings.scheduledPlans || [], quickReplies: settings.quickReplies });
    if (!patch) return;
    cancelMediaRead();
    if (patch.title !== undefined) setTitle(patch.title);
    if (patch.text !== undefined) setText(patch.text);
    setMedia(patch.media);
    if (patch.steps !== undefined) setSteps(patch.steps);
    if (patch.nativeMedia !== undefined) setNativeMedia(patch.nativeMedia);
    if (patch.audioMode !== undefined) setAudioMode(patch.audioMode);
    if (patch.hasGap && patch.gapSec !== undefined) setGapSec(patch.gapSec);
    if ("gapMaxSec" in patch) setGapMaxSec(patch.gapMaxSec);
    if (patch.hasQuiet) { setQuiet(true); setQuietStart(patch.quietStart || "22:00"); setQuietEnd(patch.quietEnd || "08:00"); }
  }

  async function saveAsTemplate() {
    if (!contentValid || busy || reading || recording) return;
    setBusy(true); setError("");
    try {
      await saveScheduledPlanTemplate(buildTemplateDraftFromDialog({ title, fallbackTitle: t("planQueue.create"), text, media, steps, gapSec, gapMaxSec, quiet, quietStart, quietEnd, nativeMedia, audioMode }));
      pushToast(t("planTemplates.saved"), "success");
    } catch (err) { setError(err instanceof Error ? err.message : t("planQueue.failed")); }
    finally { setBusy(false); }
  }

  async function save() {
    setBusy(true); setError("");
    try {
      const input={ title: title.trim() || t(startNow ? "planQueue.bulkTitle" : "planQueue.create"), text:sequence[0].text, media:sequence[0].media,steps:sequence.length>1?sequence.slice(1):undefined,nativeMedia,audioMode, dueAt: startNow ? new Date().toISOString() : new Date(dueAt).toISOString(), gapSec, gapMaxSec, timeZone, items: chosen,endAt:endAt?new Date(endAt).toISOString():undefined,quietHours:quiet?{start:quietStart,end:quietEnd}:undefined };
      let savedId: string;
      try { savedId = await saveScheduledPlan(input,startNow,duplicateIds); }
      catch(error){
        if(!(error instanceof DuplicateScheduledPlanError))throw error;
        setDuplicateIds(ids=>[...new Set([...ids,...error.planIds])]);setError(error.message);return;
      }
      pushToast(t(startNow ? "planQueue.bulkQueued" : "planQueue.saved"), "success"); onClose();
      if (startNow && typeof window !== "undefined") window.dispatchEvent(new CustomEvent("wap:open-batch-progress", { detail: { planId: savedId } }));
    } catch (e) { setError(e instanceof Error ? e.message : t("planQueue.failed")); }
    finally { setBusy(false); }
  }

  function readMedia(file: File) {
    if (recording) return;
    startPlanMediaFileRead({
      file, targetStep: fileStep.current, readerRef, sizeErrorMessage: t("settingsQuickReplies.mediaTooLarge"), readErrorMessage: t("settingsQuickReplies.mediaReadFailed"),
      onStart: () => { setReading(true); setError(""); }, onError: (msg) => { setError(msg); setReading(false); },
      onLoaded: (stepTarget, attachment) => { if (stepTarget === 0) setMedia(attachment); else setSteps(list => list.map((s, i) => i === stepTarget - 1 ? { ...s, media: attachment } : s)); setReading(false); },
    });
  }
  function moveStep(index: number, delta: number) {
    if (recording) return;
    cancelMediaRead(); const next = reorderPlanSteps(text, media, gapSec, steps, index, delta);
    if (!next) return; setText(next.text); setMedia(next.media); setGapSec(next.gapSec); setSteps(next.steps);
  }
  function cancelMediaRead() { readerRef.current?.abort(); readerRef.current = null; setReading(false); }
}
