/**
 * A rename, move, delete or new folder in a space whose files live at a source: asked for here, made
 * there, and shown here once it is.
 *
 * - **The space changes when the source has.** Asking changes no file or folder; it records the
 *   change and emits it to the connector. The connector carries it out and lands the result like
 *   anything else it finds, so a file keeps its id, and with it its links, versions and access.
 *   A change that fails leaves the space as it was, because nothing was changed.
 * - **Nobody is told it is done before it is.** A change is `sending` until the connector says how it
 *   went. One that failed stays, with the reason, until a person tries again or puts it away.
 * - **One asked for a file still being uploaded waits for it.** It is checked and kept, and goes to the
 *   source when the file has arrived ({@link askForArrived}). If the upload fails, so does the change.
 * - **A late delivery does nothing.** A connector asks whether its change still stands before it
 *   starts ({@link readChange}); one that was replaced, put away or given up on does not.
 *
 * Which changes a source can carry out, and how they reach it, is its connector's own declaration.
 */
import { substratError } from '@substrat-run/contracts';
import { ulid, type OperationContext } from '@substrat-run/kernel';
import { cannot, connectorOf, sourceAbilities, type SourceChange as Ability } from './connector-declaration.js';
import { normalFolder, parsedOrNull, putWrite, readSourceRow, readWrite, sendBegan, sendStands } from './source-send.js';
import { DELETE_CONFIRMED, segment, type DriveSource, type SourceChange } from '../spec/model.js';

/** The journal keys a connector reads a change from and answers under: one per change. */
export const SOURCE_CHANGE_PREFIX = 'change:';
/** How long a change may go without a word from its connector. The platform has stopped trying by then. */
export const CHANGE_GIVEN_UP_MS = 20 * 60_000;

interface Folder { id: string; parent_id: string; path: string; name: string }
interface File { id: string; folder_id: string; name: string; state: string; current_version_id: string | null; original_name: string | null }
type Kind = SourceChange['kind'];
interface Asked {
  id: string; op: SourceChange['op']; kind: Kind;
  /** The source this is for: another folder of the same one holds other files by the same names. */
  connectionId: string; folder: string;
  /** The file or folder it is about; null for a folder that is to be made. */
  entityId: string | null;
  /** The folder it is in (or is to be made in), and the one it moves to. */
  parentId: string; toParentId: string | null;
  /** Paths in the space: where it is, and where it is to be. */
  from: string | null; to: string | null;
  /** Its name when this was asked, and the one it is to get. */
  name: string; newName: string | null;
  at: string; heard: string; state: 'sending' | 'failed'; error: string | null; taken?: true; final?: true;
  /** The file's upload has not arrived yet, and nothing has been asked of the source. */
  waits?: true;
}
/** What a person asks. `to`: the folder it moves to; `name`: its new name. */
export type Ask =
  | { op: 'create-folder'; parent: Folder; name: string }
  | { op: 'rename'; kind: Kind; id: string; name: string }
  | { op: 'move'; kind: Kind; id: string; to: Folder }
  | { op: 'delete'; kind: Kind; id: string; confirm: string | undefined };

const ABILITY: Record<SourceChange['op'], Ability> = { 'create-folder': 'createFolder', rename: 'rename', move: 'move', delete: 'delete' };
const WHAT: Record<SourceChange['op'], Record<Kind, string>> = {
  'create-folder': { folder: 'create folders', file: 'create folders' },
  rename: { file: 'rename documents', folder: 'rename folders' },
  move: { file: 'move documents', folder: 'move folders' },
  delete: { file: 'delete documents', folder: 'delete folders' },
};
const folderRef = (id: string) => ({ entityType: 'folder', entityId: id }) as const;
const fileRef = (id: string) => ({ entityType: 'file', entityId: id }) as const;
const under = (path: string, name: string) => (path ? `${path}/${name}` : name);
/** SQL for "this folder or one below it", which for the root is every folder. Binds its path four times. LIKE would read `%` and `_` in a name as wildcards. */
const WITHIN = "(? = '' OR d.path = ? OR substr(d.path, 1, length(?) + 1) = ? || '/')";
const within = (path: string) => [path, path, path, path];
const contains = (path: string, other: string) => path === other || other.startsWith(`${path}/`);

