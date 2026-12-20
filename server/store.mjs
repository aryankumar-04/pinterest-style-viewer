import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_SETTINGS = {
  sortOrder: 'name',
  columnSize: 'standard',
  theme: 'system',
  mediaFilter: 'all',
};

const VALID_SORT_ORDERS = new Set(['name', 'newest', 'random']);
const VALID_COLUMN_SIZES = new Set(['compact', 'standard', 'large']);
const VALID_THEMES = new Set(['light', 'dark', 'system']);
const VALID_MEDIA_FILTERS = new Set(['all', 'image', 'video']);

export function getDefaultDataDir() {
  if (process.env.MOSAIC_DATA_DIR) {
    return process.env.MOSAIC_DATA_DIR;
  }
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'Mosaic');
}

export function normalizeFolderPath(folderPath) {
  let resolved = path.resolve(folderPath);
  const root = path.parse(resolved).root;
  if (resolved.length > root.length) {
    resolved = resolved.replace(/[\\/]+$/, '');
  }
  return resolved;
}

export function computeFolderId(folderPath) {
  const normalized = normalizeFolderPath(folderPath);
  const canonical = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

function isScopedLikeKey(key) {
  return /^[0-9a-f]{16}:/.test(key);
}

function createDefaultState() {
  return {
    version: 2,
    revision: 0,
    lastFolder: null,
    folders: [],
    likes: {},
    likeTombstones: {},
    settings: { ...DEFAULT_SETTINGS },
    settingsUpdatedAt: {
      sortOrder: 0,
      columnSize: 0,
      theme: 0,
      mediaFilter: 0,
    },
    migratedFromBrowser: false,
  };
}

function sanitizeNumberMap(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return out;
  }
  for (const [key, val] of Object.entries(input)) {
    if (typeof key === 'string' && key.length > 0 && typeof val === 'number' && Number.isFinite(val)) {
      out[key] = val;
    }
  }
  return out;
}

function sanitizeSettings(raw) {
  return {
    sortOrder: VALID_SORT_ORDERS.has(raw?.sortOrder) ? raw.sortOrder : DEFAULT_SETTINGS.sortOrder,
    columnSize: VALID_COLUMN_SIZES.has(raw?.columnSize) ? raw.columnSize : DEFAULT_SETTINGS.columnSize,
    theme: VALID_THEMES.has(raw?.theme) ? raw.theme : DEFAULT_SETTINGS.theme,
    mediaFilter: VALID_MEDIA_FILTERS.has(raw?.mediaFilter)
      ? raw.mediaFilter
      : DEFAULT_SETTINGS.mediaFilter,
  };
}

function scopeLegacyMap(map, folderId) {
  const out = {};
  for (const [key, ts] of Object.entries(map)) {
    const scopedKey = isScopedLikeKey(key) ? key : `${folderId}:${key}`;
    out[scopedKey] = Math.max(out[scopedKey] || 0, ts);
  }
  return out;
}

function normalizeV2Folders(rawFolders) {
  if (!Array.isArray(rawFolders)) {
    return [];
  }
  const seenIds = new Set();
  const out = [];
  for (const entry of rawFolders) {
    const rawPath =
      typeof entry === 'string'
        ? entry
        : entry && typeof entry === 'object' && typeof entry.path === 'string'
          ? entry.path
          : null;
    if (!rawPath || !rawPath.trim()) {
      continue;
    }
    const cleaned = normalizeFolderPath(rawPath);
    const id = computeFolderId(cleaned);
    if (seenIds.has(id)) {
      continue;
    }
    seenIds.add(id);
    const addedAt =
      entry && typeof entry === 'object' && typeof entry.addedAt === 'number' && Number.isFinite(entry.addedAt)
        ? entry.addedAt
        : Date.now();
    out.push({ id, path: cleaned, addedAt });
  }
  return out;
}

