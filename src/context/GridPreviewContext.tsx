import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

export interface GridPreviewContextValue {
  activePreviewId: string | null;
  isPreviewMuted: boolean;
  startPreview: (id: string) => void;
  stopPreview: (id?: string) => void;
  togglePreviewMute: () => void;
  hasRealMouseMove: (event: {
    pointerType: string;
    clientX: number;
    clientY: number;
    screenX: number;
    screenY: number;
    buttons: number;
  }) => boolean;
}

interface MousePosition {
  clientX: number;
  clientY: number;
  screenX: number;
  screenY: number;
}

const GridPreviewContext = createContext<GridPreviewContextValue | null>(null);

export function GridPreviewProvider({ children }: { children: ReactNode }) {
  const [activePreviewId, setActivePreviewId] = useState<string | null>(null);
  const activePreviewRef = useRef<string | null>(null);
  const [isPreviewMuted, setIsPreviewMuted] = useState<boolean>(true);
  const lastMousePosRef = useRef<MousePosition | null>(null);
  const lastMoveWasRealRef = useRef<boolean>(false);

  const startPreview = useCallback((id: string) => {
    if (activePreviewRef.current === id) return;
    activePreviewRef.current = id;
    setIsPreviewMuted(true);
    setActivePreviewId(id);
  }, []);

  const stopPreview = useCallback((id?: string) => {
    if (activePreviewRef.current === null || (id !== undefined && activePreviewRef.current !== id)) return;
    activePreviewRef.current = null;
    setIsPreviewMuted(true);
    setActivePreviewId(null);
  }, []);

  const togglePreviewMute = useCallback(() => {
    setIsPreviewMuted((prev) => !prev);
  }, []);

  // Track real mouse movement globally so scrolling under a still cursor never starts previews.
  useEffect(() => {
    const handlePointerMove = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') {
        return;
      }
      const next: MousePosition = {
        clientX: event.clientX,
        clientY: event.clientY,
        screenX: event.screenX,
        screenY: event.screenY,
      };
      const prev = lastMousePosRef.current;
      lastMoveWasRealRef.current = Boolean(
        prev &&
          (next.clientX !== prev.clientX ||
            next.clientY !== prev.clientY ||
            next.screenX !== prev.screenX ||
            next.screenY !== prev.screenY),
      );
      lastMousePosRef.current = next;
    };

    const handleScroll = () => {
      lastMoveWasRealRef.current = false;
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        stopPreview();
      }
    };

    window.addEventListener('pointermove', handlePointerMove, {
      passive: true,
      capture: true,
    });
    window.addEventListener('scroll', handleScroll, {
      passive: true,
      capture: true,
    });
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      window.removeEventListener('pointermove', handlePointerMove, true);
      window.removeEventListener('scroll', handleScroll, true);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [stopPreview]);

  const hasRealMouseMove = useCallback(
    (event: {
      pointerType: string;
      clientX: number;
      clientY: number;
      screenX: number;
      screenY: number;
      buttons: number;
    }): boolean => {
      if (event.pointerType !== 'mouse' || event.buttons !== 0) {
        return false;
      }
      return lastMoveWasRealRef.current;
    },
    [],
  );

  const value = useMemo<GridPreviewContextValue>(
    () => ({
      activePreviewId,
      isPreviewMuted,
      startPreview,
      stopPreview,
      togglePreviewMute,
      hasRealMouseMove,
    }),
    [
      activePreviewId,
      isPreviewMuted,
      startPreview,
      stopPreview,
      togglePreviewMute,
      hasRealMouseMove,
    ],
  );

  return (
    <GridPreviewContext.Provider value={value}>
      {children}
    </GridPreviewContext.Provider>
  );
}

export function useGridPreview(): GridPreviewContextValue {
  const ctx = useContext(GridPreviewContext);
  if (!ctx) {
    throw new Error('useGridPreview must be used within a GridPreviewProvider');
  }
  return ctx;
}
