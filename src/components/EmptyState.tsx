import {
  FolderOpen,
  FolderSearch,
  Heart,
  ImageOff,
  Loader2,
  Search,
  VideoOff,
} from 'lucide-react';
import type { MediaFilter } from '../types/mosaic';
import styles from './EmptyState.module.css';

export type EmptyStateVariant =
  | 'no-folder'
  | 'folder-missing'
  | 'scanning'
  | 'no-images'
  | 'no-likes'
  | 'no-results'
  | 'no-media';

export interface EmptyStateProps {
  variant: EmptyStateVariant;
  folderName?: string;
  folderPath?: string;
  scanCount?: number;
  searchQuery?: string;
  hint?: string;
  hintActionLabel?: string;
  onHintAction?: () => void;
  didYouMean?: string | null;
  onApplyDidYouMean?: (query: string) => void;
  mediaFilter?: MediaFilter;
  errorMessage?: string | null;
  onPickFolder?: () => void;
  onLocateFolder?: () => void;
  onClearSearch?: () => void;
  onResetMediaFilter?: () => void;
  onGoHome?: () => void;
}

export function EmptyState({
  variant,
  folderName,
  folderPath,
  scanCount,
  searchQuery,
  hint,
  hintActionLabel,
  onHintAction,
  didYouMean,
  onApplyDidYouMean,
  mediaFilter,
  errorMessage,
  onPickFolder,
  onLocateFolder,
  onClearSearch,
  onResetMediaFilter,
  onGoHome,
}: EmptyStateProps) {
  const renderIcon = () => {
    switch (variant) {
      case 'no-folder':
        return <FolderOpen size={24} strokeWidth={1.9} aria-hidden="true" />;
      case 'folder-missing':
        return <FolderSearch size={24} strokeWidth={1.9} aria-hidden="true" />;
      case 'scanning':
        return (
          <Loader2
            size={24}
            strokeWidth={2}
            className={styles.spinner}
            aria-hidden="true"
          />
        );
      case 'no-images':
        return <ImageOff size={24} strokeWidth={1.9} aria-hidden="true" />;
      case 'no-likes':
        return <Heart size={24} strokeWidth={1.9} aria-hidden="true" />;
      case 'no-results':
        return <Search size={24} strokeWidth={1.9} aria-hidden="true" />;
      case 'no-media':
        return mediaFilter === 'video' ? (
          <VideoOff size={24} strokeWidth={1.9} aria-hidden="true" />
        ) : (
          <ImageOff size={24} strokeWidth={1.9} aria-hidden="true" />
        );
    }
  };

  const renderContent = () => {
    switch (variant) {
      case 'no-folder':
        return {
          title: 'Open a local image folder',
          description:
            'Add one or more folders on this computer to browse images in a clean masonry grid. Your library and likes stay stored locally.',
          primaryLabel: 'Add folder',
          onPrimary: onPickFolder,
          secondaryLabel: undefined,
          onSecondary: undefined,
        };
      case 'folder-missing':
        return {
          title: 'Folder not found',
          description: folderName
            ? `The folder "${folderName}" could not be found. Your liked images are preserved—manage your folders or add another one.`
            : 'Your saved library folders could not be found. Your liked images are preserved—manage your folders or add another one.',
          primaryLabel: onLocateFolder ? 'Open Folders' : undefined,
          onPrimary: onLocateFolder,
          secondaryLabel: onPickFolder ? 'Add folder' : undefined,
          onSecondary: onPickFolder,
        };
      case 'scanning':
        return {
          title: 'Scanning folder',
          description:
            typeof scanCount === 'number' && scanCount > 0
              ? `Found ${scanCount.toLocaleString()} ${
                  scanCount === 1 ? 'image' : 'images'
                }${folderName ? ` in "${folderName}"` : ''} so far.`
              : `Reading images${folderName ? ` from "${folderName}"` : ''}.`,
          primaryLabel: undefined,
          onPrimary: undefined,
          secondaryLabel: undefined,
          onSecondary: undefined,
        };
      case 'no-images':
        return {
          title: 'No images found',
          description: folderName
            ? `No supported image files were found in "${folderName}".`
            : 'No supported image files were found in your added folders.',
          primaryLabel: onPickFolder ? 'Add folder' : undefined,
          onPrimary: onPickFolder,
          secondaryLabel: undefined,
          onSecondary: undefined,
        };
      case 'no-likes':
        return {
          title: 'No liked images yet',
          description:
            'Save images you want to revisit by clicking the heart icon on any card.',
          primaryLabel: onGoHome ? 'Browse all images' : undefined,
          onPrimary: onGoHome,
          secondaryLabel: undefined,
          onSecondary: undefined,
        };
      case 'no-results':
        return {
          title: 'No result found',
          description: searchQuery
            ? `No items matched "${searchQuery}". Try another keyword or clear your search.`
            : 'No items matched your current filter.',
          primaryLabel: onClearSearch ? 'Clear search' : undefined,
          onPrimary: onClearSearch,
          secondaryLabel: onResetMediaFilter ? 'Show all' : undefined,
          onSecondary: onResetMediaFilter,
        };
      case 'no-media': {
        const label =
          mediaFilter === 'video'
            ? 'videos'
            : mediaFilter === 'image'
              ? 'photos'
              : 'items';
        return {
          title: `No ${label} in this view`,
          description: `There are no ${label} matching the current folder or selection.`,
          primaryLabel: onResetMediaFilter ? 'Show all' : undefined,
          onPrimary: onResetMediaFilter,
          secondaryLabel: undefined,
          onSecondary: undefined,
        };
      }
    }
  };

  const content = renderContent();

  return (
    <section className={styles.container} aria-live="polite">
      <div className={styles.iconCircle}>{renderIcon()}</div>
      <h2 className={styles.title}>{content.title}</h2>
      <p className={styles.description}>{content.description}</p>
      {variant === 'no-results' && didYouMean && onApplyDidYouMean ? (
        <p className={styles.didYouMean}>
          Did you mean{' '}
          <button
            type="button"
            className={styles.didYouMeanButton}
            onClick={() => onApplyDidYouMean(didYouMean)}
          >
            {didYouMean}
          </button>
          ?
        </p>
      ) : null}
      {hint ? (
        <p className={styles.hint}>
          {hint}
          {hintActionLabel && onHintAction ? (
            <>
              {' '}
              <button
                type="button"
                className={styles.hintLink}
                onClick={onHintAction}
              >
                {hintActionLabel}
              </button>
            </>
          ) : null}
        </p>
      ) : null}
      {variant === 'folder-missing' && folderPath ? (
        <p className={styles.folderPath} title={folderPath}>
          {folderPath}
        </p>
      ) : null}
      {errorMessage ? (
        <p className={styles.errorMessage} role="alert">
          {errorMessage}
        </p>
      ) : null}
      {(content.primaryLabel && content.onPrimary) ||
      (content.secondaryLabel && content.onSecondary) ? (
        <div className={styles.actions}>
          {content.primaryLabel && content.onPrimary ? (
            <button
              type="button"
              className={styles.primaryButton}
              onClick={content.onPrimary}
            >
              {content.primaryLabel}
            </button>
          ) : null}
          {content.secondaryLabel && content.onSecondary ? (
            <button
              type="button"
              className={styles.secondaryButton}
              onClick={content.onSecondary}
            >
              {content.secondaryLabel}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
