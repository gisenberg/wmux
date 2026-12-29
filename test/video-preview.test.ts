import assert from "node:assert/strict";
import test from "node:test";
import {
  clampSeekTime,
  formatVideoResolution,
  formatVideoTime,
  nextVideoPlaybackRate,
  stepFrameTime,
  VIDEO_PLAYBACK_RATES,
} from "../src/client/src/video-preview.js";
import { parseByteRange } from "../src/server/routes/file-preview-routes.js";

test("video preview helpers format time, resolution, playback rates, and frame stepping", () => {
  assert.equal(formatVideoTime(0), "0:00");
  assert.equal(formatVideoTime(12.34, true), "0:12.3");
  assert.equal(formatVideoTime(3661), "1:01:01");

  assert.equal(formatVideoResolution(1920, 1080), "1920×1080");
  assert.equal(formatVideoResolution(0, 1080), "");
  assert.equal(formatVideoResolution(Number.NaN, 720), "");

  assert.equal(nextVideoPlaybackRate(0.25), 0.5);
  assert.equal(nextVideoPlaybackRate(1), 1.25);
  assert.equal(nextVideoPlaybackRate(VIDEO_PLAYBACK_RATES[VIDEO_PLAYBACK_RATES.length - 1]!), 0.25);
  assert.equal(nextVideoPlaybackRate(1.33), 1);

  assert.equal(clampSeekTime(-5, 100), 0);
  assert.equal(clampSeekTime(150, 100), 100);
  assert.equal(clampSeekTime(42.5, 100), 42.5);

  const forward = stepFrameTime(1.0, 1, 10, 30);
  assert.ok(Math.abs(forward - (1 + 1 / 30)) < 1e-6);
  assert.equal(stepFrameTime(0.01, -1, 10, 30), 0);
  assert.equal(stepFrameTime(9.99, 1, 10, 30), 10);
});

test("parseByteRange handles valid, open-ended, suffix, multi-range, and unsatisfiable HTTP Range headers", () => {
  assert.deepEqual(parseByteRange(undefined, 100), { kind: "none" });
  assert.deepEqual(parseByteRange("", 100), { kind: "none" });
  assert.deepEqual(parseByteRange("items=0-10", 100), { kind: "none" });
  assert.deepEqual(parseByteRange("bytes=0-10, 20-30", 100), { kind: "none" });

  assert.deepEqual(parseByteRange("bytes=0-9", 100), { kind: "range", start: 0, end: 9 });
  assert.deepEqual(parseByteRange("bytes=10-", 100), { kind: "range", start: 10, end: 99 });
  assert.deepEqual(parseByteRange("bytes=90-500", 100), { kind: "range", start: 90, end: 99 });
  assert.deepEqual(parseByteRange("bytes=-16", 100), { kind: "range", start: 84, end: 99 });
  assert.deepEqual(parseByteRange("bytes=-500", 100), { kind: "range", start: 0, end: 99 });

  assert.deepEqual(parseByteRange("bytes=100-120", 100), { kind: "unsatisfiable" });
  assert.deepEqual(parseByteRange("bytes=50-20", 100), { kind: "unsatisfiable" });
  assert.deepEqual(parseByteRange("bytes=-0", 100), { kind: "unsatisfiable" });
  assert.deepEqual(parseByteRange("bytes=0-0", 0), { kind: "unsatisfiable" });
});
