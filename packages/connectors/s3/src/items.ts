/**
 * Changes a person makes to what is already in the bucket: delete, move (a rename is a move) and new
 * folder. S3 has no rename: a move is a copy and a delete, so each of them is made sure of.
 *
 * - **Nothing Canopy does not know is lost.** A delete takes an object only when it is the one the
 *   space holds, unchanged since; a folder holding anything else is refused before the first delete.
 *   A copy never goes over an object, and the original goes only when it is still what was copied.
 * - **A move that can't be finished is undone**, as long as no original is gone: the copies are
 *   removed and the file is where it was. Once an original is gone the next delivery carries on.
 * - **What was done lands at once**, so the space shows it without waiting for a sync.
 * - **Servers differ.** One may ignore or reject a condition on a copy or a delete, list what is gone
 *   for minutes, or not tell `a` from `A`. Where two answers disagree the delivery is tried again,
 *   and where that can't settle it, the change is refused.
 */
import { FILE_SOURCE_MAX_FILE_BYTES, fileSourceChange, type DomainEvent } from '@substrat-run/contracts';
import { ConnectorRefusal, type ScopedConnectionContext } from '@substrat-run/kernel';
import { NotStorageError, S3Error, type S3Object } from './client.js';
import { clientFor, nowOf, s3Secret, type S3Options } from './connection.js';
import { S3_CONNECTOR } from './declaration.js';
import {
  aboutTheItem, backupOf, baseName, cleanRel, contentTypeOf, covers, GONE, isGhost, ITEM, itemIdFor, itemKey, join, landParents, listedObject, matchForm, MOVES,
  prefixOf, readItems, readJournal, S3_FILES_EVENT, S3_ITEMS_EVENT, s3ItemsPayload, STALE_LISTING_MS, WRITE_TAG, writeFiles, writeJournal, type Gone, type Io, type ItemEntry, type Moves,
} from './files.js';

/** Objects a folder move may hold: each is a copy and a delete, inside one call's outbound ceiling. */
export const MAX_MOVE_OBJECTS = S3_CONNECTOR.limits.moveObjects;
/** Objects one delivery of a folder delete removes: each is a HEAD and a delete. */
export const DELETES_PER_CALL = 30;
/** Objects one delivery of a folder move both copies and removes: a copy, a HEAD and a delete each. */
const COPY_AND_DELETE = 20;
/** Folder markers one delivery removes. */
const MARKERS_PER_CALL = 8;
/** Objects a folder may hold for a delete to check them all first. */
export const MAX_DELETE_CHECK = 4000;

/** The name is taken at the storage: another one would do. */
export class NameTaken extends ConnectorRefusal {
  readonly taken = true;
}
/** `more`: this delivery did its share and kept what it learned; the same request again does the next. */
export interface S3DispatchResult { more: boolean; /** The folder asked for was there already, holding what Canopy had not read. */ existed?: boolean }
const DONE: S3DispatchResult = { more: false }, MORE: S3DispatchResult = { more: true };

export async function dispatchS3Context(ctx: ScopedConnectionContext, event: DomainEvent, config: { journalOperation: string } & S3Options): Promise<S3DispatchResult> {
  const io: Io = { ctx, client: clientFor(ctx.fetch, s3Secret.parse({ ...ctx.secret }), config), prefix: prefixOf(ctx), journalOperation: config.journalOperation, options: config };
  if (event.type === S3_FILES_EVENT) return writeFiles(io, event).then(() => DONE);
  if (event.type !== S3_ITEMS_EVENT) throw new ConnectorRefusal(`s3 does not handle '${event.type}'`);
  const req = s3ItemsPayload.parse(event.payload).request;
  try {
    if (req.op === 'delete') return await deleteItems(io, req.items);
    if (req.op === 'mkdir') return { ...DONE, existed: await makeFolder(io, cleanRel(req.path, 'folder'), `${event.id}:mkdir`) };
    const from = cleanRel(req.from, 'source'), to = cleanRel(req.to, 'target');
    return await (req.kind === 'file' ? moveFile(io, from, to).then(() => DONE) : moveFolder(io, from, to));
  } catch (e) {
    // A write into a folder the storage keeps as an empty file is refused with a bare 500: say that, not "no rights".
    const into = req.op === 'move' ? cleanRel(req.to, 'target') : req.op === 'mkdir' ? cleanRel(req.path, 'folder') : null;
    throw (into !== null && (await folderKeptAsFile(io, e, into))) || explained(e);
  }
}

/**
 * Some servers (rclone serve s3 before 1.76) keep the marker of a folder as an empty file of that name, and then
 * answer a bare 500 to anything written under it. When that is what a 500 on `path` came from, say which folder.
 */
