/**
 * Changes that are on screen but not yet saved.
 *
 * A change is shown the moment it is made and sent afterwards. It is held here, outside any
 * view, as a PATCH: a view draws what the server last said with the pending patches applied
 * over it. So a re-read that lands mid-save (a live push, a navigation) cannot undo what the
 * person just did, and a view mounted while a save is still under way shows it too. A save that
 * fails drops its patch — the row goes back by itself — and stays here, in words, until it is
 * tried again or dismissed.
 *
 * Writes that share a key run one at a time, in the order made, so two quick changes to one
 * thing cannot arrive the wrong way round.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { ApiError, currentSite } from './api';

export type WriteDomain = 'drive' | 'schedule';

export interface PendingWrite<P = unknown> {
  readonly id: number;
  readonly domain: WriteDomain;
  /** The space it was made in; a write is only ever shown there. */
  readonly site: string | null;
  /** What is being saved, in words: `Rename “a” to “b”`. */
  readonly label: string;
  readonly patch: P;
  readonly status: 'saving' | 'failed';
  /** Why it was not saved. */
  readonly error?: string;
  /** Worth sending again as it was. A refusal would only be refused again. */
  readonly retryable?: boolean;
}

export type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

export interface WriteSpec<P> {
  domain: WriteDomain;
  label: string;
  /** One key per thing changed; writes sharing it are sent in order. */
  key: string;
  patch: P;
  run: (site: string | null) => Promise<unknown>;
  explain?: (error: unknown) => string;
}

type Listener = (write: PendingWrite, outcome: Outcome) => void;

let writes: readonly PendingWrite[] = [];
let nextId = 0;
let savedCount = 0;
const subscribers = new Set<() => void>();
const listeners = new Map<WriteDomain, Set<Listener>>();
const chains = new Map<string, Promise<unknown>>();
const retries = new Map<number, () => void>();
const resets = new Set<() => void>();
/** What a domain remembers beside the queue is forgotten with it. */
export const onReset = (forget: () => void): void => { resets.add(forget); };

const publish = (next: readonly PendingWrite[]) => { writes = next; for (const notify of subscribers) notify(); };
const subscribe = (notify: () => void) => { subscribers.add(notify); return () => { subscribers.delete(notify); }; };
const snapshot = () => writes;

/** A refusal is an answer; a lost connection or a failing server may go better next time. */
function worthRetrying(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  return error.status >= 500 || error.status === 429;
}

export function explainWrite(error: unknown): string {
  if (error instanceof TypeError) return 'Connection lost. Try again when you are back online.';
  if (error instanceof ApiError && error.status === 401) return 'Your session expired. Sign in again.';
  return error instanceof Error ? error.message : String(error);
}

/** Show a change now and save it behind. Resolves once the server has answered either way. */
export function write<P>(spec: WriteSpec<P>, site: string | null = currentSite()): Promise<Outcome> {
  const id = ++nextId;
  const entry: PendingWrite<P> = { id, domain: spec.domain, site, label: spec.label, patch: spec.patch, status: 'saving' };
  const key = `${site ?? ''}\n${spec.key}`;
  const ahead = chains.get(key);
  // Sent at once when nothing is queued ahead of it, so a single change costs no extra turn.
  const sent = ahead ? ahead.then(() => spec.run(site)) : (async () => spec.run(site))();
  // Settles either way: a failure must not hold back the changes behind it.
  const tail: Promise<unknown> = sent.then(() => {}, () => {});
  chains.set(key, tail);
  retries.set(id, () => { void write(spec, site); });
  publish([...writes, entry]);

  const settle = (outcome: Outcome) => {
    if (chains.get(key) === tail) chains.delete(key);
    if (!writes.some(w => w.id === id)) return outcome;
    // The view folds the answer into its own data BEFORE the patch goes, in the same turn, so
    // there is no frame between the two where the old value shows again.
    for (const listener of listeners.get(spec.domain) ?? []) listener(entry, outcome);
    if (outcome.ok) {
      retries.delete(id);
      savedCount++;
      publish(writes.filter(w => w.id !== id));
    } else {
      const error = (spec.explain ?? explainWrite)(outcome.error);
      publish(writes.map(w => (w.id === id ? { ...w, status: 'failed' as const, error, retryable: worthRetrying(outcome.error) } : w)));
    }
    return outcome;
  };
  return sent.then(value => settle({ ok: true, value }), (error: unknown) => settle({ ok: false, error }));
}

export function dismissWrite(id: number): void {
  retries.delete(id);
  publish(writes.filter(w => w.id !== id));
}

export function retryWrite(id: number): void {
  const again = retries.get(id);
  if (!again) return;
  dismissWrite(id);
  again();
}

/** For tests: forget everything, including writes still on the wire. */
export function resetWrites(): void {
  chains.clear();
  retries.clear();
  savedCount = 0;
  for (const forget of resets) forget();
  publish([]);
}

/** Every write of the space on screen, saving and failed. */
export function useWrites(): readonly PendingWrite[] {
  const all = useSyncExternalStore(subscribe, snapshot);
  const site = currentSite();
  return useMemo(() => all.filter(w => w.site === site), [all, site]);
}

/** How many writes have been saved since the page loaded; the indicator's "Saved". */
export const useSavedCount = (): number => useSyncExternalStore(subscribe, () => savedCount);

/**
 * The patches to draw over one domain's data. The array keeps its identity until the set of
 * pending writes changes, so a list derived from it is not rebuilt on every render.
 */
export function usePatches<P>(domain: WriteDomain): readonly P[] {
  const mine = useWrites().filter(w => w.domain === domain && w.status === 'saving');
  const ids = mine.map(w => w.id).join(',');
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `ids` names exactly what `mine` holds
  return useMemo(() => mine.map(w => w.patch as P), [ids]);
}

/**
 * Hear how every write ended, whichever space it was made in and whether or not a view is open:
 * for what is kept beside the views. Heard in the order registered.
 */
export function onSettled(domain: WriteDomain, listener: Listener): () => void {
  const set = listeners.get(domain) ?? new Set<Listener>();
  listeners.set(domain, set.add(listener));
  return () => { set.delete(listener); };
}

/** Hear how each write of this space ended: re-read the view after it. */
export function useSettled<P>(domain: WriteDomain, listener: (patch: P, outcome: Outcome) => void): void {
  const latest = useRef(listener);
  useLayoutEffect(() => { latest.current = listener; });
  useEffect(() => {
    return onSettled(domain, (entry, outcome) => { if (entry.site === currentSite()) latest.current(entry.patch as P, outcome); });
  }, [domain]);
}

/** An id for a row that exists on screen only, until the server names it. */
export const placeholderId = (): string => `pending:${++nextId}`;
export const isPlaceholder = (id: string): boolean => id.startsWith('pending:');