const folderById = (ctx: OperationContext, id: string) => ctx.sql.query<Folder>('SELECT * FROM drive_folders WHERE id = ?', [id])[0];
const fileById = (ctx: OperationContext, id: string) => ctx.sql.query<File>('SELECT * FROM drive_files WHERE id = ?', [id])[0];
/** Where the file or folder is now, or null when it is gone. */
function placeOf(ctx: OperationContext, kind: Kind, id: string): { path: string; name: string; parentId: string } | null {
  if (kind === 'folder') {
    const folder = folderById(ctx, id);
    return folder ? { path: folder.path, name: folder.name, parentId: folder.parent_id } : null;
  }
  const file = fileById(ctx, id), folder = file?.state === 'live' ? folderById(ctx, file.folder_id) : undefined;
  return file && folder ? { path: under(folder.path, file.name), name: file.name, parentId: folder.id } : null;
}

const allChanges = (ctx: OperationContext): Asked[] =>
  ctx.sql.query<{ value: string }>('SELECT value FROM drive_source_writes WHERE substr(key, 1, ?) = ? ORDER BY key', [SOURCE_CHANGE_PREFIX.length, SOURCE_CHANGE_PREFIX])
    .map((row) => parsedOrNull(row.value) as Asked | null).filter((change): change is Asked => !!change);
/** The changes for the source, and the folder of it, that the space is connected to now. */
const changes = (ctx: OperationContext) => {
  const source = readSourceRow(ctx), folder = normalFolder(source?.folder ?? '');
  return allChanges(ctx).filter((change) => change.connectionId === source?.connection_id && change.folder === folder);
};
const keep = (ctx: OperationContext, change: Asked) => putWrite(ctx, `${SOURCE_CHANGE_PREFIX}${change.id}`, change);
const forget = (ctx: OperationContext, id: string) => ctx.sql.exec('DELETE FROM drive_source_writes WHERE key = ?', [`${SOURCE_CHANGE_PREFIX}${id}`]);
const isSending = (ctx: OperationContext, change: Asked) => change.state === 'sending' && Date.parse(ctx.now()) - Date.parse(change.heard) < CHANGE_GIVEN_UP_MS;

/** Is what was asked for what the space shows now? Then a note about it has nothing left to say. */
function isShown(ctx: OperationContext, change: Asked): boolean {
  if (change.op === 'create-folder') return ctx.sql.query('SELECT id FROM drive_folders WHERE path = ?', [change.to]).length > 0;
  const place = placeOf(ctx, change.kind, change.entityId!);
  return change.op === 'delete' ? !place : place?.path === change.to;
}

const view = (ctx: OperationContext, change: Asked): SourceChange => ({
  id: change.id, op: change.op, kind: change.kind, entityId: change.entityId, parentId: change.parentId, toParentId: change.toParentId,
  name: change.name, newName: change.newName, at: change.at,
  state: isSending(ctx, change) ? 'sending' : 'failed',
  error: change.error ?? (isSending(ctx, change) ? null : change.waits ? 'The storage never confirmed its upload.' : 'The storage did not answer.'),
  taken: !!change.taken, canRetry: !change.final && !isSending(ctx, change), waiting: !!change.waits && isSending(ctx, change),
});

/** The changes on their way, and the failed ones nobody has answered yet. */
export const listChanges = (ctx: OperationContext): SourceChange[] => changes(ctx)
  // One whose file or folder is gone has nothing to say or to try again.
  .filter((change) => isSending(ctx, change) || (change.entityId ? !!placeOf(ctx, change.kind, change.entityId) : !!folderById(ctx, change.parentId)) && !isShown(ctx, change))
  .map((change) => view(ctx, change));

/** Whoever looks at these folders reads them again. */
function tell(ctx: OperationContext, ...folders: (string | null)[]) {
  for (const folderId of new Set(folders)) if (folderId && folderById(ctx, folderId)) {
    ctx.emit({ type: 'drive.folder-checked', schemaVersion: 1, entity: folderRef(folderId), piiClass: 'none', payload: { folderId } });
  }
}

