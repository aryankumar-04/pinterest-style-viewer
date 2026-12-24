import { useEffect, useId, useState } from 'react';
import {
  ArrowDownAZ,
  Check,
  Clock,
  Folder,
  Monitor,
  Moon,
  Shuffle,
  SlidersHorizontal,
  Sun,
} from 'lucide-react';
import {
  DEFAULT_SEARCH_HELPER_URL,
  normalizeHelperUrl,
} from '../config/searchConfig';
import { checkHelperHealth } from '../services/searchHelper';
import type {
  ColumnSize,
  FolderSummary,
  MosaicSettings,
  SortOrder,
  ThemeMode,
} from '../types/mosaic';
import type {
  HelperDevStatus,
  IndexingProgressBarState,
  SearchHelperHealth,
  SearchHelperStatus,
} from '../types/search';
import { FolderActionsMenu } from './FolderActionsMenu';
import styles from './SettingsView.module.css';

export type SettingsTab = 'appearance' | 'library';

export interface SettingsViewProps {
  folders: FolderSummary[];
  imageCount: number;
  settings: MosaicSettings;
  isScanning: boolean;
  isAddingFolder: boolean;
  onAddFolder: () => void;
  onRescan: () => void;
  onRequestRemoveFolder: (folder: FolderSummary) => void;
  onUpdateSettings: (next: MosaicSettings) => void;
  helperUrl?: string;
  helperOnline?: boolean;
  helperHealth?: SearchHelperHealth | null;
  helperStatus?: SearchHelperStatus | null;
  helperDevStatus?: HelperDevStatus | null;
  indexBarState?: IndexingProgressBarState;
  activeTab?: SettingsTab;
  onTabChange?: (tab: SettingsTab) => void;
  onUpdateHelperUrl?: (url: string) => void;
  onScanNewFiles?: () => void;
  onPauseHelper?: () => void;
  onResumeHelper?: () => void;
  inSheet?: boolean;
}

const SETTINGS_TABS: { id: SettingsTab; label: string; shortLabel: string }[] = [
  { id: 'appearance', label: 'Appearance & Sorting', shortLabel: 'Appearance & Sorting' },
  { id: 'library', label: 'Library & Search', shortLabel: 'Library & Search' },
];

const THEME_OPTIONS: { value: ThemeMode; label: string }[] = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'System' },
];

const SORT_OPTIONS: { value: SortOrder; label: string }[] = [
  { value: 'name', label: 'Name' },
  { value: 'newest', label: 'Newest' },
  { value: 'random', label: 'Random' },
];

const COLUMN_SIZE_OPTIONS: { value: ColumnSize; label: string; bars: number }[] = [
  { value: 'compact', label: 'Compact', bars: 4 },
  { value: 'standard', label: 'Standard', bars: 3 },
  { value: 'large', label: 'Large', bars: 2 },
];

function formatEta(seconds: number | null | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
    return '—';
  }
  const rounded = Math.round(seconds);
  if (rounded < 60) {
    return `${rounded}s`;
  }
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  return `${mins}m ${secs}s`;
}

function getPhaseLabel(phase: string): string {
  switch (phase) {
    case 'scanning':
      return 'Scanning folders…';
    case 'loading_model':
      return 'Loading model…';
    case 'indexing':
      return 'Indexing…';
    case 'paused':
      return 'Paused';
    case 'error':
      return 'Indexing error';
    default:
      return 'Idle';
  }
}