function normalizeState(raw) {
  const base = createDefaultState();
  if (!raw || typeof raw !== 'object') {
    return { state: base, migrated: false };
  }

  let folders = [];
  let likes = sanitizeNumberMap(raw.likes);
  let likeTombstones = sanitizeNumberMap(raw.likeTombstones);
  let migrated = false;

  if (raw.version !== 2) {
    // Migrate v1 single-folder config (lastFolder was the active folder)
    const lastFolderRaw =
      typeof raw.lastFolder === 'string' && raw.lastFolder.trim()
        ? normalizeFolderPath(raw.lastFolder)
        : null;
    if (lastFolderRaw) {
      const folderId = computeFolderId(lastFolderRaw);
      folders = [{ id: folderId, path: lastFolderRaw, addedAt: Date.now() }];
      likes = scopeLegacyMap(likes, folderId);
      likeTombstones = scopeLegacyMap(likeTombstones, folderId);
    } else {
      folders = [];
    }
    migrated = true;
  } else {
    folders = normalizeV2Folders(raw.folders);
  }

  const lastFolder = folders.length > 0 ? folders[folders.length - 1].path : null;

  const rawUpdatedAt = raw.settingsUpdatedAt;
  return {
    migrated,
    state: {
      version: 2,
      revision:
        typeof raw.revision === 'number' && Number.isFinite(raw.revision) && raw.revision >= 0
          ? Math.floor(raw.revision)
          : 0,
      lastFolder,
      folders,
      likes,
      likeTombstones,
      settings: sanitizeSettings(raw.settings),
      settingsUpdatedAt: {
        sortOrder:
          typeof rawUpdatedAt?.sortOrder === 'number' && Number.isFinite(rawUpdatedAt.sortOrder)
            ? rawUpdatedAt.sortOrder
            : 0,
        columnSize:
          typeof rawUpdatedAt?.columnSize === 'number' && Number.isFinite(rawUpdatedAt.columnSize)
            ? rawUpdatedAt.columnSize
            : 0,
        theme:
          typeof rawUpdatedAt?.theme === 'number' && Number.isFinite(rawUpdatedAt.theme)
            ? rawUpdatedAt.theme
            : 0,
        mediaFilter:
          typeof rawUpdatedAt?.mediaFilter === 'number' && Number.isFinite(rawUpdatedAt.mediaFilter)
            ? rawUpdatedAt.mediaFilter
            : 0,
      },
      migratedFromBrowser: Boolean(raw.migratedFromBrowser),
    },
  };
}

function normalizeThumbDims(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return out;
  }
  for (const [key, val] of Object.entries(raw)) {
    if (
      typeof key === 'string' &&
      val &&
      typeof val === 'object' &&
      typeof val.width === 'number' &&
      typeof val.height === 'number' &&
      val.width > 0 &&
      val.height > 0
    ) {
      out[key] = { width: Math.round(val.width), height: Math.round(val.height) };
    }
  }
  return out;
}

async function readJsonWithBackup(filePath) {
  const bakPath = `${filePath}.bak`;
  for (const candidate of [filePath, bakPath]) {
    try {
      const text = await fs.readFile(candidate, 'utf8');
      return JSON.parse(text);
    } catch {
      // Try backup or return null
    }
  }
  return null;
}

