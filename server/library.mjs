import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import {
  SUPPORTED_IMAGE_EXTENSIONS,
  SUPPORTED_VIDEO_EXTENSIONS,
  resolveSafeImagePath,
  resolveSafeJsonPath,
} from './security.mjs';

sharp.concurrency(4);

const MAX_THUMB_CONCURRENCY = 4;
let activeThumbJobs = 0;
const thumbWaitQueue = [];
const inFlightThumbs = new Map();
let thumbTmpCounter = 0;

function acquireThumbSlot() {
  if (activeThumbJobs < MAX_THUMB_CONCURRENCY) {
    activeThumbJobs += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    thumbWaitQueue.push(resolve);
  });
}

function releaseThumbSlot() {
  const next = thumbWaitQueue.shift();
  if (next) {
    next();
  } else {
    activeThumbJobs = Math.max(0, activeThumbJobs - 1);
  }
}

const naturalCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

export function naturalCompare(a, b) {
  return naturalCollator.compare(a, b);
}

export function isSupportedImageFile(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  return ext.length > 1 && SUPPORTED_IMAGE_EXTENSIONS.has(ext);
}

export function isSupportedVideoFile(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  return ext.length > 1 && SUPPORTED_VIDEO_EXTENSIONS.has(ext);
}

export function getMediaType(fileName) {
  if (isSupportedVideoFile(fileName)) {
    return 'video';
  }
  if (isSupportedImageFile(fileName)) {
    return 'image';
  }
  return null;
}

export function computeThumbHash(rootPath, relativeId, size, lastModifiedMs) {
  const input = `${rootPath}|${relativeId}|${size}|${Math.round(lastModifiedMs)}`;
  return crypto.createHash('sha256').update(input).digest('hex');
}

export async function folderExists(folderPath) {
  if (typeof folderPath !== 'string' || !folderPath.trim()) {
    return false;
  }
  try {
    const st = await fs.stat(folderPath);
    return st.isDirectory();
  } catch {
    return false;
  }
}

