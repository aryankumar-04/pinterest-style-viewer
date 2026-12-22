export interface PinSidecarMeta {
  title: string;
  description: string;
  alt_text: string;
  board: string;
  search_text: string;
}

export interface SearchHelperHealth {
  ok: boolean;
  version?: string;
  model_loaded?: boolean;
  visual_ready?: boolean;
  items?: number;
  indexing?: boolean;
  sync_version?: number;
  folders?: number;
  db_warning?: string;
}

export type HelperDevState = 'starting' | 'installing' | 'warming_up' | 'ready' | 'failed';

export interface HelperDevStatus {
  state: HelperDevState;
  message: string;
}

export interface FolderIndexStatus {
  path: string;
  key: string;
  name: string;
  total: number;
  indexed: number;
  failed: number;
  status: 'Ready' | 'Indexing';
}

export interface SearchHelperStatus {
  phase: string;
  done: number;
  total: number;
  errors: number;
  files_per_sec: number;
  eta_seconds: number | null;
  sync_version?: number;
  folders?: FolderIndexStatus[];
  bar_active?: boolean;
  bar_done?: number;
  bar_total?: number;
  bar_percent?: number;
  bar_seq?: number;
  bar_complete?: boolean;
  bar_paused?: boolean;
}

export interface IndexingProgressBarState {
  visible: boolean;
  fadingOut: boolean;
  percent: number;
  done: number;
  total: number;
  paused: boolean;
  finishing: boolean;
}

export interface SearchHelperResultItem {
  rel_path: string;
  folder_path?: string;
  folder_key?: string;
  file_name: string;
  kind: 'image' | 'video';
  pin_id: string;
  title: string;
  score: number;
  match: 'text' | 'visual' | 'both' | 'name' | 'tag';
}

export type SearchSuggestionType = 'library' | 'visual' | 'fuzzy';

export interface SearchSuggestion {
  text: string;
  type: SearchSuggestionType;
  count: number;
}

export interface SearchSuggestResponse {
  query: string;
  suggestions: SearchSuggestion[];
}

export interface SearchHelperResponse {
  query: string;
  total: number;
  results: SearchHelperResultItem[];
  visual_ready?: boolean;
  original_query?: string;
  corrected_query?: string | null;
  correction_applied?: boolean;
  did_you_mean?: string | null;
}

export interface SearchHelperRelatedResponse {
  rel_path: string;
  total: number;
  results: SearchHelperResultItem[];
}

export type SearchMode = 'smart' | 'basic';

export interface BasicMetaProgress {
  done: number;
  total: number;
  active: boolean;
}

export interface SidecarFileEntry {
  id: string;
  folderId: string;
  relativePath: string;
  basePath: string;
  fileName: string;
  lastModified: number;
  size: number;
}