async function folderKeptAsFile(io: Io, e: unknown, path: string): Promise<ConnectorRefusal | null> {
  if (!((e instanceof NotStorageError && e.answered === 500) || (e instanceof S3Error && e.status === 500))) return null;
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) {
    const folder = parts.slice(0, i).join('/');
    const there = await io.client.head(`${io.prefix}${folder}`).catch(() => null);
    if (there && there.size === 0) {
      return new ConnectorRefusal(`The storage keeps the folder '${folder}' as an empty file, so nothing can be put in it. On the storage server, delete that empty file and make a real folder with the same name, then try again`);
    }
  }
  return null;
}

/** A storage without rights per key may refuse a write with a bare 500: say that it can mean this. */
function explained(e: unknown): unknown {
  const hint = 'The storage answered 500 without a reason. Some do that when the key may not change files there.';
  if (e instanceof NotStorageError && e.answered === 500) return new NotStorageError(500, hint);
  if (e instanceof S3Error && e.status === 500 && e.code === 'InternalError') return new S3Error(500, e.code, `${hint}${e.message.includes(COPY_LEFT) ? ` ${e.message.slice(e.message.indexOf(COPY_LEFT))}` : ''}`);
  return e;
}

// ── what is there ────────────────────────────────────────────────────────────

type Seen = { size: number; etag: string; lastModified: string | null };
const sameTime = (a: string | null, b: string | null) => !!a && !!b && Math.abs(Date.parse(a) - Date.parse(b)) < 1000;
/** The same object as before: by its ETag, or by size and date where the server gives none. */
const unchanged = (a: Seen, b: Seen) => a.size === b.size && (a.etag && b.etag ? a.etag === b.etag : sameTime(a.lastModified, b.lastModified));
const twoAnswers = (key: string) => new Error(`The storage gave two different answers about '${key}'; trying again`);

/** Is this the object the space holds at this key, as the sync read it or as Canopy wrote it? */
function isHeld(held: ItemEntry | undefined, seen: Seen): boolean {
  if (held?.kind !== 'file' || !held.etag) return false;
  if (seen.etag) return held.etag === seen.etag;
  const at = held.etag.indexOf('@');
  return at > 0 && held.etag.slice(0, at) === String(seen.size) && sameTime(held.etag.slice(at + 1), seen.lastModified);
}

const stateOf = async (io: Io, key: string) => (await io.ctx.state.get(itemKey(key))) as ItemEntry | undefined;
const goneOf = async (io: Io) => ((await io.ctx.state.get(GONE)) ?? {}) as Gone;
const now = (io: Io) => nowOf(io.options).getTime();

/** Remember what was just removed, for a server that goes on listing it, and forget it for what was just made. */
async function noteGone(io: Io, removed: { key: string; etag?: string | undefined; lastModified?: string | null | undefined }[], made: string[] = []) {
  const gone = await goneOf(io), at = now(io);
  for (const [key, note] of Object.entries(gone)) if (at - note.at >= STALE_LISTING_MS || made.includes(key)) delete gone[key];
  for (const { key, etag, lastModified } of removed) {
    // A folder's own note covers what was in it.
    if (key.endsWith('/')) for (const under of Object.keys(gone)) if (under.startsWith(key)) delete gone[under];
    gone[key] = { at, ...(etag ? { etag } : {}), ...(lastModified ? { modified: lastModified } : {}) };
  }
  await io.ctx.state.put(GONE, Object.keys(gone).length ? gone : null);
}

/** The object at `key`, or null. A HEAD's 404 may be a tunnel's, so S3's own listing has to agree. */
async function objectAt(io: Io, key: string): Promise<(Seen & { key: string }) | null> {
  const head = await io.client.head(key);
  if (head?.etag) return { ...head, key };
  const listed = await listedObject(io, key);
  if (!head !== !listed) {
    if (listed && isGhost(await goneOf(io), key, listed, now(io))) return null;
    throw twoAnswers(key);
  }
  return listed;
}

/** What holds the name `dst`: an object, or null when it is free. A folder of that name has it too: some storages can't hold both. */
async function targetAt(io: Io, src: string, dst: string, path: string) {
  const [listed, head, below] = await Promise.all([listedObject(io, dst), io.client.head(dst), io.client.list({ prefix: `${dst}/`, maxKeys: 1 })]);
  const gone = await goneOf(io);
  if (below.objects.some((o) => !isGhost(gone, o.key, o, now(io)))) throw new NameTaken(`A folder called '${path}' already exists in the bucket`);
  if (listed && !head && isGhost(gone, dst, listed, now(io))) return null;
  if (!listed && head) {
    const form = (key: string) => key.normalize('NFC').toLowerCase();
    if (form(src) === form(dst)) throw new NameTaken(`The storage does not tell '${baseName(src)}' from '${baseName(dst)}'. Pick a name that differs in more than that`);
  }
  if (!listed !== !head) throw twoAnswers(dst);
  return listed;
}

