import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Copy,
  Heart,
  ImageOff,
  Loader2,
  Maximize2,
  MoreHorizontal,
  VideoOff,
} from 'lucide-react';
import type { ColumnSize, ImageItem } from '../types/mosaic';
import type { SearchMode } from '../types/search';
import { DESKTOP_BREAKPOINT, MOBILE_BREAKPOINT, type FeaturedCardBox } from '../utils/masonry';
import { useGridPreview } from '../context/GridPreviewContext';
import { isVideoItem, pauseActiveVideo } from '../utils/media';
import { LargeViewOverlay } from './LargeViewOverlay';
import { MasonryGrid } from './MasonryGrid';
import { VideoPlayer } from './VideoPlayer';
import styles from './ExpandedView.module.css';

export interface ExpandedViewProps {
  pageId: string;
  item: ImageItem;
  relatedItems: ImageItem[];
  relatedTotal: number;
  relatedMode: SearchMode;
  relatedLoading: boolean;
  relatedLoadingMore: boolean;
  canLoadMoreRelated: boolean;
  onLoadMoreRelated: () => void;
  onOpenSettings: () => void;
  isLiked: boolean;
  likedIds: Set<string>;
  columnSize: ColumnSize;
  aspectRatios: Map<string, number>;
  loadFullImageUrl: (item: ImageItem) => Promise<string>;
  acquireThumbnail: (
    item: ImageItem,
  ) => Promise<{ url: string; width: number; height: number } | null>;
  releaseThumbnail: (id: string) => void;
  cancelPending: (id: string) => void;
  onDimensionsKnown: (id: string, width: number, height: number) => void;
  onLoadedCountChange?: (count: number) => void;
  onBack: () => void;
  onOpenRelated: (item: ImageItem) => void;
  onOpenRelatedFullSize: (item: ImageItem) => void;
  onToggleLike: (item: ImageItem) => void;
  onCopyName: (name: string) => void;
  initialLargeView?: boolean;
}

type LoadStatus = 'loading' | 'loaded' | 'error';
type ViewportMode = 'mobile' | 'tablet' | 'desktop';

const SKELETON_ASPECTS = [0.72, 1.0, 0.68, 0.85, 1.15, 0.75, 0.9, 0.66, 0.8, 1.05, 0.74, 0.88];

