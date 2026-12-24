import { useCallback, useEffect, useRef, useState } from 'react';
import { Pause, Play, VideoOff } from 'lucide-react';
import {
  formatDuration,
  registerPlayingVideo,
  releaseVideoElement,
  unregisterVideo,
} from '../utils/media';
import { MuteButton } from './MuteButton';
import { ProgressBar, type BufferedRange } from './ProgressBar';
import styles from './VideoPlayer.module.css';

export interface VideoPlayerProps {
  src: string;
  label: string;
  videoId?: string;
  autoPlay?: boolean;
  enableGlobalHotkeys?: boolean;
  className?: string;
  videoClassName?: string;
  onLoadedMetadata?: (width: number, height: number) => void;
  onError?: () => void;
}

const SEEK_STEP_SECONDS = 5;

function readBufferedRanges(video: HTMLVideoElement): BufferedRange[] {
  const { buffered } = video;
  if (!buffered || buffered.length === 0) {
    return [];
  }
  const ranges: BufferedRange[] = [];
  for (let i = 0; i < buffered.length; i += 1) {
    try {
      const start = buffered.start(i);
      const end = buffered.end(i);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
        ranges.push({ start, end });
      }
    } catch {
      // Ignore out-of-range TimeRanges errors
    }
  }
  return ranges;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

function isInteractiveControl(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return target.closest('button, a, [role="menuitem"], [role="tab"]') !== null;
}

function formatTime(seconds: number): string {
  return formatDuration(seconds) || '0:00';
}

