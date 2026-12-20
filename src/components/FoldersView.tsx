import React, { useEffect, useRef, useState } from 'react';
import { Folder, FolderX, ImageOff, Loader2, Plus } from 'lucide-react';
import type { ColumnSize, FolderSummary, ImageItem } from '../types/mosaic';
import { isVideoItem, releaseVideoElement, withVideoPreviewFragment } from '../utils/media';
import { FolderActionsMenu } from './FolderActionsMenu';
import styles from './FoldersView.module.css';

export interface FoldersViewProps {
  folders: FolderSummary[];
  itemsById: Map<string, ImageItem>;
  columnSize: ColumnSize;
  isAddingFolder: boolean;
  acquireThumbnail: (
    item: ImageItem,
  ) => Promise<{ url: string; width: number; height: number } | null>;
  releaseThumbnail: (id: string) => void;
  cancelPending: (id: string) => void;
  onSelectFolder: (folderId: string) => void;
  onAddFolder: () => void;
  onRequestRemoveFolder: (folder: FolderSummary) => void;
}

const FOLDER_MIN_WIDTH: Record<ColumnSize, string> = {
  compact: '180px',
  standard: '220px',
  large: '270px',
};

interface FolderCardProps {
  folder: FolderSummary;
  coverItem: ImageItem | undefined;
  acquireThumbnail: FoldersViewProps['acquireThumbnail'];
  releaseThumbnail: FoldersViewProps['releaseThumbnail'];
  cancelPending: FoldersViewProps['cancelPending'];
  onSelectFolder: (folderId: string) => void;
  onRequestRemoveFolder: (folder: FolderSummary) => void;
}

function FolderCard({
  folder,
  coverItem,
  acquireThumbnail,
  releaseThumbnail,
  cancelPending,
  onSelectFolder,
  onRequestRemoveFolder,
}: FolderCardProps) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [isVisible, setIsVisible] = useState(false);
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);
  const [hasError, setHasError] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  const isMissing = folder.status === 'missing';
  const isCoverVideo = coverItem ? isVideoItem(coverItem) : false;

  useEffect(() => {
    const node = cardRef.current;
    if (!node) {
      return;
    }

    if (typeof IntersectionObserver === 'undefined') {
      setIsVisible(true);
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setIsVisible(true);
            observer.disconnect();
            break;
          }
        }
      },
      { rootMargin: '250px' },
    );

    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    if (!isVisible || !coverItem || isMissing) {
      setThumbUrl(null);
      setHasError(false);
      return;
    }

    let cancelled = false;
    let acquired = false;
    const targetId = coverItem.id;

    setThumbUrl(null);
    setHasError(false);

    acquireThumbnail(coverItem)
      .then((result) => {
        if (cancelled) {
          if (result) {
            releaseThumbnail(targetId);
          }
          return;
        }
        if (result) {
          acquired = true;
          setThumbUrl(result.url);
        } else {
          setHasError(true);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHasError(true);
        }
      });

    return () => {
      cancelled = true;
      if (videoRef.current) {
        releaseVideoElement(videoRef.current);
      }
      if (acquired) {
        releaseThumbnail(targetId);
      } else {
        cancelPending(targetId);
      }
    };
  }, [isVisible, coverItem, isMissing, acquireThumbnail, releaseThumbnail, cancelPending]);

  const countLabel = isMissing
    ? 'Folder not found'
    : folder.imageCount === 1
      ? '1 image'
      : `${folder.imageCount.toLocaleString()} images`;

  const handleCardClick = () => {
    if (menuOpen) {
      return;
    }
    onSelectFolder(folder.id);
  };

  const handleCardKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== cardRef.current) {
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelectFolder(folder.id);
    }
  };

  return (
    <div
      ref={cardRef}
      role="button"
      tabIndex={0}
      className={`${styles.card} ${menuOpen ? styles.menuOpen : ''} ${isMissing ? styles.cardMissing : ''}`}
      onClick={handleCardClick}
      onKeyDown={handleCardKeyDown}
      aria-label={`${folder.name}, ${countLabel}`}
    >
      <div className={styles.cover}>
        {isMissing ? (
          <div className={styles.coverFallback}>
            <FolderX size={26} strokeWidth={1.75} aria-hidden="true" />
          </div>
        ) : thumbUrl && isCoverVideo ? (
          <video
            ref={videoRef}
            src={withVideoPreviewFragment(thumbUrl)}
            preload="metadata"
            muted
            playsInline
            disablePictureInPicture
            controls={false}
            controlsList="nodownload noplaybackrate noremoteplayback"
            className={`${styles.coverImage} ${styles.coverImageLoaded}`}
            onContextMenu={(e) => e.preventDefault()}
            onError={() => setHasError(true)}
          />
        ) : thumbUrl ? (
          <img
            src={thumbUrl}
            alt=""
            className={`${styles.coverImage} ${styles.coverImageLoaded}`}
            decoding="async"
            draggable={false}
          />
        ) : (
          <div className={styles.coverFallback}>
            {hasError ? (
              <ImageOff size={24} strokeWidth={1.75} aria-hidden="true" />
            ) : !coverItem ? (
              <Folder size={26} strokeWidth={1.75} aria-hidden="true" />
            ) : null}
          </div>
        )}
      </div>

      <div className={styles.infoRow}>
        <div className={styles.infoText}>
          <div className={styles.folderName} title={folder.path}>
            {folder.name}
          </div>
          <div className={`${styles.count} ${isMissing ? styles.missingLabel : ''}`}>
            {countLabel}
          </div>
        </div>

        <FolderActionsMenu
          folderName={folder.name}
          onRequestRemove={() => onRequestRemoveFolder(folder)}
          onMenuOpenChange={setMenuOpen}
        />
      </div>
    </div>
  );
}

export function FoldersView({
  folders,
  itemsById,
  columnSize,
  isAddingFolder,
  acquireThumbnail,
  releaseThumbnail,
  cancelPending,
  onSelectFolder,
  onAddFolder,
  onRequestRemoveFolder,
}: FoldersViewProps) {
  const gridStyle = {
    '--folder-min-width': FOLDER_MIN_WIDTH[columnSize],
  } as React.CSSProperties;

  return (
    <div className={styles.container}>
      <div className={styles.header}>
        <h1 className={styles.heading}>Folders</h1>
        <span className={styles.subheading}>
          {folders.length.toLocaleString()} {folders.length === 1 ? 'folder' : 'folders'}
        </span>
      </div>

      <div className={styles.grid} style={gridStyle}>
        {folders.map((folder) => {
          const coverItem = folder.coverImageId
            ? itemsById.get(folder.coverImageId)
            : undefined;
          return (
            <FolderCard
              key={folder.id}
              folder={folder}
              coverItem={coverItem}
              acquireThumbnail={acquireThumbnail}
              releaseThumbnail={releaseThumbnail}
              cancelPending={cancelPending}
              onSelectFolder={onSelectFolder}
              onRequestRemoveFolder={onRequestRemoveFolder}
            />
          );
        })}

        <button
          type="button"
          className={styles.addCard}
          onClick={onAddFolder}
          disabled={isAddingFolder}
          aria-label={isAddingFolder ? 'Scanning folder' : 'Add folder'}
        >
          {isAddingFolder ? (
            <>
              <Loader2 size={24} strokeWidth={2} className={styles.spinner} aria-hidden="true" />
              <span className={styles.addLabel}>Scanning...</span>
            </>
          ) : (
            <>
              <Plus size={24} strokeWidth={2} aria-hidden="true" />
              <span className={styles.addLabel}>Add folder</span>
            </>
          )}
        </button>
      </div>
    </div>
  );
}
