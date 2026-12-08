import { Bookmark, MessageSquareText, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { Button, Input } from "@/components/ui/primitives";
import { useI18n } from "@/i18n";
import {
  deleteScheduledPlanTemplate,
  duplicateScheduledPlanTemplate,
} from "@/lib/scheduledPlanTemplateActions";
import {
  collectTemplateCategories,
  filterScheduledPlanTemplates,
  templateSteps,
  type ScheduledPlanTemplate,
} from "@/lib/scheduledPlanTemplates";
import { useAppStore } from "@/store/appStore";
import { ScheduledPlanTemplateDialog } from "./ScheduledPlanTemplateDialog";

function formatUpdatedAt(value: string, locale: string): string {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return "";
  return new Date(time).toLocaleString(locale, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function TemplateMediaStrip({ template }: { template: ScheduledPlanTemplate }) {
  const attachments = templateSteps(template).map((step) => step.media).filter(Boolean);
  if (!attachments.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {attachments.map((media, index) => (
        <div key={index} className="flex min-w-0 items-center gap-1.5" title={media!.fileName}>
          {media!.kind === "image" && (
            <img loading="lazy" src={media!.dataUrl} alt={media!.fileName} className="max-h-12 max-w-16 rounded object-contain" />
          )}
          {media!.kind === "audio" && (
            <audio controls preload="none" src={media!.dataUrl} aria-label={media!.fileName} className="h-8 max-w-48" />
          )}
          {media!.kind === "video" && (
            <video controls preload="metadata" src={media!.dataUrl} aria-label={media!.fileName} className="max-h-12 max-w-20 rounded" />
          )}
          {media!.kind === "file" && (
            <span className="max-w-48 truncate text-xs text-brand">{media!.fileName}</span>
          )}
        </div>
      ))}
    </div>
  );
}

export function ScheduledPlanTemplatesPanel({
  onUseTemplate,
}: {
  onUseTemplate: (template: ScheduledPlanTemplate) => void;
}) {
  const { t, locale } = useI18n();
  const templates = useAppStore((s) => s.settings.scheduledPlanTemplates || []);
  const pushToast = useAppStore((s) => s.pushToast);
  const requestConfirm = useAppStore((s) => s.requestConfirm);

  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");
  const [editing, setEditing] = useState<{ template?: ScheduledPlanTemplate } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const categories = useMemo(() => collectTemplateCategories(templates), [templates]);
  const visible = useMemo(
    () => filterScheduledPlanTemplates(templates, query, category),
    [templates, query, category]
  );

  async function handleDuplicate(template: ScheduledPlanTemplate) {
    setBusyId(template.id);
    try {
      await duplicateScheduledPlanTemplate(template.id, t("planTemplates.copySuffix"));
      pushToast(t("planTemplates.saved"), "success");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : t("planQueue.failed"), "error");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(template: ScheduledPlanTemplate) {
    const confirmed = await requestConfirm({
      title: t("planTemplates.tab"),
      description: t("planTemplates.deleteConfirm", { title: template.title }),
      confirmLabel: t("settingsScheduled.deleteRecord"),
      cancelLabel: t("common.keep"),
      tone: "danger",
    });
    if (!confirmed) return;
    setBusyId(template.id);
    try {
      await deleteScheduledPlanTemplate(template.id);
      pushToast(t("planTemplates.deleted"), "success");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : t("planQueue.failed"), "error");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-3">
      {editing && (
        <ScheduledPlanTemplateDialog template={editing.template} onClose={() => setEditing(null)} />
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label={t("planTemplates.search")}
          placeholder={t("planTemplates.search")}
          className="min-w-48 flex-1"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <Button type="button" variant="primary" size="sm" onClick={() => setEditing({})}>
          {t("planTemplates.create")}
        </Button>
      </div>

      {!!categories.length && (
        <div className="flex flex-wrap gap-1">
          <Button size="xs" variant={category === "all" ? "primary" : "ghost"} onClick={() => setCategory("all")}>
            {t("planTemplates.allCategories")}
          </Button>
          {categories.map((item) => (
            <Button key={item} size="xs" variant={category === item ? "primary" : "ghost"} onClick={() => setCategory(item)}>
              {item}
            </Button>
          ))}
        </div>
      )}

      {visible.map((template) => {
        const steps = templateSteps(template);
        const preview = steps
          .map((step, index) => (step.text ? `${steps.length > 1 ? `${index + 1}. ` : ""}${step.text}` : ""))
          .filter(Boolean)
          .join(" · ");
        const disabled = busyId === template.id;
        return (
          <article key={template.id} className="space-y-2 rounded-lg border border-zinc-800 bg-zinc-950/35 p-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Bookmark className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
                  <h4 className="truncate font-medium text-zinc-100">{template.title}</h4>
                  {template.category && (
                    <span className="rounded bg-zinc-800 px-2 py-0.5 text-2xs text-zinc-300">
                      {template.category}
                    </span>
                  )}
                  {steps.length > 1 && (
                    <span className="text-2xs text-zinc-400">
                      {t("planQueue.sequenceCount", { count: steps.length })}
                    </span>
                  )}
                </div>
                <p className="text-xs text-zinc-500">
                  {t("planTemplates.updatedAt", { time: formatUpdatedAt(template.updatedAt, locale) })}
                  {template.gapSec
                    ? ` · ${template.gapMaxSec && template.gapMaxSec > template.gapSec
                        ? t("planQueue.paceRange", { range: `${template.gapSec}–${template.gapMaxSec}` })
                        : t("planQueue.pace", { seconds: template.gapSec })}`
                    : ""}
                  {template.quietHours ? ` · ${template.quietHours.start}–${template.quietHours.end}` : ""}
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1">
                <Button type="button" size="xs" variant="primary" disabled={disabled} onClick={() => onUseTemplate(template)}>
                  {t("planTemplates.use")}
                </Button>
                <Button type="button" size="xs" variant="ghost" disabled={disabled} onClick={() => setEditing({ template })}>
                  {t("planTemplates.edit")}
                </Button>
                <Button type="button" size="xs" variant="ghost" disabled={disabled} onClick={() => void handleDuplicate(template)}>
                  {t("planTemplates.duplicate")}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="text-rose-300 hover:text-rose-200"
                  aria-label={t("common.delete")}
                  disabled={disabled}
                  onClick={() => void handleDelete(template)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
            {!!preview && (
              <div className="flex min-w-0 items-start gap-2 rounded-lg bg-zinc-900/45 px-2.5 py-2">
                <MessageSquareText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-zinc-500" />
                <p className="line-clamp-2 min-w-0 whitespace-pre-wrap break-words text-xs leading-5 text-zinc-300">{preview}</p>
              </div>
            )}
            <TemplateMediaStrip template={template} />
          </article>
        );
      })}

      {!visible.length && (
        <div className="rounded-lg border border-dashed border-zinc-700 px-5 py-10 text-center text-sm text-zinc-500">
          <p>{t("planTemplates.empty")}</p>
          <p className="mt-2 text-xs">{t("planTemplates.emptyHint")}</p>
          {!templates.length && (
            <Button type="button" size="sm" variant="primary" className="mt-4" onClick={() => setEditing({})}>
              {t("planTemplates.create")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
