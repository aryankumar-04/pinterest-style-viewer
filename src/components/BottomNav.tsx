import { Folder, Heart, Home, Settings } from 'lucide-react';
import type { NavTab } from '../types/mosaic';
import styles from './BottomNav.module.css';

export interface BottomNavProps {
  activeTab: NavTab;
  likedCount: number;
  hasFolder: boolean;
  onSelectTab: (tab: NavTab) => void;
}

export function BottomNav({
  activeTab,
  likedCount,
  hasFolder,
  onSelectTab,
}: BottomNavProps) {
  const items: {
    key: NavTab;
    label: string;
    ariaLabel: string;
    icon: typeof Home;
    active: boolean;
  }[] = [
    {
      key: 'home',
      label: 'Home',
      ariaLabel: 'Home',
      icon: Home,
      active: activeTab === 'home',
    },
    {
      key: 'liked',
      label: 'Likes',
      ariaLabel: likedCount > 0 ? `Likes (${likedCount})` : 'Likes',
      icon: Heart,
      active: activeTab === 'liked',
    },
    {
      key: 'folders',
      label: 'Folders',
      ariaLabel: hasFolder ? 'Folders' : 'Folders (no folder selected)',
      icon: Folder,
      active: activeTab === 'folders',
    },
    {
      key: 'settings',
      label: 'Settings',
      ariaLabel: 'Settings',
      icon: Settings,
      active: activeTab === 'settings',
    },
  ];

  return (
    <nav className={styles.nav} aria-label="Mobile navigation">
      <div className={styles.pill}>
        {items.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.key}
              type="button"
              className={`${styles.button} ${item.active ? styles.active : ''}`}
              onClick={() => onSelectTab(item.key)}
              aria-label={item.ariaLabel}
              aria-current={item.active ? 'page' : undefined}
            >
              <Icon size={20} strokeWidth={2} aria-hidden="true" />
            </button>
          );
        })}
      </div>
    </nav>
  );
}
