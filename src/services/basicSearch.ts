import { BASIC_SEARCH_CHUNK_SIZE } from '../config/searchConfig';
import type { ImageItem } from '../types/mosaic';
import type { BasicMetaProgress, PinSidecarMeta, SidecarFileEntry } from '../types/search';
import {
  getBasicSpellchecker,
  rebuildBasicSuggestions,
  resetBasicSuggestions,
} from './basicSuggestions';

const SEARCH_DB_NAME = 'mosaic-search-cache-db';
const SEARCH_DB_VERSION = 1;
const STORE_SIDECARS = 'sidecars';

interface CachedSidecarRecord {
  cacheKey: string;
  fileName: string;
  lastModified: number;
  meta: PinSidecarMeta | null;
}

interface NormalizedDoc {
  fields: string[];
  combined: string;
  tokens: string[];
}

function makeCacheKey(entry: SidecarFileEntry): string {
  // Keyed by folder-relative JSON file name + lastModified so only new or changed files re-read.
  return `${entry.folderId}:${entry.relativePath}|${entry.lastModified}`;
}

export function getItemSidecarBaseKey(item: ImageItem): string {
  const normalized = item.relativePath.replace(/\\/g, '/');
  const lastSlash = normalized.lastIndexOf('/');
  const lastDot = normalized.lastIndexOf('.');
  const base = lastDot > lastSlash ? normalized.slice(0, lastDot) : normalized;
  return `${item.folderId}:${base}`.toLowerCase();
}

function canonicalizeSynonyms(input: string): string {
  if (!input) return '';
  return input.replace(/\bt[\s\-]*shirts?\b/gi, (m) =>
    m.toLowerCase().endsWith('s') ? 'tshirts' : 'tshirt',
  );
}

export function normalizeSearchText(input: string): string {
  if (!input) {
    return '';
  }
  return canonicalizeSynonyms(input)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function splitIdentifierTokens(input: string): string[] {
  if (!input) return [];
  const camelSplit = input
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  const normalized = normalizeSearchText(camelSplit);
  return normalized
    .split(/[_\-./\\()\[\]{},;:!?\s]+/)
    .filter((t) => t.length >= 2 && !/^\d+$/.test(t));
}

function tokenize(normalized: string): string[] {
  if (!normalized) {
    return [];
  }
  return normalized.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 0);
}

function buildNormalizedDoc(meta: PinSidecarMeta | null): NormalizedDoc | null {
  if (!meta) {
    return null;
  }
  const fields = [
    normalizeSearchText(meta.title),
    normalizeSearchText(meta.description),
    normalizeSearchText(meta.alt_text),
    normalizeSearchText(meta.board),
    normalizeSearchText(meta.search_text),
  ].filter((f) => f.length > 0);

  if (fields.length === 0) {
    return null;
  }

  const combined = fields.join(' ');
  const tokens = tokenize(combined);
  return { fields, combined, tokens };
}

function openSearchDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(SEARCH_DB_NAME, SEARCH_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_SIDECARS)) {
          db.createObjectStore(STORE_SIDECARS, { keyPath: 'cacheKey' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readAllCachedRecords(db: IDBDatabase | null): Promise<Map<string, CachedSidecarRecord>> {
  const map = new Map<string, CachedSidecarRecord>();
  if (!db) {
    return map;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_SIDECARS, 'readonly');
      const store = tx.objectStore(STORE_SIDECARS);
      const req = store.getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? (req.result as CachedSidecarRecord[]) : [];
        for (const row of rows) {
          if (row && typeof row.cacheKey === 'string') {
            map.set(row.cacheKey, row);
          }
        }
        resolve(map);
      };
      req.onerror = () => resolve(map);
    } catch {
      resolve(map);
    }
  });
}

function writeCachedRecords(db: IDBDatabase | null, records: CachedSidecarRecord[]): Promise<void> {
  if (!db || records.length === 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_SIDECARS, 'readwrite');
      const store = tx.objectStore(STORE_SIDECARS);
      for (const record of records) {
        store.put(record);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    const ric = (
      window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      }
    ).requestIdleCallback;
    if (typeof ric === 'function') {
      ric(() => resolve(), { timeout: 50 });
    } else {
      window.setTimeout(resolve, 0);
    }
  });
}

const loadedDocsByBaseKey = new Map<string, NormalizedDoc>();
const loadedMetaByBaseKey = new Map<string, PinSidecarMeta>();
let loadedFolderSignature = '';
let inFlightLoad: Promise<void> | null = null;
let inFlightSignature = '';

export function clearBasicSearchMemoryCache(): void {
  loadedDocsByBaseKey.clear();
  loadedMetaByBaseKey.clear();
  loadedFolderSignature = '';
  resetBasicSuggestions();
}

