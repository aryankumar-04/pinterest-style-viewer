import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { closeWindowsFolderPicker, pickWindowsFolder, warmWindowsFolderPicker } from './dialog.mjs';
import {
  folderExists,
  getOrCreateThumbnail,
  getSidecarJsonRelativePath,
  listSidecarJsonFiles,
  readSidecarJsonMeta,
  scanLibraryFolders,
} from './library.mjs';
import {
  SUPPORTED_MEDIA_EXTENSIONS,
  createSecurityMiddleware,
  isLoopbackAddress,
  resolveSafeImagePath,
} from './security.mjs';
import { createStore } from './store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(PROJECT_ROOT, 'dist');

const HOST = process.env.MOSAIC_HOST || '0.0.0.0';
const PORT = Number(process.env.MOSAIC_PORT || 4545);
const ALLOW_LAN = HOST === '0.0.0.0' || HOST === '::' || process.env.MOSAIC_LAN === '1';
const SEARCH_HELPER_URL = (process.env.MOSAIC_SEARCH_HELPER_URL || 'http://127.0.0.1:8765').replace(/\/+$/, '');
const WATCH_DEBOUNCE_MS = 800;

const folderWatchers = new Map();
let helperSyncDebounceTimer = null;
let helperPushRetryTimer = null;
let helperPushRetriesLeft = 0;

function isRelevantWatchFilename(rawName) {
  if (!rawName || typeof rawName !== 'string') {
    // Missing filename on rename/folder changes: sync safely
    return true;
  }
  const ext = path.extname(rawName).toLowerCase();
  if (!ext) {
    // Likely a directory added/renamed/removed
    return true;
  }
  return ext === '.json' || SUPPORTED_MEDIA_EXTENSIONS.has(ext);
}

