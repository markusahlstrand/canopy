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
 *   zero-byte `name/` marker object (which is also how {@link S3_ITEMS_EVENT} `mkdir` makes one).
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
 *   `s3.items-requested` deletes, moves (rename is a move) and makes folders: the shared contract has
 *   no words for those yet, so this package names them in {@link s3ItemsRequest}.
 * - **No echo.** A file written from the vertical is recorded with the vertical's own attachment, so
 *   the sync adopts it by landing that attachment as its content instead of downloading the bytes
 *   it just wrote.
 */
import { z } from 'zod';
import {
  errorCodeOf,
  FILE_SOURCE_MAX_FILE_BYTES,
  fileSourceChange,
  fileSourceUpsertAnswer,
  fileSourceWriteRequest,
  isScopeGateRefusal,
  type DomainEvent,
  type FileSourceChange,
} from '@substrat-run/contracts';
import { connectorUploadBody, ConnectorRefusal, type ScopedConnectionContext } from '@substrat-run/kernel';
import { NotStorageError, S3Error, type S3Client, type S3Head, type S3Object } from './client.js';
import { clientFor, nowOf, s3Secret, type S3Options } from './connection.js';
import { sha256Hex } from './sigv4.js';

// ── the public contract ──────────────────────────────────────────────────────

/** The event a vertical emits to put files in its bound prefix. Payload: `fileSourceWriteRequest`. */
export const S3_FILES_EVENT = 's3.files-requested';
/** The event a vertical emits to delete, move or create items. Payload: {@link s3ItemsPayload}. */
export const S3_ITEMS_EVENT = 's3.items-requested';

