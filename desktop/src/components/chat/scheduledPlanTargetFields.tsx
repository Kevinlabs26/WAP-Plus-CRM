import { Avatar } from "@/components/ui/Avatar";
import { Button, Input, Textarea } from "@/components/ui/primitives";
import type { TranslationKey } from "@/i18n";
import { MAX_SCHEDULED_PLAN_ITEMS, type ScheduledPlan, type ScheduledPlanItem } from "@/lib/scheduledPlans";

export function renderBlockedTargetsNotice(params: {
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  review: boolean;
  blocked: readonly { chatId: string; name: string; reason: string }[];
  unconfirmedCount: number;
  defaultAccountId: string;
  onConfirmAllFirstContacts: () => void;
}) {
  const { t, review, blocked, unconfirmedCount, defaultAccountId, onConfirmAllFirstContacts } = params;
  if (!blocked.length) return null;
  return (
    <details open={!review} className="shrink-0 rounded bg-amber-500/10 p-2 text-xs text-amber-400">
      <summary className="cursor-pointer">{t("planQueue.blockedTargets", { count: blocked.length })}</summary>
      {!review && !!unconfirmedCount && defaultAccountId && (
        <Button type="button" size="sm" onClick={onConfirmAllFirstContacts}>
          {t("planQueue.confirmFirstContacts", { count: unconfirmedCount })}
        </Button>
      )}
      <ul className="mt-1 max-h-32 space-y-1 overflow-y-auto">
        {blocked.map((item) => (
          <li key={item.chatId} className="break-words">{item.name} · {t(`planQueue.blocked.${item.reason}` as TranslationKey)}</li>
        ))}
      </ul>
    </details>
  );
}

export function renderFirstContactAllocationFieldset(params: {
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  waAccounts: readonly { id: string; label?: string }[];
  firstContactQuotas: Record<string, number> | undefined;
  needsAllocation: boolean;
  slotsLength: number;
  eligibleCount: number;
  existingCount: number;
  onToggleQuotas: (enabled: boolean) => void;
  onChangeQuota: (accountId: string, value: number) => void;
}) {
  const { t, waAccounts, firstContactQuotas, needsAllocation, slotsLength, eligibleCount, existingCount } = params;
  return (
    <fieldset className="space-y-2 text-xs">
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={!!firstContactQuotas} onChange={(e) => params.onToggleQuotas(e.target.checked)} />
        {t("allocation.title")}
      </label>
      {firstContactQuotas && (
        <div className="grid gap-2 sm:grid-cols-2">
          {waAccounts.map((account) => (
            <label key={account.id} className="flex items-center gap-2">
              <span>{account.label || account.id}</span>
              <input
                type="number"
                className="ui-control w-20 px-2"
                min={0}
                max={MAX_SCHEDULED_PLAN_ITEMS}
                aria-label={t("allocation.quota", { name: account.label || account.id })}
                value={firstContactQuotas[account.id] ?? ""}
                onChange={(e) =>
                  params.onChangeQuota(account.id, Math.max(0, Math.min(MAX_SCHEDULED_PLAN_ITEMS, Math.trunc(Number(e.target.value) || 0))))
                }
              />
            </label>
          ))}
        </div>
      )}
      {needsAllocation && (
        <p role="status" className="text-amber-500">
          {t("allocation.summary", { assigned: slotsLength, eligible: eligibleCount, existing: existingCount })}
        </p>
      )}
    </fieldset>
  );
}

export function renderPhoneMatchFilter(params: {
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  numberQuery: string;
  matchCount: number;
  onNumberQueryChange: (value: string) => void;
  onAddMatches: () => void;
  onOnlyMatches: () => void;
  onRemoveMatches: () => void;
}) {
  const { t, numberQuery, matchCount } = params;
  return (
    <details>
      <summary className="cursor-pointer text-xs text-zinc-500 hover:text-zinc-300">
        {t("planQueue.phoneSelection")} · {t("planQueue.phoneMatchCount", { count: matchCount })}
      </summary>
      <div className="mt-2 space-y-1">
        <Textarea rows={2} aria-label={t("planQueue.phoneNumbers")} placeholder={t("planQueue.phoneNumbers")} value={numberQuery} onChange={(e) => params.onNumberQueryChange(e.target.value)} />
        <p className="text-2xs text-zinc-500">{t("planQueue.phoneMatchHint")}</p>
        <div className="flex flex-wrap gap-1">
          <Button variant="ghost" size="xs" className="text-brand" disabled={!matchCount} onClick={params.onAddMatches}>{t("planQueue.addPhoneMatches")}</Button>
          <Button variant="ghost" size="xs" className="text-brand" disabled={!matchCount} onClick={params.onOnlyMatches}>{t("planQueue.onlyPhoneMatches")}</Button>
          <Button variant="ghost" size="xs" className="text-brand" disabled={!matchCount} onClick={params.onRemoveMatches}>{t("planQueue.removePhoneMatches")}</Button>
        </div>
      </div>
    </details>
  );
}

