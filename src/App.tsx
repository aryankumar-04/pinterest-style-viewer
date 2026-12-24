import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  DEFAULT_SETTINGS,
  readLegacyBrowserData,
  type LegacyBrowserData,
} from './db/indexedDb';
import {
  HELPER_POLL_INDEXING_INTERVAL_MS,
  HELPER_POLL_OFF_INTERVAL_MS,
  RELATED_PAGE_SIZE,
  SEARCH_DEBOUNCE_MS,
  SEARCH_PAGE_SIZE,
  readStoredHelperUrl,
  saveStoredHelperUrl,
} from './config/searchConfig';
import { naturalCompare } from './fs/folderScanner';
import {
  fetchServerState,
  migrateBrowserDataToServer,
  patchServerSettings,
  pickServerFolder,
  removeServerFolder,
  scanServerFolder,
  toggleServerLike,
} from './services/apiClient';
import {
  clearBasicSearchMemoryCache,
  ensureBasicSearchIndex,
  runBasicRelatedSearch,
  runBasicTextSearchWithCorrection,
} from './services/basicSearch';
import { addRecentSearch } from './services/recentSearches';
import {
  checkHelperHealth,
  fetchDevHelperStatus,
  fetchHelperStatus,
  HelperNotFoundError,
  HelperTimeoutError,
  normalizeRelPath,
  pauseHelperIndexing,
  queryHelperRelated,
  queryHelperSearch,
  resumeHelperIndexing,
  triggerHelperScan,
} from './services/searchHelper';
import {
  acquireThumbnail,
  cancelPending,
  disposeAll,
  loadFullImageUrl,
  releaseThumbnail,
} from './services/thumbnailService';
import { buildRelatedCacheKey, RelatedPageCache } from './utils/relatedCache';
import type {
  ColumnSize,
  FolderPermissionState,
  FolderSummary,
  ImageItem,
  LibraryFolderEntry,
  MediaFilter,
  MosaicSettings,
  NavTab,
  ServerState,
  SortOrder,
  ThemeMode,
  ToastMessage,
} from './types/mosaic';
import type {
  BasicMetaProgress,
  HelperDevStatus,
  IndexingProgressBarState,
  SearchHelperHealth,
  SearchHelperStatus,
  SearchMode,
} from './types/search';
import { isVideoItem, pauseActiveVideo } from './utils/media';
import { useGridPreview } from './context/GridPreviewContext';
import { BottomNav } from './components/BottomNav';
import { ConfirmDialog } from './components/ConfirmDialog';
import { EmptyState } from './components/EmptyState';
import { ExpandedView } from './components/ExpandedView';
import { FoldersView } from './components/FoldersView';
import { LeftRail } from './components/LeftRail';
import { MasonryGrid } from './components/MasonryGrid';
import { SearchBar } from './components/SearchBar';
import { SettingsView, type SettingsTab } from './components/SettingsView';
import { Toast } from './components/Toast';
import { TopIndexProgressBar } from './components/TopIndexProgressBar';
import styles from './App.module.css';

type PageCollectionScope =
  | { kind: 'home'; folderFilterId: string | null; searchQuery: string; correct?: boolean }
  | { kind: 'liked'; searchQuery: string; correct?: boolean };

interface PageSnapshot {
  mosaicHistory: true;
  pageId: string;
  type: 'feed' | 'image';
  tab: NavTab;
  imageId: string | null;
  folderId?: string | null;
  relPath?: string | null;
  sortOrder: SortOrder;
  randomSeed: number;
  scope: PageCollectionScope;
  scrollY: number;
  loadedCount: number;
  initialLargeView?: boolean;
}

interface PendingScrollRestore {
  pageId: string;
  scrollY: number;
}

interface RelatedResultState {
  cacheKey: string;
  itemId: string;
  folderId: string;
  relPath: string;
  mode: SearchMode;
  folderSig: string;
  items: ImageItem[];
  total: number;
  rawOffset: number;
  loading: boolean;
  loadingMore: boolean;
}

interface SearchResultState {
  cacheKey: string;
  query: string;
  mode: SearchMode;
  folderSig: string;
  items: ImageItem[];
  total: number;
  rawOffset: number;
  missingCount: number;
  loading: boolean;
  loadingMore: boolean;
  originalQuery: string;
  correctedQuery: string | null;
  correctionApplied: boolean;
  didYouMean: string | null;
}

const BASIC_NO_RESULT_HINT =
  'Basic search only checks titles and descriptions. Smart search is off, so colors and objects are not searched.';

const INITIAL_LOADED_COUNT = 60;
const BAR_FAST_FILL_DELAY_MS = 80;
const BAR_FINISH_FILL_MS = 650;
const BAR_FADE_OUT_MS = 400;

function createPageId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function readPinRelPathFromLocation(): string | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const pathname = window.location.pathname || '/';
  if (!pathname.startsWith('/pin/')) {
    return null;
  }
  const encoded = pathname.slice('/pin/'.length);
  if (!encoded) {
    return null;
  }
  try {
    const decoded = normalizeRelPath(decodeURIComponent(encoded));
    return decoded || null;
  } catch {
    return null;
  }
}

function normalizeDiskPathKey(raw: string): string {
  const stripped = raw.replace(/^\\\\\?\\/, '').replace(/\\/g, '/').trim();
  const trimmed = stripped.length > 3 ? stripped.replace(/\/+$/, '') : stripped;
  return trimmed.toLowerCase();
}

function readPinFolderIdFromLocation(): string | null {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    const val = new URL(window.location.href).searchParams.get('f');
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

function buildPageUrl(page: PageSnapshot, mediaFilter?: MediaFilter): string {
  if (typeof window === 'undefined') {
    return '/';
  }
  const url = new URL(window.location.href);
  if (page.type === 'image' && page.relPath) {
    url.pathname = `/pin/${encodeURIComponent(normalizeRelPath(page.relPath))}`;
    if (page.folderId) {
      url.searchParams.set('f', page.folderId);
    } else {
      url.searchParams.delete('f');
    }
  } else {
    url.pathname = '/';
    url.searchParams.delete('f');
  }
  url.searchParams.set('p', page.pageId);
  const trimmedQ = page.scope.searchQuery.trim();
  if (trimmedQ) {
    url.searchParams.set('q', trimmedQ);
    if (page.scope.correct === false) {
      url.searchParams.set('correct', '0');
    } else {
      url.searchParams.delete('correct');
    }
  } else {
    url.searchParams.delete('q');
    url.searchParams.delete('correct');
  }
  if (mediaFilter !== undefined) {
    if (mediaFilter === 'video') {
      url.searchParams.set('type', 'video');
    } else if (mediaFilter === 'image') {
      url.searchParams.set('type', 'photo');
    } else {
      url.searchParams.delete('type');
    }
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

function readInitialSearchQuery(): string {
  if (typeof window === 'undefined') {
    return '';
  }
  try {
    return new URL(window.location.href).searchParams.get('q') ?? '';
  } catch {
    return '';
  }
}

function readInitialSearchCorrect(): boolean {
  if (typeof window === 'undefined') {
    return true;
  }
  try {
    return new URL(window.location.href).searchParams.get('correct') !== '0';
  } catch {
    return true;
  }
}

function readInitialMediaFilter(): MediaFilter {
  if (typeof window !== 'undefined') {
    try {
      const param = new URL(window.location.href).searchParams.get('type')?.toLowerCase();
      if (param === 'video') return 'video';
      if (param === 'photo' || param === 'image') return 'image';
      if (param === 'all') return 'all';
    } catch {
      // Ignore invalid URLs
    }
    try {
      const stored = localStorage.getItem('mosaic-media-filter');
      if (stored === 'all' || stored === 'image' || stored === 'video') {
        return stored;
      }
    } catch {
      // Ignore storage access errors
    }
  }
  return 'all';
}

function matchesMediaFilter(item: ImageItem, filter: MediaFilter): boolean {
  if (filter === 'all') {
    return true;
  }
  const isVideo = isVideoItem(item);
  return filter === 'video' ? isVideo : !isVideo;
}

function isValidSortOrder(value: unknown): value is SortOrder {
  return value === 'name' || value === 'newest' || value === 'random';
}

function isValidNavTab(value: unknown): value is NavTab {
  return value === 'home' || value === 'liked' || value === 'folders' || value === 'settings';
}

function isValidPageSnapshot(raw: unknown): raw is PageSnapshot {
  if (!raw || typeof raw !== 'object') {
    return false;
  }
  const obj = raw as Partial<PageSnapshot>;
  if (
    obj.mosaicHistory !== true ||
    typeof obj.pageId !== 'string' ||
    obj.pageId.length === 0 ||
    (obj.type !== 'feed' && obj.type !== 'image') ||
    !isValidNavTab(obj.tab) ||
    !isValidSortOrder(obj.sortOrder) ||
    typeof obj.randomSeed !== 'number' ||
    !Number.isFinite(obj.randomSeed) ||
    !obj.scope ||
    typeof obj.scope !== 'object'
  ) {
    return false;
  }
  if (obj.type === 'image' && (typeof obj.imageId !== 'string' || obj.imageId.length === 0) && (typeof obj.relPath !== 'string' || obj.relPath.length === 0)) {
    return false;
  }
  const scope = obj.scope as { kind?: unknown; folderFilterId?: unknown; searchQuery?: unknown };
  if (scope.kind !== 'home' && scope.kind !== 'liked') {
    return false;
  }
  if (
    scope.kind === 'home' &&
    scope.folderFilterId !== null &&
    scope.folderFilterId !== undefined &&
    typeof scope.folderFilterId !== 'string'
  ) {
    return false;
  }
  return true;
}

function fisherYatesShuffle<T>(source: T[]): T[] {
  const copy = [...source];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

function createRandomSeed(): number {
  return Math.floor(Math.random() * 0x7ffffffe) + 1;
}

function sortItemsWithMode(
  source: ImageItem[],
  sortOrder: SortOrder,
  randomRanks: Map<string, number>,
): ImageItem[] {
  const copy = [...source];
  if (sortOrder === 'newest') {
    copy.sort(
      (a, b) =>
        b.lastModified - a.lastModified ||
        naturalCompare(a.relativePath, b.relativePath) ||
        naturalCompare(a.id, b.id),
    );
  } else if (sortOrder === 'random') {
    copy.sort(
      (a, b) =>
        (randomRanks.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
          (randomRanks.get(b.id) ?? Number.MAX_SAFE_INTEGER) ||
        naturalCompare(a.id, b.id),
    );
  } else {
    copy.sort(
      (a, b) =>
        naturalCompare(a.name, b.name) ||
        naturalCompare(a.relativePath, b.relativePath) ||
        naturalCompare(a.id, b.id),
    );
  }
  return copy;
}

function filterItemsByScope(
  source: ImageItem[],
  scope: PageCollectionScope,
  likedSet: Set<string>,
  mediaFilter: MediaFilter = 'all',
): ImageItem[] {
  const query = scope.searchQuery.trim().toLowerCase();
  return source.filter((item) => {
    if (scope.kind === 'liked') {
      if (!likedSet.has(item.id)) {
        return false;
      }
    } else if (
      scope.folderFilterId !== null &&
      item.folderId !== scope.folderFilterId
    ) {
      return false;
    }

    if (!matchesMediaFilter(item, mediaFilter)) {
      return false;
    }

    if (!query) {
      return true;
    }

    return (
      item.name.toLowerCase().includes(query) ||
      item.folderName.toLowerCase().includes(query) ||
      item.libraryFolderName.toLowerCase().includes(query) ||
      item.relativePath.toLowerCase().includes(query)
    );
  });
}

function readInitialTheme(): ThemeMode {
  try {
    const stored = localStorage.getItem('mosaic-theme');
    if (stored === 'light' || stored === 'dark' || stored === 'system') {
      return stored;
    }
  } catch {
    // ignore storage access errors
  }
  return DEFAULT_SETTINGS.theme;
}

function applyDocumentTheme(theme: ThemeMode): void {
  try {
    localStorage.setItem('mosaic-theme', theme);
  } catch {
    // ignore storage access errors
  }

  const prefersDark =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches;

  const resolved = theme === 'system' ? (prefersDark ? 'dark' : 'light') : theme;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
  document.documentElement.style.backgroundColor =
    resolved === 'dark' ? '#111111' : '#ffffff';
}

function buildServerFoldersSignature(folders: LibraryFolderEntry[]): string {
  return folders.map((f) => `${f.id}:${f.exists ? '1' : '0'}`).join('|');
}

function buildSummaryFoldersSignature(folders: FolderSummary[]): string {
  return folders.map((f) => `${f.id}:${f.status === 'ok' ? '1' : '0'}`).join('|');
}

function areSetsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const value of a) {
    if (!b.has(value)) {
      return false;
    }
  }
  return true;
}

function readLegacyDataFrom4173Iframe(timeoutMs = 1500): Promise<LegacyBrowserData | null> {
  if (typeof window === 'undefined' || typeof document === 'undefined' || !document.body) {
    return Promise.resolve(null);
  }
  const host = window.location.hostname;
  if (
    window.location.origin === 'http://127.0.0.1:4173' ||
    (host !== '127.0.0.1' && host !== 'localhost')
  ) {
    return Promise.resolve(null);
  }

  return new Promise<LegacyBrowserData | null>((resolve) => {
    let settled = false;
    const iframe = document.createElement('iframe');

    const cleanup = () => {
      window.removeEventListener('message', handleMessage);
      window.clearTimeout(timer);
      iframe.removeEventListener('error', handleError);
      if (iframe.parentNode) {
        iframe.parentNode.removeChild(iframe);
      }
    };

    const finish = (result: LegacyBrowserData | null) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(result);
    };

    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== 'http://127.0.0.1:4173') {
        return;
      }
      const data = event.data as
        | { type?: unknown; likes?: unknown; settings?: unknown }
        | null
        | undefined;
      if (!data || typeof data !== 'object' || data.type !== 'mosaic-migrate') {
        return;
      }

      const likes = Array.isArray(data.likes)
        ? data.likes.filter((id): id is string => typeof id === 'string')
        : [];
      const rawSettings =
        data.settings && typeof data.settings === 'object'
          ? (data.settings as Partial<MosaicSettings>)
          : {};
      const settings: Partial<MosaicSettings> = {};

      if (isValidSortOrder(rawSettings.sortOrder)) {
        settings.sortOrder = rawSettings.sortOrder;
      }
      if (
        rawSettings.columnSize === 'compact' ||
        rawSettings.columnSize === 'standard' ||
        rawSettings.columnSize === 'large'
      ) {
        settings.columnSize = rawSettings.columnSize as ColumnSize;
      }
      if (
        rawSettings.theme === 'light' ||
        rawSettings.theme === 'dark' ||
        rawSettings.theme === 'system'
      ) {
        settings.theme = rawSettings.theme;
      }

      finish({ likes, settings });
    };

    const handleError = () => {
      finish(null);
    };

    const timer = window.setTimeout(() => {
      finish(null);
    }, timeoutMs);

    window.addEventListener('message', handleMessage);
    iframe.addEventListener('error', handleError);
    iframe.style.display = 'none';
    iframe.setAttribute('aria-hidden', 'true');
    iframe.tabIndex = -1;
    iframe.src = 'http://127.0.0.1:4173/migrate.html';
    document.body.appendChild(iframe);
  });
}

