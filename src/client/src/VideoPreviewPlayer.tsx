import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  Download,
  Film,
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  Repeat,
  RotateCcw,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
} from "lucide-react";
import {
  clampSeekTime,
  describeVideoDecodeError,
  formatVideoCodecLabel,
  formatVideoResolution,
  formatVideoTime,
  nextVideoPlaybackRate,
  stepFrameTime,
} from "./video-preview";

export interface VideoPreviewPlayerProps {
  src: string;
  name: string;
  ext: string;
  mimeType: string;
  videoCodec?: string;
  bytesLabel: string;
  realPath: string;
}

export const VideoPreviewPlayer = memo(function VideoPreviewPlayer({
  src,
  name,
  ext,
  mimeType,
  videoCodec,
  bytesLabel,
  realPath,
}: VideoPreviewPlayerProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [looping, setLooping] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(0.9);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [playbackError, setPlaybackError] = useState<string | null>(null);

  const showTenths = duration > 0 && duration < 60;
  const supportsPip =
    typeof document !== "undefined" &&
    Boolean((document as Document & { pictureInPictureEnabled?: boolean }).pictureInPictureEnabled);

  useEffect(() => {
    setPlaying(false);
    setDuration(0);
    setCurrentTime(0);
    setBufferedEnd(0);
    setDimensions(null);
    setPlaybackError(null);
  }, [src]);

  useEffect(() => {
    const video = videoRef.current;
    if (video) video.loop = looping;
  }, [looping]);

  useEffect(() => {
    const video = videoRef.current;
    if (video) video.playbackRate = playbackRate;
  }, [playbackRate]);

  useEffect(() => {
    const video = videoRef.current;
    if (video) {
      video.volume = volume;
      video.muted = muted;
    }
  }, [volume, muted]);

  useEffect(() => {
    if (!playing) return;
    let rafId = 0;
    const tick = () => {
      const video = videoRef.current;
      if (video) setCurrentTime(video.currentTime);
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [playing]);

  useEffect(() => {
    const onFullscreenChange = () => {
      const fsEl = document.fullscreenElement;
      setIsFullscreen(Boolean(fsEl && (fsEl === videoRef.current || fsEl === stageRef.current)));
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, []);

  const updateBuffered = useCallback((video: HTMLVideoElement) => {
    try {
      const ranges = video.buffered;
      if (ranges.length > 0) {
        setBufferedEnd(ranges.end(ranges.length - 1));
      }
    } catch {
      // Ignore transient buffered TimeRanges errors.
    }
  }, []);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    setPlaybackError(null);
    if (video.paused) {
      void video.play().catch((error: unknown) => {
        setPlaying(false);
        setPlaybackError(
          error instanceof Error ? error.message : "Unable to start video playback",
        );
      });
    } else {
      video.pause();
    }
  }, []);

  const seekToTime = useCallback(
    (seconds: number) => {
      const video = videoRef.current;
      const total =
        video && Number.isFinite(video.duration) && video.duration > 0
          ? video.duration
          : duration;
      if (!video || total <= 0) return;
      const next = clampSeekTime(seconds, total);
      video.currentTime = next;
      setCurrentTime(next);
    },
    [duration],
  );

  const handleRestart = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = 0;
    setCurrentTime(0);
  }, []);

  const handleStepFrame = useCallback(
    (direction: -1 | 1) => {
      const video = videoRef.current;
      if (!video) return;
      if (!video.paused) video.pause();
      const total =
        Number.isFinite(video.duration) && video.duration > 0 ? video.duration : duration;
      const next = stepFrameTime(video.currentTime, direction, total);
      video.currentTime = next;
      setCurrentTime(next);
    },
    [duration],
  );

  const toggleFullscreen = useCallback(() => {
    const target = videoRef.current ?? stageRef.current;
    if (!target) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => undefined);
    } else {
      void target.requestFullscreen?.().catch(() => undefined);
    }
  }, []);

  const togglePip = useCallback(() => {
    const video = videoRef.current as
      | (HTMLVideoElement & { requestPictureInPicture?: () => Promise<unknown> })
      | null;
    if (!video || !supportsPip) return;
    const doc = document as Document & {
      pictureInPictureElement?: Element | null;
      exitPictureInPicture?: () => Promise<void>;
    };
    if (doc.pictureInPictureElement === video) {
      void doc.exitPictureInPicture?.().catch(() => undefined);
    } else {
      void video.requestPictureInPicture?.().catch(() => undefined);
    }
  }, [supportsPip]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLButtonElement) {
      return;
    }
    if (event.key === " " || event.key === "k") {
      event.preventDefault();
      togglePlay();
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      seekToTime(currentTime - 5);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      seekToTime(currentTime + 5);
    } else if (event.key === ",") {
      event.preventDefault();
      handleStepFrame(-1);
    } else if (event.key === ".") {
      event.preventDefault();
      handleStepFrame(1);
    } else if (event.key === "l") {
      event.preventDefault();
      setLooping((value) => !value);
    } else if (event.key === "m") {
      event.preventDefault();
      setMuted((value) => !value);
    } else if (event.key === "f") {
      event.preventDefault();
      toggleFullscreen();
    }
  };

  const formatLabel = (ext ? ext.replace(/^\./, "") : mimeType.split("/")[1] || "video").toUpperCase();
  const codecLabel = formatVideoCodecLabel(videoCodec);
  const resolutionLabel = dimensions
    ? formatVideoResolution(dimensions.width, dimensions.height)
    : "";
  const bufferedPercent =
    duration > 0 ? Math.max(0, Math.min(100, (bufferedEnd / duration) * 100)) : 0;
  const playedPercent =
    duration > 0 ? Math.max(0, Math.min(100, (currentTime / duration) * 100)) : 0;

  return (
    <div
      ref={stageRef}
      className="preview-video-stage"
      tabIndex={0}
      aria-label={`Video player for ${name}`}
      onKeyDown={handleKeyDown}
    >
      <div className="preview-video-card">
        <div className="preview-video-identity">
          <div className="preview-video-art" aria-hidden="true">
            <Film size={20} />
          </div>
          <div className="preview-video-heading">
            <strong className="preview-video-name" title={name}>
              {name}
            </strong>
            <div className="preview-video-badges">
              <span className="preview-video-badge">{formatLabel}</span>
              {codecLabel ? (
                <span className="preview-video-badge">{codecLabel}</span>
              ) : null}
              <span className="preview-video-badge">{bytesLabel}</span>
              {resolutionLabel ? (
                <span className="preview-video-badge">{resolutionLabel}</span>
              ) : null}
            </div>
          </div>
        </div>

        <div className="preview-video-viewport">
          <video
            ref={videoRef}
            className="preview-video-element"
            src={src}
            preload="metadata"
            playsInline
            onClick={togglePlay}
            onDoubleClick={toggleFullscreen}
            onLoadedMetadata={(event) => {
              const el = event.currentTarget;
              if (Number.isFinite(el.duration) && el.duration > 0) {
                setDuration(el.duration);
              }
              if (el.videoWidth > 0 && el.videoHeight > 0) {
                setDimensions({ width: el.videoWidth, height: el.videoHeight });
              }
              el.playbackRate = playbackRate;
              el.volume = volume;
              el.muted = muted;
              el.loop = looping;
              updateBuffered(el);
            }}
            onDurationChange={(event) => {
              const el = event.currentTarget;
              if (Number.isFinite(el.duration) && el.duration > 0) {
                setDuration(el.duration);
              }
            }}
            onProgress={(event) => updateBuffered(event.currentTarget)}
            onTimeUpdate={(event) => {
              setCurrentTime(event.currentTarget.currentTime);
              updateBuffered(event.currentTarget);
            }}
            onPlay={() => {
              setPlaying(true);
              setPlaybackError(null);
            }}
            onPause={() => setPlaying(false)}
            onEnded={() => setPlaying(false)}
            onError={() => {
              setPlaying(false);
              setPlaybackError(describeVideoDecodeError(formatLabel, mimeType, videoCodec));
            }}
          />
        </div>

        <div className="preview-video-scrubber">
          <div className="preview-video-track" aria-hidden="true">
            <div
              className="preview-video-track-buffered"
              style={{ width: `${bufferedPercent}%` }}
            />
            <div
              className="preview-video-track-played"
              style={{ width: `${playedPercent}%` }}
            />
          </div>
          <input
            type="range"
            className="preview-video-range"
            aria-label="Seek video position"
            min={0}
            max={duration > 0 ? duration : 1}
            step={0.05}
            value={Math.min(currentTime, duration > 0 ? duration : 1)}
            disabled={duration <= 0}
            onChange={(event) => {
              const next = Number.parseFloat(event.target.value);
              if (Number.isFinite(next)) seekToTime(next);
            }}
          />
        </div>

        <div className="preview-video-time-row">
          <span>{formatVideoTime(currentTime, showTenths)}</span>
          <span>{formatVideoTime(duration, showTenths)}</span>
        </div>

        <div className="preview-video-controls">
          <div className="preview-video-controls-group">
            <button
              type="button"
              className="preview-video-play-btn"
              onClick={togglePlay}
              aria-label={playing ? "Pause video" : "Play video"}
              title={playing ? "Pause (Space)" : "Play (Space)"}
            >
              {playing ? <Pause size={15} /> : <Play size={15} />}
              <span>{playing ? "Pause" : "Play"}</span>
            </button>
            <button
              type="button"
              className="preview-video-icon-btn"
              onClick={handleRestart}
              aria-label="Restart from beginning"
              title="Restart from 0:00"
            >
              <RotateCcw size={14} />
            </button>
            <button
              type="button"
              className="preview-video-icon-btn"
              onClick={() => handleStepFrame(-1)}
              aria-label="Step back one frame"
              title="Step back 1 frame (,)"
            >
              <SkipBack size={14} />
            </button>
            <button
              type="button"
              className="preview-video-icon-btn"
              onClick={() => handleStepFrame(1)}
              aria-label="Step forward one frame"
              title="Step forward 1 frame (.)"
            >
              <SkipForward size={14} />
            </button>
            <button
              type="button"
              className={`preview-video-icon-btn${looping ? " active" : ""}`}
              onClick={() => setLooping((value) => !value)}
              aria-label={looping ? "Disable loop" : "Loop playback"}
              aria-pressed={looping}
              title={looping ? "Looping enabled (L)" : "Loop playback (L)"}
            >
              <Repeat size={14} />
            </button>
            <button
              type="button"
              className="preview-video-rate-btn"
              onClick={() => setPlaybackRate((rate) => nextVideoPlaybackRate(rate))}
              aria-label={`Playback speed ${playbackRate}x`}
              title="Cycle playback speed"
            >
              {playbackRate}×
            </button>
          </div>

          <div className="preview-video-controls-group preview-video-volume-group">
            <button
              type="button"
              className="preview-video-icon-btn"
              onClick={() => setMuted((value) => !value)}
              aria-label={muted || volume === 0 ? "Unmute video" : "Mute video"}
              aria-pressed={muted || volume === 0}
              title={muted ? "Unmute (M)" : "Mute (M)"}
            >
              {muted || volume === 0 ? <VolumeX size={14} /> : <Volume2 size={14} />}
            </button>
            <input
              type="range"
              className="preview-video-volume-slider"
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
            {supportsPip ? (
              <button
                type="button"
                className="preview-video-icon-btn"
                onClick={togglePip}
                aria-label="Picture in Picture"
                title="Picture in Picture"
              >
                <PictureInPicture2 size={14} />
              </button>
            ) : null}
            <button
              type="button"
              className="preview-video-icon-btn"
              onClick={toggleFullscreen}
              aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
              title={isFullscreen ? "Exit fullscreen (F)" : "Fullscreen (F)"}
            >
              {isFullscreen ? <Minimize size={14} /> : <Maximize size={14} />}
            </button>
            <a
              className="preview-video-icon-btn"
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
          <div className="preview-video-error" role="alert">
            {playbackError}
          </div>
        ) : null}

        <div className="preview-video-path" title={realPath}>
          {realPath}
        </div>
      </div>
    </div>
  );
});
