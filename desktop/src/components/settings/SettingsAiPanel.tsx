import { useAppStore } from "@/store/appStore";
import { Input, SectionLabel } from "@/components/ui/primitives";
import { cn } from "@/lib/utils";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  listProviderModels,
  type ModelOption,
} from "@/lib/listModels";
import type { AppSettings } from "@/store/appStore";
import { getOpenAiCompatibleConfig, hasAiCredentials } from "@/lib/aiProviders.ts";
import { groqKeys } from "@/lib/groq";
import { useI18n } from "@/i18n";
import { TimeZoneSelect } from "@/components/ui/TimeZoneSelect";
import { systemTimeZone } from "@/lib/timeZone";
import { isChatModel, type ModelPurpose } from "@/lib/modelCapabilities";
import { aiModelEndpoint } from "@/lib/retiredAiServices";
import { MuseWebFields } from "./MuseWebFields";
import { LocalAiSetup, LOCAL_AI_MODELS_ID } from "./LocalAiSetup";
import { AiProviderSelect } from "./AiProviderSelect";
import { geminiGenerate } from "@/lib/gemini";
import {
  listVertexModels, packVertexCredentials, parseVertexServiceAccount, unpackVertexCredentials,
  VERTEX_CREDENTIAL_LIMIT, VERTEX_DEFAULT_MODEL, type VertexCredentials,
} from "@/lib/vertexAi";

export function SettingsAiPanel() {
  const { t } = useI18n();
  const settings = useAppStore((state) => state.settings);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const [localModelsVersion, setLocalModelsVersion] = useState(0);
  const refreshLocalModels = useCallback(() => setLocalModelsVersion(version => version + 1), []);

  function showLocalModels() {
    const section = document.getElementById(LOCAL_AI_MODELS_ID);
    section?.scrollIntoView({ block: "nearest" });
    section?.focus({ preventScroll: true });
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <header>
        <h3 className="text-lg font-semibold text-zinc-100">{t("settingsAi.title")}</h3>
        <p className="mt-1 text-[11px] text-zinc-500">{t("settingsAi.description")}</p>
      </header>

      <section className="border-t border-zinc-800 pt-4">
        <SectionLabel>{t("settingsAi.modelService")}</SectionLabel>
        <AiServiceFields settings={settings} updateSettings={updateSettings} groqKeyPool
          onShowLocalModels={showLocalModels} localModelsVersion={localModelsVersion} />
        {settings.aiProvider === "ollama" && (
          <LocalAiSetup autoCheck onModelsChanged={refreshLocalModels} />
        )}
        {settings.aiProvider!=="muse"&&<p className="mt-3 text-2xs text-zinc-600">{t("settingsAi.keyHint")}</p>}
        <div className="mt-3">
          <TimeZoneSelect value={settings.aiTimeZone} onChange={aiTimeZone => updateSettings({ aiTimeZone })}
            label={t("settingsAi.myTimeZone")} automatic={t("settingsAi.computerTimeZone", { zone: systemTimeZone() || "UTC" })} />
        </div>
      </section>
    </div>
  );
}