function pickSettingValue<T>(
  localValue: T | undefined,
  iframeValue: T | undefined,
  defaultValue: T,
): T | undefined {
  if (iframeValue !== undefined && iframeValue !== defaultValue) {
    return iframeValue;
  }
  if (localValue !== undefined && localValue !== defaultValue) {
    return localValue;
  }
  return iframeValue ?? localValue;
}

function combineLegacyData(
  localData: LegacyBrowserData | null,
  iframeData: LegacyBrowserData | null,
): { likes: string[]; settings: Partial<MosaicSettings>; hasContent: boolean } {
  const likes = Array.from(
    new Set([...(localData?.likes ?? []), ...(iframeData?.likes ?? [])]),
  );

  const settings: Partial<MosaicSettings> = {};
  const sortOrder = pickSettingValue(
    localData?.settings.sortOrder,
    iframeData?.settings.sortOrder,
    DEFAULT_SETTINGS.sortOrder,
  );
  if (sortOrder !== undefined) {
    settings.sortOrder = sortOrder;
  }

  const columnSize = pickSettingValue(
    localData?.settings.columnSize,
    iframeData?.settings.columnSize,
    DEFAULT_SETTINGS.columnSize,
  );
  if (columnSize !== undefined) {
    settings.columnSize = columnSize;
  }

  const theme = pickSettingValue(
    localData?.settings.theme,
    iframeData?.settings.theme,
    DEFAULT_SETTINGS.theme,
  );
  if (theme !== undefined) {
    settings.theme = theme;
  }

  const hasNonDefaultSettings =
    (settings.sortOrder !== undefined && settings.sortOrder !== DEFAULT_SETTINGS.sortOrder) ||
    (settings.columnSize !== undefined &&
      settings.columnSize !== DEFAULT_SETTINGS.columnSize) ||
    (settings.theme !== undefined && settings.theme !== DEFAULT_SETTINGS.theme);

  return {
    likes,
    settings,
    hasContent: likes.length > 0 || hasNonDefaultSettings,
  };
}

function createInitialPageFromHistory(): {
  page: PageSnapshot;
  restoredFromHistory: boolean;
} {
  if (typeof window !== 'undefined' && isValidPageSnapshot(window.history.state)) {
    const state = window.history.state;
    const urlQuery = readInitialSearchQuery();
    const resolvedQuery = state.scope.searchQuery || urlQuery;
    const resolvedCorrect =
      state.scope.correct === undefined ? readInitialSearchCorrect() : state.scope.correct !== false;
    const normalizedScope: PageCollectionScope =
      state.scope.kind === 'liked'
        ? { kind: 'liked', searchQuery: resolvedQuery, correct: resolvedCorrect }
        : {
            kind: 'home',
            folderFilterId: state.scope.folderFilterId ?? null,
            searchQuery: resolvedQuery,
            correct: resolvedCorrect,
          };
    return {
      page: {
        ...state,
        // Never reuse saved random seed across page reloads
        randomSeed: createRandomSeed(),
        scope: normalizedScope,
        scrollY: typeof state.scrollY === 'number' && state.scrollY >= 0 ? state.scrollY : 0,
        loadedCount:
          typeof state.loadedCount === 'number' && state.loadedCount > 0
            ? state.loadedCount
            : INITIAL_LOADED_COUNT,
      },
      restoredFromHistory: true,
    };
  }

  const urlPinRelPath = readPinRelPathFromLocation();
  const urlPinFolderId = readPinFolderIdFromLocation();
  const page: PageSnapshot = urlPinRelPath
    ? {
        mosaicHistory: true,
        pageId: createPageId(),
        type: 'image',
        tab: 'home',
        imageId: urlPinFolderId ? `${urlPinFolderId}:${urlPinRelPath}` : null,
        folderId: urlPinFolderId,
        relPath: urlPinRelPath,
        sortOrder: DEFAULT_SETTINGS.sortOrder,
        randomSeed: createRandomSeed(),
        scope: {
          kind: 'home',
          folderFilterId: null,
          searchQuery: readInitialSearchQuery(),
          correct: readInitialSearchCorrect(),
        },
        scrollY: 0,
        loadedCount: INITIAL_LOADED_COUNT,
      }
    : {
        mosaicHistory: true,
        pageId: createPageId(),
        type: 'feed',
        tab: 'home',
        imageId: null,
        relPath: null,
        sortOrder: DEFAULT_SETTINGS.sortOrder,
        randomSeed: createRandomSeed(),
        scope: {
          kind: 'home',
          folderFilterId: null,
          searchQuery: readInitialSearchQuery(),
          correct: readInitialSearchCorrect(),
        },
        scrollY: 0,
        loadedCount: INITIAL_LOADED_COUNT,
      };

  if (typeof window !== 'undefined') {
    window.history.replaceState(page, '', buildPageUrl(page));
  }

  return { page, restoredFromHistory: false };
}

