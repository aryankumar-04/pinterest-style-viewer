import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Clock,
  Folder,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import {
  SUGGEST_CACHE_MAX_ENTRIES,
  SUGGEST_DEBOUNCE_MS,
  SUGGEST_MAX_LIMIT,
} from '../config/searchConfig';
import { ensureBasicSearchIndex } from '../services/basicSearch';
import { queryBasicSuggestions } from '../services/basicSuggestions';
import {
  addRecentSearch,
  clearRecentSearches,
  readRecentSearches,
  removeRecentSearch,
} from '../services/recentSearches';
import { queryHelperSuggest } from '../services/searchHelper';
import type { MediaFilter } from '../types/mosaic';
import type { BasicMetaProgress, SearchSuggestion } from '../types/search';
import styles from './SearchBar.module.css';

export interface MediaFilterCounts {
  all: number;
  image: number;
  video: number;
}

export interface SearchBarProps {
  value: string;
  onChange: (val: string) => void;
  onClear?: () => void;
  activeFolderFilter: string | null;
  onClearFolderFilter: () => void;
  mediaFilter?: MediaFilter;
  onMediaFilterChange?: (filter: MediaFilter) => void;
  mediaCounts?: MediaFilterCounts;
  totalCount?: number;
  placeholder?: string;
  onSubmit?: (submittedQuery?: string) => void;
  hideOnMobile?: boolean;
  basicProgress?: BasicMetaProgress | null;
  missingFromFolderCount?: number;
  usedBasicSearch?: boolean;
  onOpenSettings?: () => void;
  helperUrl?: string;
  helperOnline?: boolean;
  folderIds?: string[];
  recentSaveNonce?: number;
  cacheVersion?: number;
}

interface DropdownRow {
  key: string;
  text: string;
  kind: 'recent' | 'library' | 'visual' | 'fuzzy';
  count: number;
}

const FILTER_OPTIONS: { value: MediaFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'image', label: 'Photos' },
  { value: 'video', label: 'Videos' },
];

const MOBILE_BREAKPOINT_PX = 640;
const PANEL_CLOSE_MS = 140;
const MAX_MATCHING_RECENTS = 3;

function useIsMobile(maxWidthPx = MOBILE_BREAKPOINT_PX): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia(`(max-width: ${maxWidthPx}px)`).matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia(`(max-width: ${maxWidthPx}px)`);
    const handleChange = (event: MediaQueryListEvent) => {
      setIsMobile(event.matches);
    };
    setIsMobile(mq.matches);
    mq.addEventListener('change', handleChange);
    return () => mq.removeEventListener('change', handleChange);
  }, [maxWidthPx]);

  return isMobile;
}

/**
 * Split suggestion text into regular (matched typed prefix) and bold (completion) segments.
 * Uses pure index slicing — never dangerouslySetInnerHTML or unescaped regex.
 */
function splitHighlightSegments(
  suggestionText: string,
  typedQuery: string,
): { prefix: string; match: string; suffix: string } {
  const query = typedQuery.trim();
  if (!query) {
    return { prefix: '', match: suggestionText, suffix: '' };
  }
  const lowerText = suggestionText.toLowerCase();
  const lowerQuery = query.toLowerCase();

  // Prefer whole-phrase prefix match
  if (lowerText.startsWith(lowerQuery)) {
    return {
      prefix: '',
      match: suggestionText.slice(0, query.length),
      suffix: suggestionText.slice(query.length),
    };
  }

  // Otherwise match at a word boundary (e.g. "val" inside "golden valley")
  const wordIdx = lowerText.indexOf(` ${lowerQuery}`);
  if (wordIdx >= 0) {
    const start = wordIdx + 1;
    const end = start + query.length;
    return {
      prefix: suggestionText.slice(0, start),
      match: suggestionText.slice(start, end),
      suffix: suggestionText.slice(end),
    };
  }

  // Fallback for fuzzy matches: show full text in bold completion style
  return { prefix: '', match: '', suffix: suggestionText };
}