async function postToHelper(endpoint, payload, timeoutMs = 2500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${SEARCH_HELPER_URL}${endpoint}`, {
      method: 'POST',
      headers: payload !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function scheduleHelperSync() {
  if (shuttingDown) return;
  if (helperSyncDebounceTimer) {
    clearTimeout(helperSyncDebounceTimer);
  }
  helperSyncDebounceTimer = setTimeout(() => {
    helperSyncDebounceTimer = null;
    if (!shuttingDown) {
      void postToHelper('/sync');
    }
  }, WATCH_DEBOUNCE_MS);
  if (typeof helperSyncDebounceTimer.unref === 'function') {
    helperSyncDebounceTimer.unref();
  }
}

function pushFoldersToHelper(retryCount = 0) {
  if (helperPushRetryTimer) {
    clearTimeout(helperPushRetryTimer);
    helperPushRetryTimer = null;
  }
  const snap = store.getStateSnapshot();
  const folderPaths = snap.folders.map((f) => f.path);
  helperPushRetriesLeft = retryCount;

  const attempt = async () => {
    if (shuttingDown) return;
    const ok = await postToHelper('/folders', { folders: folderPaths });
    if (ok || helperPushRetriesLeft <= 0 || shuttingDown) {
      return;
    }
    helperPushRetriesLeft -= 1;
    helperPushRetryTimer = setTimeout(() => {
      helperPushRetryTimer = null;
      void attempt();
    }, 2500);
    if (typeof helperPushRetryTimer.unref === 'function') {
      helperPushRetryTimer.unref();
    }
  };
  void attempt();
}

function closeAllFolderWatchers() {
  if (helperSyncDebounceTimer) {
    clearTimeout(helperSyncDebounceTimer);
    helperSyncDebounceTimer = null;
  }
  if (helperPushRetryTimer) {
    clearTimeout(helperPushRetryTimer);
    helperPushRetryTimer = null;
  }
  for (const watcher of folderWatchers.values()) {
    try {
      watcher.close();
    } catch {
      // Ignore watcher close errors
    }
  }
  folderWatchers.clear();
}

function reconcileFolderWatchers() {
  if (shuttingDown) return;
  const snap = store.getStateSnapshot();
  const activeById = new Map(snap.folders.map((f) => [f.id, f.path]));

  for (const [id, watcher] of folderWatchers.entries()) {
    if (!activeById.has(id)) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors
      }
      folderWatchers.delete(id);
    }
  }

  for (const [id, folderPath] of activeById.entries()) {
    if (folderWatchers.has(id)) continue;
    try {
      const watcher = fsSync.watch(
        folderPath,
        { recursive: true, persistent: false },
        (_eventType, filename) => {
          if (isRelevantWatchFilename(filename)) {
            scheduleHelperSync();
          }
        },
      );
      watcher.on('error', () => {
        try {
          watcher.close();
        } catch {
          // Ignore close errors
        }
        if (folderWatchers.get(id) === watcher) {
          folderWatchers.delete(id);
        }
      });
      folderWatchers.set(id, watcher);
    } catch {
      // Missing/unreadable folder; helper fallback poll & next reconcile will handle it
    }
  }
}

function getLanIPv4Addresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        addresses.push(entry.address);
      }
    }
  }
  return addresses;
}

const MIME_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.ogv': 'video/ogg',
};

const store = createStore();
await store.init();
await store.writePid(process.pid);

async function buildPublicState() {
  const snap = store.getStateSnapshot();
  const existenceFlags = await Promise.all(snap.folders.map((f) => folderExists(f.path)));
  const folders = snap.folders.map((f, idx) => ({
    id: f.id,
    path: f.path,
    name: path.basename(f.path) || f.path,
    exists: existenceFlags[idx],
    addedAt: f.addedAt,
  }));
  const folderName = snap.lastFolder ? path.basename(snap.lastFolder) || snap.lastFolder : null;

  return {
    revision: snap.revision,
    lastFolder: snap.lastFolder,
    folderExists: folders.some((f) => f.exists),
    folderName,
    folders,
    likes: Object.keys(snap.likes),
    settings: snap.settings,
    migratedFromBrowser: snap.migratedFromBrowser,
  };
}

function resolveCompositeImageTarget(rawId) {
  if (typeof rawId !== 'string' || !rawId) {
    return null;
  }
  const colonIdx = rawId.indexOf(':');
  if (colonIdx > 0) {
    const folderId = rawId.slice(0, colonIdx);
    const relativePath = rawId.slice(colonIdx + 1);
    const folder = store.getFolderById(folderId);
    if (!folder || !relativePath) {
      return null;
    }
    return { rootPath: folder.path, relativePath };
  }
  const snap = store.getStateSnapshot();
  if (snap.folders.length === 1) {
    return { rootPath: snap.folders[0].path, relativePath: rawId };
  }
  return null;
}

let migrationServer = null;

function closeMigrationServer() {
  if (!migrationServer) {
    return Promise.resolve();
  }
  const srv = migrationServer;
  migrationServer = null;
  return new Promise((resolve) => {
    srv.close(() => resolve());
  });
}

function startMigrationServerIfNeeded() {
  if (store.getStateSnapshot().migratedFromBrowser) {
    return;
  }

  const targetOrigin = `http://127.0.0.1:${PORT}`;
  const migrateHtml = `<!doctype html>
<html lang="en">
<head><meta charset="UTF-8" /><title>Mosaic Migration</title></head>
<body>
<script>
(async function () {
  const targetOrigin = ${JSON.stringify(targetOrigin)};
  const VALID_SORT = new Set(['name', 'newest', 'random']);
  const VALID_COL = new Set(['compact', 'standard', 'large']);
  const VALID_THEME = new Set(['light', 'dark', 'system']);

  function readLegacyDb() {
    return new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') {
        resolve({ likes: [], settings: {} });
        return;
      }
      let settled = false;
      const done = (val) => {
        if (!settled) {
          settled = true;
          resolve(val);
        }
      };
      try {
        const req = indexedDB.open('mosaic-gallery-db');
        req.onerror = () => done({ likes: [], settings: {} });
        req.onblocked = () => done({ likes: [], settings: {} });
        req.onsuccess = () => {
          const db = req.result;
          try {
            const hasLikes = db.objectStoreNames.contains('likes');
            const hasSettings = db.objectStoreNames.contains('settings');
            if (!hasLikes && !hasSettings) {
              const empty = db.objectStoreNames.length === 0;
              db.close();
              if (empty) {
                try { indexedDB.deleteDatabase('mosaic-gallery-db'); } catch {}
              }
              done({ likes: [], settings: {} });
              return;
            }
            const storeNames = [];
            if (hasLikes) storeNames.push('likes');
            if (hasSettings) storeNames.push('settings');
            const tx = db.transaction(storeNames, 'readonly');
            let likes = [];
            let settings = {};
            if (hasLikes) {
              const r1 = tx.objectStore('likes').get('likedIds');
              r1.onsuccess = () => {
                if (Array.isArray(r1.result)) {
                  likes = r1.result.filter((x) => typeof x === 'string' && x.length > 0);
                }
              };
            }
            if (hasSettings) {
              const r2 = tx.objectStore('settings').get('mosaicSettings');
              r2.onsuccess = () => {
                if (r2.result && typeof r2.result === 'object') {
                  settings = r2.result;
                }
              };
            }
            tx.oncomplete = () => { db.close(); done({ likes, settings }); };
            tx.onerror = () => { db.close(); done({ likes, settings }); };
            tx.onabort = () => { db.close(); done({ likes, settings }); };
          } catch {
            try { db.close(); } catch {}
            done({ likes: [], settings: {} });
          }
        };
      } catch {
        done({ likes: [], settings: {} });
      }
    });
  }

  const dbData = await readLegacyDb();
  const cleanSettings = {};
  if (VALID_SORT.has(dbData.settings?.sortOrder)) cleanSettings.sortOrder = dbData.settings.sortOrder;
  if (VALID_COL.has(dbData.settings?.columnSize)) cleanSettings.columnSize = dbData.settings.columnSize;
  if (VALID_THEME.has(dbData.settings?.theme)) cleanSettings.theme = dbData.settings.theme;

  try {
    const lsTheme = localStorage.getItem('mosaic-theme');
    if (VALID_THEME.has(lsTheme)) {
      cleanSettings.theme = lsTheme;
    }
  } catch {}

  if (window.parent && window.parent !== window) {
    window.parent.postMessage(
      { type: 'mosaic-migrate', likes: dbData.likes, settings: cleanSettings },
      targetOrigin,
    );
  }
})();
</script>
</body>
</html>`;

  const srv = http.createServer((req, res) => {
    const reqPath = (req.url || '').split('?')[0];
    if (req.method === 'GET' && reqPath === '/migrate.html') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `frame-ancestors ${targetOrigin}`,
        'Cache-Control': 'no-store',
      });
      res.end(migrateHtml);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  srv.on('error', (err) => {
    // Cleanly ignore EADDRINUSE if old preview server or another process holds 4173
    if (err?.code === 'EADDRINUSE') {
      migrationServer = null;
      return;
    }
    migrationServer = null;
  });

  srv.listen(4173, '127.0.0.1', () => {
    migrationServer = srv;
  });
}

