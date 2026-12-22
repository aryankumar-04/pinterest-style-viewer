import type { ColumnSize, ImageItem } from '../types/mosaic';

export const COLUMN_WIDTH_MAP: Record<ColumnSize, number> = {
  compact: 196,
  standard: 236,
  large: 284,
};

const TABLET_COLUMN_WIDTH_MAP: Record<ColumnSize, number> = {
  compact: 172,
  standard: 200,
  large: 260,
};

export const GAP = 16;
export const MOBILE_GAP = 6;
export const MOBILE_BREAKPOINT = 640;
export const DESKTOP_BREAKPOINT = 1024;
/** Width at which the pin detail page shows 2 related columns beside the hero card (1 below this, down to DESKTOP_BREAKPOINT). */
export const WIDE_DESKTOP_BREAKPOINT = 1280;

const DEFAULT_ASPECT_RATIO = 0.85;
const MIN_ASPECT_RATIO = 0.4;
const MAX_ASPECT_RATIO = 2.5;

export interface PositionedItem {
  item: ImageItem;
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FeaturedCardSpec {
  aspectRatio: number;
  windowHeight: number;
  windowWidth?: number;
  measuredHeight?: number;
  toolbarHeight?: number;
  paddingX?: number;
  paddingBottom?: number;
}

export interface FeaturedCardBox {
  x: number;
  y: number;
  width: number;
  height: number;
  colSpan: number;
  rightCols: number;
  imageWidth: number;
  imageHeight: number;
}

export interface MasonryLayoutResult {
  columns: PositionedItem[][];
  totalHeight: number;
  colWidth: number;
  columnCount: number;
  gap: number;
  featuredBox: FeaturedCardBox | null;
}

export const EXPANDED_CARD_TOOLBAR_HEIGHT = 64;
export const EXPANDED_CARD_PADDING_X = 34;
export const EXPANDED_CARD_PADDING_BOTTOM = 18;
const FEATURED_CARD_MIN_HEIGHT = 360;
const FEATURED_CARD_MAX_HEIGHT_RATIO = 0.85;

/**
 * Clamp aspect ratio to prevent extreme tall strips or wide panoramas
 * from distorting column heights. Defaults to 0.85 when unknown.
 */
export function clampRatio(ratio: number | undefined): number {
  if (ratio === undefined || !Number.isFinite(ratio) || ratio <= 0) {
    return DEFAULT_ASPECT_RATIO;
  }
  return Math.max(MIN_ASPECT_RATIO, Math.min(MAX_ASPECT_RATIO, ratio));
}

export function computeGridColumns(
  containerWidth: number,
  columnSize: ColumnSize,
  viewportWidth = containerWidth,
  columnsOverride?: number,
): { cols: number; colWidth: number; gap: number } {
  if (containerWidth <= 0) {
    return { cols: 0, colWidth: 0, gap: GAP };
  }

  const isMobile = viewportWidth <= MOBILE_BREAKPOINT;
  const gap = isMobile ? MOBILE_GAP : GAP;

  let cols: number;
  if (typeof columnsOverride === 'number' && columnsOverride >= 1) {
    cols = Math.max(1, Math.floor(columnsOverride));
  } else if (isMobile) {
    cols = columnSize === 'compact' ? 3 : columnSize === 'large' ? 1 : 2;
  } else if (viewportWidth < DESKTOP_BREAKPOINT) {
    const targetWidth = TABLET_COLUMN_WIDTH_MAP[columnSize];
    const widthCap = containerWidth >= 780 ? 4 : 3;
    cols = Math.max(
      2,
      Math.min(widthCap, Math.floor((containerWidth + gap) / (targetWidth + gap))),
    );
  } else {
    const targetWidth = COLUMN_WIDTH_MAP[columnSize];
    cols = Math.max(2, Math.floor((containerWidth + gap) / (targetWidth + gap)));
  }

  const colWidth = (containerWidth - (cols - 1) * gap) / cols;
  return { cols, colWidth, gap };
}

function computeFeaturedBox(
  cols: number,
  colWidth: number,
  gap: number,
  spec: FeaturedCardSpec,
): { box: FeaturedCardBox; seedHeight: number } {
  const toolbarHeight = spec.toolbarHeight ?? EXPANDED_CARD_TOOLBAR_HEIGHT;
  const paddingX = spec.paddingX ?? EXPANDED_CARD_PADDING_X;
  const paddingBottom = spec.paddingBottom ?? EXPANDED_CARD_PADDING_BOTTOM;
  const viewportWidth = spec.windowWidth ?? 0;

  // Wide desktop (>= 1280px): 2 related columns when there are at least 4 columns total.
  // Small desktop (1024px–1279px): exactly 1 related column on the right.
  const desiredRightCols =
    viewportWidth >= WIDE_DESKTOP_BREAKPOINT && cols >= 4 ? 2 : 1;
  const rightCols = Math.min(desiredRightCols, Math.max(0, cols - 1));
  const colSpan = Math.max(1, cols - rightCols);
  const cardWidth = Math.round(colSpan * colWidth + (colSpan - 1) * gap);

  const imageWidth = Math.max(120, cardWidth - paddingX);
  const maxCardHeight = Math.max(
    FEATURED_CARD_MIN_HEIGHT,
    Math.round(spec.windowHeight * FEATURED_CARD_MAX_HEIGHT_RATIO),
  );
  // Size height from aspect ratio so wide images avoid empty bars and tall images cap at 85vh.
  const naturalImageHeight = imageWidth / clampRatio(spec.aspectRatio);
  const targetCardHeight = Math.round(naturalImageHeight + toolbarHeight + paddingBottom);
  const cardHeight = Math.max(
    FEATURED_CARD_MIN_HEIGHT,
    Math.min(maxCardHeight, targetCardHeight),
  );
  const imageHeight = Math.max(200, cardHeight - toolbarHeight - paddingBottom);

  const seedHeight =
    spec.measuredHeight !== undefined &&
    Number.isFinite(spec.measuredHeight) &&
    spec.measuredHeight > 0
      ? Math.round(spec.measuredHeight)
      : cardHeight;

  return {
    box: {
      x: 0,
      y: 0,
      width: cardWidth,
      height: cardHeight,
      colSpan,
      rightCols,
      imageWidth,
      imageHeight,
    },
    seedHeight,
  };
}

/**
 * Compute shortest-column masonry positions for all items.
 * When `featuredCard` is provided, reserves top-left `colSpan` columns
 * with starting height `cardHeight + gap` and starts remaining columns at `0`.
 * Tie-breaks left-to-right so visual reading order stays predictable.
 */
export function computeMasonryLayout(
  items: ImageItem[],
  containerWidth: number,
  columnSize: ColumnSize,
  aspectRatios: Map<string, number>,
  featuredCard?: FeaturedCardSpec,
  viewportWidth = containerWidth,
  columnsOverride?: number,
): MasonryLayoutResult {
  if (containerWidth <= 0) {
    return {
      columns: [],
      totalHeight: 0,
      colWidth: 0,
      columnCount: 0,
      gap: GAP,
      featuredBox: null,
    };
  }

  const { cols, colWidth, gap } = computeGridColumns(
    containerWidth,
    columnSize,
    viewportWidth,
    columnsOverride,
  );

  const columns: PositionedItem[][] = Array.from({ length: cols }, () => []);
  const colHeights = new Array<number>(cols).fill(0);

  let featuredBox: FeaturedCardBox | null = null;
  let featuredSeedHeight = 0;
  if (featuredCard && cols >= 2) {
    const computed = computeFeaturedBox(cols, colWidth, gap, {
      ...featuredCard,
      windowWidth: featuredCard.windowWidth ?? viewportWidth,
    });
    featuredBox = computed.box;
    featuredSeedHeight = computed.seedHeight;
    for (let c = 0; c < featuredBox.colSpan; c++) {
      colHeights[c] = featuredSeedHeight + gap;
    }
  }

  for (let index = 0; index < items.length; index++) {
    const item = items[index];

    let shortestCol = 0;
    for (let c = 1; c < cols; c++) {
      if (colHeights[c] < colHeights[shortestCol]) {
        shortestCol = c;
      }
    }

    const fallbackRatio =
      item.aspectRatio ??
      (item.width && item.height ? item.width / item.height : undefined);
    const ratio = clampRatio(aspectRatios.get(item.id) ?? fallbackRatio);
    const height = Math.max(1, Math.round(colWidth / ratio));

    const x = shortestCol * (colWidth + gap);
    const y = colHeights[shortestCol];

    columns[shortestCol].push({
      item,
      index,
      x,
      y,
      width: colWidth,
      height,
    });

    colHeights[shortestCol] = y + height + gap;
  }

  let totalHeight = featuredBox ? featuredSeedHeight : 0;
  for (let c = 0; c < cols; c++) {
    if (colHeights[c] > 0) {
      totalHeight = Math.max(totalHeight, colHeights[c] - gap);
    }
  }

  return {
    columns,
    totalHeight,
    colWidth,
    columnCount: cols,
    gap,
    featuredBox,
  };
}

/**
 * Find items intersecting [scrollTop - overscanPx, scrollTop + viewportHeight + overscanPx]
 * using binary search over each column's sorted vertical intervals: O(cols * log N).
 */
export function findVisibleItems(
  columns: PositionedItem[][],
  scrollTop: number,
  viewportHeight: number,
  overscanPx = 700,
): PositionedItem[] {
  if (columns.length === 0 || viewportHeight <= 0) {
    return [];
  }

  const minY = scrollTop - overscanPx;
  const maxY = scrollTop + viewportHeight + overscanPx;
  const visible: PositionedItem[] = [];

  for (let c = 0; c < columns.length; c++) {
    const col = columns[c];
    if (col.length === 0) continue;

    let left = 0;
    let right = col.length - 1;
    let startIdx = col.length;

    while (left <= right) {
      const mid = (left + right) >>> 1;
      const entry = col[mid];
      if (entry.y + entry.height >= minY) {
        startIdx = mid;
        right = mid - 1;
      } else {
        left = mid + 1;
      }
    }

    for (let i = startIdx; i < col.length; i++) {
      const entry = col[i];
      if (entry.y > maxY) {
        break;
      }
      visible.push(entry);
    }
  }

  visible.sort((a, b) => a.index - b.index);
  return visible;
}
