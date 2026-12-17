import assert from "node:assert/strict";
import test from "node:test";
import {
  AUDIO_PLAYBACK_RATES,
  computeWaveformPeaks,
  formatAudioTime,
  formatChannelLayout,
  formatSampleRate,
  nextPlaybackRate,
} from "../src/client/src/audio-preview.js";

test("formatAudioTime handles seconds, tenths for short clips, hours, and invalid inputs", () => {
  assert.equal(formatAudioTime(-1), "0:00");
  assert.equal(formatAudioTime(Number.NaN, true), "0:00.0");
  assert.equal(formatAudioTime(4.26, true), "0:04.2");
  assert.equal(formatAudioTime(4.26, false), "0:04");
  assert.equal(formatAudioTime(125), "2:05");
  assert.equal(formatAudioTime(3725), "1:02:05");
});

test("formatSampleRate, formatChannelLayout, and nextPlaybackRate format audio metadata", () => {
  assert.equal(formatSampleRate(44100), "44.1 kHz");
  assert.equal(formatSampleRate(48000), "48 kHz");
  assert.equal(formatSampleRate(22050), "22.05 kHz");
  assert.equal(formatSampleRate(800), "800 Hz");
  assert.equal(formatSampleRate(0), "");

  assert.equal(formatChannelLayout(1), "Mono");
  assert.equal(formatChannelLayout(2), "Stereo");
  assert.equal(formatChannelLayout(6), "5.1");
  assert.equal(formatChannelLayout(4), "4 ch");
  assert.equal(formatChannelLayout(0), "");

  assert.equal(nextPlaybackRate(1), 1.25);
  assert.equal(nextPlaybackRate(AUDIO_PLAYBACK_RATES[AUDIO_PLAYBACK_RATES.length - 1]!), AUDIO_PLAYBACK_RATES[0]);
  assert.equal(nextPlaybackRate(1.33), 1);
});

test("computeWaveformPeaks normalizes multi-channel peaks and handles silence", () => {
  assert.deepEqual(computeWaveformPeaks([], 8), []);
  assert.deepEqual(computeWaveformPeaks([new Float32Array(0)], 4), [0, 0, 0, 0]);
  assert.deepEqual(computeWaveformPeaks([new Float32Array(16)], 4), [0, 0, 0, 0]);

  const left = new Float32Array([0.1, 0.25, 0.0, 0.5, 0.0, 0.0, -0.25, 0.0]);
  const right = new Float32Array([0.0, 0.0, 0.0, 0.1, 0.0, 0.5, 0.0, 0.0]);
  const peaks = computeWaveformPeaks([left, right], 4);
  assert.equal(peaks.length, 4);
  assert.deepEqual(peaks, [0.5, 1, 1, 0.5]);
});
