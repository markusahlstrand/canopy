import { createContext, useContext, useEffect, useMemo, useRef } from 'react';
import { connect, type ReadOf } from '@substrat-run/app-client';
import { ApiError, createClient, reads, type DriveClient } from './api.generated';
import type { Site } from '../api';
export { reads };

// `name` is the signed-in person's display name, for greetings only. `current` is the space v1 has open, whatever the sidebar shows.
// `filter` is that choice (All, Personal or Work), for saying why a list is empty.
export type SectionProps = { visible: Space[]; filter?: string; day: string; name?: string; email?: string; current?: Space };
export const Active = createContext(true);
export const useActive = () => useContext(Active);
/** Every space the person can read, whatever the sidebar shows. For looking something up, not for listing. */
export const AllSpaces = createContext<Space[]>([]);

/** What changes the list of spaces itself, for every section at once. */
export const SpaceList = createContext<{
  /** A new name, icon or color, shown everywhere at once. */
  change: (space: Space, patch: Partial<Site>) => void;
  /** The space was deleted: it leaves this page and every other tab. */
  remove: (slug: string, principal?: string) => Promise<void>;
}>({ change: () => {}, remove: async () => {} });

export type Change = {
  key: string;
  id: string;
  title: string;
  error?: string;
  refusal?: number;
  /** A refusal is shown as the server worded it, a conflict included. */
  says?: boolean;
};
/** Something drawn over what a read answered: what is being saved, as if it had been. Returns `data` itself when nothing applies. */
export type Layer = {
  /** Changes whenever what the layer draws does. */
  signature(): string;
  apply(query: ReadOf<unknown>, data: unknown, asOf: number | undefined): unknown;
};
/** What a read answers when the person may not make it, rather than that it went wrong. */
export const REFUSED = 'Access refused';
export type Result<T> = {
  space: Space;
  data?: T;
  denied?: boolean;
  asOf?: number;
  hasMore?: boolean;
  total?: number;
  loading: boolean;
  error?: string;
};