/** Names what the caller named: the other change may be about something they can't read. */
const beingChanged = (name: string) => substratError('conflict', `'${name}', or something in or around it, is being changed on the storage right now. Try again in a moment.`);
/** Refuse to write at a path while something is being changed there: the write would go to where it no longer is. */
export function refuseWhileChanging(ctx: OperationContext, path: string) {
  // One that waits has moved nothing yet, and a newer version is what it then waits for.
  const busy = changes(ctx).some((change) => isSending(ctx, change) && !change.waits && [change.from, change.to].some((at) => at !== null && contains(at, path)));
  if (busy) throw beingChanged(path.split('/').pop()!);
}

/** Refuse `op` where the space's source can't carry it out. */
function refuseUnlessAble(source: DriveSource, op: SourceChange['op'], kind: Kind) {
  if (!sourceAbilities(source)[ABILITY[op]]) throw substratError('conflict', cannot(source.provider, WHAT[op][kind]));
}

/**
 * The one check on a delete that can't be undone: a person has said yes to it. It stands here and not
 * with each caller, so that one who forgets, or has nobody to ask, deletes nothing.
 */
export function refuseUnconfirmed(confirm: string | undefined) {
  if (confirm !== DELETE_CONFIRMED) {
    throw substratError('forbidden', 'Nothing was deleted. A delete in this space removes it from the storage the space is connected to, for good, so a person has to do it in Canopy.');
  }
}

/** What a folder holds, as a person is told before they change it. */
export function folderContents(ctx: OperationContext, path: string) {
  const source = readSourceRow(ctx);
  const files = ctx.sql.query<{ id: string; current_version_id: string | null; item: number; sending: number }>(
    `SELECT f.id, f.current_version_id,
        EXISTS (SELECT 1 FROM drive_source_items i WHERE i.kind = 'file' AND i.entity_id = f.id AND i.connection_id = ? AND i.status NOT IN ('removed', 'claimed')) AS item,
        EXISTS (SELECT 1 FROM drive_source_pending p WHERE p.file_id = f.id AND p.last_error IS NULL) AS sending
       FROM drive_files f JOIN drive_folders d ON d.id = f.folder_id WHERE f.state = 'live' AND ${WITHIN}`, [source?.connection_id ?? '', ...within(path)]);
  const folders = ctx.sql.query<{ empty: number }>(
    `SELECT NOT EXISTS (SELECT 1 FROM drive_folders c WHERE c.parent_id = d.id) AND NOT EXISTS (SELECT 1 FROM drive_files f WHERE f.folder_id = d.id AND f.state = 'live') AS empty
       FROM drive_folders d WHERE ${WITHIN}`, within(path));
  return {
    files: files.length, folders: folders.length - 1,
    /** Files Canopy holds a copy of: what the trash can keep. */
    copies: files.filter((file) => file.current_version_id).length,
    /** What the source counts: each file, and each empty folder, which is an object of its own there. */
    objects: files.length + folders.filter((folder) => folder.empty).length,
    onlyHere: files.filter((file) => !file.item).length, sending: files.filter((file) => file.sending && sendStands(ctx, file.id) === 'going').length,
  };
}

const released = (ctx: OperationContext, file: File, folderId: string) => {
  // Trash retains its name, so it is released the way a landed delete releases it.
  const base = file.name.endsWith(` (removed ${file.id})`) ? file.name : `${file.name} (removed ${file.id})`;
  let name = base;
  while (ctx.sql.query('SELECT id FROM drive_files WHERE folder_id = ? AND name = ? AND id != ?', [folderId, name, file.id]).length) name += '-';
  return name;
};
/** Into the trash, when the file was never at the source or is no longer there. */
export function trashHere(ctx: OperationContext, fileId: string) {
  const file = fileById(ctx, fileId)!, now = ctx.now();
  ctx.sql.exec("UPDATE drive_files SET name = ?, state = 'trashed', deleted_at = ?, updated_at = ? WHERE id = ?", [released(ctx, file, file.folder_id), now, now, file.id]);
  ctx.sql.exec('DELETE FROM drive_source_pending WHERE file_id = ?', [file.id]);
  ctx.emit({ type: 'drive.file-trashed', schemaVersion: 1, entity: fileRef(file.id), piiClass: 'none', payload: { id: file.id, folder_id: file.folder_id } });
}
const atSource = (ctx: OperationContext, fileId: string, connectionId: string) => ctx.sql.query(
  "SELECT item_id FROM drive_source_items WHERE kind = 'file' AND entity_id = ? AND connection_id = ? AND status NOT IN ('removed', 'claimed')", [fileId, connectionId]).length > 0;