const relPath = z.string().trim().min(1).max(1024);
/** What a vertical asks of the bucket beyond adding files. Paths are relative to the bound prefix. */
export const s3ItemsRequest = z.discriminatedUnion('op', [
  z.object({ op: z.literal('delete'), items: z.array(z.object({ path: relPath, kind: z.enum(['file', 'folder']) })).min(1).max(20) }),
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
/** Bytes one call reads back to confirm copies; what is left is asked again. */
export const COPY_CHECK_BYTES = 50 * 1024 * 1024;
/** Objects a folder move may hold: each is a copy and a delete, inside one call's outbound ceiling. */
export const MAX_MOVE_OBJECTS = 40;
/** Objects one delivery of a folder delete removes; a bigger folder finishes over retries. */
export const DELETES_PER_CALL = 80;
/** More items newly refused in one pass than this is not about the items: the sync fails as a whole. */
export const MAX_REFUSED = 50;
/** Names `rename` tries before it gives up. */
const MAX_RENAME = 20;
/** The metadata header (after `x-amz-meta-`) that says which write made an object. */
export const WRITE_TAG = 'canopy-write';

// ── state ────────────────────────────────────────────────────────────────────

const BINDING = 's3:binding';
const ITEM = 's3:item:';
/** Durable (through the journal operation): new key → the item id it carries over. */
const MOVES = 's3:moves';
const REFUSED = 's3:refused';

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

interface ItemEntry {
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
  /**
   * The vertical may have let go of its copy since: it is told the bucket holds the content only
   * after a call that saved this note, so a folder backed up later always gets its copy back.
   */
  offered?: boolean;
  /** Moved through a write and not landed at its new path yet. */
  previousPath?: string;
}

type Moves = Record<string, { itemId: string; at: string }>;

/** Platform-fenced state plus the durable journal, for both the sweep and the dispatch. */
interface Io {
  ctx: ScopedConnectionContext;
  client: S3Client;
  prefix: string;
  journalOperation: string;
  options: S3Options & Pick<S3SyncConfig, 'copyFactsOperation'>;
}

const itemKey = (key: string) => `${ITEM}${key}`;

async function readJournal<T>(io: Io, key: string): Promise<T | undefined> {
  const res = await io.ctx.invoke<{ value: unknown }>(io.journalOperation, { key });
  return (res?.value ?? undefined) as T | undefined;
}
const writeJournal = (io: Io, key: string, value: unknown) => io.ctx.invoke(io.journalOperation, { key, value });

async function readItems(io: Io): Promise<Map<string, ItemEntry>> {
  const items = new Map<string, ItemEntry>();
  for (const row of await io.ctx.state.list(ITEM)) {
    const key = row.key.slice(ITEM.length);
    if (key.startsWith(io.prefix) && row.value && typeof row.value === 'object') items.set(key, row.value as ItemEntry);
  }
  return items;
}

// ── naming ───────────────────────────────────────────────────────────────────

/** `''` → `''`, `/a/b/` → `a/b/`: a prefix always ends in `/` unless it is the whole bucket. */
export function normalizePrefix(folder: string): string {
  const clean = folder.split('/').map((s) => s.trim()).filter(Boolean).join('/');
  return clean ? `${clean}/` : '';
}

const validSegment = (s: string) => s.trim().length > 0 && s !== '.' && s !== '..' && !s.includes('\\');
const validPath = (path: string) => path.split('/').every(validSegment);
const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const dirOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

/** `Report.pdf` + `2` → `Report (2).pdf`. */
export function withSuffix(name: string, suffix: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (${suffix})${name.slice(dot)}` : `${name} (${suffix})`;
}

function cleanRel(path: string, what: string): string {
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
const covers = (folder: string, path: string) => folder === '' || path === folder || path.startsWith(`${folder}/`);
/**
 * A path as backup folders are named: each segment trimmed. A key may hold ` Papers/` while the
 * folder is stored as `Papers`, so a listed path is matched in the same form; the key itself is
 * never changed.
 */
const matchForm = (path: string) => path.split('/').map((s) => s.trim()).filter(Boolean).join('/');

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
  await clientFor(ctx.fetch, s3Secret.parse({ ...ctx.secret }), options).list({ prefix, maxKeys: 1 });
  // `canUpload`: the drive gates uploads on it (a3doc's role may forbid them). S3 has no such role
  // to read; a key without write access is refused per write instead.
  return { folder: prefix.replace(/\/$/, ''), prefix, canUpload: true, ...(backup ? { backup } : {}) };
}

function prefixOf(ctx: ScopedConnectionContext): string {
  const p = ctx.scope.options.prefix;
  if (typeof p !== 'string') throw new Error('s3 binding has no resolved prefix');
  return p;
}

/** The binding's backup folders as `bind` stored them; `undefined` = a binding from before them, copied whole. */
function backupOf(ctx: ScopedConnectionContext): string[] | undefined {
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
/**
 * What a vertical gives the sync. `copyFactsOperation` answers `{ attachmentId, keep? }` with
 * `{ facts: { fileId, sha256, size, held } | null }`, for a vertical that removes copies.
 */
export type S3SyncConfig = { journalOperation: string; showRefused?: S3ShowRefused; copyFactsOperation?: string } & S3Options;

/** A refusal about one item, not the call: the vertical would not take it as it is. */
const aboutTheItem = (error: unknown) => !isScopeGateRefusal(error) && ['conflict', 'validation_failed'].includes(errorCodeOf(error) ?? '');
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
  /** What a key is called to the vertical: the id it already has, one a move carried over, or the key. */
  const idOf = (key: string) => items.get(key)?.itemId ?? moves[key]?.itemId ?? key;
  let changes = 0;

  const land = (change: FileSourceChange) => ctx.land(fileSourceChange.parse(change));
  const put = async (key: string, entry: ItemEntry | null) => {
    await ctx.state.put(itemKey(key), entry);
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
    const entry: ItemEntry = { kind: 'folder', itemId: idOf(key), path, name: baseName(path), attachmentId: null, seenIn: pass.id };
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

  let downloads = 0;
  const maxDownloads = config.maxDownloads ?? (config.folders ? FOLDER_DOWNLOADS_PER_CALL : SYNC_DOWNLOADS_PER_CALL);
  const backup = backupOf(ctx);
  /** How far {@link tryFile} got with a file the vertical then refused. */
  interface Attempt { landed?: ItemEntry; content?: RefusedItem['content'] }
  /**
   * Land one object and the folder it is in; false (and nothing done) when its bytes would go over
   * this call's budget. A refusal of this file alone is kept, and the sync carries on.
   */
  const landFile = async (obj: S3Object, path: string): Promise<boolean> => {
    const { key } = obj, dir = dirOf(path), attempt: Attempt = {};
    if (dir && !(await ensureFolder(dir))) {
      await present(key);
      return true;
    }
    try {
      if (!(await tryFile(obj, path, attempt))) return false;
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
  const tryFile = async (obj: S3Object, path: string, attempt: Attempt): Promise<boolean> => {
    const held = items.get(obj.key), before = refused.items[obj.key];
    // A server that lists no ETag still shows an edit by its size and date.
    const version = obj.etag || `${obj.size}@${obj.lastModified}`;
    const tooLarge = obj.size > FILE_SOURCE_MAX_FILE_BYTES;
    const copy = backedUp(backup, path);
    let unchanged = !!held && !held.echo && held.etag === version && !!held.tooLarge === tooLarge
      && (tooLarge || !!held.attachmentId || (!copy && !!held.atSource));
    // Backed up again, and the copy may have gone meanwhile: then it is fetched like a new one.
    if (unchanged && copy && held!.offered && held!.attachmentId) {
      const facts = await copyFacts(io, held!.attachmentId, true);
      if (facts?.held) {
        const { offered: _kept, ...rest } = held!;
        await put(obj.key, rest);
      } else unchanged = false;
    }
    const known = items.get(obj.key);
    if (unchanged && !held!.previousPath) {
      if (known!.seenIn !== pass.id) await put(obj.key, { ...known!, seenIn: pass.id });
      return true;
    }
    if (unchanged && held) {
      // Moved through a write: the same content at its new path.
      await land({
        change: 'upsert', connectionId: ctx.connection.id, itemId: held.itemId, kind: 'file', path, name: baseName(path),
        previousPath: held.previousPath!, size: obj.size, contentType: contentTypeOf(path), lastModifiedAt: obj.lastModified, webUrl: null,
        content: tooLarge ? 'too-large' : held.attachmentId ? 'unchanged' : null,
      });
      changes++;
      const { previousPath: _landed, ...rest } = known!;
      await put(obj.key, { ...rest, path, name: baseName(path), seenIn: pass.id });
      return true;
    }
    let echo = held?.echo && held.etag === version ? held.echo : undefined;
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
      kind: 'file', itemId: idOf(obj.key), path, name, etag: version, size: obj.size,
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
            entity: target.data.entity, filename: name, contentType: contentType ?? 'application/octet-stream', visibility: 'internal', body: connectorUploadBody(bytes),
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
    if (e.kind === 'file' && (await io.client.head(key)) !== null) return;
    // A HEAD's 404 has no body to show who answered (a tunnel whose service is down says the same),
    // so the delete lands only on a listing, which is S3's own word. The key itself sorts first.
    const { objects } = await io.client.list({ prefix: key, maxKeys: 1 });
    if (e.kind === 'file' ? objects.some((o) => o.key === key) : objects.length > 0) return;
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
            if (!rel || !validPath(rel)) continue;
            presented.add(sub);
            await ensureFolder(rel);
          }
          for (const obj of res.objects) {
            const rel = obj.key.slice(prefix.length);
            // The folder's own marker object (`path/`): the folder itself, not a child of it.
            if (!rel || rel.endsWith('/') || !validPath(rel)) continue;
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
          const gone = [...items.entries()].filter(([key, e]) => !e.previousPath && dirOf(e.path) === path && e.path !== path && !presented.has(key)).map(([key]) => key);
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
      if (isFolder) await ensureFolder(path);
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

  // A move whose new key this scope already held when the call began needs the journal no longer.
  const settled = Object.keys(moves).filter((key) => committed.get(key) === moves[key]!.itemId);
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

export async function dispatchS3Context(ctx: ScopedConnectionContext, event: DomainEvent, config: S3SyncConfig): Promise<void> {
  const io: Io = { ctx, client: clientFor(ctx.fetch, s3Secret.parse({ ...ctx.secret }), config), prefix: prefixOf(ctx), journalOperation: config.journalOperation, options: config };
  if (event.type === S3_FILES_EVENT) return writeFiles(io, event);
  if (event.type === S3_ITEMS_EVENT) {
    const req = s3ItemsPayload.parse(event.payload).request;
    if (req.op === 'delete') return deleteItems(io, req.items);
    if (req.op === 'mkdir') return makeFolder(io, cleanRel(req.path, 'folder'));
    return req.kind === 'file' ? moveFile(io, cleanRel(req.from, 'source'), cleanRel(req.to, 'target')) : moveFolder(io, cleanRel(req.from, 'source'), cleanRel(req.to, 'target'));
  }
  throw new ConnectorRefusal(`s3 does not handle '${event.type}'`);
}

/** The object at `key` as S3 itself lists it. The key sorts before any other it begins. */
async function listedObject(io: Io, key: string): Promise<S3Object | null> {
  return (await io.client.list({ prefix: key, maxKeys: 1 })).objects.find((o) => o.key === key) ?? null;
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

/**
 * The object at `key`, or `null` when it is not in the bucket, for a decision that is final either
 * way. S3's listing has the word, since a HEAD's 404 or 200 may be a tunnel's or a login page's. A
 * HEAD must agree that it is gone, for a server whose listing lags behind.
 */
async function findObject(io: Io, key: string): Promise<S3Object | null> {
  const listed = await listedObject(io, key);
  if (!listed && (await io.client.head(key))) throw new Error(`The storage gave two different answers about '${key}'; trying again`);
  return listed;
}

interface CopyFacts { fileId: string; sha256: string; size: number; held: boolean }
/** What the vertical knows of a content it has or had; null where it keeps no such record. */
async function copyFacts(io: Io, attachmentId: string, keep = false): Promise<CopyFacts | null> {
  const { copyFactsOperation } = io.options;
  if (!copyFactsOperation) return null;
  return (await io.ctx.invoke<{ facts: CopyFacts | null }>(copyFactsOperation, { attachmentId, ...(keep ? { keep } : {}) })).facts;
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
 * history. One whose bytes the vertical let go of is compared by the hash it kept. The tag alone proves nothing: an edit behind S3's back, on the NAS itself, may
 * leave it in place.
 */
async function isKnown(io: Io, key: string, head: S3Head, file: string | undefined): Promise<boolean> {
  const held = (await io.ctx.state.get(itemKey(key))) as ItemEntry | undefined;
  const landed = held && !held.tooLarge ? held.echo?.id ?? held.attachmentId : null;
  if (landed && head.etag && held!.etag === head.etag) {
    if (held!.file && file) return held!.file === file;
    const own = await ownAttachment(io, landed), facts = own ? null : await copyFacts(io, landed);
    return own !== 'other' && (!facts || !file || facts.fileId === file);
  }
  if (head.size > FILE_SOURCE_MAX_FILE_BYTES) return false;
  const tagged = head.meta[WRITE_TAG]?.split(':')[1];
  let there: Uint8Array | null = null;
  for (const id of new Set([tagged, landed])) {
    const ours = id ? await ownAttachment(io, id) : null;
    // Its bytes are gone here, not what they were.
    const facts = id && !ours ? await copyFacts(io, id) : null;
    if (facts && facts.fileId !== file) continue;
    if (ours === 'other' || (ours ? ours.body.length : facts?.size) !== head.size) continue;
    there ??= await io.client.get(key, head.etag || undefined, head.size, head.lastModified);
    if (!there) throw new Error(`'${key}' changed in the bucket while it was being read; trying again`);
    if (ours ? sameBytes(ours.body, there) : (await sha256Hex(there)) === facts!.sha256) return true;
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

async function writeFiles(io: Io, event: DomainEvent): Promise<void> {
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
          const own = await ownOrTaken(io, key, tag);
          if (own) {
            etag = own.etag;
            break;
          }
        }
      }
    }
    // Written under another name ('rename' found the name taken), the object is not the vertical's
    // file: the sync lands it as a new item from its own bytes, never with this file's attachment.
    if (name !== wanted) continue;
    const key = `${io.prefix}${join(directory, name)}`;
    const held = (await io.ctx.state.get(itemKey(key))) as ItemEntry | undefined;
    const r = opened.record;
    await io.ctx.state.put(itemKey(key), {
      kind: 'file', itemId: held?.itemId ?? key, path: join(directory, name), name, size: f.size,
      attachmentId: held?.attachmentId ?? null,
      ...(event.entity ? { file: event.entity.entityId } : {}),
      ...(etag ? { etag } : {}),
      ...(held?.seenIn ? { seenIn: held.seenIn } : {}),
      echo: { id: r.id, filename: r.filename, contentType: r.contentType, size: r.size, sha256: r.sha256 },
    } satisfies ItemEntry);
  }
}

// ── copies the vertical may let go of ────────────────────────────────────────

/** A copy the vertical asks about: the bucket must hold the very same bytes before it goes. */
export interface S3CopyCheck { attachmentId: string; itemId: string; sha256: string; size: number; shown: boolean }
/** See the vertical's own words for these. Only `same` ever lets a copy go. */
export type S3CopyAnswer = { attachmentId: string; answer: 'same' | 'again' | 'kept' | 'different'; etag?: string };

/**
 * Is each content in the bucket, outside every backup folder?
 *
 * The object itself is read back and hashed. Nothing less says so on every server: a listing or a
 * HEAD may be minutes old, a write tag may be lost or left on other content, and an ETag may be
 * missing. A binding that copies everything keeps every copy.
 *
 * An earlier version's content is in no bucket; for it the answer says only that the file's newest is.
 */
export async function checkS3CopiesContext(ctx: ScopedConnectionContext, copies: readonly S3CopyCheck[], config: S3SyncConfig): Promise<S3CopyAnswer[]> {
  const io: Io = { ctx, client: clientFor(ctx.fetch, s3Secret.parse({ ...ctx.secret }), config), prefix: prefixOf(ctx), journalOperation: config.journalOperation, options: config };
  const backup = backupOf(ctx), items = await readItems(io), answers: S3CopyAnswer[] = [];
  const byId = new Map([...items].map(([key, entry]) => [entry.itemId, { key, entry }]));
  let read = 0;
  for (const copy of copies) {
    if (read >= COPY_CHECK_BYTES) break;
    const say = (answer: S3CopyAnswer['answer'], etag?: string) => answers.push({ attachmentId: copy.attachmentId, answer, ...(etag ? { etag } : {}) });
    const held = byId.get(copy.itemId);
    if (!held || held.entry.kind !== 'file' || held.entry.echo || held.entry.previousPath || held.entry.tooLarge) { say('different'); continue; }
    const { key, entry } = held;
    if (backedUp(backup, key.slice(io.prefix.length))) { say('kept'); continue; }
    if (copy.shown ? entry.attachmentId !== copy.attachmentId : !entry.attachmentId && !entry.atSource) { say('different'); continue; }
    if (copy.shown && !entry.offered) {
      await ctx.state.put(itemKey(key), { ...entry, offered: true });
      say('again');
      continue;
    }
    const listed = await listedObject(io, key);
    if (!listed || (copy.shown && listed.size !== copy.size)) { say('different'); continue; }
    read += listed.size;
    const bytes = await io.client.get(key, listed.etag || undefined, listed.size, listed.lastModified);
    // Gone, or changed between the two answers.
    if (!bytes) { say('different'); continue; }
    if (copy.shown && (bytes.length !== copy.size || (await sha256Hex(bytes)) !== copy.sha256)) { say('different'); continue; }
    say('same', listed.etag || undefined);
  }
  return answers;
}

async function makeFolder(io: Io, path: string): Promise<void> {
  try {
    await io.client.put(`${io.prefix}${path}/`, new Uint8Array(0), { ifNoneMatch: true });
  } catch (e) {
    // Already there is what was asked for.
    if (!(e instanceof S3Error && e.status === 412)) throw e;
  }
}

/** Every object under `keyPrefix`, up to `limit` (and whether there were more). */
async function objectsUnder(io: Io, keyPrefix: string, limit: number) {
  const objects: S3Object[] = [];
  let token: string | undefined, truncated = false;
  do {
    const res = await io.client.list({ prefix: keyPrefix, maxKeys: Math.min(1000, limit + 1 - objects.length), ...(token ? { continuationToken: token } : {}) });
    objects.push(...res.objects);
    truncated = res.truncated;
    token = truncated ? res.nextContinuationToken : undefined;
  } while (token && objects.length <= limit);
  return { objects: objects.slice(0, limit), more: objects.length > limit || truncated };
}

/**
 * Land the delete of a held item and forget it. Without the landing the vertical would keep the
 * item: the sync's verify step only asks about items it still holds.
 */
async function landRemoved(io: Io, key: string) {
  const held = (await io.ctx.state.get(itemKey(key))) as ItemEntry | undefined;
  if (!held) return;
  await io.ctx.land(fileSourceChange.parse({ change: 'delete', connectionId: io.ctx.connection.id, itemId: held.itemId, kind: held.kind, path: held.path, name: held.name, reason: 'deleted' }));
  await io.ctx.state.put(itemKey(key), null);
}

async function deleteItems(io: Io, list: { path: string; kind: 'file' | 'folder' }[]): Promise<void> {
  let budget = DELETES_PER_CALL;
  for (const item of list) {
    const path = cleanRel(item.path, item.kind);
    // What was removed stays removed; the redelivery carries on from what is left.
    if (budget <= 0) throw new Error(`more items to delete; continuing on the next delivery`);
    if (item.kind === 'file') {
      const key = `${io.prefix}${path}`;
      await io.client.delete(key);
      await landRemoved(io, key);
      budget--;
      continue;
    }
    const folderKey = `${io.prefix}${path}/`;
    const { objects, more } = await objectsUnder(io, folderKey, budget);
    for (const { key } of objects) {
      await io.client.delete(key);
      await landRemoved(io, key);
    }
    budget -= objects.length;
    if (more) throw new Error(`folder '${path}' has more objects to delete; continuing on the next delivery`);
    // Folders implied by the keys (and any held item no longer in the bucket) go with it.
    const held = (await io.ctx.state.list(itemKey(folderKey))).map((row) => row.key.slice(ITEM.length));
    for (const key of held.sort((a, b) => b.length - a.length)) await landRemoved(io, key);
  }
}

async function recordMoves(io: Io, pairs: [to: string, itemId: string][]) {
  const moves = (await readJournal<Moves>(io, MOVES)) ?? {};
  const at = nowOf(io.options).toISOString();
  // A day-old entry has been through a sync long since; dropping it keeps the journal small.
  const cutoff = Date.parse(at) - 24 * 60 * 60 * 1000;
  for (const [key, m] of Object.entries(moves)) if (Date.parse(m.at) < cutoff) delete moves[key];
  for (const [to, itemId] of pairs) moves[to] = { itemId, at };
  await writeJournal(io, MOVES, moves);
}

/** Carry a held entry to its new key, keeping its id. */
async function moveEntry(io: Io, from: string, to: string, path: string) {
  const held = (await io.ctx.state.get(itemKey(from))) as ItemEntry | undefined;
  if (!held) return;
  await io.ctx.state.put(itemKey(to), { ...held, path, name: baseName(path), previousPath: held.previousPath ?? held.path });
  await io.ctx.state.put(itemKey(from), null);
}

/** Did a move this connector began record `key` as the new home of `itemId`? */
async function movedHere(io: Io, key: string, itemId: string) {
  return ((await readJournal<Moves>(io, MOVES)) ?? {})[key]?.itemId === itemId;
}

/**
 * Is the object at `key` this connector's own copy of `itemId`? The journal says so until it is
 * pruned (after a day, or once a sync settles the key); from then on the held state does, since
 * the sync gave the copied key the id the journal carried over.
 */
async function isOwnMove(io: Io, key: string, itemId: string) {
  if (await movedHere(io, key, itemId)) return true;
  const held = (await io.ctx.state.get(itemKey(key))) as ItemEntry | undefined;
  return held?.itemId === itemId;
}

async function idFor(io: Io, key: string) {
  const held = (await io.ctx.state.get(itemKey(key))) as ItemEntry | undefined;
  return held?.itemId ?? key;
}

async function moveFile(io: Io, from: string, to: string): Promise<void> {
  if (from === to) return;
  const src = `${io.prefix}${from}`, dst = `${io.prefix}${to}`;
  const [there, here] = await Promise.all([findObject(io, src), findObject(io, dst)]);
  const id = await idFor(io, src);
  if (!there && here) {
    const held = (await io.ctx.state.get(itemKey(src))) as ItemEntry | undefined;
    // Done by an earlier delivery, and the sync has carried the entry over already.
    if (!held) return;
    // Done by an earlier delivery whose answer was lost, or the source went and someone else's
    // object is at the target: only this move's own record may carry the held entry there.
    if (!(await isOwnMove(io, dst, id))) throw new ConnectorRefusal(`'${from}' is not in the bucket`);
    return moveEntry(io, src, dst, to);
  }
  if (!there) throw new ConnectorRefusal(`'${from}' is not in the bucket`);
  // Both there: an earlier delivery copied and then lost the delete, or someone else's object.
  const resumed = !!here && (await isOwnMove(io, dst, id));
  if (here && !resumed) throw new ConnectorRefusal(`'${to}' already exists in the bucket`);
  // The copy keeps the source's ETag; a different one means the target was written since, and
  // deleting the source would lose its content.
  if (resumed && (!there.etag || here.etag !== there.etag || here.size !== there.size)) throw new ConnectorRefusal(`'${to}' changed in the bucket after the move copied it; '${from}' is kept`);
  if (!resumed) {
    await recordMoves(io, [[dst, id]]);
    await io.client.copy(src, dst, there.size);
  }
  // Only reached with the copy in the bucket: `copy` resolves on nothing less.
  await io.client.delete(src);
  await moveEntry(io, src, dst, to);
}

async function moveFolder(io: Io, from: string, to: string): Promise<void> {
  if (from === to) return;
  if (to.startsWith(`${from}/`)) throw new ConnectorRefusal(`'${from}' cannot move into itself`);
  const srcPrefix = `${io.prefix}${from}/`, dstPrefix = `${io.prefix}${to}/`;
  const started = await movedHere(io, dstPrefix, await idFor(io, srcPrefix));
  const { objects, more } = await objectsUnder(io, srcPrefix, MAX_MOVE_OBJECTS);
  if (more) throw new ConnectorRefusal(`'${from}' holds more than ${MAX_MOVE_OBJECTS} objects; move it in the bucket itself`);
  if (!started) {
    if ((await io.client.list({ prefix: dstPrefix, maxKeys: 1 })).objects.length) throw new ConnectorRefusal(`'${to}' already exists in the bucket`);
    // Every key the move will make, files and folders, keeps the id it had.
    const pairs: [string, string][] = [[dstPrefix, await idFor(io, srcPrefix)]];
    const folders = new Set<string>();
    for (const { key } of objects) {
      const rest = key.slice(srcPrefix.length);
      pairs.push([`${dstPrefix}${rest}`, await idFor(io, key)]);
      const parts = rest.split('/').slice(0, -1);
      for (let i = 1; i <= parts.length; i++) folders.add(`${parts.slice(0, i).join('/')}/`);
    }
    for (const f of folders) pairs.push([`${dstPrefix}${f}`, await idFor(io, `${srcPrefix}${f}`)]);
    await recordMoves(io, pairs);
  }
  for (const { key, size } of objects) {
    const rest = key.slice(srcPrefix.length);
    await io.client.copy(key, `${dstPrefix}${rest}`, size);
    await io.client.delete(key);
  }
  // The folder's own entry (`a/`) is under its prefix too; its `rest` is empty.
  for (const row of await io.ctx.state.list(itemKey(srcPrefix))) {
    const key = row.key.slice(ITEM.length);
    const rest = key.slice(srcPrefix.length).replace(/\/$/, '');
    await moveEntry(io, key, `${dstPrefix}${key.slice(srcPrefix.length)}`, rest ? join(to, rest) : to);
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
function contentTypeOf(name: string): string | null {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? (CONTENT_TYPES[name.slice(dot + 1).toLowerCase()] ?? null) : null;
}