export function createStore(dataDir = getDefaultDataDir()) {
  const statePath = path.join(dataDir, 'state.json');
  const thumbDimsPath = path.join(dataDir, 'thumb-dims.json');
  const thumbnailsDir = path.join(dataDir, 'thumbnails');
  const pidPath = path.join(dataDir, 'server.pid');

  let tmpCounter = 0;
  let stateQueue = Promise.resolve();
  let thumbDimsQueue = Promise.resolve();
  let thumbDimsFlushTimer = null;

  let state = createDefaultState();
  let thumbDims = {};

  async function atomicWriteJson(filePath, data) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    tmpCounter += 1;
    const tmpPath = `${filePath}.tmp.${process.pid}.${tmpCounter}`;
    const bakPath = `${filePath}.bak`;
    const payload = JSON.stringify(data, null, 2);

    await fs.writeFile(tmpPath, payload, 'utf8');
    try {
      await fs.copyFile(filePath, bakPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        // Ignore non-fatal backup copy errors if primary does not exist yet
      }
    }
    await fs.rename(tmpPath, filePath);
  }

  function enqueueStateOp(fn) {
    const run = stateQueue.then(fn, fn);
    stateQueue = run.catch(() => {});
    return run;
  }

  function enqueueThumbDimsWrite() {
    const snapshot = { ...thumbDims };
    const run = thumbDimsQueue.then(() => atomicWriteJson(thumbDimsPath, snapshot));
    thumbDimsQueue = run.catch(() => {});
    return run;
  }

  async function init() {
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(thumbnailsDir, { recursive: true });

    const rawState = await readJsonWithBackup(statePath);
    const normalized = normalizeState(rawState);
    state = normalized.state;

    const rawDims = await readJsonWithBackup(thumbDimsPath);
    thumbDims = normalizeThumbDims(rawDims);

    // Ensure initial or migrated state file exists on disk cleanly
    let needsWrite = normalized.migrated;
    if (!needsWrite) {
      try {
        await fs.access(statePath);
      } catch {
        needsWrite = true;
      }
    }
    if (needsWrite) {
      await enqueueStateOp(() => atomicWriteJson(statePath, state));
    }
  }

  function getStateSnapshot() {
    return {
      ...state,
      folders: state.folders.map((f) => ({ ...f })),
      likes: { ...state.likes },
      likeTombstones: { ...state.likeTombstones },
      settings: { ...state.settings },
      settingsUpdatedAt: { ...state.settingsUpdatedAt },
    };
  }

  function getFolderById(folderId) {
    if (typeof folderId !== 'string' || !folderId) {
      return null;
    }
    const found = state.folders.find((f) => f.id === folderId);
    return found ? { ...found } : null;
  }

  function getLikeIds() {
    return Object.keys(state.likes);
  }

  function addFolder(folderPath) {
    return enqueueStateOp(async () => {
      if (typeof folderPath !== 'string' || !folderPath.trim()) {
        return { duplicate: false, folder: null, state: getStateSnapshot() };
      }
      const cleaned = normalizeFolderPath(folderPath);
      const id = computeFolderId(cleaned);
      const existing = state.folders.find((f) => f.id === id);
      if (existing) {
        return { duplicate: true, folder: { ...existing }, state: getStateSnapshot() };
      }
      const entry = { id, path: cleaned, addedAt: Date.now() };
      state.folders.push(entry);
      state.lastFolder = cleaned;
      state.revision += 1;
      await atomicWriteJson(statePath, state);
      return { duplicate: false, folder: { ...entry }, state: getStateSnapshot() };
    });
  }

  function removeFolder(folderId) {
    return enqueueStateOp(async () => {
      if (typeof folderId !== 'string' || !folderId) {
        return { removed: false, state: getStateSnapshot() };
      }
      const idx = state.folders.findIndex((f) => f.id === folderId);
      if (idx === -1) {
        return { removed: false, state: getStateSnapshot() };
      }
      state.folders.splice(idx, 1);
      state.lastFolder =
        state.folders.length > 0 ? state.folders[state.folders.length - 1].path : null;
      state.revision += 1;
      await atomicWriteJson(statePath, state);
      return { removed: true, state: getStateSnapshot() };
    });
  }

  function setLastFolder(folderPath) {
    return addFolder(folderPath);
  }

  function applyLikeToggle(id, liked, updatedAt) {
    return enqueueStateOp(async () => {
      if (typeof id !== 'string' || id.length === 0 || typeof liked !== 'boolean') {
        return {
          likes: Object.keys(state.likes),
          revision: state.revision,
        };
      }
      const ts =
        typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt > 0
          ? updatedAt
          : Date.now();
      const existingLikeTs = typeof state.likes[id] === 'number' ? state.likes[id] : 0;
      const existingTombTs =
        typeof state.likeTombstones[id] === 'number' ? state.likeTombstones[id] : 0;
      const existingTs = Math.max(existingLikeTs, existingTombTs);

      if (ts >= existingTs) {
        if (liked) {
          state.likes[id] = ts;
          delete state.likeTombstones[id];
        } else {
          delete state.likes[id];
          state.likeTombstones[id] = ts;
        }
        state.revision += 1;
        await atomicWriteJson(statePath, state);
      }

      return {
        likes: Object.keys(state.likes),
        revision: state.revision,
      };
    });
  }

  function applySettingsPatch(patch, fieldTimestamps, fallbackUpdatedAt) {
    return enqueueStateOp(async () => {
      const fallbackTs =
        typeof fallbackUpdatedAt === 'number' &&
        Number.isFinite(fallbackUpdatedAt) &&
        fallbackUpdatedAt > 0
          ? fallbackUpdatedAt
          : Date.now();

      let changed = false;

      const validators = {
        sortOrder: (v) => VALID_SORT_ORDERS.has(v),
        columnSize: (v) => VALID_COLUMN_SIZES.has(v),
        theme: (v) => VALID_THEMES.has(v),
        mediaFilter: (v) => VALID_MEDIA_FILTERS.has(v),
      };

      for (const field of ['sortOrder', 'columnSize', 'theme', 'mediaFilter']) {
        if (!patch || !validators[field](patch[field])) {
          continue;
        }
        const rawFieldTs = fieldTimestamps?.[field];
        const ts =
          typeof rawFieldTs === 'number' && Number.isFinite(rawFieldTs) && rawFieldTs > 0
            ? rawFieldTs
            : fallbackTs;
        const existingTs = state.settingsUpdatedAt[field] || 0;

        if (ts >= existingTs) {
          if (state.settings[field] !== patch[field] || ts > existingTs) {
            state.settings[field] = patch[field];
            state.settingsUpdatedAt[field] = ts;
            changed = true;
          }
        }
      }

      if (changed) {
        state.revision += 1;
        await atomicWriteJson(statePath, state);
      }

      return {
        settings: { ...state.settings },
        revision: state.revision,
      };
    });
  }

  function applyMigration({ likes, settings } = {}) {
    return enqueueStateOp(async () => {
      const now = Date.now();
      let changed = false;

      const incomingLikes = Array.isArray(likes)
        ? likes.filter((id) => typeof id === 'string' && id.length > 0)
        : [];

      const fallbackFolderId = state.folders.length > 0 ? state.folders[0].id : null;
      for (const rawId of incomingLikes) {
        const id =
          isScopedLikeKey(rawId) || !fallbackFolderId ? rawId : `${fallbackFolderId}:${rawId}`;
        // Union likes; never delete existing likes and respect explicit server tombstones
        if (state.likes[id] === undefined && state.likeTombstones[id] === undefined) {
          state.likes[id] = now;
          changed = true;
        }
      }

      if (!state.migratedFromBrowser && settings && typeof settings === 'object') {
        const validators = {
          sortOrder: (v) => VALID_SORT_ORDERS.has(v),
          columnSize: (v) => VALID_COLUMN_SIZES.has(v),
          theme: (v) => VALID_THEMES.has(v),
        };
        for (const field of ['sortOrder', 'columnSize', 'theme']) {
          if (
            validators[field](settings[field]) &&
            (state.settingsUpdatedAt[field] || 0) === 0
          ) {
            state.settings[field] = settings[field];
            state.settingsUpdatedAt[field] = now;
            changed = true;
          }
        }
      }

      if (!state.migratedFromBrowser) {
        state.migratedFromBrowser = true;
        changed = true;
      }

      if (changed) {
        state.revision += 1;
        await atomicWriteJson(statePath, state);
      }

      return getStateSnapshot();
    });
  }

  function getThumbDimsMap() {
    return thumbDims;
  }

  function getThumbDims(hash) {
    return thumbDims[hash] || null;
  }

  function setThumbDims(hash, dims) {
    if (
      typeof hash !== 'string' ||
      !dims ||
      typeof dims.width !== 'number' ||
      typeof dims.height !== 'number' ||
      dims.width <= 0 ||
      dims.height <= 0
    ) {
      return;
    }
    const existing = thumbDims[hash];
    const width = Math.round(dims.width);
    const height = Math.round(dims.height);
    if (existing && existing.width === width && existing.height === height) {
      return;
    }
    thumbDims[hash] = { width, height };
    if (!thumbDimsFlushTimer) {
      thumbDimsFlushTimer = setTimeout(() => {
        thumbDimsFlushTimer = null;
        void enqueueThumbDimsWrite();
      }, 250);
    }
  }

  async function flush() {
    if (thumbDimsFlushTimer) {
      clearTimeout(thumbDimsFlushTimer);
      thumbDimsFlushTimer = null;
      await enqueueThumbDimsWrite();
    }
    await Promise.all([stateQueue, thumbDimsQueue]);
  }

  async function writePid(pid = process.pid) {
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(pidPath, String(pid), 'utf8');
  }

  async function removePid() {
    try {
      const existing = await fs.readFile(pidPath, 'utf8');
      if (existing.trim() === String(process.pid)) {
        await fs.unlink(pidPath);
      }
    } catch {
      // Ignore missing pid file
    }
  }

  return {
    dataDir,
    statePath,
    thumbDimsPath,
    thumbnailsDir,
    pidPath,
    init,
    getStateSnapshot,
    getFolderById,
    getLikeIds,
    addFolder,
    removeFolder,
    setLastFolder,
    applyLikeToggle,
    applySettingsPatch,
    applyMigration,
    getThumbDimsMap,
    getThumbDims,
    setThumbDims,
    flush,
    writePid,
    removePid,
  };
}
