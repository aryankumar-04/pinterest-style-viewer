import { getMediaType } from '../fs/folderScanner';
import type { ImageItem } from '../types/mosaic';

export function isVideoItem(item: Pick<ImageItem, 'type' | 'name'>): boolean {
  if (item.type === 'video') {
    return true;
  }
  if (item.type === 'image') {
    return false;
  }
  return getMediaType(item.name) === 'video';
}

export function withVideoPreviewFragment(url: string): string {
  if (!url) {
    return url;
  }
  return url.includes('#') ? url : `${url}#t=0.1`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return '';
  }
  const totalSeconds = Math.floor(seconds);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${minutes}:${String(secs).padStart(2, '0')}`;
}

export function releaseVideoElement(video: HTMLVideoElement | null): void {
  if (!video) {
    return;
  }
  try {
    video.pause();
    video.removeAttribute('src');
    video.load();
  } catch {
    // Ignore teardown errors from detached media elements
  }
}

let activeVideoElement: HTMLVideoElement | null = null;

export function registerPlayingVideo(video: HTMLVideoElement): void {
  if (activeVideoElement && activeVideoElement !== video) {
    try {
      activeVideoElement.pause();
    } catch {
      // Ignore pause errors on stale elements
    }
  }
  activeVideoElement = video;
}

export function unregisterVideo(video: HTMLVideoElement | null): void {
  if (video && activeVideoElement === video) {
    activeVideoElement = null;
  }
}

export function pauseActiveVideo(): void {
  if (activeVideoElement) {
    try {
      activeVideoElement.pause();
    } catch {
      // Ignore pause errors on stale elements
    }
    activeVideoElement = null;
  }
}
