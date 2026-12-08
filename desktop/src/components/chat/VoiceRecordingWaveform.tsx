import { useEffect, useRef, type MutableRefObject } from "react";
import {
  WAVEFORM_BAR_GAP_PX,
  WAVEFORM_BAR_STEP_PX,
  WAVEFORM_BAR_WIDTH_PX,
  advanceWaveformTrack,
  computeBarHeightPx,
  computeVisibleBarCount,
  createWaveformTrackState,
  type WaveformTrackState,
} from "./voiceWaveformMath";

type WaveformPalette = {
  activeRgb: string;
  mutedRgb: string;
};

type VoiceRecordingWaveformProps = {
  paused: boolean;
  readLevel: () => number;
  onSignalChange: (signalOk: boolean) => void;
  ariaLabel: string;
};

const DEFAULT_PALETTE: WaveformPalette = {
  activeRgb: "52 211 153",
  mutedRgb: "82 82 91",
};

function readWaveformPalette(): WaveformPalette {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return DEFAULT_PALETTE;
  }
  const styles = window.getComputedStyle(document.documentElement);
  const activeRgb =
    styles.getPropertyValue("--emerald-400").trim() || DEFAULT_PALETTE.activeRgb;
  const mutedRgb =
    styles.getPropertyValue("--zinc-600").trim() || DEFAULT_PALETTE.mutedRgb;
  return { activeRgb, mutedRgb };
}

function formatRgba(rgbTriplet: string, alpha: number): string {
  const channels = rgbTriplet.trim().split(/\s+/).slice(0, 3).join(", ");
  return `rgba(${channels}, ${alpha})`;
}

function drawBarPill(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number
) {
  const radius = width / 2;
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") {
    ctx.roundRect(x, y, width, height, radius);
  } else {
    ctx.rect(x, y, width, height);
  }
  ctx.fill();
}

function drawWaveformCanvas(
  canvas: HTMLCanvasElement,
  track: WaveformTrackState,
  scrollFraction: number,
  signalOk: boolean,
  paused: boolean,
  palette: WaveformPalette
) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const dpr = window.devicePixelRatio || 1;
  const widthPx = canvas.width / dpr;
  const heightPx = canvas.height / dpr;
  if (widthPx <= 0 || heightPx <= 0) return;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, widthPx, heightPx);

  const visibleBars = computeVisibleBarCount(widthPx);
  const stripWidth = visibleBars * WAVEFORM_BAR_STEP_PX - WAVEFORM_BAR_GAP_PX;
  const stripStartX = (widthPx - stripWidth) / 2;
  const rgbTriplet = signalOk && !paused ? palette.activeRgb : palette.mutedRgb;
  const baseAlpha = signalOk && !paused ? 0.9 : 1;
  const liveLevel = Math.min(
    1,
    Math.max(track.bucketPeak, track.smoothedLevel * 0.85)
  );

  ctx.save();
  ctx.beginPath();
  ctx.rect(stripStartX, 0, stripWidth, heightPx);
  ctx.clip();

  for (let slot = 0; slot <= visibleBars; slot++) {
    const level =
      slot < visibleBars
        ? track.bars[track.bars.length - visibleBars + slot] ?? 0
        : liveLevel;
    const edgeAlpha =
      slot === 0 ? 1 - scrollFraction : slot === visibleBars ? scrollFraction : 1;
    const barHeight = computeBarHeightPx(level);
    const barX = stripStartX + (slot - scrollFraction) * WAVEFORM_BAR_STEP_PX;
    const barY = (heightPx - barHeight) / 2;

    ctx.fillStyle = formatRgba(rgbTriplet, baseAlpha * edgeAlpha);
    drawBarPill(ctx, barX, barY, WAVEFORM_BAR_WIDTH_PX, barHeight);
  }

  ctx.restore();
}

function syncCanvasResolution(
  canvas: HTMLCanvasElement,
  container: HTMLDivElement
): boolean {
  const rect = container.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const targetWidth = Math.max(1, Math.round(rect.width * dpr));
  const targetHeight = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width === targetWidth && canvas.height === targetHeight) {
    return false;
  }
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  return true;
}

