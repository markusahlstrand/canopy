import { useSyncExternalStore } from 'react';

/** Below this width there is no room beside the list, and the panel covers the screen instead. */
const NARROW = '(max-width: 1099px)';
const watch = (notify: () => void) => {
  const query = matchMedia(NARROW);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
};
export const useNarrow = () => useSyncExternalStore(watch, () => matchMedia(NARROW).matches);
