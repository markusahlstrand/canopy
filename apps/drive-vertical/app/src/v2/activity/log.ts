import type { Change, Space } from '../data';

/**
 * What Canopy has been busy with, in the words a person would use: one line per thing, from wherever
 * it comes. Writes asked of a space are noted here as they end; background work and what a connected
 * space's source is doing are read from the spaces (see `useActivity`).
 */
export type Entry = {
  id: string;
  /** When it started working, or when it ended. Entries still working have none worth showing. */
  at: number;
  space: string;
  spaceName: string;
  kind: 'save' | 'upload' | 'ai' | 'source';
  title: string;
  detail?: string;
  state: 'working' | 'done' | 'failed';
};

/** Only the latest are kept, and only for as long as this page is open. */
export const KEEP = 60;
let log: Entry[] = [];
let version = 0;
const listeners = new Set<() => void>();
const emit = () => {
  version++;
  listeners.forEach((fn) => fn());
};

const VERBS: Record<string, string> = {
  'create-folder': 'Make folder',
  rename: 'Rename',
  move: 'Move',
  delete: 'Delete',
  upload: 'Upload',
};
/** What a change was, in a few words. Documents say what they did; the rest are saved by their title. */
export function describe(change: Change): string {
  const c = change as Change & { op?: string; name?: string };
  const verb = c.op && VERBS[c.op];
  // A document change that was refused without its name says only what it was (`UNNAMED`).
  return verb && c.name ? `${verb} “${c.name}”` : verb ? change.title : `Save “${change.title}”`;
}
const kindOf = (change: Change): Entry['kind'] => ((change as { op?: string }).op === 'upload' ? 'upload' : 'save');

/** When something was first seen in a state, kept so a line's time does not move each time the list is drawn. */
const stamps = new Map<string, number>();
export function stampOf(key: string, at = Date.now()): number {
  if (!stamps.has(key)) stamps.set(key, at);
  return stamps.get(key)!;
}

export function entryOf(space: Space, change: Change, state: Entry['state'], at = Date.now()): Entry {
  return {
    id: `${space.site.slug}:${change.id}`,
    at,
    space: space.site.slug,
    spaceName: space.site.name,
    kind: kindOf(change),
    title: describe(change),
    detail: state === 'failed' ? change.error : (change as Change & { note?: string }).note,
    state,
  };
}

/** A write ended: it went through, or was not made. Asking again replaces what was said before. */
export function record(space: Space, change: Change, state: 'done' | 'failed') {
  const entry = entryOf(space, change, state);
  stamps.delete('working:' + entry.id);
  if (state === 'failed') {
    stamps.delete('failed:' + entry.id);
    stampOf('failed:' + entry.id, entry.at);
  }
  log = [entry, ...log.filter((e) => e.id !== entry.id)].slice(0, KEEP);
  emit();
}
/** Clears the notes on a write that is being tried again. */
export function forget(space: Space, change: Change) {
  const id = `${space.site.slug}:${change.id}`;
  stamps.delete('failed:' + id);
  if (!log.some((e) => e.id === id)) return;
  log = log.filter((e) => e.id !== id);
  emit();
}
export const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
export const snapshot = () => version;
export const entries = () => log;
/** What a connected space's source is doing, as its documents last heard. Kept by space, so a space that says no more says nothing. */
let sources = new Map<string, { at: number; list: Entry[] }>();
/** The documents page asks every few seconds while something is sending; a list older than this is no longer being kept up to date. */
export const SOURCE_FRESH_MS = 20_000;
export function setSource(slug: string, list: Entry[]) {
  const before = sources.get(slug);
  // Told again unchanged: only the time moves, which needs no redraw.
  const same = before && JSON.stringify(before.list) === JSON.stringify(list);
  sources = new Map(sources).set(slug, { at: Date.now(), list });
  if (!same) emit();
}
/** What is still sending is left out once nobody has asked for a while (the page that asks was left); what failed stays. */
export const sourceEntries = (now = Date.now()) =>
  [...sources.values()].flatMap(({ at, list }) => list.filter((e) => e.state !== 'working' || now - at <= SOURCE_FRESH_MS));
/** For tests. */
export function clearLog() {
  log = [];
  stamps.clear();
  sources = new Map();
  emit();
}
