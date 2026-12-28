/**
 * The folders and files of every space the signed-in person reads, as names and dates only, so v2's
 * Documents can draw a folder while the server is still answering. Never file contents, never a write.
 *
 * A space is read whole, page by page (`GET /tree`), and then followed through its change feed from
 * where the first page stood (`GET /changes`). Nothing is used until both are done. When the feed can
 * no longer be followed from there, the rows go and the space is read whole again.
 *
 * What is kept is never shown on its own word. A space's rows can be read only on a page where the
 * server has answered for that space, for this person, within `FRESH`: both reads check that they
 * may read the space and say who they answered (`viewer`), and that must be who the rows are kept
 * for. Being signed in is not enough. The live read always follows, and always wins.
 *
 * One login's at a time. Rows are kept under the person's principal in the space, which names both.
 * Signing out, a refused session or another login removes everything; a space that refuses loses its
 * own rows; and every open tab stops showing them (`onTree`).
 */
import { openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction } from 'idb';
import { treeHolds } from '@canopy/scope-drive/spec/tree-holds';
import { forgetCached } from './forget-cached';
import type { DriveClient, File, Folder } from './v2/api.generated';

type Session = { key: 'session'; login: string; epoch: number; revoked: boolean; principals: Record<string, string> };
/**
 * How far a space has been read. No `cursor`: not begun. A `next`: the pages so far, staged. Not
 * `ready`: the pages are here, what changed meanwhile is not. `round` goes up when the rows are
 * dropped, so a page asked for before that is not added after it.
 */
type Progress = { principal: string; cursor: string | null; next: string | null; ready: boolean; round: number };
type Tree = Awaited<ReturnType<DriveClient['listTree']>>;
type Feed = Awaited<ReturnType<DriveClient['changes']>>;
/** The two reads, as the space's client makes them. */
export type TreeReads = { tree(after: string | null): Promise<Tree>; changes(after: string): Promise<Feed> };

interface TreeDb extends DBSchema {
  files: { key: [string, string]; value: File & { principal: string }; indexes: { 'by-folder': [string, string] } };
  folders: { key: [string, string]; value: Folder & { principal: string }; indexes: { 'by-parent': [string, string] } };
  progress: { key: string; value: Progress };
  session: { key: string; value: Session };
}
const ROOT = 'root';
const ROWS = ['files', 'folders', 'progress'] as const;
const ALL = [...ROWS, 'session'] as const;
type Tx<M extends IDBTransactionMode = 'readonly'> = IDBPTransaction<TreeDb, typeof ALL, M>;
let dbPromise: Promise<IDBPDatabase<TreeDb>> | undefined;
const db = () =>
  (dbPromise ??= openDB<TreeDb>('canopy-tree', 1, {
    upgrade(database) {
      database.createObjectStore('files', { keyPath: ['principal', 'id'] }).createIndex('by-folder', ['principal', 'folder_id']);
      database.createObjectStore('folders', { keyPath: ['principal', 'id'] }).createIndex('by-parent', ['principal', 'parent_id']);
      database.createObjectStore('progress', { keyPath: 'principal' });
      database.createObjectStore('session', { keyPath: 'key' });
    },
  }).catch((error: unknown) => {
    dbPromise = undefined;
    throw error;
  }));
const within = (principal: string) => IDBKeyRange.bound([principal], [principal, []]);

/** How long an answer vouches for the space. Every look at the feed renews it. */
export const FRESH = 5 * 60_000;
/** The stored session this tab reads and writes under; null until the server has said who is signed in. */
let epoch: number | null = null;
/** Spaces the server has answered for on this page, as whom, and when. Renewed in place: another entry means it was lost in between. */
const confirmed = new Map<string, { principal: string; at: number }>();
/** How often a space was refused, here or in another tab. An answer asked for before the latest is not used. */
const refusals = new Map<string, number>();