export async function scanLibraryFolder(rootPath, thumbDimsMap = {}, folderId = '') {
  const resolvedRoot = path.resolve(rootPath);
  const rootName = path.basename(resolvedRoot) || resolvedRoot;

  let rootStat;
  try {
    rootStat = await fs.stat(resolvedRoot);
  } catch {
    return {
      status: 'missing',
      folderId,
      rootName,
      folderName: rootName,
      folderPath: resolvedRoot,
      items: [],
      folders: [],
      imageCount: 0,
      coverImageId: null,
    };
  }

  if (!rootStat.isDirectory()) {
    return {
      status: 'missing',
      folderId,
      rootName,
      folderName: rootName,
      folderPath: resolvedRoot,
      items: [],
      folders: [],
      imageCount: 0,
      coverImageId: null,
    };
  }

  const items = [];
  const dirQueue = [{ absDir: resolvedRoot, folderPath: '' }];
  const visitedDirs = new Set();

  try {
    visitedDirs.add(await fs.realpath(resolvedRoot));
  } catch {
    visitedDirs.add(resolvedRoot);
  }

  while (dirQueue.length > 0) {
    const current = dirQueue.shift();
    let entries;
    try {
      entries = await fs.readdir(current.absDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const absEntry = path.join(current.absDir, entry.name);

      let isDir = entry.isDirectory();
      let isFile = entry.isFile();

      if (entry.isSymbolicLink()) {
        try {
          const targetStat = await fs.stat(absEntry);
          isDir = targetStat.isDirectory();
          isFile = targetStat.isFile();
        } catch {
          continue;
        }
      }

      if (isDir) {
        try {
          const realDir = await fs.realpath(absEntry);
          if (visitedDirs.has(realDir)) {
            continue;
          }
          visitedDirs.add(realDir);
        } catch {
          continue;
        }
        const nextFolderPath = current.folderPath
          ? `${current.folderPath}/${entry.name}`
          : entry.name;
        dirQueue.push({ absDir: absEntry, folderPath: nextFolderPath });
        continue;
      }

      const mediaType = isFile ? getMediaType(entry.name) : null;
      if (!isFile || !mediaType) {
        continue;
      }

      try {
        const stat = await fs.stat(absEntry);
        if (!stat.isFile()) {
          continue;
        }
        const relativePath = current.folderPath
          ? `${current.folderPath}/${entry.name}`
          : entry.name;
        const compositeId = folderId ? `${folderId}:${relativePath}` : relativePath;
        const lastModified = Math.round(stat.mtimeMs);
        const hash = computeThumbHash(resolvedRoot, relativePath, stat.size, lastModified);
        const dims = thumbDimsMap[hash];

        const item = {
          id: compositeId,
          type: mediaType,
          folderId,
          libraryFolderName: rootName,
          name: entry.name,
          folderPath: current.folderPath,
          folderName: current.folderPath === '' ? rootName : `${rootName}/${current.folderPath}`,
          relativePath,
          size: stat.size,
          lastModified,
        };

        if (dims && dims.width > 0 && dims.height > 0) {
          item.width = dims.width;
          item.height = dims.height;
          item.aspectRatio = dims.width / dims.height;
        }

        items.push(item);
      } catch {
        // Skip unreadable or vanished files cleanly
      }
    }
  }

  items.sort((a, b) => naturalCompare(a.relativePath, b.relativePath));

  const folderGroups = new Map();
  for (const item of items) {
    let group = folderGroups.get(item.folderPath);
    if (!group) {
      group = { name: item.folderName, items: [] };
      folderGroups.set(item.folderPath, group);
    }
    group.items.push(item);
  }

  const folders = [];
  for (const [folderPathKey, group] of folderGroups.entries()) {
    group.items.sort((a, b) => naturalCompare(a.name, b.name));
    folders.push({
      path: folderPathKey,
      name: group.name,
      imageCount: group.items.length,
      coverImageId: group.items[0]?.id ?? null,
    });
  }

  folders.sort((a, b) => {
    if (a.path === '' && b.path !== '') return -1;
    if (b.path === '' && a.path !== '') return 1;
    return naturalCompare(a.path, b.path);
  });

  return {
    status: 'ok',
    folderId,
    rootName,
    folderName: rootName,
    folderPath: resolvedRoot,
    items,
    folders,
    imageCount: items.length,
    coverImageId: items[0]?.id ?? null,
  };
}

export async function scanLibraryFolders(folderEntries, thumbDimsMap = {}) {
  const results = await Promise.all(
    folderEntries.map((entry) => scanLibraryFolder(entry.path, thumbDimsMap, entry.id)),
  );

  const folders = [];
  const items = [];

  for (let i = 0; i < folderEntries.length; i += 1) {
    const entry = folderEntries[i];
    const result = results[i];
    folders.push({
      id: entry.id,
      path: entry.path,
      name: result.rootName,
      status: result.status,
      imageCount: result.items.length,
      coverImageId: result.coverImageId,
      addedAt: entry.addedAt,
    });
    if (result.status === 'ok' && result.items.length > 0) {
      items.push(...result.items);
    }
  }

  return { folders, items };
}

function getOrientedNaturalDimensions(meta, fallbackInfo) {
  let width = typeof meta?.width === 'number' && meta.width > 0 ? meta.width : 0;
  let height = typeof meta?.height === 'number' && meta.height > 0 ? meta.height : 0;

  if (width > 0 && height > 0 && typeof meta?.orientation === 'number' && meta.orientation >= 5 && meta.orientation <= 8) {
    [width, height] = [height, width];
  }

  if (width <= 0 || height <= 0) {
    width = typeof fallbackInfo?.width === 'number' && fallbackInfo.width > 0 ? fallbackInfo.width : 1;
    height = typeof fallbackInfo?.height === 'number' && fallbackInfo.height > 0 ? fallbackInfo.height : 1;
  }

  return { width, height };
}

export async function getOrCreateThumbnail(rootPath, relativeId, store) {
  const resolvedRoot = path.resolve(rootPath);
  const { resolvedPath, ext } = await resolveSafeImagePath(resolvedRoot, relativeId);
  if (SUPPORTED_VIDEO_EXTENSIONS.has(ext)) {
    const err = new Error('Server thumbnails are not generated for video files');
    err.statusCode = 404;
    throw err;
  }
  const stat = await fs.stat(resolvedPath);
  const lastModified = Math.round(stat.mtimeMs);
  const hash = computeThumbHash(resolvedRoot, relativeId, stat.size, lastModified);
  const thumbPath = path.join(store.thumbnailsDir, `${hash}.webp`);

  try {
    await fs.access(thumbPath);
    let dims = store.getThumbDims(hash);
    if (!dims) {
      try {
        const meta = await sharp(resolvedPath, { failOn: 'none', animated: false }).metadata();
        const thumbMeta = await sharp(thumbPath, { failOn: 'none' }).metadata();
        dims = getOrientedNaturalDimensions(meta, thumbMeta);
        store.setThumbDims(hash, dims);
      } catch {
        dims = { width: 0, height: 0 };
      }
    }
    return { thumbPath, width: dims.width, height: dims.height };
  } catch {
    // Cache miss; generate thumbnail
  }

  if (inFlightThumbs.has(hash)) {
    return inFlightThumbs.get(hash);
  }

  const job = (async () => {
    await acquireThumbSlot();
    try {
      // Double check if written while queued
      try {
        await fs.access(thumbPath);
        const existingDims = store.getThumbDims(hash) || { width: 0, height: 0 };
        return { thumbPath, width: existingDims.width, height: existingDims.height };
      } catch {
        // Proceed with generation
      }

      const image = sharp(resolvedPath, { failOn: 'none', animated: false });
      const meta = await image.metadata().catch(() => null);
      const { data, info } = await sharp(resolvedPath, { failOn: 'none', animated: false })
        .rotate()
        .resize({ width: 480, withoutEnlargement: true })
        .webp({ quality: 82 })
        .toBuffer({ resolveWithObject: true });

      const dims = getOrientedNaturalDimensions(meta, info);

      await fs.mkdir(store.thumbnailsDir, { recursive: true });
      thumbTmpCounter += 1;
      const tmpPath = path.join(
        store.thumbnailsDir,
        `${hash}.webp.tmp.${process.pid}.${thumbTmpCounter}`,
      );
      await fs.writeFile(tmpPath, data);
      await fs.rename(tmpPath, thumbPath);

      store.setThumbDims(hash, dims);
      return { thumbPath, width: dims.width, height: dims.height };
    } finally {
      releaseThumbSlot();
    }
  })();

  inFlightThumbs.set(hash, job);
  try {
    return await job;
  } finally {
    inFlightThumbs.delete(hash);
  }
}

const MAX_META_FILE_BYTES = 512 * 1024;

function cleanStringField(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function getSidecarJsonRelativePath(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath) {
    return '';
  }
  const normalized = relativePath.replace(/\\/g, '/');
  const lastSlash = normalized.lastIndexOf('/');
  const lastDot = normalized.lastIndexOf('.');
  const base = lastDot > lastSlash ? normalized.slice(0, lastDot) : normalized;
  return `${base}.json`;
}

export function normalizeSidecarMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  return {
    title: cleanStringField(raw.title),
    description: cleanStringField(raw.description),
    alt_text: cleanStringField(raw.alt_text),
    board: cleanStringField(raw.board),
    search_text: cleanStringField(raw.search_text),
  };
}

