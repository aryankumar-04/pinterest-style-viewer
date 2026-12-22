export const DEFAULT_SEARCH_HELPER_URL = 'http://127.0.0.1:8765';

export const SEARCH_HELPER_URL_STORAGE_KEY = 'mosaic-search-helper-url';

export const SEARCH_DEBOUNCE_MS = 300;
export const SUGGEST_DEBOUNCE_MS = 100;
export const SUGGEST_CACHE_MAX_ENTRIES = 50;
export const SUGGEST_MAX_LIMIT = 10;
export const SEARCH_PAGE_SIZE = 60;
export const RELATED_PAGE_SIZE = 40;
export const RELATED_CACHE_MAX_PAGES = 20;
export const HELPER_HEALTH_TIMEOUT_MS = 2000;
export const HELPER_SUGGEST_TIMEOUT_MS = 2500;
export const HELPER_FIRST_SEARCH_TIMEOUT_MS = 20000;
export const HELPER_SEARCH_TIMEOUT_MS = 8000;
export const HELPER_POLL_OFF_INTERVAL_MS = 15000;
export const HELPER_POLL_INDEXING_INTERVAL_MS = 1000;
export const BASIC_SEARCH_CHUNK_SIZE = 50;

export function normalizeHelperUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function readStoredHelperUrl(): string {
  if (typeof localStorage === 'undefined') {
    return DEFAULT_SEARCH_HELPER_URL;
  }
  try {
    const stored = localStorage.getItem(SEARCH_HELPER_URL_STORAGE_KEY);
    if (stored) {
      const normalized = normalizeHelperUrl(stored);
      if (normalized) {
        return normalized;
      }
    }
  } catch {
    // Ignore storage access errors
  }
  return DEFAULT_SEARCH_HELPER_URL;
}

export function saveStoredHelperUrl(url: string): string {
  const normalized = normalizeHelperUrl(url) ?? DEFAULT_SEARCH_HELPER_URL;
  if (typeof localStorage !== 'undefined') {
    try {
      if (normalized === DEFAULT_SEARCH_HELPER_URL) {
        localStorage.removeItem(SEARCH_HELPER_URL_STORAGE_KEY);
      } else {
        localStorage.setItem(SEARCH_HELPER_URL_STORAGE_KEY, normalized);
      }
    } catch {
      // Ignore storage access errors
    }
  }
  return normalized;
}
