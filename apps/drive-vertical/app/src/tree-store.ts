/**
 * The folders and files of every space the signed-in person reads, as names and dates only, so v2's
 * Documents can draw a folder before the server has answered. Never file contents, never a write.
 *
 * It follows each space's change feed (`syncFromSpine`). What it holds is what was last heard, not
 * what is true: the live read always follows and always wins. The feed can also miss an item (the
 * kernel prunes old events), so a folder that looks empty here is not said to be empty.
 *
 * One login's at a time. A space's rows are kept under the person's principal there, which names
 * both the person and the space. Signing out, a refused session or another login removes everything;
 * a space that refuses loses its own rows.
 */
import { openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction } from 'idb';
import type { Site, whoami } from './api';
import { CursorAdvanced, SessionEnded, syncFromSpine, type MirrorStore } from './scope-mirror';
import type { DriveClient, File, Folder } from './v2/api.generated';

export type Login = Awaited<ReturnType<typeof whoami>>;
/** What the frame needs before anyone has answered. */
export type Shell = { me: Login; sites: Site[] };
type Session = { key: 'session'; login: string; epoch: number; revoked: boolean; principals: Record<string, string> } & Shell;
/** `round` goes up when a space's rows are dropped, so a page asked for before that is not added after it. */
type Progress = { principal: string; cursor: string | null; ready: boolean; round: number };
type Feed = Awaited<ReturnType<DriveClient['changes']>>;

interface TreeDb extends DBSchema {
  files: { key: [string, string]; value: File & { principal: string }; indexes: { 'by-folder': [string, string] } };
  folders: { key: [string, string]; value: Folder & { principal: string }; indexes: { 'by-parent': [string, string] } };
  progress: { key: string; value: Progress };
  session: { key: string; value: Session };
}
const ROOT = 'root';
const ALL = ['files', 'folders', 'progress', 'session'] as const;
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

/** The stored session this tab reads and writes under; null while there is none. */
let epoch: number | null = null;
/** Counts the times this tab ended a session: what was begun before one adds nothing after it. */
let generation = 0;
/** Spaces the server has said, on this page, who the person is in. Only those are followed. */
const bound = new Map<string, string>();

/** The frame as last verified in this browser, for drawing before the server has answered. Null after a sign-out or refusal. */
export async function savedShell(): Promise<Shell | null> {
  const from = generation;
  const session = await (await db()).get('session', 'session');
  if (!session || session.revoked || from !== generation) return null;
  epoch ??= session.epoch;
  return { me: session.me, sites: session.sites };
}

/** The server said who is signed in and which spaces they have: anything else that was kept goes. */
export async function openTree(login: string, shell: Shell): Promise<void> {
  const from = generation;
  const tx = (await db()).transaction(ALL, 'readwrite');
  const sessions = tx.objectStore('session');
  const before = await sessions.get('session');
  if (from !== generation) return tx.done;
  const same = !!before && !before.revoked && before.login === login;
  const principals: Record<string, string> = {};
  if (same) {
    for (const [slug, principal] of Object.entries(before.principals)) {
      if (shell.sites.some((site) => site.slug === slug)) principals[slug] = principal;
      else await drop(tx, principal);
    }
  } else for (const name of ['files', 'folders', 'progress'] as const) await tx.objectStore(name).clear();
  const at = same ? before.epoch : (before?.epoch ?? 0) + 1;
  await sessions.put({ key: 'session', login, epoch: at, revoked: false, principals, ...shell });
  await tx.done;
  if (from === generation) epoch = at;
}

/** Another login signed in where this is not used: nothing of the earlier one may be drawn later. */
export async function endOtherTree(login: string): Promise<void> {
  const session = await (await db()).get('session', 'session');
  if (session && !session.revoked && session.login !== login) await clearTree();
}

/** Sign-out, or a session the server no longer takes. Other tabs read the stored session, so theirs ends too. */
export async function clearTree(): Promise<void> {
  generation++;
  epoch = null;
  bound.clear();
  following.clear();
  const tx = (await db()).transaction(ALL, 'readwrite');
  const sessions = tx.objectStore('session');
  const before = await sessions.get('session');
  await Promise.all([
    ...(['files', 'folders', 'progress'] as const).map((name) => tx.objectStore(name).clear()),
    sessions.put({
      key: 'session', login: '', epoch: (before?.epoch ?? 0) + 1, revoked: true, principals: {}, me: { principal: null }, sites: [],
    }),
    tx.done,
  ]);
}

async function drop(tx: Tx<'readwrite'>, principal: string) {
  const progress = tx.objectStore('progress');
  const round = ((await progress.get(principal))?.round ?? 0) + 1;
  await Promise.all([
    tx.objectStore('files').delete(within(principal)),
    tx.objectStore('folders').delete(within(principal)),
    progress.put({ principal, cursor: null, ready: false, round }),
  ]);
}

/** Who the person is in a space, as the server just said; null if they are nobody there. */
export async function bindTree(slug: string, principal: string | null): Promise<void> {
  const under = epoch;
  if (under === null) return;
  const tx = (await db()).transaction(ALL, 'readwrite');
  const sessions = tx.objectStore('session');
  const session = await sessions.get('session');
  if (!session || session.revoked || session.epoch !== under || under !== epoch) return tx.done;
  const before = session.principals[slug];
  if (before && before !== principal) await drop(tx, before);
  const { [slug]: _, ...others } = session.principals;
  await sessions.put({ ...session, principals: principal ? { ...others, [slug]: principal } : others });
  await tx.done;
  if (under !== epoch) return;
  if (principal) bound.set(slug, principal);
  else bound.delete(slug);
}

