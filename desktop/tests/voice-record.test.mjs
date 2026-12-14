import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  voiceDurationSeconds,
  voiceSignalLevel,
  startVoiceRecording,
} from "../src/lib/voiceRecord.ts";
import {
  WAVEFORM_MAX_BAR_HEIGHT_PX,
  WAVEFORM_MIN_BAR_HEIGHT_PX,
  WAVEFORM_SHIFT_INTERVAL_MS,
  advanceWaveformTrack,
  computeBarHeightPx,
  computeVisibleBarCount,
  createWaveformTrackState,
} from "../src/components/chat/voiceWaveformMath.ts";
import {
  normalizeVoiceInputLanguage,
  resolveVoiceInputLanguageTag,
} from "../src/lib/voiceInputLanguage.ts";

test("voice duration requires a complete second", () => {
  assert.equal(voiceDurationSeconds(120), 0);
  assert.equal(voiceDurationSeconds(999), 0);
  assert.equal(voiceDurationSeconds(1000), 1);
  assert.equal(voiceDurationSeconds(2400), 2);
});

test("voice signal level distinguishes silence from microphone activity", () => {
  assert.equal(voiceSignalLevel(new Uint8Array([128, 128, 128])), 0);
  assert.ok(voiceSignalLevel(new Uint8Array([96, 128, 160])) > 0.4);
});

test("recorder initialization failures release the microphone stream", async () => {
  const keys=["window","navigator","MediaRecorder","AudioContext"];
  const descriptors=keys.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]);
  try {
    for(const failure of ["constructor","start"]){
      let stopped=0;
      const values={window:{},navigator:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>[{stop(){stopped++;}}]})}},AudioContext:class {constructor(){throw Error("meter unavailable");}},MediaRecorder:class {
        static isTypeSupported(){return true;}
        constructor(){if(failure==="constructor")throw Error("recorder failed");}
        start(){throw Error("recorder failed");}
      }};
      for(const key of keys)Object.defineProperty(globalThis,key,{configurable:true,writable:true,value:values[key]});
      await assert.rejects(startVoiceRecording(),/recorder failed/);assert.equal(stopped,1);
    }
  } finally {
    for(const [key,descriptor] of descriptors){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}
  }
});

test("voice input language is independent from translation language", () => {
  assert.equal(normalizeVoiceInputLanguage("FR"), "fr");
  assert.equal(resolveVoiceInputLanguageTag("fr", "zh-CN"), "fr-FR");
  assert.equal(resolveVoiceInputLanguageTag("", "zh-CN"), "zh-CN");
});

test("browser speech only appends recognition results changed by this event", () => {
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../src/lib/speechToText.ts"),
    "utf8"
  );
  assert.match(source, /for \(let i = event\.resultIndex \?\? 0;/);
});

test("AI transcription sends an explicitly selected language", () => {
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../src/lib/transcribeVoice.ts"),
    "utf8"
  );
  assert.match(source, /form\.append\("language", language\)/);
});

test("startVoiceRecording uses a >=1024 analyser window and 1000ms recorder timeslice", async () => {
  const keys = ["window", "navigator", "MediaRecorder", "AudioContext"];
  const descriptors = keys.map((key) => [
    key,
    Object.getOwnPropertyDescriptor(globalThis, key),
  ]);
  let capturedFftSize = 0;
  let capturedTimeslice = 0;
  let audioResumes = 0;
  try {
    const values = {
      window: {},
      navigator: {
        mediaDevices: {
          getUserMedia: async () => ({
            getTracks: () => [{ stop() {} }],
          }),
        },
      },
      AudioContext: class {
        state = "suspended";
        createAnalyser() {
          return {
            set fftSize(value) {
              capturedFftSize = value;
            },
            get fftSize() {
              return capturedFftSize;
            },
            getByteTimeDomainData() {},
          };
        }
        createMediaStreamSource() {
          return { connect() {} };
        }
        async resume() {
          audioResumes++;
          this.state = "running";
        }
        async close() {}
      },
      MediaRecorder: class {
        static isTypeSupported() {
          return true;
        }
        state = "inactive";
        mimeType = "audio/webm";
        start(timeslice) {
          capturedTimeslice = timeslice;
          this.state = "recording";
        }
        stop() {
          this.state = "inactive";
        }
        pause() {
          this.state = "paused";
        }
        resume() {
          this.state = "recording";
        }
      },
    };
    for (const key of keys) {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        writable: true,
        value: values[key],
      });
    }
    const session = await startVoiceRecording();
    assert.ok(capturedFftSize >= 1024);
    assert.equal(capturedTimeslice, 1000);
    assert.equal(audioResumes, 1);
    session.pause();
    session.resume();
    session.cancel();
  } finally {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("waveform track preserves transient peaks, clamps frame deltas, and scrolls sub-pixel", () => {
  const track = createWaveformTrackState();
  // A transient spike followed by silence within the same 75ms bucket must not be lost.
  const firstStep = advanceWaveformTrack(track, 0.8, 16);
  assert.equal(firstStep.shifted, false);
  assert.equal(firstStep.signalOk, true);
  assert.ok(firstStep.scrollFraction > 0 && firstStep.scrollFraction < 1);

  const quietStep = advanceWaveformTrack(track, 0, 16);
  assert.equal(quietStep.shifted, false);

  const commitStep = advanceWaveformTrack(
    track,
    0,
    WAVEFORM_SHIFT_INTERVAL_MS
  );
  assert.equal(commitStep.shifted, true);
  assert.equal(track.bars.at(-1), 0.8);

  // Background-tab resume delta (>100ms) is clamped to avoid burst-shifting many bars at once.
  const burstTrack = createWaveformTrackState();
  advanceWaveformTrack(burstTrack, 0.5, 5000);
  assert.equal(burstTrack.bars.filter((value) => value > 0).length, 1);
});

test("waveform layout helpers bound bar counts and pixel heights", () => {
  assert.equal(computeVisibleBarCount(40), 12);
  assert.equal(computeVisibleBarCount(185), 36);
  assert.equal(computeVisibleBarCount(600), 36);
  assert.equal(computeBarHeightPx(0), WAVEFORM_MIN_BAR_HEIGHT_PX);
  assert.equal(computeBarHeightPx(1), WAVEFORM_MAX_BAR_HEIGHT_PX);
  assert.equal(computeBarHeightPx(Number.NaN), WAVEFORM_MIN_BAR_HEIGHT_PX);
});
