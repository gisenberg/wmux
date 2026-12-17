import assert from "node:assert/strict";
import test from "node:test";
import {
  AUDIO_PLAYBACK_RATES,
  MAX_WAVEFORM_DECODE_BYTES,
  WAVEFORM_DECODE_SAMPLE_RATE,
  canDecodeWaveform,
  computeWaveformPeaks,
  estimateWaveformDecodeBytes,
  formatAudioTime,
  formatChannelLayout,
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

test("formatChannelLayout and nextPlaybackRate format audio metadata", () => {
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

test("waveform decoding is bounded by the low-rate PCM budget", () => {
  // One minute of stereo at the waveform rate is 60 * 8000 * 2 * 4 bytes.
  assert.equal(estimateWaveformDecodeBytes(60), 60 * WAVEFORM_DECODE_SAMPLE_RATE * 2 * 4);
  assert.equal(estimateWaveformDecodeBytes(60, 1), 60 * WAVEFORM_DECODE_SAMPLE_RATE * 4);

  assert.equal(canDecodeWaveform(3 * 60), true);
  assert.equal(canDecodeWaveform(30 * 60), true);
  // A 100-minute file, roughly the 100 MiB preview limit at 128 kbps, is skipped.
  assert.equal(canDecodeWaveform(100 * 60), false);

  const limitSeconds = MAX_WAVEFORM_DECODE_BYTES / (WAVEFORM_DECODE_SAMPLE_RATE * 2 * 4);
  assert.equal(canDecodeWaveform(limitSeconds), true);
  assert.equal(canDecodeWaveform(limitSeconds + 1), false);

  // Unknown duration (metadata not loaded yet, or a live stream) never decodes.
  assert.equal(canDecodeWaveform(0), false);
  assert.equal(canDecodeWaveform(Number.NaN), false);
  assert.equal(canDecodeWaveform(Number.POSITIVE_INFINITY), false);
});
