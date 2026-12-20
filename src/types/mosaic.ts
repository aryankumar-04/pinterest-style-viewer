export type NavTab = 'home' | 'liked' | 'folders' | 'settings';

export type SortOrder = 'name' | 'newest' | 'random';

export type ColumnSize = 'compact' | 'standard' | 'large';

export type ThemeMode = 'light' | 'dark' | 'system';

export type MediaType = 'image' | 'video';

export type MediaFilter = 'all' | 'image' | 'video';

export interface ImageItem {
  id: string;
  type?: MediaType;
  folderId: string;
  libraryFolderName: string;
  name: string;
  folderPath: string;
  folderName: string;
  relativePath: string;
  size: number;
  lastModified: number;
  width?: number;
  height?: number;
  aspectRatio?: number;
}

export interface FolderSummary {
  id: string;
  path: string;
  name: string;
  status: 'ok' | 'missing';
  imageCount: number;
  coverImageId: string | null;
  addedAt?: number;
}

export interface LibraryFolderEntry {
  id: string;
  path: string;
  name: string;
  exists: boolean;
  addedAt: number;
}

export interface MosaicSettings {
  sortOrder: SortOrder;
  columnSize: ColumnSize;
  theme: ThemeMode;
  mediaFilter?: MediaFilter;
}

export type FolderPermissionState = 'none' | 'missing' | 'granted' | 'scanning' | 'error';

export interface ToastMessage {
  id: number;
  text: string;
}

export interface ServerState {
  revision: number;
  lastFolder: string | null;
  folderExists: boolean;
  folderName: string | null;
  folders: LibraryFolderEntry[];
  likes: string[];
  settings: MosaicSettings;
  migratedFromBrowser: boolean;
}

export interface ServerScanResult {
  folders: FolderSummary[];
  items: ImageItem[];
}
