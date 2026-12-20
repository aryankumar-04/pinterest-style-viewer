import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Folder, Search, X } from 'lucide-react';
import type { MediaFilter } from '../types/mosaic';
import styles from './SearchBar.module.css';

export interface MediaFilterCounts {
  all: number;
  image: number;
  video: number;
}

export interface SearchBarProps {
  value: string;
  onChange: (val: string) => void;
  activeFolderFilter: string | null;
  onClearFolderFilter: () => void;
  mediaFilter?: MediaFilter;
  onMediaFilterChange?: (filter: MediaFilter) => void;
  mediaCounts?: MediaFilterCounts;
  totalCount?: number;
  placeholder?: string;
  onSubmit?: () => void;
  hideOnMobile?: boolean;
}

const FILTER_OPTIONS: { value: MediaFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'image', label: 'Photos' },
  { value: 'video', label: 'Videos' },
];

export function SearchBar({
  value,
  onChange,
  activeFolderFilter,
  onClearFolderFilter,
  mediaFilter = 'all',
  onMediaFilterChange,
  mediaCounts,
  totalCount,
  placeholder,
  onSubmit,
  hideOnMobile = false,
}: SearchBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const dropdownButtonRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    if (!menuOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        (dropdownRef.current?.contains(target) ||
          dropdownButtonRef.current?.contains(target))
      ) {
        return;
      }
      setMenuOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMenuOpen(false);
        dropdownButtonRef.current?.focus();
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuOpen]);

  const activeCount =
    mediaCounts?.[mediaFilter] ?? (typeof totalCount === 'number' ? totalCount : undefined);

  const countNoun =
    mediaFilter === 'image'
      ? activeCount === 1
        ? 'photo'
        : 'photos'
      : mediaFilter === 'video'
        ? activeCount === 1
          ? 'video'
          : 'videos'
        : activeCount === 1
          ? 'item'
          : 'items';

  const resolvedPlaceholder =
    placeholder ??
    (typeof activeCount === 'number'
      ? `Search ${activeCount.toLocaleString()} ${countNoun}`
      : 'Search items or folders');

  const handleClear = () => {
    onChange('');
    inputRef.current?.focus();
  };

  const handleSelectFilter = (next: MediaFilter) => {
    setMenuOpen(false);
    onMediaFilterChange?.(next);
  };

  const handleTabKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    let nextIndex = -1;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (index + 1) % FILTER_OPTIONS.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (index - 1 + FILTER_OPTIONS.length) % FILTER_OPTIONS.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = FILTER_OPTIONS.length - 1;
    }

    if (nextIndex >= 0) {
      event.preventDefault();
      const target = FILTER_OPTIONS[nextIndex];
      tabRefs.current[nextIndex]?.focus();
      onMediaFilterChange?.(target.value);
    }
  };

  const currentOption =
    FILTER_OPTIONS.find((opt) => opt.value === mediaFilter) ?? FILTER_OPTIONS[0];

  return (
    <header className={`${styles.header} ${hideOnMobile ? styles.hideOnMobile : ''}`}>
      <div className={styles.searchPill}>
        <Search size={18} className={styles.searchIcon} aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          className={styles.input}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && onSubmit) {
              onSubmit();
            }
          }}
          placeholder={resolvedPlaceholder}
          aria-label={resolvedPlaceholder}
          spellCheck={false}
          autoComplete="off"
        />
        {value.length > 0 && (
          <button
            type="button"
            className={styles.clearButton}
            onClick={handleClear}
            aria-label="Clear search"
          >
            <X size={16} strokeWidth={2.2} aria-hidden="true" />
          </button>
        )}

        {onMediaFilterChange && (
          <>
            <div
              className={styles.segmentedControl}
              role="tablist"
              aria-label="Filter by media type"
            >
              {FILTER_OPTIONS.map((option, idx) => {
                const isActive = mediaFilter === option.value;
                const count = mediaCounts?.[option.value];
                return (
                  <button
                    key={option.value}
                    ref={(el) => {
                      tabRefs.current[idx] = el;
                    }}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    tabIndex={isActive ? 0 : -1}
                    className={`${styles.segmentButton} ${isActive ? styles.segmentActive : ''}`}
                    onClick={() => handleSelectFilter(option.value)}
                    onKeyDown={(e) => handleTabKeyDown(e, idx)}
                  >
                    <span>{option.label}</span>
                    {typeof count === 'number' && (
                      <span className={styles.segmentCount}>
                        {count.toLocaleString()}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className={styles.dropdownWrapper}>
              <button
                ref={dropdownButtonRef}
                type="button"
                className={styles.dropdownButton}
                onClick={() => setMenuOpen((prev) => !prev)}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                aria-label={`Filter media type: ${currentOption.label}`}
              >
                <span>{currentOption.label}</span>
                <ChevronDown size={14} strokeWidth={2.2} aria-hidden="true" />
              </button>

              {menuOpen && (
                <div
                  ref={dropdownRef}
                  role="menu"
                  aria-label="Media type filter"
                  className={styles.dropdownMenu}
                >
                  {FILTER_OPTIONS.map((option) => {
                    const isActive = mediaFilter === option.value;
                    const count = mediaCounts?.[option.value];
                    return (
                      <button
                        key={option.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isActive}
                        className={`${styles.dropdownItem} ${isActive ? styles.dropdownItemActive : ''}`}
                        onClick={() => handleSelectFilter(option.value)}
                      >
                        <span>{option.label}</span>
                        {typeof count === 'number' && (
                          <span className={styles.dropdownCount}>
                            {count.toLocaleString()}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {activeFolderFilter !== null && (
        <div className={styles.folderChip}>
          <Folder size={14} strokeWidth={2} aria-hidden="true" />
          <span className={styles.folderChipLabel} title={activeFolderFilter}>
            {activeFolderFilter}
          </span>
          <button
            type="button"
            className={styles.folderChipClear}
            onClick={onClearFolderFilter}
            aria-label={`Clear folder filter: ${activeFolderFilter}`}
          >
            <X size={14} strokeWidth={2.2} aria-hidden="true" />
          </button>
        </div>
      )}
    </header>
  );
}