export class Space {
  private connection;
  private saves = 0;
  private version = 0;
  private listeners = new Set<() => void>();
  private queues = new Map<string, { pending: ReadonlyMap<string, Change>; quiet?: boolean }>();
  private layers: Layer[] = [];
  viewer?: string;
  /** Its file source needs a person to sign in again, as last read by any section. */
  needsSignIn = false;
  get unsaved() {
    return [...this.queues.values()].some((q) => q.pending.size);
  }
  /** Leaving would lose something, or something needs a person: a change that failed always does, one that is on its way only when its queue is not quiet. */
  get lingering() {
    return [...this.queues.values()].some((q) => (q.quiet ? [...q.pending.values()].some((c) => c.error) : q.pending.size));
  }
  draw(layer: Layer) {
    this.layers.push(layer);
  }
  /** What the reads answered, with what is being saved drawn over it. */
  drawn<T>(query: ReadOf<T>, data: T, asOf?: number): T {
    return this.layers.reduce((now, layer) => layer.apply(query as ReadOf<unknown>, now, asOf) as T, data);
  }
  layerSignature() {
    return this.layers.map((layer) => layer.signature()).join('|');
  }
  queue<Q extends { pending: ReadonlyMap<string, Change>; quiet?: boolean }>(name: string, make: () => Q): Q {
    if (!this.queues.has(name)) this.queues.set(name, make());
    return this.queues.get(name) as Q;
  }
  get saveVersion() {
    return this.saves;
  }
  saved() {
    this.saves++;
  }
  constructor(public site: Site) {
    // A browser socket cannot send the x-site header used by HTTP reads.
    this.connection = connect(this.client(), { signals: '/api/reads?site=' + encodeURIComponent(site.slug) });
  }
  client(key?: string) {
    const headers: Record<string, string> = { 'x-site': this.site.slug };
    if (key) headers['Idempotency-Key'] = key;
    return createClient({ headers: () => headers });
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  revision = () => this.version;
  emit() {
    this.version++;
    this.listeners.forEach((fn) => fn());
  }
  refresh = () => this.connection.stale();

  // Only one read in flight per source. A save invalidates even a response
  // already on its way, including its token.
  watch<T>(query: ReadOf<T>, land: (value: Result<T>) => void, pages = 1) {
    let data: T | undefined;
    let hasMore = false,
      total: number | undefined;
    const live = this.connection.live(query);
    let busy = false,
      again = false,
      stopped = false,
      tokenForSave = 0,
      token: string | undefined;
    const ask = async () => {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      do {
        again = false;
        const before = this.saves;
        try {
          const result = await live.read({ pages, have: before === tokenForSave ? token : undefined });
          if (stopped) return;
          if (before !== this.saves) {
            again = true;
            continue;
          }
          if (!result.same) {
            data = result.data as T;
            hasMore = result.hasMore;
            total = result.total;
          }
          tokenForSave = before;
          token = result.token;
          land({ space: this, data, asOf: before, hasMore, total, loading: false });
        } catch (error) {
          if (stopped) return;
          const { status } = error as { status: number };
          const denied = [401, 403, 404, 410].includes(status);
          if (denied) {
            token = undefined;
            data = undefined;
          }
          land({
            space: this,
            data,
            denied,
            asOf: tokenForSave,
            loading: false,
            error:
              status === 401
                ? 'Sign in again in another tab, then refresh.'
                : denied
                  ? REFUSED
                  : 'Could not refresh',
          });
        }
        this.emit();
      } while (again && !stopped);
      busy = false;
    };
    const off = live.onStale(ask);
    void ask();
    return () => {
      stopped = true;
      off();
    };
  }
  close() {
    this.connection.close();
  }
}

// Queries are generated serializable descriptors. Keep the subscription when a
// component constructs an equivalent descriptor or visible array on render.
export function useReads<T>(spaces: Space[], query: ReadOf<T>, pages = 1) {
  const active = useActive();
  const asked = JSON.stringify([query, pages]);
  const key = JSON.stringify([spaces.map((s) => s.site.slug), asked]);
  const shown = useRef(new WeakMap<Result<T>, { signature: string; out: Result<T> }>());
  // Showing more or fewer spaces asks the same of the ones that stay, so their answers stay too.
  const last = useRef<{ asked: string; results: Result<T>[] }>(undefined);
  const results = useMemo<Result<T>[]>(() => {
    const kept = last.current?.asked === asked ? last.current.results : [];
    return spaces.map((space) => kept.find((r) => r.space === space) ?? { space, loading: true });
  }, [key]);
  last.current = { asked, results };
  useEffect(() => {
    if (!active) return;
    const stop = results.map((r, i) =>
      r.space.watch(
        query,
        (result) => {
          // A page shown again watches anew, with no answer of its own to fall back on. One that then
          // fails leaves what was read before on screen, beside the error. A refusal does not.
          const { data, asOf, hasMore, total } = results[i]!;
          results[i] =
            result.error && !result.denied && result.data === undefined
              ? { ...result, data, asOf, hasMore, total }
              : result;
        },
        pages,
      ),
    );
    return () => stop.forEach((f) => f());
  }, [results, active]);
  // What is being saved is drawn over each answer, once for as long as neither changes.
  return results.map((result) => {
    if (result.data === undefined) return result;
    const signature = result.space.layerSignature?.() ?? '';
    const hit = shown.current.get(result);
    if (hit?.signature === signature) return hit.out;
    const data = result.space.drawn?.(query, result.data, result.asOf) ?? result.data;
    const out = data === result.data ? result : { ...result, data };
    shown.current.set(result, { signature, out });
    return out;
  });
}
export function useRead<T>(space: Space, query: ReadOf<T>, pages = 1) {
  return useReads([space], query, pages)[0]!;
}

/** Each space's file source. Whoever reads it also keeps the sign beside Connections up to date. */
export function useSources(spaces: Space[]) {
  const active = useActive();
  const rows = useReads(spaces, reads.getSource());
  useEffect(() => {
    // A section kept behind another holds an older answer, which must not win over the one on screen.
    if (!active) return;
    for (const { space, data, denied } of rows) {
      const needs = !!(data?.source && data.signIn);
      if ((!data && !denied) || space.needsSignIn === needs) continue;
      space.needsSignIn = needs;
      space.emit();
    }
  });
  return rows;
}

export class Queue<C extends Change> {
  readonly pending = new Map<string, C>();
  constructor(
    readonly space: Space,
    private execute: (api: DriveClient, change: C) => Promise<void>,
  ) {}
  get site() {
    return this.space.site;
  }
  get optimistic() {
    return [...this.pending.values()].filter((change) => !change.error);
  }
  discard(id: string) {
    this.pending.delete(id);
    this.space.emit();
  }
  send = async (change: C) => {
    const { id } = change;
    if (change.refusal || (this.pending.has(id) && !this.pending.get(id)?.error)) return;
    this.pending.set(id, { ...change, error: undefined });
    this.space.emit();
    try {
      await this.execute(this.space.client(change.key), change);
      this.space.saved();
      this.pending.delete(id);
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0;
      const refusal = status >= 400 && status < 500 && ![401, 408, 425, 429].includes(status) ? status : undefined;
      const retryMessage = status === 401 ? 'Sign in again, then retry.' : 'Save failed';
      this.pending.set(id, {
        ...change,
        refusal,
        error: !refusal
          ? retryMessage
          : status === 409
            ? change.says
              ? (error instanceof Error && error.message) || 'The server refused this change.'
              : 'Changed elsewhere. Discard and reopen to edit.'
            : (error instanceof Error && error.message) || 'The server refused this change.',
      });
    } finally {
      this.space.emit();
      this.space.refresh();
    }
  };
}
