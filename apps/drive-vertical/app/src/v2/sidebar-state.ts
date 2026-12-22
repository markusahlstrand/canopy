import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { apple } from './palette/search-button';
import { togglesSidebar } from './palette/shortcut';

/** Whether the sidebar is a rail, kept on this device: what is comfortable on one screen is not on another. */
const KEY = 'canopy.v2.sidebar-collapsed';

/** Kept when storage is blocked, so a choice lasts until the page is closed, through the frame that replaces the first one. */
let memory: boolean | null = null;

export function readCollapsed(): boolean {
  if (memory !== null) return memory;
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

const WIDE = '(min-width: 941px)';
const onWide = (notify: () => void) => {
  const query = matchMedia(WIDE);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
};

/** Whether there is a sidebar beside the page, and a heading in the top bar. */
export const useWide = () => useSyncExternalStore(onWide, () => matchMedia(WIDE).matches);

/** The sidebar's state and the key that flips it, across tabs. Below 941px the drawer ignores it. */
export function useSidebar() {
  const [collapsed, set] = useState(readCollapsed);
  const toggle = useCallback(() => {
    set((was) => {
      memory = !was;
      try {
        localStorage.setItem(KEY, was ? '0' : '1');
      } catch {
        // Not kept: it lasts until the page is closed.
      }
      return !was;
    });
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!togglesSidebar(e, apple, e.composedPath())) return;
      // Firefox opens its bookmarks with it otherwise.
      e.preventDefault();
      toggle();
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === KEY) set(e.newValue === '1');
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('storage', onStorage);
    };
  }, [toggle]);
  const wide = useWide();
  /** `rail`: it is drawn as a rail now, which is only so where there is a sidebar (not on a phone's drawer). */
  return { collapsed, rail: collapsed && wide, toggle };
}
