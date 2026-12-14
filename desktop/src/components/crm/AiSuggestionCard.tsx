import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/i18n";
import { LocalAiGenerationTimer } from "@/components/ui/LocalAiGenerationTimer";
import { getTranslationContextKey, translateDraftText } from "@/lib/translateDraft";
import type { SuggestionRewriteStyle } from "@/lib/aiSuggestPrompts";
import type { AppSettings } from "@/store/appStore";

type Props = {
  text: string;
  contextKey: string;
  settings: AppSettings;
  language: string;
  onInsert: (mode: "replace" | "append", text: string) => void;
  onRefine?: (
    style: SuggestionRewriteStyle,
    currentText: string,
    signal: AbortSignal
  ) => Promise<{ text: string; error?: string } | null>;
};

const REFINE_STYLES: ReadonlyArray<{
  style: SuggestionRewriteStyle;
  labelKey: "crmPanel.refineShorter" | "crmPanel.refineWarmer" | "crmPanel.refineFormal";
}> = [
  { style: "shorter", labelKey: "crmPanel.refineShorter" },
  { style: "warmer", labelKey: "crmPanel.refineWarmer" },
  { style: "formal", labelKey: "crmPanel.refineFormal" },
];

export function AiSuggestionCard({ text, contextKey, settings, language, onInsert, onRefine }: Props) {
  const { t } = useI18n();
  const [retry, setRetry] = useState(0);
  const [draft, setDraft] = useState<{ context: string; source: string; text: string } | null>(null);
  const [editing, setEditing] = useState(false);
  const [refiningStyle, setRefiningStyle] = useState<SuggestionRewriteStyle | null>(null);
  const [refineError, setRefineError] = useState("");
  const refineAbortRef = useRef<AbortController | null>(null);
  const refineStartedAt = useRef(0);

  const original = draft?.context === contextKey && draft.source === text ? draft.text : text;
  const [result, setResult] = useState<{ key: string; text: string; error: string } | null>(null);
  const translations = useRef(new Map<string, { key: string; text: string; error: string }>());
  const key = JSON.stringify([contextKey, language, getTranslationContextKey(original, language, settings, { googleFirst: true })]);
  const translation = translations.current.get(key) || (result?.key === key ? result : null);

  useEffect(() => {
    setRefiningStyle(null);
    setRefineError("");
    return () => {
      refineAbortRef.current?.abort();
      refineAbortRef.current = null;
    };
  }, [contextKey, text]);

  useEffect(() => {
    if (!language || editing || !original.trim() || translations.current.has(key)) return;
    let active = true;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void translateDraftText(original, language, settings, { googleFirst: true, signal: controller.signal })
        .then((value) => {
          if (!active) return;
          const valid = !value.fallback && !value.error && value.text.trim() && value.targetLang === language;
          const next = { key, text: valid ? value.text : "", error: valid ? "" : value.error || t("crmPanel.translationFailed") };
          if (valid) {
            translations.current.set(key, next);
            while (translations.current.size > 16) translations.current.delete(translations.current.keys().next().value!);
          }
          setResult(next);
        })
        .catch((error) => {
          if (active) setResult({ key, text: "", error: error instanceof Error ? error.message : t("crmPanel.translationFailed") });
        });
    }, 120);
    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
    // The key includes translation configuration; unrelated setting changes must not restart a request.
  }, [key, retry, editing]);

  const handleRefine = async (style: SuggestionRewriteStyle) => {
    if (!onRefine || refiningStyle || !original.trim()) return;
    refineAbortRef.current?.abort();
    const controller = new AbortController();
    refineAbortRef.current = controller;
    refineStartedAt.current = Date.now();
    setRefiningStyle(style);
    setRefineError("");
    try {
      const refined = await onRefine(style, original, controller.signal);
      if (controller.signal.aborted) return;
      if (refined?.text?.trim()) {
        setDraft({ context: contextKey, source: text, text: refined.text.trim() });
      } else if (refined?.error) {
        setRefineError(refined.error);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setRefineError(error instanceof Error ? error.message : t("crmPanel.refineFailed"));
      }
    } finally {
      if (refineAbortRef.current === controller) {
        refineAbortRef.current = null;
        setRefiningStyle(null);
      }
    }
  };

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-2.5 transition-colors hover:border-brand/30 hover:bg-zinc-900">
      {language && !editing ? (
        <p className="max-h-40 overflow-y-auto whitespace-pre-wrap text-[12px] leading-5 text-zinc-300" dir="auto">
          {translation?.text || original}
        </p>
      ) : (
        <textarea
          aria-label={t("crmPanel.editOriginal")}
          value={original}
          rows={3}
          maxLength={4000}
          dir="auto"
          className="max-h-44 min-h-20 w-full resize-y rounded bg-transparent text-[12px] leading-5 text-zinc-300 outline-none focus:ring-1 focus:ring-brand"
          onChange={(event) => setDraft({ context: contextKey, source: text, text: event.target.value })}
        />
      )}
      {language && !editing && !translation && original.trim() && (
        <p role="status" className="mt-1 text-[10px] text-zinc-500">{t("translation.busy")}</p>
      )}
      {!editing && translation?.error && (
        <div role="alert" className="mt-1 text-[10px] text-amber-500">
          {translation.error}
          <button type="button" className="ml-2 underline" onClick={() => { setResult(null); setRetry((value) => value + 1); }}>
            {t("common.retry")}
          </button>
        </div>
      )}
      {onRefine && original.trim() && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          {REFINE_STYLES.map(({ style, labelKey }) => (
            <button
              key={style}
              type="button"
              disabled={refiningStyle !== null}
              onClick={() => void handleRefine(style)}
              className="inline-flex items-center gap-1 rounded-full border border-zinc-700/80 px-2 py-0.5 text-[10px] text-zinc-400 transition-colors hover:border-brand/40 hover:text-zinc-200 disabled:opacity-50"
            >
              {refiningStyle === style && settings.aiProvider !== "ollama" && <span className="inline-block h-2.5 w-2.5 animate-spin rounded-full border border-current border-t-transparent" aria-hidden="true" />}
              {t(labelKey)}
            </button>
          ))}
        </div>
      )}
      {refiningStyle && settings.aiProvider === "ollama" && (
        <div className="mt-1 text-[11px] text-zinc-500">
          <LocalAiGenerationTimer startedAt={refineStartedAt.current} />
        </div>
      )}
      {refineError && <p role="alert" className="mt-1 text-[10px] text-amber-500">{refineError}</p>}
      <div className="mt-2 flex items-center gap-1.5">
        <button
          type="button"
          className="rounded-md bg-brand/15 px-2 py-1 text-[10px] font-medium text-brand hover:bg-brand/25"
          disabled={!original.trim() || refiningStyle !== null}
          title={t("crmPanel.readLanguageHint")}
          onClick={() => onInsert("replace", original)}
        >
          {t(language ? "crmPanel.fillOriginal" : "crmPanel.fillInput")}
        </button>
        <button
          type="button"
          className="rounded-md px-2 py-1 text-[10px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
          disabled={!original.trim() || refiningStyle !== null}
          title={t("crmPanel.readLanguageHint")}
          onClick={() => onInsert("append", original)}
        >
          {t(language ? "crmPanel.appendOriginal" : "crmPanel.append")}
        </button>
        {language && (
          <button
            type="button"
            className="ml-auto rounded-md px-2 py-1 text-[10px] text-zinc-400 hover:bg-zinc-800"
            onClick={() => setEditing(!editing)}
          >
            {t(editing ? "crmPanel.viewTranslation" : "crmPanel.editOriginal")}
          </button>
        )}
      </div>
    </div>
  );
}
