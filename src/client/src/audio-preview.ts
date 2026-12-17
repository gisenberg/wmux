export const AUDIO_PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

export const formatAudioTime = (seconds: number, showTenths = false): string => {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return showTenths ? "0:00.0" : "0:00";
  }
  const totalTenths = Math.floor(seconds * 10 + 1e-6);
  const tenths = totalTenths % 10;
  const totalSeconds = Math.floor(totalTenths / 10);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  const secStr = String(secs).padStart(2, "0");
  if (hours > 0) {
    const minStr = String(minutes).padStart(2, "0");
    return `${hours}:${minStr}:${secStr}`;
  }
  return showTenths ? `${minutes}:${secStr}.${tenths}` : `${minutes}:${secStr}`;
};

export const formatSampleRate = (sampleRateHz: number): string => {
  if (!Number.isFinite(sampleRateHz) || sampleRateHz <= 0) return "";
  if (sampleRateHz >= 1000) {
    const khz = sampleRateHz / 1000;
    const rounded = Number(khz.toFixed(2));
    return `${rounded} kHz`;
  }
  return `${Math.round(sampleRateHz)} Hz`;
};

export const formatChannelLayout = (channels: number): string => {
  if (!Number.isFinite(channels) || channels <= 0) return "";
  if (channels === 1) return "Mono";
  if (channels === 2) return "Stereo";
  if (channels === 6) return "5.1";
  return `${Math.round(channels)} ch`;
};

export const nextPlaybackRate = (currentRate: number): number => {
  const index = AUDIO_PLAYBACK_RATES.findIndex((rate) => Math.abs(rate - currentRate) < 1e-6);
  if (index === -1) return 1;
  return AUDIO_PLAYBACK_RATES[(index + 1) % AUDIO_PLAYBACK_RATES.length]!;
};

/**
 * Downsample one or more PCM Float32Array channels into normalized [0, 1] peak
 * amplitudes per bucket for rendering a compact waveform bar display.
 */
export const computeWaveformPeaks = (
  channels: readonly Float32Array[],
  bucketCount: number,
): number[] => {
  const count = Math.max(1, Math.min(512, Math.floor(bucketCount)));
  if (!channels.length) return [];
  const length = channels.reduce((max, channel) => Math.max(max, channel.length), 0);
  if (length === 0) return new Array<number>(count).fill(0);

  const peaks = new Array<number>(count).fill(0);
  let globalMax = 0;

  for (let bucket = 0; bucket < count; bucket += 1) {
    const start = Math.floor((bucket * length) / count);
    const end = Math.max(start + 1, Math.floor(((bucket + 1) * length) / count));
    const span = end - start;
    // Stride large buckets so multi-minute 48 kHz tracks decode in <5 ms.
    const stride = Math.max(1, Math.floor(span / 256));
    let bucketPeak = 0;
    for (let c = 0; c < channels.length; c += 1) {
      const data = channels[c]!;
      const limit = Math.min(end, data.length);
      for (let i = start; i < limit; i += stride) {
        const value = Math.abs(data[i]!);
        if (value > bucketPeak) bucketPeak = value;
      }
    }
    peaks[bucket] = bucketPeak;
    if (bucketPeak > globalMax) globalMax = bucketPeak;
  }

  if (globalMax <= 1e-6) return peaks;
  const scale = globalMax > 0.01 ? 1 / globalMax : 1;
  for (let i = 0; i < count; i += 1) {
    peaks[i] = Math.min(1, peaks[i]! * scale);
  }
  return peaks;
};