export function renderTargetCandidatesList(params: {
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  review: boolean;
  pageItems: readonly ScheduledPlanItem[];
  currentPage: number;
  totalVisible: number;
  selected: ReadonlySet<string>;
  contactsById: ReadonlyMap<string, { avatarFullUrl?: string; avatarUrl?: string }>;
  resolveAccountLabel: (item: ScheduledPlanItem) => string;
  onToggleTarget: (chatId: string, checked: boolean) => void;
  onPageChange: (nextPage: number) => void;
}) {
  const { t, review, pageItems, currentPage, totalVisible, selected, contactsById, resolveAccountLabel } = params;
  return (
    <>
      <div className="min-h-24 max-h-64 flex-1 space-y-1 overflow-y-auto md:max-h-none">
        {pageItems.map((item, index) => {
          const contact = contactsById.get(item.contactId);
          return (
            <label key={item.id} className="flex items-start gap-2 rounded p-2 hover:bg-zinc-800">
              {!review && (
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={selected.has(item.chatId)}
                  onChange={(e) => params.onToggleTarget(item.chatId, e.target.checked)}
                />
              )}
              <Avatar name={item.contactName} seed={item.contactId} src={contact?.avatarFullUrl || contact?.avatarUrl} size="sm" />
              <span className="min-w-0">
                <span className="block truncate text-sm text-zinc-200">{currentPage * 50 + index + 1}. {item.contactName}</span>
                <span className="block truncate text-xs text-zinc-500">{resolveAccountLabel(item)} · {item.recipient}</span>
              </span>
            </label>
          );
        })}
        {!pageItems.length && <p className="p-4 text-xs text-zinc-500">{t("planQueue.noTargets")}</p>}
      </div>
      {totalVisible > 50 && (
        <div className="flex items-center justify-between text-xs text-zinc-500">
          <Button size="sm" disabled={!currentPage} onClick={() => params.onPageChange(currentPage - 1)}>‹</Button>
          <span>{currentPage + 1}/{Math.max(1, Math.ceil(totalVisible / 50))}</span>
          <Button size="sm" disabled={(currentPage + 1) * 50 >= totalVisible} onClick={() => params.onPageChange(currentPage + 1)}>›</Button>
        </div>
      )}
    </>
  );
}

export function renderPlanNotesDetails(params: {
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  review: boolean;
  nativeMedia: boolean;
  hasAudio: boolean;
  audioMode: NonNullable<ScheduledPlan["audioMode"]>;
  startNow: boolean;
  timeZone: string;
}) {
  const { t, review, nativeMedia, hasAudio, audioMode, startNow, timeZone } = params;
  return (
    <>
      {review && hasAudio && (
        <p className="text-xs text-zinc-400">
          {t("planQueue.audioMode")} · {t(`planQueue.audioMode.${audioMode}`)}
        </p>
      )}
      <details className="text-xs text-zinc-500">
        <summary className="cursor-pointer">{t("planQueue.notes")}</summary>
        <div className="mt-2 space-y-2">
          <p>{t(nativeMedia || (hasAudio && audioMode !== "file") ? "planQueue.nativeHint" : "planQueue.mediaHint")}</p>
          {hasAudio && audioMode === "voice" && <p>{t("planQueue.voiceLimit")}</p>}
          <p>{t("planQueue.snapshot")}</p>
          {startNow && <p>{t("planQueue.queueNowHint")}</p>}
          <p>{timeZone} · {t("planQueue.rules")}</p>
        </div>
      </details>
    </>
  );
}

export function renderAdvancedTimingOptions(params: {
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  locale: string;
  review: boolean;
  endAt: string;
  quiet: boolean;
  quietStart: string;
  quietEnd: string;
  timeZone: string;
  onEndAtChange: (value: string) => void;
  onQuietToggle: (checked: boolean) => void;
  onQuietStartChange: (value: string) => void;
  onQuietEndChange: (value: string) => void;
}) {
  const { t, locale, review, endAt, quiet, quietStart, quietEnd, timeZone } = params;
  if (review) {
    return (
      <p className="text-xs text-zinc-400">
        {endAt && `${t("planQueue.deadline")}: ${new Date(endAt).toLocaleString(locale)}`} {quiet && `${quietStart}–${quietEnd} · ${timeZone}`}
      </p>
    );
  }
  return (
    <details className="border-t border-zinc-800 pt-2.5">
      <summary className="cursor-pointer text-xs text-zinc-500">
        {t("planQueue.advanced")}
        {(endAt || quiet) && <span className="ml-1 text-brand">· {[Boolean(endAt), quiet].filter(Boolean).length}</span>}
      </summary>
      <div className="mt-2 space-y-2 text-xs text-zinc-400">
        <label className="block">{t("planQueue.deadline")}<Input type="datetime-local" value={endAt} onInput={(e) => params.onEndAtChange(e.currentTarget.value)} /></label>
        <label className="flex gap-2"><input type="checkbox" checked={quiet} onChange={(e) => params.onQuietToggle(e.target.checked)} />{t("planQueue.quietHours")}</label>
        {quiet && (
          <div className="flex gap-2">
            <Input type="time" aria-label={t("planQueue.quietStart")} value={quietStart} onInput={(e) => params.onQuietStartChange(e.currentTarget.value)} />
            <Input type="time" aria-label={t("planQueue.quietEnd")} value={quietEnd} onInput={(e) => params.onQuietEndChange(e.currentTarget.value)} />
          </div>
        )}
      </div>
    </details>
  );
}
