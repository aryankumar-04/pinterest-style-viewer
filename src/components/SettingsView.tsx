import type {
  ColumnSize,
  FolderSummary,
  MosaicSettings,
  SortOrder,
  ThemeMode,
} from '../types/mosaic';
import { FolderActionsMenu } from './FolderActionsMenu';
import styles from './SettingsView.module.css';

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
  inSheet?: boolean;
}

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

const COLUMN_SIZE_OPTIONS: { value: ColumnSize; label: string }[] = [
  { value: 'compact', label: 'Compact' },
  { value: 'standard', label: 'Standard' },
  { value: 'large', label: 'Large' },
];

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
  inSheet = false,
}: SettingsViewProps) {
  const folderCount = folders.length;
  const imageText =
    imageCount === 1 ? '1 image' : `${imageCount.toLocaleString()} images`;
  const folderText =
    folderCount === 1 ? '1 folder' : `${folderCount.toLocaleString()} folders`;

  return (
    <div className={`${styles.container} ${inSheet ? styles.sheetContainer : ''}`}>
      {!inSheet && <h1 className={styles.heading}>Settings</h1>}

      <div className={styles.sections}>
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

        <section className={styles.card} aria-label="Appearance">
          <div className={styles.controlBlock}>
            <h2 id="appearance-theme-label" className={styles.controlLabel}>
              Appearance
            </h2>
            <div
              className={styles.segmented}
              role="radiogroup"
              aria-labelledby="appearance-theme-label"
            >
              {THEME_OPTIONS.map((option) => {
                const active = (settings.theme ?? 'system') === option.value;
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
                        theme: option.value,
                      })
                    }
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>
        </section>

        <section className={styles.card} aria-label="Gallery layout">
          <div className={styles.controlGroup}>
            <div className={styles.controlBlock}>
              <span id="sort-order-label" className={styles.controlLabel}>
                Sort order
              </span>
              <div
                className={styles.segmented}
                role="radiogroup"
                aria-labelledby="sort-order-label"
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
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className={styles.controlBlock}>
              <span id="column-size-label" className={styles.controlLabel}>
                Column size
              </span>
              <div
                className={styles.segmented}
                role="radiogroup"
                aria-labelledby="column-size-label"
              >
                {COLUMN_SIZE_OPTIONS.map((option) => {
                  const active = settings.columnSize === option.value;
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
                          columnSize: option.value,
                        })
                      }
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
