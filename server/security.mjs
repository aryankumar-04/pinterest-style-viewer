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

export const SUPPORTED_VIDEO_EXTENSIONS = new Set([
  '.mp4',
  '.webm',
  '.mov',
  '.m4v',
  '.ogv',
]);

export const SUPPORTED_MEDIA_EXTENSIONS = new Set([
  ...SUPPORTED_IMAGE_EXTENSIONS,
  ...SUPPORTED_VIDEO_EXTENSIONS,
]);

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function isLoopbackAddress(remoteAddress = '') {
  return LOOPBACK_ADDRESSES.has(remoteAddress);
}

function extractIPv4(rawAddress = '') {
  const normalized = rawAddress.trim().toLowerCase();
  const candidate = normalized.startsWith('::ffff:') ? normalized.slice(7) : normalized;
  const parts = candidate.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const num = Number(part);
    if (num < 0 || num > 255) {
      return null;
    }
    octets.push(num);
  }
  return octets;
}

function isPrivateOrLoopbackIPv4(rawAddress = '') {
  const octets = extractIPv4(rawAddress);
  if (!octets) {
    return false;
  }
  const [a, b] = octets;
  if (a === 127 || a === 10) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  return false;
}

function isPrivateOrLoopbackIPv6(rawAddress = '') {
  const clean = rawAddress.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (clean === '::1') {
    return true;
  }
  if (clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd')) {
    return true;
  }
  return false;
}

function isLanOrLoopbackAddress(remoteAddress = '') {
  if (isLoopbackAddress(remoteAddress)) {
    return true;
  }
  return isPrivateOrLoopbackIPv4(remoteAddress) || isPrivateOrLoopbackIPv6(remoteAddress);
}

function parseHostAndPort(rawHost = '') {
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) {
      return null;
    }
    const hostname = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (!rest.startsWith(':')) {
      return { hostname, port: '' };
    }
    return { hostname, port: rest.slice(1) };
  }
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx === -1) {
    return { hostname: trimmed, port: '' };
  }
  return {
    hostname: trimmed.slice(0, colonIdx),
    port: trimmed.slice(colonIdx + 1),
  };
}

function isAllowedHostname(hostname, allowLan) {
  if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1') {
    return true;
  }
  if (!allowLan) {
    return false;
  }
  return (
    isPrivateOrLoopbackIPv4(hostname) ||
    isPrivateOrLoopbackIPv6(hostname) ||
    hostname.endsWith('.local')
  );
}

function isSameOrSubpath(target, root) {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;

  if (process.platform === 'win32') {
    return resolvedTarget.toLowerCase().startsWith(rootPrefix.toLowerCase());
  }
  return resolvedTarget.startsWith(rootPrefix);
}

export function createSecurityMiddleware(port = 4545, { allowLan = false } = {}) {
  const canonicalHost = `127.0.0.1:${port}`;
  const localhostHost = `localhost:${port}`;
  const expectedPort = String(port);

  return function securityMiddleware(req, res, next) {
    const remoteAddress = req.socket?.remoteAddress || '';
    const addressAllowed = allowLan
      ? isLanOrLoopbackAddress(remoteAddress)
      : isLoopbackAddress(remoteAddress);

    if (!addressAllowed) {
      res.status(403).json({
        error: allowLan
          ? 'Forbidden: local network access only'
          : 'Forbidden: loopback access only',
      });
      return;
    }

    const rawHost =
      typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
    const parsedHost = parseHostAndPort(rawHost);
    if (
      !parsedHost ||
      parsedHost.port !== expectedPort ||
      !isAllowedHostname(parsedHost.hostname, allowLan)
    ) {
      res.status(403).json({ error: 'Forbidden: invalid host header' });
      return;
    }

    if (req.headers.origin !== undefined) {
      const rawOrigin =
        typeof req.headers.origin === 'string'
          ? req.headers.origin.trim().toLowerCase()
          : '';
      let originAllowed = false;
      try {
        const parsedOrigin = new URL(rawOrigin);
        const originHost = parsedOrigin.hostname.replace(/^\[|\]$/g, '');
        if (parsedOrigin.protocol === 'http:' && isAllowedHostname(originHost, allowLan)) {
          originAllowed = allowLan ? true : parsedOrigin.port === expectedPort;
        }
      } catch {
        originAllowed = false;
      }

      if (!originAllowed) {
        res.status(403).json({ error: 'Forbidden: invalid origin header' });
        return;
      }
    }

    if (
      rawHost === localhostHost &&
      isLoopbackAddress(remoteAddress) &&
      (req.method === 'GET' || req.method === 'HEAD')
    ) {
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

async function resolveSafePath(rootDir, relativeId, allowedExtensions, label = 'image') {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw makePathError('No root folder configured', 400);
  }
  if (typeof relativeId !== 'string' || !relativeId) {
    throw makePathError(`Missing ${label} id`, 400);
  }
  if (relativeId.includes('\0')) {
    throw makePathError(`Invalid ${label} id: null byte`, 400);
  }
  if (relativeId.startsWith('/') || relativeId.startsWith('\\')) {
    throw makePathError(`Invalid ${label} id: leading slash`, 403);
  }
  if (relativeId.includes(':')) {
    throw makePathError(`Invalid ${label} id: drive letter not allowed`, 403);
  }

  const segments = relativeId.split(/[/\\]+/);
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw makePathError(`Invalid ${label} id: traversal segment not allowed`, 403);
  }

  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, ...segments);

  if (!isSameOrSubpath(resolvedTarget, resolvedRoot)) {
    throw makePathError('Forbidden: path escapes root folder', 403);
  }

  const ext = path.extname(resolvedTarget).toLowerCase();
  if (!allowedExtensions.has(ext)) {
    throw makePathError('Unsupported file type', 403);
  }

  let realRoot;
  let realTarget;
  try {
    realRoot = await fs.realpath(resolvedRoot);
    realTarget = await fs.realpath(resolvedTarget);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw makePathError(`${label === 'json' ? 'Metadata' : 'Image'} not found`, 404);
    }
    throw makePathError(`${label === 'json' ? 'Metadata' : 'Image'} inaccessible`, 404);
  }

  if (!isSameOrSubpath(realTarget, realRoot)) {
    throw makePathError('Forbidden: symlink escapes root folder', 403);
  }

  return {
    resolvedPath: realTarget,
    ext,
  };
}

export async function resolveSafeImagePath(rootDir, relativeId) {
  return resolveSafePath(rootDir, relativeId, SUPPORTED_MEDIA_EXTENSIONS, 'image');
}

const SUPPORTED_JSON_EXTENSIONS = new Set(['.json']);

export async function resolveSafeJsonPath(rootDir, relativeId) {
  return resolveSafePath(rootDir, relativeId, SUPPORTED_JSON_EXTENSIONS, 'json');
}
