import { useCallback, useEffect, useId, useRef, useState } from 'react';
import * as Progress from '@radix-ui/react-progress';
import type { IndexingProgressBarState } from '../types/search';
import styles from './TopIndexProgressBar.module.css';

export interface TopIndexProgressBarProps {
  state: IndexingProgressBarState;
}

const TOUCH_TOOLTIP_HIDE_MS = 3000;

export function TopIndexProgressBar({ state }: TopIndexProgressBarProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const touchTimerRef = useRef<number | null>(null);
  const tooltipId = useId();

  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [touchOpen, setTouchOpen] = useState(false);

  const clearTouchTimer = useCallback(() => {
    if (touchTimerRef.current !== null) {
      window.clearTimeout(touchTimerRef.current);
      touchTimerRef.current = null;
    }
  }, []);

  // Reset tooltip state whenever the bar hides so it is always hidden by default next time
  useEffect(() => {
    if (!state.visible) {
      clearTouchTimer();
      setHovered(false);
      setFocused(false);
      setTouchOpen(false);
    }
  }, [clearTouchTimer, state.visible]);

  useEffect(() => {
    return () => {
      clearTouchTimer();
    };
  }, [clearTouchTimer]);

  // Dismiss touch tooltip on outside tap or Escape key
  useEffect(() => {
    if (!touchOpen && !focused) {
      return;
    }

    const handlePointerDown = (event: PointerEvent) => {
      if (!touchOpen) return;
      const node = containerRef.current;
      if (node && event.target instanceof Node && !node.contains(event.target)) {
        clearTouchTimer();
        setTouchOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        clearTouchTimer();
        setTouchOpen(false);
        setHovered(false);
        setFocused(false);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [clearTouchTimer, focused, touchOpen]);

  if (!state.visible) {
    return null;
  }

  const clamped = Math.max(0, Math.min(100, state.percent));
  const rounded = Math.round(clamped);
  const hasTotal = state.total > 0;
  const isAnimating = !state.paused && !state.finishing;
  const showTipGlow = clamped > 0 && !state.paused && !state.fadingOut;
  const showTooltip = (hovered || focused || touchOpen) && !state.fadingOut;

  const tooltipText = state.finishing
    ? 'Ready for search'
    : state.paused
      ? hasTotal
        ? `Paused · ${rounded}% · ${state.done.toLocaleString()} of ${state.total.toLocaleString()} files`
        : 'Paused'
      : hasTotal
        ? `Indexing ${rounded}% · ${state.done.toLocaleString()} of ${state.total.toLocaleString()} files`
        : 'Scanning folders…';

  const ariaValueText = state.finishing
    ? 'Ready for search'
    : state.paused
      ? hasTotal
        ? `Paused, ${state.done.toLocaleString()} of ${state.total.toLocaleString()} files ready for search`
        : 'Paused'
      : hasTotal
        ? `${state.done.toLocaleString()} of ${state.total.toLocaleString()} files ready for search`
        : 'Scanning folders for files';

  const handlePointerEnter = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch') {
      return;
    }
    setHovered(true);
  };

  const handlePointerLeave = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch') {
      return;
    }
    setHovered(false);
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'touch') {
      return;
    }
    clearTouchTimer();
    setTouchOpen((prev) => {
      const next = !prev;
      if (next) {
        touchTimerRef.current = window.setTimeout(() => {
          touchTimerRef.current = null;
          setTouchOpen(false);
        }, TOUCH_TOOLTIP_HIDE_MS);
      }
      return next;
    });
  };

  return (
    <div
      ref={containerRef}
      className={`${styles.hitArea} ${state.fadingOut ? styles.fadingOut : ''}`}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onPointerDown={handlePointerDown}
    >
      <Progress.Root
        className={styles.root}
        value={clamped}
        max={100}
        tabIndex={0}
        aria-label="Indexing progress"
        aria-valuenow={rounded}
        aria-valuetext={ariaValueText}
        aria-describedby={showTooltip ? tooltipId : undefined}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
      >
        <div className={styles.track}>
          <Progress.Indicator
            className={`${styles.indicator} ${isAnimating ? styles.shimmer : ''} ${
              state.paused ? styles.paused : ''
            }`}
            style={{ transform: `translateX(-${100 - clamped}%)` }}
          />
        </div>
        <span
          className={`${styles.tipGlow} ${showTipGlow ? styles.tipGlowVisible : ''}`}
          style={{ left: `${clamped}%` }}
          aria-hidden="true"
        />
      </Progress.Root>

      <div
        id={tooltipId}
        role="tooltip"
        className={`${styles.tooltip} ${showTooltip ? styles.tooltipVisible : ''}`}
      >
        <span
          className={`${styles.tooltipDot} ${state.paused ? styles.tooltipDotPaused : ''}`}
          aria-hidden="true"
        />
        <span className={styles.tooltipText}>{tooltipText}</span>
      </div>
    </div>
  );
}