export function App() {
  const initialHistoryRef = useRef<{
    page: PageSnapshot;
    restoredFromHistory: boolean;
  } | null>(null);
  if (!initialHistoryRef.current) {
    initialHistoryRef.current = createInitialPageFromHistory();
  }

  const [isInitializing, setIsInitializing] = useState<boolean>(true);
  const [permissionState, setPermissionState] = useState<FolderPermissionState>('none');
  const [isAddingFolder, setIsAddingFolder] = useState<boolean>(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [pendingRemoveFolder, setPendingRemoveFolder] = useState<FolderSummary | null>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('appearance');
  const [indexBarState, setIndexBarState] = useState<IndexingProgressBarState>({
    visible: false,
    fadingOut: false,
    percent: 0,
    done: 0,
    total: 0,
    paused: false,
    finishing: false,
  });
  const indexBarBaselineSeqRef = useRef<number | null>(null);
  const indexBarLastSeqRef = useRef<number | null>(null);
  const indexBarActiveSeqRef = useRef<number | null>(null);
  const indexBarDoneSeqRef = useRef<number | null>(null);
  const indexBarHighWaterRef = useRef<number>(0);
  const indexBarTimersRef = useRef<{ fill?: number; fade?: number; hide?: number }>({});

  const [items, setItems] = useState<ImageItem[]>([]);
  const [folders, setFolders] = useState<FolderSummary[]>([]);
  const [likedIds, setLikedIds] = useState<Set<string>>(() => new Set());
  const [settings, setSettings] = useState<MosaicSettings>(() => ({
    ...DEFAULT_SETTINGS,
    theme: readInitialTheme(),
    mediaFilter: readInitialMediaFilter(),
  }));
  const [aspectRatios, setAspectRatios] = useState<Map<string, number>>(() => new Map());

  const [currentPage, setCurrentPage] = useState<PageSnapshot>(
    () => initialHistoryRef.current!.page,
  );
  const [shuffleNonce, setShuffleNonce] = useState<number>(0);
  const [toast, setToast] = useState<ToastMessage | null>(null);

  const [helperUrl, setHelperUrl] = useState<string>(() => readStoredHelperUrl());
  const [helperOnline, setHelperOnline] = useState<boolean>(false);
  const [helperChecked, setHelperChecked] = useState<boolean>(false);
  const [helperHealth, setHelperHealth] = useState<SearchHelperHealth | null>(null);
  const [helperStatus, setHelperStatus] = useState<SearchHelperStatus | null>(null);
  const [helperDevStatus, setHelperDevStatus] = useState<HelperDevStatus | null>(null);
  const [helperSyncNonce, setHelperSyncNonce] = useState<number>(0);
  const [basicProgress, setBasicProgress] = useState<BasicMetaProgress | null>(null);
  const [searchDraft, setSearchDraft] = useState<string>(
    () => initialHistoryRef.current!.page.scope.searchQuery,
  );
  const [searchNonce, setSearchNonce] = useState<number>(0);
  const [recentSaveNonce, setRecentSaveNonce] = useState<number>(0);
  const [activeSearch, setActiveSearch] = useState<SearchResultState | null>(null);
  const [activeRelated, setActiveRelated] = useState<RelatedResultState | null>(null);

  const helperUrlRef = useRef<string>(helperUrl);
  helperUrlRef.current = helperUrl;
  const helperOnlineRef = useRef<boolean>(helperOnline);
  helperOnlineRef.current = helperOnline;
  const lastHelperSyncVersionRef = useRef<number | null>(null);
  const lastHelperVisualReadyRef = useRef<boolean | null>(null);
  const lastHelperIndexingRef = useRef<boolean | null>(null);
  const firstSearchDoneRef = useRef<boolean>(false);
  const searchDraftRef = useRef<string>(searchDraft);
  searchDraftRef.current = searchDraft;
  const searchDebounceRef = useRef<number | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const relatedAbortRef = useRef<AbortController | null>(null);
  const relatedLoadMoreAbortRef = useRef<AbortController | null>(null);
  const searchCacheRef = useRef<Map<string, SearchResultState>>(new Map());
  const relatedCacheRef = useRef<RelatedPageCache | null>(null);
  if (!relatedCacheRef.current) {
    relatedCacheRef.current = new RelatedPageCache();
  }
  const activeRelatedCacheKeyRef = useRef<string | null>(null);
  const lastExecutedNonceRef = useRef<number>(0);
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);
  const itemsRef = useRef<ImageItem[]>(items);
  itemsRef.current = items;

  const restoredFromHistoryRef = useRef<boolean>(
    initialHistoryRef.current.restoredFromHistory,
  );
  const homeFeedSeedRef = useRef<number>(createRandomSeed());
  const homeFeedScrollRef = useRef<number>(
    initialHistoryRef.current.page.type === 'feed' &&
      initialHistoryRef.current.page.tab === 'home'
      ? initialHistoryRef.current.page.scrollY
      : 0,
  );
  const homeFeedLoadedCountRef = useRef<number>(
    initialHistoryRef.current.page.type === 'feed' &&
      initialHistoryRef.current.page.tab === 'home'
      ? initialHistoryRef.current.page.loadedCount
      : INITIAL_LOADED_COUNT,
  );

  const currentPageRef = useRef<PageSnapshot>(currentPage);
  currentPageRef.current = currentPage;

  const loadedCountRef = useRef<number>(currentPage.loadedCount);
  const likedPageSnapshotRef = useRef<Map<string, Set<string>>>(new Map());
  const skippedDeletedPagesRef = useRef<Set<string>>(new Set());

  const scanRequestIdRef = useRef<number>(0);
  const isPickingFolderRef = useRef<boolean>(false);
  const isInitializingRef = useRef<boolean>(true);
  const syncInFlightRef = useRef<boolean>(false);
  const foldersRef = useRef<FolderSummary[]>(folders);
  const permissionStateRef = useRef<FolderPermissionState>('none');
  const likedIdsRef = useRef<Set<string>>(likedIds);
  const settingsRef = useRef<MosaicSettings>(settings);
  const pendingLikesRef = useRef<Map<string, { liked: boolean; seq: number }>>(new Map());
  const likeSeqRef = useRef<number>(0);
  const pendingSettingsRef = useRef<
    Partial<Record<keyof MosaicSettings, { value: MosaicSettings[keyof MosaicSettings]; seq: number }>>
  >({});
  const settingsSeqRef = useRef<number>(0);

  isInitializingRef.current = isInitializing;
  foldersRef.current = folders;
  permissionStateRef.current = permissionState;
  likedIdsRef.current = likedIds;
  settingsRef.current = settings;

  const toastTimerRef = useRef<number | null>(null);
  const toastIdRef = useRef<number>(0);
  const pendingRatiosRef = useRef<Map<string, number>>(new Map());
  const ratioRafRef = useRef<number | null>(null);
  const pendingScrollRestoreRef = useRef<PendingScrollRestore | null>(
    initialHistoryRef.current.restoredFromHistory
      ? {
          pageId: initialHistoryRef.current.page.pageId,
          scrollY: initialHistoryRef.current.page.scrollY,
        }
      : null,
  );
  const restoreScrollRafRef = useRef<number | null>(null);
  const scrollSaveTimerRef = useRef<number | null>(null);

  const showToast = useCallback((text: string) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastIdRef.current += 1;
    setToast({ id: toastIdRef.current, text });
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 2200);
  }, []);

  const persistCurrentPageScrollToHistory = useCallback(
    (overrideScrollY?: number, overrideLoadedCount?: number) => {
      const page = currentPageRef.current;
      const scrollY = overrideScrollY ?? window.scrollY;
      const loadedCount = Math.max(
        page.loadedCount,
        overrideLoadedCount ?? loadedCountRef.current,
      );

      if (page.type === 'feed' && page.tab === 'home') {
        homeFeedScrollRef.current = scrollY;
        homeFeedLoadedCountRef.current = loadedCount;
      }

      if (page.type === 'image' && activeRelatedCacheKeyRef.current) {
        relatedCacheRef.current?.updateScrollY(activeRelatedCacheKeyRef.current, scrollY);
      }

      if (page.scrollY === scrollY && page.loadedCount === loadedCount) {
        return;
      }

      const updated: PageSnapshot = {
        ...page,
        scrollY,
        loadedCount,
        initialLargeView: false,
      };
      currentPageRef.current = updated;
      window.history.replaceState(updated, '', buildPageUrl(updated));
    },
    [],
  );

  const pushPage = useCallback(
    (nextPage: PageSnapshot) => {
      persistCurrentPageScrollToHistory();
      activeRelatedCacheKeyRef.current = null;
      pendingScrollRestoreRef.current = null;
      loadedCountRef.current = nextPage.loadedCount;
      currentPageRef.current = nextPage;
      window.history.pushState(nextPage, '', buildPageUrl(nextPage));
      setCurrentPage(nextPage);
      window.scrollTo({ top: nextPage.scrollY, behavior: 'auto' });
    },
    [persistCurrentPageScrollToHistory],
  );

  const replacePage = useCallback((nextPage: PageSnapshot) => {
    loadedCountRef.current = nextPage.loadedCount;
    currentPageRef.current = nextPage;
    window.history.replaceState(nextPage, '', buildPageUrl(nextPage));
    setCurrentPage(nextPage);
  }, []);

  const applyServerLikes = useCallback((serverLikes: string[]) => {
    const next = new Set(serverLikes);
    for (const [id, pending] of pendingLikesRef.current.entries()) {
      if (pending.liked) {
        next.add(id);
      } else {
        next.delete(id);
      }
    }
    setLikedIds((prev) => (areSetsEqual(prev, next) ? prev : next));
  }, []);

  const applyServerSettings = useCallback((serverSettings: MosaicSettings) => {
    const merged: MosaicSettings = { ...serverSettings };
    const pendingSort = pendingSettingsRef.current.sortOrder;
    if (pendingSort) {
      merged.sortOrder = pendingSort.value as MosaicSettings['sortOrder'];
    }
    const pendingColumn = pendingSettingsRef.current.columnSize;
    if (pendingColumn) {
      merged.columnSize = pendingColumn.value as MosaicSettings['columnSize'];
    }
    const pendingTheme = pendingSettingsRef.current.theme;
    if (pendingTheme) {
      merged.theme = pendingTheme.value as MosaicSettings['theme'];
    }
    const pendingMediaFilter = pendingSettingsRef.current.mediaFilter;
    if (pendingMediaFilter) {
      merged.mediaFilter = pendingMediaFilter.value as MediaFilter;
    } else {
      merged.mediaFilter = merged.mediaFilter ?? readInitialMediaFilter();
    }

    setSettings((prev) => {
      if (
        prev.sortOrder === merged.sortOrder &&
        prev.columnSize === merged.columnSize &&
        prev.theme === merged.theme &&
        (prev.mediaFilter ?? 'all') === (merged.mediaFilter ?? 'all')
      ) {
        return prev;
      }
      if (merged.sortOrder === 'random' && prev.sortOrder !== 'random') {
        homeFeedSeedRef.current = createRandomSeed();
        setShuffleNonce((n) => n + 1);
      }
      return merged;
    });

    const active = currentPageRef.current;
    if (active.type === 'feed' && active.tab === 'home' && active.sortOrder !== merged.sortOrder) {
      const nextSeed =
        merged.sortOrder === 'random'
          ? homeFeedSeedRef.current
          : active.randomSeed;
      const updated: PageSnapshot = {
        ...active,
        sortOrder: merged.sortOrder,
        randomSeed: nextSeed,
      };
      currentPageRef.current = updated;
      window.history.replaceState(updated, '', buildPageUrl(updated));
      setCurrentPage(updated);
    }
  }, []);

  const runServerScan = useCallback(async (rescan = false, bumpRandomSeed = false) => {
    const requestId = ++scanRequestIdRef.current;

    setPermissionState('scanning');
    setScanError(null);

    try {
      const result = await scanServerFolder(rescan);
      if (scanRequestIdRef.current !== requestId) {
        return;
      }

      setFolders(result.folders);
      setItems(result.items);

      if (result.folders.length === 0) {
        setPermissionState('none');
        return;
      }

      if (result.folders.every((f) => f.status === 'missing')) {
        setPermissionState('missing');
        return;
      }

      setPermissionState('granted');
      if (bumpRandomSeed) {
        const newSeed = createRandomSeed();
        homeFeedSeedRef.current = newSeed;
        setShuffleNonce((n) => n + 1);
        const active = currentPageRef.current;
        if (active.type === 'feed' && active.tab === 'home') {
          const updated: PageSnapshot = { ...active, randomSeed: newSeed };
          currentPageRef.current = updated;
          window.history.replaceState(updated, '', buildPageUrl(updated));
          setCurrentPage(updated);
        }
      }
    } catch (error) {
      if (scanRequestIdRef.current !== requestId) {
        return;
      }
      const message =
        error instanceof Error ? error.message : 'Unable to read images from library folders.';
      setScanError(message);
      setPermissionState('error');
    }
  }, []);

  useEffect(() => {
    if (typeof window !== 'undefined' && 'scrollRestoration' in window.history) {
      window.history.scrollRestoration = 'manual';
    }
  }, []);

  useEffect(() => {
    const handlePopState = (event: PopStateEvent) => {
      if (!isValidPageSnapshot(event.state)) {
        return;
      }
      let nextPage = event.state;

      if (nextPage.type === 'feed' && nextPage.tab === 'home') {
        const latestSort = settingsRef.current.sortOrder;
        if (nextPage.sortOrder !== latestSort) {
          nextPage = {
            ...nextPage,
            sortOrder: latestSort,
            randomSeed:
              latestSort === 'random' ? homeFeedSeedRef.current : nextPage.randomSeed,
          };
          window.history.replaceState(nextPage, '', buildPageUrl(nextPage));
        }
        homeFeedScrollRef.current = nextPage.scrollY;
        homeFeedLoadedCountRef.current = nextPage.loadedCount;
      }

      loadedCountRef.current = nextPage.loadedCount;
      pendingScrollRestoreRef.current = {
        pageId: nextPage.pageId,
        scrollY: nextPage.scrollY,
      };
      if (searchDebounceRef.current !== null) {
        window.clearTimeout(searchDebounceRef.current);
        searchDebounceRef.current = null;
      }
      setSearchDraft(nextPage.scope.searchQuery);
      currentPageRef.current = nextPage;
      setCurrentPage(nextPage);
    };

    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, []);

  useEffect(() => {
    const handleScroll = () => {
      if (pendingScrollRestoreRef.current !== null) {
        return;
      }
      if (scrollSaveTimerRef.current !== null) {
        window.clearTimeout(scrollSaveTimerRef.current);
      }
      scrollSaveTimerRef.current = window.setTimeout(() => {
        scrollSaveTimerRef.current = null;
        if (pendingScrollRestoreRef.current === null) {
          persistCurrentPageScrollToHistory();
        }
      }, 100);
    };

    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', handleScroll);
      if (scrollSaveTimerRef.current !== null) {
        window.clearTimeout(scrollSaveTimerRef.current);
        scrollSaveTimerRef.current = null;
      }
    };
  }, [persistCurrentPageScrollToHistory]);

  useEffect(() => {
    applyDocumentTheme(settings.theme);

    if (settings.theme !== 'system' || typeof window.matchMedia !== 'function') {
      return;
    }

    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = () => {
      applyDocumentTheme('system');
    };

    mediaQuery.addEventListener('change', handleChange);
    return () => {
      mediaQuery.removeEventListener('change', handleChange);
    };
  }, [settings.theme]);

  useEffect(() => {
    let cancelled = false;

    async function bootstrap() {
      try {
        let state: ServerState = await fetchServerState();
        if (cancelled) {
          return;
        }

        if (!state.migratedFromBrowser) {
          const [localLegacy, iframeLegacy] = await Promise.all([
            readLegacyBrowserData().catch(() => null),
            readLegacyDataFrom4173Iframe(1500).catch(() => null),
          ]);
          if (cancelled) {
            return;
          }

          const combined = combineLegacyData(localLegacy, iframeLegacy);
          if (combined.hasContent) {
            try {
              const migrated = await migrateBrowserDataToServer({
                likes: combined.likes,
                settings: combined.settings,
              });
              if (cancelled) {
                return;
              }
              state = migrated.state;
            } catch {
              // Keep running with current server state if migration fails
            }
          }
        }

        applyServerSettings(state.settings);
        applyServerLikes(state.likes);

        if (!restoredFromHistoryRef.current) {
          const active = currentPageRef.current;
          if (active.type === 'feed' && active.sortOrder !== state.settings.sortOrder) {
            const updated: PageSnapshot = {
              ...active,
              sortOrder: state.settings.sortOrder,
              randomSeed:
                state.settings.sortOrder === 'random'
                  ? homeFeedSeedRef.current
                  : active.randomSeed,
            };
            replacePage(updated);
          }
        }

        if (state.folders.length === 0) {
          setFolders([]);
          setItems([]);
          setPermissionState('none');
          setIsInitializing(false);
          return;
        }

        setIsInitializing(false);
        void runServerScan(false, false);
      } catch (error) {
        if (cancelled) {
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Unable to connect to the Mosaic server.';
        setScanError(message);
        setPermissionState('error');
        setIsInitializing(false);
      }
    }

    void bootstrap();

    return () => {
      cancelled = true;
    };
  }, [applyServerLikes, applyServerSettings, replacePage, runServerScan]);

  useEffect(() => {
    const syncFromServer = async () => {
      if (isInitializingRef.current || isPickingFolderRef.current || syncInFlightRef.current) {
        return;
      }

      syncInFlightRef.current = true;
      try {
        const state = await fetchServerState();
        applyServerLikes(state.likes);
        applyServerSettings(state.settings);

        if (isPickingFolderRef.current) {
          return;
        }

        if (state.folders.length === 0) {
          if (foldersRef.current.length > 0 || permissionStateRef.current !== 'none') {
            scanRequestIdRef.current += 1;
            disposeAll();
            pendingRatiosRef.current.clear();
            setItems([]);
            setFolders([]);
            setAspectRatios(new Map());
            setScanError(null);
            setPermissionState('none');
            replacePage({
              mosaicHistory: true,
              pageId: createPageId(),
              type: 'feed',
              tab: 'home',
              imageId: null,
              sortOrder: state.settings.sortOrder,
              randomSeed: homeFeedSeedRef.current,
              scope: { kind: 'home', folderFilterId: null, searchQuery: '' },
              scrollY: 0,
              loadedCount: INITIAL_LOADED_COUNT,
            });
          }
          return;
        }

        const serverSig = buildServerFoldersSignature(state.folders);
        const currentSig = buildSummaryFoldersSignature(foldersRef.current);
        const needsRecoveryScan =
          permissionStateRef.current === 'none' ||
          permissionStateRef.current === 'error';

        if (
          (serverSig !== currentSig || needsRecoveryScan) &&
          permissionStateRef.current !== 'scanning'
        ) {
          void runServerScan(false, false);
        }
      } catch {
        // Ignore transient focus-refresh network errors
      } finally {
        syncInFlightRef.current = false;
      }
    };

    const handleFocus = () => {
      void syncFromServer();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void syncFromServer();
      }
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [applyServerLikes, applyServerSettings, replacePage, runServerScan]);

  useEffect(() => {
    return () => {
      scanRequestIdRef.current += 1;
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      if (ratioRafRef.current !== null) {
        window.cancelAnimationFrame(ratioRafRef.current);
      }
      if (restoreScrollRafRef.current !== null) {
        window.cancelAnimationFrame(restoreScrollRafRef.current);
      }
      if (scrollSaveTimerRef.current !== null) {
        window.clearTimeout(scrollSaveTimerRef.current);
      }
      if (searchDebounceRef.current !== null) {
        window.clearTimeout(searchDebounceRef.current);
      }
      searchAbortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
      relatedAbortRef.current?.abort();
      relatedLoadMoreAbortRef.current?.abort();
      disposeAll();
    };
  }, []);

  const invalidateSearchCaches = useCallback(() => {
    searchCacheRef.current.clear();
    relatedCacheRef.current?.clear();
    setHelperSyncNonce((n) => n + 1);
  }, []);

  const applyHelperSyncVersion = useCallback(
    (nextVersion?: number) => {
      if (typeof nextVersion !== 'number' || !Number.isFinite(nextVersion)) {
        return;
      }
      const prev = lastHelperSyncVersionRef.current;
      lastHelperSyncVersionRef.current = nextVersion;
      if (prev !== null && nextVersion !== prev) {
        invalidateSearchCaches();
      }
    },
    [invalidateSearchCaches],
  );

  const refreshHelperHealth = useCallback(async () => {
    const [health, devStatus] = await Promise.all([
      checkHelperHealth(helperUrlRef.current),
      fetchDevHelperStatus(),
    ]);
    if (devStatus) {
      setHelperDevStatus(devStatus);
    }
    if (health) {
      const nextVisualReady = Boolean(health.visual_ready ?? health.model_loaded);
      const prevVisualReady = lastHelperVisualReadyRef.current;
      lastHelperVisualReadyRef.current = nextVisualReady;
      const nextIndexing = Boolean(health.indexing);
      const prevIndexing = lastHelperIndexingRef.current;
      lastHelperIndexingRef.current = nextIndexing;

      setHelperOnline(true);
      setHelperHealth(health);
      applyHelperSyncVersion(health.sync_version);
      if (
        (prevVisualReady === false && nextVisualReady) ||
        (prevIndexing === true && !nextIndexing)
      ) {
        invalidateSearchCaches();
      }
      // Keep per-folder status populated even when idle
      void fetchHelperStatus(helperUrlRef.current).then((st) => {
        if (st) {
          setHelperStatus(st);
          applyHelperSyncVersion(st.sync_version);
        }
      });
    } else {
      lastHelperVisualReadyRef.current = null;
      lastHelperIndexingRef.current = null;
      setHelperOnline(false);
      setHelperHealth(null);
      setHelperStatus(null);
    }
    setHelperChecked(true);
  }, [applyHelperSyncVersion, invalidateSearchCaches]);

  const isAnyFolderIndexing = Boolean(
    helperOnline &&
      (helperHealth?.indexing ||
        helperStatus?.bar_active ||
        helperStatus?.phase === 'scanning' ||
        helperStatus?.phase === 'loading_model' ||
        helperStatus?.phase === 'indexing' ||
        helperStatus?.phase === 'paused' ||
        helperStatus?.folders?.some((f) => f.status === 'Indexing')),
  );

  // Sync top green progress bar (and Settings indexing card) from helper /status state.
  useEffect(() => {
    const clearBarTimers = () => {
      if (indexBarTimersRef.current.fill !== undefined) {
        window.clearTimeout(indexBarTimersRef.current.fill);
        indexBarTimersRef.current.fill = undefined;
      }
      if (indexBarTimersRef.current.fade !== undefined) {
        window.clearTimeout(indexBarTimersRef.current.fade);
        indexBarTimersRef.current.fade = undefined;
      }
      if (indexBarTimersRef.current.hide !== undefined) {
        window.clearTimeout(indexBarTimersRef.current.hide);
        indexBarTimersRef.current.hide = undefined;
      }
    };

    if (!helperOnline || !helperStatus) {
      clearBarTimers();
      indexBarBaselineSeqRef.current = null;
      indexBarLastSeqRef.current = null;
      indexBarActiveSeqRef.current = null;
      indexBarHighWaterRef.current = 0;
      setIndexBarState({
        visible: false,
        fadingOut: false,
        percent: 0,
        done: 0,
        total: 0,
        paused: false,
        finishing: false,
      });
      return;
    }

    const barActive = Boolean(helperStatus.bar_active);
    const barSeq = helperStatus.bar_seq ?? 0;
    const barDone = helperStatus.bar_done ?? 0;
    const barTotal = helperStatus.bar_total ?? 0;
    const rawPct =
      typeof helperStatus.bar_percent === 'number'
        ? helperStatus.bar_percent
        : barTotal > 0
          ? (barDone / barTotal) * 100
          : 0;
    const clampedPct = Math.max(0, Math.min(100, rawPct));
    const barPaused = Boolean(helperStatus.bar_paused || helperStatus.phase === 'paused');
    const barComplete = Boolean(helperStatus.bar_complete);

    // Handle helper restart where bar_seq resets to a smaller number
    if (indexBarLastSeqRef.current !== null && barSeq < indexBarLastSeqRef.current) {
      indexBarBaselineSeqRef.current = 0;
      indexBarActiveSeqRef.current = null;
      indexBarDoneSeqRef.current = null;
      indexBarHighWaterRef.current = 0;
    }
    indexBarLastSeqRef.current = barSeq;

    // On initial mount/connect, record baseline so old completed batches never replay on startup
    if (indexBarBaselineSeqRef.current === null) {
      indexBarBaselineSeqRef.current = barSeq;
      if (!barActive) {
        return;
      }
    }

    if (barActive) {
      clearBarTimers();
      if (indexBarActiveSeqRef.current !== barSeq) {
        indexBarActiveSeqRef.current = barSeq;
        indexBarHighWaterRef.current = clampedPct;
      } else {
        indexBarHighWaterRef.current = Math.max(indexBarHighWaterRef.current, clampedPct);
      }
      setIndexBarState({
        visible: true,
        fadingOut: false,
        percent: indexBarHighWaterRef.current,
        done: barDone,
        total: barTotal,
        paused: barPaused,
        finishing: false,
      });
      return;
    }

    const sawActive = indexBarActiveSeqRef.current === barSeq;
    const missedFastJob =
      indexBarBaselineSeqRef.current !== null && barSeq > indexBarBaselineSeqRef.current;

    if (barComplete && indexBarDoneSeqRef.current !== barSeq && (sawActive || missedFastJob)) {
      clearBarTimers();
      indexBarDoneSeqRef.current = barSeq;
      indexBarActiveSeqRef.current = null;
      const finalTotal = barTotal > 0 ? barTotal : barDone;

      if (sawActive) {
        indexBarHighWaterRef.current = 100;
        setIndexBarState({
          visible: true,
          fadingOut: false,
          percent: 100,
          done: finalTotal,
          total: finalTotal,
          paused: false,
          finishing: true,
        });
        indexBarTimersRef.current.fade = window.setTimeout(() => {
          indexBarTimersRef.current.fade = undefined;
          setIndexBarState((prev) => (prev.finishing ? { ...prev, fadingOut: true } : prev));
        }, BAR_FINISH_FILL_MS);
        indexBarTimersRef.current.hide = window.setTimeout(() => {
          indexBarTimersRef.current.hide = undefined;
          indexBarHighWaterRef.current = 0;
          setIndexBarState({
            visible: false,
            fadingOut: false,
            percent: 0,
            done: 0,
            total: 0,
            paused: false,
            finishing: false,
          });
        }, BAR_FINISH_FILL_MS + BAR_FADE_OUT_MS);
      } else {
        // Fast job finished between two /status polls: play a quick 0% -> 100% animation (~1s total)
        indexBarHighWaterRef.current = 0;
        setIndexBarState({
          visible: true,
          fadingOut: false,
          percent: 0,
          done: 0,
          total: finalTotal,
          paused: false,
          finishing: true,
        });
        indexBarTimersRef.current.fill = window.setTimeout(() => {
          indexBarTimersRef.current.fill = undefined;
          indexBarHighWaterRef.current = 100;
          setIndexBarState({
            visible: true,
            fadingOut: false,
            percent: 100,
            done: finalTotal,
            total: finalTotal,
            paused: false,
            finishing: true,
          });
        }, BAR_FAST_FILL_DELAY_MS);
        indexBarTimersRef.current.fade = window.setTimeout(() => {
          indexBarTimersRef.current.fade = undefined;
          setIndexBarState((prev) => (prev.finishing ? { ...prev, fadingOut: true } : prev));
        }, BAR_FAST_FILL_DELAY_MS + BAR_FINISH_FILL_MS);
        indexBarTimersRef.current.hide = window.setTimeout(() => {
          indexBarTimersRef.current.hide = undefined;
          indexBarHighWaterRef.current = 0;
          setIndexBarState({
            visible: false,
            fadingOut: false,
            percent: 0,
            done: 0,
            total: 0,
            paused: false,
            finishing: false,
          });
        }, BAR_FAST_FILL_DELAY_MS + BAR_FINISH_FILL_MS + BAR_FADE_OUT_MS);
      }
    }
  }, [helperOnline, helperStatus]);

  useEffect(() => {
    return () => {
      if (indexBarTimersRef.current.fill !== undefined) {
        window.clearTimeout(indexBarTimersRef.current.fill);
      }
      if (indexBarTimersRef.current.fade !== undefined) {
        window.clearTimeout(indexBarTimersRef.current.fade);
      }
      if (indexBarTimersRef.current.hide !== undefined) {
        window.clearTimeout(indexBarTimersRef.current.hide);
      }
    };
  }, []);
  const isSettingsOpen = currentPage.tab === 'settings';
  const isSearchActive = currentPage.scope.searchQuery.trim().length > 0;
  const shouldPollHelper = isSettingsOpen || isSearchActive || isAnyFolderIndexing || isAddingFolder;

  // Probe helper health once on startup and when helperUrl changes (so search knows Smart vs Basic).
  useEffect(() => {
    lastHelperSyncVersionRef.current = null;
    void refreshHelperHealth();
  }, [helperUrl, refreshHelperHealth]);

  // Lightly check helper sync_version while visible even when Settings/search are closed.
  useEffect(() => {
    if (shouldPollHelper) {
      return;
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshHelperHealth();
      }
    }, HELPER_POLL_OFF_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [refreshHelperHealth, shouldPollHelper]);

  // Poll /health and /status only while Settings is open or a search is active, and pause when tab is hidden.
  useEffect(() => {
    if (!shouldPollHelper) {
      return;
    }
    let disposed = false;
    let healthTimer: number | null = null;
    let statusTimer: number | null = null;

    const clearTimers = () => {
      if (healthTimer !== null) {
        window.clearInterval(healthTimer);
        healthTimer = null;
      }
      if (statusTimer !== null) {
        window.clearInterval(statusTimer);
        statusTimer = null;
      }
    };

    const pollStatus = async () => {
      if (disposed || document.visibilityState !== 'visible' || !helperOnlineRef.current) {
        return;
      }
      const status = await fetchHelperStatus(helperUrlRef.current);
      if (disposed) return;
      if (status) {
        setHelperStatus(status);
        applyHelperSyncVersion(status.sync_version);
        if (
          status.phase === 'idle' ||
          status.phase === 'ready' ||
          status.phase === 'done' ||
          (status.total > 0 && status.done >= status.total)
        ) {
          void refreshHelperHealth();
        }
      } else {
        void refreshHelperHealth();
      }
    };

    const startTimers = () => {
      clearTimers();
      if (disposed || document.visibilityState !== 'visible') {
        return;
      }
      void refreshHelperHealth();
      if (helperOnlineRef.current) {
        void pollStatus();
      }
      healthTimer = window.setInterval(() => {
        if (document.visibilityState !== 'visible') return;
        if (!helperOnlineRef.current || isSettingsOpen) {
          void refreshHelperHealth();
        }
      }, HELPER_POLL_OFF_INTERVAL_MS);

      statusTimer = window.setInterval(() => {
        if (document.visibilityState !== 'visible') return;
        if (helperOnlineRef.current) {
          void pollStatus();
        } else if (isSettingsOpen) {
          void fetchDevHelperStatus().then((ds) => {
            if (!disposed && ds) {
              setHelperDevStatus(ds);
              if (ds.state === 'warming_up' || ds.state === 'ready') {
                void refreshHelperHealth();
              }
            }
          });
        }
      }, HELPER_POLL_INDEXING_INTERVAL_MS);
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        startTimers();
      } else {
        clearTimers();
      }
    };

    startTimers();
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      disposed = true;
      clearTimers();
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [applyHelperSyncVersion, helperUrl, isSettingsOpen, refreshHelperHealth, shouldPollHelper]);

  const handleUpdateHelperUrl = useCallback(
    (nextUrl: string) => {
      const saved = saveStoredHelperUrl(nextUrl);
      setHelperUrl(saved);
      helperUrlRef.current = saved;
      searchCacheRef.current.clear();
      relatedCacheRef.current?.clear();
      setHelperChecked(false);
      showToast('Search helper address saved');
    },
    [showToast],
  );

  const handleScanNewFiles = useCallback(async () => {
    const ok = await triggerHelperScan(helperUrlRef.current);
    if (ok) {
      showToast('Scanning new files...');
      window.setTimeout(() => {
        void refreshHelperHealth();
        void fetchHelperStatus(helperUrlRef.current).then((st) => {
          if (st) setHelperStatus(st);
        });
      }, 300);
    } else {
      setHelperOnline(false);
      setHelperHealth(null);
      setHelperStatus(null);
    }
  }, [refreshHelperHealth, showToast]);

  const handlePauseHelper = useCallback(async () => {
    const st = await pauseHelperIndexing(helperUrlRef.current);
    if (st) {
      setHelperStatus(st);
    }
  }, []);

  const handleResumeHelper = useCallback(async () => {
    const st = await resumeHelperIndexing(helperUrlRef.current);
    if (st) {
      setHelperStatus(st);
    }
  }, []);

  const itemsById = useMemo(() => {
    const map = new Map<string, ImageItem>();
    for (const item of items) {
      map.set(item.id, item);
    }
    return map;
  }, [items]);

  const folderPathById = useMemo(() => {
    const map = new Map<string, string>();
    for (const folder of folders) {
      map.set(folder.id, folder.path);
    }
    return map;
  }, [folders]);

  const folderIdByNormalizedPath = useMemo(() => {
    const map = new Map<string, string>();
    for (const folder of folders) {
      const norm = normalizeDiskPathKey(folder.path);
      if (norm) {
        map.set(norm, folder.id);
      }
    }
    return map;
  }, [folders]);

  // Build reusable relative-path lookup maps once whenever library items change.
  const itemsByRelPath = useMemo(() => {
    const exact = new Map<string, ImageItem>();
    const lower = new Map<string, ImageItem>();
    const byFolderExact = new Map<string, ImageItem>();
    const byFolderLower = new Map<string, ImageItem>();

    for (const item of items) {
      const rel = normalizeRelPath(item.relativePath);
      const relLower = rel.toLowerCase();
      if (!exact.has(rel)) {
        exact.set(rel, item);
      }
      if (!lower.has(relLower)) {
        lower.set(relLower, item);
      }
      byFolderExact.set(`${item.folderId}:${rel}`, item);
      byFolderLower.set(`${item.folderId}:${relLower}`, item);
    }

    return { exact, lower, byFolderExact, byFolderLower };
  }, [items]);

  const okFolderIds = useMemo(
    () => folders.filter((f) => f.status === 'ok').map((f) => f.id),
    [folders],
  );

  const folderIdsSignature = useMemo(
    () => [...okFolderIds].sort().join('|'),
    [okFolderIds],
  );

  // Resolve direct /pin/<rel_path> URL loads and skip deleted image pages cleanly.
  useEffect(() => {
    if (isInitializing || currentPage.type !== 'image') {
      return;
    }

    if (permissionState === 'none' || permissionState === 'missing') {
      replacePage({
        mosaicHistory: true,
        pageId: createPageId(),
        type: 'feed',
        tab: 'home',
        imageId: null,
        relPath: null,
        sortOrder: settingsRef.current.sortOrder,
        randomSeed: homeFeedSeedRef.current,
        scope: { kind: 'home', folderFilterId: null, searchQuery: '' },
        scrollY: 0,
        loadedCount: INITIAL_LOADED_COUNT,
      });
      return;
    }

    if (permissionState !== 'granted') {
      return;
    }

    if (currentPage.imageId && itemsById.has(currentPage.imageId)) {
      return;
    }

    if (currentPage.relPath) {
      const normalized = normalizeRelPath(currentPage.relPath);
      const found =
        (currentPage.folderId
          ? itemsByRelPath.byFolderExact.get(`${currentPage.folderId}:${normalized}`) ??
            itemsByRelPath.byFolderLower.get(`${currentPage.folderId}:${normalized.toLowerCase()}`)
          : undefined) ??
        itemsByRelPath.exact.get(normalized) ??
        itemsByRelPath.lower.get(normalized.toLowerCase());
      if (found) {
        replacePage({
          ...currentPage,
          imageId: found.id,
          folderId: found.folderId,
          relPath: normalizeRelPath(found.relativePath),
        });
        return;
      }
    }

    if (skippedDeletedPagesRef.current.has(currentPage.pageId)) {
      return;
    }
    skippedDeletedPagesRef.current.add(currentPage.pageId);

    showToast('Image is no longer in folder');

    if (window.history.length > 1) {
      window.history.back();
      return;
    }

    replacePage({
      mosaicHistory: true,
      pageId: createPageId(),
      type: 'feed',
      tab: 'home',
      imageId: null,
      relPath: null,
      sortOrder: settingsRef.current.sortOrder,
      randomSeed: homeFeedSeedRef.current,
      scope: { kind: 'home', folderFilterId: null, searchQuery: '' },
      scrollY: 0,
      loadedCount: INITIAL_LOADED_COUNT,
    });
  }, [
    currentPage,
    isInitializing,
    itemsById,
    itemsByRelPath,
    permissionState,
    replacePage,
    showToast,
  ]);

  // Restore scroll position once items for the restored page are mounted and laid out
  useLayoutEffect(() => {
    const pending = pendingScrollRestoreRef.current;
    if (!pending || pending.pageId !== currentPage.pageId) {
      return;
    }
    if (isInitializing || permissionState !== 'granted') {
      return;
    }
    if (currentPage.type === 'image') {
      if (!currentPage.imageId || !itemsById.has(currentPage.imageId)) {
        return;
      }
      if (
        pending.scrollY > 0 &&
        (!activeRelated || activeRelated.itemId !== currentPage.imageId || activeRelated.loading)
      ) {
        return;
      }
    }
    if (currentPage.tab !== 'settings' && currentPage.tab !== 'folders' && items.length === 0) {
      return;
    }

    const targetY = pending.scrollY;
    pendingScrollRestoreRef.current = null;
    window.scrollTo({ top: targetY, behavior: 'auto' });

    if (restoreScrollRafRef.current !== null) {
      window.cancelAnimationFrame(restoreScrollRafRef.current);
    }
    restoreScrollRafRef.current = window.requestAnimationFrame(() => {
      restoreScrollRafRef.current = null;
      if (Math.abs(window.scrollY - targetY) > 2) {
        window.scrollTo({ top: targetY, behavior: 'auto' });
      }
    });
  }, [activeRelated, currentPage, isInitializing, items.length, itemsById, permissionState]);

  const handleAddFolder = useCallback(async () => {
    if (isPickingFolderRef.current) {
      return;
    }
    isPickingFolderRef.current = true;
    setScanError(null);

    try {
      const picked = await pickServerFolder();
      if (picked.cancelled || !picked.path) {
        return;
      }

      if (picked.state) {
        applyServerLikes(picked.state.likes);
        applyServerSettings(picked.state.settings);
      }

      if (picked.duplicate) {
        showToast('This folder is already added');
        return;
      }

      searchCacheRef.current.clear();
      relatedCacheRef.current?.clear();
      setHelperSyncNonce((n) => n + 1);
      void refreshHelperHealth();
      window.setTimeout(() => {
        void refreshHelperHealth();
      }, 400);

      const targetFolderId = picked.folderId ?? undefined;
      setIsAddingFolder(true);

      try {
        const result = await scanServerFolder(false, targetFolderId);
        if (targetFolderId && result.folders.length > 0) {
          const addedSummary = result.folders[0];
          setFolders((prev) => {
            const without = prev.filter((f) => f.id !== addedSummary.id);
            return [...without, addedSummary];
          });
          setItems((prev) => [
            ...prev.filter((item) => item.folderId !== addedSummary.id),
            ...result.items,
          ]);
          setPermissionState((prev) => {
            if (addedSummary.status === 'ok') {
              return 'granted';
            }
            return prev === 'granted' ? 'granted' : 'missing';
          });
        } else {
          setFolders(result.folders);
          setItems(result.items);
          setPermissionState(
            result.folders.length === 0
              ? 'none'
              : result.folders.every((f) => f.status === 'missing')
                ? 'missing'
                : 'granted',
          );
        }
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Unable to scan the added folder.';
        showToast(message);
      } finally {
        setIsAddingFolder(false);
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Unable to open folder picker.';
      setScanError(message);
      showToast(message);
    } finally {
      isPickingFolderRef.current = false;
    }
  }, [applyServerLikes, applyServerSettings, refreshHelperHealth, showToast]);

  const handleRequestRemoveFolder = useCallback((folder: FolderSummary) => {
    setPendingRemoveFolder(folder);
  }, []);

  const handleCancelRemoveFolder = useCallback(() => {
    setPendingRemoveFolder(null);
  }, []);

  const handleConfirmRemoveFolder = useCallback(async () => {
    const target = pendingRemoveFolder;
    if (!target) {
      return;
    }
    setPendingRemoveFolder(null);

    try {
      const res = await removeServerFolder(target.id);
      applyServerLikes(res.state.likes);
      applyServerSettings(res.state.settings);
      searchCacheRef.current.clear();
      relatedCacheRef.current?.clear();
      setHelperSyncNonce((n) => n + 1);
      void refreshHelperHealth();
      window.setTimeout(() => {
        void refreshHelperHealth();
      }, 400);

      const nextFolders = foldersRef.current.filter((f) => f.id !== target.id);
      setFolders(nextFolders);
      setItems((prev) => prev.filter((item) => item.folderId !== target.id));

      if (nextFolders.length === 0) {
        setPermissionState('none');
      } else if (nextFolders.every((f) => f.status === 'missing')) {
        setPermissionState('missing');
      } else {
        setPermissionState('granted');
      }

      const active = currentPageRef.current;
      if (active.scope.kind === 'home' && active.scope.folderFilterId === target.id) {
        replacePage({
          ...active,
          scope: { ...active.scope, folderFilterId: null },
        });
      }

      showToast(`Removed "${target.name}"`);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Unable to remove folder.';
      showToast(message);
    }
  }, [
    applyServerLikes,
    applyServerSettings,
    pendingRemoveFolder,
    refreshHelperHealth,
    replacePage,
    showToast,
  ]);

  const handleRescan = useCallback(() => {
    if (foldersRef.current.length === 0 || permissionStateRef.current === 'scanning') {
      return;
    }
    clearBasicSearchMemoryCache();
    searchCacheRef.current.clear();
    relatedCacheRef.current?.clear();
    disposeAll();
    void runServerScan(true, settingsRef.current.sortOrder === 'random');
    if (helperOnlineRef.current) {
      void triggerHelperScan(helperUrlRef.current).then(() => {
        window.setTimeout(() => {
          void refreshHelperHealth();
        }, 400);
      });
    }
  }, [refreshHelperHealth, runServerScan]);

  const acquireThumbnailSafe = useCallback(async (item: ImageItem) => {
    try {
      return await acquireThumbnail(item);
    } catch {
      return null;
    }
  }, []);

  const handleDimensionsKnown = useCallback(
    (id: string, width: number, height: number) => {
      if (width <= 0 || height <= 0) {
        return;
      }
      pendingRatiosRef.current.set(id, width / height);
      if (ratioRafRef.current !== null) {
        return;
      }

      ratioRafRef.current = window.requestAnimationFrame(() => {
        ratioRafRef.current = null;
        const batch = pendingRatiosRef.current;
        if (batch.size === 0) {
          return;
        }
        const entries = Array.from(batch.entries());
        batch.clear();

        setAspectRatios((prev) => {
          let changed = false;
          for (const [entryId, ratio] of entries) {
            const existing = prev.get(entryId);
            if (existing === undefined || Math.abs(existing - ratio) > 0.001) {
              changed = true;
              break;
            }
          }
          if (!changed) {
            return prev;
          }
          const next = new Map(prev);
          for (const [entryId, ratio] of entries) {
            const existing = next.get(entryId);
            if (existing === undefined || Math.abs(existing - ratio) > 0.001) {
              next.set(entryId, ratio);
            }
          }
          return next;
        });
      });
    },
    [],
  );

  const handleLoadedCountChange = useCallback((count: number) => {
    if (count > loadedCountRef.current) {
      loadedCountRef.current = count;
    }
  }, []);

  const handleToggleLike = useCallback(
    (item: ImageItem) => {
      const wasLiked = likedIdsRef.current.has(item.id);
      const nextLiked = !wasLiked;
      const updatedAt = Date.now();
      const seq = ++likeSeqRef.current;

      pendingLikesRef.current.set(item.id, { liked: nextLiked, seq });

      setLikedIds((prev) => {
        const next = new Set(prev);
        if (nextLiked) {
          next.add(item.id);
        } else {
          next.delete(item.id);
        }
        return next;
      });
      showToast(nextLiked ? 'Added to Liked' : 'Removed from Liked');

      void toggleServerLike(item.id, nextLiked, updatedAt)
        .then((res) => {
          const pending = pendingLikesRef.current.get(item.id);
          if (pending && pending.seq === seq) {
            pendingLikesRef.current.delete(item.id);
          }
          applyServerLikes(res.likes);
        })
        .catch(() => {
          const pending = pendingLikesRef.current.get(item.id);
          if (pending && pending.seq === seq) {
            pendingLikesRef.current.delete(item.id);
          }
        });
    },
    [applyServerLikes, showToast],
  );

  const handleCopyName = useCallback(
    (name: string) => {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard
          .writeText(name)
          .then(() => {
            showToast('Copied file name');
          })
          .catch(() => {
            showToast('Could not copy file name');
          });
      } else {
        showToast('Could not copy file name');
      }
    },
    [showToast],
  );

  const handleUpdateSettings = useCallback(
    (next: MosaicSettings) => {
      const prev = settingsRef.current;
      const updatedAt = Date.now();
      const patch: Partial<MosaicSettings> = {};
      const fieldTimestamps: Partial<Record<keyof MosaicSettings, number>> = {};
      const fieldSeqs: Partial<Record<keyof MosaicSettings, number>> = {};

      if (next.sortOrder !== prev.sortOrder) {
        const seq = ++settingsSeqRef.current;
        patch.sortOrder = next.sortOrder;
        fieldTimestamps.sortOrder = updatedAt;
        fieldSeqs.sortOrder = seq;
        pendingSettingsRef.current.sortOrder = { value: next.sortOrder, seq };
        if (next.sortOrder === 'random') {
          homeFeedSeedRef.current = createRandomSeed();
          setShuffleNonce((n) => n + 1);
        }
      }

      if (next.columnSize !== prev.columnSize) {
        const seq = ++settingsSeqRef.current;
        patch.columnSize = next.columnSize;
        fieldTimestamps.columnSize = updatedAt;
        fieldSeqs.columnSize = seq;
        pendingSettingsRef.current.columnSize = { value: next.columnSize, seq };
      }

      if (next.theme !== prev.theme) {
        const seq = ++settingsSeqRef.current;
        patch.theme = next.theme;
        fieldTimestamps.theme = updatedAt;
        fieldSeqs.theme = seq;
        pendingSettingsRef.current.theme = { value: next.theme, seq };
      }

      const prevMediaFilter = prev.mediaFilter ?? 'all';
      const nextMediaFilter = next.mediaFilter ?? 'all';
      if (nextMediaFilter !== prevMediaFilter) {
        const seq = ++settingsSeqRef.current;
        patch.mediaFilter = nextMediaFilter;
        fieldTimestamps.mediaFilter = updatedAt;
        fieldSeqs.mediaFilter = seq;
        pendingSettingsRef.current.mediaFilter = { value: nextMediaFilter, seq };
        try {
          localStorage.setItem('mosaic-media-filter', nextMediaFilter);
        } catch {
          // ignore storage access errors
        }
      }

      setSettings(next);

      if (Object.keys(patch).length === 0) {
        return;
      }

      void patchServerSettings(patch, fieldTimestamps, updatedAt)
        .then((res) => {
          (Object.keys(fieldSeqs) as (keyof MosaicSettings)[]).forEach((field) => {
            const pending = pendingSettingsRef.current[field];
            if (pending && pending.seq === fieldSeqs[field]) {
              delete pendingSettingsRef.current[field];
            }
          });
          applyServerSettings(res.settings);
        })
        .catch(() => {
          (Object.keys(fieldSeqs) as (keyof MosaicSettings)[]).forEach((field) => {
            const pending = pendingSettingsRef.current[field];
            if (pending && pending.seq === fieldSeqs[field]) {
              delete pendingSettingsRef.current[field];
            }
          });
        });
    },
    [applyServerSettings],
  );

  const handleSelectTab = useCallback(
    (tab: NavTab) => {
      const current = currentPageRef.current;
      if (current.type === 'feed' && current.tab === tab) {
        return;
      }

      const sortOrder = settingsRef.current.sortOrder;
      if (tab === 'home') {
        const nextPage: PageSnapshot = {
          mosaicHistory: true,
          pageId: createPageId(),
          type: 'feed',
          tab: 'home',
          imageId: null,
          sortOrder,
          randomSeed: homeFeedSeedRef.current,
          scope: { kind: 'home', folderFilterId: null, searchQuery: '' },
          scrollY: 0,
          loadedCount: INITIAL_LOADED_COUNT,
        };
        pushPage(nextPage);
        return;
      }

      const scope: PageCollectionScope =
        tab === 'liked'
          ? { kind: 'liked', searchQuery: '' }
          : { kind: 'home', folderFilterId: null, searchQuery: '' };

      pushPage({
        mosaicHistory: true,
        pageId: createPageId(),
        type: 'feed',
        tab,
        imageId: null,
        sortOrder,
        randomSeed: createRandomSeed(),
        scope,
        scrollY: 0,
        loadedCount: INITIAL_LOADED_COUNT,
      });
    },
    [pushPage],
  );

  const handleSelectFolder = useCallback(
    (targetFolderId: string) => {
      const targetFolder = foldersRef.current.find((f) => f.id === targetFolderId);
      if (targetFolder && targetFolder.status === 'missing') {
        showToast('Folder not found on disk');
        return;
      }
      if (settingsRef.current.sortOrder === 'random') {
        setShuffleNonce((n) => n + 1);
      }
      pushPage({
        mosaicHistory: true,
        pageId: createPageId(),
        type: 'feed',
        tab: 'home',
        imageId: null,
        sortOrder: settingsRef.current.sortOrder,
        randomSeed: createRandomSeed(),
        scope: {
          kind: 'home',
          folderFilterId: targetFolderId,
          searchQuery: '',
        },
        scrollY: 0,
        loadedCount: INITIAL_LOADED_COUNT,
      });
    },
    [pushPage, showToast],
  );

  const handleOpenItem = useCallback(
    (item: ImageItem, initialLargeView = false) => {
      const current = currentPageRef.current;
      // Ignore clicking the pin that is already open (prevents duplicate history entries).
      if (current.type === 'image' && current.imageId === item.id && !initialLargeView) {
        return;
      }

      const nextPageId = createPageId();
      const normalizedRel = normalizeRelPath(item.relativePath);
      const nextScope: PageCollectionScope =
        current.tab === 'liked' || current.scope.kind === 'liked'
          ? { kind: 'liked', searchQuery: current.scope.searchQuery }
          : {
              kind: 'home',
              folderFilterId: current.scope.folderFilterId,
              searchQuery: current.scope.searchQuery,
            };

      if (nextScope.kind === 'liked') {
        const currentLikedSnapshot =
          current.type === 'image'
            ? likedPageSnapshotRef.current.get(current.pageId) ?? likedIdsRef.current
            : likedIdsRef.current;
        likedPageSnapshotRef.current.set(nextPageId, new Set(currentLikedSnapshot));
      }

      pushPage({
        mosaicHistory: true,
        pageId: nextPageId,
        type: 'image',
        tab: nextScope.kind === 'liked' ? 'liked' : 'home',
        imageId: item.id,
        folderId: item.folderId,
        relPath: normalizedRel,
        sortOrder: settingsRef.current.sortOrder,
        randomSeed: createRandomSeed(),
        scope: nextScope,
        scrollY: 0,
        loadedCount: RELATED_PAGE_SIZE,
        initialLargeView,
      });
    },
    [pushPage],
  );

  const handleOpenDefault = useCallback(
    (item: ImageItem) => {
      handleOpenItem(item, false);
    },
    [handleOpenItem],
  );

  const handleOpenFullSize = useCallback(
    (item: ImageItem) => {
      handleOpenItem(item, true);
    },
    [handleOpenItem],
  );

  const handleBackFromExpanded = useCallback(() => {
    if (window.history.length > 1) {
      window.history.back();
      return;
    }
    const current = currentPageRef.current;
    replacePage({
      mosaicHistory: true,
      pageId: createPageId(),
      type: 'feed',
      tab: current.scope.kind === 'liked' ? 'liked' : 'home',
      imageId: null,
      sortOrder: settingsRef.current.sortOrder,
      randomSeed:
        current.scope.kind === 'liked' ? createRandomSeed() : homeFeedSeedRef.current,
      scope: current.scope,
      scrollY: current.scope.kind === 'home' ? homeFeedScrollRef.current : 0,
      loadedCount: INITIAL_LOADED_COUNT,
    });
  }, [replacePage]);

  const commitSearchQuery = useCallback(
    (val: string, forceRefresh = false, correct = true) => {
      const current = currentPageRef.current;
      const updated: PageSnapshot = {
        ...current,
        scrollY: current.type === 'feed' ? 0 : current.scrollY,
        scope:
          current.scope.kind === 'liked'
            ? { kind: 'liked', searchQuery: val, correct }
            : { ...current.scope, searchQuery: val, correct },
      };
      replacePage(updated);
      if (forceRefresh) {
        setSearchNonce((n) => n + 1);
      }
      if (current.type === 'feed' && typeof window !== 'undefined') {
        window.scrollTo({ top: 0, behavior: 'auto' });
      }
    },
    [replacePage],
  );

  const handleSearchChange = useCallback(
    (val: string) => {
      setSearchDraft(val);
      if (searchDebounceRef.current !== null) {
        window.clearTimeout(searchDebounceRef.current);
        searchDebounceRef.current = null;
      }

      if (!val.trim()) {
        searchAbortRef.current?.abort();
        loadMoreAbortRef.current?.abort();
        setBasicProgress(null);
        setActiveSearch(null);
        commitSearchQuery('');
        return;
      }

      searchDebounceRef.current = window.setTimeout(() => {
        searchDebounceRef.current = null;
        commitSearchQuery(val, true);
      }, SEARCH_DEBOUNCE_MS);
    },
    [commitSearchQuery],
  );

  const handleSearchClear = useCallback(() => {
    if (searchDebounceRef.current !== null) {
      window.clearTimeout(searchDebounceRef.current);
      searchDebounceRef.current = null;
    }
    searchAbortRef.current?.abort();
    loadMoreAbortRef.current?.abort();
    setSearchDraft('');
    setBasicProgress(null);
    setActiveSearch(null);
    commitSearchQuery('');
  }, [commitSearchQuery]);

  const handleClearFolderFilter = useCallback(() => {
    const current = currentPageRef.current;
    if (current.scope.kind !== 'home' || current.scope.folderFilterId === null) {
      return;
    }
    if (settingsRef.current.sortOrder === 'random') {
      setShuffleNonce((n) => n + 1);
    }
    const updated: PageSnapshot = {
      ...current,
      scope: { ...current.scope, folderFilterId: null },
    };
    replacePage(updated);
  }, [replacePage]);

  const handleSearchSubmit = useCallback(
    (submittedQuery?: string) => {
      if (searchDebounceRef.current !== null) {
        window.clearTimeout(searchDebounceRef.current);
        searchDebounceRef.current = null;
      }
      const val = submittedQuery !== undefined ? submittedQuery : searchDraftRef.current;
      if (submittedQuery !== undefined) {
        setSearchDraft(val);
      }
      const current = currentPageRef.current;
      if (current.type === 'image') {
        pushPage({
          mosaicHistory: true,
          pageId: createPageId(),
          type: 'feed',
          tab: current.scope.kind === 'liked' ? 'liked' : 'home',
          imageId: null,
          sortOrder: settingsRef.current.sortOrder,
          randomSeed:
            current.scope.kind === 'liked' ? createRandomSeed() : homeFeedSeedRef.current,
          scope:
            current.scope.kind === 'liked'
              ? { kind: 'liked', searchQuery: val, correct: true }
              : { ...current.scope, searchQuery: val, correct: true },
          scrollY: 0,
          loadedCount: INITIAL_LOADED_COUNT,
        });
        if (val.trim()) {
          setSearchNonce((n) => n + 1);
        }
        return;
      }
      commitSearchQuery(val, val.trim().length > 0, true);
    },
    [commitSearchQuery, pushPage],
  );

  const handleSearchInstead = useCallback(
    (originalQuery: string) => {
      if (searchDebounceRef.current !== null) {
        window.clearTimeout(searchDebounceRef.current);
        searchDebounceRef.current = null;
      }
      setSearchDraft(originalQuery);
      const current = currentPageRef.current;
      pushPage({
        ...current,
        pageId: createPageId(),
        scrollY: current.type === 'feed' ? 0 : current.scrollY,
        scope:
          current.scope.kind === 'liked'
            ? { kind: 'liked', searchQuery: originalQuery, correct: false }
            : { ...current.scope, searchQuery: originalQuery, correct: false },
      });
      setSearchNonce((n) => n + 1);
    },
    [pushPage],
  );

  const handleApplyDidYouMean = useCallback(
    (suggestedQuery: string) => {
      const cleaned = suggestedQuery.trim();
      if (cleaned.length >= 2) {
        addRecentSearch(cleaned);
        setRecentSaveNonce((n) => n + 1);
      }
      handleSearchSubmit(cleaned);
    },
    [handleSearchSubmit],
  );

  const currentLikedCollectionSet = useMemo(() => {
    if (currentPage.type === 'image' && currentPage.scope.kind === 'liked') {
      return likedPageSnapshotRef.current.get(currentPage.pageId) ?? likedIds;
    }
    return likedIds;
  }, [currentPage.pageId, currentPage.scope.kind, currentPage.type, likedIds]);

  const mediaFilter: MediaFilter = settings.mediaFilter ?? 'all';
  const { stopPreview } = useGridPreview();

  const currentFolderFilterId =
    currentPage.scope.kind === 'home' ? currentPage.scope.folderFilterId : null;

  // Stop any active grid preview on page, detail view, tab, filter, search, or sort changes.
  useEffect(() => {
    stopPreview();
  }, [
    stopPreview,
    currentPage.pageId,
    currentPage.type,
    currentPage.tab,
    currentPage.imageId,
    currentPage.sortOrder,
    settings.sortOrder,
    currentPage.scope.kind,
    currentPage.scope.searchQuery,
    currentFolderFilterId,
    mediaFilter,
    shuffleNonce,
    searchNonce,
  ]);

  const handleMediaFilterChange = useCallback(
    (nextFilter: MediaFilter) => {
      pauseActiveVideo();
      const prev = settingsRef.current;
      const mediaChanged = (prev.mediaFilter ?? 'all') !== nextFilter;
      if (mediaChanged) {
        handleUpdateSettings({ ...prev, mediaFilter: nextFilter });
      }
      const current = currentPageRef.current;
      if (typeof window !== 'undefined') {
        window.history.replaceState(current, '', buildPageUrl(current, nextFilter));
      }
      if (typeof window !== 'undefined') {
        window.scrollTo({ top: 0 });
      }
    },
    [handleUpdateSettings],
  );

  const scopeMediaCounts = useMemo(() => {
    let imageCount = 0;
    let videoCount = 0;
    const scope = currentPage.scope;
    for (const item of items) {
      if (scope.kind === 'liked') {
        if (!currentLikedCollectionSet.has(item.id)) {
          continue;
        }
      } else if (scope.folderFilterId !== null && item.folderId !== scope.folderFilterId) {
        continue;
      }
      if (isVideoItem(item)) {
        videoCount += 1;
      } else {
        imageCount += 1;
      }
    }
    return {
      all: imageCount + videoCount,
      image: imageCount,
      video: videoCount,
    };
  }, [currentLikedCollectionSet, currentPage.scope, items]);

  const activeFolderFilterId =
    currentPage.scope.kind === 'home' ? currentPage.scope.folderFilterId : null;

  const mapHelperResultsToItems = useCallback(
    (
      results: { rel_path: string; folder_path?: string; folder_key?: string }[],
      folderFilterId: string | null,
      seenIds?: Set<string>,
    ): { mapped: ImageItem[]; missing: number } => {
      const mapped: ImageItem[] = [];
      let missing = 0;
      const seen = seenIds ?? new Set<string>();

      for (const entry of results) {
        if (!entry || typeof entry.rel_path !== 'string') {
          missing += 1;
          continue;
        }
        const rel = normalizeRelPath(entry.rel_path);
        const relLower = rel.toLowerCase();
        const rawFolder =
          typeof entry.folder_key === 'string' && entry.folder_key.trim()
            ? entry.folder_key
            : typeof entry.folder_path === 'string' && entry.folder_path.trim()
              ? entry.folder_path
              : '';
        const hasExplicitFolder = rawFolder.length > 0;
        const entryFolderNorm = hasExplicitFolder ? normalizeDiskPathKey(rawFolder) : '';
        const entryFolderId = entryFolderNorm
          ? folderIdByNormalizedPath.get(entryFolderNorm) ?? null
          : null;

        // If backend provided a folder_path/key that is no longer in our active folder list, drop it cleanly.
        if (hasExplicitFolder && entryFolderId === null) {
          missing += 1;
          continue;
        }

        if (folderFilterId !== null && entryFolderId !== null && entryFolderId !== folderFilterId) {
          continue;
        }

        const effectiveFolderId = entryFolderId ?? folderFilterId;
        const found =
          effectiveFolderId !== null
            ? itemsByRelPath.byFolderExact.get(`${effectiveFolderId}:${rel}`) ??
              itemsByRelPath.byFolderLower.get(`${effectiveFolderId}:${relLower}`)
            : itemsByRelPath.exact.get(rel) ?? itemsByRelPath.lower.get(relLower);

        if (!found) {
          missing += 1;
          continue;
        }
        if (seen.has(found.id)) {
          continue;
        }
        seen.add(found.id);
        mapped.push(found);
      }

      return { mapped, missing };
    },
    [folderIdByNormalizedPath, itemsByRelPath],
  );

  // Sync draft when navigating across tabs/pages that reset searchQuery.
  useEffect(() => {
    if (currentPage.type === 'feed' && searchDebounceRef.current === null) {
      setSearchDraft(currentPage.scope.searchQuery);
    }
  }, [currentPage.pageId, currentPage.scope.searchQuery, currentPage.type]);

  // Execute Smart (helper) or Basic (JSON sidecar) search when committed query changes.
  useEffect(() => {
    const trimmed = currentPage.scope.searchQuery.trim();
    if (!trimmed) {
      searchAbortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
      setActiveSearch(null);
      setBasicProgress(null);
      return;
    }

    if (items.length === 0 || permissionState !== 'granted') {
      return;
    }

    const correctEnabled = currentPage.scope.correct !== false;
    const folderKey = activeFolderFilterId ?? 'all';
    const cacheKey = `${folderIdsSignature}|${helperSyncNonce}|${folderKey}|${mediaFilter}|${correctEnabled ? '1' : '0'}|${trimmed.toLowerCase()}`;
    const isExplicitSearch = searchNonce !== lastExecutedNonceRef.current;
    lastExecutedNonceRef.current = searchNonce;

    const cached = searchCacheRef.current.get(cacheKey);
    if (!isExplicitSearch && cached && cached.folderSig === folderIdsSignature && cached.mode === 'smart') {
      setActiveSearch((prev) => (prev === cached ? prev : cached));
      return;
    }

    // Wait for the very first health probe on fresh URL load (?q=...) before deciding mode.
    if (!helperChecked && !isExplicitSearch) {
      return;
    }

    searchAbortRef.current?.abort();
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;

    const runBasicFallback = async () => {
      if (controller.signal.aborted) {
        return;
      }
      setActiveSearch((prev) => ({
        cacheKey,
        query: trimmed,
        mode: 'basic',
        folderSig: folderIdsSignature,
        items: prev && prev.cacheKey === cacheKey ? prev.items : [],
        total: prev && prev.cacheKey === cacheKey ? prev.total : 0,
        rawOffset: 0,
        missingCount: 0,
        loading: true,
        loadingMore: false,
        originalQuery: trimmed,
        correctedQuery: null,
        correctionApplied: false,
        didYouMean: null,
      }));

      const folderIds = foldersRef.current
        .filter((f) => f.status === 'ok')
        .map((f) => f.id);
      await ensureBasicSearchIndex(folderIds, setBasicProgress, controller.signal);
      if (controller.signal.aborted) {
        return;
      }

      const basicRes = runBasicTextSearchWithCorrection(
        itemsRef.current,
        trimmed,
        correctEnabled,
      );
      const resultState: SearchResultState = {
        cacheKey,
        query: trimmed,
        mode: 'basic',
        folderSig: folderIdsSignature,
        items: basicRes.items,
        total: basicRes.items.length,
        rawOffset: basicRes.items.length,
        missingCount: 0,
        loading: false,
        loadingMore: false,
        originalQuery: basicRes.originalQuery,
        correctedQuery: basicRes.correctedQuery,
        correctionApplied: basicRes.correctionApplied,
        didYouMean: basicRes.didYouMean,
      };
      setActiveSearch(resultState);
    };

    // Always try Smart search on each new search (falls back to Basic only if unreachable).
    setBasicProgress(null);
    setActiveSearch((prev) => ({
      cacheKey,
      query: trimmed,
      mode: 'smart',
      folderSig: folderIdsSignature,
      items: prev && prev.cacheKey === cacheKey ? prev.items : [],
      total: prev && prev.cacheKey === cacheKey ? prev.total : 0,
      rawOffset: 0,
      missingCount: 0,
      loading: true,
      loadingMore: false,
      originalQuery: trimmed,
      correctedQuery: null,
      correctionApplied: false,
      didYouMean: null,
    }));

    const isFirstSearch = !firstSearchDoneRef.current;
    queryHelperSearch(
      helperUrlRef.current,
      trimmed,
      0,
      SEARCH_PAGE_SIZE,
      controller.signal,
      { kind: mediaFilter, isFirstSearch, correct: correctEnabled },
    )
      .then((res) => {
        if (controller.signal.aborted) {
          return;
        }
        firstSearchDoneRef.current = true;
        if (!helperOnlineRef.current) {
          setHelperOnline(true);
          void refreshHelperHealth();
        }
        const { mapped, missing } = mapHelperResultsToItems(
          res.results,
          activeFolderFilterId,
        );
        const resultState: SearchResultState = {
          cacheKey,
          query: trimmed,
          mode: 'smart',
          folderSig: folderIdsSignature,
          items: mapped,
          total: res.total,
          rawOffset: res.results.length,
          missingCount: missing,
          loading: false,
          loadingMore: false,
          originalQuery: res.original_query ?? trimmed,
          correctedQuery: res.corrected_query ?? null,
          correctionApplied: Boolean(res.correction_applied),
          didYouMean: res.did_you_mean ?? null,
        };
        // Never cache empty results produced while CLIP is still loading or folders are still indexing
        const visualReady = res.visual_ready !== false;
        const shouldCache = !(res.total === 0 && (!visualReady || isAnyFolderIndexing));
        if (shouldCache) {
          searchCacheRef.current.set(cacheKey, resultState);
        }
        setActiveSearch(resultState);
      })
      .catch(async (err) => {
        if (controller.signal.aborted) {
          return;
        }
        if (err instanceof HelperTimeoutError) {
          // Only fall back if the helper is actually unreachable; if it's alive/warming up, keep Smart mode.
          const health = await checkHelperHealth(helperUrlRef.current, controller.signal);
          if (controller.signal.aborted) {
            return;
          }
          if (health) {
            setHelperOnline(true);
            setHelperHealth(health);
            setActiveSearch((prev) =>
              prev && prev.cacheKey === cacheKey ? { ...prev, loading: false } : prev,
            );
            return;
          }
        }
        // Helper is really unreachable: fall back to Basic for this search; next search retries Smart.
        setHelperOnline(false);
        setHelperHealth(null);
        setHelperStatus(null);
        void runBasicFallback();
      });

    return () => {
      controller.abort();
    };
  }, [
    activeFolderFilterId,
    currentPage.scope.correct,
    currentPage.scope.searchQuery,
    folderIdsSignature,
    helperChecked,
    helperSyncNonce,
    isAnyFolderIndexing,
    items.length,
    mapHelperResultsToItems,
    mediaFilter,
    permissionState,
    refreshHelperHealth,
    searchNonce,
  ]);

  const handleLoadMoreSearch = useCallback(() => {
    if (
      !activeSearch ||
      activeSearch.mode !== 'smart' ||
      activeSearch.loading ||
      activeSearch.loadingMore ||
      activeSearch.rawOffset >= activeSearch.total
    ) {
      return;
    }

    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;

    const targetCacheKey = activeSearch.cacheKey;
    const targetQuery = activeSearch.query;
    const startOffset = activeSearch.rawOffset;

    setActiveSearch((prev) =>
      prev && prev.cacheKey === targetCacheKey ? { ...prev, loadingMore: true } : prev,
    );

    queryHelperSearch(
      helperUrlRef.current,
      targetQuery,
      startOffset,
      SEARCH_PAGE_SIZE,
      controller.signal,
      { kind: mediaFilter, correct: currentPageRef.current.scope.correct !== false },
    )
      .then((res) => {
        if (controller.signal.aborted) {
          return;
        }
        setActiveSearch((prev) => {
          if (!prev || prev.cacheKey !== targetCacheKey) {
            return prev;
          }
          const seenIds = new Set(prev.items.map((it) => it.id));
          const { mapped, missing } = mapHelperResultsToItems(
            res.results,
            activeFolderFilterId,
            seenIds,
          );
          const nextState: SearchResultState = {
            ...prev,
            items: [...prev.items, ...mapped],
            total: res.total,
            rawOffset: startOffset + res.results.length,
            missingCount: prev.missingCount + missing,
            loadingMore: false,
          };
          searchCacheRef.current.set(targetCacheKey, nextState);
          return nextState;
        });
      })
      .catch(() => {
        if (controller.signal.aborted) {
          return;
        }
        setHelperOnline(false);
        setHelperHealth(null);
        setHelperStatus(null);
        setActiveSearch((prev) =>
          prev && prev.cacheKey === targetCacheKey ? { ...prev, loadingMore: false } : prev,
        );
      });
  }, [activeFolderFilterId, activeSearch, mapHelperResultsToItems, mediaFilter]);

  // Infinite scroll trigger for Smart search pagination.
  const canLoadMoreSearch = Boolean(
    currentPage.type === 'feed' &&
      currentPage.scope.searchQuery.trim() &&
      activeSearch &&
      activeSearch.mode === 'smart' &&
      !activeSearch.loading &&
      activeSearch.rawOffset < activeSearch.total,
  );

  useEffect(() => {
    if (!canLoadMoreSearch) {
      return;
    }
    const sentinel = loadMoreSentinelRef.current;
    if (!sentinel || typeof IntersectionObserver === 'undefined') {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          handleLoadMoreSearch();
        }
      },
      { rootMargin: '400px' },
    );
    observer.observe(sentinel);
    return () => {
      observer.disconnect();
    };
  }, [canLoadMoreSearch, handleLoadMoreSearch]);

  // Fresh in-memory Fisher-Yates shuffle on every load/refresh, folder change,
  // rescan, or sort switch to random. Never persisted to localStorage or history.
  const randomRanks = useMemo(() => {
    const ranks = new Map<string, number>();
    if (currentPage.sortOrder !== 'random' || items.length === 0) {
      return ranks;
    }
    const shuffled = fisherYatesShuffle(items);
    for (let i = 0; i < shuffled.length; i += 1) {
      ranks.set(shuffled[i].id, i);
    }
    return ranks;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, currentPage.sortOrder, shuffleNonce, activeFolderFilterId]);

  const orderedPageCollection = useMemo(() => {
    const trimmed = currentPage.scope.searchQuery.trim();
    if (trimmed) {
      if (!activeSearch || activeSearch.query.toLowerCase() !== trimmed.toLowerCase()) {
        return [];
      }
      // Preserve exact order returned by Smart or Basic search; only apply scope & media filter.
      return activeSearch.items.filter((item) => {
        if (currentPage.scope.kind === 'liked') {
          if (!currentLikedCollectionSet.has(item.id)) {
            return false;
          }
        } else if (
          currentPage.scope.folderFilterId !== null &&
          item.folderId !== currentPage.scope.folderFilterId
        ) {
          return false;
        }
        return matchesMediaFilter(item, mediaFilter);
      });
    }

    const filtered = filterItemsByScope(
      items,
      currentPage.scope,
      currentLikedCollectionSet,
      mediaFilter,
    );
    return sortItemsWithMode(
      filtered,
      currentPage.sortOrder,
      randomRanks,
    );
  }, [
    activeSearch,
    currentLikedCollectionSet,
    currentPage.scope,
    currentPage.sortOrder,
    items,
    mediaFilter,
    randomRanks,
  ]);

  const expandedItem = useMemo(() => {
    if (currentPage.type !== 'image' || !currentPage.imageId) {
      return null;
    }
    return itemsById.get(currentPage.imageId) ?? null;
  }, [currentPage.imageId, currentPage.type, itemsById]);

  const expandedRelPath = useMemo(() => {
    if (!expandedItem) {
      return null;
    }
    return normalizeRelPath(expandedItem.relativePath);
  }, [expandedItem]);

  // Fetch /related from the helper (with LRU cache + sessionStorage + Basic fallback).
  useEffect(() => {
    if (currentPage.type !== 'image' || !expandedItem || !expandedRelPath) {
      relatedAbortRef.current?.abort();
      relatedLoadMoreAbortRef.current?.abort();
      activeRelatedCacheKeyRef.current = null;
      return;
    }

    if (items.length === 0 || permissionState !== 'granted') {
      return;
    }

    const expandedFolderPath = folderPathById.get(expandedItem.folderId);
    const cacheKey = buildRelatedCacheKey(
      `${folderIdsSignature}:${helperSyncNonce}:${expandedItem.folderId}`,
      mediaFilter,
      expandedRelPath,
    );
    activeRelatedCacheKeyRef.current = cacheKey;
    const cache = relatedCacheRef.current;
    const cached = cache?.get(cacheKey) ?? null;

    // Restore from cache instantly without calling the helper or reshuffling.
    // Only bypass a cached Basic entry when Smart search is now confirmed online.
    if (cached && !(cached.mode === 'basic' && helperOnline)) {
      const restoredItems: ImageItem[] = [];
      const seen = new Set<string>([expandedItem.id]);
      for (const id of cached.itemIds) {
        if (seen.has(id)) continue;
        const found = itemsById.get(id);
        if (found) {
          seen.add(id);
          restoredItems.push(found);
        }
      }
      if (restoredItems.length > 0 || cached.total === 0) {
        relatedAbortRef.current?.abort();
        relatedLoadMoreAbortRef.current?.abort();
        setActiveRelated({
          cacheKey,
          itemId: expandedItem.id,
          folderId: expandedItem.folderId,
          relPath: expandedRelPath,
          mode: cached.mode,
          folderSig: folderIdsSignature,
          items: restoredItems,
          total: cached.total,
          rawOffset: cached.rawOffset,
          loading: false,
          loadingMore: false,
        });
        return;
      }
    }

    // Wait for initial health probe on fresh page load before deciding Basic fallback.
    if (!helperChecked) {
      setActiveRelated({
        cacheKey,
        itemId: expandedItem.id,
        folderId: expandedItem.folderId,
        relPath: expandedRelPath,
        mode: 'smart',
        folderSig: folderIdsSignature,
        items: [],
        total: 0,
        rawOffset: 0,
        loading: true,
        loadingMore: false,
      });
      return;
    }

    relatedAbortRef.current?.abort();
    relatedLoadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    relatedAbortRef.current = controller;

    const runBasicRelatedFallback = async () => {
      if (controller.signal.aborted) {
        return;
      }
      setActiveRelated({
        cacheKey,
        itemId: expandedItem.id,
        folderId: expandedItem.folderId,
        relPath: expandedRelPath,
        mode: 'basic',
        folderSig: folderIdsSignature,
        items: [],
        total: 0,
        rawOffset: 0,
        loading: true,
        loadingMore: false,
      });

      const folderIds = foldersRef.current
        .filter((f) => f.status === 'ok')
        .map((f) => f.id);
      await ensureBasicSearchIndex(folderIds, undefined, controller.signal);
      if (controller.signal.aborted) {
        return;
      }

      const basicMatches = runBasicRelatedSearch(itemsRef.current, expandedItem).filter(
        (cand) => cand.id !== expandedItem.id && matchesMediaFilter(cand, mediaFilter),
      );
      const resultState: RelatedResultState = {
        cacheKey,
        itemId: expandedItem.id,
        folderId: expandedItem.folderId,
        relPath: expandedRelPath,
        mode: 'basic',
        folderSig: folderIdsSignature,
        items: basicMatches,
        total: basicMatches.length,
        rawOffset: basicMatches.length,
        loading: false,
        loadingMore: false,
      };
      cache?.set({
        key: cacheKey,
        relPath: expandedRelPath,
        itemIds: basicMatches.map((it) => it.id),
        total: basicMatches.length,
        rawOffset: basicMatches.length,
        mode: 'basic',
        scrollY: currentPageRef.current.scrollY,
        updatedAt: Date.now(),
      });
      setActiveRelated(resultState);
    };

    setActiveRelated({
      cacheKey,
      itemId: expandedItem.id,
      folderId: expandedItem.folderId,
      relPath: expandedRelPath,
      mode: 'smart',
      folderSig: folderIdsSignature,
      items: [],
      total: 0,
      rawOffset: 0,
      loading: true,
      loadingMore: false,
    });

    queryHelperRelated(
      helperUrlRef.current,
      expandedRelPath,
      0,
      RELATED_PAGE_SIZE,
      controller.signal,
      { kind: mediaFilter, folderPath: expandedFolderPath },
    )
      .then((res) => {
        if (controller.signal.aborted) {
          return;
        }
        if (!helperOnlineRef.current) {
          setHelperOnline(true);
          void refreshHelperHealth();
        }
        const seenIds = new Set<string>([expandedItem.id]);
        const { mapped } = mapHelperResultsToItems(res.results, null, seenIds);
        const resultState: RelatedResultState = {
          cacheKey,
          itemId: expandedItem.id,
          folderId: expandedItem.folderId,
          relPath: expandedRelPath,
          mode: 'smart',
          folderSig: folderIdsSignature,
          items: mapped,
          total: res.total,
          rawOffset: res.results.length,
          loading: false,
          loadingMore: false,
        };
        cache?.set({
          key: cacheKey,
          relPath: expandedRelPath,
          itemIds: mapped.map((it) => it.id),
          total: res.total,
          rawOffset: res.results.length,
          mode: 'smart',
          scrollY: currentPageRef.current.scrollY,
          updatedAt: Date.now(),
        });
        setActiveRelated(resultState);
      })
      .catch(async (err) => {
        if (controller.signal.aborted) {
          return;
        }
        if (err instanceof HelperNotFoundError) {
          // Item isn't indexed yet: show empty Smart state without declaring helper offline.
          setActiveRelated({
            cacheKey,
            itemId: expandedItem.id,
            folderId: expandedItem.folderId,
            relPath: expandedRelPath,
            mode: 'smart',
            folderSig: folderIdsSignature,
            items: [],
            total: 0,
            rawOffset: 0,
            loading: false,
            loadingMore: false,
          });
          return;
        }
        if (err instanceof HelperTimeoutError) {
          const health = await checkHelperHealth(helperUrlRef.current, controller.signal);
          if (controller.signal.aborted) {
            return;
          }
          if (health) {
            setHelperOnline(true);
            setHelperHealth(health);
            setActiveRelated((prev) =>
              prev && prev.cacheKey === cacheKey ? { ...prev, loading: false } : prev,
            );
            return;
          }
        }
        setHelperOnline(false);
        setHelperHealth(null);
        setHelperStatus(null);
        void runBasicRelatedFallback();
      });

    return () => {
      controller.abort();
    };
  }, [
    currentPage.type,
    expandedItem,
    expandedRelPath,
    folderIdsSignature,
    folderPathById,
    helperChecked,
    helperOnline,
    helperSyncNonce,
    items.length,
    itemsById,
    mapHelperResultsToItems,
    mediaFilter,
    permissionState,
    refreshHelperHealth,
  ]);

  const handleLoadMoreRelated = useCallback(() => {
    if (
      !expandedItem ||
      !expandedRelPath ||
      !activeRelated ||
      activeRelated.mode !== 'smart' ||
      activeRelated.loading ||
      activeRelated.loadingMore ||
      activeRelated.rawOffset >= activeRelated.total
    ) {
      return;
    }

    relatedLoadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    relatedLoadMoreAbortRef.current = controller;

    const targetCacheKey = activeRelated.cacheKey;
    const targetRelPath = activeRelated.relPath;
    const startOffset = activeRelated.rawOffset;

    setActiveRelated((prev) =>
      prev && prev.cacheKey === targetCacheKey ? { ...prev, loadingMore: true } : prev,
    );

    queryHelperRelated(
      helperUrlRef.current,
      targetRelPath,
      startOffset,
      RELATED_PAGE_SIZE,
      controller.signal,
      { kind: mediaFilter, folderPath: folderPathById.get(expandedItem.folderId) },
    )
      .then((res) => {
        if (controller.signal.aborted) {
          return;
        }
        setActiveRelated((prev) => {
          if (!prev || prev.cacheKey !== targetCacheKey) {
            return prev;
          }
          const seenIds = new Set<string>([
            expandedItem.id,
            ...prev.items.map((it) => it.id),
          ]);
          const { mapped } = mapHelperResultsToItems(res.results, null, seenIds);
          const merged = [...prev.items, ...mapped];
          const nextRawOffset = startOffset + res.results.length;
          const nextState: RelatedResultState = {
            ...prev,
            items: merged,
            total: res.total,
            rawOffset: nextRawOffset,
            loadingMore: false,
          };
          relatedCacheRef.current?.set({
            key: targetCacheKey,
            relPath: targetRelPath,
            itemIds: merged.map((it) => it.id),
            total: res.total,
            rawOffset: nextRawOffset,
            mode: 'smart',
            scrollY: window.scrollY,
            updatedAt: Date.now(),
          });
          return nextState;
        });
      })
      .catch(() => {
        if (controller.signal.aborted) {
          return;
        }
        setActiveRelated((prev) =>
          prev && prev.cacheKey === targetCacheKey ? { ...prev, loadingMore: false } : prev,
        );
      });
  }, [activeRelated, expandedItem, expandedRelPath, folderPathById, mapHelperResultsToItems, mediaFilter]);

  const activeRelatedForCurrent = useMemo(() => {
    if (!expandedItem || !activeRelated || activeRelated.itemId !== expandedItem.id) {
      return null;
    }
    return activeRelated;
  }, [activeRelated, expandedItem]);

  const canLoadMoreRelated = Boolean(
    currentPage.type === 'image' &&
      activeRelatedForCurrent &&
      activeRelatedForCurrent.mode === 'smart' &&
      !activeRelatedForCurrent.loading &&
      activeRelatedForCurrent.rawOffset < activeRelatedForCurrent.total,
  );

  const activeFolderFilterLabel = useMemo(() => {
    if (currentPage.scope.kind !== 'home' || currentPage.scope.folderFilterId === null) {
      return null;
    }
    const targetId = currentPage.scope.folderFilterId;
    const found = folders.find((f) => f.id === targetId);
    return found?.name ?? 'Folder';
  }, [currentPage.scope, folders]);

  const visibleLikedCount = useMemo(
    () => items.reduce((acc, item) => acc + (likedIds.has(item.id) ? 1 : 0), 0),
    [items, likedIds],
  );

  const activeTab = currentPage.tab;
  const searchQuery = currentPage.scope.searchQuery;
  const normalizedQuery = searchQuery.trim().toLowerCase();

  const renderContent = () => {
    if (activeTab === 'settings') {
      return (
        <SettingsView
          folders={folders}
          imageCount={items.length}
          settings={settings}
          isScanning={permissionState === 'scanning'}
          isAddingFolder={isAddingFolder}
          onAddFolder={handleAddFolder}
          onRescan={handleRescan}
          onRequestRemoveFolder={handleRequestRemoveFolder}
          onUpdateSettings={handleUpdateSettings}
          helperUrl={helperUrl}
          helperOnline={helperOnline}
          helperHealth={helperHealth}
          helperStatus={helperStatus}
          helperDevStatus={helperDevStatus}
          indexBarState={indexBarState}
          activeTab={settingsTab}
          onTabChange={setSettingsTab}
          onUpdateHelperUrl={handleUpdateHelperUrl}
          onScanNewFiles={handleScanNewFiles}
          onPauseHelper={handlePauseHelper}
          onResumeHelper={handleResumeHelper}
        />
      );
    }

    if (activeTab === 'folders' && currentPage.type !== 'image') {
      if (isInitializing) {
        return <EmptyState variant="scanning" />;
      }
      return (
        <FoldersView
          folders={folders}
          itemsById={itemsById}
          columnSize={settings.columnSize}
          isAddingFolder={isAddingFolder}
          acquireThumbnail={acquireThumbnailSafe}
          releaseThumbnail={releaseThumbnail}
          cancelPending={cancelPending}
          onSelectFolder={handleSelectFolder}
          onAddFolder={handleAddFolder}
          onRequestRemoveFolder={handleRequestRemoveFolder}
        />
      );
    }

    if (isInitializing || (permissionState === 'scanning' && !isAddingFolder)) {
      return <EmptyState variant="scanning" />;
    }

    if (permissionState === 'none') {
      return (
        <EmptyState
          variant="no-folder"
          errorMessage={scanError}
          onPickFolder={handleAddFolder}
        />
      );
    }

    if (permissionState === 'missing') {
      return (
        <EmptyState
          variant="folder-missing"
          folderName={folders.length === 1 ? folders[0].name : undefined}
          folderPath={folders.length === 1 ? folders[0].path : undefined}
          errorMessage={scanError}
          onLocateFolder={() => handleSelectTab('folders')}
          onPickFolder={handleAddFolder}
        />
      );
    }

    if (permissionState === 'error') {
      return (
        <EmptyState
          variant="no-folder"
          errorMessage={scanError}
          onPickFolder={handleAddFolder}
        />
      );
    }

    if (items.length === 0) {
      return (
        <EmptyState
          variant="no-images"
          folderName={folders.length === 1 ? folders[0].name : undefined}
          onPickFolder={handleAddFolder}
        />
      );
    }

    const totalForSearch =
      activeTab === 'liked' && currentPage.type !== 'image'
        ? visibleLikedCount
        : currentPage.scope.kind === 'home' &&
            currentPage.scope.folderFilterId !== null &&
            currentPage.type !== 'image'
          ? orderedPageCollection.length
          : items.length;

    const isSearchLoading = Boolean(
      normalizedQuery &&
        (!activeSearch ||
          activeSearch.query.toLowerCase() !== normalizedQuery ||
          activeSearch.loading),
    );
    const isWaitingForModel = Boolean(
      normalizedQuery &&
        helperOnline &&
        helperHealth &&
        !(helperHealth.visual_ready ?? helperHealth.model_loaded) &&
        orderedPageCollection.length === 0,
    );
    const activeSearchHint =
      normalizedQuery &&
      activeSearch &&
      activeSearch.mode === 'basic' &&
      !activeSearch.loading
        ? BASIC_NO_RESULT_HINT
        : undefined;
    const missingFromFolderCount =
      normalizedQuery &&
      activeSearch &&
      activeSearch.query.toLowerCase() === normalizedQuery &&
      activeSearch.mode === 'smart'
        ? activeSearch.missingCount
        : 0;

    const usedBasicSearch = Boolean(
      normalizedQuery &&
        activeSearch &&
        activeSearch.query.toLowerCase() === normalizedQuery &&
        activeSearch.mode === 'basic' &&
        !activeSearch.loading,
    );
    const activeSearchMatches = Boolean(
      normalizedQuery &&
        activeSearch &&
        activeSearch.query.toLowerCase() === normalizedQuery &&
        !activeSearch.loading,
    );
    const showCorrectionBanner = Boolean(
      currentPage.type === 'feed' &&
        activeSearchMatches &&
        activeSearch?.correctionApplied &&
        activeSearch.correctedQuery,
    );
    const activeDidYouMean =
      activeSearchMatches && activeSearch?.didYouMean ? activeSearch.didYouMean : null;

    return (
      <>
        <SearchBar
          value={searchDraft}
          onChange={handleSearchChange}
          onClear={handleSearchClear}
          activeFolderFilter={
            currentPage.scope.kind === 'home' ? activeFolderFilterLabel : null
          }
          onClearFolderFilter={handleClearFolderFilter}
          mediaFilter={mediaFilter}
          onMediaFilterChange={handleMediaFilterChange}
          mediaCounts={scopeMediaCounts}
          totalCount={totalForSearch}
          onSubmit={handleSearchSubmit}
          hideOnMobile={currentPage.type === 'image'}
          basicProgress={basicProgress}
          missingFromFolderCount={missingFromFolderCount}
          usedBasicSearch={usedBasicSearch}
          onOpenSettings={() => handleSelectTab('settings')}
          helperUrl={helperUrl}
          helperOnline={helperOnline}
          folderIds={okFolderIds}
          recentSaveNonce={recentSaveNonce}
          cacheVersion={helperSyncNonce}
        />

        {showCorrectionBanner && activeSearch?.correctedQuery && (
          <div className={styles.correctionBanner} aria-live="polite">
            <span className={styles.correctionText}>
              Showing results for{' '}
              <strong className={styles.correctionTerm}>
                {activeSearch.correctedQuery}
              </strong>
            </span>
            <button
              type="button"
              className={styles.searchInsteadButton}
              onClick={() => handleSearchInstead(activeSearch.originalQuery || searchQuery)}
            >
              Search instead for {activeSearch.originalQuery || searchQuery}
            </button>
          </div>
        )}

        {currentPage.type === 'image' && expandedItem ? (
          <ExpandedView
            pageId={currentPage.pageId}
            item={expandedItem}
            relatedItems={activeRelatedForCurrent?.items ?? []}
            relatedTotal={activeRelatedForCurrent?.total ?? 0}
            relatedMode={activeRelatedForCurrent?.mode ?? 'smart'}
            relatedLoading={
              !activeRelatedForCurrent || activeRelatedForCurrent.loading
            }
            relatedLoadingMore={Boolean(activeRelatedForCurrent?.loadingMore)}
            canLoadMoreRelated={canLoadMoreRelated}
            onLoadMoreRelated={handleLoadMoreRelated}
            onOpenSettings={() => handleSelectTab('settings')}
            isLiked={likedIds.has(expandedItem.id)}
            likedIds={likedIds}
            columnSize={settings.columnSize}
            aspectRatios={aspectRatios}
            loadFullImageUrl={loadFullImageUrl}
            acquireThumbnail={acquireThumbnailSafe}
            releaseThumbnail={releaseThumbnail}
            cancelPending={cancelPending}
            onDimensionsKnown={handleDimensionsKnown}
            onLoadedCountChange={handleLoadedCountChange}
            onBack={handleBackFromExpanded}
            onOpenRelated={handleOpenDefault}
            onOpenRelatedFullSize={handleOpenFullSize}
            onToggleLike={handleToggleLike}
            onCopyName={handleCopyName}
            initialLargeView={Boolean(currentPage.initialLargeView)}
          />
        ) : activeTab === 'liked' && orderedPageCollection.length === 0 ? (
          isSearchLoading || isWaitingForModel ? null : normalizedQuery ? (
            <EmptyState
              variant="no-results"
              searchQuery={searchQuery}
              didYouMean={activeDidYouMean}
              onApplyDidYouMean={handleApplyDidYouMean}
              hint={activeSearchHint}
              hintActionLabel={usedBasicSearch && activeSearchHint ? 'Settings' : undefined}
              onHintAction={
                usedBasicSearch && activeSearchHint ? () => handleSelectTab('settings') : undefined
              }
              mediaFilter={mediaFilter}
              onClearSearch={handleSearchClear}
              onResetMediaFilter={
                mediaFilter !== 'all' ? () => handleMediaFilterChange('all') : undefined
              }
            />
          ) : mediaFilter !== 'all' && scopeMediaCounts.all > 0 ? (
            <EmptyState
              variant="no-media"
              mediaFilter={mediaFilter}
              onResetMediaFilter={() => handleMediaFilterChange('all')}
            />
          ) : (
            <EmptyState
              variant="no-likes"
              onGoHome={() => handleSelectTab('home')}
            />
          )
        ) : orderedPageCollection.length === 0 ? (
          isSearchLoading || isWaitingForModel ? null : !normalizedQuery && mediaFilter !== 'all' ? (
            <EmptyState
              variant="no-media"
              mediaFilter={mediaFilter}
              onResetMediaFilter={() => handleMediaFilterChange('all')}
            />
          ) : (
            <EmptyState
              variant="no-results"
              searchQuery={searchQuery || activeFolderFilterLabel || undefined}
              didYouMean={activeDidYouMean}
              onApplyDidYouMean={handleApplyDidYouMean}
              hint={activeSearchHint}
              hintActionLabel={usedBasicSearch && activeSearchHint ? 'Settings' : undefined}
              onHintAction={
                usedBasicSearch && activeSearchHint ? () => handleSelectTab('settings') : undefined
              }
              mediaFilter={mediaFilter}
              onClearSearch={() => {
                handleSearchClear();
                handleClearFolderFilter();
              }}
              onResetMediaFilter={
                mediaFilter !== 'all' ? () => handleMediaFilterChange('all') : undefined
              }
            />
          )
        ) : (
          <>
            <MasonryGrid
              items={orderedPageCollection}
              columnSize={settings.columnSize}
              likedIds={likedIds}
              aspectRatios={aspectRatios}
              acquireThumbnail={acquireThumbnailSafe}
              releaseThumbnail={releaseThumbnail}
              cancelPending={cancelPending}
              onDimensionsKnown={handleDimensionsKnown}
              onLoadedCountChange={handleLoadedCountChange}
              onOpen={handleOpenDefault}
              onOpenFullSize={handleOpenFullSize}
              onToggleLike={handleToggleLike}
              onCopyName={handleCopyName}
            />
            {canLoadMoreSearch && (
              <div className={styles.loadMoreWrap}>
                <div ref={loadMoreSentinelRef} className={styles.loadMoreSentinel} aria-hidden="true" />
                <button
                  type="button"
                  className={styles.loadMoreButton}
                  onClick={handleLoadMoreSearch}
                  disabled={Boolean(activeSearch?.loadingMore)}
                >
                  {activeSearch?.loadingMore ? 'Loading more...' : 'Load more'}
                </button>
              </div>
            )}
          </>
        )}
      </>
    );
  };

  return (
    <div className={styles.shell}>
      <TopIndexProgressBar state={indexBarState} />

      <LeftRail
        activeTab={activeTab}
        onSelectTab={handleSelectTab}
        hasFolder={folders.some((f) => f.status === 'ok')}
        likedCount={visibleLikedCount}
      />

      <main className={styles.main}>{renderContent()}</main>

      <BottomNav
        activeTab={activeTab}
        likedCount={visibleLikedCount}
        hasFolder={folders.some((f) => f.status === 'ok')}
        onSelectTab={handleSelectTab}
      />

      <ConfirmDialog
        open={pendingRemoveFolder !== null}
        title={pendingRemoveFolder ? `Remove "${pendingRemoveFolder.name}"?` : undefined}
        message="Remove this folder from Mosaic? Your image files will NOT be deleted from your computer."
        detail={pendingRemoveFolder?.path}
        confirmLabel="Remove"
        cancelLabel="Cancel"
        onConfirm={handleConfirmRemoveFolder}
        onCancel={handleCancelRemoveFolder}
      />

      <Toast toast={toast} />
    </div>
  );
}

export default App;
