import { substratError, type FileSourceChange } from '@substrat-run/contracts';
import { assertAllowed, ulid, type OperationContext } from '@substrat-run/kernel';
import { DRIVE_PERM } from './manifest.js';
import { segment } from '../spec/model.js';
import { arrivedName, sealedEnding } from '../spec/sealed.js';
import { queueArrival } from './automation.js';
import { folderNoLongerTakes, forgetEndedUploads, type DirectUpload } from './direct-upload.js';
import { canAdoptPendingSend, keepInHistory, outlivesObject, sendArrived, unconfirmedSend } from './source-send.js';

type Upsert = Extract<FileSourceChange, { change: 'upsert' }>;
type Item = { entity_id: string; kind: string; status: string };
type Folder = { id: string; parent_id: string; path: string };
type File = { id: string; folder_id: string; name: string; state: string; current_version_id: string | null; original_name: string | null };
const ref = (entityType: string, entityId: string) => ({ entityType, entityId });

/** The content a file shows now, and whether this connection landed it (or a person, or a send, wrote it). */
type Current = { attachmentId: string | null; landed: boolean };
type Landed = { entity?: { entityType: string; entityId: string }; ok?: boolean; current?: Current | null };

/**
 * A file a person's browser sent straight to the storage (`direct-upload.ts`), as the platform lands it
 * once the upload is finished. Two things differ from what the connector lands, and are put right here:
 * the platform names an item by its place in the bound folder, the connector by its whole key; and
 * `at-source` is what the connector says with `null`.
 *
 * The file lands in the folder the upload was started in, found by its id (`drive_direct_uploads`), and only
 * while that folder is where it was, seen by the same people: the upload completes into the folder as it is
 * at completion, found by its id, never by a path. Only an upload the finish step let through
 * lands; it then forgets the upload, so a second landing of it changes nothing.
 *
 * Null leaves it to the connector's next look at the folder, which lands it with an id of its own: where
 * nothing here finished it, where the folder is gone, moved or seen by others now, where the name was taken
 * meanwhile, or where the id still belongs to a file that has moved (a moved file keeps its id, and landing
 * on it would move that file back).
 */
function sentStraight(ctx: OperationContext, change: Upsert): Upsert | null {
  const folder = ctx.sql.query<{ folder: string }>('SELECT folder FROM drive_source WHERE id = 1 AND connection_id = ?', [change.connectionId])[0]?.folder.replace(/^\/+|\/+$/g, '');
  const itemId = folder ? `${folder}/${change.itemId}` : change.itemId;
  const upload = ctx.sql.query<DirectUpload>(
    'SELECT * FROM drive_direct_uploads WHERE directory = ? AND name = ? AND finishing_at IS NOT NULL ORDER BY finishing_at DESC LIMIT 1',
    [change.path.split('/').slice(0, -1).join('/'), change.name],
  )[0];
  if (!upload) return null;
  ctx.sql.exec('DELETE FROM drive_direct_uploads WHERE session_id = ?', [upload.session_id]);
  if (folderNoLongerTakes(ctx, upload)) return null;
  const parent = { id: upload.folder_id };
  const held = ctx.sql.query<Item>('SELECT * FROM drive_source_items WHERE connection_id = ? AND item_id = ?', [change.connectionId, itemId])[0];
  const there = ctx.sql.query<File>('SELECT * FROM drive_files WHERE folder_id = ? AND name = ?', [parent.id, change.name])[0];
  if (there && there.id !== held?.entity_id) return null;
  if (held && held.status !== 'removed' && held.entity_id !== there?.id) return null;
  return { ...change, itemId, content: null };
}

/**
 * Land source identities into ordinary drive rows; repeats preserve ids and version history.
 *
 * A file's upsert also answers its `current` content. A connector call that fails keeps what it
 * landed here and loses everything it meant to remember, so what the connector holds can be older
 * than the file: `current` is how it learns which version its next `content` really replaces.
 *
 * A new a3doc item takes a file being sent to the source by its NAME, which proves nothing: a3doc can
 * hold another document called the same. So it only has a claim (`claimed`) until its content has
 * landed in the file. Until then the next item of that name takes the file over, and an item that
 * goes by another name, or is deleted, leaves the file where it is.
 */