const STILL_SENDING = "is still on its way to the storage. Try again when it has arrived.";

/**
 * Ask the space's source to make a change. Everything that can be known to fail is refused here,
 * before anything leaves. Answers the change on its way, or null when the source is not concerned:
 * the caller makes it here. `waited`: the one kept for a file that has now arrived.
 */
export function askForChange(ctx: OperationContext, source: DriveSource, ask: Ask, waited?: Asked): SourceChange | null {
  const { op } = ask, kind: Kind = ask.op === 'create-folder' ? 'folder' : ask.kind;
  refuseUnlessAble(source, op, kind);
  if (ask.op === 'delete') refuseUnconfirmed(ask.confirm);
  const connector = connectorOf(source.provider), event = connector.changes?.event;
  if (!event) throw substratError('conflict', cannot(source.provider, WHAT[op][kind]));
  const place = ask.op === 'create-folder' ? null : placeOf(ctx, kind, ask.id);
  if (ask.op !== 'create-folder' && !place) throw substratError('not_found', `${kind} not found: ${ask.id}`);

  /** Since when the file has been on its way, for a change that has to wait for it. */
  let uploading: string | null = null;
  if (kind === 'file' && ask.op !== 'create-folder') {
    const stands = sendStands(ctx, ask.id);
    if (stands === 'going') uploading = sendBegan(ctx, ask.id);
    else if (!atSource(ctx, ask.id, source.connectionId)) {
      // One that is not confirmed may be there: the connector looks, and deletes it if it is this file's.
      if (ask.op !== 'delete') throw substratError('conflict', stands === 'unconfirmed' ? `The storage has not confirmed '${place!.name}'. Retry its upload first, then ${ask.op} it.` : `'${place!.name}' is not on the storage yet. Send it first, then ${ask.op} it.`);
      // It never got there, so there is nothing there to change. Canopy's own file can still be deleted.
      if (stands !== 'unconfirmed') return null;
    }
  }

  // A name as the source will have it, so that what comes back is what was asked for.
  const written = (name: string) => (connector.uploads?.composeNames ? name.trim().normalize('NFC') : name.trim());
  const newName = ask.op === 'create-folder' || ask.op === 'rename' ? written(ask.name) : null;
  if (newName !== null && (!segment.safeParse(newName).success || newName === '.' || newName === '..')) throw substratError('validation_failed', `'${newName}' can't be used as a name`);
  const parent = ask.op === 'create-folder' ? ask.parent : ask.op === 'move' ? ask.to : folderById(ctx, place!.parentId)!;
  const name = newName ?? place!.name;
  const from = place?.path ?? null, to = op === 'delete' ? null : under(parent.path, name);
  // A connector trims each name on the way, so the change would be made to something else.
  for (const path of [from, to]) if (path?.split('/').some((part) => part !== part.trim())) {
    throw substratError('conflict', "A name here starts or ends with a space, which can't be changed from Canopy. Rename it on your storage first.");
  }
  if (from !== null && from === to) throw substratError('conflict', `'${name}' is already there`);
  if (kind === 'folder' && from !== null && to !== null && contains(from, to)) throw substratError('validation_failed', 'a folder cannot move inside itself');

  const overlapping = changes(ctx).some((change) => isSending(ctx, change)
    && [change.from, change.to].some((a) => a !== null && [from, to].some((b) => b !== null && (contains(a, b) || contains(b, a)))));
  if (overlapping) throw beingChanged(name);

  if (to !== null) {
    const forms = [...new Set([name, name.normalize('NFC'), name.normalize('NFD')])];
    for (const form of forms) {
      const folder = ctx.sql.query<Folder>('SELECT * FROM drive_folders WHERE path = ?', [under(parent.path, form)])[0];
      const file = ctx.sql.query<File>('SELECT * FROM drive_files WHERE folder_id = ? AND name = ?', [parent.id, form])[0];
      if ((folder && folder.id !== (ask.op === 'create-folder' ? null : ask.id)) || (file?.state === 'live' && file.id !== (ask.op === 'create-folder' ? null : ask.id))) {
        throw substratError('conflict', `'${name}' already exists in ${parent.path ? `'${parent.name}'` : 'this space'}. Pick another name.`);
      }
      // One in the trash would stand in the way of what comes back from the source.
      if (file?.state === 'trashed') ctx.sql.exec('UPDATE drive_files SET name = ? WHERE id = ?', [released(ctx, file, parent.id), file.id]);
    }
  }
  if (kind === 'folder' && from !== null) {
    const held = folderContents(ctx, from), limit = connector.limits?.moveObjects;
    if (held.sending) throw substratError('conflict', `A file in '${place!.name}' ${STILL_SENDING}`);
    if (op === 'delete' && held.onlyHere) throw substratError('conflict', `'${place!.name}' holds ${held.onlyHere === 1 ? 'a file that is' : `${held.onlyHere} files that are`} only in Canopy. Send or delete ${held.onlyHere === 1 ? 'it' : 'them'} first.`);
    if (op !== 'delete' && limit && held.objects > limit) throw substratError('conflict', `'${place!.name}' holds ${held.objects} files and folders. One with more than ${limit} has to be ${op === 'move' ? 'moved' : 'renamed'} on the storage itself.`);
  }

  // What was asked of it before and failed is replaced; what is for another source, or for something gone, is over.
  const now = ctx.now(), current = new Set(changes(ctx).map((change) => change.id));
  for (const old of allChanges(ctx)) {
    const same = old.entityId ? ask.op !== 'create-folder' && old.entityId === ask.id : op === 'create-folder' && old.to === to;
    if (same || !current.has(old.id) || (!isSending(ctx, old) && old.entityId && !placeOf(ctx, old.kind, old.entityId))) forget(ctx, old.id);
  }
  const change: Asked = {
    id: waited?.id ?? ulid(), op, kind, connectionId: source.connectionId, folder: normalFolder(source.folder), entityId: ask.op === 'create-folder' ? null : ask.id,
    parentId: place?.parentId ?? parent.id, toParentId: ask.op === 'move' ? parent.id : null,
    from, to, name: place?.name ?? name, newName: place ? newName : null, at: waited?.at ?? now, heard: now, state: 'sending', error: null,
    // Given up on when its upload is, so that the two never tell a person different things.
    ...(uploading ? { waits: true as const, heard: uploading } : {}),
  };
  keep(ctx, change);
  if (!uploading) send(ctx, change, event);
  tell(ctx, change.parentId, change.toParentId);
  return view(ctx, change);
}