/** `lost`: stop showing what came from the copy. Otherwise there is something to show now. */
type Listener = (slug: string, lost: boolean) => void;
const listeners = new Set<Listener>();
export function onTree(listener: Listener): () => void {
  hear();
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
const tell = (slug: string, lost: boolean) => listeners.forEach((listener) => listener(slug, lost));
function lose(slug: string) {
  refusals.set(slug, (refusals.get(slug) ?? 0) + 1);
  // Only what could be shown is told of, so a refusal that repeats says nothing new.
  if (confirmed.delete(slug)) tell(slug, true);
}
/** Nothing on this page is vouched for any more: it ended here or in another tab, or was away. */
export const lapse = () => [...confirmed.keys()].forEach(lose);
function end() {
  epoch = null;
  following.clear();
  lapse();
}

let channel: BroadcastChannel | undefined;
/** Other tabs: a space lost, or (null) the session. */
function hear() {
  if (channel || typeof BroadcastChannel === 'undefined') return;
  channel = new BroadcastChannel('canopy-tree');
  // Where the tests run, an open channel would keep the process alive.
  (channel as { unref?: () => void }).unref?.();
  channel.onmessage = ({ data }: MessageEvent<string | null>) => (data === null ? end() : lose(data));
}
function announce(slug: string | null) {
  hear();
  channel?.postMessage(slug);
}

/** The server said who is signed in and which spaces they have: anything else that was kept goes. */
export async function openTree(login: string, slugs: string[]): Promise<void> {
  end();
  hear();
  const tx = (await db()).transaction(ALL, 'readwrite');
  const sessions = tx.objectStore('session');
  const before = await sessions.get('session');
  const same = !!before && !before.revoked && before.login === login;
  const principals: Record<string, string> = {};
  const gone: string[] = [];
  if (same) {
    for (const [slug, principal] of Object.entries(before.principals)) {
      if (slugs.includes(slug)) principals[slug] = principal;
      else gone.push(slug), await drop(tx, principal);
    }
  } else for (const name of ROWS) await tx.objectStore(name).clear();
  const at = same ? before.epoch : (before?.epoch ?? 0) + 1;
  await sessions.put({ key: 'session', login, epoch: at, revoked: false, principals });
  await tx.done;
  if (!same && before) announce(null);
  gone.forEach(announce);
  epoch = at;
}

/** Sign-out, or a session the server no longer takes. */
export async function clearTree(): Promise<void> {
  end();
  try {
    const tx = (await db()).transaction(ALL, 'readwrite');
    const sessions = tx.objectStore('session');
    const before = await sessions.get('session');
    await Promise.all([
      ...ROWS.map((name) => tx.objectStore(name).clear()),
      sessions.put({ key: 'session', login: '', epoch: (before?.epoch ?? 0) + 1, revoked: true, principals: {} }),
      tx.done,
    ]);
  } finally {
    // After the rows are gone, so a tab that looks again finds none. Also when they could not be removed.
    announce(null);
  }
}

async function drop(tx: Tx<'readwrite'>, principal: string) {
  const progress = tx.objectStore('progress');
  const round = ((await progress.get(principal))?.round ?? 0) + 1;
  await Promise.all([
    tx.objectStore('files').delete(within(principal)),
    tx.objectStore('folders').delete(within(principal)),
    progress.put({ principal, cursor: null, next: null, ready: false, round }),
  ]);
}

/** The server refused a space: what was kept of it goes, here and in other tabs. */
export async function forgetSpace(slug: string): Promise<void> {
  lose(slug);
  forgetCached();
  const under = epoch;
  if (under === null) return;
  let kept = true;
  try {
    const tx = (await db()).transaction(ALL, 'readwrite');
    const sessions = tx.objectStore('session');
    const session = await sessions.get('session');
    kept = !!session && session.epoch === under && !!session.principals[slug];
    if (kept) {
      const { [slug]: principal, ...principals } = session!.principals;
      await drop(tx, principal!);
      await sessions.put({ ...session!, principals });
    }
    await tx.done;
  } finally {
    if (kept) announce(slug);
  }
}

/** A folder the server says is not there. */
export async function forgetFolder(slug: string, id: string): Promise<void> {
  const mine = confirmed.get(slug);
  if (mine) await (await db()).delete('folders', [mine.principal, id]);
}

class SessionEnded extends Error {}
class Refused extends Error {}
type At = { principal: string | null; cursor: string | null; next: string | null; mark: string; refusals: number };
const atOf = (session: Session, slug: string, progress?: Progress): At => ({
  principal: session.principals[slug] ?? null,
  cursor: progress?.cursor ?? null,
  next: progress?.next ?? null,
  // The session and the round a page is asked for in: it is kept only while both still stand.
  mark: [session.epoch, progress?.round ?? 0].join(),
  refusals: refusals.get(slug) ?? 0,
});
async function look(tx: Tx | Tx<'readwrite'>, slug: string) {
  const session = await tx.objectStore('session').get('session');
  if (!session || session.revoked || session.epoch !== epoch) throw new SessionEnded();
  const principal = session.principals[slug];
  const progress = principal ? await tx.objectStore('progress').get(principal) : undefined;
  return { session, progress, at: atOf(session, slug, progress) };
}

/**
 * Keeps an answer, if it still belongs: same session, same round, and nobody read further meanwhile.
 * Rows and position land together or not at all. False when another tab is ahead: look again.
 */
async function keep(slug: string, asked: At, viewer: string, write: (tx: Tx<'readwrite'>, now: Progress) => Promise<Partial<Progress>>) {
  const tx = (await db()).transaction(ALL, 'readwrite');
  tx.done.catch(() => {});
  try {
    const { session, progress, at } = await look(tx, slug);
    const known = confirmed.get(slug);
    // This page has shown the space as someone else's: whoever is signed in now, it is not them.
    if (known && known.principal !== viewer) throw new Refused();
    if (at.principal !== viewer && at.principal !== null) {
      // Kept for who the person was here before. The answer was to their position, so it is not kept either.
      await drop(tx, at.principal);
      await tx.objectStore('session').put({ ...session, principals: { ...session.principals, [slug]: viewer } });
      await tx.done;
      return false;
    }
    if (at.mark !== asked.mark || at.refusals !== asked.refusals) throw new SessionEnded();
    if (at.principal !== asked.principal || at.cursor !== asked.cursor || at.next !== asked.next) return await tx.done, false;
    const now = progress ?? { principal: viewer, cursor: null, next: null, ready: false, round: 0 };
    if (!at.principal) await tx.objectStore('session').put({ ...session, principals: { ...session.principals, [slug]: viewer } });
    const change = await write(tx, now);
    // `write` may have dropped the rows, which counts the round.
    const round = (await tx.objectStore('progress').get(viewer))?.round ?? now.round;
    await tx.objectStore('progress').put({ ...now, ...change, round });
    await tx.done;
    return true;
  } catch (error) {
    try { tx.abort(); } catch { /* Already over. */ }
    throw error;
  }
}

/** One space is read whole at a time: it is behind what is on screen, and can be many pages. */
let turn: Promise<unknown> = Promise.resolve();
function slot(): Promise<() => void> {
  let leave!: () => void;
  const before = turn;
  turn = new Promise<void>((resolve) => (leave = resolve));
  return before.then(() => leave);
}

async function walk(slug: string, read: TreeReads): Promise<boolean> {
  let leave: (() => void) | undefined;
  let restarted = false;
  try {
    for (;;) {
      const tx = (await db()).transaction(ALL);
      const { at } = await look(tx, slug);
      if (at.cursor === null || at.next !== null) {
        if (!leave) {
          // Another tab may have read it while this one waited.
          leave = await slot();
          continue;
        }
        const page = await read.tree(at.next);
        if (page.next !== null && page.next === at.next) throw new Error('the tree did not go on');
        await keep(slug, at, page.viewer, async (tx, now) => {
          await Promise.all([
            ...page.folders.map((row) => tx.objectStore('folders').put({ ...row, principal: now.principal })),
            ...page.files.map((row) => tx.objectStore('files').put({ ...row, principal: now.principal })),
          ]);
          return { cursor: now.cursor ?? page.cursor, next: page.next };
        });
        continue;
      }
      const page = await read.changes(at.cursor);
      // Also when the server does not say, as one from before this did not.
      if (page.reset !== false) {
        if (restarted) throw new Error('the changes cannot be followed');
        restarted = true;
        if (await keep(slug, at, page.viewer, async (tx, now) => (await drop(tx, now.principal), { cursor: null, next: null, ready: false }))) lose(slug);
        continue;
      }
      if (page.hasMore && page.cursor === at.cursor) throw new Error('the changes did not go on');
      const kept = await keep(slug, at, page.viewer, async (tx, now) => {
        await Promise.all(
          page.changes.map((change): Promise<unknown> => {
            const key: [string, string] = [now.principal, change.entityId];
            if (change.entityType === 'file')
              return change.file ? tx.objectStore('files').put({ ...change.file, principal: now.principal }) : tx.objectStore('files').delete(key);
            return change.folder ? tx.objectStore('folders').put({ ...change.folder, principal: now.principal }) : tx.objectStore('folders').delete(key);
          }),
        );
        return { cursor: page.cursor ?? now.cursor, ready: now.ready || !page.hasMore };
      });
      if (!kept || page.hasMore) continue;
      // Ended or refused while the rows were being written: what is there is not to be shown.
      if (!at.mark.startsWith(`${epoch},`) || at.refusals !== (refusals.get(slug) ?? 0)) return false;
      // What the person may see has changed, and the feed says nothing of what they no longer see (#514):
      // the copy holds something else than the space says it should. It goes, here and in every tab,
      // before anything of it is shown, and the space is read again. A server from before this says nothing.
      const other = page.holds === undefined ? null : await holdsOther(slug, page.cursor ?? at.cursor, page.holds);
      if (other) {
        if (await keep(slug, other, page.viewer, async (tx, now) => (await drop(tx, now.principal), { cursor: null, next: null, ready: false }))) {
          lose(slug);
          announce(slug);
          // And a file's bytes the browser kept while its person could open it.
          forgetCached();
        }
        // Read again and still not the same: something changed meanwhile. It is not shown this time.
        if (restarted) throw new Error('the copy does not hold what the space says');
        restarted = true;
        continue;
      }
      // Ended, refused or put away while it was being compared: as above, not to be shown.
      if (!at.mark.startsWith(`${epoch},`) || at.refusals !== (refusals.get(slug) ?? 0)) return false;
      const known = confirmed.get(slug);
      if (known) known.at = Date.now();
      else {
        confirmed.set(slug, { principal: page.viewer, at: Date.now() });
        tell(slug, false);
      }
      return true;
    }
  } finally {
    leave?.();
  }
}

/**
 * Where the copy stands, when what it holds is not what the space says it should hold up to `cursor`;
 * null when it is, or when another tab has followed further since (that one compares).
 */
async function holdsOther(slug: string, cursor: string | null, holds: string): Promise<At | null> {
  const tx = (await db()).transaction(ALL);
  const { at } = await look(tx, slug);
  if (!at.principal || at.cursor !== cursor) return null;
  const [folders, files] = await Promise.all([
    tx.objectStore('folders').getAllKeys(within(at.principal)),
    tx.objectStore('files').getAllKeys(within(at.principal)),
  ]);
  const ids = (keys: [string, string][]) => keys.map(([, id]) => id);
  return (await treeHolds(ids(folders), ids(files))) === holds ? null : at;
}

const following = new Map<string, { again: boolean; run: Promise<boolean> }>();
/** Brings the copy up to date. Whether it then holds everything the space had said when this was asked. */
export function followTree(slug: string, read: TreeReads): Promise<boolean> {
  const running = following.get(slug);
  if (running) {
    running.again = true;
    return running.run;
  }
  if (epoch === null) return Promise.resolve(false);
  const state = { again: false, run: Promise.resolve(false) };
  following.set(slug, state);
  const under = epoch;
  state.run = (async () => {
    try {
      let whole: boolean;
      do {
        state.again = false;
        whole = await walk(slug, read);
      } while (whole && state.again);
      return whole;
    } catch (error) {
      const { status = 0 } = error as { status?: number };
      // Asked under a session that has ended since: what it was refused says nothing about this one.
      if (epoch !== under) return false;
      if (status === 401 || error instanceof Refused) await clearTree();
      else if ([403, 404, 410].includes(status)) await forgetSpace(slug);
      return false;
    } finally {
      if (following.get(slug) === state) following.delete(slug);
    }
  })().catch(() => false);
  return state.run;
}

/** Where the copy of a space stands, for asking what changed since before it is known who is signed in. Nothing of it is shown. */
export async function treeCursor(slug: string): Promise<string | null> {
  const tx = (await db()).transaction(ALL);
  const session = await tx.objectStore('session').get('session');
  const principal = session && !session.revoked ? session.principals[slug] : undefined;
  const progress = principal ? await tx.objectStore('progress').get(principal) : undefined;
  return progress?.ready ? progress.cursor : null;
}

/** Runs one read of a space the server has answered for on this page; null for any other, or one not read whole. */
async function reading<T>(slug: string, ask: (tx: Tx, principal: string) => Promise<T | null>): Promise<T | null> {
  const mine = confirmed.get(slug);
  if (!mine || Date.now() - mine.at > FRESH) return null;
  const { principal } = mine;
  const tx = (await db()).transaction(ALL);
  const session = await tx.objectStore('session').get('session');
  if (!session || session.revoked || session.epoch !== epoch || session.principals[slug] !== principal) return null;
  if (!(await tx.objectStore('progress').get(principal))?.ready) return null;
  const found = await ask(tx, principal);
  // Lost while this was looking.
  return confirmed.get(slug) === mine ? found : null;
}

/** A folder and the names above it. Null when any of them is missing: what hangs from nothing is not shown. */
async function climb(tx: Tx, principal: string, id: string): Promise<Folder | null> {
  const names: string[] = [];
  const seen = new Set<string>();
  let first: Folder | null = null;
  for (let at = id; at !== ROOT; ) {
    const row: (Folder & { principal: string }) | undefined = await tx.objectStore('folders').get([principal, at]);
    if (!row || seen.has(at)) return null;
    seen.add(at);
    first ??= row;
    names.unshift(row.name);
    at = row.parent_id;
  }
  // The stored path is as old as the folder's own last event; a rename above it only says so there.
  const { principal: _, ...folder } = (first ?? { id: ROOT, parent_id: ROOT, name: '', created_at: '', created_by: '' }) as Folder & { principal?: string };
  return { ...folder, path: names.join('/') };
}
const bare = <T extends { principal: string }>({ principal: _, ...row }: T) => row;

export const treeFolder = (slug: string, id: string) => reading(slug, (tx, principal) => climb(tx, principal, id));

/** What is directly in a folder, unordered; null for a folder that is not known. */
export const treeContents = (slug: string, id: string) =>
  reading(slug, async (tx, principal) => {
    const here = await climb(tx, principal, id);
    if (!here) return null;
    const [files, folders] = await Promise.all([
      tx.objectStore('files').index('by-folder').getAll([principal, id]),
      tx.objectStore('folders').index('by-parent').getAll([principal, id]),
    ]);
    const under = here.path ? here.path + '/' : '';
    return {
      files: files.map(bare) as File[],
      folders: folders.filter((folder) => folder.id !== ROOT).map((folder) => ({ ...bare(folder), path: under + folder.name })) as Folder[],
    };
  });