/** The server refused a space: what was kept of it goes. */
export const forgetSpace = (slug: string) => bindTree(slug, null);

/** A folder the server says is not there. */
export async function forgetFolder(slug: string, id: string): Promise<void> {
  const principal = bound.get(slug);
  if (principal) await (await db()).delete('folders', [principal, id]);
}

// Both counters, so a row is kept only in the session and the round it was asked for in.
const mark = (session: Session, progress?: Progress) => session.epoch * 1_000_000 + (progress?.round ?? 0);

/** The stored side of the feed. Rows and cursor land together or not at all. */
export const treeMirror: MirrorStore = {
  async progress(principal) {
    const tx = (await db()).transaction(['progress', 'session']);
    const session = await tx.objectStore('session').get('session');
    const progress = await tx.objectStore('progress').get(principal);
    if (!session || session.revoked || session.epoch !== epoch) throw new SessionEnded('the session ended');
    return { principal, cursor: progress?.cursor ?? null, ready: progress?.ready ?? false, epoch: mark(session, progress) };
  },
  async apply(principal, page, expected, marked) {
    const tx = (await db()).transaction(ALL, 'readwrite');
    tx.done.catch(() => {});
    const session = await tx.objectStore('session').get('session');
    const before = await tx.objectStore('progress').get(principal);
    const ended = !session || session.revoked || session.epoch !== epoch || mark(session, before) !== marked;
    if (ended || (before?.cursor ?? null) !== expected) {
      tx.abort();
      throw ended ? new SessionEnded('the session ended') : new CursorAdvanced('another tab is ahead');
    }
    const files = tx.objectStore('files');
    const folders = tx.objectStore('folders');
    await Promise.all([
      ...(page as Feed).changes.map((change): Promise<unknown> => {
        const key: [string, string] = [principal, change.entityId];
        if (change.entityType === 'file') return change.file ? files.put({ ...change.file, principal }) : files.delete(key);
        return change.folder ? folders.put({ ...change.folder, principal }) : folders.delete(key);
      }),
      tx.objectStore('progress').put({ principal, cursor: page.cursor, ready: before?.ready || !page.hasMore, round: before?.round ?? 0 }),
      tx.done,
    ]);
  },
  folder: async () => null,
};

/** One walk per space at a time, and one space at a time: this is behind what is on screen. */
const following = new Map<string, { again: boolean; run?: Promise<boolean> }>();
let turn: Promise<unknown> = Promise.resolve();
/** Whether the copy then holds everything the space had said when this was asked. */
export function followTree(slug: string, read: (after: string | null) => Promise<Feed>): Promise<boolean> {
  const principal = bound.get(slug);
  const running = following.get(slug);
  if (running) {
    running.again = true;
    return running.run!;
  }
  if (!principal) return Promise.resolve(false);
  const state: { again: boolean; run?: Promise<boolean> } = { again: false };
  following.set(slug, state);
  const from = generation;
  const run = turn.then(async () => {
    try {
      do {
        state.again = false;
        if (from !== generation || bound.get(slug) !== principal) return false;
        await syncFromSpine(principal, treeMirror, read as never);
      } while (state.again);
      return true;
    } catch (error) {
      const { status = 0 } = error as { status?: number };
      if (from !== generation) return false;
      if (status === 401) await clearTree();
      else if ([403, 404, 410].includes(status)) await forgetSpace(slug);
      return false;
    } finally {
      if (following.get(slug) === state) following.delete(slug);
    }
  }).catch(() => false);
  state.run = run;
  turn = run;
  return run;
}

/** Runs one read under the session and the space's principal; null unless all of the feed was walked once. */
async function reading<T>(slug: string, ask: (tx: Tx, principal: string) => Promise<T | null>): Promise<T | null> {
  const under = epoch;
  if (under === null) return null;
  const tx = (await db()).transaction(ALL);
  const session = await tx.objectStore('session').get('session');
  if (!session || session.revoked || session.epoch !== under) return null;
  const principal = session.principals[slug];
  if (!principal || !(await tx.objectStore('progress').get(principal))?.ready) return null;
  const found = await ask(tx, principal);
  return under === epoch ? found : null;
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

/** What is directly in a folder, unordered. Null when nothing is known to be in it. */
export const treeContents = (slug: string, id: string) =>
  reading(slug, async (tx, principal) => {
    const here = await climb(tx, principal, id);
    if (!here) return null;
    const [files, folders] = await Promise.all([
      tx.objectStore('files').index('by-folder').getAll([principal, id]),
      tx.objectStore('folders').index('by-parent').getAll([principal, id]),
    ]);
    if (!files.length && !folders.length) return null;
    const under = here.path ? here.path + '/' : '';
    return {
      files: files.map(bare) as File[],
      folders: folders.filter((folder) => folder.id !== ROOT).map((folder) => ({ ...bare(folder), path: under + folder.name })) as Folder[],
    };
  });
