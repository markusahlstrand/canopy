import { createContext, useContext, useEffect, useMemo, useRef } from 'react';
import { connect, type ReadOf } from '@substrat-run/app-client';
import { ApiError, createClient, reads, type DriveClient } from './api.generated';
import type { Site } from '../api';
import { forget, record } from './activity/log';
import { cached, isTree } from './tree';
import { clearTree, followTree, forgetFolder, forgetSpace, onTree, treeCursor } from '../tree-store';
export { reads };

// `name` is the signed-in person's display name, for greetings only. `current` is the space the address of Canopy leads to, whatever the sidebar shows.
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
  remove: (slug: string) => Promise<void>;
  /** A space that was just made: it joins this page and every other tab, and is not hidden by a filter. */
  add: (site: Site) => void;
}>({ change: () => {}, remove: async () => {}, add: () => {} });

export type Change = {
  key: string;
  id: string;
  title: string;
  error?: string;
  refusal?: number;
  /** A refusal is shown as the server worded it, a conflict included. */
  says?: boolean;
  /** What is said when what it needs is no longer there (a 404), instead of the server's own words. */
  missing?: string;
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
  /**
   * From this browser's copy, while the space is still answering: for looking at, not for acting on.
   * The value is the space's `losses` when it was read. Once that has moved on it is not shown.
   */
  cached?: number;
  error?: string;
};

/** What changed since the copy was last followed, asked while the page was still finding out who is signed in. */
let early: { slug: string; after: string; answer: ReturnType<DriveClient['changes']> } | undefined;
/** Ask that for the space the address names. The answer says who it was for, so nothing is taken on trust. */
export async function askEarly(slug: string) {
  const after = await treeCursor(slug);
  if (!after) return;
  const answer = clientOf(slug).changes({ limit: 100, after });
  answer.catch(() => {});
  early = { slug, after, answer };
}
function clientOf(slug: string, key?: string) {
  const headers: Record<string, string> = { 'x-site': slug };
  if (key) headers['Idempotency-Key'] = key;
  return createClient({ headers: () => headers });
}