type WaveformRenderRefs = {
  containerRef: MutableRefObject<HTMLDivElement | null>;
  canvasRef: MutableRefObject<HTMLCanvasElement | null>;
  trackRef: MutableRefObject<WaveformTrackState>;
  scrollFractionRef: MutableRefObject<number>;
  lastSignalRef: MutableRefObject<boolean>;
  paletteRef: MutableRefObject<WaveformPalette>;
  pausedRef: MutableRefObject<boolean>;
};

function redrawWaveform(refs: WaveformRenderRefs, pausedOverride?: boolean) {
  const canvas = refs.canvasRef.current;
  if (!canvas) return;
  drawWaveformCanvas(
    canvas,
    refs.trackRef.current,
    refs.scrollFractionRef.current,
    refs.lastSignalRef.current,
    pausedOverride ?? refs.pausedRef.current,
    refs.paletteRef.current
  );
}

function useWaveformPaletteAndResize(refs: WaveformRenderRefs) {
  useEffect(() => {
    refs.paletteRef.current = readWaveformPalette();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => {
      refs.paletteRef.current = readWaveformPalette();
      redrawWaveform(refs);
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "class"],
    });
    return () => observer.disconnect();
  }, [refs]);

  useEffect(() => {
    const container = refs.containerRef.current;
    const canvas = refs.canvasRef.current;
    if (!container || !canvas) return;
    syncCanvasResolution(canvas, container);
    redrawWaveform(refs);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (syncCanvasResolution(canvas, container)) redrawWaveform(refs);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [refs]);
}

function useWaveformAnimationLoop(
  refs: WaveformRenderRefs,
  paused: boolean,
  readLevelRef: MutableRefObject<() => number>,
  onSignalChangeRef: MutableRefObject<(signalOk: boolean) => void>
) {
  useEffect(() => {
    const canvas = refs.canvasRef.current;
    if (!canvas) return;
    if (paused) {
      redrawWaveform(refs, true);
      return;
    }

    let frameId = 0;
    let previousTimestamp = performance.now();

    const renderFrame = (timestamp: number) => {
      const deltaMs = timestamp - previousTimestamp;
      previousTimestamp = timestamp;
      const step = advanceWaveformTrack(
        refs.trackRef.current,
        readLevelRef.current(),
        deltaMs
      );
      refs.scrollFractionRef.current = step.scrollFraction;

      if (step.signalOk !== refs.lastSignalRef.current) {
        refs.lastSignalRef.current = step.signalOk;
        onSignalChangeRef.current(step.signalOk);
      }

      drawWaveformCanvas(
        canvas,
        refs.trackRef.current,
        step.scrollFraction,
        step.signalOk,
        false,
        refs.paletteRef.current
      );
      frameId = window.requestAnimationFrame(renderFrame);
    };

    frameId = window.requestAnimationFrame(renderFrame);
    return () => window.cancelAnimationFrame(frameId);
  }, [paused, refs, readLevelRef, onSignalChangeRef]);
}

/** Smooth 60fps canvas waveform visualizer driven outside React's render tree. */
export function VoiceRecordingWaveform({
  paused,
  readLevel,
  onSignalChange,
  ariaLabel,
}: VoiceRecordingWaveformProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const trackRef = useRef<WaveformTrackState>(createWaveformTrackState());
  const scrollFractionRef = useRef(0);
  const lastSignalRef = useRef(false);
  const paletteRef = useRef<WaveformPalette>(readWaveformPalette());
  const readLevelRef = useRef(readLevel);
  const onSignalChangeRef = useRef(onSignalChange);
  const pausedRef = useRef(paused);

  readLevelRef.current = readLevel;
  onSignalChangeRef.current = onSignalChange;
  pausedRef.current = paused;

  const renderRefs = useRef<WaveformRenderRefs>({
    containerRef,
    canvasRef,
    trackRef,
    scrollFractionRef,
    lastSignalRef,
    paletteRef,
    pausedRef,
  }).current;

  useWaveformPaletteAndResize(renderRefs);
  useWaveformAnimationLoop(renderRefs, paused, readLevelRef, onSignalChangeRef);

  return (
    <div
      ref={containerRef}
      className="flex h-7 min-w-20 flex-1 items-center justify-center overflow-hidden"
      aria-label={ariaLabel}
    >
      <canvas ref={canvasRef} className="block h-7 w-full" aria-hidden="true" />
    </div>
  );
}
