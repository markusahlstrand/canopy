import { useSyncExternalStore } from 'react';

/**
 * Places in the frame that a section fills: `page-heading` and `page-actions` are in the top bar
 * from 941px and above the page below that, so where they are changes while the section stays.
 */
type Slot = 'page-heading' | 'page-actions';
const places = new Map<Slot, HTMLElement>();
const listeners = new Set<() => void>();
const subscribe = (notify: () => void) => {
  listeners.add(notify);
  return () => void listeners.delete(notify);
};
const refs = new Map<Slot, (el: HTMLElement | null) => (() => void) | void>();
/** The ref of the element that is this place. */
export function slotRef(name: Slot) {
  let ref = refs.get(name);
  if (!ref) {
    ref = (el) => {
      if (!el) return;
      places.set(name, el);
      listeners.forEach((notify) => notify());
      return () => {
        // The one that took over may be here already.
        if (places.get(name) === el) places.delete(name);
        listeners.forEach((notify) => notify());
      };
    };
    refs.set(name, ref);
  }
  return ref;
}
export const useSlot = (name: Slot) => useSyncExternalStore(subscribe, () => places.get(name) ?? null);
