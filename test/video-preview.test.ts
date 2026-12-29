import assert from "node:assert/strict";
import test from "node:test";
import {
  clampSeekTime,
  describeVideoDecodeError,
  formatVideoCodecLabel,
  formatVideoResolution,
  formatVideoTime,
  nextVideoPlaybackRate,
  stepFrameTime,
  VIDEO_PLAYBACK_RATES,
} from "../src/client/src/video-preview.js";
import {
  detectVideoCodecFromBuffer,
  parseByteRange,
} from "../src/server/routes/file-preview-routes.js";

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

  assert.equal(formatVideoCodecLabel("avc1"), "H.264");
  assert.equal(formatVideoCodecLabel("avc1-444"), "H.264 4:4:4");
  assert.equal(formatVideoCodecLabel("mp4v"), "MPEG-4 (mp4v)");
  assert.equal(formatVideoCodecLabel("vp09"), "VP9");
  assert.equal(formatVideoCodecLabel(undefined), "");

  assert.match(describeVideoDecodeError("MP4", "video/mp4", "mp4v"), /MPEG-4 Part 2 \(mp4v\).*H\.264.*above/i);
  assert.match(describeVideoDecodeError("MP4", "video/mp4", "avc1-444"), /yuv420p.*above/i);
  assert.match(describeVideoDecodeError("MP4", "video/mp4", "hev1"), /HEVC.*above/i);
  assert.match(describeVideoDecodeError("AVI", "video/x-msvideo"), /download button above/i);
});

test("detectVideoCodecFromBuffer identifies ISO-BMFF and Matroska/WebM video codecs", () => {
  const avcBaseline = Buffer.concat([Buffer.from("....avcC"), Buffer.from([1, 66, 192, 40])]);
  const avcHigh444 = Buffer.concat([Buffer.from("....avcC"), Buffer.from([1, 244, 0, 40])]);
  assert.equal(detectVideoCodecFromBuffer(avcBaseline, ".mp4"), "avc1");
  assert.equal(detectVideoCodecFromBuffer(avcHigh444, ".mp4"), "avc1-444");
  assert.equal(detectVideoCodecFromBuffer(Buffer.from("....mp4v...."), ".mp4"), "mp4v");
  assert.equal(detectVideoCodecFromBuffer(Buffer.from("....hvc1...."), ".mov"), "hev1");
  assert.equal(detectVideoCodecFromBuffer(Buffer.from("....V_VP9..."), ".webm"), "vp09");
  assert.equal(detectVideoCodecFromBuffer(Buffer.from("....V_VP8..."), ".webm"), "vp08");
  assert.equal(detectVideoCodecFromBuffer(Buffer.from("....V_AV1..."), ".mkv"), "av01");
  assert.equal(detectVideoCodecFromBuffer(Buffer.from("OggS..theora"), ".ogv"), "theora");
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
