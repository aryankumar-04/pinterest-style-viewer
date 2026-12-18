import type { ToastMessage } from '../types/mosaic';
import styles from './Toast.module.css';

export interface ToastProps {
  toast: ToastMessage | null;
}

export function Toast({ toast }: ToastProps) {
  return (
    <div
      className={styles.region}
      role="status"
      aria-live="polite"
      aria-atomic="true"
    >
      {toast ? (
        <div key={toast.id} className={styles.pill}>
          {toast.text}
        </div>
      ) : null}
    </div>
  );
}
