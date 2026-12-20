import { useCallback, useEffect, useRef, useState } from 'react';
import { Copy, Heart, Loader2, Minus, Plus, X } from 'lucide-react';
import type { ImageItem } from '../types/mosaic';
import { isVideoItem, pauseActiveVideo } from '../utils/media';
import { VideoPlayer } from './VideoPlayer';
import styles from './LargeViewOverlay.module.css';

export interface LargeViewOverlayProps {
  item: ImageItem;
  imageUrl: string | null;
  isLiked: boolean;
  canPrev: boolean;
  canNext: boolean;
  onClose: () => void;
  onPrev: () => void;
  onNext: () => void;
  onToggleLike: (item: ImageItem) => void;
  onCopyName: (name: string) => void;
}

interface PanOffset {
  x: number;
  y: number;
}

interface DragState {
  pointerId: number;
  startX: number;
  startY: number;
  originX: number;
  originY: number;
}

const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const BUTTON_ZOOM_STEP = 0.5;
const WHEEL_ZOOM_STEP = 0.25;

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"]):not(:disabled)';

function clampZoom(value: number): number {
  const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, value));
  const rounded = Math.round(clamped * 100) / 100;
  return rounded <= 1.01 ? MIN_ZOOM : rounded;
}

export function LargeViewOverlay({
  item,
  imageUrl,
  isLiked,
  canPrev,
  canNext,
  onClose,
  onPrev,
  onNext,
  onToggleLike,
  onCopyName,
}: LargeViewOverlayProps) {
  const isVideo = isVideoItem(item);
  const [zoom, setZoom] = useState<number>(MIN_ZOOM);
  const [pan, setPan] = useState<PanOffset>({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState<boolean>(false);

  const overlayRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const dragStateRef = useRef<DragState | null>(null);
  const wasDraggedRef = useRef<boolean>(false);
  const backdropPointerDownRef = useRef<boolean>(false);

  useEffect(() => {
    pauseActiveVideo();
    setZoom(MIN_ZOOM);
    setPan({ x: 0, y: 0 });
    setIsDragging(false);
    dragStateRef.current = null;
  }, [item.id]);

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    const prevPaddingRight = document.body.style.paddingRight;
    const scrollbarWidth = window.innerWidth - document.documentElement.clientWidth;

    document.body.style.overflow = 'hidden';
    if (scrollbarWidth > 0) {
      document.body.style.paddingRight = `${scrollbarWidth}px`;
    }

    return () => {
      document.body.style.overflow = prevOverflow;
      document.body.style.paddingRight = prevPaddingRight;
    };
  }, []);

  useEffect(() => {
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus();

    return () => {
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus();
      }
    };
  }, []);

  const clampPan = useCallback((candidate: PanOffset, currentZoom: number): PanOffset => {
    if (currentZoom <= MIN_ZOOM) {
      return { x: 0, y: 0 };
    }
    const imgEl = imgRef.current;
    const baseWidth = imgEl?.offsetWidth ?? window.innerWidth * 0.6;
    const baseHeight = imgEl?.offsetHeight ?? window.innerHeight * 0.6;

    const maxX = Math.max(0, (baseWidth * currentZoom - Math.min(baseWidth, window.innerWidth * 0.6)) / 2);
    const maxY = Math.max(0, (baseHeight * currentZoom - Math.min(baseHeight, window.innerHeight * 0.6)) / 2);

    return {
      x: Math.max(-maxX, Math.min(maxX, candidate.x)),
      y: Math.max(-maxY, Math.min(maxY, candidate.y)),
    };
  }, []);

  const applyZoomDelta = useCallback(
    (delta: number) => {
      setZoom((prevZoom) => {
        const nextZoom = clampZoom(prevZoom + delta);
        if (nextZoom <= MIN_ZOOM) {
          setPan({ x: 0, y: 0 });
        } else if (nextZoom !== prevZoom) {
          const ratio = nextZoom / prevZoom;
          setPan((prevPan) =>
            clampPan(
              {
                x: prevPan.x * ratio,
                y: prevPan.y * ratio,
              },
              nextZoom,
            ),
          );
        }
        return nextZoom;
      });
    },
    [clampPan],
  );

  const handleZoomIn = useCallback(() => {
    applyZoomDelta(BUTTON_ZOOM_STEP);
  }, [applyZoomDelta]);

  const handleZoomOut = useCallback(() => {
    applyZoomDelta(-BUTTON_ZOOM_STEP);
  }, [applyZoomDelta]);

  useEffect(() => {
    const overlayEl = overlayRef.current;
    if (!overlayEl) {
      return;
    }

    const handleWheel = (event: WheelEvent) => {
      if (isVideo) {
        return;
      }
      event.preventDefault();
      if (Math.abs(event.deltaY) < 0.01) {
        return;
      }
      const delta = event.deltaY < 0 ? WHEEL_ZOOM_STEP : -WHEEL_ZOOM_STEP;
      applyZoomDelta(delta);
    };

    overlayEl.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      overlayEl.removeEventListener('wheel', handleWheel);
    };
  }, [applyZoomDelta, isVideo]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }

      if (event.key === 'Tab') {
        const overlayEl = overlayRef.current;
        if (!overlayEl) {
          return;
        }
        const focusable = Array.from(
          overlayEl.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null || el === document.activeElement);

        if (focusable.length === 0) {
          event.preventDefault();
          return;
        }

        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement as HTMLElement | null;

        if (event.shiftKey) {
          if (!active || !overlayEl.contains(active) || active === first) {
            event.preventDefault();
            last.focus();
          }
        } else if (!active || !overlayEl.contains(active) || active === last) {
          event.preventDefault();
          first.focus();
        }
        return;
      }

      if (event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }

      if (event.key === 'ArrowLeft') {
        if (canPrev) {
          event.preventDefault();
          onPrev();
        }
        return;
      }

      if (event.key === 'ArrowRight') {
        if (canNext) {
          event.preventDefault();
          onNext();
        }
        return;
      }

      if (!isVideo && (event.key === '+' || event.key === '=')) {
        event.preventDefault();
        handleZoomIn();
        return;
      }

      if (!isVideo && (event.key === '-' || event.key === '_')) {
        event.preventDefault();
        handleZoomOut();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [canNext, canPrev, handleZoomIn, handleZoomOut, isVideo, onClose, onNext, onPrev]);

  const handleBackdropPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const onBackdrop =
        event.target === overlayRef.current || event.target === stageRef.current;
      backdropPointerDownRef.current = onBackdrop && event.button === 0;
      wasDraggedRef.current = false;
    },
    [],
  );

  const handleBackdropPointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const onBackdrop =
        event.target === overlayRef.current || event.target === stageRef.current;
      const shouldClose =
        backdropPointerDownRef.current &&
        !wasDraggedRef.current &&
        onBackdrop &&
        event.button === 0;
      backdropPointerDownRef.current = false;
      wasDraggedRef.current = false;
      if (shouldClose) {
        onClose();
      }
    },
    [onClose],
  );

  const handleBackdropPointerCancel = useCallback(() => {
    backdropPointerDownRef.current = false;
    wasDraggedRef.current = false;
  }, []);

  const handleImagePointerDown = useCallback(
    (event: React.PointerEvent<HTMLImageElement>) => {
      event.stopPropagation();
      backdropPointerDownRef.current = false;

      if (zoom <= MIN_ZOOM || event.button !== 0) {
        return;
      }

      dragStateRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: pan.x,
        originY: pan.y,
      };
      wasDraggedRef.current = false;
      setIsDragging(true);
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [pan.x, pan.y, zoom],
  );

  const handleImagePointerMove = useCallback(
    (event: React.PointerEvent<HTMLImageElement>) => {
      const drag = dragStateRef.current;
      if (!drag || drag.pointerId !== event.pointerId) {
        return;
      }

      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (Math.hypot(dx, dy) > 4) {
        wasDraggedRef.current = true;
      }

      setPan(clampPan({ x: drag.originX + dx, y: drag.originY + dy }, zoom));
    },
    [clampPan, zoom],
  );

  const finishImageDrag = useCallback((event: React.PointerEvent<HTMLImageElement>) => {
    event.stopPropagation();
    const drag = dragStateRef.current;
    if (drag && drag.pointerId === event.pointerId) {
      dragStateRef.current = null;
      setIsDragging(false);
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    }
  }, []);

  const handleImageDoubleClick = useCallback(
    (event: React.MouseEvent<HTMLImageElement>) => {
      event.stopPropagation();
      setZoom((prev) => {
        if (prev > MIN_ZOOM) {
          setPan({ x: 0, y: 0 });
          return MIN_ZOOM;
        }
        return 2;
      });
    },
    [],
  );

  const imageClasses = [
    styles.image,
    zoom > MIN_ZOOM ? styles.imageZoomed : '',
    isDragging ? styles.imageDragging : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      ref={overlayRef}
      className={styles.overlay}
      role="dialog"
      aria-modal="true"
      aria-label={`Large view of ${item.name}`}
      onPointerDown={handleBackdropPointerDown}
      onPointerUp={handleBackdropPointerUp}
      onPointerCancel={handleBackdropPointerCancel}
    >
      <button
        ref={closeButtonRef}
        type="button"
        className={styles.closeButton}
        onClick={onClose}
        aria-label="Close large view"
        title="Close (Esc)"
      >
        <X size={20} strokeWidth={2.25} />
      </button>

      <div className={styles.topRightActions}>
        <button
          type="button"
          className={`${styles.pillButton} ${isLiked ? styles.pillButtonActive : ''}`}
          onClick={() => onToggleLike(item)}
          aria-pressed={isLiked}
        >
          <Heart
            size={17}
            strokeWidth={2}
            fill={isLiked ? 'currentColor' : 'none'}
          />
          <span>{isLiked ? 'Liked' : 'Like'}</span>
        </button>

        <button
          type="button"
          className={styles.pillButton}
          onClick={() => onCopyName(item.name)}
        >
          <Copy size={17} strokeWidth={2} />
          <span>Copy file name</span>
        </button>
      </div>

      <div ref={stageRef} className={styles.stage}>
        {imageUrl ? (
          isVideo ? (
            <div className={styles.videoFrame}>
              <VideoPlayer
                key={item.id}
                videoId={item.id}
                src={imageUrl}
                label={item.name}
                autoPlay
                videoClassName={styles.videoMedia}
              />
            </div>
          ) : (
            <img
              ref={imgRef}
              src={imageUrl}
              alt={item.name}
              className={imageClasses}
              style={{
                transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
              }}
              onPointerDown={handleImagePointerDown}
              onPointerMove={handleImagePointerMove}
              onPointerUp={finishImageDrag}
              onPointerCancel={finishImageDrag}
              onDoubleClick={handleImageDoubleClick}
              draggable={false}
            />
          )
        ) : (
          <div className={styles.placeholder} aria-live="polite">
            <Loader2 size={28} strokeWidth={2} className={styles.spinner} />
          </div>
        )}
      </div>

      {!isVideo && (
        <div className={styles.zoomGroup} role="group" aria-label="Zoom controls">
          <button
            type="button"
            className={styles.zoomButton}
            onClick={handleZoomIn}
            disabled={zoom >= MAX_ZOOM}
            aria-label="Zoom in"
            title="Zoom in (+)"
          >
            <Plus size={19} strokeWidth={2.25} />
          </button>
          <button
            type="button"
            className={styles.zoomButton}
            onClick={handleZoomOut}
            disabled={zoom <= MIN_ZOOM}
            aria-label="Zoom out"
            title="Zoom out (-)"
          >
            <Minus size={19} strokeWidth={2.25} />
          </button>
        </div>
      )}
    </div>
  );
}