const waitingFor = (ctx: OperationContext, fileId?: string) =>
  changes(ctx).filter((change) => change.waits && isSending(ctx, change) && (!fileId || change.entityId === fileId));

/**
 * Ask the source for the changes whose file has arrived. Checked as if asked now, since the name may
 * be taken or the folder gone by now; one that can't be made any more fails with the reason.
 */
export function askForArrived(ctx: OperationContext, source: DriveSource | null) {
  for (const change of source ? waitingFor(ctx) : []) {
    const id = change.entityId!;
    if (sendStands(ctx, id)) continue;
    forget(ctx, change.id);
    try {
      if (!atSource(ctx, id, change.connectionId)) throw substratError('conflict', 'Its upload did not reach the storage.');
      const to = change.toParentId ? folderById(ctx, change.toParentId) : undefined;
      if (change.op === 'move' && !to) throw substratError('conflict', 'The folder it was to go to is gone.');
      askForChange(ctx, source!, change.op === 'move' ? { op: 'move', kind: 'file', id, to: to! }
        : change.op === 'rename' ? { op: 'rename', kind: 'file', id, name: change.newName! } : { op: 'delete', kind: 'file', id, confirm: DELETE_CONFIRMED }, change);
    } catch (error) {
      if (!placeOf(ctx, 'file', id)) continue;
      const { waits: _over, ...rest } = change;
      keep(ctx, { ...rest, state: 'failed', error: (error instanceof Error ? error.message : String(error)).slice(0, 500) });
      tell(ctx, change.parentId, change.toParentId);
    }
  }
}