export function SettingsView({
  folders,
  imageCount,
  settings,
  isScanning,
  isAddingFolder,
  onAddFolder,
  onRescan,
  onRequestRemoveFolder,
  onUpdateSettings,
  helperUrl = DEFAULT_SEARCH_HELPER_URL,
  helperOnline = false,
  helperHealth = null,
  helperStatus = null,
  helperDevStatus = null,
  indexBarState,
  activeTab: controlledTab,
  onTabChange,
  onUpdateHelperUrl,
  onScanNewFiles,
  onPauseHelper,
  onResumeHelper,
  inSheet = false,
}: SettingsViewProps) {
  const [internalTab, setInternalTab] = useState<SettingsTab>('appearance');
  const currentTab = controlledTab ?? internalTab;
  const setCurrentTab = (next: SettingsTab) => {
    if (onTabChange) {
      onTabChange(next);
    } else {
      setInternalTab(next);
    }
  };

  const uid = useId();
  const [helperDraft, setHelperDraft] = useState(helperUrl);
  const [helperUrlError, setHelperUrlError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);

  useEffect(() => {
    setHelperDraft(helperUrl);
    setHelperUrlError(null);
    setTestResult(null);
  }, [helperUrl]);

  const handleSaveHelperUrl = () => {
    const normalized = normalizeHelperUrl(helperDraft);
    if (!normalized) {
      setHelperUrlError('Enter a valid http:// or https:// address.');
      return;
    }
    setHelperUrlError(null);
    setTestResult(null);
    onUpdateHelperUrl?.(normalized);
  };

  const handleTestConnection = async () => {
    const normalized = normalizeHelperUrl(helperDraft);
    if (!normalized) {
      setHelperUrlError('Enter a valid http:// or https:// address.');
      setTestResult(null);
      return;
    }
    setHelperUrlError(null);
    setTesting(true);
    setTestResult(null);
    try {
      const health = await checkHelperHealth(normalized);
      if (health) {
        const parts: string[] = ['Connected'];
        if (health.version) parts.push(`v${health.version}`);
        if (typeof health.items === 'number') {
          parts.push(`${health.items.toLocaleString()} indexed`);
        }
        parts.push(health.model_loaded ? 'model loaded' : 'model not loaded');
        setTestResult({ ok: true, text: parts.join(' · ') });
      } else {
        setTestResult({
          ok: false,
          text: `Could not reach helper at ${normalized}.`,
        });
      }
    } finally {
      setTesting(false);
    }
  };

  const phase = helperStatus?.phase ?? (helperHealth?.indexing ? 'indexing' : 'idle');
  const isIndexingPhase =
    helperOnline &&
    (phase === 'scanning' ||
      phase === 'loading_model' ||
      phase === 'indexing' ||
      phase === 'paused' ||
      Boolean(helperHealth?.indexing));
  const isPaused = phase === 'paused' || Boolean(indexBarState?.paused);
  const useBarNumbers = Boolean(
    helperOnline && indexBarState && (indexBarState.visible || indexBarState.finishing) && indexBarState.total > 0,
  );
  const showIndexCard =
    helperOnline && (isIndexingPhase || Boolean(indexBarState?.visible || indexBarState?.finishing));
  const progressDone = useBarNumbers
    ? indexBarState!.done
    : (helperStatus?.bar_total ?? 0) > 0
      ? (helperStatus?.bar_done ?? 0)
      : (helperStatus?.done ?? 0);
  const progressTotal = useBarNumbers
    ? indexBarState!.total
    : (helperStatus?.bar_total ?? 0) > 0
      ? (helperStatus?.bar_total ?? 0)
      : (helperStatus?.total ?? 0);
  const progressPct = useBarNumbers
    ? Math.max(0, Math.min(100, indexBarState!.percent))
    : progressTotal > 0
      ? Math.min(100, (progressDone / progressTotal) * 100)
      : 0;
  const progressPhaseLabel = indexBarState?.finishing && !isIndexingPhase
    ? 'Complete'
    : indexBarState?.finishing
      ? 'Complete'
      : getPhaseLabel(phase);

  const folderCount = folders.length;
  const imageText =
    imageCount === 1 ? '1 image' : `${imageCount.toLocaleString()} images`;
  const folderText =
    folderCount === 1 ? '1 folder' : `${folderCount.toLocaleString()} folders`;

  const inputId = `${uid}-helper-url`;
  const appearanceLabelId = `${uid}-appearance-label`;
  const sortLabelId = `${uid}-sort-label`;
  const columnLabelId = `${uid}-column-label`;
  const appearanceTabId = `${uid}-tab-appearance`;
  const libraryTabId = `${uid}-tab-library`;
  const appearancePanelId = `${uid}-panel-appearance`;
  const libraryPanelId = `${uid}-panel-library`;

  const helperStatusLabel = helperOnline
    ? 'Smart search on'
    : helperDevStatus?.state === 'installing'
      ? 'Installing packages (first run only)'
      : helperDevStatus?.state === 'starting'
        ? helperDevStatus.message || 'Starting search helper…'
        : 'Basic search';
  const showDevStatusBanner =
    Boolean(helperDevStatus?.message) &&
    !helperOnline &&
    helperDevStatus?.state !== 'ready' &&
    helperDevStatus?.state !== 'warming_up';

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (
      event.key === 'ArrowDown' ||
      event.key === 'ArrowRight' ||
      event.key === 'ArrowUp' ||
      event.key === 'ArrowLeft'
    ) {
      event.preventDefault();
      const nextIndex = (index + 1) % SETTINGS_TABS.length;
      setCurrentTab(SETTINGS_TABS[nextIndex].id);
    } else if (event.key === 'Home') {
      event.preventDefault();
      setCurrentTab(SETTINGS_TABS[0].id);
    } else if (event.key === 'End') {
      event.preventDefault();
      setCurrentTab(SETTINGS_TABS[SETTINGS_TABS.length - 1].id);
    }
  };

  const renderThemePreview = (mode: ThemeMode) => {
    if (mode === 'light') {
      return (
        <span className={`${styles.themePreview} ${styles.themePreviewLight}`} aria-hidden="true">
          <span className={styles.previewSidebar} />
          <span className={styles.previewMain}>
            <span className={styles.previewPill} />
            <span className={styles.previewGrid}>
              <span className={styles.previewTile} />
              <span className={styles.previewTile} />
              <span className={styles.previewTile} />
            </span>
          </span>
        </span>
      );
    }
    if (mode === 'dark') {
      return (
        <span className={`${styles.themePreview} ${styles.themePreviewDark}`} aria-hidden="true">
          <span className={styles.previewSidebar} />
          <span className={styles.previewMain}>
            <span className={styles.previewPill} />
            <span className={styles.previewGrid}>
              <span className={styles.previewTile} />
              <span className={styles.previewTile} />
              <span className={styles.previewTile} />
            </span>
          </span>
        </span>
      );
    }
    return (
      <span className={`${styles.themePreview} ${styles.themePreviewSystem}`} aria-hidden="true">
        <span className={styles.previewSplitLight}>
          <span className={styles.previewSidebarLight} />
          <span className={styles.previewMainHalf}>
            <span className={styles.previewPillLight} />
            <span className={styles.previewTileLight} />
          </span>
        </span>
        <span className={styles.previewSplitDark}>
          <span className={styles.previewMainHalf}>
            <span className={styles.previewPillDark} />
            <span className={styles.previewTileDark} />
          </span>
        </span>
      </span>
    );
  };

  const renderThemeIcon = (mode: ThemeMode) => {
    if (mode === 'light') return <Sun size={15} strokeWidth={2} aria-hidden="true" />;
    if (mode === 'dark') return <Moon size={15} strokeWidth={2} aria-hidden="true" />;
    return <Monitor size={15} strokeWidth={2} aria-hidden="true" />;
  };

  const renderSortIcon = (order: SortOrder) => {
    if (order === 'name') return <ArrowDownAZ size={15} strokeWidth={2} aria-hidden="true" />;
    if (order === 'newest') return <Clock size={15} strokeWidth={2} aria-hidden="true" />;
    return <Shuffle size={15} strokeWidth={2} aria-hidden="true" />;
  };

  const renderColumnIcon = (bars: number) => (
    <span className={styles.columnPreview} aria-hidden="true">
      {Array.from({ length: bars }).map((_, idx) => (
        <span
          key={idx}
          className={styles.columnBar}
          style={{
            height: idx % 2 === 0 ? '20px' : '14px',
          }}
        />
      ))}
    </span>
  );

  return (
    <div className={`${styles.container} ${inSheet ? styles.sheetContainer : ''}`}>
      <div className={styles.layout}>
        <aside className={styles.navColumn}>
          {!inSheet && <h1 className={styles.heading}>Settings</h1>}
          <nav
            className={styles.tabList}
            role="tablist"
            aria-label="Settings sections"
          >
            {SETTINGS_TABS.map((tab, idx) => {
              const active = currentTab === tab.id;
              const tabId = tab.id === 'appearance' ? appearanceTabId : libraryTabId;
              const panelId = tab.id === 'appearance' ? appearancePanelId : libraryPanelId;
              return (
                <button
                  key={tab.id}
                  id={tabId}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-controls={panelId}
                  tabIndex={active ? 0 : -1}
                  className={`${styles.tabButton} ${active ? styles.tabButtonActive : ''}`}
                  onClick={() => setCurrentTab(tab.id)}
                  onKeyDown={(e) => handleTabKeyDown(e, idx)}
                >
                  <span className={styles.tabIcon} aria-hidden="true">
                    {tab.id === 'appearance' ? (
                      <SlidersHorizontal size={16} strokeWidth={2} />
                    ) : (
                      <Folder size={16} strokeWidth={2} />
                    )}
                  </span>
                  <span className={styles.tabLabel}>{tab.label}</span>
                </button>
              );
            })}
          </nav>
        </aside>

        <div className={styles.contentColumn}>
          {currentTab === 'appearance' && (
            <div
              id={appearancePanelId}
              role="tabpanel"
              aria-labelledby={appearanceTabId}
              className={styles.panelGrid}
            >
              <section
                className={`${styles.card} ${styles.cardSpanFull}`}
                aria-labelledby={appearanceLabelId}
              >
                <h2 id={appearanceLabelId} className={styles.sectionTitle}>
                  Appearance
                </h2>
                <p className={styles.sectionDescription}>
                  Choose how the viewer looks on this device.
                </p>

                <div
                  className={styles.themeGrid}
                  role="radiogroup"
                  aria-labelledby={appearanceLabelId}
                >
                  {THEME_OPTIONS.map((option) => {
                    const active = (settings.theme ?? 'system') === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={`${styles.themeOption} ${
                          active ? styles.themeOptionActive : ''
                        }`}
                        onClick={() =>
                          onUpdateSettings({
                            ...settings,
                            theme: option.value,
                          })
                        }
                      >
                        {renderThemePreview(option.value)}
                        <span className={styles.themeOptionFooter}>
                          <span className={styles.themeOptionMeta}>
                            {renderThemeIcon(option.value)}
                            <span className={styles.themeOptionLabel}>{option.label}</span>
                          </span>
                          <span
                            className={`${styles.optionCheck} ${
                              active ? styles.optionCheckActive : ''
                            }`}
                            aria-hidden="true"
                          >
                            {active && <Check size={12} strokeWidth={3} />}
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>

              <section className={styles.card} aria-labelledby={sortLabelId}>
                <h2 id={sortLabelId} className={styles.sectionTitle}>
                  Sort order
                </h2>
                <p className={styles.sectionDescription}>
                  Default order for items in your gallery feed.
                </p>
                <div
                  className={styles.segmented}
                  role="radiogroup"
                  aria-labelledby={sortLabelId}
                >
                  {SORT_OPTIONS.map((option) => {
                    const active = settings.sortOrder === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={`${styles.segmentButton} ${
                          active ? styles.segmentButtonActive : ''
                        }`}
                        onClick={() =>
                          onUpdateSettings({
                            ...settings,
                            sortOrder: option.value,
                          })
                        }
                      >
                        {renderSortIcon(option.value)}
                        <span>{option.label}</span>
                      </button>
                    );
                  })}
                </div>
              </section>

              <section className={styles.card} aria-labelledby={columnLabelId}>
                <h2 id={columnLabelId} className={styles.sectionTitle}>
                  Column size
                </h2>
                <p className={styles.sectionDescription}>
                  Adjust how dense the masonry grid appears.
                </p>
                <div
                  className={styles.columnGrid}
                  role="radiogroup"
                  aria-labelledby={columnLabelId}
                >
                  {COLUMN_SIZE_OPTIONS.map((option) => {
                    const active = settings.columnSize === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={`${styles.columnOption} ${
                          active ? styles.columnOptionActive : ''
                        }`}
                        onClick={() =>
                          onUpdateSettings({
                            ...settings,
                            columnSize: option.value,
                          })
                        }
                      >
                        {renderColumnIcon(option.bars)}
                        <span className={styles.columnOptionLabel}>{option.label}</span>
                      </button>
                    );
                  })}
                </div>
              </section>
            </div>
          )}

          {currentTab === 'library' && (
            <div
              id={libraryPanelId}
              role="tabpanel"
              aria-labelledby={libraryTabId}
              className={`${styles.panelGrid} ${styles.libraryGrid}`}
            >
              <section className={styles.card} aria-label="Library folders">
                <h2 className={styles.sectionTitle}>Library folders</h2>
                <div className={styles.folderMeta}>
                  {imageText} · {folderText}
                </div>

                {folders.length === 0 ? (
                  <div className={styles.emptyFolders}>No folders added yet</div>
                ) : (
                  <ul className={styles.folderList}>
                    {folders.map((folder) => {
                      const countLabel =
                        folder.status === 'missing'
                          ? 'Folder not found'
                          : folder.imageCount === 1
                            ? '1 image'
                            : `${folder.imageCount.toLocaleString()} images`;
                      return (
                        <li key={folder.id} className={styles.folderRow}>
                          <div className={styles.folderRowInfo}>
                            <div className={styles.folderName} title={folder.path}>
                              {folder.name}
                            </div>
                            <div className={styles.folderRowCount}>{countLabel}</div>
                          </div>
                          <FolderActionsMenu
                            folderName={folder.name}
                            onRequestRemove={() => onRequestRemoveFolder(folder)}
                          />
                        </li>
                      );
                    })}
                  </ul>
                )}

                <div className={styles.buttonRow}>
                  <button
                    type="button"
                    className={styles.primaryButton}
                    onClick={onAddFolder}
                    disabled={isScanning || isAddingFolder}
                  >
                    {isAddingFolder ? 'Adding...' : 'Add folder'}
                  </button>
                  <button
                    type="button"
                    className={styles.secondaryButton}
                    onClick={onRescan}
                    disabled={isScanning || isAddingFolder || folders.length === 0}
                  >
                    {isScanning ? 'Scanning...' : 'Rescan'}
                  </button>
                </div>
              </section>

              {onUpdateHelperUrl && (
                <section className={styles.card} aria-label="Search">
                  <h2 className={styles.sectionTitle}>Search</h2>
                  <div className={styles.helperStatusRow}>
                    <span
                      className={`${styles.helperDot} ${
                        helperOnline
                          ? styles.helperDotOn
                          : helperDevStatus?.state === 'failed'
                            ? styles.helperDotFail
                            : helperDevStatus?.state === 'installing' ||
                                helperDevStatus?.state === 'starting'
                              ? styles.helperDotWarming
                              : styles.helperDotOff
                      }`}
                      aria-hidden="true"
                    />
                    <span className={styles.helperStatusText}>{helperStatusLabel}</span>
                  </div>

                  {showDevStatusBanner && helperDevStatus && (
                    <div
                      className={`${styles.helperBanner} ${
                        helperDevStatus.state === 'failed'
                          ? styles.helperBannerFail
                          : styles.helperBannerInfo
                      }`}
                      role="status"
                      aria-live="polite"
                    >
                      {helperDevStatus.message}
                    </div>
                  )}

                  {helperOnline && helperHealth?.db_warning && (
                    <div
                      className={`${styles.helperBanner} ${styles.helperBannerFail}`}
                      role="alert"
                    >
                      {helperHealth.db_warning}
                    </div>
                  )}

                  <div className={styles.helperMetaGrid}>
                    <div className={styles.helperMetaItem}>
                      <span className={styles.helperMetaLabel}>Version</span>
                      <span className={styles.helperMetaValue}>
                        {helperOnline && helperHealth?.version
                          ? `v${helperHealth.version}`
                          : '—'}
                      </span>
                    </div>
                    <div className={styles.helperMetaItem}>
                      <span className={styles.helperMetaLabel}>Indexed items</span>
                      <span className={styles.helperMetaValue}>
                        {helperOnline && typeof helperHealth?.items === 'number'
                          ? helperHealth.items.toLocaleString()
                          : '—'}
                      </span>
                    </div>
                    <div className={styles.helperMetaItem}>
                      <span className={styles.helperMetaLabel}>Model loaded</span>
                      <span className={styles.helperMetaValue}>
                        {helperOnline ? (helperHealth?.model_loaded ? 'Yes' : 'No') : '—'}
                      </span>
                    </div>
                  </div>

                  {showIndexCard && (
                    <div
                      className={`${styles.indexProgressBox} ${
                        indexBarState?.fadingOut ? styles.indexProgressBoxFading : ''
                      }`}
                      aria-live="polite"
                    >
                      <div className={styles.indexProgressTop}>
                        <span className={styles.indexProgressPhase}>{progressPhaseLabel}</span>
                        <span className={styles.indexProgressNums}>
                          {progressDone.toLocaleString()} / {progressTotal.toLocaleString()}
                        </span>
                      </div>
                      <div className={styles.indexProgressTrack} aria-hidden="true">
                        <div
                          className={`${styles.indexProgressFill} ${
                            isPaused ? styles.indexProgressFillPaused : ''
                          }`}
                          style={{ width: `${progressPct}%` }}
                        />
                      </div>
                      <div className={styles.indexProgressMeta}>
                        <span>
                          {(helperStatus?.files_per_sec ?? 0).toFixed(1)} files/s
                        </span>
                        <span>ETA {formatEta(helperStatus?.eta_seconds)}</span>
                      </div>
                      {isIndexingPhase && (onPauseHelper || onResumeHelper) && (
                        <div className={styles.indexProgressActions}>
                          {isPaused ? (
                            <button
                              type="button"
                              className={styles.smallButton}
                              onClick={onResumeHelper}
                            >
                              Resume
                            </button>
                          ) : (
                            <button
                              type="button"
                              className={styles.smallButton}
                              onClick={onPauseHelper}
                            >
                              Pause
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  <div className={styles.scanRow}>
                    <button
                      type="button"
                      className={styles.secondaryButton}
                      onClick={onScanNewFiles}
                      disabled={!helperOnline || isIndexingPhase}
                    >
                      Scan new files
                    </button>
                  </div>

                  {helperOnline && helperStatus?.folders && helperStatus.folders.length > 0 && (
                    <div
                      className={styles.folderStatusSection}
                      aria-label="Per-folder search index status"
                    >
                      <div className={styles.folderStatusHeading}>Folder status</div>
                      <ul className={styles.folderStatusList}>
                        {helperStatus.folders.map((fs) => {
                          const isBusy = fs.status === 'Indexing';
                          return (
                            <li key={fs.key || fs.path} className={styles.folderStatusRow}>
                              <div className={styles.folderStatusInfo}>
                                <div className={styles.folderStatusName} title={fs.path}>
                                  {fs.name}
                                </div>
                                <div className={styles.folderStatusCounts}>
                                  {fs.indexed.toLocaleString()} / {fs.total.toLocaleString()} indexed
                                  {fs.failed > 0 ? ` · ${fs.failed.toLocaleString()} failed` : ''}
                                </div>
                              </div>
                              <span
                                className={`${styles.folderStatusBadge} ${
                                  isBusy ? styles.folderStatusIndexing : styles.folderStatusReady
                                }`}
                              >
                                {fs.status}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}

                  <div className={styles.helperDivider} />

                  <label htmlFor={inputId} className={styles.helperLabel}>
                    Helper address
                  </label>
                  <input
                    id={inputId}
                    type="url"
                    className={styles.helperInput}
                    value={helperDraft}
                    onChange={(e) => {
                      setHelperDraft(e.target.value);
                      if (helperUrlError) setHelperUrlError(null);
                      if (testResult) setTestResult(null);
                    }}
                    placeholder={DEFAULT_SEARCH_HELPER_URL}
                    spellCheck={false}
                    autoComplete="off"
                  />
                  {helperUrlError && (
                    <div className={styles.helperError} role="alert">
                      {helperUrlError}
                    </div>
                  )}
                  {testResult && (
                    <div
                      className={`${styles.helperTestResult} ${
                        testResult.ok ? styles.helperTestOk : styles.helperTestFail
                      }`}
                      role="status"
                      aria-live="polite"
                    >
                      {testResult.text}
                    </div>
                  )}
                  <div className={styles.buttonRow}>
                    <button
                      type="button"
                      className={styles.primaryButton}
                      onClick={handleSaveHelperUrl}
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      className={styles.secondaryButton}
                      onClick={handleTestConnection}
                      disabled={testing}
                    >
                      {testing ? 'Testing…' : 'Test connection'}
                    </button>
                  </div>

                  <p className={styles.helperDescription}>
                    Smart search finds colors, cars and clothes. Basic search only reads
                    titles and descriptions.
                  </p>
                </section>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
