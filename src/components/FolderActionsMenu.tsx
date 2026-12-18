import React, { useEffect, useRef, useState } from 'react';
import { MoreHorizontal, Trash2 } from 'lucide-react';
import styles from './FolderActionsMenu.module.css';

export interface FolderActionsMenuProps {
  folderName: string;
  onRequestRemove: () => void;
  onMenuOpenChange?: (open: boolean) => void;
}

export function FolderActionsMenu({
  folderName,
  onRequestRemove,
  onMenuOpenChange,
}: FolderActionsMenuProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [flipUp, setFlipUp] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const removeItemRef = useRef<HTMLButtonElement>(null);

  const setOpen = (next: boolean) => {
    setMenuOpen(next);
    onMenuOpenChange?.(next);
  };

  useEffect(() => {
    if (!menuOpen) {
      return;
    }

    const focusTimer = window.requestAnimationFrame(() => {
      removeItemRef.current?.focus();
    });

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        (menuRef.current?.contains(target) || buttonRef.current?.contains(target))
      ) {
        return;
      }
      setOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        buttonRef.current?.focus();
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.cancelAnimationFrame(focusTimer);
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [menuOpen]);

  const handleToggle = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!menuOpen && buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      setFlipUp(window.innerHeight - rect.bottom < 84);
    }
    setOpen(!menuOpen);
  };

  const handleButtonKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'Escape') {
      event.stopPropagation();
    }
  };

  const handleRemoveClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setOpen(false);
    onRequestRemove();
  };

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') {
      event.stopPropagation();
    }
  };

  return (
    <div
      className={styles.anchor}
      onClick={(event) => event.stopPropagation()}
    >
      <button
        ref={buttonRef}
        type="button"
        className={`${styles.moreButton} ${menuOpen ? styles.moreButtonActive : ''}`}
        aria-label={`More options for ${folderName}`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={handleToggle}
        onKeyDown={handleButtonKeyDown}
      >
        <MoreHorizontal size={18} strokeWidth={2} aria-hidden="true" />
      </button>

      {menuOpen && (
        <div
          ref={menuRef}
          role="menu"
          className={`${styles.menu} ${flipUp ? styles.menuTop : styles.menuBottom}`}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={handleMenuKeyDown}
        >
          <button
            ref={removeItemRef}
            type="button"
            role="menuitem"
            className={styles.menuItem}
            onClick={handleRemoveClick}
          >
            <Trash2 size={15} strokeWidth={2} aria-hidden="true" />
            <span>Remove</span>
          </button>
        </div>
      )}
    </div>
  );
}
