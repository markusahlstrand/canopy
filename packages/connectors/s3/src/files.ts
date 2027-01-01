/**
 * An S3 bucket prefix as a Substrat file source: reads are a sync that lands `fileSourceChange`
 * through the binding's operation, writes are two events the vertical emits. Design: canopy
 * `documentation/planning/connected-spaces-file-sources.md`; this is the second file source after a3doc.
 *
 * - **The binding** names a prefix (`folder`, `''` = the whole bucket). Paths the vertical sees are
 *   relative to it.
 * - **Item ids are object keys**: a file is its key, a folder its key with a trailing `/`. A key is
 *   deterministic, so a sweep that fails after landing and runs again lands the same identity, never
 *   a second one. A move made through {@link S3_ITEMS_EVENT} keeps the item's id: the new keys are
 *   recorded in a durable moves journal before the copy, and the sync reads it for a key it does
 *   not hold yet.
 * - **Folders** are key prefixes. One is landed before the first file under it, and for every
 *   zero-byte `name/` marker object another tool made. Canopy writes no marker: a folder made here is
 *   Canopy's alone until a file is put in it, and one Canopy made or filled is kept whatever a listing
 *   says ({@link isKept}).
 * - **Backup folders.** The binding's `backup` names the folders whose bytes are copied in; every
 *   other file lands with `content: null` and its bytes stay in the bucket, so a NAS or a cheap
 *   bucket stays the storage and the space pays only for what it backs up. A binding without the
 *   option (made before it existed) is copied whole.
 * - **Reads.** S3 has no change feed: each pass lists the prefix in key order, `startAfter` the last
 *   key it finished, and compares each object's ETag with the one held. A pass is cut into calls by
 *   a download budget, so a call stays under the platform's outbound ceiling.
 * - **Deletes land only on an answer about that item.** A held item the pass never presented is
 *   checked on its own: a one-key listing for a folder, and for a file a `HEAD` whose 404 such a
 *   listing confirms, since a 404 alone may be a proxy's. Never the pass's silence.
 * - **A file the vertical refuses** (another file has its name, say) is kept in {@link Refused} with the
 *   reason, shown on its folder, and tried again by each pass. The rest of the space goes on.
 * - **Writes.** `s3.files-requested` is the shared `fileSourceWriteRequest`, and all three conflict
 *   modes hold: `fail` and `rename` are create-only PUTs (`If-None-Match: *`), and `replace` writes
 *   over an object only when its content is one Canopy wrote or copied and it has not changed since
 *   ({@link replaceKnown}). Whoever asks for a replace need not know whether it is safe.
 *   Each object written carries `x-amz-meta-canopy-write: <event>:<attachment>`, so a retry whose
 *   answer was lost recognises its own object instead of failing or renaming again.
 *   `s3.items-requested` deletes, moves (rename is a move) and makes folders (`items.ts`): the shared
 *   contract has no words for those yet, so this package names them in {@link s3ItemsRequest}.
 * - **One id, one item.** A file moved from `a.txt` keeps `a.txt` as its id, so a new object at that
 *   key is given another ({@link itemIdFor}); it would otherwise be taken for the file that left.
 * - **A listing may be minutes old.** What Canopy itself just removed is not landed again because a
 *   listing still has it ({@link isGhost}), nor is what it just made taken away for being absent, or
 *   put back to what it replaced.
 * - **A write is landed when the storage has taken it** ({@link landWrite}), with the vertical's own
 *   attachment. No sync has to see it first; the one that does adopts it without a download.
 */
import { z } from 'zod';
import {
  errorCodeOf,
  FILE_SOURCE_MAX_FILE_BYTES,
  fileSourceChange, fileSourceRoot,
  fileSourceUpsertAnswer,
  fileSourceWriteRequest,
  isScopeGateRefusal,
  type DomainEvent,
  type FileSourceChange,
} from '@substrat-run/contracts';
import { connectorUploadBody, ConnectorRefusal, type ScopedConnectionContext } from '@substrat-run/kernel';
import { NotStorageError, S3Error, type S3Client, type S3Head, type S3Object } from './client.js';
import { clientFor, s3Account, nowOf, s3Secret, type S3Options } from './connection.js';
import { S3_CONNECTOR } from './declaration.js';
import { sha256Hex } from './sigv4.js';

// ── the public contract ──────────────────────────────────────────────────────

/** The event a vertical emits to put files in its bound prefix. Payload: `fileSourceWriteRequest`. */
export const S3_FILES_EVENT = 's3.files-requested';
/** The event a vertical emits to delete, move or create items. Payload: {@link s3ItemsPayload}. */
export const S3_ITEMS_EVENT = 's3.items-requested';

const relPath = z.string().trim().min(1).max(1024);
/** What a vertical asks of the bucket beyond adding files. Paths are relative to the bound prefix. */
export const s3ItemsRequest = z.discriminatedUnion('op', [
  z.object({ op: z.literal('delete'), items: z.array(z.object({ path: relPath, kind: z.enum(['file', 'folder']) })).min(1).max(S3_CONNECTOR.limits.deleteItems) }),
  /** A rename is a move within one folder. */
  z.object({ op: z.literal('move'), kind: z.enum(['file', 'folder']), from: relPath, to: relPath }),
  z.object({ op: z.literal('mkdir'), path: relPath }),
]);
export type S3ItemsRequest = z.infer<typeof s3ItemsRequest>;
/** The payload {@link S3_ITEMS_EVENT} travels with: the request under one field, as an operation's output emits it. */
export const s3ItemsPayload = z.object({ request: s3ItemsRequest });

/** Keys one sync call lists. */
export const PAGE_SIZE = 100;
/** Objects one sync call downloads; the rest of the page waits for the next call. */
export const SYNC_DOWNLOADS_PER_CALL = 20;
/** Held items one call checks on their own after a pass did not present them. */
export const SYNC_VERIFY_PER_CALL = 20;
/** Pages of one folder's own keys (delimited) a folder check lists. */
export const FOLDER_PAGES_PER_CHECK = 3;
/** Objects one call downloads while checking folders; the rest wait for the next check or pass. */
export const FOLDER_DOWNLOADS_PER_CALL = 15;
/** Held children a folder check asks about one by one when the folder no longer lists them. */
export const FOLDER_VERIFY_PER_CHECK = 10;
/** How long a listing may go on showing what is gone, or not show what is new. */
export const STALE_LISTING_MS = 10 * 60_000;
/** How long a copy whose original is still there is taken for a move under way, and left to its next delivery. */
export const MOVE_UNDER_WAY_MS = 60 * 60_000;
/** More items newly refused in one pass than this is not about the items: the sync fails as a whole. */
export const MAX_REFUSED = 50;
/** Empty files where Canopy keeps a folder that one sync call tries to remove ({@link tidyFolderTwin}). */
const TWINS_PER_CALL = 3;
/** Names `rename` tries before it gives up. */
const MAX_RENAME = 20;
/** The metadata header (after `x-amz-meta-`) that says which write made an object. */
export const WRITE_TAG = 'canopy-write';

// ── state ────────────────────────────────────────────────────────────────────

const BINDING = 's3:binding';
const ITEM = 's3:item:';
/**
 * An item whose key does not fit in a state key: the SHA-256 of the key, with the key itself in the row
 * ({@link LongRow}). Never under {@link ITEM}: a version from before this would read the digest as an
 * object's key, find no such object, and land the item's delete.
 *
 * Once any such row exists, do not go back to a version from before this: fix forward. That version does not
 * see the row, so what it moves or renames leaves the row behind, and the next object at the old key is then
 * taken for the item that left: it is moved back and written over, or refused for good. An item moved here
 * from another key is open to the same as soon as the moves journal has dropped it. Going forward again
 * mends neither.
 */
const LONG_ITEM = 's3:long-item:';
/**
 * The longest state key made for a new item, in UTF-16 units. The platform takes 200 code points, and later
 * 1,024 bytes: 200 units are within both. One it does not take fails the whole call, after all of it has landed.
 */
const STATE_KEY_MAX = 200;
/** Durable (through the journal operation): new key → the item id it carries over. */
export const MOVES = 's3:moves';
/** What Canopy just removed here: key (a folder's covers all under it) → when. */
export const GONE = 's3:gone';
export type Gone = Record<string, { at: number; etag?: string; modified?: string }>;
const REFUSED = 's3:refused';
/** Empty files removed where Canopy holds a folder of that name ({@link removeFolderTwin}): the latest, for whoever asks why. */
export const CLEANED = 's3:cleaned';
/** What each twin's last clean-up found, by key, so that one which can't be removed is not asked about again and again. */
const TWINS = 's3:twins';
/** Whether the storage honours `If-Match` on a DELETE, as last measured ({@link conditionalDeletes}). */
const CONDITIONAL_DELETE = 's3:conditional-delete';