/** The upload a change waits for failed: for good, and the change is over, or the platform tries it again. */
export function uploadFailed(ctx: OperationContext, fileId: string, error: string, refused: boolean) {
  for (const change of waitingFor(ctx, fileId)) {
    const reason = `Its upload did not reach the storage: ${error}`.slice(0, 500);
    const { waits: _over, ...rest } = change;
    keep(ctx, refused ? { ...rest, state: 'failed', error: reason } : { ...change, error: reason });
    tell(ctx, change.parentId, change.toParentId);
  }
}

/** The request as a connector that declares `changes` takes it: paths within the space. A rename is a move within one folder. */
function send(ctx: OperationContext, change: Asked, event: string) {
  const request = change.op === 'create-folder' ? { op: 'mkdir', path: change.to }
    : change.op === 'delete' ? { op: 'delete', items: [{ path: change.from, kind: change.kind }] }
      : { op: 'move', kind: change.kind, from: change.from, to: change.to };
  ctx.emit({ type: event, schemaVersion: 1, entity: folderRef(change.parentId), piiClass: 'none', payload: { request, changeId: change.id } });
}

/** What a connector reads before it starts: whether the change still stands, and for which folder at the source. */
export function readChange(ctx: OperationContext, id: string) {
  const change = changes(ctx).find((c) => c.id === id);
  return { active: !!change && isSending(ctx, change) && !change.waits, folder: normalFolder(readSourceRow(ctx)?.folder ?? '') };
}

/**
 * How one delivery went. `more`: it did its share and is to be asked again. `error: null`: it is
 * done. An error is final when the connector `refused`; otherwise the platform tries again, and the
 * change stays on its way and says why it takes long. `taken`: another name would do.
 */
export function recordChange(ctx: OperationContext, id: string, value: unknown) {
  const change = changes(ctx).find((c) => c.id === id);
  if (!change || !isSending(ctx, change)) return;
  const { error, refused, taken, more } = (value ?? {}) as { error?: unknown; refused?: unknown; taken?: unknown; more?: unknown };
  const heard = ctx.now();
  if (more === true) {
    keep(ctx, { ...change, heard, error: null });
    const event = connectorOf(readSourceRow(ctx)?.provider).changes?.event;
    if (event) send(ctx, change, event);
    return;
  }
  if (typeof error === 'string') {
    const failed = { ...change, error: error.slice(0, 500), ...(taken === true ? { taken: true as const } : {}) };
    // `heard` stays: a storage that keeps failing is given up on, like one that never answers.
    keep(ctx, refused === true ? { ...failed, state: 'failed', heard } : failed);
  } else if (error === null) {
    finish(ctx, change);
    if (isShown(ctx, change)) forget(ctx, id);
    else {
      keep(ctx, { ...change, state: 'failed', final: true, heard, error: change.op === 'delete'
        ? `Deleted on the storage. '${change.name}' stays here because it still holds files.`
        : 'Done on the storage, but not shown here yet. The next sync tries again.' });
    }
  } else return;
  tell(ctx, change.parentId, change.toParentId);
}

/** What the landing leaves to whoever asked for the change. */
function finish(ctx: OperationContext, change: Asked) {
  if (change.op === 'rename' && change.kind === 'file') {
    const file = fileById(ctx, change.entityId!);
    if (!file || !isShown(ctx, change)) return;
    // As for any rename by a person: the name it came with is kept, and the one they typed is pinned.
    const first = file.original_name ?? change.name;
    ctx.sql.exec('UPDATE drive_files SET original_name = ?, pinned_name = ? WHERE id = ?', [first === file.name ? null : first, file.name, file.id]);
    ctx.emit({ type: 'drive.file-named', schemaVersion: 1, entity: fileRef(file.id), piiClass: 'none', payload: { fileId: file.id } });
  }
  if (change.op !== 'delete') return;
  if (change.kind === 'folder') { removeFolders(ctx, change.entityId!); return; }
  // A version that never reached the storage outlives the object there. This delete was about the file.
  if (fileById(ctx, change.entityId!)?.state === 'live' && !atSource(ctx, change.entityId!, change.connectionId)) trashHere(ctx, change.entityId!);
  // The next object by this name is another file.
  ctx.sql.exec("DELETE FROM drive_source_items WHERE kind = 'file' AND entity_id = ?", [change.entityId]);
}

