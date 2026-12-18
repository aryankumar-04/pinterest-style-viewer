import { useRef } from 'react';
import { Folder, Search, X } from 'lucide-react';
import styles from './SearchBar.module.css';

export interface SearchBarProps {
  value: string;
  onChange: (val: string) => void;
  activeFolderFilter: string | null;
  onClearFolderFilter: () => void;
  totalCount?: number;
  placeholder?: string;
  onSubmit?: () => void;
  hideOnMobile?: boolean;
}

export function SearchBar({
  value,
  onChange,
  activeFolderFilter,
  onClearFolderFilter,
  totalCount,
  placeholder,
  onSubmit,
  hideOnMobile = false,
}: SearchBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  const resolvedPlaceholder =
    placeholder ??
    (typeof totalCount === 'number' && totalCount > 0
      ? `Search ${totalCount.toLocaleString()} images`
      : 'Search images or folders');

  const handleClear = () => {
    onChange('');
    inputRef.current?.focus();
  };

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
          aria-label="Search images"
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