/** Does `copy` hold what `source` holds? A copy made in parts has another ETag, so then the bytes say. */
async function isCopyOf(io: Io, source: Seen & { key: string }, copy: Seen & { key: string }, recorded?: Moves[string]): Promise<boolean> {
  if (source.size !== copy.size) return false;
  if (recorded?.of && recorded.of === source.etag && recorded.copy === copy.etag) return true;
  if (source.etag && source.etag === copy.etag) return true;
  if (source.size > FILE_SOURCE_MAX_FILE_BYTES) return false;
  const a = await io.client.get(source.key, source.etag || undefined, source.size, source.lastModified);
  const b = a && (await io.client.get(copy.key, copy.etag || undefined, copy.size, copy.lastModified));
  return !!a && !!b && a.length === b.length && a.every((byte, i) => byte === b[i]);
}

// ── conditional writes, where the server has them ────────────────────────────

/** Answers that can mean "I don't do this condition" as well as "it does not hold". */
const onCondition = (e: unknown): e is S3Error => e instanceof S3Error && [400, 412, 501].includes(e.status);

/** Copy to a key with nothing at it. The check before this stands where the server ignores the condition. */
async function copyNew(io: Io, from: string, to: string, size: number): Promise<string | null> {
  if (!io.plainCopies) {
    try {
      return await io.client.copy(from, to, size, { ifNoneMatch: true });
    } catch (e) {
      if (!onCondition(e)) throw e;
      if (await io.client.head(to)) throw new Error(`Something appeared at '${to}' while it was being written; trying again`);
      io.plainCopies = true;
    }
  }
  return io.client.copy(from, to, size);
}

/** Delete the object that was just looked at, and no other. */
async function remove(io: Io, key: string, seen: Seen) {
  if (seen.etag && !io.plainDeletes) {
    try {
      return await io.client.delete(key, seen.etag);
    } catch (e) {
      if (!onCondition(e)) throw e;
      const there = await io.client.head(key);
      if (!there) return;
      if (!unchanged(seen, there)) throw new Error(`'${key}' changed in the bucket while it was being removed; trying again`);
      io.plainDeletes = true;
    }
  }
  await io.client.delete(key);
}

// ── landing ──────────────────────────────────────────────────────────────────

/** Land an item at the path it has now. One the space can't take yet stays as it is: the sync lands it, or says why not. */
async function landEntry(io: Io, key: string, entry: ItemEntry) {
  const file = entry.kind === 'file';
  try {
    await io.ctx.land(fileSourceChange.parse({
      change: 'upsert', connectionId: io.ctx.connection.id, itemId: entry.itemId, kind: entry.kind, path: entry.path, name: entry.name,
      previousPath: entry.previousPath ?? null, size: file ? entry.size ?? null : null, contentType: file ? contentTypeOf(entry.name) : null, lastModifiedAt: null, webUrl: null,
      // The same content, so no bytes are read and none are copied.
      content: !file ? null : entry.tooLarge ? 'too-large' : entry.atSource ? null : 'unchanged',
    }));
  } catch (e) {
    if (!aboutTheItem(e)) throw e;
    return;
  }
  const { previousPath: _landed, ...rest } = entry;
  await io.ctx.state.put(itemKey(key), rest);
}

/**
 * Land the delete of a held item and forget it. Without the landing the vertical would keep the
 * item: the sync's verify step only asks about items it still holds.
 */
async function landRemoved(io: Io, key: string) {
  const held = await stateOf(io, key);
  if (!held) return;
  await io.ctx.land(fileSourceChange.parse({ change: 'delete', connectionId: io.ctx.connection.id, itemId: held.itemId, kind: held.kind, path: held.path, name: held.name, reason: 'deleted' }));
  await io.ctx.state.put(itemKey(key), null);
}

async function idFor(io: Io, key: string) {
  return (await stateOf(io, key))?.itemId ?? itemIdFor(key, await readItems(io), (await readJournal<Moves>(io, MOVES)) ?? {});
}

// ── new folder ───────────────────────────────────────────────────────────────

/**
 * Is there anything under `prefix` that Canopy has not read? Stops at the first, so only a folder full of
 * what Canopy knows is read further, and that one is no news to anyone: past the last page it says no.
 */
