export const WAVEFORM_BAR_WIDTH_PX = 3;
export const WAVEFORM_BAR_GAP_PX = 2;
export const WAVEFORM_BAR_STEP_PX = 5;
export const WAVEFORM_MIN_BAR_HEIGHT_PX = 3;
export const WAVEFORM_MAX_BAR_HEIGHT_PX = 25;
export const WAVEFORM_SHIFT_INTERVAL_MS = 75;
export const WAVEFORM_SIGNAL_THRESHOLD = 0.04;
export const WAVEFORM_SIGNAL_WINDOW = 12;
export const WAVEFORM_MIN_BARS = 12;
export const WAVEFORM_MAX_BARS = 36;

const MAX_FRAME_DELTA_MS = 100;
const ATTACK_SMOOTHING = 0.55;
const RELEASE_SMOOTHING = 0.22;

export type WaveformTrackState = {
  /** Ring-shifted history of normalized levels (oldest -> newest). */
  bars: number[];
  /** Highest level observed during the current shift bucket. */
  bucketPeak: number;
  /** Envelope-followed live level for smooth attack and decay. */
  smoothedLevel: number;
  /** Accumulated milliseconds since the previous bar shift. */
  elapsedMs: number;
};

export type WaveformStepOutcome = {
  shifted: boolean;
  scrollFraction: number;
  signalOk: boolean;
};

/** Clamps a numeric audio level into [0, 1], treating non-finite inputs as silence. */
export function clampUnitLevel(rawLevel: number): number {
  if (!Number.isFinite(rawLevel) || rawLevel <= 0) return 0;
  return rawLevel >= 1 ? 1 : rawLevel;
}

/** Creates an initialized waveform track state filled with silence. */
export function createWaveformTrackState(): WaveformTrackState {
  return {
    bars: Array<number>(WAVEFORM_MAX_BARS + 1).fill(0),
    bucketPeak: 0,
    smoothedLevel: 0,
    elapsedMs: 0,
  };
}

/** Advances the waveform envelope and shifts committed bars at fixed intervals. */
export function advanceWaveformTrack(
  track: WaveformTrackState,
  rawLevel: number,
  deltaMs: number
): WaveformStepOutcome {
  const clampedLevel = clampUnitLevel(rawLevel);
  const clampedDeltaMs =
    Number.isFinite(deltaMs) && deltaMs > 0
      ? Math.min(MAX_FRAME_DELTA_MS, deltaMs)
      : 0;

  track.bucketPeak = Math.max(track.bucketPeak, clampedLevel);
  const blendFactor =
    clampedLevel > track.smoothedLevel ? ATTACK_SMOOTHING : RELEASE_SMOOTHING;
  track.smoothedLevel += (clampedLevel - track.smoothedLevel) * blendFactor;
  track.elapsedMs += clampedDeltaMs;

  let shifted = false;
  while (track.elapsedMs >= WAVEFORM_SHIFT_INTERVAL_MS) {
    const committedLevel = Math.min(
      1,
      Math.max(track.bucketPeak, track.smoothedLevel * 0.85)
    );
    track.bars.copyWithin(0, 1);
    track.bars[track.bars.length - 1] = committedLevel;
    track.bucketPeak = clampedLevel;
    track.elapsedMs -= WAVEFORM_SHIFT_INTERVAL_MS;
    shifted = true;
  }

  const recentPeak = Math.max(
    track.bucketPeak,
    ...track.bars.slice(-WAVEFORM_SIGNAL_WINDOW)
  );
  return {
    shifted,
    scrollFraction: track.elapsedMs / WAVEFORM_SHIFT_INTERVAL_MS,
    signalOk: recentPeak >= WAVEFORM_SIGNAL_THRESHOLD,
  };
}

/** Computes how many bars fit cleanly inside the waveform container width. */
export function computeVisibleBarCount(containerWidthPx: number): number {
  if (!Number.isFinite(containerWidthPx) || containerWidthPx <= 0) {
    return WAVEFORM_MIN_BARS;
  }
  const fittedBars = Math.floor((containerWidthPx - 4) / WAVEFORM_BAR_STEP_PX);
  return Math.max(WAVEFORM_MIN_BARS, Math.min(WAVEFORM_MAX_BARS, fittedBars));
}

/** Maps a normalized [0, 1] level to a pixel bar height within [3px, 25px]. */
export function computeBarHeightPx(normalizedLevel: number): number {
  const unitLevel = clampUnitLevel(normalizedLevel);
  return (
    WAVEFORM_MIN_BAR_HEIGHT_PX +
    unitLevel * (WAVEFORM_MAX_BAR_HEIGHT_PX - WAVEFORM_MIN_BAR_HEIGHT_PX)
  );
}