export async function ensureBasicSearchIndex(
  folderIds: string[],
  onProgress?: (progress: BasicMetaProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  const signature = [...folderIds].sort().join('|');
  if (signature === loadedFolderSignature && loadedFolderSignature !== '') {
    return;
  }

  if (inFlightLoad && inFlightSignature === signature) {
    return inFlightLoad;
  }

  const run = (async () => {
    let db: IDBDatabase | null = null;
    try {
      const listRes = await fetch('/api/meta/list', {
        method: 'GET',
        cache: 'no-store',
        signal,
      });
      if (!listRes.ok) {
        return;
      }
      const listData = (await listRes.json()) as { files?: SidecarFileEntry[] };
      const allFiles = Array.isArray(listData.files) ? listData.files : [];
      const total = allFiles.length;

      if (total === 0) {
        loadedDocsByBaseKey.clear();
        loadedFolderSignature = signature;
        return;
      }

      db = await openSearchDb();
      const cachedMap = await readAllCachedRecords(db);

      const nextDocs = new Map<string, NormalizedDoc>();
      const nextMetas = new Map<string, PinSidecarMeta>();
      const missing: SidecarFileEntry[] = [];
      let done = 0;

      for (const entry of allFiles) {
        const key = makeCacheKey(entry);
        const cached = cachedMap.get(key);
        if (cached) {
          const baseKey = `${entry.folderId}:${entry.basePath}`.toLowerCase();
          const doc = buildNormalizedDoc(cached.meta);
          if (doc) {
            nextDocs.set(baseKey, doc);
          }
          if (cached.meta) {
            nextMetas.set(baseKey, cached.meta);
          }
          done += 1;
        } else {
          missing.push(entry);
        }
      }

      // Immediately expose whatever is already cached in IndexedDB for Basic suggestions
      if (nextMetas.size > 0) {
        loadedDocsByBaseKey.clear();
        for (const [k, v] of nextDocs.entries()) {
          loadedDocsByBaseKey.set(k, v);
        }
        loadedMetaByBaseKey.clear();
        for (const [k, v] of nextMetas.entries()) {
          loadedMetaByBaseKey.set(k, v);
        }
        rebuildBasicSuggestions(Array.from(nextMetas.values()));
      }

      if (missing.length > 0) {
        onProgress?.({ done, total, active: true });
      }

      for (let i = 0; i < missing.length; i += BASIC_SEARCH_CHUNK_SIZE) {
        if (signal?.aborted) {
          return;
        }
        const chunk = missing.slice(i, i + BASIC_SEARCH_CHUNK_SIZE);
        const ids = chunk.map((entry) => entry.id);

        try {
          const readRes = await fetch('/api/meta/read', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids }),
            cache: 'no-store',
            signal,
          });

          if (readRes.ok) {
            const readData = (await readRes.json()) as {
              items?: { id: string; lastModified: number; meta: PinSidecarMeta | null }[];
            };
            const byId = new Map<string, { lastModified: number; meta: PinSidecarMeta | null }>();
            for (const row of readData.items ?? []) {
              if (row && typeof row.id === 'string') {
                byId.set(row.id, { lastModified: row.lastModified, meta: row.meta ?? null });
              }
            }

            const toPersist: CachedSidecarRecord[] = [];
            for (const entry of chunk) {
              const readItem = byId.get(entry.id);
              const meta = readItem?.meta ?? null;
              const record: CachedSidecarRecord = {
                cacheKey: makeCacheKey(entry),
                fileName: entry.fileName,
                lastModified: entry.lastModified,
                meta,
              };
              toPersist.push(record);
              const baseKey = `${entry.folderId}:${entry.basePath}`.toLowerCase();
              const doc = buildNormalizedDoc(meta);
              if (doc) {
                nextDocs.set(baseKey, doc);
                loadedDocsByBaseKey.set(baseKey, doc);
              }
              if (meta) {
                nextMetas.set(baseKey, meta);
                loadedMetaByBaseKey.set(baseKey, meta);
              }
            }

            await writeCachedRecords(db, toPersist);
            // Incrementally expose newly loaded metadata for Basic suggestions
            if (nextMetas.size > 0) {
              rebuildBasicSuggestions(Array.from(nextMetas.values()));
            }
          }
        } catch {
          if (signal?.aborted) {
            return;
          }
          // Skip failed chunk cleanly without crashing search
        }

        done += chunk.length;
        onProgress?.({ done: Math.min(done, total), total, active: true });
        await yieldToEventLoop();
      }

      if (signal?.aborted) {
        return;
      }

      loadedDocsByBaseKey.clear();
      for (const [k, v] of nextDocs.entries()) {
        loadedDocsByBaseKey.set(k, v);
      }
      loadedMetaByBaseKey.clear();
      for (const [k, v] of nextMetas.entries()) {
        loadedMetaByBaseKey.set(k, v);
      }
      rebuildBasicSuggestions(Array.from(nextMetas.values()));
      loadedFolderSignature = signature;
    } finally {
      if (db) {
        db.close();
      }
      onProgress?.({ done: 0, total: 0, active: false });
      if (inFlightSignature === signature) {
        inFlightLoad = null;
        inFlightSignature = '';
      }
    }
  })();

  inFlightLoad = run;
  inFlightSignature = signature;
  return run;
}

