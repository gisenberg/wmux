import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  Download,
  Music,
  Pause,
  Play,
  Repeat,
  RotateCcw,
  Volume2,
  VolumeX,
} from "lucide-react";
import {
  computeWaveformPeaks,
  formatAudioTime,
  formatChannelLayout,
  formatSampleRate,
  nextPlaybackRate,
} from "./audio-preview";

export interface AudioPreviewPlayerProps {
  src: string;
  blob: Blob | null;
  name: string;
  ext: string;
  mimeType: string;
  bytesLabel: string;
  realPath: string;
}

interface DecodedAudioInfo {
  peaks: number[];
  sampleRate: number;
  channels: number;
  duration: number;
}

const WAVEFORM_BUCKETS = 96;
const WAVEFORM_HEIGHT_PX = 84;

export const AudioPreviewPlayer = memo(function AudioPreviewPlayer({
  src,
  blob,
  name,
  ext,
  mimeType,
  bytesLabel,
  realPath,
}: AudioPreviewPlayerProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const waveformCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const waveformWrapRef = useRef<HTMLDivElement | null>(null);
  const scrubbingRef = useRef(false);

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [looping, setLooping] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [decoded, setDecoded] = useState<DecodedAudioInfo | null>(null);
  const [waveformWidth, setWaveformWidth] = useState(360);

  // Reset playback state when source changes.
  useEffect(() => {
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setPlaybackError(null);
    setDecoded(null);
  }, [src]);

  // Decode audio blob for waveform peaks & sample-rate/channel metadata.
  useEffect(() => {
    if (!blob) return;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    let cancelled = false;
    let ctx: AudioContext | null = null;
    const decode = async () => {
      try {
        const buffer = await blob.arrayBuffer();
        if (cancelled) return;
        ctx = new AudioCtx();
        const audioBuffer = await ctx.decodeAudioData(buffer.slice(0));
        if (cancelled) return;
        const channels: Float32Array[] = [];
        for (let c = 0; c < audioBuffer.numberOfChannels; c += 1) {
          channels.push(audioBuffer.getChannelData(c));
        }
        const peaks = computeWaveformPeaks(channels, WAVEFORM_BUCKETS);
        setDecoded({
          peaks,
          sampleRate: audioBuffer.sampleRate,
          channels: audioBuffer.numberOfChannels,
          duration: audioBuffer.duration,
        });
        setDuration((current) => (current > 0 ? current : audioBuffer.duration));
      } catch {
        // Non-fatal: some formats play in <audio> even if Web Audio cannot decode them.
      } finally {
        if (ctx) {
          void ctx.close().catch(() => undefined);
        }
      }
    };
    void decode();
    return () => {
      cancelled = true;
      if (ctx) {
        void ctx.close().catch(() => undefined);
      }
    };
  }, [blob]);

  // Observe waveform container width for crisp HiDPI canvas sizing.
  useEffect(() => {
    const wrap = waveformWrapRef.current;
    if (!wrap) return;
    const updateWidth = () => {
      const next = Math.max(160, Math.floor(wrap.clientWidth));
      setWaveformWidth(next);
    };
    updateWidth();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(updateWidth);
    observer.observe(wrap);
    return () => observer.disconnect();
  }, [decoded !== null]);

  // Keep <audio> element properties synchronized with UI state.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.loop = looping;
  }, [looping]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.playbackRate = playbackRate;
  }, [playbackRate]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.volume = volume;
    audio.muted = muted;
  }, [volume, muted]);

  // Smooth playhead animation while playing.
  useEffect(() => {
    if (!playing) return;
    let rafId = 0;
    const tick = () => {
      const audio = audioRef.current;
      if (audio) {
        setCurrentTime(audio.currentTime);
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [playing]);

  const effectiveDuration = duration > 0 ? duration : (decoded?.duration ?? 0);
  const progress =
    effectiveDuration > 0 ? Math.min(1, Math.max(0, currentTime / effectiveDuration)) : 0;
  const showTenths = effectiveDuration > 0 && effectiveDuration < 60;

  // Render HiDPI waveform bars + playhead.
  useEffect(() => {
    const canvas = waveformCanvasRef.current;
    if (!canvas || !decoded || decoded.peaks.length === 0) return;
    const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 3));
    const width = waveformWidth;
    const height = WAVEFORM_HEIGHT_PX;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    const style = getComputedStyle(canvas);
    const playedColor = style.getPropertyValue("--gold").trim() || "#d4b45f";
    const unplayedColor = style.getPropertyValue("--line-bright").trim() || "#4b5263";
    const cursorColor = style.getPropertyValue("--ivory").trim() || "#f2eee4";

    const peaks = decoded.peaks;
    const count = peaks.length;
    const gap = Math.max(1, Math.floor(width / (count * 4)));
    const barWidth = Math.max(1.5, (width - gap * (count - 1)) / count);
    const centerY = height / 2;
    const maxHalfHeight = centerY - 6;
    const playheadX = progress * width;

    // Subtle center baseline.
    ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
    ctx.fillRect(0, centerY - 0.5, width, 1);

    for (let i = 0; i < count; i += 1) {
      const x = i * (barWidth + gap);
      const amp = Math.max(0.05, peaks[i]!);
      const halfH = Math.max(2, amp * maxHalfHeight);
      const barCenter = x + barWidth / 2;
      ctx.fillStyle = barCenter <= playheadX ? playedColor : unplayedColor;
      ctx.fillRect(x, centerY - halfH, barWidth, halfH * 2);
    }

    if (effectiveDuration > 0) {
      ctx.fillStyle = cursorColor;
      ctx.fillRect(Math.max(0, Math.min(width - 2, playheadX - 1)), 2, 2, height - 4);
    }
    ctx.restore();
  }, [decoded, progress, effectiveDuration, waveformWidth]);

  const togglePlay = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    setPlaybackError(null);
    if (audio.paused) {
      void audio.play().catch((error: unknown) => {
        setPlaying(false);
        setPlaybackError(
          error instanceof Error ? error.message : "Unable to start audio playback",
        );
      });
    } else {
      audio.pause();
    }
  }, []);

  const seekToRatio = useCallback(
    (ratio: number) => {
      const audio = audioRef.current;
      const total =
        audio && Number.isFinite(audio.duration) && audio.duration > 0
          ? audio.duration
          : effectiveDuration;
      if (!audio || total <= 0) return;
      const clamped = Math.min(1, Math.max(0, ratio));
      const nextTime = clamped * total;
      audio.currentTime = nextTime;
      setCurrentTime(nextTime);
    },
    [effectiveDuration],
  );

  const handleRestart = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.currentTime = 0;
    setCurrentTime(0);
    if (audio.paused) {
      void audio.play().catch(() => undefined);
    }
  }, []);

  const seekFromPointer = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      if (rect.width <= 0) return;
      seekToRatio((event.clientX - rect.left) / rect.width);
    },
    [seekToRatio],
  );

  const handleWaveformPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    scrubbingRef.current = true;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore capture errors on synthetic pointers.
    }
    seekFromPointer(event);
  };

  const handleWaveformPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current) return;
    seekFromPointer(event);
  };

  const handleWaveformPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current) return;
    scrubbingRef.current = false;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore capture release errors.
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLButtonElement) {
      return;
    }
    if (event.key === " " || event.key === "k") {
      event.preventDefault();
      togglePlay();
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (effectiveDuration > 0) {
        seekToRatio((currentTime - 5) / effectiveDuration);
      }
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      if (effectiveDuration > 0) {
        seekToRatio((currentTime + 5) / effectiveDuration);
      }
    } else if (event.key === "l") {
      event.preventDefault();
      setLooping((value) => !value);
    } else if (event.key === "m") {
      event.preventDefault();
      setMuted((value) => !value);
    }
  };

  const formatLabel = (ext ? ext.replace(/^\./, "") : mimeType.split("/")[1] || "audio").toUpperCase();
  const sampleRateLabel = decoded ? formatSampleRate(decoded.sampleRate) : "";
  const channelLabel = decoded ? formatChannelLayout(decoded.channels) : "";

  return (
    <div
      className="preview-audio-stage"
      tabIndex={0}
      aria-label={`Audio player for ${name}`}
      onKeyDown={handleKeyDown}
    >
      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        onLoadedMetadata={(event) => {
          const el = event.currentTarget;
          if (Number.isFinite(el.duration) && el.duration > 0) {
            setDuration(el.duration);
          }
          el.playbackRate = playbackRate;
          el.volume = volume;
          el.muted = muted;
          el.loop = looping;
        }}
        onDurationChange={(event) => {
          const el = event.currentTarget;
          if (Number.isFinite(el.duration) && el.duration > 0) {
            setDuration(el.duration);
          }
        }}
        onTimeUpdate={(event) => {
          setCurrentTime(event.currentTarget.currentTime);
        }}
        onPlay={() => {
          setPlaying(true);
          setPlaybackError(null);
        }}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onError={() => {
          setPlaying(false);
          setPlaybackError(`This browser cannot decode ${formatLabel} (${mimeType}).`);
        }}
      />

      <div className="preview-audio-card">
        <div className="preview-audio-identity">
          <div className="preview-audio-art" aria-hidden="true">
            <Music size={22} />
          </div>
          <div className="preview-audio-heading">
            <strong className="preview-audio-name" title={name}>
              {name}
            </strong>
            <div className="preview-audio-badges">
              <span className="preview-audio-badge">{formatLabel}</span>
              <span className="preview-audio-badge">{bytesLabel}</span>
              {sampleRateLabel ? (
                <span className="preview-audio-badge">{sampleRateLabel}</span>
              ) : null}
              {channelLabel ? (
                <span className="preview-audio-badge">{channelLabel}</span>
              ) : null}
            </div>
          </div>
        </div>

        {decoded ? (
          <div
            ref={waveformWrapRef}
            className="preview-audio-waveform"
            role="slider"
            tabIndex={0}
            aria-label="Seek audio position"
            aria-valuemin={0}
            aria-valuemax={Math.round(effectiveDuration * 10) / 10}
            aria-valuenow={Math.round(currentTime * 10) / 10}
            aria-valuetext={`${formatAudioTime(currentTime, showTenths)} of ${formatAudioTime(effectiveDuration, showTenths)}`}
            title="Click or drag to seek"
            onPointerDown={handleWaveformPointerDown}
            onPointerMove={handleWaveformPointerMove}
            onPointerUp={handleWaveformPointerUp}
            onPointerCancel={handleWaveformPointerUp}
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft" && effectiveDuration > 0) {
                event.preventDefault();
                seekToRatio((currentTime - 2) / effectiveDuration);
              } else if (event.key === "ArrowRight" && effectiveDuration > 0) {
                event.preventDefault();
                seekToRatio((currentTime + 2) / effectiveDuration);
              }
            }}
          >
            <canvas
              ref={waveformCanvasRef}
              className="preview-audio-waveform-canvas"
              style={{ width: "100%", height: `${WAVEFORM_HEIGHT_PX}px` }}
            />
          </div>
        ) : (
          <div className="preview-audio-scrubber-fallback">
            <input
              type="range"
              className="preview-audio-range"
              aria-label="Seek audio position"
              min={0}
              max={effectiveDuration > 0 ? effectiveDuration : 1}
              step={0.05}
              value={Math.min(currentTime, effectiveDuration > 0 ? effectiveDuration : 1)}
              disabled={effectiveDuration <= 0}
              onChange={(event) => {
                const next = Number.parseFloat(event.target.value);
                if (effectiveDuration > 0 && Number.isFinite(next)) {
                  seekToRatio(next / effectiveDuration);
                }
              }}
            />
          </div>
        )}

        <div className="preview-audio-time-row">
          <span>{formatAudioTime(currentTime, showTenths)}</span>
          <span>{formatAudioTime(effectiveDuration, showTenths)}</span>
        </div>

        <div className="preview-audio-controls">
          <div className="preview-audio-controls-group">
            <button
              type="button"
              className="preview-audio-play-btn"
              onClick={togglePlay}
              aria-label={playing ? "Pause audio" : "Play audio"}
              title={playing ? "Pause (Space)" : "Play (Space)"}
            >
              {playing ? <Pause size={15} /> : <Play size={15} />}
              <span>{playing ? "Pause" : "Play"}</span>
            </button>
            <button
              type="button"
              className="preview-audio-icon-btn"
              onClick={handleRestart}
              aria-label="Restart from beginning"
              title="Restart from 0:00"
            >
              <RotateCcw size={14} />
            </button>
            <button
              type="button"
              className={`preview-audio-icon-btn${looping ? " active" : ""}`}
              onClick={() => setLooping((value) => !value)}
              aria-label={looping ? "Disable loop" : "Loop playback"}
              aria-pressed={looping}
              title={looping ? "Looping enabled (L)" : "Loop playback (L)"}
            >
              <Repeat size={14} />
            </button>
            <button
              type="button"
              className="preview-audio-rate-btn"
              onClick={() => setPlaybackRate((rate) => nextPlaybackRate(rate))}
              aria-label={`Playback speed ${playbackRate}x`}
              title="Cycle playback speed"
            >
              {playbackRate}×
            </button>
          </div>

          <div className="preview-audio-controls-group preview-audio-volume-group">
            <button
              type="button"
              className="preview-audio-icon-btn"
              onClick={() => setMuted((value) => !value)}
              aria-label={muted || volume === 0 ? "Unmute audio" : "Mute audio"}
              aria-pressed={muted || volume === 0}
              title={muted ? "Unmute (M)" : "Mute (M)"}
            >
              {muted || volume === 0 ? <VolumeX size={14} /> : <Volume2 size={14} />}
            </button>
            <input
              type="range"
              className="preview-audio-volume-slider"
              aria-label="Volume"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              onChange={(event) => {
                const next = Number.parseFloat(event.target.value);
                if (Number.isFinite(next)) {
                  setVolume(next);
                  setMuted(next === 0);
                }
              }}
            />
            <a
              className="preview-audio-icon-btn"
              href={src}
              download={name}
              aria-label={`Download ${name}`}
              title={`Download ${name}`}
            >
              <Download size={14} />
            </a>
          </div>
        </div>

        {playbackError ? (
          <div className="preview-audio-error" role="alert">
            {playbackError}
          </div>
        ) : null}

        <div className="preview-audio-path" title={realPath}>
          {realPath}
        </div>
      </div>
    </div>
  );
});
