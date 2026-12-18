import fs from 'node:fs/promises';
import path from 'node:path';

export const SUPPORTED_IMAGE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.avif',
  '.bmp',
]);

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function isSameOrSubpath(target, root) {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;

  if (process.platform === 'win32') {
    return resolvedTarget.toLowerCase().startsWith(rootPrefix.toLowerCase());
  }
  return resolvedTarget.startsWith(rootPrefix);
}

export function createSecurityMiddleware(port = 4545) {
  const canonicalHost = `127.0.0.1:${port}`;
  const localhostHost = `localhost:${port}`;
  const allowedHosts = new Set([canonicalHost, localhostHost]);
  const allowedOrigins = new Set([
    `http://${canonicalHost}`,
    `http://${localhostHost}`,
  ]);

  return function securityMiddleware(req, res, next) {
    const remoteAddress = req.socket?.remoteAddress || '';
    if (!LOOPBACK_ADDRESSES.has(remoteAddress)) {
      res.status(403).json({ error: 'Forbidden: loopback access only' });
      return;
    }

    const rawHost =
      typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
    if (!allowedHosts.has(rawHost)) {
      res.status(403).json({ error: 'Forbidden: invalid host header' });
      return;
    }

    if (req.headers.origin !== undefined) {
      const rawOrigin =
        typeof req.headers.origin === 'string'
          ? req.headers.origin.trim().toLowerCase()
          : '';
      if (!allowedOrigins.has(rawOrigin)) {
        res.status(403).json({ error: 'Forbidden: invalid origin header' });
        return;
      }
    }

    if (rawHost === localhostHost && (req.method === 'GET' || req.method === 'HEAD')) {
      res.redirect(302, `http://${canonicalHost}${req.originalUrl || '/'}`);
      return;
    }

    next();
  };
}

function makePathError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export async function resolveSafeImagePath(rootDir, relativeId) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw makePathError('No root folder configured', 400);
  }
  if (typeof relativeId !== 'string' || !relativeId) {
    throw makePathError('Missing image id', 400);
  }
  if (relativeId.includes('\0')) {
    throw makePathError('Invalid image id: null byte', 400);
  }
  if (relativeId.startsWith('/') || relativeId.startsWith('\\')) {
    throw makePathError('Invalid image id: leading slash', 403);
  }
  if (relativeId.includes(':')) {
    throw makePathError('Invalid image id: drive letter not allowed', 403);
  }

  const segments = relativeId.split(/[/\\]+/);
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw makePathError('Invalid image id: traversal segment not allowed', 403);
  }

  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, ...segments);

  if (!isSameOrSubpath(resolvedTarget, resolvedRoot)) {
    throw makePathError('Forbidden: path escapes root folder', 403);
  }

  const ext = path.extname(resolvedTarget).toLowerCase();
  if (!SUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
    throw makePathError('Unsupported file type', 403);
  }

  let realRoot;
  let realTarget;
  try {
    realRoot = await fs.realpath(resolvedRoot);
    realTarget = await fs.realpath(resolvedTarget);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw makePathError('Image not found', 404);
    }
    throw makePathError('Image inaccessible', 404);
  }

  if (!isSameOrSubpath(realTarget, realRoot)) {
    throw makePathError('Forbidden: symlink escapes root folder', 403);
  }

  return {
    resolvedPath: realTarget,
    ext,
  };
}