/**
 * Take a folder deleted at its source off the space, with the folders in it. What the trash keeps
 * from them goes to the folder above, under which it stays readable to whoever could read it there.
 * A folder that still holds something stays, and so do the ones above it.
 */
function removeFolders(ctx: OperationContext, folderId: string) {
  const root = folderById(ctx, folderId);
  if (!root) return;
  const folders = ctx.sql.query<Folder>(`SELECT * FROM drive_folders d WHERE ${WITHIN} ORDER BY length(d.path) DESC`, within(root.path));
  for (const folder of folders) {
    for (const file of ctx.sql.query<File>('SELECT * FROM drive_files WHERE folder_id = ?', [folder.id])) {
      if (file.state === 'live' && !ctx.sql.query("SELECT item_id FROM drive_source_items WHERE kind = 'file' AND entity_id = ? AND status != 'removed'", [file.id]).length) trashHere(ctx, file.id);
      if (fileById(ctx, file.id)!.state !== 'live') {
        ctx.relink(fileRef(file.id), folderRef(folder.id), folderRef(root.parent_id));
        ctx.sql.exec('UPDATE drive_files SET folder_id = ?, name = ? WHERE id = ?', [root.parent_id, released(ctx, fileById(ctx, file.id)!, root.parent_id), file.id]);
        ctx.sql.exec("DELETE FROM drive_source_items WHERE kind = 'file' AND entity_id = ?", [file.id]);
      }
    }
    const held = ctx.sql.query('SELECT id FROM drive_files WHERE folder_id = ? UNION ALL SELECT id FROM drive_folders WHERE parent_id = ? UNION ALL SELECT message_id FROM drive_mail_messages WHERE folder_id = ? UNION ALL SELECT folder_id FROM drive_mail_root WHERE folder_id = ? LIMIT 1',
      [folder.id, folder.id, folder.id, folder.id]).length;
    if (held) continue;
    ctx.sql.exec("DELETE FROM drive_source_items WHERE kind = 'folder' AND entity_id = ?", [folder.id]);
    ctx.sql.exec('DELETE FROM drive_folder_shares WHERE folder_id = ?', [folder.id]);
    ctx.sql.exec('DELETE FROM drive_source_refresh WHERE folder_id = ?', [folder.id]);
    ctx.sql.exec('UPDATE drive_projects SET folder_id = NULL WHERE folder_id = ?', [folder.id]);
    ctx.sql.exec('DELETE FROM drive_folders WHERE id = ?', [folder.id]);
    // A mirror reads the folder again, and finds that it is gone.
    ctx.emit({ type: 'drive.folder-moved', schemaVersion: 1, entity: folderRef(folder.id), piiClass: 'none', payload: { id: folder.id, parent_id: folder.parent_id, path: folder.path } });
  }
}

/** Found before it is answered, so that who may answer is settled before anything is said about it. */
export function changeById(ctx: OperationContext, id: string) {
  const change = changes(ctx).find((c) => c.id === id);
  if (!change) throw substratError('not_found', 'this change is over');
  return change;
}

/** A change a person answers: one that failed, or one the storage keeps failing at. */
export function takeChange(ctx: OperationContext, id: string, answer: 'retry' | 'dismiss') {
  const change = changeById(ctx, id);
  const sending = isSending(ctx, change);
  if (sending && (answer === 'retry' || (!change.error && !change.waits))) throw substratError('conflict', 'this change is still on its way');
  if (answer === 'retry' && change.final) throw substratError('conflict', 'this change was made: there is nothing to try again');
  return { change, drop: () => { forget(ctx, id); tell(ctx, change.parentId, change.toParentId); } };
}
