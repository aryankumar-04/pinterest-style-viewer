import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ColumnSize, ImageItem } from '../types/mosaic';
import {
  computeMasonryLayout,
  findVisibleItems,
  type FeaturedCardBox,
} from '../utils/masonry';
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
  featuredCard?: {
    aspectRatio: number;
    render: (box: FeaturedCardBox) => React.ReactNode;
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
  featuredCard,
}: MasonryGridProps) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const rafIdRef = useRef<number | null>(null);

  const [containerWidth, setContainerWidth] = useState(0);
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
            }
          : undefined,
        viewport.viewportWidth,
      ),
    [
      items,
      containerWidth,
      columnSize,
      aspectRatios,
      featuredCard?.aspectRatio,
      viewport.viewportHeight,
      viewport.viewportWidth,
    ],
  );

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
    <div className={styles.wrapper}>
      <div
        ref={canvasRef}
        className={styles.canvas}
        style={{ height: layout.totalHeight }}
      >
        {featuredCard && layout.featuredBox && (
          <div
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: layout.featuredBox.width,
              height: layout.featuredBox.height,
            }}
          >
            {featuredCard.render(layout.featuredBox)}
          </div>
        )}
        {visibleItems.map((pos) => (
          <PinCard
            key={pos.item.id}
            item={pos.item}
            style={{
              transform: `translate3d(${pos.x}px, ${pos.y}px, 0)`,
              width: pos.width,
              height: pos.height,
            }}
            isLiked={likedIds.has(pos.item.id)}
            acquireThumbnail={acquireThumbnail}
            releaseThumbnail={releaseThumbnail}
            cancelPending={cancelPending}
            onDimensionsKnown={onDimensionsKnown}
            onOpen={onOpen}
            onOpenFullSize={onOpenFullSize}
            onToggleLike={onToggleLike}
            onCopyName={onCopyName}
          />
        ))}
      </div>
    </div>
  );
}

export default MasonryGrid;