async function holdsUnread(io: Io, prefix: string): Promise<boolean> {
  const gone = await goneOf(io);
  let token: string | undefined, held: Map<string, ItemEntry> | undefined;
  for (let page = 0; page < UNREAD_PAGES; page++) {
    const { objects, truncated, nextContinuationToken } = await io.client.list({ prefix, maxKeys: 1000, ...(token ? { continuationToken: token } : {}) });
    const others = objects.filter((o) => o.key !== prefix && !isGhost(gone, o.key, o, now(io)));
    if (others.length) held ??= await readItems(io);
    if (others.some((o) => !held!.has(o.key))) return true;
    token = truncated ? nextContinuationToken : undefined;
    if (!token) break;
  }
  return false;
}
const UNREAD_PAGES = 5;

/**
 * Answers whether a folder by that name already held something Canopy has not read. `tag`: this
 * delivery's own, written with the marker, so that a delivery again knows the object it left.
 */
async function makeFolder(io: Io, path: string, tag: string): Promise<boolean> {
  const key = `${io.prefix}${path}/`;
  if (await objectAt(io, key.slice(0, -1))) {
    // This very delivery's marker, kept as an empty file, from a try that stopped before it was taken away.
    if (await ownEmptyFile(io, key.slice(0, -1), tag)) await refuseFolderKeptAsFile(io, key, path, tag);
    throw new NameTaken(`A file called '${path}' already exists in the bucket`);
  }
  // Looked at first: once the marker is written, nothing may fail before Canopy has heard of it.
  const existed = await holdsUnread(io, key);
  try {
    await io.client.put(key, new Uint8Array(0), { ifNoneMatch: true, meta: { [WRITE_TAG]: tag } });
  } catch (e) {
    // Already there is what was asked for.
    if (!(e instanceof S3Error && e.status === 412)) throw e;
  }
  if (!(await io.client.list({ prefix: key, maxKeys: 1 })).objects.length) await refuseFolderKeptAsFile(io, key, path, tag);
  await noteGone(io, [], [key]);
  const held = await stateOf(io, key);
  await landEntry(io, key, { kind: 'folder', path, name: baseName(path), attachmentId: null, ...held, itemId: await idFor(io, key), madeAt: now(io) });
  return existed;
}

/** The empty object at `key`, when it carries this delivery's tag: only then is it known to be its own. */
async function ownEmptyFile(io: Io, key: string, tag: string) {
  const head = await io.client.head(key, [WRITE_TAG]);
  return head && head.size === 0 && head.meta[WRITE_TAG] === tag ? head : null;
}

/**
 * Delete this write's own empty object, on the condition that it is still the version just looked at;
 * never without one. False when that can't be asked (no ETag) or the storage would not take it. A
 * storage that ignores the condition (rclone before 1.76 does, as for every delete there) leaves the
 * one request between the look and the delete.
 */
async function removeOwn(io: Io, key: string, etag: string): Promise<boolean> {
  if (!etag) return false;
  try {
    await io.client.delete(key, etag);
    return true;
  } catch (e) {
    if (onCondition(e)) return false;
    throw e;
  }
}

/**
 * Nothing is listed under the folder just made. Some storages write a `name/` marker as an empty file
 * called `name` (rclone `serve s3` before 1.76 does), and then nothing can be put in the folder. The
 * folder is refused, and that file is taken away again when it is known to be this write's own.
 */
async function refuseFolderKeptAsFile(io: Io, key: string, path: string, tag: string) {
  const file = await listedObject(io, key.slice(0, -1));
  // A storage that lists a new marker late: the folder is there all the same.
  if (!file || file.size !== 0) return;
  const own = await ownEmptyFile(io, file.key, tag);
  const removed = !!own && (await removeOwn(io, file.key, own.etag));
  if (removed) await noteGone(io, [{ ...file, etag: own!.etag }]);
  const left = removed ? '' : ` The empty file '${path}' is still in the bucket: Canopy could not make sure it was removing only its own, so it left it.`;
  throw new ConnectorRefusal(`The storage saved the folder '${path}' as an empty file, so nothing could be put in it, and it was not made. rclone serve s3 before version 1.76 does this: update rclone on the server, then make the folder again.${left}`);
}

// ── delete ───────────────────────────────────────────────────────────────────

const notKnown = (path: string) => new ConnectorRefusal(`'${path}' is new or has changed in the bucket since Canopy last read it, so it was not deleted. Open its folder so that Canopy reads it again, then try once more`);

/**
 * Check that the object at `key` is the one held, and answer it as the storage has it; null when it
 * is gone already. Where a listing still has what a HEAD does not find, the listed one is deleted,
 * on the condition that it is that one.
 */
async function knownObject(io: Io, key: string, held: ItemEntry | undefined, path: string, listed?: S3Object): Promise<Seen | null> {
  const head = await io.client.head(key);
  const seen = head?.etag ? head : listed ?? (await listedObject(io, key)) ?? head;
  if (!seen || (!head && isGhost(await goneOf(io), key, seen, now(io)))) return null;
  if (!isHeld(held, seen)) throw notKnown(path);
  return seen;
}

