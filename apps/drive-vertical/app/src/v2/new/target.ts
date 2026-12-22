import { useSyncExternalStore } from 'react';

/** The folder on screen, as far as New is concerned. Each way in is there only where it can be used. */
export type Folder = {
  name: string;
  /** False until the space has said what may be done here. */
  ready: boolean;
  newFolder?: (trigger: HTMLElement | null) => void;
  /** Opens the file picker; it has to be called from the click itself. */
  upload?: () => void;
  /** Files already chosen, such as a photo just taken. */
  send?: (files: File[]) => void;
};
let folder: Folder | null = null;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((notify) => notify());
export function showFolder(next: Folder) {
  folder = next;
  changed();
  return () => {
    if (folder !== next) return;
    folder = null;
    changed();
  };
}
export const useFolder = () =>
  useSyncExternalStore(
    (notify) => {
      listeners.add(notify);
      return () => void listeners.delete(notify);
    },
    () => folder,
  );

/** What was asked for before its space was open. The folder view takes it once it knows what may be done there. */
export type Asked = { space: string } & ({ files: File[] } | { folder: true });
let asked: Asked | null = null;
export const ask = (what: Asked) => void (asked = what);
export function takeAsked<T>(space: string, of: (what: Asked) => T | undefined): T | undefined {
  if (asked?.space !== space) return undefined;
  const mine = of(asked);
  if (mine !== undefined) asked = null;
  return mine;
}
