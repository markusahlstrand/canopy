import { useEffect } from 'react';
import type { Space } from '../data';

/**
 * The documents this person opened here, newest first. Kept in this browser, per person. Only which
 * document and when: its name is read again from the space, so nothing is shown that may no longer be read.
 */
export type Opened = { space: string; fileId: string; at: number };
const KEEP = 12;
const keyFor = (viewer: string) => JSON.stringify(['canopy.v2.opened', viewer]);

export function readOpened(viewer?: string): Opened[] {
  if (!viewer) return [];
  try {
    const list: unknown = JSON.parse(localStorage.getItem(keyFor(viewer)) ?? '[]');
    if (!Array.isArray(list)) return [];
    return list.filter(
      (o): o is Opened => typeof o?.space === 'string' && typeof o.fileId === 'string' && Number.isFinite(o.at),
    );
  } catch {
    return [];
  }
}
export function noteOpened(viewer: string | undefined, space: string, fileId: string, at = Date.now()) {
  if (!viewer) return;
  const rest = readOpened(viewer).filter((o) => o.space !== space || o.fileId !== fileId);
  try {
    localStorage.setItem(keyFor(viewer), JSON.stringify([{ space, fileId, at }, ...rest].slice(0, KEEP)));
  } catch {
    /* storage unavailable: nothing to pick up again */
  }
}
/** Remembers the document once it is on screen. One that could not be read was not opened. */
export function useNoteOpened(space: Space, fileId: string | undefined) {
  useEffect(() => {
    if (fileId) noteOpened(space.viewer, space.site.slug, fileId);
  }, [space, fileId]);
}
