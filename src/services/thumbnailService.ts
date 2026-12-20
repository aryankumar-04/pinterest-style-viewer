import type { ImageItem } from '../types/mosaic';
import { isVideoItem } from '../utils/media';
import { getFullImageUrl, getThumbUrl } from './apiClient';

export interface ThumbnailResult {
  url: string;
  width: number;
  height: number;
  aspectRatio: number;
}

export async function acquireThumbnail(item: ImageItem): Promise<ThumbnailResult> {
  const width = item.width && item.width > 0 ? item.width : 0;
  const height = item.height && item.height > 0 ? item.height : 0;
  const aspectRatio =
    item.aspectRatio && item.aspectRatio > 0
      ? item.aspectRatio
      : width > 0 && height > 0
        ? width / height
        : 0;

  return {
    url: isVideoItem(item) ? getFullImageUrl(item) : getThumbUrl(item),
    width,
    height,
    aspectRatio,
  };
}

export function releaseThumbnail(_id: string): void {
  // Server disk cache handles thumbnail persistence.
}

export function cancelPending(_id: string): void {
  // Browser HTTP requests are managed by the <img> element lifecycle.
}

export async function loadFullImageUrl(item: ImageItem): Promise<string> {
  return getFullImageUrl(item);
}

export function disposeAll(): void {
  // No object URLs or Web Workers to dispose when served from local server.
}
