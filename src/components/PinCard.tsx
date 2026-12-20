import React, { useEffect, useRef, useState } from 'react';
import { Copy, Heart, ImageOff, Maximize2, MoreHorizontal, Play, VideoOff } from 'lucide-react';
import type { ImageItem } from '../types/mosaic';
import {
  formatDuration,
  isVideoItem,
  releaseVideoElement,
  withVideoPreviewFragment,
} from '../utils/media';
import styles from './PinCard.module.css';

export interface PinCardProps {
  item: ImageItem;
  style: React.CSSProperties;
  isLiked: boolean;
  acquireThumbnail: (
    item: ImageItem,
  ) => Promise<{ url: string; width: number; height: number } | null>;
  releaseThumbnail: (id: string) => void;
  cancelPending: (id: string) => void;
  onDimensionsKnown: (id: string, width: number, height: number) => void;
  onOpen: (item: ImageItem) => void;
  onOpenFullSize: (item: ImageItem) => void;
  onToggleLike: (item: ImageItem) => void;
  onCopyName: (name: string) => void;
}

type ThumbnailStatus = 'loading' | 'loaded' | 'error';

function PinCardComponent({
  item,
  style,
  isLiked,
  acquireThumbnail,
  releaseThumbnail,
  cancelPending,
  onDimensionsKnown,
  onOpen,
  onOpenFullSize,
  onToggleLike,
  onCopyName,
}: PinCardProps) {
  const isVideo = isVideoItem(item);
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);
  const [status, setStatus] = useState<ThumbnailStatus>('loading');
  const [imgReady, setImgReady] = useState(false);
  const [durationLabel, setDurationLabel] = useState<string>('');
  const [isNearViewport, setIsNearViewport] = useState<boolean>(
    () => typeof IntersectionObserver === 'undefined',
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuFlipUp, setMenuFlipUp] = useState(false);

  const cardRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const acquireRef = useRef(acquireThumbnail);
  const releaseRef = useRef(releaseThumbnail);
  const cancelRef = useRef(cancelPending);
  const dimensionsRef = useRef(onDimensionsKnown);

  acquireRef.current = acquireThumbnail;
  releaseRef.current = releaseThumbnail;
  cancelRef.current = cancelPending;
  dimensionsRef.current = onDimensionsKnown;

  useEffect(() => {
    if (!isVideo) {
      return;
    }
    const node = cardRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setIsNearViewport(true);
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          setIsNearViewport(entry.isIntersecting);
        }
      },
      { rootMargin: '400px' },
    );

    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, [isVideo]);

  useEffect(() => {
    if (isVideo && !isNearViewport && videoRef.current) {
      releaseVideoElement(videoRef.current);
      setImgReady(false);
    }
  }, [isVideo, isNearViewport]);

  useEffect(() => {
    let cancelled = false;
    let createdBlobUrl: string | null = null;
    const currentId = item.id;

    setThumbUrl(null);
    setStatus('loading');
    setImgReady(false);
    setDurationLabel('');
    setMenuOpen(false);

    if (isVideo && !isNearViewport) {
      return;
    }

    acquireRef
      .current(item)
      .then((result) => {
        if (cancelled) {
          if (result?.url?.startsWith('blob:')) {
            URL.revokeObjectURL(result.url);
          }
          return;
        }
        if (!result || !result.url) {
          setStatus('error');
          return;
        }
        if (result.url.startsWith('blob:')) {
          createdBlobUrl = result.url;
        }
        setThumbUrl(result.url);
        setStatus('loaded');
        if (result.width > 0 && result.height > 0) {
          dimensionsRef.current(currentId, result.width, result.height);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setStatus('error');
      });

    return () => {
      cancelled = true;
      if (videoRef.current) {
        releaseVideoElement(videoRef.current);
      }
      if (createdBlobUrl) {
        URL.revokeObjectURL(createdBlobUrl);
      }
      cancelRef.current(currentId);
      releaseRef.current(currentId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id, item.lastModified, item.size, isVideo, isNearViewport]);

  useEffect(() => {
    if (!menuOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        (menuRef.current?.contains(target) || moreButtonRef.current?.contains(target))
      ) {
        return;
      }
      setMenuOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(false);
        moreButtonRef.current?.focus();
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);

    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [menuOpen]);

  const handleCardClick = () => {
    if (menuOpen) {
      setMenuOpen(false);
      return;
    }
    onOpen(item);
  };

  const handleCardKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== cardRef.current) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onOpen(item);
    }
  };

  const handleToggleLike = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onToggleLike(item);
  };

  const handleToggleMenu = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!menuOpen && moreButtonRef.current) {
      const rect = moreButtonRef.current.getBoundingClientRect();
      setMenuFlipUp(window.innerHeight - rect.bottom < 120);
    }
    setMenuOpen((prev) => !prev);
  };

  const handleOpenFullSize = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setMenuOpen(false);
    onOpenFullSize(item);
  };

  const handleCopyName = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setMenuOpen(false);
    onCopyName(item.name);
  };

  const stopMenuKeyPropagation = (event: React.KeyboardEvent) => {
    if (event.key !== 'Escape') {
      event.stopPropagation();
    }
  };

  return (
    <div
      ref={cardRef}
      className={`${styles.card} ${menuOpen ? styles.menuOpen : ''}`}
      style={style}
      tabIndex={0}
      role="button"
      aria-label={item.name}
      onClick={handleCardClick}
      onKeyDown={handleCardKeyDown}
    >
      <div className={styles.mediaFrame}>
        {status === 'loaded' && thumbUrl && isVideo && isNearViewport && (
          <video
            ref={videoRef}
            src={withVideoPreviewFragment(thumbUrl)}
            preload="metadata"
            muted
            playsInline
            disablePictureInPicture
            controls={false}
            controlsList="nodownload noplaybackrate noremoteplayback"
            className={`${styles.image} ${imgReady ? styles.imageVisible : ''}`}
            onContextMenu={(e) => e.preventDefault()}
            onLoadedMetadata={(e) => {
              const video = e.currentTarget;
              if (video.videoWidth > 0 && video.videoHeight > 0) {
                dimensionsRef.current(item.id, video.videoWidth, video.videoHeight);
              }
              if (Number.isFinite(video.duration) && video.duration > 0) {
                setDurationLabel(formatDuration(video.duration));
              }
              setImgReady(true);
            }}
            onLoadedData={() => setImgReady(true)}
            onError={() => setStatus('error')}
          />
        )}

        {status === 'loaded' && thumbUrl && !isVideo && (
          <img
            src={thumbUrl}
            alt={item.name}
            decoding="async"
            draggable={false}
            className={`${styles.image} ${imgReady ? styles.imageVisible : ''}`}
            onLoad={(e) => {
              if (e.currentTarget.naturalWidth > 0 && e.currentTarget.naturalHeight > 0) {
                dimensionsRef.current(
                  item.id,
                  e.currentTarget.naturalWidth,
                  e.currentTarget.naturalHeight,
                );
              }
              setImgReady(true);
            }}
            onError={() => setStatus('error')}
          />
        )}

        {status === 'error' && (
          <div className={styles.errorState} aria-hidden="true">
            {isVideo ? (
              <>
                <VideoOff size={22} strokeWidth={1.75} />
                <span className={styles.errorText}>Can&apos;t play</span>
              </>
            ) : (
              <ImageOff size={22} strokeWidth={1.75} />
            )}
          </div>
        )}

        {isVideo && status !== 'error' && (
          <div className={styles.videoBadge} aria-hidden="true">
            <Play size={11} strokeWidth={2.5} fill="currentColor" />
            {durationLabel && <span>{durationLabel}</span>}
          </div>
        )}

        <div className={styles.scrim} aria-hidden="true" />

        <button
          type="button"
          className={`${styles.heartButton} ${isLiked ? styles.liked : ''}`}
          aria-label={isLiked ? `Unlike ${item.name}` : `Like ${item.name}`}
          aria-pressed={isLiked}
          onClick={handleToggleLike}
          onKeyDown={stopMenuKeyPropagation}
        >
          <Heart
            size={18}
            strokeWidth={2}
            fill={isLiked ? 'currentColor' : 'none'}
          />
        </button>

        <button
          ref={moreButtonRef}
          type="button"
          className={styles.moreButton}
          aria-label={`More options for ${item.name}`}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={handleToggleMenu}
          onKeyDown={stopMenuKeyPropagation}
        >
          <MoreHorizontal size={18} strokeWidth={2} />
        </button>
      </div>

      {menuOpen && (
        <div
          ref={menuRef}
          role="menu"
          className={`${styles.menu} ${menuFlipUp ? styles.menuTop : styles.menuBottom}`}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={stopMenuKeyPropagation}
        >
          <button
            type="button"
            role="menuitem"
            className={styles.menuItem}
            onClick={handleOpenFullSize}
          >
            <Maximize2 size={15} strokeWidth={2} />
            <span>Open full size</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={styles.menuItem}
            onClick={handleCopyName}
          >
            <Copy size={15} strokeWidth={2} />
            <span>Copy file name</span>
          </button>
        </div>
      )}
    </div>
  );
}

function arePinCardPropsEqual(prev: PinCardProps, next: PinCardProps): boolean {
  return (
    prev.item === next.item &&
    prev.isLiked === next.isLiked &&
    prev.style.transform === next.style.transform &&
    prev.style.width === next.style.width &&
    prev.style.height === next.style.height &&
    prev.acquireThumbnail === next.acquireThumbnail &&
    prev.releaseThumbnail === next.releaseThumbnail &&
    prev.cancelPending === next.cancelPending &&
    prev.onDimensionsKnown === next.onDimensionsKnown &&
    prev.onOpen === next.onOpen &&
    prev.onOpenFullSize === next.onOpenFullSize &&
    prev.onToggleLike === next.onToggleLike &&
    prev.onCopyName === next.onCopyName
  );
}

export const PinCard = React.memo(PinCardComponent, arePinCardPropsEqual);
export default PinCard;