export async function readSidecarJsonMeta(rootPath, relativeJsonPath) {
  if (!relativeJsonPath) {
    return { meta: null, lastModified: 0 };
  }
  try {
    const { resolvedPath } = await resolveSafeJsonPath(rootPath, relativeJsonPath);
    const stat = await fs.stat(resolvedPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_META_FILE_BYTES) {
      return { meta: null, lastModified: 0 };
    }
    const text = await fs.readFile(resolvedPath, 'utf8');
    if (!text.trim()) {
      return { meta: null, lastModified: 0 };
    }
    const parsed = JSON.parse(text);
    return {
      meta: normalizeSidecarMeta(parsed),
      lastModified: Math.round(stat.mtimeMs),
    };
  } catch {
    // Missing, invalid, or unreadable JSON sidecars are ignored cleanly.
    return { meta: null, lastModified: 0 };
  }
}

export async function listSidecarJsonFiles(folderEntries) {
  const files = [];

  for (const entry of folderEntries) {
    const resolvedRoot = path.resolve(entry.path);
    let rootStat;
    try {
      rootStat = await fs.stat(resolvedRoot);
      if (!rootStat.isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }

    const dirQueue = [{ absDir: resolvedRoot, folderPath: '' }];
    const visitedDirs = new Set();
    try {
      visitedDirs.add(await fs.realpath(resolvedRoot));
    } catch {
      visitedDirs.add(resolvedRoot);
    }

    while (dirQueue.length > 0) {
      const current = dirQueue.shift();
      let dirEntries;
      try {
        dirEntries = await fs.readdir(current.absDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const dEntry of dirEntries) {
        const absEntry = path.join(current.absDir, dEntry.name);
        let isDir = dEntry.isDirectory();
        let isFile = dEntry.isFile();

        if (dEntry.isSymbolicLink()) {
          try {
            const targetStat = await fs.stat(absEntry);
            isDir = targetStat.isDirectory();
            isFile = targetStat.isFile();
          } catch {
            continue;
          }
        }

        if (isDir) {
          try {
            const realDir = await fs.realpath(absEntry);
            if (visitedDirs.has(realDir)) {
              continue;
            }
            visitedDirs.add(realDir);
          } catch {
            continue;
          }
          const nextFolderPath = current.folderPath
            ? `${current.folderPath}/${dEntry.name}`
            : dEntry.name;
          dirQueue.push({ absDir: absEntry, folderPath: nextFolderPath });
          continue;
        }

        if (!isFile || path.extname(dEntry.name).toLowerCase() !== '.json') {
          continue;
        }

        try {
          const stat = await fs.stat(absEntry);
          if (!stat.isFile()) {
            continue;
          }
          const relativePath = current.folderPath
            ? `${current.folderPath}/${dEntry.name}`
            : dEntry.name;
          const basePath = relativePath.slice(0, -5); // strip ".json"
          files.push({
            id: `${entry.id}:${relativePath}`,
            folderId: entry.id,
            relativePath,
            basePath,
            fileName: dEntry.name,
            lastModified: Math.round(stat.mtimeMs),
            size: stat.size,
          });
        } catch {
          // Skip vanished/unreadable files
        }
      }
    }
  }

  return files;
}