export function VideoPlayer({
  src,
  label,
  videoId,
  autoPlay = false,
  enableGlobalHotkeys = false,
  className,
  videoClassName,
  onLoadedMetadata,
  onError,
}: VideoPlayerProps) {
  const [isMuted, setIsMuted] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const isSeekingRef = useRef(false);
  const isMutedRef = useRef(isMuted);
  const playAttemptRef = useRef(0);
  isMutedRef.current = isMuted;

  const [isPlaying, setIsPlaying] = useState(false);
  const [hasError, setHasError] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedRanges, setBufferedRanges] = useState<BufferedRange[]>([]);
  const [isScrubbing, setIsScrubbing] = useState(false);

  const videoKey = videoId ? `${videoId}:${src}` : src;

  const safePlay = useCallback((video: HTMLVideoElement, allowMutedFallback = false) => {
    const attemptId = ++playAttemptRef.current;
    try {
      video.muted = isMutedRef.current;
      registerPlayingVideo(video);
      const playPromise = video.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch((err: unknown) => {
          if (attemptId !== playAttemptRef.current || !video.isConnected) {
            return;
          }
          const name =
            err && typeof err === 'object' && 'name' in err
              ? String((err as { name: unknown }).name)
              : '';
          if (name === 'AbortError') {
            return;
          }
          // If autoplay with sound is blocked by the browser, fall back to muted playback
          // and show the muted icon so one click turns sound on.
          if (name === 'NotAllowedError' && allowMutedFallback && !video.muted) {
            video.muted = true;
            isMutedRef.current = true;
            setIsMuted(true);
            try {
              const fallbackPromise = video.play();
              if (fallbackPromise && typeof fallbackPromise.catch === 'function') {
                fallbackPromise.catch(() => {
                  if (attemptId === playAttemptRef.current) {
                    setIsPlaying(false);
                  }
                });
              }
            } catch {
              setIsPlaying(false);
            }
            return;
          }
          setIsPlaying(false);
        });
      }
    } catch {
      setIsPlaying(false);
    }
  }, []);

  const pauseVideo = useCallback(() => {
    const video = videoRef.current;
    if (!video) {
      return;
    }
    try {
      if (!video.paused) {
        video.pause();
      }
    } catch {
      // Ignore pause errors
    }
    unregisterVideo(video);
    setIsPlaying(false);
  }, []);

  // Imperatively sync mute state without reloading the video
  useEffect(() => {
    const video = videoRef.current;
    if (video) {
      video.muted = isMuted;
    }
  }, [isMuted, videoKey]);

  // Reset playback and sound state (unmuted by default) when source changes,
  // optionally autoplay, and clean up safely.
  useEffect(() => {
    isSeekingRef.current = false;
    isMutedRef.current = false;
    setIsMuted(false);
    setIsScrubbing(false);
    setIsPlaying(false);
    setHasError(false);
    setCurrentTime(0);
    setDuration(0);
    setBufferedRanges([]);

    const video = videoRef.current;
    if (video) {
      video.muted = false;
      if (autoPlay) {
        safePlay(video, true);
      }
    }

    return () => {
      playAttemptRef.current += 1;
      if (video) {
        try {
          video.pause();
        } catch {
          // Ignore pause errors on unmount
        }
        unregisterVideo(video);
        // Only strip src and call load() when the element is actually detached from the DOM
        // so React StrictMode re-invocations or reused elements never wipe out the active src.
        if (!video.isConnected) {
          releaseVideoElement(video);
        }
      }
    };
  }, [autoPlay, safePlay, videoKey]);

  // Pause when tab loses focus or window blurs
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden) {
        pauseVideo();
      }
    };
    const handleBlur = () => {
      pauseVideo();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('blur', handleBlur);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('blur', handleBlur);
    };
  }, [pauseVideo]);

  const togglePlayPause = useCallback(
    (event?: React.MouseEvent | React.KeyboardEvent) => {
      event?.stopPropagation();
      const video = videoRef.current;
      if (!video || hasError) {
        return;
      }

      if (video.paused || video.ended) {
        safePlay(video);
      } else {
        try {
          video.pause();
        } catch {
          // Ignore pause errors
        }
      }
    },
    [hasError, safePlay],
  );

  const seekBy = useCallback(
    (deltaSeconds: number) => {
      const video = videoRef.current;
      if (!video || hasError) {
        return;
      }
      const total = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : duration;
      const base = isSeekingRef.current ? currentTime : video.currentTime;
      const next = total > 0
        ? Math.max(0, Math.min(total, base + deltaSeconds))
        : Math.max(0, base + deltaSeconds);
      try {
        video.currentTime = next;
      } catch {
        // Ignore seek errors before metadata is ready
      }
      setCurrentTime(next);
    },
    [currentTime, duration, hasError],
  );

  const handleSeekStart = useCallback(() => {
    isSeekingRef.current = true;
    setIsScrubbing(true);
  }, []);

  const handleSeekChange = useCallback((time: number) => {
    setCurrentTime(time);
  }, []);

  const handleSeekEnd = useCallback((time: number) => {
    const video = videoRef.current;
    if (video) {
      try {
        const total = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : time;
        video.currentTime = Math.max(0, Math.min(total, time));
      } catch {
        // Ignore seek errors
      }
      setBufferedRanges(readBufferedRanges(video));
    }
    setCurrentTime(time);
    isSeekingRef.current = false;
    setIsScrubbing(false);
  }, []);

  const handleToggleMute = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      const video = videoRef.current;
      const nextMuted = video ? !video.muted : !isMutedRef.current;
      if (video) {
        video.muted = nextMuted;
      }
      isMutedRef.current = nextMuted;
      setIsMuted(nextMuted);
    },
    [],
  );

  const handleHotkey = useCallback(
    (event: KeyboardEvent) => {
      if (hasError) {
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      if (isEditableElement(event.target)) {
        return;
      }
      if (event.key === ' ' || event.code === 'Space') {
        if (isInteractiveControl(event.target)) {
          return;
        }
        event.preventDefault();
        togglePlayPause();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        seekBy(-SEEK_STEP_SECONDS);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        seekBy(SEEK_STEP_SECONDS);
      }
    },
    [hasError, seekBy, togglePlayPause],
  );

  useEffect(() => {
    if (!enableGlobalHotkeys) {
      return;
    }
    const listener = (event: KeyboardEvent) => {
      handleHotkey(event);
    };
    window.addEventListener('keydown', listener);
    return () => {
      window.removeEventListener('keydown', listener);
    };
  }, [enableGlobalHotkeys, handleHotkey]);

  const handleContainerKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (enableGlobalHotkeys) {
        return;
      }
      if (event.key === ' ' || event.code === 'Space') {
        if (isInteractiveControl(event.target)) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        togglePlayPause();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        event.stopPropagation();
        seekBy(-SEEK_STEP_SECONDS);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        event.stopPropagation();
        seekBy(SEEK_STEP_SECONDS);
      }
    },
    [enableGlobalHotkeys, seekBy, togglePlayPause],
  );

  const handlePlay = useCallback(() => {
    const video = videoRef.current;
    if (video) {
      isMutedRef.current = video.muted;
      setIsMuted(video.muted);
      registerPlayingVideo(video);
    }
    setIsPlaying(true);
  }, []);

  const handleVolumeChange = useCallback((event: React.SyntheticEvent<HTMLVideoElement>) => {
    const video = event.currentTarget;
    isMutedRef.current = video.muted;
    setIsMuted(video.muted);
  }, []);

  const handlePause = useCallback(() => {
    unregisterVideo(videoRef.current);
    setIsPlaying(false);
  }, []);

  const handleEnded = useCallback(() => {
    unregisterVideo(videoRef.current);
    setIsPlaying(false);
    const video = videoRef.current;
    if (video && Number.isFinite(video.duration)) {
      setCurrentTime(video.duration);
    }
  }, []);

  const handleTimeUpdate = useCallback((event: React.SyntheticEvent<HTMLVideoElement>) => {
    if (isSeekingRef.current) {
      return;
    }
    const video = event.currentTarget;
    setCurrentTime(video.currentTime);
    setBufferedRanges(readBufferedRanges(video));
  }, []);

  const handleProgress = useCallback((event: React.SyntheticEvent<HTMLVideoElement>) => {
    setBufferedRanges(readBufferedRanges(event.currentTarget));
  }, []);

  const handleDurationChange = useCallback((event: React.SyntheticEvent<HTMLVideoElement>) => {
    const nextDuration = event.currentTarget.duration;
    if (Number.isFinite(nextDuration) && nextDuration > 0) {
      setDuration(nextDuration);
    }
  }, []);

  const handleLoadedMetadata = useCallback(
    (event: React.SyntheticEvent<HTMLVideoElement>) => {
      const video = event.currentTarget;
      video.muted = isMutedRef.current;
      if (Number.isFinite(video.duration) && video.duration > 0) {
        setDuration(video.duration);
      }
      setBufferedRanges(readBufferedRanges(video));
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        onLoadedMetadata?.(video.videoWidth, video.videoHeight);
      }
    },
    [onLoadedMetadata],
  );

  const handleError = useCallback(() => {
    unregisterVideo(videoRef.current);
    setIsPlaying(false);
    setHasError(true);
    onError?.();
  }, [onError]);

  if (hasError) {
    return (
      <div className={`${styles.errorState} ${className ?? ''}`}>
        <VideoOff size={28} strokeWidth={1.75} aria-hidden="true" />
        <span className={styles.errorText}>Can&apos;t play</span>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      className={`${styles.container} ${isPlaying ? styles.playing : ''} ${isScrubbing ? styles.scrubbing : ''} ${className ?? ''}`}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={handleContainerKeyDown}
    >
      <video
        key={videoKey}
        ref={videoRef}
        src={src}
        preload="metadata"
        playsInline
        loop={false}
        muted={isMuted}
        controls={false}
        disablePictureInPicture
        controlsList="nodownload noplaybackrate noremoteplayback"
        className={`${styles.video} ${videoClassName ?? ''}`}
        aria-label={label}
        onClick={togglePlayPause}
        onPlay={handlePlay}
        onPause={handlePause}
        onEnded={handleEnded}
        onVolumeChange={handleVolumeChange}
        onTimeUpdate={handleTimeUpdate}
        onProgress={handleProgress}
        onDurationChange={handleDurationChange}
        onLoadedMetadata={handleLoadedMetadata}
        onLoadedData={handleProgress}
        onError={handleError}
        onContextMenu={(e) => e.preventDefault()}
      />

      <MuteButton isMuted={isMuted} onToggle={handleToggleMute} />

      <button
        type="button"
        className={styles.centerPlayButton}
        onClick={togglePlayPause}
        aria-label={isPlaying ? `Pause ${label}` : `Play ${label}`}
        aria-pressed={isPlaying}
        tabIndex={-1}
      >
        {isPlaying ? (
          <Pause size={24} strokeWidth={2.25} fill="currentColor" aria-hidden="true" />
        ) : (
          <Play
            size={24}
            strokeWidth={2.25}
            fill="currentColor"
            className={styles.playIconOffset}
            aria-hidden="true"
          />
        )}
      </button>

      <div
        className={styles.controlsBar}
        onClick={(e) => e.stopPropagation()}
      >
        <ProgressBar
          currentTime={currentTime}
          duration={duration}
          bufferedRanges={bufferedRanges}
          onSeekStart={handleSeekStart}
          onSeekChange={handleSeekChange}
          onSeekEnd={handleSeekEnd}
        />

        <div className={styles.controlsRow}>
          <button
            type="button"
            className={styles.barPlayButton}
            onClick={togglePlayPause}
            aria-label={isPlaying ? `Pause ${label}` : `Play ${label}`}
            aria-pressed={isPlaying}
          >
            {isPlaying ? (
              <Pause size={18} strokeWidth={2.25} fill="currentColor" aria-hidden="true" />
            ) : (
              <Play
                size={18}
                strokeWidth={2.25}
                fill="currentColor"
                className={styles.smallPlayOffset}
                aria-hidden="true"
              />
            )}
          </button>

          <span className={styles.timeDisplay} aria-live="off">
            {formatTime(currentTime)} / {formatTime(duration)}
          </span>
        </div>
      </div>
    </div>
  );
}

export default VideoPlayer;
