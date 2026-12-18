import { Folder, Heart, Home, User } from 'lucide-react';
import type { NavTab } from '../types/mosaic';
import styles from './BottomNav.module.css';

export interface BottomNavProps {
  activeTab: NavTab;
  isAccountOpen: boolean;
  likedCount: number;
  hasFolder: boolean;
  onSelectTab: (tab: NavTab) => void;
  onOpenAccount: () => void;
}

export function BottomNav({
  activeTab,
  isAccountOpen,
  likedCount,
  hasFolder,
  onSelectTab,
  onOpenAccount,
}: BottomNavProps) {
  const items: {
    key: 'home' | 'liked' | 'folders' | 'account';
    label: string;
    ariaLabel: string;
    icon: typeof Home;
    active: boolean;
    onClick: () => void;
  }[] = [
    {
      key: 'home',
      label: 'Home',
      ariaLabel: 'Home',
      icon: Home,
      active: !isAccountOpen && activeTab === 'home',
      onClick: () => onSelectTab('home'),
    },
    {
      key: 'liked',
      label: 'Likes',
      ariaLabel: likedCount > 0 ? `Likes (${likedCount})` : 'Likes',
      icon: Heart,
      active: !isAccountOpen && activeTab === 'liked',
      onClick: () => onSelectTab('liked'),
    },
    {
      key: 'folders',
      label: 'Folders',
      ariaLabel: hasFolder ? 'Folders' : 'Folders (no folder selected)',
      icon: Folder,
      active: !isAccountOpen && activeTab === 'folders',
      onClick: () => onSelectTab('folders'),
    },
    {
      key: 'account',
      label: 'Account',
      ariaLabel: 'Account and settings',
      icon: User,
      active: isAccountOpen || activeTab === 'settings',
      onClick: onOpenAccount,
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
              onClick={item.onClick}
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