interface Binding {
  prefix: string;
  pass?: Pass;
  lastSync?: { syncedAt: string; changes: number; skipped: number };
}

interface Pass {
  id: string;
  startedAt: string;
  /** The last key this pass finished. */
  startAfter?: string;
  /** Set once the listing is done: held keys the pass did not present, still to be checked. */
  verify?: string[];
  changes: number;
  /** Keys whose path the vertical cannot hold (an empty, `.` or `..` segment). */
  skipped: number;
  /** Items newly refused in this pass. */
  refused?: number;
}

/** What the vertical refused to take, by key, and the warning last sent to each folder. */
interface Refused {
  /** The prefix the paths are relative to. */
  prefix: string;
  items: Record<string, RefusedItem>;
  /** By the folder's item id, `''` for the top. Null when a folder check may have changed the warning and a sweep must confirm it. */
  told: Record<string, string | null>;
  noticeRevision?: string;
}
interface RefusedItem {
  path: string;
  error: string;
  /** When it was last refused: one older than a finished pass is of an object that pass did not find. */
  at: string;
  /** The content that was refused, already uploaded: trying it again costs no download. */
  content?: { version: string; file: string; attachment: AttachmentPick };
}

type AttachmentPick = { id: string; filename: string; contentType: string; size: number; sha256: string };

export interface ItemEntry {
  kind: 'file' | 'folder';
  itemId: string;
  /** Relative to the prefix; a folder's without the trailing `/`. */
  path: string;
  name: string;
  etag?: string;
  size?: number;
  /** The attachment the current content landed as. */
  attachmentId: string | null;
  /** The vertical's file that content belongs to. Absent on an entry from before this was noted. */
  file?: string;
  tooLarge?: boolean;
  /** Landed without its bytes because no backup folder holds it: the content stays in the bucket. */
  atSource?: boolean;
  seenIn?: string;
  /** Written by the vertical and not landed yet: its own attachment, which is landed as the content. */
  echo?: AttachmentPick;
  /** Moved through a write and not landed at its new path yet. */
  previousPath?: string;
  /** A folder Canopy made or moved here, or a file it wrote, and when: a listing may not have it yet. */
  madeAt?: number;
  /** The ETags written over since a listing last agreed: an old listing may still have one of them. */
  replaced?: string[];
  /**
   * A folder a person made or filled in Canopy. The storage may have no key for it (an empty folder is
   * kept in Canopy only), so it stays until a person deletes it, whatever a listing says ({@link isKept}).
   */
  kept?: true;
  /** The storage has an empty file of this folder's name that could not be removed yet ({@link removeFolderTwin}). */
  twin?: true;
}

/**
 * Is this a folder Canopy keeps whether or not the storage lists it? Folders it made or moved before
 * `kept` existed carry `madeAt`, which a listing never sets on a folder.
 */
export const isKept = (e: ItemEntry | undefined) => e?.kind === 'folder' && (!!e.kept || e.madeAt !== undefined);

/** New key → the id it carries. `from`: the key it came from; `of` and `copy`: the ETag that was copied, and the copy's own. */
export type Moves = Record<string, { itemId: string; at: string; from?: string; of?: string; copy?: string }>;

/** Platform-fenced state plus the durable journal, for both the sweep and the dispatch. */
export interface Io {
  ctx: ScopedConnectionContext;
  client: S3Client;
  prefix: string;
  journalOperation: string;
  options: S3Options;
  /** Learned in this call: the server does not take a condition on a copy, or on a delete. */
  plainCopies?: boolean;
  plainDeletes?: boolean;
  /** Learned in this call or kept from an earlier one: whether a DELETE honours `If-Match` ({@link conditionalDeletes}). */
  conditionalDeletes?: boolean;
}

interface LongRow { key: string; entry: ItemEntry }
const isLong = (key: string) => ITEM.length + key.length > STATE_KEY_MAX;
const longKey = async (key: string) => `${LONG_ITEM}${await sha256Hex(key)}`;

/**
 * What is held at an object's key. Only these three know how an item is kept: no one else builds or reads its
 * state key. A short row stays one however long its key is counted to be: the platform took it, and an older
 * version may have written it beside a long one, which is then hidden, and removed when the key is next written.
 * Only a key without a short row is judged.
 */
export async function getItem(io: Io, key: string): Promise<ItemEntry | undefined> {
  const short = (await io.ctx.state.get(`${ITEM}${key}`)) as ItemEntry | undefined;
  return short || !isLong(key) ? short : ((await io.ctx.state.get(await longKey(key))) as LongRow | undefined)?.entry;
}
export async function putItem(io: Io, key: string, entry: ItemEntry | null): Promise<void> {
  const { state } = io.ctx, short = `${ITEM}${key}`;
  if (!isLong(key)) return state.put(short, entry);
  const long = await longKey(key);
  if (!(await state.get(short))) return state.put(long, entry && ({ key, entry } satisfies LongRow));
  await state.put(short, entry);
  if (await state.get(long)) await state.put(long, null);
}
/** Every held item whose key starts with `prefix`, however long its key or the prefix is. */
export async function listItems(io: Io, prefix: string): Promise<{ key: string; entry: ItemEntry }[]> {
  const items = new Map<string, ItemEntry>();
  for (const row of await io.ctx.state.list(`${ITEM}${prefix}`)) items.set(row.key.slice(ITEM.length), row.value as ItemEntry);
  for (const row of await io.ctx.state.list(LONG_ITEM)) {
    const { key, entry } = row.value as LongRow;
    if (key.startsWith(prefix) && !items.has(key)) items.set(key, entry);
  }
  return [...items].map(([key, entry]) => ({ key, entry }));
}

export async function readJournal<T>(io: Io, key: string): Promise<T | undefined> {
  const res = await io.ctx.invoke<{ value: unknown }>(io.journalOperation, { key });
  return (res?.value ?? undefined) as T | undefined;
}
export const writeJournal = (io: Io, key: string, value: unknown) => io.ctx.invoke(io.journalOperation, { key, value });

export async function readItems(io: Io): Promise<Map<string, ItemEntry>> {
  const items = new Map<string, ItemEntry>();
  for (const { key, entry } of await listItems(io, io.prefix)) if (entry && typeof entry === 'object') items.set(key, entry);
  return items;
}

/**
 * The id for a key that has none: the key itself, unless the file that was there before has moved and
 * kept it. The next free one then, which is the same each time this is asked of the same state.
 */
export function itemIdFor(key: string, items: ReadonlyMap<string, ItemEntry>, moves: Moves): string {
  const used = new Set<string>();
  for (const [k, e] of items) if (k !== key) used.add(e.itemId);
  for (const [k, m] of Object.entries(moves)) if (k !== key) used.add(m.itemId);
  // No key that lands has an empty segment, so this is never another key's.
  let id = key;
  for (let n = 2; used.has(id); n++) id = `${key}//${n}`;
  return id;
}

/**
 * Is this what Canopy just removed, in an answer from before that? Another ETag, or a later date,
 * makes it something new. The very object that was removed (its ETag and its date) is not new,
 * even where it was made a moment before, or the storage's clock is ahead. A storage whose clock is
 * behind shows a new one when the note runs out.
 */
export function isGhost(gone: Gone, key: string, seen: { etag?: string; lastModified: string | null } | null, now: number): boolean {
  return Object.entries(gone).some(([removed, { at, etag, modified }]) => {
    if (now - at >= STALE_LISTING_MS || (key !== removed && !(removed.endsWith('/') && key.startsWith(removed)))) return false;
    if (etag && seen?.etag && etag !== seen.etag) return false;
    if (!seen?.lastModified) return true;
    if (etag && etag === seen.etag && modified && Math.abs(Date.parse(modified) - Date.parse(seen.lastModified)) < 1000) return true;
    return Date.parse(seen.lastModified) + 1000 <= at;
  });
}

// ── naming ───────────────────────────────────────────────────────────────────

/** `''` → `''`, `/a/b/` → `a/b/`: a prefix always ends in `/` unless it is the whole bucket. */
export function normalizePrefix(folder: string): string {
  const clean = folder.split('/').map((s) => s.trim()).filter(Boolean).join('/');
  return clean ? `${clean}/` : '';
}

const validSegment = (s: string) => s.trim().length > 0 && s !== '.' && s !== '..' && !s.includes('\\');
const validPath = (path: string) => path.split('/').every(validSegment);
export const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const dirOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
export const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

/** The characters the platform takes in an attachment's file name: a longer one keeps its end, where the extension is. */
const ATTACHMENT_NAME_MAX = 512;
const attachmentName = (name: string) => (name.length > ATTACHMENT_NAME_MAX ? name.slice(-ATTACHMENT_NAME_MAX).replace(/^[\uDC00-\uDFFF]/, '') : name);

