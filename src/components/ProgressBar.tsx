import { useCallback, useRef, useState } from 'react';
import { formatDuration } from '../utils/media';
import styles from './ProgressBar.module.css';

export interface BufferedRange {
  start: number;
  end: number;
}

export interface ProgressBarProps {
  currentTime: number;
  duration: number;
  bufferedRanges: BufferedRange[];
  onSeekStart: () => void;
  onSeekChange: (time: number) => void;
  onSeekEnd: (time: number) => void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function ProgressBar({
  currentTime,
  duration,
  bufferedRanges,
  onSeekStart,
  onSeekChange,
  onSeekEnd,
}: ProgressBarProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingPointerIdRef = useRef<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const clampedTime = safeDuration > 0 ? clamp(currentTime, 0, safeDuration) : 0;
  const progressRatio = safeDuration > 0 ? clampedTime / safeDuration : 0;

  const getTimeFromClientX = useCallback(
    (clientX: number): number => {
      const el = trackRef.current;
      if (!el || safeDuration <= 0) {
        return 0;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) {
        return 0;
      }
      const ratio = clamp((clientX - rect.left) / rect.width, 0, 1);
      return ratio * safeDuration;
    },
    [safeDuration],
  );

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.stopPropagation();
      if (event.pointerType === 'mouse' && event.button !== 0) {
        return;
      }
      if (safeDuration <= 0) {
        return;
      }
      draggingPointerIdRef.current = event.pointerId;
      setIsDragging(true);
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore pointer capture errors on unsupported targets
      }
      onSeekStart();
      onSeekChange(getTimeFromClientX(event.clientX));
    },
    [getTimeFromClientX, onSeekChange, onSeekStart, safeDuration],
  );

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (draggingPointerIdRef.current !== event.pointerId) {
        return;
      }
      event.stopPropagation();
      onSeekChange(getTimeFromClientX(event.clientX));
    },
    [getTimeFromClientX, onSeekChange],
  );

  const finishPointerDrag = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (draggingPointerIdRef.current !== event.pointerId) {
        return;
      }
      event.stopPropagation();
      draggingPointerIdRef.current = null;
      setIsDragging(false);
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        try {
          event.currentTarget.releasePointerCapture(event.pointerId);
        } catch {
          // Ignore release errors
        }
      }
      onSeekEnd(getTimeFromClientX(event.clientX));
    },
    [getTimeFromClientX, onSeekEnd],
  );

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (safeDuration <= 0) {
        return;
      }
      const step = 5;
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        event.stopPropagation();
        const next = clamp(clampedTime - step, 0, safeDuration);
        onSeekStart();
        onSeekChange(next);
        onSeekEnd(next);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        event.stopPropagation();
        const next = clamp(clampedTime + step, 0, safeDuration);
        onSeekStart();
        onSeekChange(next);
        onSeekEnd(next);
      } else if (event.key === 'Home') {
        event.preventDefault();
        event.stopPropagation();
        onSeekStart();
        onSeekChange(0);
        onSeekEnd(0);
      } else if (event.key === 'End') {
        event.preventDefault();
        event.stopPropagation();
        onSeekStart();
        onSeekChange(safeDuration);
        onSeekEnd(safeDuration);
      }
    },
    [clampedTime, onSeekChange, onSeekEnd, onSeekStart, safeDuration],
  );

  const currentLabel = formatDuration(clampedTime) || '0:00';
  const totalLabel = formatDuration(safeDuration) || '0:00';

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={0}
      aria-label="Video progress"
      aria-valuemin={0}
      aria-valuemax={Math.round(safeDuration)}
      aria-valuenow={Math.round(clampedTime)}
      aria-valuetext={`${currentLabel} of ${totalLabel}`}
      className={`${styles.hitArea} ${isDragging ? styles.dragging : ''}`}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishPointerDrag}
      onPointerCancel={finishPointerDrag}
      onKeyDown={handleKeyDown}
    >
      <div className={styles.track}>
        {safeDuration > 0 &&
          bufferedRanges.map((range, index) => {
            const startPct = clamp((range.start / safeDuration) * 100, 0, 100);
            const endPct = clamp((range.end / safeDuration) * 100, 0, 100);
            const widthPct = Math.max(0, endPct - startPct);
            if (widthPct <= 0) {
              return null;
            }
            return (
              <div
                key={`${index}-${range.start}`}
                className={styles.buffered}
                style={{ left: `${startPct}%`, width: `${widthPct}%` }}
              />
            );
          })}

        <div
          className={styles.played}
          style={{ width: `${progressRatio * 100}%` }}
        />

        <div
          className={styles.handleHit}
          style={{ left: `${progressRatio * 100}%` }}
          aria-hidden="true"
        >
          <span className={styles.handleDot} />
        </div>
      </div>
    </div>
  );
}

export default ProgressBar;
