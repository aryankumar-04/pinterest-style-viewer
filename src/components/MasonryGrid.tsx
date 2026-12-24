import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ColumnSize, ImageItem } from '../types/mosaic';
import {
  computeMasonryLayout,
  findVisibleItems,
  type FeaturedCardBox,
} from '../utils/masonry';
import { useGridPreview } from '../context/GridPreviewContext';
import { PinCard } from './PinCard';
import styles from './MasonryGrid.module.css';

const OVERSCAN_PX = 700;

export interface MasonryGridProps {
  items: ImageItem[];
  columnSize: ColumnSize;
  likedIds: Set<string>;
  aspectRatios: Map<string, number>;
  acquireThumbnail: (
    item: ImageItem,
  ) => Promise<{ url: string; width: number; height: number } | null>;
  releaseThumbnail: (id: string) => void;
  cancelPending: (id: string) => void;
  onDimensionsKnown: (id: string, width: number, height: number) => void;
  onLoadedCountChange?: (count: number) => void;
  onOpen: (item: ImageItem) => void;
  onOpenFullSize: (item: ImageItem) => void;
  onToggleLike: (item: ImageItem) => void;
  onCopyName: (name: string) => void;
  scrollContainerRef?: React.RefObject<HTMLElement | null>;
  useWindowScroll?: boolean;
  columnsOverride?: number;
  flush?: boolean;
  featuredCard?: {
    id: string;
    aspectRatio: number;
    render: (box: FeaturedCardBox) => React.ReactNode;
    renderSideContent?: (box: FeaturedCardBox) => React.ReactNode;
  };
}

interface ScrollViewport {
  scrollTop: number;
  viewportHeight: number;
  viewportWidth: number;
}

