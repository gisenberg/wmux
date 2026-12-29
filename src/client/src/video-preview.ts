import { formatAudioTime } from "./audio-preview";

export const VIDEO_PLAYBACK_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2] as const;

export const DEFAULT_VIDEO_FRAME_STEP_FPS = 30;

export const formatVideoTime = formatAudioTime;

export const nextVideoPlaybackRate = (currentRate: number): number => {
  const index = VIDEO_PLAYBACK_RATES.findIndex((rate) => Math.abs(rate - currentRate) < 1e-6);
  if (index === -1) return 1;
  return VIDEO_PLAYBACK_RATES[(index + 1) % VIDEO_PLAYBACK_RATES.length]!;
};

export const formatVideoResolution = (width: number, height: number): string => {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return "";
  }
  return `${Math.round(width)}×${Math.round(height)}`;
};

export const clampSeekTime = (seconds: number, duration: number): number => {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  if (!Number.isFinite(duration) || duration <= 0) return seconds;
  return Math.max(0, Math.min(duration, seconds));
};

export const stepFrameTime = (
  currentTime: number,
  direction: -1 | 1,
  duration: number,
  fps: number = DEFAULT_VIDEO_FRAME_STEP_FPS,
): number => {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : DEFAULT_VIDEO_FRAME_STEP_FPS;
  const delta = direction / safeFps;
  const base = Number.isFinite(currentTime) ? currentTime : 0;
  return clampSeekTime(base + delta, duration);
};
