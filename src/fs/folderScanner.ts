import type { MediaType } from '../types/mosaic';

export const SUPPORTED_IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'gif',
  'avif',
  'bmp',
]);

export const SUPPORTED_VIDEO_EXTENSIONS = new Set([
  'mp4',
  'webm',
  'mov',
  'm4v',
  'ogv',
]);

const naturalCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

export function naturalCompare(a: string, b: string): number {
  return naturalCollator.compare(a, b);
}

function getFileExtension(fileName: string): string {
  const dotIndex = fileName.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex === fileName.length - 1) {
    return '';
  }
  return fileName.slice(dotIndex + 1).toLowerCase();
}

export function isSupportedImageFile(fileName: string): boolean {
  const ext = getFileExtension(fileName);
  return ext.length > 0 && SUPPORTED_IMAGE_EXTENSIONS.has(ext);
}

export function isSupportedVideoFile(fileName: string): boolean {
  const ext = getFileExtension(fileName);
  return ext.length > 0 && SUPPORTED_VIDEO_EXTENSIONS.has(ext);
}

export function getMediaType(fileName: string, mimeType?: string): MediaType | null {
  if (isSupportedVideoFile(fileName)) {
    return 'video';
  }
  if (isSupportedImageFile(fileName)) {
    return 'image';
  }
  if (mimeType) {
    const normalized = mimeType.toLowerCase();
    if (normalized.startsWith('video/')) {
      return 'video';
    }
    if (normalized.startsWith('image/')) {
      return 'image';
    }
  }
  return null;
}

export function isSupportedMediaFile(fileName: string, mimeType?: string): boolean {
  return getMediaType(fileName, mimeType) !== null;
}