async function deleteItems(io: Io, list: { path: string; kind: 'file' | 'folder' }[]): Promise<S3DispatchResult> {
  const held = await readItems(io);
  const files = list.filter((item) => item.kind === 'file').map((item) => cleanRel(item.path, 'file'));
  const checked: [key: string, seen: Seen | null][] = [];
  for (const path of files) checked.push([`${io.prefix}${path}`, await knownObject(io, `${io.prefix}${path}`, held.get(`${io.prefix}${path}`), path)]);
  for (const [key, seen] of checked) {
    if (seen) await remove(io, key, seen);
    await landRemoved(io, key);
    await noteGone(io, [{ key, ...seen }]);
  }
  await forgetMoves(io, (key) => files.some((path) => key === `${io.prefix}${path}`));
  // One budget for all of them; a folder that is gone already costs one look.
  const budget = { left: DELETES_PER_CALL - files.length };
  for (const item of list) if (item.kind === 'folder' && (await deleteFolder(io, cleanRel(item.path, 'folder'), held, budget)).more) return MORE;
  return DONE;
}

async function deleteFolder(io: Io, path: string, held: Map<string, ItemEntry>, budget: { left: number }): Promise<S3DispatchResult> {
  const folderKey = `${io.prefix}${path}/`;
  const gone = await goneOf(io);
  const begun = Object.keys(gone).some((key) => key.startsWith(folderKey) && !key.endsWith('/'));
  const refuse = (e: ConnectorRefusal) => (begun ? new ConnectorRefusal(`${e.message}. What was deleted before this stays deleted`) : e);
  const { objects, more } = await objectsUnder(io, folderKey, MAX_DELETE_CHECK);
  if (more) throw refuse(new ConnectorRefusal(`'${path}' holds more files than can be checked before a delete; delete it in the bucket itself`));
  const listed = objects.filter((o) => held.has(o.key) || !isGhost(gone, o.key, o, now(io)));
  // All of it is checked before any of it goes.
  for (const o of listed) if (isMarker(o) ? false : !isHeld(held.get(o.key), o)) throw refuse(notKnown(o.key.slice(io.prefix.length)));
  const files = listed.filter((o) => !isMarker(o)), batch: [string, Seen | null][] = [];
  for (const o of files.slice(0, budget.left)) {
    const { key } = o;
    try {
      batch.push([key, await knownObject(io, key, held.get(key), key.slice(io.prefix.length), o)]);
    } catch (e) { throw e instanceof ConnectorRefusal ? refuse(e) : e; }
  }
  for (const [key, seen] of batch) {
    if (seen) await remove(io, key, seen);
    await landRemoved(io, key);
  }
  await noteGone(io, batch.map(([key, seen]) => ({ key, ...seen })));
  budget.left -= batch.length;
  if (files.length > batch.length) return MORE;
  // The folders last, the innermost first: one left over can then be asked for again.
  if ((await removeMarkers(io, listed.filter(isMarker), path)).more) return MORE;
  // Folders implied by the keys (and any held item no longer in the bucket) go with it.
  const left = (await io.ctx.state.list(itemKey(folderKey))).map((row) => row.key.slice(ITEM.length));
  for (const key of left.sort((a, b) => b.length - a.length)) await landRemoved(io, key);
  await noteGone(io, [{ key: folderKey }]);
  await forgetMoves(io, (key) => key.startsWith(folderKey));
  return DONE;
}

/** A folder's own object: `name/`, with nothing in it. */
const isMarker = (o: S3Object) => o.key.endsWith('/') && o.size === 0;

