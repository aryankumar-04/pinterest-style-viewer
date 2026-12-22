const RECENT_SEARCHES_KEY = 'mosaic-recent-searches';
const MAX_RECENT_SEARCHES = 10;

function normalizeKey(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function readRecentSearches(): string[] {
  if (typeof localStorage === 'undefined') {
    return [];
  }
  try {
    const raw = localStorage.getItem(RECENT_SEARCHES_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const entry of parsed) {
      if (typeof entry !== 'string') continue;
      const cleaned = entry.trim().replace(/\s+/g, ' ');
      if (cleaned.length < 2) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(cleaned);
      if (out.length >= MAX_RECENT_SEARCHES) break;
    }
    return out;
  } catch {
    return [];
  }
}

function writeRecentSearches(items: string[]): void {
  if (typeof localStorage === 'undefined') {
    return;
  }
  try {
    localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(items.slice(0, MAX_RECENT_SEARCHES)));
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

export function addRecentSearch(rawQuery: string): string[] {
  const cleaned = rawQuery.trim().replace(/\s+/g, ' ');
  if (cleaned.length < 2) {
    return readRecentSearches();
  }
  const key = normalizeKey(cleaned);
  const current = readRecentSearches().filter((item) => normalizeKey(item) !== key);
  const next = [cleaned, ...current].slice(0, MAX_RECENT_SEARCHES);
  writeRecentSearches(next);
  return next;
}

export function removeRecentSearch(target: string): string[] {
  const key = normalizeKey(target);
  const next = readRecentSearches().filter((item) => normalizeKey(item) !== key);
  writeRecentSearches(next);
  return next;
}

export function clearRecentSearches(): string[] {
  writeRecentSearches([]);
  return [];
}