export function AiServiceFields({
  settings, updateSettings, showMockHint = true, allowMuse = true, groqKeyPool = false, onShowLocalModels, localModelsVersion,
}: {
  settings: AppSettings;
  updateSettings: (patch: Partial<AppSettings>) => void;
  showMockHint?: boolean;
  allowMuse?: boolean;
  groqKeyPool?: boolean;
  onShowLocalModels?: () => void;
  localModelsVersion?: number;
}) {
  const { t } = useI18n();
  return (
        <div className="mt-3 grid grid-cols-2 gap-3">
          <AiProviderSelect value={settings.aiProvider} allowMuse={allowMuse}
            onChange={aiProvider => updateSettings({ aiProvider, aiModel: "" })} />

          {settings.aiProvider === "mock" && showMockHint && (
            <p className="col-span-2 rounded-lg border border-zinc-800/80 bg-zinc-900/40 px-3 py-2 text-2xs leading-4 text-zinc-500">
              {t("settingsAi.mockHint")}
            </p>
          )}
          {settings.aiProvider === "openai" && (
            <SecretInput full label="OpenAI API Key" value={settings.openaiKey} placeholder="sk-…" onChange={(value) => updateSettings({ openaiKey: value })} />
          )}
          {settings.aiProvider === "groq" && (groqKeyPool ? (
            <GroqKeysFields value={settings.groqKey} onChange={groqKey => updateSettings({ groqKey })} />
          ) : (
            <SecretInput full label="Groq API Key" value={settings.groqKey} placeholder="gsk_…" onChange={(value) => updateSettings({ groqKey: value })} />
          ))}
          {settings.aiProvider === "openrouter" && (
            <SecretInput full label="OpenRouter API Key" value={settings.openrouterKey} placeholder="sk-or-v1-…" onChange={(value) => updateSettings({ openrouterKey: value })} />
          )}
          {settings.aiProvider === "gemini" && (
            <SecretInput full label="Gemini API Key" value={settings.geminiKey} placeholder="AIza…" onChange={(value) => updateSettings({ geminiKey: value })} />
          )}
          {settings.aiProvider === "vertex" && <VertexFields settings={settings} updateSettings={updateSettings} />}
          {settings.aiProvider==="muse"&&<MuseWebFields/>}
          {settings.aiProvider === "custom" && (
            <>
              <label className="col-span-2 block text-2xs text-zinc-500">
                {t("settingsAi.presets")}
                <select
                  value=""
                  onChange={(event) => {
                    const preset = CUSTOM_PRESETS[event.target.value];
                    if (preset)
                      updateSettings({
                        customAiBaseUrl: preset.baseUrl,
                        customAiModel: preset.model,
                      });
                  }}
                  className="ui-control mt-1 w-full px-2.5 text-[13px]"
                >
                  <option value="">{t("settingsAi.selectPreset")}</option>
                  {Object.entries(CUSTOM_PRESETS).map(([key, preset]) => (
                    <option key={key} value={key}>{preset.label}</option>
                  ))}
                </select>
              </label>
              <label className="block text-2xs text-zinc-500">
                Base URL
                <Input value={settings.customAiBaseUrl} onChange={(event) => updateSettings({ customAiBaseUrl: event.target.value })} className="mt-1" placeholder="https://api.openai.com/v1" />
              </label>
              <SecretInput label="API Key" value={settings.customAiKey} placeholder="sk-…" onChange={(value) => updateSettings({ customAiKey: value })} />
              <label className="block text-2xs text-zinc-500">
                {t("settingsAi.chatModel")}
                <Input value={settings.customAiModel} onChange={(event) => updateSettings({ customAiModel: event.target.value })} className="mt-1" placeholder="gpt-4o-mini" />
              </label>
            </>
          )}
          {settings.aiProvider === "ollama" && (
            <label className="col-span-2 block text-2xs text-zinc-500">
              Ollama Base URL
              <Input value={settings.ollamaUrl} onChange={(event) => updateSettings({ ollamaUrl: event.target.value })} className="mt-1" placeholder="http://127.0.0.1:11434" />
            </label>
          )}

          {(settings.aiProvider === "openai" ||
            settings.aiProvider === "groq" ||
            settings.aiProvider === "openrouter" ||
            settings.aiProvider === "gemini" ||
            settings.aiProvider === "ollama") && (
            <ModelPicker
              settings={settings}
              groqAuto={groqKeyPool && settings.aiProvider === "groq"}
              onModelChange={(model) => updateSettings({ aiModel: model })}
              onShowLocalModels={onShowLocalModels}
              localModelsVersion={settings.aiProvider === "ollama" ? localModelsVersion : undefined}
            />
          )}


        </div>
  );
}

