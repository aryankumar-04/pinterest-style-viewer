import type {
  ImageItem,
  MosaicSettings,
  ServerScanResult,
  ServerState,
} from '../types/mosaic';

export interface PickFolderResponse {
  cancelled: boolean;
  duplicate?: boolean;
  folderId?: string | null;
  path?: string;
  folderName?: string;
  state?: ServerState;
}

export interface RemoveFolderResponse {
  removed: boolean;
  state: ServerState;
}

export interface ToggleLikeResponse {
  likes: string[];
  revision: number;
}

export interface PatchSettingsResponse {
  settings: MosaicSettings;
  revision: number;
}

export interface MigrateResponse {
  state: ServerState;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(url, {
    ...init,
    headers,
    cache: init?.cache ?? 'no-store',
  });

  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const data = (await response.json()) as { error?: string; message?: string };
      if (typeof data.error === 'string' && data.error.trim()) {
        message = data.error;
      } else if (typeof data.message === 'string' && data.message.trim()) {
        message = data.message;
      }
    } catch {
      // Ignore non-JSON error responses
    }
    throw new Error(message);
  }

  return (await response.json()) as T;
}

export function fetchServerState(): Promise<ServerState> {
  return requestJson<ServerState>('/api/state', {
    method: 'GET',
    cache: 'no-store',
  });
}

export function pickServerFolder(initialPath?: string): Promise<PickFolderResponse> {
  return requestJson<PickFolderResponse>('/api/folder/pick', {
    method: 'POST',
    body: JSON.stringify(initialPath ? { initialPath } : {}),
  });
}

export function removeServerFolder(folderId: string): Promise<RemoveFolderResponse> {
  return requestJson<RemoveFolderResponse>('/api/folders/remove', {
    method: 'POST',
    body: JSON.stringify({ folderId }),
  });
}

export async function scanServerFolder(
  rescan = false,
  folderId?: string,
): Promise<ServerScanResult> {
  const raw = await requestJson<Partial<ServerScanResult>>('/api/scan', {
    method: 'POST',
    body: JSON.stringify({
      rescan: Boolean(rescan),
      ...(folderId ? { folderId } : {}),
    }),
  });

  return {
    items: Array.isArray(raw.items) ? raw.items : [],
    folders: Array.isArray(raw.folders) ? raw.folders : [],
  };
}

export function toggleServerLike(
  id: string,
  liked: boolean,
  updatedAt = Date.now(),
): Promise<ToggleLikeResponse> {
  return requestJson<ToggleLikeResponse>('/api/likes/toggle', {
    method: 'POST',
    body: JSON.stringify({ id, liked, updatedAt }),
  });
}

export function patchServerSettings(
  patch: Partial<MosaicSettings>,
  fieldTimestamps?: Partial<Record<keyof MosaicSettings, number>>,
  updatedAt = Date.now(),
): Promise<PatchSettingsResponse> {
  return requestJson<PatchSettingsResponse>('/api/settings', {
    method: 'PATCH',
    body: JSON.stringify({
      ...patch,
      ...(fieldTimestamps ? { fieldTimestamps } : {}),
      updatedAt,
    }),
  });
}

export function migrateBrowserDataToServer(payload: {
  likes: string[];
  settings?: Partial<MosaicSettings>;
}): Promise<MigrateResponse> {
  return requestJson<MigrateResponse>('/api/migrate', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function getThumbUrl(item: ImageItem): string {
  return `/api/thumb?id=${encodeURIComponent(item.id)}&v=${item.lastModified}`;
}

export function getFullImageUrl(item: ImageItem): string {
  return `/api/image?id=${encodeURIComponent(item.id)}&v=${item.lastModified}`;
}
