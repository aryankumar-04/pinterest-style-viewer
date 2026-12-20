import type { ColumnSize, MosaicSettings, SortOrder, ThemeMode } from '../types/mosaic';

const DB_NAME = 'mosaic-gallery-db';

export const STORE_HANDLES = 'handles' as const;
export const STORE_LIKES = 'likes' as const;
export const STORE_SETTINGS = 'settings' as const;
export const STORE_THUMBNAILS = 'thumbnails' as const;

const LIKES_KEY = 'likedIds';
const SETTINGS_KEY = 'mosaicSettings';

export const DEFAULT_SETTINGS: MosaicSettings = {
  sortOrder: 'name',
  columnSize: 'standard',
  theme: 'system',
  mediaFilter: 'all',
};

export interface LegacyBrowserData {
  likes: string[];
  settings: Partial<MosaicSettings>;
}

function isValidSortOrder(value: unknown): value is SortOrder {
  return value === 'name' || value === 'newest' || value === 'random';
}

function isValidColumnSize(value: unknown): value is ColumnSize {
  return value === 'compact' || value === 'standard' || value === 'large';
}

function isValidThemeMode(value: unknown): value is ThemeMode {
  return value === 'light' || value === 'dark' || value === 'system';
}

function readThemeFromLocalStorage(): ThemeMode | undefined {
  if (typeof localStorage === 'undefined') {
    return undefined;
  }
  try {
    const stored = localStorage.getItem('mosaic-theme');
    return isValidThemeMode(stored) ? stored : undefined;
  } catch {
    return undefined;
  }
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed.'));
  });
}

async function openExistingDatabaseReadOnly(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return null;
  }

  if (typeof indexedDB.databases === 'function') {
    try {
      const databases = await indexedDB.databases();
      const exists = databases.some((entry) => entry.name === DB_NAME);
      if (!exists) {
        return null;
      }
    } catch {
      // Fall back to safe open probe below
    }
  }

  return new Promise<IDBDatabase | null>((resolve) => {
    let abortedNewDb = false;
    const request = indexedDB.open(DB_NAME);

    request.onupgradeneeded = (event) => {
      if (event.oldVersion === 0) {
        abortedNewDb = true;
        try {
          request.transaction?.abort();
        } catch {
          // Ignore abort errors when preventing empty DB creation
        }
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      if (abortedNewDb) {
        db.close();
        resolve(null);
        return;
      }
      resolve(db);
    };

    request.onerror = () => {
      resolve(null);
    };

    request.onblocked = () => {
      resolve(null);
    };
  });
}

export async function readLegacyBrowserData(): Promise<LegacyBrowserData | null> {
  const localTheme = readThemeFromLocalStorage();
  const db = await openExistingDatabaseReadOnly();

  let likes: string[] = [];
  const settings: Partial<MosaicSettings> = {};

  if (db) {
    try {
      const storeNames: string[] = [];
      if (db.objectStoreNames.contains(STORE_LIKES)) {
        storeNames.push(STORE_LIKES);
      }
      if (db.objectStoreNames.contains(STORE_SETTINGS)) {
        storeNames.push(STORE_SETTINGS);
      }

      if (storeNames.length > 0) {
        const tx = db.transaction(storeNames, 'readonly');

        if (db.objectStoreNames.contains(STORE_LIKES)) {
          const rawLikes = await requestToPromise<unknown>(
            tx.objectStore(STORE_LIKES).get(LIKES_KEY),
          ).catch(() => undefined);
          if (Array.isArray(rawLikes)) {
            likes = rawLikes.filter((id): id is string => typeof id === 'string');
          }
        }

        if (db.objectStoreNames.contains(STORE_SETTINGS)) {
          const rawSettings = await requestToPromise<Partial<MosaicSettings> | undefined>(
            tx.objectStore(STORE_SETTINGS).get(SETTINGS_KEY),
          ).catch(() => undefined);

          if (rawSettings && typeof rawSettings === 'object') {
            if (isValidSortOrder(rawSettings.sortOrder)) {
              settings.sortOrder = rawSettings.sortOrder;
            }
            if (isValidColumnSize(rawSettings.columnSize)) {
              settings.columnSize = rawSettings.columnSize;
            }
            if (isValidThemeMode(rawSettings.theme)) {
              settings.theme = rawSettings.theme;
            }
          }
        }
      }
    } catch {
      // Ignore read errors on legacy browser database
    } finally {
      db.close();
    }
  }

  if (localTheme !== undefined) {
    settings.theme = localTheme;
  }

  if (likes.length === 0 && Object.keys(settings).length === 0) {
    return null;
  }

  return { likes, settings };
}