export class Space {
  private connection;
  private saves = 0;
  private version = 0;
  private listeners = new Set<() => void>();
  private queues = new Map<string, { pending: ReadonlyMap<string, Change>; quiet?: boolean; inFlight?: () => Iterable<Change> }>();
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
  /** Everything asked of this space that is on its way or was refused, whichever part asked. */
  get changes(): Change[] {
    return [...this.queues.values()].flatMap((q) => [...q.pending.values(), ...(q.inFlight?.() ?? [])]);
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
  queue<Q extends { pending: ReadonlyMap<string, Change>; quiet?: boolean; inFlight?: () => Iterable<Change> }>(name: string, make: () => Q): Q {
    if (!this.queues.has(name)) this.queues.set(name, make());
    return this.queues.get(name) as Q;
  }
  get saveVersion() {
    return this.saves;
  }
  saved() {
    this.saves++;
    void this.follow();
  }
  constructor(public site: Site) {
    // A browser socket cannot send the x-site header used by HTTP reads.
    this.connection = connect(this.client(), { signals: '/api/reads?site=' + encodeURIComponent(site.slug) });
    this.offTree = onTree((slug, lost) => {
      if (slug !== site.slug) return;
      if (lost) {
        this.losses++;
        // What was drawn from the copy is gone; let the space say for itself.
        this.refresh();
      } else this.redraw();
      this.emit();
    });
  }
  client(key?: string) {
    return clientOf(this.site.slug, key);
  }
  private offTree;
  /** How often this browser's copy of the space was taken away: access refused, signed out, or someone else signed in. */
  losses = 0;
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
  private followed = 0;
  private caught = 0;
  /** This browser's copy has not heard of everything saved here, so drawing it would take a save back. */
  get behind() {
    return this.saves !== this.caught;
  }
  private waiting = new Set<() => void>();
  /** Told when this browser's copy may have more to show than when it was last asked. */
  onCopy(fn: () => void) {
    this.waiting.add(fn);
    return () => void this.waiting.delete(fn);
  }
  private redraw = () => this.waiting.forEach((fn) => fn());
  /** Bring this browser's copy of the folders and files up to date, behind what is on screen. */
  follow = async () => {
    this.followed = Date.now();
    const saves = this.saves;
    const { slug } = this.site;
    const changes = async (after: string) => {
      const asked = early?.slug === slug ? early : undefined;
      if (asked) early = undefined;
      const first = asked?.after === after ? await asked.answer.catch(() => null) : null;
      return first ?? this.client().changes({ limit: 100, after });
    };
    const tree = (after: string | null) => this.client().listTree(after ? { after } : {});
    if (!(await followTree(slug, { tree, changes }))) return;
    const { behind } = this;
    this.caught = Math.max(this.caught, saves);
    // A folder opened since the save was not drawn from the copy.
    if (behind && !this.behind) this.redraw();
  };
  private refused(status: number, query: ReadOf<unknown>) {
    // Refused something else, the person may still read the folders: the feed says.
    const gone = status === 401 ? clearTree() : !isTree(query) ? (status === 403 ? this.follow() : undefined)
      : status === 403 ? forgetSpace(this.site.slug)
      : query.operation === 'drive/get-folder' ? forgetFolder(this.site.slug, (query.input as { folderId: string }).folderId) : undefined;
    void gone?.catch(() => {});
  }

  // Only one read in flight per source. A save invalidates even a response
  // already on its way, including its token. So does losing the space: what was
  // asked before that may answer for a person who can no longer read it.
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
        const before = this.saves,
          { losses } = this;
        try {
          const result = await live.read({ pages, have: before === tokenForSave ? token : undefined });
          if (stopped) return;
          if (before !== this.saves || losses !== this.losses) {
            again = true;
            continue;
          }
          if (!result.same) {
            data = result.data as T;
            hasMore = result.hasMore;
            total = result.total;
            // Changed since it was last read here, or a while since anything was: not for every folder opened.
            if (isTree(query) && (token !== undefined || Date.now() - this.followed > 60_000)) void this.follow();
          }
          tokenForSave = before;
          token = result.token;
          land({ space: this, data, asOf: before, hasMore, total, loading: false });
        } catch (error) {
          if (stopped) return;
          const { status } = error as { status: number };
          const denied = [401, 403, 404, 410].includes(status);
          if (denied) {
            this.refused(status, query);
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
    this.offTree();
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
          const { data, asOf, hasMore, total, cached } = results[i]!;
          results[i] =
            result.error && !result.denied && result.data === undefined
              ? { ...result, data, asOf, hasMore, total, cached }
              : result;
        },
        pages,
      ),
    );
    let stopped = false;
    const draw = (i: number) => {
      const asked = results[i]!, { space } = asked, { losses } = space;
      if (!isTree(query) || !unlessLost(asked).loading || space.behind) return;
      void cached(space.site.slug, query, pages).then((copy) => {
        // Whatever the space has answered meanwhile, a refusal included, is newer.
        if (!copy || stopped || space.behind || results[i] !== asked || losses !== space.losses) return;
        results[i] = { space, ...copy, loading: false, cached: losses };
        space.emit();
      }, () => {});
    };
    results.forEach((_, i) => draw(i));
    // The space may only now have said that this person still reads it, or the copy have heard of a save.
    const off = isTree(query) ? results.map((r, i) => r.space.onCopy(() => draw(i))) : [];
    return () => {
      stopped = true;
      off.forEach((f) => f());
      stop.forEach((f) => f());
    };
  }, [results, active]);
  // What is being saved is drawn over each answer, once for as long as neither changes. Not over what
  // was lost: that has no data left to draw over.
  return results.map(unlessLost).map((result) => {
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
/**
 * Also where nobody is looking: a section kept behind another must not bring back what was lost.
 * That the space could not be read meanwhile still is so, and is still said.
 */
export const unlessLost = <T,>(result: Result<T>): Result<T> => {
  const { space, cached, error, asOf } = result;
  return cached === undefined || cached === space.losses ? result : { space, error, asOf, loading: !error };
};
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

/** How long a refused change waits to learn whether it may be said with its name; after that it is said without. */
const SEEN_WITHIN_MS = 5_000;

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
  /**
   * A change that was not made, said without what it names, for a queue that has to until it knows the
   * person may still read what it was about (`stillSeen`). Undefined: it is said as it is.
   */
  protected unnamed(_failed: C, _status: number): C | undefined {
    return undefined;
  }
  /** Whether what a change was about can still be read, so it may be said with its name. */
  async stillSeen(_failed: C): Promise<boolean> {
    return true;
  }
  send = async (change: C) => {
    const { id } = change;
    if (change.refusal || (this.pending.has(id) && !this.pending.get(id)?.error)) return;
    this.pending.set(id, { ...change, error: undefined });
    forget(this.space, change);
    this.space.emit();
    try {
      await this.execute(this.space.client(change.key), change);
      this.space.saved();
      this.pending.delete(id);
      record(this.space, change, 'done');
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0;
      const refusal = status >= 400 && status < 500 && ![401, 408, 425, 429].includes(status) ? status : undefined;
      const retryMessage = status === 401 ? 'Sign in again, then retry.' : 'Save failed';
      const failed = {
        ...change,
        refusal,
        error: !refusal
          ? retryMessage
          : status === 404 && change.missing
            ? change.missing
            : status === 409
            ? change.says
              ? (error instanceof Error && error.message) || 'The server refused this change.'
              : 'Changed elsewhere. Discard and reopen to edit.'
            : (error instanceof Error && error.message) || 'The server refused this change.',
      };
      // Said at once, without names when it may be about what the person no longer sees; with them once
      // that is ruled out. Asked once, bounded, and only while this is still the change's state.
      const unnamed = this.unnamed(failed, status);
      this.pending.set(id, unnamed ?? failed);
      record(this.space, unnamed ?? failed, 'failed');
      if (unnamed) {
        this.space.emit();
        this.space.refresh();
        const seen = await Promise.race([this.stillSeen(failed).catch(() => false), new Promise<false>((done) => setTimeout(() => done(false), SEEN_WITHIN_MS))]);
        if (seen && this.pending.get(id) === unnamed) {
          this.pending.set(id, failed);
          record(this.space, failed, 'failed');
        }
      }
    } finally {
      this.space.emit();
      this.space.refresh();
    }
  };
}