function getCacheEntry(
  cache: Map<string, SearchSuggestion[]>,
  key: string,
): SearchSuggestion[] | undefined {
  const hit = cache.get(key);
  if (hit !== undefined) {
    // Refresh insertion order for LRU eviction
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit;
}

function setCacheEntry(
  cache: Map<string, SearchSuggestion[]>,
  key: string,
  value: SearchSuggestion[],
): void {
  if (cache.has(key)) {
    cache.delete(key);
  }
  cache.set(key, value);
  while (cache.size > SUGGEST_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

export function SearchBar({
  value,
  onChange,
  onClear,
  activeFolderFilter,
  onClearFolderFilter,
  mediaFilter = 'all',
  onMediaFilterChange,
  mediaCounts,
  totalCount,
  placeholder,
  onSubmit,
  hideOnMobile = false,
  basicProgress,
  missingFromFolderCount = 0,
  usedBasicSearch = false,
  onOpenSettings,
  helperUrl,
  helperOnline = false,
  folderIds,
  recentSaveNonce = 0,
  cacheVersion = 0,
}: SearchBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const pillRef = useRef<HTMLDivElement>(null);
  const suggestWrapRef = useRef<HTMLDivElement>(null);
  const listboxRef = useRef<HTMLDivElement>(null);
  const filterButtonRef = useRef<HTMLButtonElement>(null);
  const filterWrapRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const suggestCacheRef = useRef<Map<string, SearchSuggestion[]>>(new Map());
  const suggestAbortRef = useRef<AbortController | null>(null);
  const suggestTimerRef = useRef<number | null>(null);
  const suggestReqSeqRef = useRef<number>(0);
  const closeAnimTimerRef = useRef<number | null>(null);
  const lastHelperUrlRef = useRef<string | undefined>(helperUrl);

  const sheetTitleId = useId();
  const menuId = useId();
  const listboxId = useId();
  const liveRegionId = useId();
  const isMobile = useIsMobile();

  const [menuOpen, setMenuOpen] = useState(false);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestRendered, setSuggestRendered] = useState(false);
  const [suggestClosing, setSuggestClosing] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [remoteSuggestions, setRemoteSuggestions] = useState<SearchSuggestion[]>([]);
  const [recentSearches, setRecentSearches] = useState<string[]>(() => readRecentSearches());
  const [mobilePanelStyle, setMobilePanelStyle] = useState<{
    top: number;
    maxHeight: number;
  } | null>(null);
  const [basicWarmAttempted, setBasicWarmAttempted] = useState(false);

  // Sync recent searches when parent explicitly triggers a save (e.g. clicking "Did you mean").
  useEffect(() => {
    if (recentSaveNonce > 0) {
      setRecentSearches(readRecentSearches());
    }
  }, [recentSaveNonce]);

  // Clear suggestion prefix cache if helper URL changes or helper index syncs.
  useEffect(() => {
    if (lastHelperUrlRef.current !== helperUrl) {
      lastHelperUrlRef.current = helperUrl;
      suggestCacheRef.current.clear();
    }
  }, [helperUrl]);

  useEffect(() => {
    if (cacheVersion > 0) {
      suggestCacheRef.current.clear();
    }
  }, [cacheVersion]);

  // Animate panel close cleanly (~140ms) without breaking reduced-motion.
  const openSuggestPanel = useCallback(() => {
    if (closeAnimTimerRef.current !== null) {
      window.clearTimeout(closeAnimTimerRef.current);
      closeAnimTimerRef.current = null;
    }
    setSuggestClosing(false);
    setSuggestRendered(true);
    setSuggestOpen(true);
  }, []);

  const closeSuggestPanel = useCallback((resetPreview = true) => {
    setSuggestOpen(false);
    setActiveIndex(-1);
    if (resetPreview) {
      setPreviewText(null);
    }
    if (closeAnimTimerRef.current !== null) {
      window.clearTimeout(closeAnimTimerRef.current);
    }
    const prefersReduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReduced) {
      setSuggestClosing(false);
      setSuggestRendered(false);
      return;
    }
    setSuggestClosing(true);
    closeAnimTimerRef.current = window.setTimeout(() => {
      closeAnimTimerRef.current = null;
      setSuggestClosing(false);
      setSuggestRendered(false);
    }, PANEL_CLOSE_MS);
  }, []);

  const closeMenu = useCallback((restoreFocus: boolean) => {
    setMenuOpen(false);
    if (restoreFocus) {
      window.requestAnimationFrame(() => {
        filterButtonRef.current?.focus();
      });
    }
  }, []);

  // Build visible suggestion rows (recents when empty; matching recents + library/visual/fuzzy when typing).
  const typedText = value;
  const trimmedTyped = typedText.trim();
  const isShowingEmptyRecents = trimmedTyped.length === 0;

  const rows: DropdownRow[] = useMemo(() => {
    if (isShowingEmptyRecents) {
      return recentSearches.slice(0, SUGGEST_MAX_LIMIT).map((text) => ({
        key: `recent:${text.toLowerCase()}`,
        text,
        kind: 'recent',
        count: 0,
      }));
    }

    const lowerQ = trimmedTyped.toLowerCase();
    const out: DropdownRow[] = [];
    const seen = new Set<string>();

    // Up to 3 matching recent searches appear first
    let recentCount = 0;
    for (const r of recentSearches) {
      const lr = r.toLowerCase();
      if (lr.startsWith(lowerQ) || lr.includes(` ${lowerQ}`)) {
        if (!seen.has(lr)) {
          seen.add(lr);
          out.push({ key: `recent:${lr}`, text: r, kind: 'recent', count: 0 });
          recentCount += 1;
          if (recentCount >= MAX_MATCHING_RECENTS) break;
        }
      }
    }

    for (const s of remoteSuggestions) {
      const ls = s.text.trim().toLowerCase();
      if (!ls || seen.has(ls)) continue;
      seen.add(ls);
      out.push({
        key: `${s.type}:${ls}`,
        text: s.text,
        kind: s.type,
        count: s.count,
      });
      if (out.length >= SUGGEST_MAX_LIMIT) break;
    }

    return out;
  }, [isShowingEmptyRecents, recentSearches, remoteSuggestions, trimmedTyped]);

  // Keep activeIndex in bounds when rows change.
  useEffect(() => {
    if (activeIndex >= rows.length) {
      setActiveIndex(-1);
      setPreviewText(null);
    }
  }, [activeIndex, rows.length]);

  // Fetch suggestions (debounced ~100ms, cancelled via AbortController, cached 50 prefixes).
  useEffect(() => {
    if (!suggestOpen) {
      return;
    }
    if (suggestTimerRef.current !== null) {
      window.clearTimeout(suggestTimerRef.current);
      suggestTimerRef.current = null;
    }

    if (!trimmedTyped) {
      suggestAbortRef.current?.abort();
      setRemoteSuggestions([]);
      return;
    }

    const modeKey = helperOnline && helperUrl ? 'smart' : 'basic';
    const cacheKey = `${modeKey}:${trimmedTyped.toLowerCase()}`;
    const cached = getCacheEntry(suggestCacheRef.current, cacheKey);
    if (cached !== undefined) {
      setRemoteSuggestions(cached);
      return;
    }

    const reqSeq = ++suggestReqSeqRef.current;

    suggestTimerRef.current = window.setTimeout(() => {
      suggestTimerRef.current = null;
      suggestAbortRef.current?.abort();

      if (helperOnline && helperUrl) {
        const controller = new AbortController();
        suggestAbortRef.current = controller;

        queryHelperSuggest(helperUrl, trimmedTyped, SUGGEST_MAX_LIMIT, controller.signal)
          .then((res) => {
            if (controller.signal.aborted || reqSeq !== suggestReqSeqRef.current) {
              return;
            }
            setCacheEntry(suggestCacheRef.current, cacheKey, res.suggestions);
            setRemoteSuggestions(res.suggestions);
          })
          .catch(() => {
            if (controller.signal.aborted || reqSeq !== suggestReqSeqRef.current) {
              return;
            }
            // Fall back cleanly to whatever Basic library suggestions are already cached
            const fallback = queryBasicSuggestions(trimmedTyped, SUGGEST_MAX_LIMIT);
            setRemoteSuggestions(fallback);
          });
      } else {
        // Basic mode: show whatever is ready immediately, and warm cache lazily if not yet read.
        const ready = queryBasicSuggestions(trimmedTyped, SUGGEST_MAX_LIMIT);
        setRemoteSuggestions(ready);
        if (ready.length > 0) {
          setCacheEntry(suggestCacheRef.current, cacheKey, ready);
        }
        if (!basicWarmAttempted && folderIds && folderIds.length > 0) {
          setBasicWarmAttempted(true);
          const controller = new AbortController();
          suggestAbortRef.current = controller;
          void ensureBasicSearchIndex(folderIds, undefined, controller.signal).then(() => {
            if (controller.signal.aborted || reqSeq !== suggestReqSeqRef.current) {
              return;
            }
            const refreshed = queryBasicSuggestions(trimmedTyped, SUGGEST_MAX_LIMIT);
            setCacheEntry(suggestCacheRef.current, cacheKey, refreshed);
            setRemoteSuggestions(refreshed);
          });
        }
      }
    }, SUGGEST_DEBOUNCE_MS);

    return () => {
      if (suggestTimerRef.current !== null) {
        window.clearTimeout(suggestTimerRef.current);
        suggestTimerRef.current = null;
      }
    };
  }, [basicWarmAttempted, folderIds, helperOnline, helperUrl, suggestOpen, trimmedTyped]);

  // Mobile visualViewport positioning so the on-screen keyboard never covers the list.
  useEffect(() => {
    if (!suggestRendered || !isMobile) {
      setMobilePanelStyle(null);
      return;
    }

    const updatePosition = () => {
      const pillRect = pillRef.current?.getBoundingClientRect();
      const vv = window.visualViewport;
      const visibleHeight = vv ? vv.height : window.innerHeight;
      const visibleTop = vv ? vv.offsetTop : 0;
      const pillBottom = pillRect ? pillRect.bottom : 64;
      const top = Math.max(8, Math.round(pillBottom + 6));
      const available = Math.max(120, Math.round(visibleTop + visibleHeight - top - 12));
      setMobilePanelStyle({ top, maxHeight: available });
    };

    updatePosition();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', updatePosition);
    vv?.addEventListener('scroll', updatePosition);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, { passive: true });
    return () => {
      vv?.removeEventListener('resize', updatePosition);
      vv?.removeEventListener('scroll', updatePosition);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition);
    };
  }, [isMobile, suggestRendered]);

  // Close suggestions on outside pointerdown.
  useEffect(() => {
    if (!suggestOpen) return;
    const handleOutside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        suggestWrapRef.current?.contains(target) ||
        listboxRef.current?.contains(target)
      ) {
        return;
      }
      closeSuggestPanel(true);
    };
    document.addEventListener('pointerdown', handleOutside);
    return () => document.removeEventListener('pointerdown', handleOutside);
  }, [closeSuggestPanel, suggestOpen]);

  // Cleanup timers and aborts on unmount.
  useEffect(() => {
    return () => {
      suggestAbortRef.current?.abort();
      if (suggestTimerRef.current !== null) {
        window.clearTimeout(suggestTimerRef.current);
      }
      if (closeAnimTimerRef.current !== null) {
        window.clearTimeout(closeAnimTimerRef.current);
      }
    };
  }, []);

  // Scroll the active row into view when using keyboard navigation.
  useEffect(() => {
    if (!suggestOpen || activeIndex < 0 || !listboxRef.current) return;
    const optionEl = listboxRef.current.querySelector<HTMLElement>(
      `[data-row-index="${activeIndex}"]`,
    );
    optionEl?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, suggestOpen]);

  // Focus the currently selected filter option when filter menu opens.
  useEffect(() => {
    if (!menuOpen) return;
    const selectedIndex = Math.max(
      0,
      FILTER_OPTIONS.findIndex((opt) => opt.value === mediaFilter),
    );
    const rafId = window.requestAnimationFrame(() => {
      optionRefs.current[selectedIndex]?.focus();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [menuOpen, mediaFilter]);

  // Lock page scroll while mobile filter bottom sheet is open.
  useEffect(() => {
    if (!menuOpen || !isMobile) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [menuOpen, isMobile]);

  // Close filter menu on outside click or Escape.
  useEffect(() => {
    if (!menuOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        menuRef.current?.contains(target) ||
        filterButtonRef.current?.contains(target) ||
        (!isMobile && filterWrapRef.current?.contains(target))
      ) {
        return;
      }
      closeMenu(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [closeMenu, menuOpen, isMobile]);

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

  const commitSelection = useCallback(
    (selectedText: string) => {
      const cleaned = selectedText.trim();
      setPreviewText(null);
      setActiveIndex(-1);
      if (cleaned.length >= 2) {
        setRecentSearches(addRecentSearch(cleaned));
      }
      closeSuggestPanel(true);
      if (onSubmit) {
        onSubmit(cleaned);
      } else {
        onChange(cleaned);
      }
    },
    [closeSuggestPanel, onChange, onSubmit],
  );

  const handleRemoveRecent = useCallback((targetText: string) => {
    setRecentSearches(removeRecentSearch(targetText));
    setActiveIndex(-1);
    setPreviewText(null);
  }, []);

  const handleClearAllRecents = useCallback(() => {
    setRecentSearches(clearRecentSearches());
    setActiveIndex(-1);
    setPreviewText(null);
    inputRef.current?.focus();
  }, []);

  const handleClear = () => {
    setPreviewText(null);
    setActiveIndex(-1);
    setRemoteSuggestions([]);
    if (onClear) {
      onClear();
    } else {
      onChange('');
    }
    inputRef.current?.focus();
    openSuggestPanel();
  };

  const handleSelectFilter = (next: MediaFilter) => {
    onMediaFilterChange?.(next);
    closeMenu(true);
  };

  const handleToggleFilterMenu = () => {
    setMenuOpen((prev) => {
      const next = !prev;
      if (next) {
        closeSuggestPanel(true);
      }
      return next;
    });
  };

  const handleFilterButtonKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!menuOpen) {
        closeSuggestPanel(true);
        setMenuOpen(true);
      }
    }
  };

  const handleOptionKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    let nextIndex = -1;
    if (event.key === 'ArrowDown') {
      nextIndex = (index + 1) % FILTER_OPTIONS.length;
    } else if (event.key === 'ArrowUp') {
      nextIndex = (index - 1 + FILTER_OPTIONS.length) % FILTER_OPTIONS.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = FILTER_OPTIONS.length - 1;
    } else if (event.key === 'Tab') {
      setMenuOpen(false);
      return;
    }

    if (nextIndex >= 0) {
      event.preventDefault();
      optionRefs.current[nextIndex]?.focus();
    }
  };

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    // Never react while an IME composition is active
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }

    // Shift+Delete removes the active recent search
    if (event.key === 'Delete' && event.shiftKey && suggestOpen && activeIndex >= 0) {
      const targetRow = rows[activeIndex];
      if (targetRow && targetRow.kind === 'recent') {
        event.preventDefault();
        handleRemoveRecent(targetRow.text);
      }
      return;
    }

    if (event.key === 'ArrowDown') {
      if (!suggestOpen) {
        event.preventDefault();
        if (menuOpen) setMenuOpen(false);
        openSuggestPanel();
        return;
      }
      if (rows.length > 0) {
        event.preventDefault();
        const nextIdx = activeIndex < 0 ? 0 : (activeIndex + 1) % rows.length;
        setActiveIndex(nextIdx);
        setPreviewText(rows[nextIdx].text);
      }
      return;
    }

    if (event.key === 'ArrowUp') {
      if (!suggestOpen || rows.length === 0) {
        return;
      }
      event.preventDefault();
      const nextIdx = activeIndex <= 0 ? rows.length - 1 : activeIndex - 1;
      setActiveIndex(nextIdx);
      setPreviewText(rows[nextIdx].text);
      return;
    }

    if (event.key === 'Escape') {
      if (suggestOpen) {
        event.preventDefault();
        if (previewText !== null || activeIndex >= 0) {
          // First Escape restores what the user typed
          setPreviewText(null);
          setActiveIndex(-1);
        } else {
          // Second Escape (or first when not previewing) closes panel
          closeSuggestPanel(true);
        }
      }
      return;
    }

    if (event.key === 'Tab') {
      if (suggestOpen) {
        closeSuggestPanel(true);
      }
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      if (suggestOpen && activeIndex >= 0 && rows[activeIndex]) {
        commitSelection(rows[activeIndex].text);
      } else {
        const finalText = value;
        if (finalText.trim().length >= 2) {
          setRecentSearches(addRecentSearch(finalText));
        }
        closeSuggestPanel(true);
        if (onSubmit) {
          onSubmit(finalText);
        }
      }
    }
    // Home / End stay untouched as normal text-cursor keys
  };

  const currentOption =
    FILTER_OPTIONS.find((opt) => opt.value === mediaFilter) ?? FILTER_OPTIONS[0];
  const isFiltered = mediaFilter !== 'all';

  const showBasicProgress = Boolean(basicProgress?.active && basicProgress.total > 0);
  const showMissingNotice = missingFromFolderCount > 0;
  const showSubRow =
    showBasicProgress ||
    showMissingNotice ||
    usedBasicSearch;

  const displayInputValue = previewText ?? value;
  const showPanel = suggestRendered && rows.length > 0;
  const activeOptionId =
    suggestOpen && activeIndex >= 0 && rows[activeIndex]
      ? `${listboxId}-opt-${activeIndex}`
      : undefined;

  const liveMessage = !suggestOpen
    ? ''
    : isShowingEmptyRecents
      ? rows.length === 0
        ? ''
        : `${rows.length} recent ${rows.length === 1 ? 'search' : 'searches'}`
      : rows.length === 0
        ? 'No suggestions'
        : `${rows.length} ${rows.length === 1 ? 'suggestion' : 'suggestions'}`;

  const renderMenuOptions = () =>
    FILTER_OPTIONS.map((option, idx) => {
      const isActive = mediaFilter === option.value;
      const count = mediaCounts?.[option.value];
      return (
        <button
          key={option.value}
          ref={(el) => {
            optionRefs.current[idx] = el;
          }}
          type="button"
          role="menuitemradio"
          aria-checked={isActive}
          className={`${styles.menuItem} ${isActive ? styles.menuItemActive : ''}`}
          onClick={() => handleSelectFilter(option.value)}
          onKeyDown={(e) => handleOptionKeyDown(e, idx)}
        >
          <span className={styles.menuItemLeft}>
            <span className={styles.checkSlot} aria-hidden="true">
              {isActive && <Check size={15} strokeWidth={2.4} />}
            </span>
            <span className={styles.menuItemLabel}>{option.label}</span>
          </span>
          {typeof count === 'number' && (
            <span className={styles.menuItemCount}>{count.toLocaleString()}</span>
          )}
        </button>
      );
    });

  return (
    <header
      className={`${styles.header} ${showSubRow ? styles.headerWithNotices : ''} ${
        hideOnMobile ? styles.hideOnMobile : ''
      }`}
    >
      <div className={styles.topRow}>
        <div ref={suggestWrapRef} className={styles.searchComboWrap}>
          <div ref={pillRef} className={styles.searchPill}>
            <Search size={18} className={styles.searchIcon} aria-hidden="true" />
            <input
              ref={inputRef}
              type="search"
              role="combobox"
              aria-expanded={showPanel}
              aria-controls={listboxId}
              aria-autocomplete="list"
              aria-activedescendant={activeOptionId}
              className={styles.input}
              value={displayInputValue}
              onFocus={() => {
                if (menuOpen) setMenuOpen(false);
                openSuggestPanel();
              }}
              onChange={(e) => {
                const next = e.target.value;
                setPreviewText(null);
                setActiveIndex(-1);
                if (!suggestOpen) {
                  openSuggestPanel();
                }
                onChange(next);
              }}
              onKeyDown={handleInputKeyDown}
              placeholder={resolvedPlaceholder}
              aria-label={resolvedPlaceholder}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="search"
            />
            {displayInputValue.length > 0 && (
              <button
                type="button"
                className={styles.clearButton}
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleClear}
                aria-label="Clear search"
              >
                <X size={16} strokeWidth={2.2} aria-hidden="true" />
              </button>
            )}

            {onMediaFilterChange && (
              <div ref={filterWrapRef} className={styles.filterWrapper}>
                <button
                  ref={filterButtonRef}
                  type="button"
                  className={`${styles.filterButton} ${
                    menuOpen ? styles.filterButtonOpen : ''
                  } ${isFiltered ? styles.filterButtonActive : ''}`}
                  onClick={handleToggleFilterMenu}
                  onKeyDown={handleFilterButtonKeyDown}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  aria-controls={menuOpen ? menuId : undefined}
                  aria-label={`Filter media type: ${currentOption.label}`}
                >
                  <span className={styles.filterIconWrap} aria-hidden="true">
                    <SlidersHorizontal size={15} strokeWidth={2} />
                    {isFiltered && <span className={styles.mobileDot} />}
                  </span>
                  <span className={styles.filterLabel}>{currentOption.label}</span>
                  <ChevronDown
                    size={14}
                    strokeWidth={2.2}
                    className={`${styles.chevron} ${menuOpen ? styles.chevronOpen : ''}`}
                    aria-hidden="true"
                  />
                </button>

                {menuOpen && !isMobile && (
                  <div
                    ref={menuRef}
                    id={menuId}
                    role="menu"
                    aria-label="Filter by media type"
                    className={styles.dropdownMenu}
                  >
                    {renderMenuOptions()}
                  </div>
                )}
              </div>
            )}
          </div>

          <div
            id={liveRegionId}
            className={styles.srOnly}
            aria-live="polite"
            aria-atomic="true"
          >
            {liveMessage}
          </div>

          {showPanel && (
            <div
              ref={listboxRef}
              id={listboxId}
              role="listbox"
              aria-label={isShowingEmptyRecents ? 'Recent searches' : 'Search suggestions'}
              className={`${styles.suggestPanel} ${
                suggestClosing ? styles.suggestPanelClosing : styles.suggestPanelOpen
              }`}
              style={
                isMobile && mobilePanelStyle
                  ? {
                      top: `${mobilePanelStyle.top}px`,
                      maxHeight: `${mobilePanelStyle.maxHeight}px`,
                    }
                  : undefined
              }
            >
              {isShowingEmptyRecents && (
                <div className={styles.recentHeader}>
                  <span className={styles.recentHeaderTitle}>Recent searches</span>
                  <button
                    type="button"
                    className={styles.clearAllButton}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={handleClearAllRecents}
                  >
                    Clear all
                  </button>
                </div>
              )}

              <div className={styles.suggestList}>
                {rows.map((row, idx) => {
                  const isActive = idx === activeIndex;
                  const optionId = `${listboxId}-opt-${idx}`;
                  const isRecent = row.kind === 'recent';
                  const segments = isShowingEmptyRecents
                    ? null
                    : splitHighlightSegments(row.text, trimmedTyped);

                  return (
                    <div
                      key={row.key}
                      id={optionId}
                      data-row-index={idx}
                      role="option"
                      aria-selected={isActive}
                      className={`${styles.suggestRow} ${
                        isActive ? styles.suggestRowActive : ''
                      }`}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onPointerDown={(e) => {
                        // Prevent input blur before click finishes
                        if ((e.target as HTMLElement)?.closest('[data-remove-recent="true"]')) {
                          e.preventDefault();
                          return;
                        }
                        e.preventDefault();
                      }}
                      onClick={(e) => {
                        if ((e.target as HTMLElement)?.closest('[data-remove-recent="true"]')) {
                          return;
                        }
                        commitSelection(row.text);
                      }}
                    >
                      <span className={styles.suggestIcon} aria-hidden="true">
                        {isRecent ? (
                          <Clock size={18} strokeWidth={2} />
                        ) : (
                          <Search size={18} strokeWidth={2} />
                        )}
                      </span>

                      <span className={styles.suggestText}>
                        {segments ? (
                          segments.match ? (
                            <>
                              {segments.prefix && (
                                <span className={styles.suggestRest}>{segments.prefix}</span>
                              )}
                              <strong className={styles.suggestTyped}>{segments.match}</strong>
                              {segments.suffix && (
                                <span className={styles.suggestRest}>{segments.suffix}</span>
                              )}
                            </>
                          ) : (
                            <span className={styles.suggestRegular}>{segments.suffix}</span>
                          )
                        ) : (
                          <span className={styles.suggestRegular}>{row.text}</span>
                        )}
                      </span>

                      {isRecent && (
                        <button
                          type="button"
                          data-remove-recent="true"
                          className={styles.removeRecentButton}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleRemoveRecent(row.text);
                          }}
                          aria-label={`Remove recent search: ${row.text}`}
                        >
                          <X size={16} strokeWidth={2} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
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
      </div>

      {showSubRow && (
        <div className={styles.noticeRow} aria-live="polite">
          {usedBasicSearch && (
            <span className={styles.noticePill}>
              Basic search used
              {onOpenSettings && (
                <>
                  {' · '}
                  <button
                    type="button"
                    className={styles.noticeLink}
                    onClick={onOpenSettings}
                  >
                    Settings
                  </button>
                </>
              )}
            </span>
          )}
          {showBasicProgress && (
            <span className={styles.noticePill}>
              Preparing search {(basicProgress?.done ?? 0).toLocaleString()}/
              {(basicProgress?.total ?? 0).toLocaleString()}
            </span>
          )}
          {showMissingNotice && (
            <span className={styles.noticePill}>
              {missingFromFolderCount.toLocaleString()}{' '}
              {missingFromFolderCount === 1 ? 'result is' : 'results are'} not in the
              selected folder
            </span>
          )}
        </div>
      )}

      {menuOpen && isMobile && onMediaFilterChange && (
        <div
          className={styles.sheetBackdrop}
          onClick={() => closeMenu(false)}
          role="presentation"
        >
          <div
            ref={menuRef}
            id={menuId}
            role="menu"
            aria-labelledby={sheetTitleId}
            className={styles.bottomSheet}
            onClick={(event) => event.stopPropagation()}
          >
            <div className={styles.sheetHandle} aria-hidden="true" />
            <div className={styles.sheetHeader}>
              <span id={sheetTitleId} className={styles.sheetTitle}>
                Show media
              </span>
              <button
                type="button"
                className={styles.sheetClose}
                onClick={() => closeMenu(true)}
                aria-label="Close filter menu"
              >
                <X size={18} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
            <div className={styles.sheetOptions}>{renderMenuOptions()}</div>
          </div>
        </div>
      )}
    </header>
  );
}