interface ScoredMatch {
  item: ImageItem;
  tier: number;
  exactPhrase: boolean;
  exactWords: number;
  titleHits: number;
}

export function runBasicTextSearch(items: ImageItem[], rawQuery: string): ImageItem[] {
  const normalizedQuery = normalizeSearchText(rawQuery);
  if (!normalizedQuery) {
    return items;
  }

  const queryWords = tokenize(normalizedQuery);
  if (queryWords.length === 0) {
    return [];
  }

  const matches: ScoredMatch[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const baseKey = getItemSidecarBaseKey(item);
    const doc = loadedDocsByBaseKey.get(baseKey);

    if (doc) {
      let allMatched = true;
      let exactWords = 0;
      let titleHits = 0;
      const titleField = doc.fields[0] ?? '';

      for (const word of queryWords) {
        let wordExact = false;
        let wordPrefix = false;
        for (const token of doc.tokens) {
          if (token === word) {
            wordExact = true;
            wordPrefix = true;
            break;
          }
          if (!wordPrefix && token.startsWith(word)) {
            wordPrefix = true;
          }
        }
        if (!wordPrefix) {
          allMatched = false;
          break;
        }
        if (wordExact) {
          exactWords += 1;
        }
        if (titleField && titleField.includes(word)) {
          titleHits += 1;
        }
      }

      if (allMatched) {
        const exactPhrase =
          queryWords.length > 1
            ? doc.fields.some((field) => field.includes(normalizedQuery))
            : doc.tokens.some((token) => token === normalizedQuery);
        matches.push({
          item,
          tier: exactPhrase ? 3 : 2,
          exactPhrase,
          exactWords,
          titleHits,
        });
        continue;
      }
    } else {
      // Fallback for folders without sidecar JSON files: match split filename + folder name (ignoring pure numbers).
      const dotIdx = item.name.lastIndexOf('.');
      const stem = dotIdx > 0 ? item.name.slice(0, dotIdx) : item.name;
      const nameTokens = splitIdentifierTokens(
        `${item.libraryFolderName} ${item.folderPath} ${stem}`,
      );
      const nameText = nameTokens.join(' ');
      const allInName =
        nameTokens.length > 0 &&
        queryWords.every((w) =>
          nameTokens.some((t) => t === w || t.startsWith(w)),
        );
      if (allInName) {
        matches.push({
          item,
          tier: 1,
          exactPhrase: nameText.includes(queryWords.join(' ')),
          exactWords: queryWords.filter((w) => nameTokens.includes(w)).length,
          titleHits: 0,
        });
      }
    }
  }

  matches.sort((a, b) => {
    if (b.tier !== a.tier) return b.tier - a.tier;
    if (b.exactPhrase !== a.exactPhrase) return Number(b.exactPhrase) - Number(a.exactPhrase);
    if (b.exactWords !== a.exactWords) return b.exactWords - a.exactWords;
    if (b.titleHits !== a.titleHits) return b.titleHits - a.titleHits;
    return a.item.name.localeCompare(b.item.name);
  });

  return matches.map((m) => m.item);
}

export interface BasicSearchWithCorrectionResult {
  items: ImageItem[];
  originalQuery: string;
  correctedQuery: string | null;
  correctionApplied: boolean;
  didYouMean: string | null;
}

export function runBasicTextSearchWithCorrection(
  items: ImageItem[],
  rawQuery: string,
  correct = true,
): BasicSearchWithCorrectionResult {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return {
      items,
      originalQuery: '',
      correctedQuery: null,
      correctionApplied: false,
      didYouMean: null,
    };
  }

  const initialMatches = runBasicTextSearch(items, trimmed);
  if (initialMatches.length > 0) {
    return {
      items: initialMatches,
      originalQuery: trimmed,
      correctedQuery: null,
      correctionApplied: false,
      didYouMean: null,
    };
  }

  const suggested = getBasicSpellchecker().correctQuery(trimmed);
  if (!suggested || suggested.toLowerCase() === trimmed.toLowerCase()) {
    return {
      items: initialMatches,
      originalQuery: trimmed,
      correctedQuery: null,
      correctionApplied: false,
      didYouMean: null,
    };
  }

  if (!correct) {
    return {
      items: initialMatches,
      originalQuery: trimmed,
      correctedQuery: null,
      correctionApplied: false,
      didYouMean: suggested,
    };
  }

  const correctedMatches = runBasicTextSearch(items, suggested);
  if (correctedMatches.length > 0) {
    return {
      items: correctedMatches,
      originalQuery: trimmed,
      correctedQuery: suggested,
      correctionApplied: true,
      didYouMean: suggested,
    };
  }

  return {
    items: initialMatches,
    originalQuery: trimmed,
    correctedQuery: null,
    correctionApplied: false,
    didYouMean: suggested,
  };
}