const app = express();
app.disable('x-powered-by');
app.use(createSecurityMiddleware(PORT, { allowLan: ALLOW_LAN }));
app.use(express.json({ limit: '1mb' }));

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, pid: process.pid, port: PORT });
});

app.get('/api/state', async (_req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await buildPublicState());
  } catch (err) {
    next(err);
  }
});

app.post('/api/folder/pick', async (req, res, next) => {
  try {
    const initialPath =
      typeof req.body?.initialPath === 'string' && req.body.initialPath.trim()
        ? req.body.initialPath.trim()
        : store.getStateSnapshot().lastFolder || undefined;

    const picked = await pickWindowsFolder(initialPath);
    if (picked.cancelled || !picked.path) {
      res.json({ cancelled: true, path: null });
      return;
    }

    const added = await store.addFolder(picked.path);
    const state = await buildPublicState();
    if (!added.duplicate) {
      reconcileFolderWatchers();
      pushFoldersToHelper(10);
    }
    const resolvedPath = added.folder?.path ?? picked.path;
    res.json({
      cancelled: false,
      duplicate: added.duplicate,
      folderId: added.folder?.id ?? null,
      path: resolvedPath,
      folderName: path.basename(resolvedPath) || resolvedPath,
      state,
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/folders/remove', async (req, res, next) => {
  try {
    const folderId = typeof req.body?.folderId === 'string' ? req.body.folderId.trim() : '';
    if (!folderId) {
      res.status(400).json({ error: 'Missing folderId' });
      return;
    }
    const result = await store.removeFolder(folderId);
    const state = await buildPublicState();
    if (result.removed) {
      reconcileFolderWatchers();
      pushFoldersToHelper(10);
    }
    res.json({ removed: result.removed, state });
  } catch (err) {
    next(err);
  }
});

app.post('/api/scan', async (req, res, next) => {
  try {
    const snap = store.getStateSnapshot();
    const targetFolderId =
      typeof req.body?.folderId === 'string' && req.body.folderId.trim()
        ? req.body.folderId.trim()
        : null;

    if (targetFolderId) {
      const folder = store.getFolderById(targetFolderId);
      if (!folder) {
        res.status(404).json({ error: 'Folder not found' });
        return;
      }
      const result = await scanLibraryFolders([folder], store.getThumbDimsMap());
      res.json(result);
      return;
    }

    if (snap.folders.length === 0) {
      res.json({ folders: [], items: [] });
      return;
    }

    const result = await scanLibraryFolders(snap.folders, store.getThumbDimsMap());
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.post('/api/likes/toggle', async (req, res, next) => {
  try {
    const { id, liked, updatedAt } = req.body || {};
    if (typeof id !== 'string' || id.length === 0 || typeof liked !== 'boolean') {
      res.status(400).json({ error: 'Invalid like toggle payload' });
      return;
    }
    const result = await store.applyLikeToggle(id, liked, updatedAt);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.patch('/api/settings', async (req, res, next) => {
  try {
    const body = req.body || {};
    const { fieldTimestamps, updatedAt, ...patch } = body;
    const result = await store.applySettingsPatch(patch, fieldTimestamps, updatedAt);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.post('/api/migrate', async (req, res, next) => {
  try {
    const { likes, settings } = req.body || {};
    await store.applyMigration({ likes, settings });
    await closeMigrationServer();
    res.json({ state: await buildPublicState() });
  } catch (err) {
    next(err);
  }
});

app.get('/api/thumb', async (req, res, next) => {
  try {
    const id = typeof req.query.id === 'string' ? req.query.id : '';
    if (!id) {
      res.status(400).json({ error: 'Missing image id' });
      return;
    }
    const target = resolveCompositeImageTarget(id);
    if (!target) {
      res.status(404).json({ error: 'Image folder not found' });
      return;
    }

    const { thumbPath } = await getOrCreateThumbnail(target.rootPath, target.relativePath, store);
    res.setHeader('Content-Type', 'image/webp');
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(thumbPath, { dotfiles: 'allow' }, (err) => {
      if (err && !res.headersSent) {
        res.status(err.statusCode || 404).json({ error: 'Thumbnail not found' });
      }
    });
  } catch (err) {
    if (err?.statusCode) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    next(err);
  }
});

app.get('/api/image', async (req, res, next) => {
  try {
    const id = typeof req.query.id === 'string' ? req.query.id : '';
    if (!id) {
      res.status(400).json({ error: 'Missing image id' });
      return;
    }
    const target = resolveCompositeImageTarget(id);
    if (!target) {
      res.status(404).json({ error: 'Image folder not found' });
      return;
    }

    const { resolvedPath, ext } = await resolveSafeImagePath(target.rootPath, target.relativePath);
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(resolvedPath, { dotfiles: 'allow' }, (err) => {
      if (err && !res.headersSent) {
        res.status(err.statusCode || 404).json({ error: 'Image not found' });
      }
    });
  } catch (err) {
    if (err?.statusCode) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    next(err);
  }
});

// Read-only list of sidecar JSON files across library folders (lazy Basic search).
app.get('/api/meta/list', async (req, res, next) => {
  try {
    const snap = store.getStateSnapshot();
    const folderId =
      typeof req.query.folderId === 'string' && req.query.folderId.trim()
        ? req.query.folderId.trim()
        : null;
    const targets = folderId
      ? snap.folders.filter((f) => f.id === folderId)
      : snap.folders;
    const files = await listSidecarJsonFiles(targets);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ files });
  } catch (err) {
    next(err);
  }
});

// Read-only chunked reader for sidecar JSON files (max 100 per call).
app.post('/api/meta/read', async (req, res, next) => {
  try {
    const rawIds = req.body?.ids;
    if (!Array.isArray(rawIds)) {
      res.status(400).json({ error: 'Expected ids array' });
      return;
    }
    const ids = rawIds
      .filter((id) => typeof id === 'string' && id.length > 0)
      .slice(0, 100);

    const items = await Promise.all(
      ids.map(async (id) => {
        const target = resolveCompositeImageTarget(id);
        if (!target) {
          return { id, lastModified: 0, meta: null };
        }
        const jsonRelPath = target.relativePath.toLowerCase().endsWith('.json')
          ? target.relativePath
          : getSidecarJsonRelativePath(target.relativePath);
        const { meta, lastModified } = await readSidecarJsonMeta(target.rootPath, jsonRelPath);
        return { id, lastModified, meta };
      }),
    );

    res.setHeader('Cache-Control', 'no-store');
    res.json({ items });
  } catch (err) {
    next(err);
  }
});

let shuttingDown = false;
async function shutdown(exitCode = 0) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  closeAllFolderWatchers();
  await closeWindowsFolderPicker();
  await closeMigrationServer();
  await new Promise((resolve) => {
    server.close(() => resolve());
    setTimeout(resolve, 1500);
  });
  await store.flush();
  await store.removePid();
  process.exit(exitCode);
}

app.post('/api/shutdown', (req, res) => {
  if (!isLoopbackAddress(req.socket?.remoteAddress || '')) {
    res.status(403).json({ error: 'Forbidden: shutdown is only allowed from localhost' });
    return;
  }
  res.json({ ok: true });
  setImmediate(() => {
    void shutdown(0);
  });
});

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found' });
});

app.use(express.static(DIST_DIR, { index: 'index.html' }));

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    next();
    return;
  }
  const indexPath = path.join(DIST_DIR, 'index.html');
  fs.access(indexPath)
    .then(() => {
      res.sendFile(indexPath);
    })
    .catch(() => {
      res.status(503).send('Mosaic frontend is not built yet. Run "npm run build".');
    });
});

app.use((err, _req, res, _next) => {
  const status = err?.statusCode || 500;
  res.status(status).json({ error: err?.message || 'Internal server error' });
});

const server = app.listen(PORT, HOST, () => {
  warmWindowsFolderPicker();
  startMigrationServerIfNeeded();
  reconcileFolderWatchers();
  pushFoldersToHelper(20);
  console.log(`Mosaic server listening:`);
  console.log(`  Local:   http://127.0.0.1:${PORT}`);
  if (ALLOW_LAN) {
    for (const ip of getLanIPv4Addresses()) {
      console.log(`  Network: http://${ip}:${PORT}`);
    }
  }
});

process.on('SIGINT', () => {
  void shutdown(0);
});
process.on('SIGTERM', () => {
  void shutdown(0);
});
