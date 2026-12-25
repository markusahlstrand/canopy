/** Whether documents go by their better names or the ones they arrived with (`names.ts`). Kept in this browser. */
import { useSyncExternalStore } from 'react';
import type { NameMode } from '../../names';

// The first version of Canopy kept it here, among other choices of its own.
const KEY = 'canopy.drive.view';
const stored = (): { names?: string } | null => {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? 'null');
  } catch {
    return null;
  }
};
let mode: NameMode = stored()?.names === 'original' ? 'original' : 'better';
const listeners = new Set<() => void>();

export function showNames(next: NameMode) {
  mode = next;
  try {
    if (next === 'original') localStorage.setItem(KEY, JSON.stringify({ names: next }));
    else localStorage.removeItem(KEY);
  } catch {
    // Then it lasts as long as the page.
  }
  listeners.forEach((tell) => tell());
}
export const useShownNames = () =>
  useSyncExternalStore(
    (tell) => {
      listeners.add(tell);
      return () => listeners.delete(tell);
    },
    () => mode,
  );