function VertexFields({ settings, updateSettings }: { settings: AppSettings; updateSettings: (patch: Partial<AppSettings>) => void }) {
  const { t } = useI18n();
  const credential = settings.vertexCredential?.trim() || "";
  const credentials = unpackVertexCredentials(credential);
  const { apiKey, serviceAccountJson, mode } = credentials;
  const updateCredentials = (patch: Partial<VertexCredentials>) =>
    updateSettings({ vertexCredential: packVertexCredentials({ ...credentials, ...patch }) });
  const model = settings.aiModel.trim() || VERTEX_DEFAULT_MODEL;
  const fileInput = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController>();
  const [action, setAction] = useState<"import" | "models" | "verify">();
  const busy = !!action;
  const [models, setModels] = useState<string[] | null>(null);
  const [status, setStatus] = useState<{ text: string; error?: boolean }>();

  useEffect(() => setModels(null), [credential]);
  useEffect(() => {
    setStatus(undefined);
    setAction(undefined);
    return () => pending.current?.abort();
  }, [credential, model]);

  async function run(kind: NonNullable<typeof action>, work: (signal: AbortSignal) => Promise<void>) {
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    setAction(kind);
    setStatus(undefined);
    try {
      await work(request.signal);
    } catch (error) {
      if (!request.signal.aborted) setStatus({ text: error instanceof Error ? error.message : t("settingsAi.vertexFailed"), error: true });
    } finally {
      if (!request.signal.aborted) setAction(undefined);
    }
  }

  return <>
    <SecretInput full label="Vertex Express API Key" value={apiKey} placeholder="AQ.… / AIza…" onChange={apiKey => updateCredentials({ apiKey })} />
    <div className="col-span-2">
      <p className="text-2xs text-zinc-500">{t("settingsAi.vertexImport")}</p>
      <input ref={fileInput} type="file" accept=".json,application/json" className="hidden" onChange={event => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (!file) return;
        void run("import", async signal => {
          const raw = file.size <= VERTEX_CREDENTIAL_LIMIT ? await file.text() : "";
          signal.throwIfAborted();
          try {
            updateCredentials({ serviceAccountJson: JSON.stringify(parseVertexServiceAccount(raw)) });
          } catch {
            throw Error(t("settingsAi.vertexInvalidJson"));
          }
        });
      }} />
      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
        <button type="button" className="ui-control px-2.5 disabled:opacity-50" disabled={busy} onClick={() => fileInput.current?.click()}>
          {t("contactImport.chooseFile")}
        </button>
        {serviceAccountJson && <>
          <span className="text-zinc-500">{t("settingsAi.vertexImported")}</span>
          <button type="button" className="ui-control px-2.5" disabled={busy} onClick={() => updateCredentials({ serviceAccountJson: "" })}>{t("settingsAi.vertexRemove")}</button>
        </>}
      </div>
    </div>
    {apiKey && serviceAccountJson && (
      <label className="col-span-2 block text-2xs text-zinc-500">
        {t("settingsAi.vertexAuthMethod")}
        <select
          className="ui-control mt-1 w-full px-2.5 text-[13px]"
          value={mode}
          onChange={event => updateCredentials({ mode: event.target.value === "service_account" ? "service_account" : "express" })}
        >
          <option value="express">Vertex Express API Key</option>
          <option value="service_account">{t("settingsAi.vertexServiceAccount")}</option>
        </select>
      </label>
    )}
    <div className="col-span-2 flex items-end gap-2">
      <label className="block min-w-0 flex-1 text-2xs text-zinc-500">
        {t("settingsAi.chatModel")}
        <select
          className="ui-control mt-1 w-full px-2.5 text-[13px]"
          value={models?.includes(model) ? model : ""}
          disabled={busy || !models?.length}
          onChange={event => updateSettings({ aiModel: event.target.value })}
        >
          {(!models || !models.includes(model)) && (
            <option value="" disabled>{models ? t(models.length ? "settingsAi.vertexChooseModel" : "settingsAi.vertexNoModels") : model}</option>
          )}
          {models?.map(id => <option key={id} value={id}>{id}</option>)}
        </select>
      </label>
      <button type="button" className="ui-control shrink-0 px-2.5 text-xs disabled:opacity-50" disabled={busy || !credential} onClick={() => void run("models", async signal => {
        const available = await listVertexModels(credential, model, signal);
        signal.throwIfAborted();
        setModels(available);
      })}>{t(action === "models" ? "settingsAi.vertexLoadingModels" : "settingsAi.vertexLoadModels")}</button>
    </div>
    <div className="col-span-2 flex items-center gap-2">
      <button type="button" className="ui-control px-2.5 disabled:opacity-50" disabled={busy || !credential || !isChatModel(model) || (models !== null && !models.includes(model))} onClick={() => void run("verify", async signal => {
        await geminiGenerate({ vertexCredential: credential, model, user: "Reply with OK.", maxOutputTokens: 512, signal });
        if (!signal.aborted) setStatus({ text: t("settingsAi.vertexVerified") });
      })}>{action === "verify" ? "…" : t("settingsAi.vertexVerify")}</button>
      <p role="status" className={cn("text-xs", status?.error ? "text-amber-300" : "text-emerald-400")}>{status?.text}</p>
    </div>
  </>;
}

