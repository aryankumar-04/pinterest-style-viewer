import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import type { FolderSummary, MosaicSettings } from '../types/mosaic';
import { SettingsView } from './SettingsView';
import styles from './AccountSheet.module.css';

export interface AccountSheetProps {
  open: boolean;
  folders: FolderSummary[];
  imageCount: number;
  settings: MosaicSettings;
  isScanning: boolean;
  isAddingFolder: boolean;
  onAddFolder: () => void;
  onRescan: () => void;
  onRequestRemoveFolder: (folder: FolderSummary) => void;
  onUpdateSettings: (next: MosaicSettings) => void;
  onClose: () => void;
}

export function AccountSheet({
  open,
  folders,
  imageCount,
  settings,
  isScanning,
  isAddingFolder,
  onAddFolder,
  onRescan,
  onRequestRemoveFolder,
  onUpdateSettings,
  onClose,
}: AccountSheetProps) {
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const rafId = window.requestAnimationFrame(() => {
      closeButtonRef.current?.focus();
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('keydown', handleKeyDown, true);
      document.body.style.overflow = prevOverflow;
      const prev = previousFocusRef.current;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    };
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  return (
    <div className={styles.backdrop} onClick={onClose} role="presentation">
      <section
        className={styles.sheet}
        role="dialog"
        aria-modal="true"
        aria-labelledby="account-sheet-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className={styles.handleBar} aria-hidden="true" />
        <div className={styles.header}>
          <h2 id="account-sheet-title" className={styles.title}>
            Account &amp; Settings
          </h2>
          <button
            ref={closeButtonRef}
            type="button"
            className={styles.closeButton}
            onClick={onClose}
            aria-label="Close Account sheet"
          >
            <X size={20} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>

        <div className={styles.body}>
          <SettingsView
            folders={folders}
            imageCount={imageCount}
            settings={settings}
            isScanning={isScanning}
            isAddingFolder={isAddingFolder}
            onAddFolder={onAddFolder}
            onRescan={onRescan}
            onRequestRemoveFolder={onRequestRemoveFolder}
            onUpdateSettings={onUpdateSettings}
            inSheet
          />
        </div>
      </section>
    </div>
  );
}
