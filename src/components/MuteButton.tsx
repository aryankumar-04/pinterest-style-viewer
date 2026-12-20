import { Volume2, VolumeX } from 'lucide-react';
import styles from './MuteButton.module.css';

export interface MuteButtonProps {
  isMuted: boolean;
  onToggle: (event: React.MouseEvent<HTMLButtonElement>) => void;
  className?: string;
}

export function MuteButton({ isMuted, onToggle, className }: MuteButtonProps) {
  return (
    <button
      type="button"
      className={`${styles.button} ${className ?? ''}`}
      onClick={onToggle}
      aria-label={isMuted ? 'Unmute video' : 'Mute video'}
      aria-pressed={isMuted}
      title={isMuted ? 'Unmute' : 'Mute'}
    >
      {isMuted ? (
        <VolumeX size={20} strokeWidth={2.2} aria-hidden="true" />
      ) : (
        <Volume2 size={20} strokeWidth={2.2} aria-hidden="true" />
      )}
    </button>
  );
}

export default MuteButton;