export async function landSourceChange(ctx: OperationContext, landed: FileSourceChange): Promise<Landed> {
  assertAllowed(await ctx.check(DRIVE_PERM.landSource));
  forgetEndedUploads(ctx);
  const change = landed.change === 'upsert' && landed.content === 'at-source' ? sentStraight(ctx, landed) : landed;
  if (!change) return { ok: true };
  const held = ctx.sql.query<Item>('SELECT * FROM drive_source_items WHERE connection_id = ? AND item_id = ?', [change.connectionId, change.itemId])[0];
  if (held && held.kind !== change.kind) throw substratError('conflict', 'source item changed kind');
  // Only an upsert says how large the file is there; the rest keep what is known.
  const size = change.change === 'upsert' && change.kind === 'file' ? change.size : null;
  const remember = (id: string, status = 'ready') => ctx.sql.exec(
    `INSERT INTO drive_source_items (connection_id, item_id, kind, entity_id, status, size) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(connection_id, item_id) DO UPDATE SET status = excluded.status, entity_id = excluded.entity_id, size = COALESCE(excluded.size, size)`,
    [change.connectionId, change.itemId, change.kind, id, status, size],
  );
  const now = ctx.now();
  if (change.change === 'delete') {
    if (!held || held.status === 'removed') return { ok: true };
    // A claim made nothing here, so it takes nothing away.
    if (held.status === 'claimed') { ctx.sql.exec('DELETE FROM drive_source_items WHERE connection_id = ? AND item_id = ?', [change.connectionId, change.itemId]); return { ok: true }; }
    if (change.kind === 'file') {
      const file = ctx.sql.query<File>('SELECT * FROM drive_files WHERE id = ?', [held.entity_id])[0];
      const unsent = file?.state === 'live' ? outlivesObject(ctx, file.id, change.connectionId) : null;
      if (file && unsent) {
        // Only the tie to the object goes: the send, tried again, makes a new one.
        ctx.sql.exec('DELETE FROM drive_source_items WHERE connection_id = ? AND item_id = ?', [change.connectionId, change.itemId]);
        if (file.current_version_id !== unsent) {
          ctx.sql.exec('UPDATE drive_files SET current_version_id = ?, updated_at = ? WHERE id = ?', [unsent, now, file.id]);
          ctx.emit({ type: 'drive.file-written', schemaVersion: 1, entity: ref('file', file.id), piiClass: 'none', payload: { id: file.id, folder_id: file.folder_id, current_version_id: unsent } });
        }
        return { ok: true };
      }
      if (file?.state === 'live') {
        // Trash retains its name, so release the original name without touching siblings.
        let name = `${file.name} (removed ${file.id})`;
        while (ctx.sql.query('SELECT id FROM drive_files WHERE folder_id = ? AND name = ? AND id != ?', [file.folder_id, name, file.id]).length) name += '-';
        ctx.sql.exec("UPDATE drive_files SET name = ?, state = 'trashed', deleted_at = ?, updated_at = ? WHERE id = ?", [name, now, now, file.id]);
        ctx.emit({ type: 'drive.file-trashed', schemaVersion: 1, entity: ref('file', file.id), piiClass: 'none', payload: { id: file.id, folder_id: file.folder_id } });
      }
    }
    // A folder's absence says nothing about its children. Keep the container for held items.
    remember(held.entity_id, 'removed');
    return { ok: true };
  }
  if (change.change === 'content') {
    if (!held || held.kind !== 'file' || held.status === 'removed') throw substratError('conflict', 'source content has no live item');
    const file = ctx.sql.query<File>('SELECT * FROM drive_files WHERE id = ?', [held.entity_id])[0];
    if (!file || file.state !== 'live') throw substratError('conflict', 'source file is not live');
    const attachment = ctx.sql.query<{ entity_id: string; size: number; content_type: string; sha256: string }>(
      "SELECT entity_id, size, content_type, sha256 FROM _substrat_attachments WHERE id = ? AND entity_type = 'file'", [change.attachment.id],
    )[0];
    if (!attachment || attachment.entity_id !== file.id) throw substratError('validation_failed', 'source attachment belongs to another file');
    const current = file.current_version_id ? ctx.sql.query<{ blob_ref: string | null }>('SELECT blob_ref FROM drive_file_versions WHERE id = ?', [file.current_version_id])[0] : undefined;
    // The source listed the very bytes this space sent (the connector lands a sent attachment only
    // for an object whose ETag is the one its write got): the source is now known to hold the file.
    // Only the send of the content shown, or of the bytes that landed, is settled by this. A refused
    // version kept in the history never went out: it stays marked, and outlives the bucket's file.
    const settles = [file.id, current?.blob_ref ?? null, change.attachment.id, file.id, attachment.sha256];
    const SETTLED = `file_id = ? AND (attachment_id IN (?, ?) OR attachment_id IN (SELECT id FROM _substrat_attachments WHERE entity_type = 'file' AND entity_id = ? AND sha256 = ?))`;
    if (current?.blob_ref === change.attachment.id) {
      remember(file.id);
      ctx.sql.exec(`DELETE FROM drive_source_pending WHERE ${SETTLED}`, settles);
      return { ok: true };
    }
    // A connector call can fail after landing bytes, rolling back its cursor. Retrying identical
    // bytes must also be harmless when the attachment upload produced a new id.
    const currentBytes = current?.blob_ref ? ctx.sql.query<{ sha256: string }>('SELECT sha256 FROM _substrat_attachments WHERE id = ?', [current.blob_ref])[0] : undefined;
    if (currentBytes?.sha256 === attachment.sha256) {
      remember(file.id);
      ctx.sql.exec(`DELETE FROM drive_source_pending WHERE ${SETTLED}`, settles);
      return { ok: true };
    }
    // `replaces` names the content the connector last knew. The same bytes under another attachment
    // id are that content: a retry that landed nothing (above) left the connector holding the id of
    // its own upload, not the one this file kept.
    const replacesCurrent = (current?.blob_ref ?? null) === change.replaces || (!!currentBytes && !!change.replaces && ctx.sql.query<{ sha256: string }>(
      "SELECT sha256 FROM _substrat_attachments WHERE id = ? AND entity_type = 'file' AND entity_id = ?", [change.replaces, file.id],
    )[0]?.sha256 === currentBytes.sha256);
    const unconfirmed = replacesCurrent ? null : unconfirmedSend(ctx, file.id, change.connectionId, current?.blob_ref ?? null, change.attachment.id);
    if (unconfirmed === 'older') { remember(file.id); return { ok: true }; }
    if (!replacesCurrent && !unconfirmed) throw substratError('conflict', 'stale source content: current version changed');
    const id = ulid();
    ctx.sql.exec(`INSERT INTO drive_file_versions (id, file_id, source, blob_ref, mime, size, created_at, created_by)
      VALUES (?, ?, 'blob', ?, ?, ?, ?, ?)`, [id, file.id, change.attachment.id, attachment.content_type, attachment.size, now, ctx.principal]);
    ctx.link(ref('file_version', id), ref('file', file.id));
    // Not `updated_at`: the upsert before this set it to when the source last changed the file.
    ctx.sql.exec('UPDATE drive_files SET current_version_id = ? WHERE id = ?', [id, file.id]);
    remember(file.id);
    const echoed = !unconfirmed && ctx.sql.query(`SELECT file_id FROM drive_source_pending WHERE ${SETTLED}`, settles).length > 0;
    // Both files are kept, and the person is told where theirs is; a send that came back is done.
    if (unconfirmed) keepInHistory(ctx, file.id);
    else ctx.sql.exec(`DELETE FROM drive_source_pending WHERE ${SETTLED}`, settles);
    ctx.emit({ type: 'drive.file-written', schemaVersion: 1, entity: ref('file', file.id), piiClass: 'none', payload: { id: file.id, folder_id: file.folder_id, current_version_id: id } });
    // A file this space sent out and the source echoed back is not news; one it never held is.
    if (!echoed) queueArrival(ctx, file.id, id, null);
    return { ok: true };
  }
  const parts = change.path.split('/');
  if (!parts.length || parts.some((part) => !segment.safeParse(part).success) || parts.at(-1) !== change.name) {
    throw substratError('validation_failed', 'source path must contain valid segments and end in its name');
  }
  const parentPath = parts.slice(0, -1).join('/');
  const parent = ctx.sql.query<Folder>('SELECT * FROM drive_folders WHERE path = ?', [parentPath])[0];
  if (!parent) throw substratError('conflict', 'source parent folder has not landed');
  if (change.kind === 'folder') {
    let prior = held ? ctx.sql.query<Folder>('SELECT * FROM drive_folders WHERE id = ?', [held.entity_id])[0] : undefined;
    const atPath = ctx.sql.query<Folder>('SELECT * FROM drive_folders WHERE path = ?', [change.path])[0];
    // A folder made here and sent to the source comes back as the source's item: adopt it, unless
    // another source item already holds it.
    if (!prior && atPath && !ctx.sql.query('SELECT item_id FROM drive_source_items WHERE kind = ? AND entity_id = ?', ['folder', atPath.id]).length) prior = atPath;
    if (atPath && atPath.id !== prior?.id) throw substratError('conflict', 'source folder path is occupied');
    const id = prior?.id ?? ulid();
    if (!prior) {
      ctx.sql.exec('INSERT INTO drive_folders (id, parent_id, path, name, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)', [id, parent.id, change.path, change.name, now, ctx.principal]);
      ctx.link(ref('folder', id), ref('folder', parent.id));
      ctx.emit({ type: 'drive.folder-created', schemaVersion: 1, entity: ref('folder', id), piiClass: 'none', payload: { id, parent_id: parent.id, path: change.path } });
    } else if (prior.path !== change.path) {
      if (parent.path === prior.path || parent.path.startsWith(`${prior.path}/`)) throw substratError('conflict', 'source folder cannot move into itself');
      if (prior.parent_id !== parent.id) ctx.relink(ref('folder', id), ref('folder', prior.parent_id), ref('folder', parent.id));
      // One statement for every descendant. SQL `length` on both sides, because JS counts UTF-16
      // units and SQLite counts characters, and LIKE would read `%` and `_` in a name as wildcards.
      ctx.sql.exec("UPDATE drive_folders SET path = ? || substr(path, length(?) + 1) WHERE substr(path, 1, length(?) + 1) = ? || '/'",
        [change.path, prior.path, prior.path, prior.path]);
      ctx.sql.exec('UPDATE drive_folders SET parent_id = ?, path = ?, name = ? WHERE id = ?', [parent.id, change.path, change.name, id]);
      ctx.emit({ type: 'drive.folder-renamed', schemaVersion: 1, entity: ref('folder', id), piiClass: 'none', payload: { id, parent_id: parent.id, path: change.path, name: change.name } });
    }
    remember(id);
    return { entity: ref('folder', id) };
  }
  let prior = held ? ctx.sql.query<File>('SELECT * FROM drive_files WHERE id = ?', [held.entity_id])[0] : undefined;
  const occupied = ctx.sql.query<File>('SELECT * FROM drive_files WHERE folder_id = ? AND name = ?', [parent.id, change.name])[0];
  const usesProvisionalClaims = () => ctx.sql.query(
    "SELECT id FROM drive_source WHERE id = 1 AND connection_id = ? AND provider = 'canopy.a3doc'", [change.connectionId],
  ).length > 0;
  let claimed = held?.status === 'claimed' && usesProvisionalClaims();
  let displacedClaim: Item | undefined;
  if (claimed && prior && (prior.folder_id !== parent.id || prior.name !== change.name)) { prior = undefined; claimed = false; }
  // A bucket's item is its key, so a name deleted there and written again from here comes back as the
  // removed item. It is the file being sent now, not the one in the trash.
  if (held?.status === 'removed' && prior?.state !== 'live' && occupied?.state === 'live' && occupied.id !== prior?.id
    && !usesProvisionalClaims() && canAdoptPendingSend(ctx, occupied.id, change.connectionId)) prior = undefined;
  if (!prior && occupied?.state === 'live' && canAdoptPendingSend(ctx, occupied.id, change.connectionId)) {
    if (!usesProvisionalClaims()) {
      prior = occupied;
    } else {
      const holder = ctx.sql.query<Item>("SELECT * FROM drive_source_items WHERE kind = 'file' AND entity_id = ?", [occupied.id])[0];
      if (!holder || holder.status === 'claimed') {
        displacedClaim = holder;
        prior = occupied;
        claimed = true;
      }
    }
  }
  // An oversized item cannot send the bytes needed to confirm that it owns the pending file.
  if ((occupied && occupied.id !== prior?.id) || (claimed && change.content === 'too-large')) {
    throw substratError('conflict', 'source file name is occupied');
  }
  if (displacedClaim) ctx.sql.exec("DELETE FROM drive_source_items WHERE kind = 'file' AND entity_id = ?", [displacedClaim.entity_id]);
  // A bucket file taken over by its send may still be the item of a folder the space was bound to before.
  else if (prior && prior.id === occupied?.id && prior.id !== held?.entity_id) {
    ctx.sql.exec("DELETE FROM drive_source_items WHERE kind = 'file' AND entity_id = ? AND NOT (connection_id = ? AND item_id = ?)", [prior.id, change.connectionId, change.itemId]);
  }
  const id = prior?.id ?? ulid();
  // When the source last changed the file, not when it reached this space; without one, now.
  const sourceTime = Date.parse(change.lastModifiedAt ?? '');
  const sourceModified = Number.isNaN(sourceTime) ? null : new Date(sourceTime).toISOString();
  const modified = sourceModified ?? now;
  if (!prior) {
    ctx.sql.exec("INSERT INTO drive_files (id, folder_id, name, created_at, updated_at, state) VALUES (?, ?, ?, ?, ?, 'live')", [id, parent.id, change.name, now, modified]);
    ctx.link(ref('file', id), ref('folder', parent.id));
    ctx.emit({ type: 'drive.file-created', schemaVersion: 1, entity: ref('file', id), piiClass: 'none', payload: { id, folder_id: parent.id } });
  } else if (prior.folder_id !== parent.id || prior.name !== change.name || prior.state !== 'live') {
    if (prior.folder_id !== parent.id) ctx.relink(ref('file', id), ref('folder', prior.folder_id), ref('folder', parent.id));
    // A rename on the storage is not a person's here, so it is only remembered where the name began or stopped saying "encrypted".
    // One back from Trash was called what it was before Trash put its id after the name.
    const tail = prior.name.lastIndexOf(` (removed ${prior.id})`), was = tail < 0 ? prior.name : prior.name.slice(0, tail);
    const original = sealedEnding(was) === sealedEnding(change.name) ? prior.original_name : arrivedName(prior.original_name, was, change.name);
    ctx.sql.exec("UPDATE drive_files SET folder_id = ?, name = ?, original_name = ?, state = 'live', deleted_at = NULL, updated_at = ? WHERE id = ?", [parent.id, change.name, original, modified, id]);
    ctx.emit({ type: 'drive.file-renamed', schemaVersion: 1, entity: ref('file', id), piiClass: 'none', payload: { id, folder_id: parent.id, name: change.name } });
  }
  // New bytes announce themselves in the `content` change, so the date alone needs no event.
  if (prior && (sourceModified || change.content === 'follows')) ctx.sql.exec('UPDATE drive_files SET updated_at = ? WHERE id = ?', [modified, id]);
  // `null` for a file: its bytes stay at the source (an S3 file outside the space's backup folders).
  // A copy held from before is no longer the source's content, so it stops being current; it stays
  // in the file's history.
  // One that arrived and was changed there since has been replaced: its own echo says `follows`.
  if ((change.content === null || change.content === 'too-large') && sendArrived(ctx, id, change.connectionId)) ctx.sql.exec('DELETE FROM drive_source_pending WHERE file_id = ?', [id]);
  // Except a version still on its way there: it is what the source is about to hold, or what it refused.
  const outgoing = prior?.current_version_id ? ctx.sql.query(
    `SELECT p.file_id FROM drive_source_pending p JOIN drive_file_versions v ON v.blob_ref = p.attachment_id AND v.file_id = p.file_id
      WHERE p.file_id = ? AND v.id = ?`, [id, prior.current_version_id]).length > 0 : false;
  if (change.content === null && prior?.current_version_id && !outgoing) {
    ctx.sql.exec('UPDATE drive_files SET current_version_id = NULL WHERE id = ?', [id]);
    // Said as a write, so a mirror that reads changes incrementally drops the copy too.
    ctx.emit({ type: 'drive.file-written', schemaVersion: 1, entity: ref('file', id), piiClass: 'none', payload: { id, folder_id: parent.id, current_version_id: null } });
  }
  remember(id, change.content === 'too-large' ? 'too-large' : change.content === null ? 'at-source' : claimed ? 'claimed' : 'ready');
  const shown = ctx.sql.query<{ blob_ref: string | null; created_by: string }>(
    'SELECT v.blob_ref, v.created_by FROM drive_files f JOIN drive_file_versions v ON v.id = f.current_version_id WHERE f.id = ?', [id],
  )[0];
  return { entity: ref('file', id), current: shown ? { attachmentId: shown.blob_ref, landed: shown.created_by === ctx.principal } : null };
}