function getViewportInfo(): { mode: ViewportMode; width: number } {
  if (typeof window === 'undefined') {
    return { mode: 'desktop', width: 1440 };
  }
  const width = window.innerWidth;
  if (width <= MOBILE_BREAKPOINT) {
    return { mode: 'mobile', width };
  }
  if (width < DESKTOP_BREAKPOINT) {
    return { mode: 'tablet', width };
  }
  return { mode: 'desktop', width };
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

export function ExpandedView({
  pageId,
  item,
  relatedItems,
  relatedMode,
  relatedLoading,
  relatedLoadingMore,
  canLoadMoreRelated,
  onLoadMoreRelated,
  onOpenSettings,
  isLiked,
  likedIds,
  columnSize,
  aspectRatios,
  loadFullImageUrl,
  acquireThumbnail,
  releaseThumbnail,
  cancelPending,
  onDimensionsKnown,
  onLoadedCountChange,
  onBack,
  onOpenRelated,
  onOpenRelatedFullSize,
  onToggleLike,
  onCopyName,
  initialLargeView = false,
}: ExpandedViewProps) {
  const isVideo = isVideoItem(item);
  const { stopPreview } = useGridPreview();
  const [fullUrl, setFullUrl] = useState<string | null>(null);
  const [status, setStatus] = useState<LoadStatus>('loading');
  const [loadedRatio, setLoadedRatio] = useState<number | null>(null);
  const [isLargeViewOpen, setIsLargeViewOpen] = useState<boolean>(
    Boolean(initialLargeView),
  );
  const [overlayItemId, setOverlayItemId] = useState<string>(item.id);
  const [overlayUrl, setOverlayUrl] = useState<string | null>(null);
  const [viewport, setViewport] = useState<{ mode: ViewportMode; width: number }>(() =>
    getViewportInfo(),
  );
  const [actionMenuOpen, setActionMenuOpen] = useState<boolean>(false);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const largeViewTriggerRef = useRef<HTMLElement | null>(null);
  const actionMoreBtnRef = useRef<HTMLButtonElement | null>(null);
  const actionMenuRef = useRef<HTMLDivElement | null>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);
  const pendingModeScrollRef = useRef<number | null>(null);

  useEffect(() => {
    const updateViewport = () => {
      const next = getViewportInfo();
      setViewport((prev) => {
        if (prev.mode === next.mode && prev.width === next.width) {
          return prev;
        }
        if (prev.mode !== next.mode && window.scrollY > 0) {
          pendingModeScrollRef.current = window.scrollY;
        }
        return next;
      });
    };
    updateViewport();
    window.addEventListener('resize', updateViewport, { passive: true });
    return () => {
      window.removeEventListener('resize', updateViewport);
    };
  }, []);

  // Crossing between desktop and tablet/mobile swaps the masonry tree; restore scrollY once it lays out.
  useEffect(() => {
    const targetY = pendingModeScrollRef.current;
    if (targetY === null) {
      return;
    }
    const raf1 = window.requestAnimationFrame(() => {
      const raf2 = window.requestAnimationFrame(() => {
        if (pendingModeScrollRef.current === targetY) {
          window.scrollTo({ top: targetY, behavior: 'auto' });
          pendingModeScrollRef.current = null;
        }
      });
      restoreInnerRaf = raf2;
    });
    let restoreInnerRaf: number | null = null;
    return () => {
      window.cancelAnimationFrame(raf1);
      if (restoreInnerRaf !== null) {
        window.cancelAnimationFrame(restoreInnerRaf);
      }
    };
  }, [viewport.mode]);

  useEffect(() => {
    if (!canLoadMoreRelated) {
      return;
    }
    const sentinel = loadMoreSentinelRef.current;
    if (!sentinel || typeof IntersectionObserver === 'undefined') {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          onLoadMoreRelated();
        }
      },
      { rootMargin: '500px' },
    );
    observer.observe(sentinel);
    return () => {
      observer.disconnect();
    };
  }, [canLoadMoreRelated, onLoadMoreRelated]);

  useEffect(() => {
    pauseActiveVideo();
    setLoadedRatio(null);
    setOverlayItemId(item.id);
    setIsLargeViewOpen(Boolean(initialLargeView));
    setActionMenuOpen(false);
  }, [pageId, item.id, initialLargeView]);

  useEffect(() => {
    if (!actionMenuOpen) {
      return;
    }
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        (actionMenuRef.current?.contains(target) || actionMoreBtnRef.current?.contains(target))
      ) {
        return;
      }
      setActionMenuOpen(false);
    };
    const handleMenuKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setActionMenuOpen(false);
        actionMoreBtnRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleMenuKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleMenuKeyDown, true);
    };
  }, [actionMenuOpen]);

  useEffect(() => {
    let cancelled = false;
    let createdUrl: string | null = null;

    setStatus('loading');
    setFullUrl(null);

    loadFullImageUrl(item)
      .then((url) => {
        if (cancelled) {
          if (url.startsWith('blob:')) {
            URL.revokeObjectURL(url);
          }
          return;
        }
        createdUrl = url;
        setFullUrl(url);
        setStatus('loaded');
      })
      .catch(() => {
        if (!cancelled) {
          setStatus('error');
        }
      });

    return () => {
      cancelled = true;
      if (createdUrl && createdUrl.startsWith('blob:')) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [item, item.id, item.lastModified, item.size, loadFullImageUrl]);

  const gridItems = useMemo(
    () => relatedItems.filter((entry) => entry.id !== item.id),
    [relatedItems, item.id],
  );

  const pageOrder = useMemo(() => [item, ...gridItems], [item, gridItems]);

  const overlayIndex = useMemo(() => {
    const idx = pageOrder.findIndex((entry) => entry.id === overlayItemId);
    return idx >= 0 ? idx : 0;
  }, [pageOrder, overlayItemId]);

  const overlayItem = pageOrder[overlayIndex] ?? item;

  useEffect(() => {
    if (!isLargeViewOpen) {
      setOverlayUrl(null);
      return;
    }

    if (overlayItem.id === item.id) {
      setOverlayUrl(fullUrl);
      return;
    }

    let cancelled = false;
    let createdUrl: string | null = null;
    setOverlayUrl(null);

    loadFullImageUrl(overlayItem)
      .then((url) => {
        if (cancelled) {
          if (url.startsWith('blob:')) {
            URL.revokeObjectURL(url);
          }
          return;
        }
        createdUrl = url;
        setOverlayUrl(url);
      })
      .catch(() => {
        if (!cancelled) {
          setOverlayUrl(null);
        }
      });

    return () => {
      cancelled = true;
      if (createdUrl && createdUrl.startsWith('blob:')) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [fullUrl, isLargeViewOpen, item.id, loadFullImageUrl, overlayItem]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isLargeViewOpen) {
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      if (isEditableElement(event.target)) {
        return;
      }
      if (event.key === 'Escape' || event.key === 'Backspace') {
        event.preventDefault();
        onBack();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isLargeViewOpen, onBack]);

  const handleImageLoad = useCallback(
    (event: React.SyntheticEvent<HTMLImageElement>) => {
      const img = event.currentTarget;
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        const ratio = img.naturalWidth / img.naturalHeight;
        setLoadedRatio(ratio);
        onDimensionsKnown(item.id, img.naturalWidth, img.naturalHeight);
      }
    },
    [item.id, onDimensionsKnown],
  );

  const handleVideoMetadata = useCallback(
    (width: number, height: number) => {
      if (width > 0 && height > 0) {
        const ratio = width / height;
        setLoadedRatio(ratio);
        onDimensionsKnown(item.id, width, height);
      }
    },
    [item.id, onDimensionsKnown],
  );

  const handleImageError = useCallback(() => {
    setStatus('error');
  }, []);

  const handleOpenLargeView = useCallback(
    (event: React.MouseEvent<HTMLElement> | React.KeyboardEvent<HTMLElement>) => {
      if (status !== 'loaded' || !fullUrl) {
        return;
      }
      stopPreview();
      pauseActiveVideo();
      largeViewTriggerRef.current = event.currentTarget;
      setOverlayItemId(item.id);
      setIsLargeViewOpen(true);
    },
    [fullUrl, item.id, status, stopPreview],
  );

  const handleCloseLargeView = useCallback(() => {
    pauseActiveVideo();
    setIsLargeViewOpen(false);
    setOverlayItemId(item.id);
    window.requestAnimationFrame(() => {
      const trigger = largeViewTriggerRef.current;
      if (trigger && trigger.isConnected) {
        trigger.focus();
      }
    });
  }, [item.id]);

  const canPrev = overlayIndex > 0;
  const canNext = overlayIndex < pageOrder.length - 1;

  const handleOverlayPrev = useCallback(() => {
    if (overlayIndex > 0) {
      pauseActiveVideo();
      setOverlayItemId(pageOrder[overlayIndex - 1].id);
    }
  }, [overlayIndex, pageOrder]);

  const handleOverlayNext = useCallback(() => {
    if (overlayIndex < pageOrder.length - 1) {
      pauseActiveVideo();
      setOverlayItemId(pageOrder[overlayIndex + 1].id);
    }
  }, [overlayIndex, pageOrder]);

  const resolvedAspectRatio = useMemo(() => {
    const known = aspectRatios.get(item.id);
    if (known && Number.isFinite(known) && known > 0) {
      return known;
    }
    if (loadedRatio && Number.isFinite(loadedRatio) && loadedRatio > 0) {
      return loadedRatio;
    }
    if (item.aspectRatio && Number.isFinite(item.aspectRatio) && item.aspectRatio > 0) {
      return item.aspectRatio;
    }
    if (item.width && item.height && item.width > 0 && item.height > 0) {
      return item.width / item.height;
    }
    return 0.85;
  }, [aspectRatios, item.aspectRatio, item.height, item.id, item.width, loadedRatio]);

  const viewportMode = viewport.mode;

  const renderSkeletonGrid = (cols: number, count: number, flush = false) => (
    <div
      className={`${styles.skeletonGrid} ${flush ? styles.skeletonGridFlush : ''}`}
      style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
      aria-busy="true"
      aria-label="Loading related items"
    >
      {Array.from({ length: count }).map((_, idx) => (
        <div
          key={idx}
          className={styles.skeletonCard}
          style={{ aspectRatio: String(SKELETON_ASPECTS[idx % SKELETON_ASPECTS.length]) }}
        />
      ))}
    </div>
  );

  const renderRelatedEmpty = () => {
    if (relatedMode === 'basic') {
      return (
        <div className={styles.relatedEmpty}>
          <p className={styles.relatedEmptyText}>
            Related images need Smart search. Start it in{' '}
            <button
              type="button"
              className={styles.relatedEmptyLink}
              onClick={onOpenSettings}
            >
              Settings
            </button>
            .
          </p>
        </div>
      );
    }
    return (
      <div className={styles.relatedEmpty}>
        <p className={styles.relatedEmptyText}>No related images found</p>
      </div>
    );
  };

  const renderRelatedNotice = () => {
    if (relatedMode === 'basic' && !relatedLoading && gridItems.length > 0) {
      return (
        <div className={styles.relatedNoticeRow}>
          <span className={styles.relatedNoticePill}>
            Text-only matches ·{' '}
            <button
              type="button"
              className={styles.relatedNoticeLink}
              onClick={onOpenSettings}
            >
              Start Smart search in Settings
            </button>
          </span>
        </div>
      );
    }
    return null;
  };

  const renderLoadMore = () => {
    if (!canLoadMoreRelated) {
      return null;
    }
    return (
      <div className={styles.loadMoreWrap}>
        <div ref={loadMoreSentinelRef} className={styles.loadMoreSentinel} aria-hidden="true" />
        <button
          type="button"
          className={styles.loadMoreButton}
          onClick={onLoadMoreRelated}
          disabled={relatedLoadingMore}
        >
          {relatedLoadingMore ? 'Loading more...' : 'Load more'}
        </button>
      </div>
    );
  };

  const renderDesktopCard = (box: FeaturedCardBox) => (
    <div className={styles.card} style={{ height: box.height }}>
      <div className={styles.toolbar}>
        <button
          type="button"
          className={styles.iconButton}
          onClick={onBack}
          aria-label="Back"
          title="Back (Esc)"
        >
          <ArrowLeft size={20} strokeWidth={2} />
        </button>

        <button
          type="button"
          className={styles.iconButton}
          onClick={() => onToggleLike(item)}
          aria-label={isLiked ? 'Unlike image' : 'Like image'}
          aria-pressed={isLiked}
          title={isLiked ? 'Unlike' : 'Like'}
        >
          <Heart
            size={20}
            strokeWidth={2}
            fill={isLiked ? 'currentColor' : 'none'}
          />
        </button>

        <button
          type="button"
          className={styles.iconButton}
          onClick={() => onCopyName(item.name)}
          aria-label="Copy file name"
          title="Copy file name"
        >
          <Copy size={20} strokeWidth={2} />
        </button>
      </div>

      <div className={styles.stage}>
        <div key={item.id} className={`${styles.stageSurface} ${styles.mediaFade}`}>
          {status === 'loading' && (
            <div className={styles.placeholder} aria-live="polite">
              <Loader2 size={26} strokeWidth={2} className={styles.spinner} />
            </div>
          )}

          {status === 'error' && (
            <div className={styles.placeholder}>
              {isVideo ? (
                <>
                  <VideoOff size={28} strokeWidth={1.75} />
                  <span className={styles.placeholderText}>
                    Can&apos;t play this video file.
                  </span>
                </>
              ) : (
                <>
                  <ImageOff size={28} strokeWidth={1.75} />
                  <span className={styles.placeholderText}>
                    Could not display this image file.
                  </span>
                </>
              )}
            </div>
          )}

          {status === 'loaded' && fullUrl && (
            <>
              {isVideo ? (
                <VideoPlayer
                  key={item.id}
                  videoId={item.id}
                  src={fullUrl}
                  label={item.name}
                  autoPlay
                  enableGlobalHotkeys={!isLargeViewOpen}
                  onLoadedMetadata={handleVideoMetadata}
                  onError={handleImageError}
                />
              ) : (
                <img
                  ref={imgRef}
                  src={fullUrl}
                  alt={item.name}
                  className={styles.imageFit}
                  tabIndex={0}
                  role="button"
                  aria-label={`View ${item.name} larger`}
                  onClick={handleOpenLargeView}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      handleOpenLargeView(event);
                    }
                  }}
                  onLoad={handleImageLoad}
                  onError={handleImageError}
                  draggable={false}
                />
              )}
              <button
                type="button"
                className={`${styles.viewLargerButton} ${isVideo ? styles.viewLargerAboveControls : ''}`}
                onClick={handleOpenLargeView}
                aria-label={`View ${item.name} larger`}
              >
                <span>View larger</span>
                <Maximize2 size={15} strokeWidth={2} aria-hidden="true" />
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );

  if (viewportMode === 'mobile' || viewportMode === 'tablet') {
    const isTablet = viewportMode === 'tablet';
    const relatedCols = isTablet ? 3 : 2;
    return (
      <>
        <div className={isTablet ? styles.tabletHero : styles.mobileHero}>
          <div className={styles.mobileStage}>
            <div
              key={item.id}
              className={`${isTablet ? styles.tabletImageBox : styles.mobileImageBox} ${styles.mediaFade}`}
            >
              <button
                type="button"
                className={styles.mobileBackButton}
                onClick={onBack}
                aria-label="Back"
              >
                <ArrowLeft size={20} strokeWidth={2.2} aria-hidden="true" />
              </button>

              {status === 'loading' && (
                <div
                  className={styles.mobilePlaceholder}
                  style={isTablet ? undefined : { aspectRatio: String(resolvedAspectRatio) }}
                  aria-live="polite"
                >
                  <Loader2 size={26} strokeWidth={2} className={styles.spinner} />
                </div>
              )}

              {status === 'error' && (
                <div
                  className={styles.mobilePlaceholder}
                  style={isTablet ? undefined : { aspectRatio: String(resolvedAspectRatio) }}
                >
                  {isVideo ? (
                    <>
                      <VideoOff size={28} strokeWidth={1.75} />
                      <span className={styles.placeholderText}>
                        Can&apos;t play this video file.
                      </span>
                    </>
                  ) : (
                    <>
                      <ImageOff size={28} strokeWidth={1.75} />
                      <span className={styles.placeholderText}>
                        Could not display this image file.
                      </span>
                    </>
                  )}
                </div>
              )}

              {status === 'loaded' && fullUrl && (
                <>
                  {isVideo ? (
                    <VideoPlayer
                      key={item.id}
                      videoId={item.id}
                      src={fullUrl}
                      label={item.name}
                      autoPlay
                      enableGlobalHotkeys={!isLargeViewOpen}
                      className={isTablet ? styles.tabletVideoBox : styles.mobileVideoBox}
                      videoClassName={isTablet ? styles.tabletImage : styles.mobileVideo}
                      onLoadedMetadata={handleVideoMetadata}
                      onError={handleImageError}
                    />
                  ) : (
                    <img
                      ref={imgRef}
                      src={fullUrl}
                      alt={item.name}
                      className={isTablet ? styles.tabletImage : styles.mobileImage}
                      onClick={handleOpenLargeView}
                      onLoad={handleImageLoad}
                      onError={handleImageError}
                      draggable={false}
                    />
                  )}
                  <button
                    type="button"
                    className={`${styles.viewLargerButton} ${isVideo ? styles.viewLargerAboveControls : ''}`}
                    onClick={handleOpenLargeView}
                    aria-label={`View ${item.name} larger`}
                  >
                    <span>View larger</span>
                    <Maximize2 size={15} strokeWidth={2} aria-hidden="true" />
                  </button>
                </>
              )}
            </div>
          </div>

          <div className={styles.mobileActions}>
            <button
              type="button"
              className={`${styles.mobileActionButton} ${isLiked ? styles.mobileActionLiked : ''}`}
              onClick={() => onToggleLike(item)}
              aria-label={isLiked ? 'Unlike image' : 'Like image'}
              aria-pressed={isLiked}
            >
              <Heart
                size={21}
                strokeWidth={2}
                fill={isLiked ? 'currentColor' : 'none'}
                aria-hidden="true"
              />
            </button>

            <button
              type="button"
              className={styles.mobileActionButton}
              onClick={() => onCopyName(item.name)}
              aria-label="Copy file name"
            >
              <Copy size={20} strokeWidth={2} aria-hidden="true" />
            </button>

            <div className={styles.mobileMoreWrapper}>
              <button
                ref={actionMoreBtnRef}
                type="button"
                className={styles.mobileActionButton}
                onClick={() => setActionMenuOpen((prev) => !prev)}
                aria-label="More options"
                aria-haspopup="menu"
                aria-expanded={actionMenuOpen}
              >
                <MoreHorizontal size={20} strokeWidth={2} aria-hidden="true" />
              </button>

              {actionMenuOpen && (
                <div
                  ref={actionMenuRef}
                  role="menu"
                  className={styles.mobileMenu}
                >
                  <button
                    type="button"
                    role="menuitem"
                    className={styles.mobileMenuItem}
                    disabled={status !== 'loaded' || !fullUrl}
                    onClick={(event) => {
                      setActionMenuOpen(false);
                      handleOpenLargeView(event);
                    }}
                  >
                    <Maximize2 size={15} strokeWidth={2} aria-hidden="true" />
                    <span>Open full size</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className={styles.mobileMenuItem}
                    onClick={() => {
                      setActionMenuOpen(false);
                      onCopyName(item.name);
                    }}
                  >
                    <Copy size={15} strokeWidth={2} aria-hidden="true" />
                    <span>Copy file name</span>
                  </button>
                </div>
              )}
            </div>
          </div>

          <h2 className={styles.moreHeading}>More like this</h2>
          {renderRelatedNotice()}
        </div>

        {relatedLoading && gridItems.length === 0 ? (
          renderSkeletonGrid(relatedCols, isTablet ? 9 : 6, false)
        ) : gridItems.length === 0 ? (
          renderRelatedEmpty()
        ) : (
          <>
            <MasonryGrid
              items={gridItems}
              columnSize={columnSize}
              columnsOverride={relatedCols}
              likedIds={likedIds}
              aspectRatios={aspectRatios}
              acquireThumbnail={acquireThumbnail}
              releaseThumbnail={releaseThumbnail}
              cancelPending={cancelPending}
              onDimensionsKnown={onDimensionsKnown}
              onLoadedCountChange={onLoadedCountChange}
              onOpen={onOpenRelated}
              onOpenFullSize={onOpenRelatedFullSize}
              onToggleLike={onToggleLike}
              onCopyName={onCopyName}
            />
            {renderLoadMore()}
          </>
        )}

        {isLargeViewOpen && (
          <LargeViewOverlay
            item={overlayItem}
            imageUrl={overlayUrl}
            isLiked={likedIds.has(overlayItem.id)}
            canPrev={canPrev}
            canNext={canNext}
            onClose={handleCloseLargeView}
            onPrev={handleOverlayPrev}
            onNext={handleOverlayNext}
            onToggleLike={onToggleLike}
            onCopyName={onCopyName}
          />
        )}
      </>
    );
  }

  const desktopNotice = renderRelatedNotice();

  const renderDesktopSideContent = (box: FeaturedCardBox) => {
    if (relatedLoading && gridItems.length === 0) {
      return (
        <div
          className={styles.sideSkeletonClip}
          style={{ maxHeight: box.height }}
        >
          {renderSkeletonGrid(box.rightCols, box.rightCols * 3, true)}
        </div>
      );
    }
    if (gridItems.length === 0) {
      return renderRelatedEmpty();
    }
    return null;
  };

  const featuredCard = {
    id: item.id,
    aspectRatio: resolvedAspectRatio,
    render: renderDesktopCard,
    renderSideContent:
      (relatedLoading && gridItems.length === 0) || gridItems.length === 0
        ? renderDesktopSideContent
        : undefined,
  };

  return (
    <>
      {desktopNotice && (
        <div className={styles.desktopNoticeWrap}>{desktopNotice}</div>
      )}

      <MasonryGrid
        items={gridItems}
        columnSize={columnSize}
        likedIds={likedIds}
        aspectRatios={aspectRatios}
        acquireThumbnail={acquireThumbnail}
        releaseThumbnail={releaseThumbnail}
        cancelPending={cancelPending}
        onDimensionsKnown={onDimensionsKnown}
        onLoadedCountChange={onLoadedCountChange}
        onOpen={onOpenRelated}
        onOpenFullSize={onOpenRelatedFullSize}
        onToggleLike={onToggleLike}
        onCopyName={onCopyName}
        featuredCard={featuredCard}
      />

      {renderLoadMore()}

      {isLargeViewOpen && (
        <LargeViewOverlay
          item={overlayItem}
          imageUrl={overlayUrl}
          isLiked={likedIds.has(overlayItem.id)}
          canPrev={canPrev}
          canNext={canNext}
          onClose={handleCloseLargeView}
          onPrev={handleOverlayPrev}
          onNext={handleOverlayNext}
          onToggleLike={onToggleLike}
          onCopyName={onCopyName}
        />
      )}
    </>
  );
}