function SecretInput({
  label,
  value,
  placeholder,
  onChange,
  full,
}: {
  label: string;
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
  /** 全宽（默认半宽，供 custom 两列并排） */
  full?: boolean;
}) {
  return (
    <label className={cn("block text-2xs text-zinc-500", full && "col-span-2")}>
      {label}
      <Input type="password" value={value} onChange={(event) => onChange(event.target.value)} className="mt-1" placeholder={placeholder} autoComplete="off" />
    </label>
  );
}

function GroqKeysFields({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { t } = useI18n();
  const inputId = useId();
  const [draft, setDraft] = useState("");
  const keys = groqKeys(value);
  const canAdd = groqKeys(draft).length > 0;

  function addKeys() {
    onChange(groqKeys(`${keys.join("\n")}\n${draft}`).join("\n"));
    setDraft("");
  }

  return <div className="col-span-2 text-2xs text-zinc-500">
    <label htmlFor={inputId}>{t("settingsAi.groqKeys")}</label>
    {keys.length > 0 && <ul className="my-1 max-h-48 space-y-1 overflow-y-auto">
      {keys.map((key, index) => <li key={index} className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800 px-2.5 py-1">
        <span>{t("settingsAi.groqKeyItem", { number: index + 1 })} · ••••{key.length > 4 ? key.slice(-4) : ""}</span>
        <button type="button" className="rounded px-2 py-1 text-xs text-zinc-300 hover:text-red-400"
          aria-label={t("settingsAi.groqRemoveKey", { number: index + 1 })}
          onClick={() => onChange(keys.filter(item => item !== key).join("\n"))}>
          {t("settingsAi.groqRemove")}
        </button>
      </li>)}
    </ul>}
    <div className="mt-1 flex gap-2">
      <Input id={inputId} type="password" placeholder="gsk_…" autoComplete="off" value={draft} className="min-w-0"
        onChange={event => setDraft(event.target.value)}
        onPaste={event => {
          const pasted = event.clipboardData.getData("text");
          if (!/[\r\n]/.test(pasted)) return;
          event.preventDefault();
          const { selectionStart, selectionEnd } = event.currentTarget;
          setDraft(draft.slice(0, selectionStart ?? draft.length) + pasted.replace(/[\r\n]+/g, " ") + draft.slice(selectionEnd ?? draft.length));
        }}
        onKeyDown={event => {
          if (event.key === "Enter" && canAdd) { event.preventDefault(); addKeys(); }
        }} />
      <button type="button" className="ui-control shrink-0 px-2.5 disabled:opacity-50"
        onClick={addKeys} disabled={!canAdd}>{t("settingsAi.groqAddKeys")}</button>
    </div>
    <p className="mt-1">{t("settingsAi.groqKeyHint")}</p>
  </div>;
}

/** 从提供商 API 读取可用模型，下拉选择；支持自定义手动输入。 */
export function ModelPicker({
  settings,
  onModelChange,
  groqAuto = false,
  purpose = "chat",
  onShowLocalModels,
  localModelsVersion,
}: {
  settings: AppSettings;
  onModelChange: (model: string) => void;
  groqAuto?: boolean;
  purpose?: ModelPurpose;
  onShowLocalModels?: () => void;
  localModelsVersion?: number;
}) {
  const { t } = useI18n();
  const modelInputId = useId();
  const [models, setModels] = useState<ModelOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [manual, setManual] = useState(false);
  const [loadedFor, setLoadedFor] = useState("");
  const requestGeneration = useRef(0);

  const hasKey = hasAiCredentials(settings);
  const providerConfig = getOpenAiCompatibleConfig(settings);
  const groqCredentials = settings.aiProvider === "groq" ? settings.groqKey : "";

  const load = useCallback(async () => {
    const generation = ++requestGeneration.current;
    setModels([]); setLoadedFor("");
    if (!hasKey) { setError(""); setLoading(false); return; }
    setLoading(true);
    setError("");
    try {
      const list = await listProviderModels(settings.aiProvider, settings, purpose);
      if (generation !== requestGeneration.current) return;
      setModels(list);
      setLoadedFor(settings.aiProvider);
    } catch (e) {
      if (generation !== requestGeneration.current) return;
      setModels([]);
      setError(e instanceof Error ? e.message : t("settingsAi.modelListFailed"));
    } finally {
      if (generation === requestGeneration.current) setLoading(false);
    }
  }, [settings.aiProvider, hasKey, providerConfig?.apiKey, providerConfig?.baseUrl, groqCredentials, settings.geminiKey, settings.ollamaUrl, purpose, t]);

  useEffect(() => {
    setManual(false);
    void load();
    return () => { requestGeneration.current++; };
  }, [load, localModelsVersion]);

  const value = settings.aiModel || "";
  const isManualChosen =
    value && !models.some((m) => m.id === value) && loadedFor === settings.aiProvider;
  const useManualInput = manual || (!groqAuto && isManualChosen);
  const showLocalModels = settings.aiProvider === "ollama" && onShowLocalModels;

  return (
    <div className="col-span-2 text-2xs text-zinc-500">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <label htmlFor={modelInputId}>
          {t(showLocalModels && !useManualInput ? "localAi.downloadedModels"
            : purpose === "transcription" ? "settingsAi.speechModel" : "settingsAi.modelOptional")}
        </label>
        {showLocalModels && (
          <button type="button" onClick={showLocalModels} aria-controls={LOCAL_AI_MODELS_ID}
            className="rounded text-xs font-medium text-brand hover:underline">
            {t("localAi.browse")}
          </button>
        )}
      </div>
      {useManualInput ? (
        <Input
          id={modelInputId}
          value={value}
          onChange={(event) => onModelChange(event.target.value)}
          className="mt-1"
          placeholder={purpose === "transcription" ? "whisper-large-v3-turbo" : "Model ID"}
        />
      ) : (
        <div className="mt-1 flex gap-2">
          <select
            id={modelInputId}
            disabled={loading}
            value={value}
            onChange={(event) => {
              if (event.target.value === "__manual__") {
                setManual(true);
                return;
              }
              setManual(false);
              onModelChange(event.target.value);
            }}
            className="ui-control w-full px-2.5 text-[13px]"
          >
            <option value="">{t("settingsAi.defaultModel")}</option>
            {groqAuto && value && !models.some(model => model.id === value) && (
              <option value={value}>{isManualChosen ? t("settingsAi.groqUnavailableModel", { model: value }) : value}</option>
            )}
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
            <option value="__manual__">{t("settingsAi.customModel")}</option>
          </select>
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            className="shrink-0 rounded-lg border border-zinc-700 px-2.5 text-[13px] text-zinc-300 hover:border-brand/50 disabled:opacity-50"
          >
            {loading ? "…" : t("settingsAi.loadModels")}
          </button>
        </div>
      )}
      {error && (
        <p className="mt-1 text-2xs leading-4 text-amber-300">
          {t("settingsAi.loadFailed", { error })}
        </p>
      )}
      {purpose === "chat" && value && !isChatModel(value, aiModelEndpoint(settings)) && <p role="alert" className="mt-1 text-xs text-amber-300">{t("settingsAi.textModelOnly")}</p>}
      {!showLocalModels && <p className="mt-1 text-2xs leading-4 text-zinc-600">
        {t(groqAuto ? "settingsAi.groqModelHint" : "settingsAi.modelHint")}
      </p>}
    </div>
  );
}

const CUSTOM_PRESETS: Record<
  string,
  { label: string; baseUrl: string; model: string }
> = {
  openrouter: {
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "openai/gpt-4o-mini",
  },
  custom: {
    label: "Custom OpenAI-compatible endpoint",
    baseUrl: "",
    model: "",
  },
};