export function MasonryGrid({
  items,
  columnSize,
  likedIds,
  aspectRatios,
  acquireThumbnail,
  releaseThumbnail,
  cancelPending,
  onDimensionsKnown,
  onLoadedCountChange,
  onOpen,
  onOpenFullSize,
  onToggleLike,
  onCopyName,
  scrollContainerRef,
  useWindowScroll = true,
  columnsOverride,
  flush = false,
  featuredCard,
}: MasonryGridProps) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const featuredWrapperRef = useRef<HTMLDivElement>(null);
  const rafIdRef = useRef<number | null>(null);
  const {
    activePreviewId,
    isPreviewMuted,
    startPreview,
    stopPreview,
    togglePreviewMute,
    hasRealMouseMove,
  } = useGridPreview();

  const [containerWidth, setContainerWidth] = useState(0);
  const [measuredFeatured, setMeasuredFeatured] = useState<{
    key: string;
    height: number;
  } | null>(null);
  const [viewport, setViewport] = useState<ScrollViewport>(() => ({
    scrollTop: 0,
    viewportHeight: typeof window !== 'undefined' ? window.innerHeight : 900,
    viewportWidth: typeof window !== 'undefined' ? window.innerWidth : 1280,
  }));

  const measureViewport = useCallback(() => {
    const canvasEl = canvasRef.current;
    if (!canvasEl) return;

    const canvasRect = canvasEl.getBoundingClientRect();
    let nextScrollTop: number;
    let nextViewportHeight: number;
    const nextViewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;

    if (useWindowScroll) {
      // Equivalent to window.scrollY - (canvasRect.top + window.scrollY)
      nextScrollTop = -canvasRect.top;
      nextViewportHeight = window.innerHeight;
    } else {
      const scrollEl = scrollContainerRef?.current;
      if (scrollEl) {
        const scrollRect = scrollEl.getBoundingClientRect();
        nextScrollTop = scrollRect.top - canvasRect.top;
        nextViewportHeight = scrollEl.clientHeight;
      } else {
        nextScrollTop = -canvasRect.top;
        nextViewportHeight = window.innerHeight;
      }
    }

    setViewport((prev) => {
      if (
        Math.abs(prev.scrollTop - nextScrollTop) < 1 &&
        prev.viewportHeight === nextViewportHeight &&
        prev.viewportWidth === nextViewportWidth
      ) {
        return prev;
      }
      return {
        scrollTop: nextScrollTop,
        viewportHeight: nextViewportHeight,
        viewportWidth: nextViewportWidth,
      };
    });
  }, [scrollContainerRef, useWindowScroll]);

  useLayoutEffect(() => {
    const canvasEl = canvasRef.current;
    if (!canvasEl) return;

    const initialWidth = canvasEl.clientWidth;
    if (initialWidth > 0) {
      setContainerWidth((prev) => (prev === initialWidth ? prev : initialWidth));
    }

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const nextWidth = Math.round(entry.contentRect.width);
      setContainerWidth((prev) => (prev === nextWidth ? prev : nextWidth));
      measureViewport();
    });

    observer.observe(canvasEl);
    measureViewport();

    return () => {
      observer.disconnect();
    };
  }, [measureViewport]);

  useEffect(() => {
    const scheduleMeasure = () => {
      if (rafIdRef.current !== null) return;
      rafIdRef.current = window.requestAnimationFrame(() => {
        rafIdRef.current = null;
        measureViewport();
      });
    };

    const scrollTarget: Window | HTMLElement =
      !useWindowScroll && scrollContainerRef?.current
        ? scrollContainerRef.current
        : window;

    scrollTarget.addEventListener('scroll', scheduleMeasure, { passive: true });
    window.addEventListener('resize', scheduleMeasure, { passive: true });

    let scrollObserver: ResizeObserver | null = null;
    if (!useWindowScroll && scrollContainerRef?.current) {
      scrollObserver = new ResizeObserver(scheduleMeasure);
      scrollObserver.observe(scrollContainerRef.current);
    }

    measureViewport();

    return () => {
      scrollTarget.removeEventListener('scroll', scheduleMeasure);
      window.removeEventListener('resize', scheduleMeasure);
      if (scrollObserver) {
        scrollObserver.disconnect();
      }
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [measureViewport, scrollContainerRef, useWindowScroll]);

  useEffect(() => {
    measureViewport();
  }, [items, columnSize, containerWidth, measureViewport]);

  const featuredMeasureKey = featuredCard
    ? `${featuredCard.id}:${containerWidth}`
    : null;
  const activeMeasuredFeaturedHeight =
    featuredMeasureKey && measuredFeatured?.key === featuredMeasureKey
      ? measuredFeatured.height
      : undefined;

  const layout = useMemo(
    () =>
      computeMasonryLayout(
        items,
        containerWidth,
        columnSize,
        aspectRatios,
        featuredCard
          ? {
              aspectRatio: featuredCard.aspectRatio,
              windowHeight: viewport.viewportHeight,
              windowWidth: viewport.viewportWidth,
              measuredHeight: activeMeasuredFeaturedHeight,
            }
          : undefined,
        viewport.viewportWidth,
        columnsOverride,
      ),
    [
      items,
      containerWidth,
      columnSize,
      aspectRatios,
      featuredCard?.id,
      featuredCard?.aspectRatio,
      activeMeasuredFeaturedHeight,
      viewport.viewportHeight,
      viewport.viewportWidth,
      columnsOverride,
    ],
  );

  // Observe the rendered featured card height so seeded left columns always match it.
  useLayoutEffect(() => {
    const el = featuredWrapperRef.current;
    if (!el || !featuredMeasureKey || typeof ResizeObserver === 'undefined') {
      return;
    }

    const updateHeight = () => {
      const nextHeight = Math.round(el.getBoundingClientRect().height);
      if (nextHeight <= 0) return;
      setMeasuredFeatured((prev) => {
        if (prev && prev.key === featuredMeasureKey && Math.abs(prev.height - nextHeight) < 1) {
          return prev;
        }
        return { key: featuredMeasureKey, height: nextHeight };
      });
    };

    const observer = new ResizeObserver(updateHeight);
    observer.observe(el);
    updateHeight();

    return () => {
      observer.disconnect();
    };
  }, [featuredMeasureKey, layout.featuredBox?.width, layout.featuredBox?.height]);

  const visibleItems = useMemo(
    () =>
      findVisibleItems(
        layout.columns,
        viewport.scrollTop,
        viewport.viewportHeight,
        OVERSCAN_PX,
      ),
    [layout.columns, viewport.scrollTop, viewport.viewportHeight],
  );

  useEffect(() => {
    if (!onLoadedCountChange || visibleItems.length === 0) {
      return;
    }
    const maxIndex = visibleItems[visibleItems.length - 1].index;
    onLoadedCountChange(maxIndex + 1);
  }, [onLoadedCountChange, visibleItems]);

  return (
    <div className={flush ? styles.wrapperFlush : styles.wrapper}>
      <div
        ref={canvasRef}
        className={styles.canvas}
        style={{ height: layout.totalHeight }}
      >
        {featuredCard && layout.featuredBox && (
          <div
            ref={featuredWrapperRef}
            data-featured-card="true"
            data-hero-span={layout.featuredBox.colSpan}
            data-right-cols={layout.featuredBox.rightCols}
            data-total-cols={layout.columnCount}
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: layout.featuredBox.width,
            }}
          >
            {featuredCard.render(layout.featuredBox)}
          </div>
        )}
        {featuredCard?.renderSideContent && layout.featuredBox && layout.featuredBox.rightCols > 0 && (
          <div
            style={{
              position: 'absolute',
              top: 0,
              left: layout.featuredBox.width + layout.gap,
              right: 0,
            }}
          >
            {featuredCard.renderSideContent(layout.featuredBox)}
          </div>
        )}
        {visibleItems.map((pos) => {
          const isPreviewActive = activePreviewId === pos.item.id;
          return (
            <PinCard
              key={pos.item.id}
              item={pos.item}
              style={{
                transform: `translate3d(${pos.x}px, ${pos.y}px, 0)`,
                width: pos.width,
                height: pos.height,
              }}
              isLiked={likedIds.has(pos.item.id)}
              isPreviewActive={isPreviewActive}
              isPreviewMuted={isPreviewActive ? isPreviewMuted : true}
              onStartPreview={startPreview}
              onStopPreview={stopPreview}
              onTogglePreviewMute={togglePreviewMute}
              hasRealMouseMove={hasRealMouseMove}
              acquireThumbnail={acquireThumbnail}
              releaseThumbnail={releaseThumbnail}
              cancelPending={cancelPending}
              onDimensionsKnown={onDimensionsKnown}
              onOpen={onOpen}
              onOpenFullSize={onOpenFullSize}
              onToggleLike={onToggleLike}
              onCopyName={onCopyName}
            />
          );
        })}
      </div>
    </div>
  );
}

export default MasonryGrid;
