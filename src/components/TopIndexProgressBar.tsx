import type { IndexingProgressBarState } from '../types/search';
import styles from './TopIndexProgressBar.module.css';

export interface TopIndexProgressBarProps {
  state: IndexingProgressBarState;
}

export function TopIndexProgressBar({ state }: TopIndexProgressBarProps) {
  if (!state.visible) {
    return null;
  }

  const clamped = Math.max(0, Math.min(100, state.percent));

  return (
    <div
      className={`${styles.track} ${state.fadingOut ? styles.fadingOut : ''}`}
      role="progressbar"
      aria-label="Indexing progress"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped)}
      aria-valuetext={`${state.done.toLocaleString()} of ${state.total.toLocaleString()} new files indexed`}
    >
      <div
        className={`${styles.fill} ${state.paused ? styles.paused : styles.animating}`}
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
}