const RELATED_STOPWORDS = new Set([
  'about', 'after', 'all', 'also', 'and', 'any', 'are', 'been', 'before', 'being',
  'between', 'both', 'but', 'can', 'com', 'could', 'credit', 'credits', 'did',
  'does', 'doing', 'done', 'each', 'even', 'every', 'for', 'from', 'get', 'got',
  'had', 'has', 'have', 'having', 'her', 'here', 'hers', 'him', 'his', 'how',
  'http', 'https', 'image', 'images', 'into', 'its', 'just', 'like', 'more',
  'most', 'new', 'not', 'now', 'off', 'one', 'only', 'other', 'our', 'out',
  'over', 'own', 'photo', 'photos', 'pic', 'pics', 'pin', 'pins', 'pinterest',
  'quick', 'save', 'saved', 'saves', 'see', 'she', 'should', 'some', 'such',
  'than', 'that', 'their', 'them', 'then', 'there', 'these', 'they', 'this',
  'those', 'through', 'too', 'under', 'very', 'via', 'video', 'videos', 'want',
  'was', 'were', 'what', 'when', 'where', 'which', 'while', 'who', 'why', 'will',
  'with', 'would', 'www', 'you', 'your', 'yours',
]);

function extractRareTokensFromDoc(doc: NormalizedDoc | undefined): string[] {
  if (!doc) {
    return [];
  }
  const unique = new Set<string>();
  for (const token of doc.tokens) {
    if (token.length >= 3 && !RELATED_STOPWORDS.has(token) && !/^\d+$/.test(token)) {
      unique.add(token);
    }
  }
  return Array.from(unique);
}

/**
 * Browser-only Basic fallback for related items using cached sidecar JSON metadata.
 * Scores candidates by shared rare-word IDF weight (no helper or embeddings needed).
 */
export function runBasicRelatedSearch(
  items: ImageItem[],
  targetItem: ImageItem,
): ImageItem[] {
  const targetDoc = loadedDocsByBaseKey.get(getItemSidecarBaseKey(targetItem));
  const targetTokens = extractRareTokensFromDoc(targetDoc);
  if (targetTokens.length === 0) {
    return [];
  }

  const df = new Map<string, number>();
  const docTokensByItemId = new Map<string, Set<string>>();
  for (const item of items) {
    const doc = loadedDocsByBaseKey.get(getItemSidecarBaseKey(item));
    const tokens = extractRareTokensFromDoc(doc);
    if (tokens.length === 0) continue;
    const set = new Set(tokens);
    docTokensByItemId.set(item.id, set);
    for (const t of set) {
      df.set(t, (df.get(t) ?? 0) + 1);
    }
  }

  const totalDocs = Math.max(1, items.length);
  const maxDf = Math.max(2, Math.floor(totalDocs * 0.5));
  const idf = new Map<string, number>();
  let srcIdfSum = 0;

  for (const t of targetTokens) {
    const freq = df.get(t) ?? 0;
    if (freq === 0 || freq > maxDf) continue;
    const weight = Math.max(0, Math.log((totalDocs + 1) / (freq + 1)));
    if (weight > 0) {
      idf.set(t, weight);
      srcIdfSum += weight;
    }
  }

  if (srcIdfSum <= 0) {
    return [];
  }

  const effSrc = Math.min(srcIdfSum, 22);
  const scored: { item: ImageItem; score: number }[] = [];

  for (const item of items) {
    if (item.id === targetItem.id) continue;
    const candTokens = docTokensByItemId.get(item.id);
    if (!candTokens) continue;

    let sharedIdf = 0;
    let candIdfSum = 0;
    for (const t of candTokens) {
      const freq = df.get(t) ?? 0;
      if (freq > 0 && freq <= maxDf) {
        candIdfSum += Math.max(0, Math.log((totalDocs + 1) / (freq + 1)));
      }
      const w = idf.get(t);
      if (w) {
        sharedIdf += w;
      }
    }

    if (sharedIdf <= 0 || candIdfSum <= 0) continue;
    const effCand = Math.min(candIdfSum, 22);
    const coverage = Math.min(1, sharedIdf / effSrc);
    const f1 = Math.min(1, (2 * sharedIdf) / (effSrc + effCand));
    const score = 0.6 * coverage + 0.4 * f1;
    if (score > 0.005) {
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.item.relativePath.localeCompare(b.item.relativePath));
  return scored.map((entry) => entry.item);
}
