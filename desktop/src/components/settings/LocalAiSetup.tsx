import { useCallback, useEffect, useRef, useState } from "react";
import { open as openExternal } from "@tauri-apps/plugin-shell";
import { Button } from "@/components/ui/primitives";
import { useI18n } from "@/i18n";
import { bridgeInvoke, isTauri } from "@/lib/bridge";
import { deleteOllamaModel, inspectOllamaHardware, listInstalledOllamaModels, ollamaModelFit, ollamaModelKey, OLLAMA_CATALOG, pullOllamaModel, type OllamaHardwareReport } from "@/lib/ollamaSetup";
import { isDefaultOllamaEndpoint } from "@/lib/ollamaTransport";
import { OLLAMA_DEFAULT_URL } from "@/lib/retiredAiServices";
import { useAppStore } from "@/store/appStore";

type Phase = "idle" | "checking" | "needsOllama" | "downloading" | "deleting" | "ready" | "cancelled" | "failed";

export const LOCAL_AI_MODELS_ID = "local-ai-models";

export function LocalAiSetup({ autoCheck = false, onModelsChanged }: { autoCheck?: boolean; onModelsChanged?: () => void } = {}) {
  const { t } = useI18n();
  const active = useAppStore(({ settings }) => settings.aiProvider === "ollama" && isDefaultOllamaEndpoint(settings.ollamaUrl)
    ? ollamaModelKey(settings.aiModel.trim() || "llama3.2") : "");
  const [phase, setPhase] = useState<Phase>("idle");
  const [report, setReport] = useState<OllamaHardwareReport | null>(null);
  const [installed, setInstalled] = useState<string[] | null>(null);
  const [progress, setProgress] = useState<number>();
  const pending = useRef<AbortController>();
  const removing = useRef(false);
  const cancellable = phase === "checking" || phase === "downloading";
  const busy = cancellable || phase === "deleting";

  useEffect(() => () => {
    pending.current?.abort();
    pending.current = undefined;
  }, []);

  const setup = useCallback(async (model?: string) => {
    if (pending.current || removing.current) return;
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    const { settings: before } = useAppStore.getState();
    setProgress(undefined);
    setPhase("checking");
    try {
      const [hardware, models] = await Promise.all([
        inspectOllamaHardware().catch(() => null),
        listInstalledOllamaModels(signal).catch(() => null),
      ]);
      signal.throwIfAborted();
      const names = models;
      setReport(hardware);
      setInstalled(names);
      if (!names) {
        setPhase("needsOllama");
        return;
      }
      setPhase("ready");
      if (!model) return;
      const present = names.some(name => ollamaModelKey(name) === ollamaModelKey(model));
      const fit = ollamaModelFit(hardware, model, present);
      if (fit !== "accelerated" && fit !== "cpu" && !(fit === "unknown" && present)) return;
      if (!present) {
        setPhase("downloading");
        await pullOllamaModel(model, signal, setProgress);
        signal.throwIfAborted();
        setInstalled([...names, model]);
        onModelsChanged?.();
      }
      signal.throwIfAborted();
      const { settings: current, updateSettings } = useAppStore.getState();
      if (current.aiProvider === before.aiProvider && current.aiModel === before.aiModel &&
          current.customAiModel === before.customAiModel && current.ollamaUrl === before.ollamaUrl) {
        updateSettings({ aiProvider: "ollama", aiModel: model, ollamaUrl: OLLAMA_DEFAULT_URL });
      }
      setPhase("ready");
    } catch {
      if (!signal.aborted) setPhase("failed");
    } finally {
      if (pending.current === controller) pending.current = undefined;
    }
  }, [onModelsChanged]);

  useEffect(() => {
    if (autoCheck) void setup();
  }, [autoCheck, setup]);

  function cancel() {
    pending.current?.abort();
    pending.current = undefined;
    setPhase("cancelled");
  }

  async function remove(model: string) {
    if (!installed || pending.current || removing.current) return;
    removing.current = true;
    const { requestConfirm, pushToast } = useAppStore.getState();
    const key = ollamaModelKey(model);
    let started = false;
    try {
      const confirmed = await requestConfirm({
        title: t("localAi.deleteTitle", { model }),
        description: t(active === key ? "localAi.deleteActiveHint" : "localAi.deleteHint"),
        confirmLabel: t("localAi.delete"),
        tone: "danger",
      });
      if (!confirmed) return;
      started = true;
      setPhase("deleting");
      await deleteOllamaModel(model);
      const [models, hardware] = await Promise.all([
        listInstalledOllamaModels().catch(() => installed.filter(name => ollamaModelKey(name) !== key)),
        inspectOllamaHardware().catch(() => null),
      ]);
      setInstalled(models);
      if (hardware) setReport(hardware);
      const { settings, updateSettings } = useAppStore.getState();
      if (settings.aiProvider === "ollama" && isDefaultOllamaEndpoint(settings.ollamaUrl) &&
          ollamaModelKey(settings.aiModel.trim() || "llama3.2") === key) {
        updateSettings({ aiModel: "" });
        pushToast(t("localAi.chooseAfterDelete"), "info");
      }
      onModelsChanged?.();
    } catch {
      pushToast(t("localAi.deleteFailed"), "error");
    } finally {
      removing.current = false;
      if (started) setPhase("ready");
    }
  }

  async function openInstaller() {
    const userAgent = navigator.userAgent;
    const url = userAgent.includes("Windows") ? "https://ollama.com/download/OllamaSetup.exe"
      : userAgent.includes("Macintosh") ? "https://ollama.com/download/Ollama.dmg" : "https://ollama.com/download";
    try {
      if (isTauri()) await openExternal(url);
      else window.open(url, "_blank", "noopener,noreferrer");
    } catch {
      useAppStore.getState().pushToast(t("nav.openLinkFailed"), "error");
    }
  }

  async function openModelFolder() {
    const { pushToast } = useAppStore.getState();
    try {
      const opened = await bridgeInvoke<boolean>("ollama_open_model_folder");
      if (!opened) pushToast(t("localAi.modelFolderMissing"), "info");
    } catch {
      pushToast(t("localAi.openModelFolderFailed"), "error");
    }
  }

  const status = phase === "checking" ? t("localAi.checking")
    : phase === "needsOllama" ? t("localAi.needsOllama")
    : phase === "downloading" ? progress === undefined ? t("localAi.starting") : t("localAi.progress", { progress })
    : phase === "deleting" ? t("localAi.deleting")
    : phase === "cancelled" ? t("localAi.cancelled")
    : phase === "failed" ? t("localAi.failed") : null;
  const hardware = report?.hardware;
  const gib = (bytes: number | null) => bytes === null ? "—" : (bytes / 2 ** 30).toFixed(1);
  const installedByKey = new Map(installed?.map(name => [ollamaModelKey(name), name]));
  const rows = [
    ...OLLAMA_CATALOG.map(entry => ({ id: entry.id, entry })),
    ...[...installedByKey].filter(([key]) => !OLLAMA_CATALOG.some(entry => ollamaModelKey(entry.id) === key))
      .map(([, id]) => ({ id, entry: undefined })),
  ];

  return (
    <section id={LOCAL_AI_MODELS_ID} tabIndex={-1} aria-labelledby="local-ai-models-title"
      className="mt-3 rounded-lg border border-zinc-800 bg-zinc-900/40 p-3">
      <h4 id="local-ai-models-title" className="text-sm font-medium text-zinc-100">
        {t(autoCheck ? "localAi.browse" : "localAi.title")}
      </h4>
      <p className="mt-1 text-xs leading-5 text-zinc-400">{t("localAi.description")}</p>
      {status && <p role="status" className="mt-2 text-xs leading-5 text-zinc-300">{status}</p>}
      {phase === "downloading" && (
        <progress aria-label={t("localAi.title")} max={100} value={progress} className="mt-2 h-2 w-full accent-brand" />
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        {phase === "needsOllama" && <Button size="sm" onClick={() => void openInstaller()}>{t("localAi.install")}</Button>}
        {cancellable ? <Button size="sm" onClick={cancel}>{t("common.cancel")}</Button>
          : (
            <Button variant="primary" size="sm" disabled={busy} onClick={() => void setup()}>
              {t(phase === "needsOllama" ? "localAi.continue" : "localAi.check")}
            </Button>
          )}
        {isTauri() && <Button size="sm" onClick={() => void openModelFolder()}>{t("localAi.openModelFolder")}</Button>}
      </div>
      {(autoCheck || report || installed) && <div className="mt-3 space-y-2">
        {(hardware || phase !== "checking") && <p className="text-xs text-zinc-400">{hardware ? t("localAi.hardware", {
          ram: gib(hardware.ramBytes), free: gib(hardware.freeRamBytes),
          gpu: hardware.unifiedMemory ? t("localAi.unified") : hardware.vramBytes === null ? "—" : `${gib(hardware.vramBytes)} GiB`,
          disk: gib(hardware.freeDiskBytes),
        }) : t("localAi.fit.unknown")}</p>}
        {rows.map(({ id, entry }) => {
          const key = ollamaModelKey(id);
          const installedName = installedByKey.get(key);
          const present = installedName !== undefined;
          const fit = ollamaModelFit(report, id, present);
          const selected = active === key && (installed === null || present);
          const usable = fit === "accelerated" || fit === "cpu" || (fit === "unknown" && present);
          return <div key={key} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--app-border)] p-2.5">
            <div>
              <div className="text-sm font-medium text-[var(--app-text)]">
                {entry?.name ?? id}{entry && <> <span className="text-xs font-normal text-zinc-500">≈ {entry.sizeGb} GB</span></>}
              </div>
              {entry && <div className="mt-1 text-xs text-zinc-400">
                {t(`localAi.model.${entry.role}`)}
                {(report || phase !== "checking") && <> · {t(`localAi.fit.${fit}`)}</>}
              </div>}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={busy || !installed || selected || !usable} onClick={() => void setup(installedName ?? id)}>
                {t(selected ? "localAi.active" : present ? "localAi.useDownloaded" : "localAi.setup")}
              </Button>
              {installedName && <Button size="sm" className="text-rose-500 hover:text-rose-600" disabled={busy}
                aria-label={t("localAi.deleteTitle", { model: installedName })} onClick={() => void remove(installedName)}>
                {t("localAi.delete")}
              </Button>}
            </div>
          </div>;
        })}
      </div>}
    </section>
  );
}