/** `Report.pdf` + `2` → `Report (2).pdf`. */
export function withSuffix(name: string, suffix: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (${suffix})${name.slice(dot)}` : `${name} (${suffix})`;
}

export function cleanRel(path: string, what: string): string {
  const clean = path.split('/').map((s) => s.trim()).filter(Boolean).join('/');
  if (!clean || !validPath(clean)) throw new ConnectorRefusal(`${what} '${path}' is not a valid path`);
  return clean;
}

// ── the binding ──────────────────────────────────────────────────────────────

/** Backup folders one binding may name. */
export const MAX_BACKUP_FOLDERS = 50;

/**
 * The backup folders, cleaned: paths in the space (relative to the prefix), `''` for all of it,
 * deduplicated, and none under another one already named. Throws on a path the bucket cannot hold.
 */
export function normalizeBackup(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new ConnectorRefusal('backup must be a list of folders');
  if (raw.length > MAX_BACKUP_FOLDERS) throw new ConnectorRefusal(`at most ${MAX_BACKUP_FOLDERS} backup folders`);
  const paths = raw.map((p) => {
    if (typeof p !== 'string') throw new ConnectorRefusal('a backup folder must be a path');
    const clean = p.split('/').map((s) => s.trim()).filter(Boolean).join('/');
    if (clean && !validPath(clean)) throw new ConnectorRefusal(`'${p}' is not a valid folder`);
    return clean;
  });
  const unique = [...new Set(paths)].sort();
  return unique.filter((p) => !unique.some((q) => q !== p && covers(q, p)));
}

/** Whether backup folder `folder` holds `path` (a file's or a folder's path in the space). */
export const covers = (folder: string, path: string) => folder === '' || path === folder || path.startsWith(`${folder}/`);
/**
 * A path as backup folders are named: each segment trimmed. A key may hold ` Papers/` while the
 * folder is stored as `Papers`, so a listed path is matched in the same form; the key itself is
 * never changed.
 */
export const matchForm = (path: string) => path.split('/').map((s) => s.trim()).filter(Boolean).join('/');

/**
 * Whether a file's bytes are copied in. A binding made before backup folders existed names none
 * and is copied whole, as it always was; one naming a list copies only what the list holds.
 */
export function backedUp(backup: readonly string[] | undefined, path: string): boolean {
  if (backup === undefined) return true;
  const p = matchForm(path);
  return backup.some((folder) => covers(folder, p));
}

/** Normalise a binding's options: the prefix, checked against the bucket once, and the backup folders. */
export async function bindS3Context(ctx: ScopedConnectionContext, options: S3Options = {}): Promise<Record<string, unknown>> {
  const folder = typeof ctx.scope.options.folder === 'string' ? ctx.scope.options.folder : '';
  const prefix = normalizePrefix(folder);
  if (prefix && !validPath(prefix.slice(0, -1))) throw new ConnectorRefusal(`'${folder}' is not a valid folder`);
  const backup = ctx.scope.options.backup === undefined ? undefined : normalizeBackup(ctx.scope.options.backup);
  // A prefix with nothing under it yet is fine (an empty space to fill); a key that cannot list is not.
  const secret = s3Secret.parse({ ...ctx.secret });
  await clientFor(ctx.fetch, secret, options).list({ prefix, maxKeys: 1 });
  // `canUpload`: the drive gates uploads on it (a3doc's role may forbid them). S3 has no such role
  // to read; a key without write access is refused per write instead.
  // `fileSourceRoot`: what the platform holds every link it signs to. A folder name it does not take in a
  // link leaves the root out, and then only what goes past Canopy is refused.
  const root = fileSourceRoot.safeParse({ bucket: secret.bucket, prefix: prefix.replace(/\/$/, '') });
  return {
    folder: prefix.replace(/\/$/, ''), prefix, canUpload: true, account: s3Account(secret), ...(backup ? { backup } : {}),
    ...(root.success ? { fileSourceRoot: root.data } : {}),
  };
}

export function prefixOf(ctx: ScopedConnectionContext): string {
  const p = ctx.scope.options.prefix;
  if (typeof p !== 'string') throw new Error('s3 binding has no resolved prefix');
  return p;
}

/** The binding's backup folders as `bind` stored them; `undefined` = a binding from before them, copied whole. */
export function backupOf(ctx: ScopedConnectionContext): string[] | undefined {
  const b = ctx.scope.options.backup;
  return Array.isArray(b) ? b.filter((p): p is string => typeof p === 'string') : undefined;
}

// ── reads: the sync ──────────────────────────────────────────────────────────

export interface S3SyncResult {
  changes: number;
  /** False when the call stopped at a budget; the next call resumes where it stopped. */
  complete: boolean;
  /** Set when the call checked folders instead of continuing the pass. */
  folders?: S3FolderCheck[];
}

/** One folder checked against the bucket: its own keys listed again (one level), and the gone asked about. */
export interface S3FolderCheck {
  /** The folder's path in the space (`''` is the bound prefix itself). */
  path: string;
  changes: number;
  /** False when a budget stopped the check: another call carries it on. A page-capped listing is complete. */
  complete: boolean;
  /** Set for a path the bucket cannot hold. */
  missing?: true;
  /** Set when this folder's check failed: the bucket's own words. */
  error?: string;
  /** What in this folder the vertical refused, for the people who read it. */
  notice?: string;
}

/**
 * The vertical's operation that records how a folder's check went (`{ folderId, changes, notice }`),
 * and the id of the space's top folder. With it a refused file is shown on its folder and the sync
 * carries on; without it nobody would see the refusal, so it fails the sync.
 */
export interface S3ShowRefused { operation: string; rootFolderId: string; revisionKey?: string }
/** What a vertical gives the sync. */
export type S3SyncConfig = { journalOperation: string; showRefused?: S3ShowRefused } & S3Options;

/** A refusal about one item, not the call: the vertical would not take it as it is. */
export const aboutTheItem = (error: unknown) => !isScopeGateRefusal(error) && ['conflict', 'validation_failed'].includes(errorCodeOf(error) ?? '');
/** The vertical's reason, for the people who read the folder. */
function refusalText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  if (text.includes('stale source content')) return "Canopy has a version that did not come from the storage, so the storage's was not put over it";
  if (text.includes('source file name is occupied')) return 'another file in Canopy has this name';
  if (text.includes('source folder path is occupied')) return 'another folder in Canopy has this name, so nothing in this one was updated';
  return text.slice(0, 200);
}

/**
 * The folder-check capability: list each folder's own keys (`delimiter: '/'`, so one level, never
 * the subtree) and land what was added, changed or removed there, in one call.
 */
export async function checkS3FoldersContext(
  ctx: ScopedConnectionContext,
  paths: string[],
  config: S3SyncConfig,
): Promise<S3FolderCheck[]> {
  return (await syncS3Context(ctx, { ...config, folders: paths })).folders ?? [];
}

export async function syncS3Context(
  ctx: ScopedConnectionContext,
  config: S3SyncConfig & { pageSize?: number; maxDownloads?: number; maxVerify?: number; folders?: string[] },
): Promise<S3SyncResult> {
  const prefix = prefixOf(ctx);
  const io: Io = { ctx, client: clientFor(ctx.fetch, s3Secret.parse({ ...ctx.secret }), config), prefix, journalOperation: config.journalOperation, options: config };
  const stored = (await ctx.state.get(BINDING)) as Binding | undefined;
  // A binding to another prefix starts a fresh pass; items outside the prefix are simply not read.
  const binding: Binding = stored && stored.prefix === prefix ? stored : { prefix };
  // A folder check observes under its own id, never the paused pass's: marking that pass's id would
  // keep what the check saw out of the pass's own removal check, so a later delete would never land.
  // The check never saves its pass, so the paused one resumes untouched.
  const pass: Pass = (!config.folders && binding.pass) || { id: crypto.randomUUID(), startedAt: nowOf(config).toISOString(), changes: 0, skipped: 0 };
  const items = await readItems(io);
  // Bound to another prefix since: a held path is relative to the old one, so the item moves.
  for (const [key, e] of items) {
    const path = key.slice(prefix.length).replace(/\/$/, '');
    if (e.path !== path) items.set(key, { ...e, path, name: baseName(path), previousPath: e.previousPath ?? e.path });
  }
  /** The ids held when the call began: committed state, which a failed call cannot take back. */
  const committed = new Map([...items].map(([key, e]) => [key, e.itemId]));
  const moves = (await readJournal<Moves>(io, MOVES)) ?? {};
  const gone = ((await ctx.state.get(GONE)) ?? {}) as Gone;
  const ghost = (key: string, seen: S3Object | null) => !items.has(key) && isGhost(gone, key, seen, nowOf(config).getTime());
  const exists = async (key: string) =>
    key.endsWith('/') ? (await io.client.list({ prefix: key, maxKeys: 1 })).objects.length > 0 : (await io.client.head(key)) !== null;
  /**
   * What a key is called to the vertical: the id it already has, one a move carried over, or a new
   * one. Null while its move is under way, the original still there: the file stays where it was.
   */
  const idOf = async (key: string): Promise<string | null> => {
    const held = items.get(key)?.itemId;
    if (held) return held;
    const move = moves[key];
    if (move) {
      const from = [...items].find(([, e]) => e.itemId === move.itemId)?.[0];
      if (!from || !(await exists(from))) return move.itemId;
      if (nowOf(config).getTime() - Date.parse(move.at) < MOVE_UNDER_WAY_MS) return null;
    }
    return itemIdFor(key, items, moves);
  };
  let changes = 0;

  const land = (change: FileSourceChange) => ctx.land(fileSourceChange.parse(change));
  const put = async (key: string, entry: ItemEntry | null) => {
    await putItem(io, key, entry);
    if (entry) items.set(key, entry);
    else items.delete(key);
  };

  // ── refused items ──
  const storedRefused = (await ctx.state.get(REFUSED)) as Refused | undefined;
  const refused: Refused = storedRefused?.prefix === prefix ? storedRefused : { prefix, items: {}, told: {} };
  /** Keep a refusal of this item alone; any other error is the call's, and is thrown again. */
  const refuse = (key: string, path: string, error: unknown, content?: RefusedItem['content']) => {
    if (!config.showRefused || !aboutTheItem(error)) throw error;
    if (!refused.items[key]) pass.refused = (pass.refused ?? 0) + 1;
    if ((pass.refused ?? 0) > MAX_REFUSED) throw error;
    refused.items[key] = { path, error: refusalText(error), at: nowOf(config).toISOString(), ...(content ? { content } : {}) };
  };
  /** The bucket presented this held item, so the pass must not ask whether it was deleted. */
  const present = async (key: string) => {
    const held = items.get(key);
    if (held && held.seenIn !== pass.id) await put(key, { ...held, seenIn: pass.id });
  };
  /** The id of the folder that shows an item's refusal: its own, or the nearest above it that has landed. */
  const shownOn = (path: string): string => {
    for (let dir = dirOf(path); dir; dir = dirOf(dir)) {
      const folder = items.get(`${prefix}${dir}/`);
      if (folder && !folder.previousPath) return folder.itemId;
    }
    return '';
  };
  const noticeOf = (folder: string): string | undefined => {
    const here = Object.values(refused.items).filter((item) => shownOn(item.path) === folder);
    if (!here.length) return undefined;
    return `${here.length === 1 ? '1 item was' : `${here.length} items were`} not updated. ${here.map((i) => `${baseName(i.path)}: ${i.error}`).join('; ')}`.slice(0, 500);
  };
  const landFolder = (entry: ItemEntry, previousPath: string | null) => land({
    change: 'upsert', connectionId: ctx.connection.id, itemId: entry.itemId, kind: 'folder', path: entry.path, name: entry.name,
    previousPath, size: null, contentType: null, lastModifiedAt: null, webUrl: null, content: null,
  });
  /** Tell each folder what changed about its refused items, and keep them. A folder check answers for `checked` itself. */
  const settleRefused = async (checked: ReadonlySet<string> = new Set()) => {
    const show = config.showRefused;
    const any = () => Object.keys(refused.items).length > 0 || Object.keys(refused.told).length > 0;
    if (show && any()) {
      if (show.revisionKey) {
        // The vertical drops its warnings when the space is connected anew: they are then all told again.
        const revision = (await readJournal<string>(io, show.revisionKey)) ?? undefined;
        if (revision !== refused.noticeRevision) {
          refused.told = {};
          if (revision) refused.noticeRevision = revision;
          else delete refused.noticeRevision;
        }
      }
      for (const folder of new Set([...Object.keys(refused.told), ...Object.values(refused.items).map((item) => shownOn(item.path))])) {
        const notice = noticeOf(folder);
        if (checked.has(folder) || refused.told[folder] === notice) continue;
        const entry = folder ? [...items.values()].find((e) => e.kind === 'folder' && e.itemId === folder && !e.previousPath) : undefined;
        if (!folder || entry) {
          try {
            // Landing a folder again changes nothing and answers which one it is.
            const folderId = entry ? fileSourceUpsertAnswer.parse(await landFolder(entry, null)).entity?.entityId : show.rootFolderId;
            if (!folderId) continue;
            await ctx.invoke(show.operation, { folderId, changes: 0, notice: notice ?? null, noticeOnly: true });
          } catch (error) {
            if (!aboutTheItem(error)) throw error;
            continue; // told at the next sync instead
          }
        }
        if (notice) refused.told[folder] = notice;
        else delete refused.told[folder];
      }
    }
    if (any()) await ctx.state.put(REFUSED, refused);
    else if (storedRefused) await ctx.state.put(REFUSED, null);
  };

  /** Folders this call could not land. What they hold has nowhere to go, and waits with them. */
  const blocked = new Set<string>();
  /** Land a folder and the ones above it; false when one of them was refused. */
  const ensureFolder = async (path: string): Promise<boolean> => {
    const key = `${prefix}${path}/`;
    const held = items.get(key);
    if (held?.seenIn === pass.id && !held.previousPath) return true;
    const parent = dirOf(path);
    if (blocked.has(path) || (parent && !(await ensureFolder(parent)))) {
      await present(key);
      return false;
    }
    const itemId = await idOf(key);
    if (itemId === null) {
      blocked.add(path);
      return false;
    }
    const entry: ItemEntry = { kind: 'folder', itemId, path, name: baseName(path), attachmentId: null, seenIn: pass.id };
    if (!held || held.previousPath) {
      try {
        await landFolder(entry, held?.previousPath ?? null);
      } catch (error) {
        refuse(key, path, error);
        blocked.add(path);
        await present(key);
        return false;
      }
      changes++;
    }
    const { previousPath: _landed, ...rest } = { ...held, ...entry };
    await put(key, rest);
    delete refused.items[key];
    return true;
  };

  /**
   * A folder the storage keeps as an empty file of its name. rclone `serve s3` before 1.76 writes a
   * `name/` marker as a zero-byte file `name`, and lists that from then on; it is the folder the space
   * holds, never a file. Only a key beside a held folder is read so, and never one Canopy wrote.
   */
  const keptAsFile = (obj: S3Object) => {
    if (obj.key.endsWith('/') || obj.size !== 0 || items.get(`${obj.key}/`)?.kind !== 'folder') return false;
    const held = items.get(obj.key);
    return !held || (held.kind === 'file' && !held.echo);
  };
  /**
   * Present that folder, and take away a file the space was given for it. Only the space's row goes:
   * nothing is asked of the bucket, where the folder stays as it is.
   */
  const landKeptFolder = async (obj: S3Object, path: string) => {
    const twin = items.get(obj.key);
    if (twin) {
      await land({ change: 'delete', connectionId: ctx.connection.id, itemId: twin.itemId, kind: 'file', path: twin.path, name: twin.name, reason: 'deleted' });
      await put(obj.key, null);
      delete refused.items[obj.key];
      changes++;
    }
    if (!(await ensureFolder(path))) return;
    // Canopy's own folder, which the storage has no key for once the empty file is gone.
    const key = `${obj.key}/`, folder = items.get(key);
    if (!folder) return;
    // Whose the folder is stays as it was: one the storage has by its own key still goes with that key.
    if (!folder.twin) await put(key, { ...folder, twin: true });
    try {
      // Only a twin that is asked about counts against this call's few; one tried within the hour is not.
      if ((await tidyFolderTwin(io, obj, () => twinsTidied < TWINS_PER_CALL && ++twinsTidied > 0)) === 'removed') {
        // The storage has nothing of it now: Canopy keeps it until a person deletes it.
        const { twin: _removed, ...rest } = items.get(key)!;
        await put(key, { ...rest, kept: true });
      }
    } catch (error) {
      // Tidying up is never in the way of reading: the next sync tries again.
      if (!(error instanceof S3Error || error instanceof NotStorageError)) throw error;
    }
  };
  let twinsTidied = 0;

  let downloads = 0;
  const maxDownloads =config.maxDownloads ?? (config.folders ? FOLDER_DOWNLOADS_PER_CALL : SYNC_DOWNLOADS_PER_CALL);
  const backup = backupOf(ctx);
  /** How far {@link tryFile} got with a file the vertical then refused. */
  interface Attempt { landed?: ItemEntry; content?: RefusedItem['content'] }
  /**
   * Land one object and the folder it is in; false (and nothing done) when its bytes would go over
   * this call's budget. A refusal of this file alone is kept, and the sync carries on.
   */
  const landFile = async (obj: S3Object, path: string): Promise<boolean> => {
    const { key } = obj, dir = dirOf(path), attempt: Attempt = {}, written = items.get(key);
    if (ghost(key, obj)) return true;
    // An old listing, with what Canopy has written over since.
    if (written?.echo && written.replaced?.includes(obj.etag) && nowOf(config).getTime() - (written.madeAt ?? 0) < STALE_LISTING_MS) {
      await present(key);
      return true;
    }
    // Asking whether its move is over costs a request, so it counts as one.
    if (!items.has(key) && moves[key] && downloads++ >= maxDownloads) return false;
    const itemId = await idOf(key);
    if (itemId === null) return true;
    if (dir && !(await ensureFolder(dir))) {
      await present(key);
      return true;
    }
    try {
      if (!(await tryFile(obj, path, itemId, attempt))) return false;
      delete refused.items[key];
    } catch (error) {
      refuse(key, path, error, errorCodeOf(error) === 'conflict' ? attempt.content : undefined);
      const held = items.get(key);
      if (attempt.landed) {
        // The vertical has the file at this path, so a later delete must reach it. Its content is still
        // what was held, and nothing here may say that the object's own was read: a save would trust that.
        const { etag: _unread, ...fresh } = attempt.landed;
        const { previousPath: _landed, ...known } = held ?? fresh;
        await put(key, { ...known, path, name: baseName(path), seenIn: pass.id });
      } else await present(key);
    }
    return true;
  };
  /**
   *
   * Bytes are copied in only for a file a backup folder holds. Any other file lands with
   * `content: null`: the space lists it, and its content stays in the bucket. A copy taken while
   * its folder was backed up stays as long as it is the bucket's current content; once the object
   * changes outside a backup folder, the new content stays in the bucket too.
   */
  const tryFile = async (obj: S3Object, path: string, itemId: string, attempt: Attempt): Promise<boolean> => {
    const held = items.get(obj.key), before = refused.items[obj.key];
    // A server that lists no ETag still shows an edit by its size and date.
    const version = obj.etag || `${obj.size}@${obj.lastModified}`;
    const tooLarge = obj.size > FILE_SOURCE_MAX_FILE_BYTES;
    const copy = backedUp(backup, path);
    const unchanged = !!held && !held.echo && held.etag === version && !!held.tooLarge === tooLarge
      && (tooLarge || !!held.attachmentId || (!copy && !!held.atSource));
    if (unchanged && !held.previousPath) {
      if (held.seenIn !== pass.id) await put(obj.key, { ...held, seenIn: pass.id });
      return true;
    }
    if (unchanged) {
      // Moved through a write: the same content at its new path.
      await land({
        change: 'upsert', connectionId: ctx.connection.id, itemId: held.itemId, kind: 'file', path, name: baseName(path),
        previousPath: held.previousPath!, size: obj.size, contentType: contentTypeOf(path), lastModifiedAt: obj.lastModified, webUrl: null,
        content: tooLarge ? 'too-large' : held.attachmentId ? 'unchanged' : null,
      });
      changes++;
      const { previousPath: _landed, ...rest } = held;
      await put(obj.key, { ...rest, path, name: baseName(path), seenIn: pass.id });
      return true;
    }
    let echo = held?.echo && obj.etag && held.etag === version ? held.echo : undefined;
    let bytes: Uint8Array | null = null;
    // Without an ETag on both sides only the content tells the vertical's own write from an edit. The
    // write tag does not: an edit behind S3's back, on the NAS itself, may leave it in place.
    if (held?.echo && !echo && (!obj.etag || !held.etag) && held.echo.size === obj.size) {
      if (downloads >= maxDownloads) return false;
      downloads++;
      bytes = await io.client.get(obj.key, obj.etag, obj.size, obj.lastModified);
      if (!bytes) {
        // Gone or changed since the listing: the next pass asks again.
        await present(obj.key);
        return true;
      }
      if ((await sha256Hex(bytes)) === held.echo.sha256) echo = held.echo;
    }
    // The vertical's own write is already in its storage, so it lands as the content wherever it is.
    const atSource = !tooLarge && !echo && !copy;
    const download = !tooLarge && !echo && !atSource;
    const again = before?.content?.version === version ? before.content : undefined;
    if (download && !bytes && !again && downloads >= maxDownloads) return false;
    const name = baseName(path);
    const contentType = contentTypeOf(name);
    const entry: ItemEntry = {
      kind: 'file', itemId, path, name, etag: version, size: obj.size,
      // Its own write that another content has replaced by now is still what the vertical shows, until
      // that content lands: the next `content` replaces it.
      attachmentId: atSource ? null : held?.echo?.id ?? held?.attachmentId ?? null, tooLarge, seenIn: pass.id,
      ...(atSource ? { atSource: true } : {}),
    };
    const answer = await land({
      change: 'upsert', connectionId: ctx.connection.id, itemId: entry.itemId, kind: 'file', path, name,
      previousPath: held?.previousPath ?? null, size: obj.size, contentType, lastModifiedAt: obj.lastModified, webUrl: null,
      // `null`: the bytes stay in the bucket, so the copy the space held (if any) is no longer current.
      content: tooLarge ? 'too-large' : atSource ? null : 'follows',
    });
    attempt.landed = entry;
    // Tried again after a refusal, it is a change only once all of it lands.
    if (!before) changes++;
    let copied = false;
    const target = fileSourceUpsertAnswer.safeParse(answer);
    if (target.success && target.data.entity) entry.file = target.data.entity.entityId;
    if (!tooLarge && !atSource && target.success && target.data.entity) {
      const file = target.data.entity.entityId;
      let attachment: AttachmentPick | null = echo ?? (again?.file === file ? again.attachment : null);
      if (!attachment) {
        if (!bytes) {
          downloads++;
          bytes = await io.client.get(obj.key, obj.etag, obj.size, obj.lastModified);
        }
        // Gone or changed since the listing: the verify step, or the next pass, answers about it.
        if (bytes) {
          const record = await ctx.attachments.upload({
            entity: target.data.entity, filename: attachmentName(name), contentType: contentType ?? 'application/octet-stream', visibility: 'internal', body: connectorUploadBody(bytes),
          });
          attachment = { id: record.id, filename: record.filename, contentType: record.contentType, size: record.size, sha256: record.sha256 };
        }
      }
      if (attachment) {
        if (!echo) attempt.content = { version, file, attachment };
        // The content that is current at the vertical: its own write when one is pending, else what
        // landed last. A call that failed after landing forgot what it landed, so the vertical's word
        // on that comes first; content it says a person wrote is never named here.
        const current = (answer as { current?: { attachmentId?: string | null; landed?: boolean } | null } | null)?.current;
        const replaces = !echo && current?.landed ? current.attachmentId ?? null : held?.echo?.id ?? held?.attachmentId ?? null;
        await land({ change: 'content', connectionId: ctx.connection.id, itemId: entry.itemId, kind: 'file', path, name, attachment, replaces });
        entry.attachmentId = attachment.id;
        copied = true;
      }
    }
    // Bytes that could not be read were not copied. With the new ETag beside the old attachment the
    // entry would say they were; without it the next sync asks for them again.
    if (download && !copied) delete entry.etag;
    if (before) changes++;
    await put(obj.key, entry);
    return true;
  };

  const save = async (patch: Partial<Binding>) => {
    await settleRefused();
    Object.assign(binding, patch);
    await ctx.state.put(BINDING, binding);
  };

  /** A held item a listing did not present: removed only on an answer about that key itself. */
  const verifyHeld = async (key: string) => {
    const e = items.get(key);
    if (!e) return;
    // Made or filled in Canopy: it may have no key at the storage, and goes only when a person deletes it.
    // Bound to another prefix since, it is at another path: no listing presents it there, so it lands here.
    if (isKept(e)) {
      if (e.previousPath) await ensureFolder(e.path);
      return;
    }
    if (e.madeAt !== undefined && nowOf(config).getTime() - e.madeAt < STALE_LISTING_MS) return;
    if (e.kind === 'file') {
      try {
        if ((await io.client.head(key)) !== null) return;
      } catch (error) {
        // Nothing can tell about this one, so it stays as it is until a later pass. Thrown, it would
        // stop every pass here, and what is new in the bucket would never be listed.
        if (!(error instanceof S3Error || error instanceof NotStorageError)) throw error;
        return;
      }
    }
    // A HEAD's 404 has no body to show who answered (a tunnel whose service is down says the same),
    // so the delete lands only on a listing, which is S3's own word. The key itself sorts first.
    const { objects } = await io.client.list({ prefix: key, maxKeys: 1 });
    if (e.kind === 'file' ? objects.some((o) => o.key === key) : objects.length > 0) return;
    // A folder kept as an empty file of its name ({@link keptAsFile}) is still there.
    if (e.kind === 'folder' && (await listedObject(io, key.slice(0, -1)))?.size === 0) return;
    // Moved, and the call that moved it lost its notes: the item is at its new key, not gone.
    const movedTo = Object.keys(moves).find((k) => k !== key && moves[k]!.itemId === e.itemId);
    if ([...items].some(([k, other]) => k !== key && other.itemId === e.itemId)) return put(key, null);
    if (movedTo && (await exists(movedTo))) return;
    // What comes to this key next is another item.
    if (moves[key]) {
      delete moves[key];
      await writeJournal(io, MOVES, moves);
    }
    await land({ change: 'delete', connectionId: ctx.connection.id, itemId: e.itemId, kind: e.kind, path: e.path, name: e.name, reason: 'deleted' });
    await put(key, null);
    delete refused.items[key];
    changes++;
  };

  // ── folder checks: one level of a folder, instead of the pass ──
  // The pass keeps its cursor: a check lands only what it lists, and is never saved as progress.
  if (config.folders) {
    const checks: S3FolderCheck[] = [];
    for (const path of config.folders) {
      const before = changes;
      if (path && !validPath(path)) { checks.push({ path, changes: 0, complete: true, missing: true }); continue; }
      try {
        const keyPrefix = path ? `${prefix}${path}/` : prefix;
        const presented = new Set<string>();
        let token: string | undefined, listed = false, stopped = false;
        for (let page = 0; page < FOLDER_PAGES_PER_CHECK && !listed && !stopped; page++) {
          const res = await io.client.list({ prefix: keyPrefix, delimiter: '/', maxKeys: config.pageSize ?? PAGE_SIZE, ...(token ? { continuationToken: token } : {}) });
          for (const sub of res.prefixes) {
            const rel = sub.slice(prefix.length, -1);
            if (!rel || !validPath(rel) || ghost(sub, null)) continue;
            presented.add(sub);
            await ensureFolder(rel);
          }
          for (const obj of res.objects) {
            const rel = obj.key.slice(prefix.length);
            // The folder's own marker object (`path/`): the folder itself, not a child of it.
            if (!rel || rel.endsWith('/') || !validPath(rel)) continue;
            if (keptAsFile(obj)) {
              await landKeptFolder(obj, rel);
              presented.add(`${obj.key}/`);
              continue;
            }
            if (!(await landFile(obj, rel))) { stopped = true; break; }
            presented.add(obj.key);
          }
          token = res.nextContinuationToken;
          listed = !stopped && !res.truncated;
        }
        // Incomplete only when the download budget stopped it, so another call carries on; a listing
        // cut at the page cap is as far as a check goes (repeating it reads the same keys).
        let complete = !stopped;
        // Only a complete listing says which held children the folder no longer has.
        if (listed) {
          // A kept folder is not asked about: it stays whatever the storage says, and would hold up the check.
          const gone = [...items.entries()].filter(([key, e]) => !e.previousPath && !isKept(e) && dirOf(e.path) === path && e.path !== path && !presented.has(key)).map(([key]) => key);
          for (const key of gone.slice(0, FOLDER_VERIFY_PER_CHECK)) await verifyHeld(key);
          complete = gone.length <= FOLDER_VERIFY_PER_CHECK;
          // Of one never held there is only the warning to take away.
          for (const [key, item] of Object.entries(refused.items)) if (dirOf(item.path) === path && !presented.has(key) && !items.has(key)) delete refused.items[key];
        }
        checks.push({ path, changes: changes - before, complete });
      } catch (err) {
        checks.push({ path, changes: changes - before, complete: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
    const answered = new Set<string>();
    for (const check of checks) {
      const folder = check.path ? items.get(`${prefix}${check.path}/`)?.itemId : '';
      if (folder === undefined || !check.complete) continue;
      const notice = noticeOf(folder);
      if (notice) check.notice = notice;
      // The caller sends the answer after this returns, and it may not arrive: the next sweep confirms it.
      if (notice || refused.told[folder] !== undefined) refused.told[folder] = null;
      answered.add(folder);
    }
    await settleRefused(answered);
    return { changes, complete: true, folders: checks };
  }

  // ── the listing ──
  if (!pass.verify) {
    const from = pass.startAfter;
    const res = await io.client.list({ prefix, ...(pass.startAfter ? { startAfter: pass.startAfter } : {}), maxKeys: config.pageSize ?? PAGE_SIZE });
    for (const obj of res.objects) {
      const rel = obj.key.slice(prefix.length);
      const isFolder = rel.endsWith('/');
      const path = isFolder ? rel.slice(0, -1) : rel;
      if (!path) {
        pass.startAfter = obj.key;
        continue;
      }
      if (!validPath(path)) {
        pass.skipped++;
        pass.startAfter = obj.key;
        continue;
      }
      if (isFolder) { if (!ghost(obj.key, obj)) await ensureFolder(path); }
      else if (keptAsFile(obj)) await landKeptFolder(obj, path);
      else if (!(await landFile(obj, path))) {
        pass.changes += changes;
        await save({ pass });
        return { changes, complete: false };
      }
      pass.startAfter = obj.key;
    }
    if (res.truncated) {
      // The same page again would be asked for without end, and what follows it never read.
      if (pass.startAfter === from) throw new Error('The storage keeps listing the same page. It must support ListObjectsV2 with start-after.');
      pass.changes += changes;
      await save({ pass });
      return { changes, complete: false };
    }
    pass.verify = [...items.entries()].filter(([, e]) => e.seenIn !== pass.id).map(([key]) => key);
  }

  // ── held items the pass never presented: each checked on its own ──
  const queue = pass.verify;
  let checked = 0;
  while (queue.length && checked < (config.maxVerify ?? SYNC_VERIFY_PER_CALL)) {
    const key = queue.shift()!;
    if (!items.has(key)) continue;
    checked++;
    await verifyHeld(key);
  }
  pass.changes += changes;
  if (queue.length) {
    await save({ pass });
    return { changes, complete: false };
  }

  // A move whose new key this scope already held when the call began needs the journal no longer, once
  // no delivery of it can come again; sooner when the journal, one value of limited size, fills up.
  const age = (key: string) => nowOf(config).getTime() - Date.parse(moves[key]!.at);
  const many = Object.keys(moves).length > 100;
  const settled = Object.keys(moves).filter((key) => (committed.get(key) === moves[key]!.itemId && (many || age(key) > MOVE_UNDER_WAY_MS)) || age(key) > 24 * 60 * 60_000);
  if (settled.length) {
    for (const key of settled) delete moves[key];
    await writeJournal(io, MOVES, moves);
  }
  // Each object still there was refused again by this pass; what it did not find has nothing to show.
  for (const [key, item] of Object.entries(refused.items)) if (item.at < pass.startedAt && !items.has(key)) delete refused.items[key];
  delete binding.pass;
  await save({ lastSync: { syncedAt: nowOf(config).toISOString(), changes: pass.changes, skipped: pass.skipped } });
  return { changes, complete: true };
}

// ── writes ───────────────────────────────────────────────────────────────────

/** The object at `key` as S3 itself lists it. The key sorts before any other it begins. */
export async function listedObject(io: Io, key: string): Promise<S3Object | null> {
  return (await io.client.list({ prefix: key, maxKeys: 1 })).objects.find((o) => o.key === key) ?? null;
}

// ── a folder's empty twin ────────────────────────────────────────────────────

/** How long what was learned about the storage, or about one twin, is trusted before it is asked again. */
export const TWIN_RECHECK_MS = 60 * 60_000;
/** Kept in {@link CLEANED}. */
const CLEANED_KEPT = 50;

/**
 * Does the storage honour `If-Match` on a DELETE? Measured on an object of Canopy's own, made for the
 * purpose under a name nobody else knows: a delete on a wrong ETag must be refused with a 412. rclone
 * `serve s3` before 1.76 deletes it all the same, and so would delete a file that changed since it was
 * looked at. Kept for an hour, so that a storage server that is updated is soon taken at its word.
 */
export async function conditionalDeletes(io: Io): Promise<boolean> {
  if (io.conditionalDeletes !== undefined) return io.conditionalDeletes;
  const at = nowOf(io.options).getTime();
  const known = (await io.ctx.state.get(CONDITIONAL_DELETE)) as { honoured: boolean; at: number } | undefined;
  if (known && at - known.at < TWIN_RECHECK_MS) return (io.conditionalDeletes = known.honoured);
  const key = `${io.prefix}.canopy-check-${crypto.randomUUID()}`;
  const { etag } = await io.client.put(key, new TextEncoder().encode('canopy'), { ifNoneMatch: true });
  let honoured = false, failed = false;
  try {
    if (etag) {
      try {
        await io.client.delete(key, etag === '0'.repeat(32) ? '1'.repeat(32) : '0'.repeat(32));
      } catch (e) {
        if (!(e instanceof S3Error && [400, 412, 501].includes(e.status))) throw e;
        honoured = e.status === 412;
      }
    }
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    // The check's own object never stays: a later listing would show it as a file. Gone already where the
    // condition was ignored. No one else knows the name, so no condition is needed. When the check itself
    // failed, its error is the one told, and what this leaves is tried again by the next check.
    try {
      if (honoured) await io.client.delete(key, etag!);
      else if (await io.client.head(key)) await io.client.delete(key);
    } catch (e) {
      if (!failed) throw e;
    }
  }
  await io.ctx.state.put(CONDITIONAL_DELETE, { honoured, at });
  return (io.conditionalDeletes = honoured);
}

/**
 * - `removed`: it was an empty file and is gone.
 * - `unsafe`: the storage does not honour a condition on a delete, so nothing was asked of it.
 * - `changed`: it changed between the look and the delete, which the storage refused.
 * - `left`: it is not an empty file (any more), or a folder of that name holds something too.
 */
export type TwinOutcome = 'removed' | 'unsafe' | 'changed' | 'left';

/**
 * Remove the empty file at `key` (no trailing `/`), which stands where Canopy holds a folder of that name.
 * rclone `serve s3` before 1.76 saved a folder marker `name/` as such a file, and nothing can then be put
 * in the folder. Only an object of exactly 0 bytes goes, only with `If-Match` on the ETag just read, and
 * only on a storage that is known to honour that ({@link conditionalDeletes}). What was removed is kept
 * in {@link CLEANED}. A folder of that name lives on in Canopy: Canopy keeps it, empty or not.
 */
export async function removeFolderTwin(io: Io, key: string): Promise<TwinOutcome> {
  if (!(await conditionalDeletes(io))) return 'unsafe';
  const head = await io.client.head(key);
  if (!head || head.size !== 0 || !head.etag) return 'left';
  if ((await io.client.list({ prefix: `${key}/`, maxKeys: 1 })).objects.length) return 'left';
  try {
    await io.client.delete(key, head.etag);
  } catch (e) {
    if (e instanceof S3Error && e.status === 412) return 'changed';
    if (e instanceof S3Error && [400, 501].includes(e.status)) return 'unsafe';
    throw e;
  }
  const at = nowOf(io.options).getTime();
  // A listing from before may still have it: it is not landed again for that.
  const gone = ((await io.ctx.state.get(GONE)) ?? {}) as Gone;
  await io.ctx.state.put(GONE, { ...gone, [key]: { at, etag: head.etag, ...(head.lastModified ? { modified: head.lastModified } : {}) } });
  const cleaned = ((await io.ctx.state.get(CLEANED)) ?? []) as { key: string; etag: string; at: string }[];
  await io.ctx.state.put(CLEANED, [...cleaned, { key, etag: head.etag, at: new Date(at).toISOString() }].slice(-CLEANED_KEPT));
  console.info(`s3: removed the empty file '${key}' that stood where Canopy keeps a folder of that name (ETag ${head.etag})`);
  return 'removed';
}

/**
 * {@link removeFolderTwin}, at most once an hour for a twin that stays: one that can't be removed is not
 * asked about at every sync. A twin that changed is a new one.
 */
export async function tidyFolderTwin(io: Io, obj: S3Object, mayAsk: () => boolean = () => true): Promise<TwinOutcome | null> {
  const at = nowOf(io.options).getTime();
  const twins = ((await io.ctx.state.get(TWINS)) ?? {}) as Record<string, { etag: string; at: number; outcome: TwinOutcome }>;
  const last = twins[obj.key];
  if (last && last.etag === obj.etag && at - last.at < TWIN_RECHECK_MS) return null;
  // Asked only now, so that a twin tried within the hour does not use up what a call may ask.
  if (!mayAsk()) return null;
  const outcome = await removeFolderTwin(io, obj.key);
  for (const [key, twin] of Object.entries(twins)) if (at - twin.at >= TWIN_RECHECK_MS) delete twins[key];
  if (outcome === 'removed') delete twins[obj.key];
  else twins[obj.key] = { etag: obj.etag, at, outcome };
  await io.ctx.state.put(TWINS, Object.keys(twins).length ? twins : null);
  return outcome;
}

/**
 * After a 412 on a create-only PUT: this write's own object, or `null` for someone else's. What
 * follows a `null` is final (a refusal, or another name), so a HEAD that does not carry the tag
 * must describe the object S3 lists, and not be the word of something in front of the storage.
 */
async function ownOrTaken(io: Io, key: string, tag: string) {
  const head = await io.client.head(key, [WRITE_TAG]);
  if (head?.meta[WRITE_TAG] === tag) return head;
  const listed = await listedObject(io, key);
  if (head ? !listed || (head.etag && listed.etag ? head.etag !== listed.etag : head.size !== listed.size) : listed) throw new Error(`The storage gave two different answers about '${key}'; trying again`);
  return null;
}

/** The object an earlier request for this very attachment made, still with its content: a retry adds no second one. */
async function sameWrite(io: Io, key: string, attachmentId: string, body: Uint8Array) {
  const head = await io.client.head(key, [WRITE_TAG]);
  if (!head || head.meta[WRITE_TAG]?.split(':')[1] !== attachmentId || head.size !== body.length) return null;
  const there = await io.client.get(key, head.etag || undefined, head.size, head.lastModified);
  if (!there) throw new Error(`'${key}' changed in the bucket while it was being read; trying again`);
  return sameBytes(there, body) ? head : null;
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);

/**
 * This file's own attachment, `null` for one that is gone, or `'other'`: another file's. A delivery may read only the file its event names, and the
 * platform refuses the rest with an error: `permission_denied` from a local host, a plain 403 from a
 * hosted one. Asking again never changes that, so it is an answer; any other error is retried.
 */
async function ownAttachment(io: Io, id: string) {
  try {
    return await io.ctx.attachments.open(id);
  } catch (e) {
    const code = errorCodeOf(e);
    if (code === 'permission_denied' || code === 'forbidden' || (e as { status?: unknown } | null)?.status === 403) return 'other' as const;
    throw e;
  }
}

/**
 * Is what the bucket has at `key` content Canopy wrote or copied for this very file, unchanged since?
 *
 * Normally the ETag says so: it is the one held for this key, and the held content is this file's in
 * Canopy (an attachment that landed, or its own write). An object only listed has neither. A key can
 * hold another file's: bound to one of its own subfolders, a space's root file and the subfolder's
 * have the same key until the sync has moved them.
 *
 * Where the ETag can't say (the note of an earlier write was lost, or the server gives none) the
 * object itself is read and compared with the attachments that could be it: the one its write tag
 * names, and the held one. Only this file's own can be opened, so a match is a version in this file's
 * history. The tag alone proves nothing: an edit behind S3's back, on the NAS itself, may
 * leave it in place.
 */
async function isKnown(io: Io, key: string, head: S3Head, file: string | undefined): Promise<boolean> {
  const held = await getItem(io, key);
  const landed = held && !held.tooLarge ? held.echo?.id ?? held.attachmentId : null;
  if (landed && head.etag && held!.etag === head.etag) {
    return held!.file && file ? held!.file === file : (await ownAttachment(io, landed)) !== 'other';
  }
  if (head.size > FILE_SOURCE_MAX_FILE_BYTES) return false;
  const tagged = head.meta[WRITE_TAG]?.split(':')[1];
  let there: Uint8Array | null = null;
  for (const id of new Set([tagged, landed])) {
    const ours = id ? await ownAttachment(io, id) : null;
    if (!ours || ours === 'other' || ours.body.length !== head.size) continue;
    there ??= await io.client.get(key, head.etag || undefined, head.size, head.lastModified);
    if (!there) throw new Error(`'${key}' changed in the bucket while it was being read; trying again`);
    if (sameBytes(ours.body, there)) return true;
  }
  return false;
}

/**
 * Write over the object at `key`, or where there is none. Never over content {@link isKnown} does not
 * know: that is refused, as a taken name is. Returns the new ETag.
 *
 * The PUT is conditional on the ETag just read. A server may ignore that header, which leaves the
 * moment between the HEAD and the PUT open to another writer. One that rejects it must not fail the
 * save for ever: if the object is still the one that was checked, it is written without the condition.
 */
async function replaceKnown(
  io: Io, key: string, path: string, tag: string, file: string | undefined,
  put: (key: string, when: { ifNoneMatch?: boolean; ifMatch?: string }) => Promise<{ etag: string | null }>,
): Promise<string | null> {
  const taken = () => new ConnectorRefusal(`'${path}' already exists in the bucket with content that is not this file's`);
  const head = await io.client.head(key, [WRITE_TAG]);
  // Redelivered after it succeeded (a lost answer, or a later file of the event failed): the object
  // is already this write's, so it is not written again.
  if (head?.meta[WRITE_TAG] === tag) return head.etag;
  if (!head) {
    // A 404 may be a tunnel's, so "nothing there" is left for the storage to say: create-only.
    try {
      return (await put(key, { ifNoneMatch: true })).etag;
    } catch (e) {
      if (!(e instanceof S3Error && e.status === 412)) throw e;
      const own = await ownOrTaken(io, key, tag);
      if (own) return own.etag;
      // There after all: the next try reads it, and replaces or refuses it for what it is.
      throw new Error(`The storage gave two different answers about '${key}'; trying again`);
    }
  }
  if (!(await isKnown(io, key, head, file))) {
    // Final, so the HEAD must describe the object S3 lists, and not be a login page's.
    const own = await ownOrTaken(io, key, tag);
    if (own) return own.etag;
    throw taken();
  }
  if (!head.etag) return (await put(key, {})).etag;
  try {
    return (await put(key, { ifMatch: head.etag })).etag;
  } catch (e) {
    // No answer from the storage's address says nothing about the condition.
    if (!(e instanceof S3Error || e instanceof NotStorageError)) throw e;
    // Someone else is writing it right now: the condition works, and its answer is to look again.
    if (e instanceof S3Error && e.code === 'ConditionalRequestConflict') throw new Error(`'${key}' is being changed in the bucket; trying again`);
    const now = await io.client.head(key, [WRITE_TAG]);
    if (now?.meta[WRITE_TAG] === tag) return now.etag;
    // Changed or gone since it was checked: the next try looks again.
    if (now?.etag !== head.etag || now.size !== head.size) throw new Error(`'${key}' changed in the bucket while it was being written; trying again`);
    return (await put(key, {})).etag;
  }
}

