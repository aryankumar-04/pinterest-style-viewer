import {
  HELPER_FIRST_SEARCH_TIMEOUT_MS,
  HELPER_HEALTH_TIMEOUT_MS,
  HELPER_SEARCH_TIMEOUT_MS,
  HELPER_SUGGEST_TIMEOUT_MS,
  RELATED_PAGE_SIZE,
  SEARCH_PAGE_SIZE,
  SUGGEST_MAX_LIMIT,
} from '../config/searchConfig';
import type {
  FolderIndexStatus,
  HelperDevState,
  HelperDevStatus,
  SearchHelperHealth,
  SearchHelperRelatedResponse,
  SearchHelperResponse,
  SearchHelperStatus,
  SearchSuggestion,
  SearchSuggestResponse,
} from '../types/search';

export class HelperTimeoutError extends Error {
  constructor(message = 'Search helper request timed out') {
    super(message);
    this.name = 'HelperTimeoutError';
  }
}

function createTimeoutController(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { controller: AbortController; cleanup: () => void; timedOut: () => boolean } {
  const controller = new AbortController();
  let didTimeout = false;

  const timer = window.setTimeout(() => {
    didTimeout = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    controller,
    timedOut: () => didTimeout,
    cleanup: () => {
      window.clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

export async function checkHelperHealth(
  baseUrl: string,
  externalSignal?: AbortSignal,
): Promise<SearchHelperHealth | null> {
  const { controller, cleanup } = createTimeoutController(
    HELPER_HEALTH_TIMEOUT_MS,
    externalSignal,
  );
  try {
    const res = await fetch(`${baseUrl}/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) {
      return null;
    }
    const data = (await res.json()) as Partial<SearchHelperHealth>;
    if (!data || data.ok !== true) {
      return null;
    }
    const modelLoaded = Boolean(data.model_loaded);
    return {
      ok: true,
      version: typeof data.version === 'string' ? data.version : undefined,
      model_loaded: modelLoaded,
      visual_ready:
        typeof data.visual_ready === 'boolean' ? data.visual_ready : modelLoaded,
      items: typeof data.items === 'number' ? data.items : undefined,
      indexing: Boolean(data.indexing),
      sync_version: typeof data.sync_version === 'number' ? data.sync_version : undefined,
      folders: typeof data.folders === 'number' ? data.folders : undefined,
      db_warning: typeof data.db_warning === 'string' ? data.db_warning : undefined,
    };
  } catch {
    return null;
  } finally {
    cleanup();
  }
}

const VALID_DEV_STATES = new Set<HelperDevState>([
  'starting',
  'installing',
  'warming_up',
  'ready',
  'failed',
]);

export async function fetchDevHelperStatus(
  externalSignal?: AbortSignal,
): Promise<HelperDevStatus | null> {
  const { controller, cleanup } = createTimeoutController(
    HELPER_HEALTH_TIMEOUT_MS,
    externalSignal,
  );
  try {
    const res = await fetch('/__helper-status', {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) {
      return null;
    }
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      return null;
    }
    const data = (await res.json()) as Partial<HelperDevStatus>;
    if (!data || typeof data.state !== 'string' || !VALID_DEV_STATES.has(data.state as HelperDevState)) {
      return null;
    }
    return {
      state: data.state as HelperDevState,
      message: typeof data.message === 'string' ? data.message : '',
    };
  } catch {
    return null;
  } finally {
    cleanup();
  }
}

export async function fetchHelperStatus(
  baseUrl: string,
  externalSignal?: AbortSignal,
): Promise<SearchHelperStatus | null> {
  const { controller, cleanup } = createTimeoutController(
    HELPER_HEALTH_TIMEOUT_MS,
    externalSignal,
  );
  try {
    const res = await fetch(`${baseUrl}/status`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) {
      return null;
    }
    const data = (await res.json()) as Partial<SearchHelperStatus>;
    if (!data || typeof data !== 'object') {
      return null;
    }
    return normalizeStatus(data);
  } catch {
    return null;
  } finally {
    cleanup();
  }
}

export async function queryHelperSuggest(
  baseUrl: string,
  query: string,
  limit = SUGGEST_MAX_LIMIT,
  externalSignal?: AbortSignal,
): Promise<SearchSuggestResponse> {
  const { controller, cleanup, timedOut } = createTimeoutController(
    HELPER_SUGGEST_TIMEOUT_MS,
    externalSignal,
  );

  try {
    const trimmed = query.slice(0, 100);
    const params = new URLSearchParams({
      q: trimmed,
      limit: String(Math.max(1, Math.min(20, limit))),
    });
    const res = await fetch(`${baseUrl}/suggest?${params.toString()}`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Helper suggest HTTP ${res.status}`);
    }
    const data = (await res.json()) as Partial<SearchSuggestResponse>;
    const rawList = Array.isArray(data?.suggestions) ? data.suggestions : [];
    const suggestions: SearchSuggestion[] = [];
    for (const row of rawList) {
      if (!row || typeof row.text !== 'string') continue;
      const type =
        row.type === 'library' || row.type === 'visual' || row.type === 'fuzzy'
          ? row.type
          : 'library';
      suggestions.push({
        text: row.text,
        type,
        count: typeof row.count === 'number' ? row.count : 0,
      });
    }
    return {
      query: typeof data?.query === 'string' ? data.query : trimmed,
      suggestions,
    };
  } catch (err) {
    if (timedOut()) {
      throw new HelperTimeoutError('Suggest request timed out');
    }
    throw err;
  } finally {
    cleanup();
  }
}

export async function queryHelperSearch(
  baseUrl: string,
  query: string,
  offset = 0,
  limit = SEARCH_PAGE_SIZE,
  externalSignal?: AbortSignal,
  options?: { kind?: 'all' | 'image' | 'video'; isFirstSearch?: boolean; correct?: boolean },
): Promise<SearchHelperResponse> {
  const timeoutMs = options?.isFirstSearch
    ? HELPER_FIRST_SEARCH_TIMEOUT_MS
    : HELPER_SEARCH_TIMEOUT_MS;
  const { controller, cleanup, timedOut } = createTimeoutController(
    timeoutMs,
    externalSignal,
  );

  try {
    const params = new URLSearchParams({
      q: query,
      limit: String(limit),
      offset: String(offset),
    });
    if (options?.kind === 'image' || options?.kind === 'video') {
      params.set('kind', options.kind);
    }
    if (options?.correct === false) {
      params.set('correct', '0');
    } else if (options?.correct === true) {
      params.set('correct', '1');
    }
    const res = await fetch(`${baseUrl}/search?${params.toString()}`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Helper search HTTP ${res.status}`);
    }
    const data = (await res.json()) as Partial<SearchHelperResponse>;
    if (!data || !Array.isArray(data.results)) {
      throw new Error('Invalid helper search response');
    }
    return {
      query: typeof data.query === 'string' ? data.query : query,
      total: typeof data.total === 'number' ? data.total : data.results.length,
      results: data.results,
      visual_ready:
        typeof data.visual_ready === 'boolean' ? data.visual_ready : undefined,
      original_query: typeof data.original_query === 'string' ? data.original_query : query,
      corrected_query: typeof data.corrected_query === 'string' ? data.corrected_query : null,
      correction_applied: Boolean(data.correction_applied),
      did_you_mean: typeof data.did_you_mean === 'string' ? data.did_you_mean : null,
    };
  } catch (err) {
    if (timedOut()) {
      throw new HelperTimeoutError();
    }
    throw err;
  } finally {
    cleanup();
  }
}

export class HelperNotFoundError extends Error {
  constructor(message = 'Item not found in search index') {
    super(message);
    this.name = 'HelperNotFoundError';
  }
}

export async function queryHelperRelated(
  baseUrl: string,
  relPath: string,
  offset = 0,
  limit = RELATED_PAGE_SIZE,
  externalSignal?: AbortSignal,
  options?: { kind?: 'all' | 'image' | 'video'; folderPath?: string },
): Promise<SearchHelperRelatedResponse> {
  const { controller, cleanup, timedOut } = createTimeoutController(
    HELPER_SEARCH_TIMEOUT_MS,
    externalSignal,
  );

  try {
    const params = new URLSearchParams({
      rel_path: relPath,
      limit: String(limit),
      offset: String(offset),
    });
    if (options?.folderPath) {
      params.set('folder_path', options.folderPath);
    }
    if (options?.kind === 'image' || options?.kind === 'video') {
      params.set('kind', options.kind);
    }
    const res = await fetch(`${baseUrl}/related?${params.toString()}`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (res.status === 404) {
      throw new HelperNotFoundError();
    }
    if (!res.ok) {
      throw new Error(`Helper related HTTP ${res.status}`);
    }
    const data = (await res.json()) as Partial<SearchHelperRelatedResponse>;
    if (!data || !Array.isArray(data.results)) {
      throw new Error('Invalid helper related response');
    }
    return {
      rel_path: typeof data.rel_path === 'string' ? data.rel_path : relPath,
      total: typeof data.total === 'number' ? data.total : data.results.length,
      results: data.results,
    };
  } catch (err) {
    if (timedOut()) {
      throw new HelperTimeoutError();
    }
    throw err;
  } finally {
    cleanup();
  }
}

export async function triggerHelperScan(baseUrl: string): Promise<boolean> {
  const { controller, cleanup } = createTimeoutController(HELPER_HEALTH_TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}/scan`, {
      method: 'POST',
      cache: 'no-store',
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    cleanup();
  }
}

export async function pauseHelperIndexing(
  baseUrl: string,
): Promise<SearchHelperStatus | null> {
  const { controller, cleanup } = createTimeoutController(HELPER_HEALTH_TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}/pause`, {
      method: 'POST',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { status?: Partial<SearchHelperStatus> };
    return data?.status ? normalizeStatus(data.status) : null;
  } catch {
    return null;
  } finally {
    cleanup();
  }
}

export async function resumeHelperIndexing(
  baseUrl: string,
): Promise<SearchHelperStatus | null> {
  const { controller, cleanup } = createTimeoutController(HELPER_HEALTH_TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}/resume`, {
      method: 'POST',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { status?: Partial<SearchHelperStatus> };
    return data?.status ? normalizeStatus(data.status) : null;
  } catch {
    return null;
  } finally {
    cleanup();
  }
}

function normalizeFolderStatuses(raw: unknown): FolderIndexStatus[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const out: FolderIndexStatus[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Partial<FolderIndexStatus>;
    if (typeof obj.path !== 'string') continue;
    out.push({
      path: obj.path,
      key: typeof obj.key === 'string' ? obj.key : obj.path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(),
      name: typeof obj.name === 'string' ? obj.name : obj.path,
      total: typeof obj.total === 'number' ? obj.total : 0,
      indexed: typeof obj.indexed === 'number' ? obj.indexed : 0,
      failed: typeof obj.failed === 'number' ? obj.failed : 0,
      status: obj.status === 'Indexing' ? 'Indexing' : 'Ready',
    });
  }
  return out;
}

function normalizeStatus(data: Partial<SearchHelperStatus>): SearchHelperStatus {
  return {
    phase: typeof data.phase === 'string' ? data.phase : 'idle',
    done: typeof data.done === 'number' ? data.done : 0,
    total: typeof data.total === 'number' ? data.total : 0,
    errors: typeof data.errors === 'number' ? data.errors : 0,
    files_per_sec: typeof data.files_per_sec === 'number' ? data.files_per_sec : 0,
    eta_seconds: typeof data.eta_seconds === 'number' ? data.eta_seconds : null,
    sync_version: typeof data.sync_version === 'number' ? data.sync_version : undefined,
    folders: normalizeFolderStatuses(data.folders),
    bar_active: typeof data.bar_active === 'boolean' ? data.bar_active : undefined,
    bar_done: typeof data.bar_done === 'number' ? data.bar_done : undefined,
    bar_total: typeof data.bar_total === 'number' ? data.bar_total : undefined,
    bar_percent: typeof data.bar_percent === 'number' ? data.bar_percent : undefined,
    bar_seq: typeof data.bar_seq === 'number' ? data.bar_seq : undefined,
    bar_complete: typeof data.bar_complete === 'boolean' ? data.bar_complete : undefined,
    bar_paused: typeof data.bar_paused === 'boolean' ? data.bar_paused : undefined,
  };
}

export function normalizeRelPath(raw: string): string {
  return raw
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .trim();
}
