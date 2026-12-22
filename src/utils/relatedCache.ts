import { RELATED_CACHE_MAX_PAGES } from '../config/searchConfig';
import type { SearchMode } from '../types/search';

const STORAGE_KEY = 'mosaic-related-lru-v1';

export interface CachedRelatedPage {
  key: string;
  relPath: string;
  itemIds: string[];
  total: number;
  rawOffset: number;
  mode: SearchMode;
  scrollY: number;
  updatedAt: number;
}

/**
 * Small LRU cache (in-memory + sessionStorage) keyed by folder signature + filter + rel_path.
 * Stores item IDs rather than full objects so sessionStorage stays tiny and fast.
 */
export class RelatedPageCache {
  private readonly maxEntries: number;
  private readonly map = new Map<string, CachedRelatedPage>();

  constructor(maxEntries = RELATED_CACHE_MAX_PAGES) {
    this.maxEntries = maxEntries;
    this.hydrateFromSession();
  }

  private hydrateFromSession(): void {
    if (typeof sessionStorage === 'undefined') {
      return;
    }
    try {
      const raw = sessionStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const entry of parsed) {
        if (
          entry &&
          typeof entry === 'object' &&
          typeof (entry as CachedRelatedPage).key === 'string' &&
          typeof (entry as CachedRelatedPage).relPath === 'string' &&
          Array.isArray((entry as CachedRelatedPage).itemIds) &&
          typeof (entry as CachedRelatedPage).total === 'number' &&
          typeof (entry as CachedRelatedPage).rawOffset === 'number' &&
          ((entry as CachedRelatedPage).mode === 'smart' ||
            (entry as CachedRelatedPage).mode === 'basic')
        ) {
          const item = entry as CachedRelatedPage;
          this.map.set(item.key, {
            key: item.key,
            relPath: item.relPath,
            itemIds: item.itemIds.filter((id): id is string => typeof id === 'string'),
            total: item.total,
            rawOffset: item.rawOffset,
            mode: item.mode,
            scrollY: typeof item.scrollY === 'number' && item.scrollY >= 0 ? item.scrollY : 0,
            updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : Date.now(),
          });
        }
      }
      this.evictOverflow();
    } catch {
      // Ignore corrupt or unavailable sessionStorage
    }
  }

  private persistToSession(): void {
    if (typeof sessionStorage === 'undefined') {
      return;
    }
    try {
      const entries = Array.from(this.map.values());
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
    } catch {
      // Ignore quota or privacy-mode storage errors
    }
  }

  private evictOverflow(): void {
    while (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      this.map.delete(oldestKey);
    }
  }

  get(key: string): CachedRelatedPage | null {
    const existing = this.map.get(key);
    if (!existing) {
      return null;
    }
    // Refresh recency in insertion-ordered Map
    this.map.delete(key);
    this.map.set(key, existing);
    return existing;
  }

  set(entry: CachedRelatedPage): void {
    this.map.delete(entry.key);
    this.map.set(entry.key, { ...entry, updatedAt: Date.now() });
    this.evictOverflow();
    this.persistToSession();
  }

  updateScrollY(key: string, scrollY: number): void {
    const existing = this.map.get(key);
    if (!existing) return;
    const clamped = Math.max(0, Math.round(scrollY));
    if (Math.abs(existing.scrollY - clamped) < 1) return;
    existing.scrollY = clamped;
    existing.updatedAt = Date.now();
    this.persistToSession();
  }

  clear(): void {
    this.map.clear();
    if (typeof sessionStorage !== 'undefined') {
      try {
        sessionStorage.removeItem(STORAGE_KEY);
      } catch {
        // Ignore storage errors
      }
    }
  }
}

export function buildRelatedCacheKey(
  folderSig: string,
  mediaFilter: string,
  relPath: string,
): string {
  return `${folderSig}|${mediaFilter}|${relPath.replace(/\\/g, '/').replace(/^\.?\//, '').trim()}`;
}