async function removeMarkers(io: Io, markers: S3Object[], path: string): Promise<S3DispatchResult> {
  const inner = markers.sort((a, b) => b.key.length - a.key.length);
  for (const { key } of inner.slice(0, MARKERS_PER_CALL)) await io.client.delete(key);
  if (inner.length > MARKERS_PER_CALL) {
    for (const { key } of inner.slice(0, MARKERS_PER_CALL)) await landRemoved(io, key);
    await noteGone(io, inner.slice(0, MARKERS_PER_CALL));
    return MORE;
  }
  return DONE;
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

// ── move ─────────────────────────────────────────────────────────────────────

const COPY_LEFT = 'A copy is left at';

type Pair = { from?: string; to: string; itemId: string };
/** `leaving`: the keys moved from. What an earlier move recorded there is over: the next object at one is another item. */
async function recordMoves(io: Io, pairs: Pair[], leaving: string[]) {
  const moves = (await readJournal<Moves>(io, MOVES)) ?? {};
  const at = nowOf(io.options).toISOString();
  // A day-old entry has been through a sync long since; dropping it keeps the journal small.
  const cutoff = Date.parse(at) - 24 * 60 * 60 * 1000;
  for (const [key, m] of Object.entries(moves)) if (Date.parse(m.at) < cutoff) delete moves[key];
  for (const key of leaving) delete moves[key];
  for (const { from, to, itemId } of pairs) moves[to] = { itemId, at, ...(from ? { from } : {}) };
  await writeJournal(io, MOVES, moves);
}
/** Which version was copied, and as what: the copy of one uploaded in parts has an ETag of its own. */
async function recordCopies(io: Io, copies: [to: string, of: string, copy: string][]) {
  const moves = (await readJournal<Moves>(io, MOVES)) ?? {};
  for (const [to, of, copy] of copies) if (moves[to]) moves[to] = { ...moves[to], of, copy };
  await writeJournal(io, MOVES, moves);
}
async function forgetMoves(io: Io, under: (key: string) => boolean) {
  const moves = Object.entries((await readJournal<Moves>(io, MOVES)) ?? {}), kept = moves.filter(([key]) => !under(key));
  if (kept.length < moves.length) await writeJournal(io, MOVES, Object.fromEntries(kept));
}

/** Carry a held entry to its new key, keeping its id. */
async function moveEntry(io: Io, from: string, to: string, path: string) {
  const held = await stateOf(io, from);
  if (!held) return undefined;
  const moved: ItemEntry = { ...held, path, name: baseName(path), previousPath: held.previousPath ?? held.path, ...(held.kind === 'folder' ? { madeAt: now(io) } : {}) };
  await io.ctx.state.put(itemKey(to), moved);
  await io.ctx.state.put(itemKey(from), null);
  return moved;
}

/**
 * Is the object at `dst` the copy a move from `src` made, which it did not finish? The journal says
 * so, unless a sync has since given the copy an id of its own.
 */
async function isOwnMove(io: Io, src: string, dst: string) {
  const [held, there, moves] = await Promise.all([stateOf(io, src), stateOf(io, dst), readJournal<Moves>(io, MOVES)]);
  if (held && there) return held.itemId === there.itemId;
  const move = moves?.[dst];
  if (!move || there) return false;
  // Entries of before `from` was kept say it by the id alone.
  return (move.from === undefined || move.from === src) && (move.itemId === held?.itemId || (!held && (move.from === src || move.itemId === src)));
}

/** Did an earlier delivery finish this very move? Its entry is then at the new key, with the id the journal carried. */
async function isDone(io: Io, src: string, dst: string) {
  const [held, there, moves] = await Promise.all([stateOf(io, src), stateOf(io, dst), readJournal<Moves>(io, MOVES)]);
  const move = moves?.[dst];
  return !held && !!there && !!move && there.itemId === move.itemId && (move.from === undefined || move.from === src);
}

/** The storage answered that the delete failed, so the original is sure to be there if it is seen there. A lost answer is not that. */
const answered = (e: unknown) => e instanceof S3Error || (e instanceof NotStorageError && e.answered === 500);

async function moveFile(io: Io, from: string, to: string): Promise<void> {
  if (from === to) return;
  const src = `${io.prefix}${from}`, dst = `${io.prefix}${to}`;
  const [there, here] = await Promise.all([objectAt(io, src), targetAt(io, src, dst, to)]);
  const finish = async () => {
    const moved = await moveEntry(io, src, dst, to);
    await noteGone(io, [{ ...there, key: src }], [dst]);
    if (moved && (await landParents(io, to))) await landEntry(io, dst, moved);
  };
  if (!there) {
    // Done by an earlier delivery whose answer was lost, or the source went and someone else's
    // object is at the target: only this move's own record may carry the held entry there.
    if (here && (await isDone(io, src, dst))) return;
    if (here && (await isOwnMove(io, src, dst))) return finish();
    throw new ConnectorRefusal(`'${from}' is not in the bucket`);
  }
  // Both there: an earlier delivery copied and then lost the delete, or someone else's object.
  const resumed = !!here && (await isOwnMove(io, src, dst));
  if (here && !resumed) throw new NameTaken(`'${to}' already exists in the bucket`);
  let copy: string | null = here?.etag ?? null;
  if (here) {
    // Deleting the source would lose its content unless the target still holds it.
    const recorded = ((await readJournal<Moves>(io, MOVES)) ?? {})[dst];
    if (!(await isCopyOf(io, there, here, recorded))) throw new ConnectorRefusal(`'${from}' or '${to}' changed in the bucket after the move copied it; '${from}' is kept, and '${to}' holds another version`);
  } else {
    await recordMoves(io, [{ from: src, to: dst, itemId: await idFor(io, src) }], [src]);
    copy = await copyNew(io, src, dst, there.size);
    if (copy && copy !== there.etag) await recordCopies(io, [[dst, there.etag, copy]]);
  }
  const undo = () => undoCopies(io, [{ key: dst, size: there.size, etag: copy ?? there.etag }]);
  // Only reached with the copy in the bucket: `copy` resolves on nothing less.
  const still = await objectAt(io, src);
  if (still && !unchanged(there, still)) {
    await undo();
    throw new Error(`'${from}' changed in the bucket while it was being moved; trying again`);
  }
  if (still) await removeOrUndo(io, src, still, undo, to);
  await finish();
}

/** Delete an original that is copied. When the storage says no and still has it, the move is undone. */
async function removeOrUndo(io: Io, key: string, seen: Seen, undo: () => Promise<boolean>, to: string) {
  try {
    await remove(io, key, seen);
  } catch (e) {
    const kept = answered(e) ? await io.client.head(key).catch(() => null) : null;
    if (!kept || !unchanged(seen, kept) || (await undo())) throw e;
    throw e instanceof S3Error ? new S3Error(e.status, e.code, `${e.message} ${COPY_LEFT} '${to}' in the bucket.`) : e;
  }
}

type Copy = { key: string; size: number; etag: string };
/** Remove copies whose originals are all still there. False when one stays: the storage would not delete it, or it is no longer that copy. */
async function undoCopies(io: Io, copies: Copy[]): Promise<boolean> {
  let all = true;
  try {
    // One listing instead of a look at each, for as many as a folder holds.
    const prefix = copies.length > 3 ? copies.map((c) => c.key).reduce((a, b) => { let n = 0; while (n < a.length && a[n] === b[n]) n++; return a.slice(0, n); }) : null;
    const listed = new Map<string, Seen>(prefix === null ? [] : (await objectsUnder(io, prefix, 1000)).objects.map((o) => [o.key, o]));
    for (const copy of copies) {
      const seen = listed.get(copy.key) ?? (await io.client.head(copy.key));
      if (!seen) continue;
      if (seen.size !== copy.size || !seen.etag || seen.etag !== copy.etag) all = false;
      else await remove(io, copy.key, seen);
    }
  } catch {
    return false;
  }
  if (all) await forgetMoves(io, (key) => copies.some((c) => c.key === key || (key.endsWith('/') && c.key.startsWith(key))));
  return all;
}

async function moveFolder(io: Io, from: string, to: string): Promise<S3DispatchResult> {
  if (from === to) return DONE;
  if (to.startsWith(`${from}/`)) throw new ConnectorRefusal(`'${from}' cannot move into itself`);
  // The binding names its backup folders by path: moved, they would silently stop being copied.
  const backup = (backupOf(io.ctx) ?? []).find((folder) => folder && covers(matchForm(from), folder));
  if (backup) throw new ConnectorRefusal(`'${backup}' is one of this space's backup folders, and those are kept by name. Take it out of the backup first, then move or rename it`);
  const srcPrefix = `${io.prefix}${from}/`, dstPrefix = `${io.prefix}${to}/`, target = (key: string) => `${dstPrefix}${key.slice(srcPrefix.length)}`;
  const gone = await goneOf(io);
  const real = (objects: S3Object[]) => objects.filter((o) => !isGhost(gone, o.key, o, now(io)));
  const started = await isOwnMove(io, srcPrefix, dstPrefix);
  const found = await objectsUnder(io, srcPrefix, MAX_MOVE_OBJECTS);
  if (found.more) throw new ConnectorRefusal(`'${from}' holds more than ${MAX_MOVE_OBJECTS} objects; move it in the bucket itself`);
  const objects = real(found.objects);
  const there = new Map(real((await objectsUnder(io, dstPrefix, started ? 1000 : 1)).objects).map((o) => [o.key, o]));
  if (!objects.length && there.size && (await isDone(io, srcPrefix, dstPrefix))) return DONE;
  if (!objects.length && !(started && there.size)) throw new ConnectorRefusal(`'${from}' is not in the bucket`);
  if (objects.length > COPY_AND_DELETE && objects.some((o) => !o.etag)) throw new ConnectorRefusal(`The storage gives no versions to check files by, so a folder of more than ${COPY_AND_DELETE} objects can't be moved safely here`);
  if (!started) {
    if (there.size) throw new NameTaken(`'${to}' already exists in the bucket`);
    if (await listedObject(io, dstPrefix.slice(0, -1))) throw new NameTaken(`A file called '${to}' already exists in the bucket`);
    if (from.normalize('NFC').toLowerCase() === to.normalize('NFC').toLowerCase() && (await io.client.head(target(objects[0]!.key)))) {
      throw new NameTaken(`The storage does not tell '${baseName(from)}' from '${baseName(to)}'. Pick a name that differs in more than that`);
    }
    // Every key the move will make, files and folders, keeps the id it had.
    const keys = new Set([srcPrefix]);
    for (const { key } of objects) {
      keys.add(key);
      for (let i = key.indexOf('/', srcPrefix.length); i >= 0; i = key.indexOf('/', i + 1)) keys.add(key.slice(0, i + 1));
    }
    const items = await readItems(io), moves = (await readJournal<Moves>(io, MOVES)) ?? {};
    await recordMoves(io, [...keys].map((key) => ({ ...(key === srcPrefix ? { from: key } : {}), to: target(key), itemId: items.get(key)?.itemId ?? itemIdFor(key, items, moves) })), [...keys]);
  }
  // Has an earlier delivery deleted some of the originals?
  const begun = [...there.keys()].some((key) => !key.endsWith('/') && !objects.some((o) => target(o.key) === key));
  // Every copy first: as long as no original is gone, all of it can be undone.
  const copies: Copy[] = [], made: { key: string; of: string; etag: string | null }[] = [];
  const undo = () => undoCopies(io, copies);
  try {
    const recorded = (await readJournal<Moves>(io, MOVES)) ?? {};
    for (const o of objects) {
      const key = target(o.key), copy = there.get(key);
      if (copy && !(await isCopyOf(io, o, copy, recorded[key]))) throw new ConnectorRefusal(`'${o.key.slice(io.prefix.length)}' changed in the bucket during the move; it is kept, and '${key.slice(io.prefix.length)}' holds another version`);
      // Counted before it is made: one whose answer is lost may be there.
      const entry = { key, size: o.size, etag: copy?.etag ?? o.etag };
      copies.push(entry);
      if (copy) continue;
      const etag = await copyNew(io, o.key, key, o.size);
      if (etag) entry.etag = etag;
      made.push({ key, of: o.etag, etag });
    }
    const two = made.length > COPY_AND_DELETE;
    if (two && made.some((m) => !m.etag)) {
      const listed = new Map((await objectsUnder(io, dstPrefix, 1000)).objects.map((o) => [o.key, o.etag]));
      for (const m of made) m.etag ??= listed.get(m.key) ?? null;
    }
    if (two || made.some((m) => m.etag && m.etag !== m.of)) await recordCopies(io, made.map((m) => [m.key, m.of, m.etag ?? m.of]));
    // A big folder's originals go in the next delivery, so that each can be looked at first.
    if (two) return MORE;
  } catch (e) {
    // With an original gone already the copies are all there is of it, so they stay.
    if (!begun) await undo();
    throw e;
  }
  // Each original as it is now: one that changed since is not what was copied.
  const left: [string, Seen][] = [];
  for (const o of objects) {
    const seen = await io.client.head(o.key);
    if (seen && !unchanged(o, seen)) {
      const path = o.key.slice(io.prefix.length);
      if (!begun && (await undo())) throw new Error(`'${path}' changed in the bucket while it was being moved; trying again`);
      throw new ConnectorRefusal(`'${path}' changed in the bucket while '${from}' was being moved. It is kept there, and '${to}' is in the bucket too`);
    }
    if (seen) left.push([o.key, seen]);
  }
  // Files before folders, the innermost first: what is left over can be asked for again.
  left.sort(([a], [b]) => Number(a.endsWith('/')) - Number(b.endsWith('/')) || b.length - a.length);
  for (const [i, [key, seen]] of left.entries()) await (i === 0 && !begun ? removeOrUndo(io, key, seen, undo, to) : remove(io, key, seen));
  // A storage that keeps real folders may leave them behind, empty.
  const empty = (await objectsUnder(io, srcPrefix, MARKERS_PER_CALL)).objects.filter((o) => isMarker(o) && !objects.some((was) => was.key === o.key));
  for (const { key } of empty.sort((a, b) => b.key.length - a.key.length)) await io.client.delete(key);
  // The folder's own entry (`a/`) is under its prefix too; its `rest` is empty.
  let folder: ItemEntry | undefined;
  for (const row of await io.ctx.state.list(itemKey(srcPrefix))) {
    const key = row.key.slice(ITEM.length);
    const rest = key.slice(srcPrefix.length).replace(/\/$/, '');
    const moved = await moveEntry(io, key, target(key), rest ? join(to, rest) : to);
    if (!rest) folder = moved;
  }
  await noteGone(io, [{ key: srcPrefix }], [dstPrefix]);
  // The folder takes what is in it along; the next sync confirms each of them at its new path.
  if (folder) await landEntry(io, dstPrefix, folder);
  return DONE;
}