export async function writeFiles(io: Io, event: DomainEvent): Promise<void> {
  const payload = fileSourceWriteRequest.parse(event.payload);
  const directory = payload.directory.split('/').map((s) => s.trim()).filter(Boolean).join('/');
  if (directory && !validPath(directory)) throw new ConnectorRefusal(`'${payload.directory}' is not a valid folder`);
  for (const f of payload.files) {
    const opened = await io.ctx.attachments.open(f.attachmentId);
    if (!opened) throw new ConnectorRefusal(`attachment ${f.attachmentId} is not one this event's entity holds`);
    if (opened.record.size !== f.size || opened.body.length !== f.size) {
      throw new ConnectorRefusal(`attachment ${f.attachmentId} is not the ${f.size} bytes the event declared`);
    }
    const wanted = (f.name ?? opened.record.filename).trim().replace(/[/\\]/g, '-');
    if (!validSegment(wanted)) throw new ConnectorRefusal(`'${wanted}' is not a valid file name`);
    const tag = `${event.id}:${f.attachmentId}`;
    const put = (key: string, when: { ifNoneMatch?: boolean; ifMatch?: string }) =>
      io.client.put(key, opened.body, { contentType: opened.contentType, ...when, meta: { [WRITE_TAG]: tag } });

    let name = wanted;
    let etag: string | null = null;
    if (payload.conflict === 'replace') {
      etag = await replaceKnown(io, `${io.prefix}${join(directory, name)}`, join(directory, name), tag, event.entity?.entityId, put);
    } else {
      for (let n = 0; ; n++) {
        if (n > 0 && (payload.conflict === 'fail' || n > MAX_RENAME)) {
          throw new ConnectorRefusal(`'${join(directory, wanted)}' already exists in the bucket`);
        }
        name = n === 0 ? wanted : withSuffix(wanted, String(n));
        const key = `${io.prefix}${join(directory, name)}`;
        try {
          etag = (await put(key, { ifNoneMatch: true })).etag;
          break;
        } catch (e) {
          if (!(e instanceof S3Error && e.status === 412)) throw e;
          const own = (await ownOrTaken(io, key, tag)) ?? (await sameWrite(io, key, f.attachmentId, opened.body));
          if (own) {
            etag = own.etag;
            break;
          }
        }
      }
    }
    // Written under another name ('rename' found the name taken), the object is not the vertical's
    // file: the sync lands it as a new item from its own bytes, never with this file's attachment.
    // The folders it was put in are filled in Canopy all the same.
    if (name !== wanted) {
      await landParents(io, join(directory, name));
      continue;
    }
    const key = `${io.prefix}${join(directory, name)}`;
    const held = await getItem(io, key);
    const r = opened.record;
    if (!etag) {
      // A server without ETags: its size and date stand for this version, as in a listing.
      const made = await io.client.head(key, [WRITE_TAG]);
      if (made?.meta[WRITE_TAG] === tag && made.lastModified) etag = `${made.size}@${made.lastModified}`;
    }
    const entry: ItemEntry = {
      kind: 'file', itemId: held?.itemId ?? itemIdFor(key, await readItems(io), (await readJournal<Moves>(io, MOVES)) ?? {}), path: join(directory, name), name, size: f.size,
      attachmentId: held?.attachmentId ?? null,
      ...(event.entity ? { file: event.entity.entityId } : {}),
      ...(etag ? { etag } : {}),
      ...(held?.seenIn ? { seenIn: held.seenIn } : {}),
      echo: { id: r.id, filename: r.filename, contentType: r.contentType, size: r.size, sha256: r.sha256 },
      madeAt: nowOf(io.options).getTime(),
      replaced: [...(held?.echo ? held.replaced ?? [] : []), ...(held?.etag && held.etag !== etag ? [held.etag] : [])].slice(-10),
    };
    await putItem(io, key, entry);
    if (event.entity) await landWrite(io, entry, entry.echo!, held);
    else await landParents(io, entry.path);
  }
}

