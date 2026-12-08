import { Pause, Play, Send, Square, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/i18n";
import { VoiceRecordingWaveform } from "./VoiceRecordingWaveform";

type Props = {
  seconds?: number;
  readDurationSec?: () => number;
  paused: boolean;
  sending: boolean;
  readLevel: () => number;
  onDelete: () => void;
  onTogglePause: () => void;
  onSend: () => void;
  onPreview?: () => void;
  previewUrl?: string;
};

function formatDuration(seconds: number) {
  const safe = Math.max(0, Math.floor(seconds));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, "0")}`;
}

export function VoiceRecordingControls({
  seconds,
  readDurationSec,
  paused,
  sending,
  readLevel,
  onDelete,
  onTogglePause,
  onSend,
  onPreview,
  previewUrl,
}: Props) {
  const { t } = useI18n();
  const readDurationRef = useRef(readDurationSec);
  readDurationRef.current = readDurationSec;
  const hasDurationReader = Boolean(readDurationSec);
  const [elapsedSeconds, setElapsedSeconds] = useState(() =>
    readDurationSec ? Math.max(0, Math.floor(readDurationSec())) : (seconds ?? 0)
  );
  const [signalOk, setSignalOk] = useState(false);

  useEffect(() => {
    if (!hasDurationReader) {
      setElapsedSeconds(seconds ?? 0);
      return;
    }
    const syncElapsed = () => {
      const nextSeconds = Math.max(0, Math.floor(readDurationRef.current?.() ?? 0));
      setElapsedSeconds((current) => (current === nextSeconds ? current : nextSeconds));
    };
    syncElapsed();
    if (paused || previewUrl) return;
    const timerId = window.setInterval(syncElapsed, 250);
    return () => window.clearInterval(timerId);
  }, [hasDurationReader, paused, previewUrl, seconds]);

  const status = paused
    ? t("voice.statusPaused")
    : signalOk
      ? t("voice.statusOk")
      : elapsedSeconds >= 2
        ? t("voice.statusSilent")
        : t("voice.statusListening");

  return (
    <div className="flex min-h-12 w-full items-center gap-3 rounded-2xl border border-zinc-700/80 bg-zinc-900/95 px-3 shadow-sm shadow-black/20">
      <button
        type="button"
        title={t("tooltip.deleteRecording")}
        aria-label={t("tooltip.deleteRecording")}
        disabled={sending}
        className="rounded-lg p-2 text-zinc-400 hover:bg-zinc-800 hover:text-rose-300 disabled:opacity-40"
        onClick={onDelete}
      >
        <Trash2 className="h-4 w-4" />
      </button>

      {previewUrl ? (
        <audio
          controls
          src={previewUrl}
          preload="metadata"
          className="h-9 min-w-0 flex-1"
          aria-label={t("voice.previewAudio")}
        />
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span
            className={
              paused
                ? "h-2.5 w-2.5 rounded-full bg-zinc-500"
                : "h-2.5 w-2.5 animate-pulse rounded-full bg-rose-500"
            }
          />
          <span className="w-10 font-mono text-[14px] tabular-nums text-zinc-100">
            {formatDuration(elapsedSeconds)}
          </span>
          <VoiceRecordingWaveform
            paused={paused}
            readLevel={readLevel}
            onSignalChange={setSignalOk}
            ariaLabel={t("voice.waveform", { status })}
          />
          <span
            className={
              signalOk && !paused
                ? "text-2xs text-emerald-400"
                : elapsedSeconds >= 2 && !paused
                  ? "text-2xs text-amber-400"
                  : "text-2xs text-zinc-500"
            }
          >
            {status}
          </span>
        </div>
      )}

      {!previewUrl && (
        <button
          type="button"
          title={paused ? t("voice.resume") : t("voice.pause")}
          aria-label={paused ? t("voice.resume") : t("voice.pause")}
          disabled={sending}
          className="rounded-full p-2 text-rose-400 hover:bg-zinc-800 disabled:opacity-40"
          onClick={onTogglePause}
        >
          {paused ? <Play className="h-5 w-5" /> : <Pause className="h-5 w-5" />}
        </button>
      )}

      <button
        type="button"
        title={onPreview && !previewUrl ? t("voice.finishPreview") : t("tooltip.sendVoice")}
        aria-label={onPreview && !previewUrl ? t("voice.finishPreview") : t("tooltip.sendVoice")}
        disabled={sending}
        className="inline-flex h-10 w-10 items-center justify-center rounded-full bg-brand text-[var(--brand-foreground)] hover:brightness-110 disabled:opacity-40"
        onClick={onPreview && !previewUrl ? onPreview : onSend}
      >
        {onPreview && !previewUrl ? <Square className="h-4 w-4" /> : <Send className="h-5 w-5" />}
      </button>
    </div>
  );
}
