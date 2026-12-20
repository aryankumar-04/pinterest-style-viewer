import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

const STORAGE_KEY = 'mosaic-video-muted';

export interface VideoMuteContextValue {
  isMuted: boolean;
  setMuted: (muted: boolean) => void;
  toggleMuted: () => void;
}

const VideoMuteContext = createContext<VideoMuteContextValue | null>(null);

function readInitialMuted(): boolean {
  if (typeof window === 'undefined') {
    return true;
  }
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === 'false') {
      return false;
    }
    if (stored === 'true') {
      return true;
    }
  } catch {
    // Ignore storage access errors
  }
  return true;
}

function persistMuted(muted: boolean): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.localStorage.setItem(STORAGE_KEY, String(muted));
  } catch {
    // Ignore storage access errors
  }
}

export function VideoMuteProvider({ children }: { children: ReactNode }) {
  const [isMuted, setIsMutedState] = useState<boolean>(readInitialMuted);

  const setMuted = useCallback((muted: boolean) => {
    setIsMutedState(muted);
    persistMuted(muted);
  }, []);

  const toggleMuted = useCallback(() => {
    setIsMutedState((prev) => {
      const next = !prev;
      persistMuted(next);
      return next;
    });
  }, []);

  const value = useMemo(
    () => ({ isMuted, setMuted, toggleMuted }),
    [isMuted, setMuted, toggleMuted],
  );

  return (
    <VideoMuteContext.Provider value={value}>
      {children}
    </VideoMuteContext.Provider>
  );
}

export function useVideoMute(): VideoMuteContextValue {
  const ctx = useContext(VideoMuteContext);
  if (!ctx) {
    throw new Error('useVideoMute must be used within a VideoMuteProvider');
  }
  return ctx;
}
