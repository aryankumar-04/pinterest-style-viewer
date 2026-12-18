import { Folder, Heart, Home, Settings } from 'lucide-react';
import type { NavTab } from '../types/mosaic';
import styles from './LeftRail.module.css';

export interface LeftRailProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  hasFolder: boolean;
  likedCount: number;
}

interface NavItemConfig {
  id: NavTab;
  label: string;
  icon: typeof Home;
}

const NAV_ITEMS: NavItemConfig[] = [
  { id: 'home', label: 'Home', icon: Home },
  { id: 'liked', label: 'Liked', icon: Heart },
  { id: 'folders', label: 'Folders', icon: Folder },
  { id: 'settings', label: 'Settings', icon: Settings },
];

export function LeftRail({
  activeTab,
  onSelectTab,
  hasFolder,
  likedCount,
}: LeftRailProps) {
  const getAriaLabel = (item: NavItemConfig): string => {
    if (item.id === 'liked' && likedCount > 0) {
      return `Liked (${likedCount})`;
    }
    if (item.id === 'folders' && !hasFolder) {
      return 'Folders (no folder selected)';
    }
    return item.label;
  };

  return (
    <aside className={styles.rail} aria-label="Sidebar">
      <button
        type="button"
        className={styles.brandButton}
        onClick={() => onSelectTab('home')}
        aria-label="Mosaic Home"
      >
        <svg
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="currentColor"
          aria-hidden="true"
        >
          <rect x="2" y="2" width="9" height="11" rx="2.5" />
          <rect x="13" y="2" width="9" height="7" rx="2.5" />
          <rect x="2" y="15" width="9" height="7" rx="2.5" />
          <rect x="13" y="11" width="9" height="11" rx="2.5" />
        </svg>
        <span className={styles.tooltip} aria-hidden="true">
          Mosaic
        </span>
      </button>

      <nav className={styles.nav} aria-label="Primary navigation">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive = activeTab === item.id;
          const isSettings = item.id === 'settings';

          return (
            <button
              key={item.id}
              type="button"
              className={`${styles.navButton} ${isActive ? styles.active : ''} ${
                isSettings ? styles.settingsButton : ''
              }`}
              onClick={() => onSelectTab(item.id)}
              aria-label={getAriaLabel(item)}
              aria-current={isActive ? 'page' : undefined}
            >
              <Icon size={22} strokeWidth={2} aria-hidden="true" />
              <span className={styles.tooltip} aria-hidden="true">
                {item.label}
              </span>
            </button>
          );
        })}
      </nav>
    </aside>
  );
}