/**
 * Land the folders above `path` that the space does not hold yet: what is in one makes it there. Without
 * them a file would be known to be at the storage in a folder that is not, and the folder could then not
 * be moved or deleted with it. False when the vertical can't take one; the sync then says why.
 */
export async function landParents(io: Io, path: string): Promise<boolean> {
  const parts = path.split('/').slice(0, -1);
  for (let n = 1; n <= parts.length; n++) {
    const folder = parts.slice(0, n).join('/'), key = `${io.prefix}${folder}/`;
    const held = await getItem(io, key);
    if (held) {
      // Filled in Canopy: from now on it stays when the storage has nothing of it, until a person deletes it.
      if (held.kind === 'folder' && !isKept(held)) await putItem(io, key, { ...held, kept: true } satisfies ItemEntry);
      continue;
    }
    const itemId = itemIdFor(key, await readItems(io), (await readJournal<Moves>(io, MOVES)) ?? {});
    try {
      await io.ctx.land(fileSourceChange.parse({
        change: 'upsert', connectionId: io.ctx.connection.id, itemId, kind: 'folder', path: folder, name: baseName(folder),
        previousPath: null, size: null, contentType: null, lastModifiedAt: null, webUrl: null, content: null,
      }));
    } catch (error) {
      if (!aboutTheItem(error)) throw error;
      return false;
    }
    await putItem(io, key, { kind: 'folder', itemId, path: folder, name: baseName(folder), attachmentId: null, madeAt: nowOf(io.options).getTime(), kept: true } satisfies ItemEntry);
  }
  return true;
}

