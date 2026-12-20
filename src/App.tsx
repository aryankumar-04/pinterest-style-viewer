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
  acquireThumbnail,
  cancelPending,
  disposeAll,
  loadFullImageUrl,
  releaseThumbnail,
} from './services/thumbnailService';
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
import { isVideoItem, pauseActiveVideo } from './utils/media';
import { AccountSheet } from './components/AccountSheet';
import { BottomNav } from './components/BottomNav';
import { ConfirmDialog } from './components/ConfirmDialog';
import { EmptyState } from './components/EmptyState';
import { ExpandedView } from './components/ExpandedView';
import { FoldersView } from './components/FoldersView';
import { LeftRail } from './components/LeftRail';
import { MasonryGrid } from './components/MasonryGrid';
import { SearchBar } from './components/SearchBar';
import { SettingsView } from './components/SettingsView';
import { Toast } from './components/Toast';
import styles from './App.module.css';

type PageCollectionScope =
  | { kind: 'home'; folderFilterId: string | null; searchQuery: string }
  | { kind: 'liked'; searchQuery: string };

interface PageSnapshot {
  mosaicHistory: true;
  pageId: string;
  type: 'feed' | 'image';
  tab: NavTab;
  imageId: string | null;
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

const INITIAL_LOADED_COUNT = 60;

function createPageId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function buildPageUrl(page: PageSnapshot, mediaFilter?: MediaFilter): string {
  if (typeof window === 'undefined') {
    return '/';
  }
  const url = new URL(window.location.href);
  url.searchParams.set('p', page.pageId);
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
  if (obj.type === 'image' && (typeof obj.imageId !== 'string' || obj.imageId.length === 0)) {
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
    const normalizedScope: PageCollectionScope =
      state.scope.kind === 'liked'
        ? { kind: 'liked', searchQuery: state.scope.searchQuery ?? '' }
        : {
            kind: 'home',
            folderFilterId: state.scope.folderFilterId ?? null,
            searchQuery: state.scope.searchQuery ?? '',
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

  const page: PageSnapshot = {
    mosaicHistory: true,
    pageId: createPageId(),
    type: 'feed',
    tab: 'home',
    imageId: null,
    sortOrder: DEFAULT_SETTINGS.sortOrder,
    randomSeed: createRandomSeed(),
    scope: { kind: 'home', folderFilterId: null, searchQuery: '' },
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
  const [isAccountOpen, setIsAccountOpen] = useState<boolean>(false);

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
      disposeAll();
    };
  }, []);

  const itemsById = useMemo(() => {
    const map = new Map<string, ImageItem>();
    for (const item of items) {
      map.set(item.id, item);
    }
    return map;
  }, [items]);

  // Skip deleted image pages cleanly without crashing
  useEffect(() => {
    if (
      isInitializing ||
      permissionState !== 'granted' ||
      currentPage.type !== 'image' ||
      !currentPage.imageId
    ) {
      return;
    }

    if (itemsById.has(currentPage.imageId)) {
      return;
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
      sortOrder: settingsRef.current.sortOrder,
      randomSeed: homeFeedSeedRef.current,
      scope: { kind: 'home', folderFilterId: null, searchQuery: '' },
      scrollY: 0,
      loadedCount: INITIAL_LOADED_COUNT,
    });
  }, [currentPage, isInitializing, itemsById, permissionState, replacePage, showToast]);