/**
 * Tell the vertical that the storage has this write: its file is there from now on, whatever the next
 * listing says. The entry keeps its `echo`, so the sync that lists it lands the same again, which
 * changes nothing. What the vertical can't take yet is left to that sync, which says why.
 */
async function landWrite(io: Io, entry: ItemEntry, attachment: AttachmentPick, held: ItemEntry | undefined) {
  if (!(await landParents(io, entry.path))) return;
  const about = { connectionId: io.ctx.connection.id, itemId: entry.itemId, kind: 'file', path: entry.path, name: entry.name };
  try {
    const answer = await io.ctx.land<{ current?: { attachmentId?: string | null; landed?: boolean } | null } | null>(fileSourceChange.parse({
      ...about, change: 'upsert', previousPath: held?.previousPath ?? null, size: attachment.size, contentType: contentTypeOf(entry.name), lastModifiedAt: null, webUrl: null, content: 'follows',
    }));
    const current = answer?.current;
    await io.ctx.land(fileSourceChange.parse({
      ...about, change: 'content', attachment, replaces: current?.landed ? current.attachmentId ?? null : held?.echo?.id ?? held?.attachmentId ?? null,
    }));
  } catch (error) {
    if (!aboutTheItem(error)) throw error;
  }
}

// ── bytes ────────────────────────────────────────────────────────────────────

const CONTENT_TYPES: Record<string, string> = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  heic: 'image/heic', svg: 'image/svg+xml', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json',
  xml: 'application/xml', html: 'text/html', eml: 'message/rfc822', mp4: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', zip: 'application/zip',
};
export function contentTypeOf(name: string): string | null {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? (CONTENT_TYPES[name.slice(dot + 1).toLowerCase()] ?? null) : null;
}