  // Restore scroll position once items for the restored page are mounted and laid out
  useLayoutEffect(() => {
    const pending = pendingScrollRestoreRef.current;
    if (!pending || pending.pageId !== currentPage.pageId) {
      return;
    }
    if (isInitializing || permissionState !== 'granted') {
      return;
    }
    if (currentPage.type === 'image' && (!currentPage.imageId || !itemsById.has(currentPage.imageId))) {
      return;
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
  }, [currentPage, isInitializing, items.length, itemsById, permissionState]);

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
  }, [applyServerLikes, applyServerSettings, showToast]);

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
    replacePage,
    showToast,
  ]);

  const handleRescan = useCallback(() => {
    if (foldersRef.current.length === 0 || permissionStateRef.current === 'scanning') {
      return;
    }
    disposeAll();
    void runServerScan(true, settingsRef.current.sortOrder === 'random');
  }, [runServerScan]);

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

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(min-width: 641px)');
    const handleMediaChange = () => {
      if (mq.matches) {
        setIsAccountOpen(false);
      }
    };
    mq.addEventListener('change', handleMediaChange);
    return () => {
      mq.removeEventListener('change', handleMediaChange);
    };
  }, []);

  const handleSelectTab = useCallback(
    (tab: NavTab) => {
      setIsAccountOpen(false);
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
      const nextPageId = createPageId();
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
        sortOrder: settingsRef.current.sortOrder,
        randomSeed: createRandomSeed(),
        scope: nextScope,
        scrollY: 0,
        loadedCount: INITIAL_LOADED_COUNT,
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

  const handleSearchChange = useCallback(
    (val: string) => {
      const current = currentPageRef.current;
      const updated: PageSnapshot = {
        ...current,
        scope:
          current.scope.kind === 'liked'
            ? { kind: 'liked', searchQuery: val }
            : { ...current.scope, searchQuery: val },
      };
      replacePage(updated);
    },
    [replacePage],
  );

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

  const handleSearchSubmit = useCallback(() => {
    const current = currentPageRef.current;
    if (current.type !== 'image') {
      return;
    }
    pushPage({
      mosaicHistory: true,
      pageId: createPageId(),
      type: 'feed',
      tab: current.scope.kind === 'liked' ? 'liked' : 'home',
      imageId: null,
      sortOrder: settingsRef.current.sortOrder,
      randomSeed:
        current.scope.kind === 'liked' ? createRandomSeed() : homeFeedSeedRef.current,
      scope: current.scope,
      scrollY: 0,
      loadedCount: INITIAL_LOADED_COUNT,
    });
  }, [pushPage]);

  const currentLikedCollectionSet = useMemo(() => {
    if (currentPage.type === 'image' && currentPage.scope.kind === 'liked') {
      return likedPageSnapshotRef.current.get(currentPage.pageId) ?? likedIds;
    }
    return likedIds;
  }, [currentPage.pageId, currentPage.scope.kind, currentPage.type, likedIds]);

  const mediaFilter: MediaFilter = settings.mediaFilter ?? 'all';

  const handleMediaFilterChange = useCallback(
    (nextFilter: MediaFilter) => {
      pauseActiveVideo();
      const prev = settingsRef.current;
      if ((prev.mediaFilter ?? 'all') !== nextFilter) {
        handleUpdateSettings({ ...prev, mediaFilter: nextFilter });
      }
      const current = currentPageRef.current;
      if (typeof window !== 'undefined') {
        window.history.replaceState(current, '', buildPageUrl(current, nextFilter));
      }
      if (current.type === 'image' && current.imageId) {
        const openItem = itemsById.get(current.imageId);
        if (!openItem || !matchesMediaFilter(openItem, nextFilter)) {
          handleBackFromExpanded();
        }
      }
      if (typeof window !== 'undefined') {
        window.scrollTo({ top: 0 });
      }
    },
    [handleBackFromExpanded, handleUpdateSettings, itemsById],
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

  const expandedSurroundingItems = useMemo(() => {
    if (currentPage.type !== 'image' || !currentPage.imageId || !expandedItem) {
      return [];
    }

    const query = currentPage.scope.searchQuery.trim().toLowerCase();
    const sameFolder = items.filter((entry) => {
      if (entry.folderId !== expandedItem.folderId) {
        return false;
      }
      if (!matchesMediaFilter(entry, mediaFilter)) {
        return false;
      }
      if (!query) {
        return true;
      }
      return (
        entry.name.toLowerCase().includes(query) ||
        entry.folderName.toLowerCase().includes(query) ||
        entry.libraryFolderName.toLowerCase().includes(query) ||
        entry.relativePath.toLowerCase().includes(query)
      );
    });

    const orderedRelated = sortItemsWithMode(
      sameFolder,
      currentPage.sortOrder,
      randomRanks,
    );

    if (currentPage.sortOrder === 'name' || currentPage.sortOrder === 'newest') {
      const idx = orderedRelated.findIndex(
        (entry) => entry.id === currentPage.imageId,
      );
      if (idx !== -1) {
        return [
          ...orderedRelated.slice(idx + 1),
          ...orderedRelated.slice(0, idx),
        ];
      }
    }

    return orderedRelated.filter(
      (entry) => entry.id !== currentPage.imageId,
    );
  }, [
    currentPage.imageId,
    currentPage.scope.searchQuery,
    currentPage.sortOrder,
    currentPage.type,
    expandedItem,
    items,
    mediaFilter,
    randomRanks,
  ]);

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

    return (
      <>
        <SearchBar
          value={searchQuery}
          onChange={handleSearchChange}
          activeFolderFilter={
            currentPage.scope.kind === 'home' ? activeFolderFilterLabel : null
          }
          onClearFolderFilter={handleClearFolderFilter}
          mediaFilter={mediaFilter}
          onMediaFilterChange={handleMediaFilterChange}
          mediaCounts={scopeMediaCounts}
          totalCount={totalForSearch}
          onSubmit={currentPage.type === 'image' ? handleSearchSubmit : undefined}
          hideOnMobile={currentPage.type === 'image'}
        />

        {currentPage.type === 'image' && expandedItem ? (
          <ExpandedView
            pageId={currentPage.pageId}
            item={expandedItem}
            surroundingItems={expandedSurroundingItems}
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
          normalizedQuery ? (
            <EmptyState
              variant="no-results"
              searchQuery={searchQuery}
              mediaFilter={mediaFilter}
              onClearSearch={() => handleSearchChange('')}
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
          !normalizedQuery && mediaFilter !== 'all' ? (
            <EmptyState
              variant="no-media"
              mediaFilter={mediaFilter}
              onResetMediaFilter={() => handleMediaFilterChange('all')}
            />
          ) : (
            <EmptyState
              variant="no-results"
              searchQuery={searchQuery || activeFolderFilterLabel || undefined}
              mediaFilter={mediaFilter}
              onClearSearch={() => {
                handleSearchChange('');
                handleClearFolderFilter();
              }}
              onResetMediaFilter={
                mediaFilter !== 'all' ? () => handleMediaFilterChange('all') : undefined
              }
            />
          )
        ) : (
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
        )}
      </>
    );
  };

  return (
    <div className={styles.shell}>
      <LeftRail
        activeTab={activeTab}
        onSelectTab={handleSelectTab}
        hasFolder={folders.some((f) => f.status === 'ok')}
        likedCount={visibleLikedCount}
      />

      <main className={styles.main}>{renderContent()}</main>

      <BottomNav
        activeTab={activeTab}
        isAccountOpen={isAccountOpen}
        likedCount={visibleLikedCount}
        hasFolder={folders.some((f) => f.status === 'ok')}
        onSelectTab={handleSelectTab}
        onOpenAccount={() => setIsAccountOpen(true)}
      />

      <AccountSheet
        open={isAccountOpen}
        folders={folders}
        imageCount={items.length}
        settings={settings}
        isScanning={permissionState === 'scanning'}
        isAddingFolder={isAddingFolder}
        onAddFolder={handleAddFolder}
        onRescan={handleRescan}
        onRequestRemoveFolder={handleRequestRemoveFolder}
        onUpdateSettings={handleUpdateSettings}
        onClose={() => setIsAccountOpen(false)}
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
