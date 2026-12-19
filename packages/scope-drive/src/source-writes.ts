/**
 * How a file written in a space goes on to its source. What each source takes is its connector's own
 * declaration (`connector-declaration.ts`).
 *
 * Why the bucket's send sits with `drive/record-version` and not with its callers: that operation is
 * the one door every new version goes through (upload, online save, WebDAV, a flow's copy, a restored
 * version), so the version and the request to send it are one transaction. No caller can forget it.
 * a3doc's send is a step of its own after the version, because it carries the other categories and
 * a3doc keeps what it was sent for ever.
 */
import { fileSourceWriteRequest, substratError, type FileSourceConflict } from '@substrat-run/contracts';
import type { OperationContext } from '@substrat-run/kernel';
import { connectorOf } from './connector-declaration.js';
import { beginBucketSend, readSourceRow } from './source-send.js';
import { refuseWhileChanging } from './source-changes.js';

interface SendableFile { id: string; folder_id: string; name: string; current_version_id: string | null }

/** A live file's current bytes as a write request into its own folder, for any file source. */
export function sourceWrite(ctx: OperationContext, file: SendableFile, conflict: FileSourceConflict, source: string) {
  const version = ctx.sql.query<{ source: string; blob_ref: string | null; size: number }>('SELECT source, blob_ref, size FROM drive_file_versions WHERE id = ?', [file.current_version_id])[0];
  if (!version?.blob_ref || version.source !== 'blob') throw substratError('conflict', `upload the file before sending it to ${source}`);
  const folder = ctx.sql.query<{ path: string }>('SELECT path FROM drive_folders WHERE id = ?', [file.folder_id])[0]!;
  const payload = fileSourceWriteRequest.parse({ directory: folder.path, files: [{ attachmentId: version.blob_ref, name: file.name, size: version.size }], conflict });
  return { payload, attachmentId: version.blob_ref };
}

const itemStatus = (ctx: OperationContext, fileId: string, connectionId: string) =>
  ctx.sql.query<{ status: string }>("SELECT status FROM drive_source_items WHERE kind = 'file' AND entity_id = ? AND connection_id = ?", [fileId, connectionId])[0]?.status;

/**
 * The file is listed here but its only content is at the source: too large to copy, outside the
 * space's backup folders, or listed by a sync that has not fetched it yet. It has no version, and that
 * must never be read as "nothing there yet". One whose copy was removed still has its version.
 */
export function contentAtSource(ctx: OperationContext, file: { id: string; current_version_id: string | null }): boolean {
  if (file.current_version_id) return ctx.sql.query("SELECT id FROM drive_file_versions WHERE id = ? AND source = 'external'", [file.current_version_id]).length > 0;
  const source = readSourceRow(ctx);
  const status = source && itemStatus(ctx, file.id, source.connection_id);
  // `claimed` is this space's own file on its way out, and `removed` is gone.
  return !!status && status !== 'claimed' && status !== 'removed';
}

/** The file's current bytes as a write, or a refusal when they would land under another name. */
function bucketWrite(ctx: OperationContext, file: SendableFile, conflict: FileSourceConflict) {
  const write = sourceWrite(ctx, file, conflict, 'the bucket');
  // The connector trims each name on the way, so the bytes would go to another object than this file's.
  if (write.payload.directory.split('/').some((part) => part !== part.trim())) {
    throw substratError('conflict', "Files can't be sent to a folder whose name starts or ends with a space. Rename that folder on your storage first.");
  }
  refuseWhileChanging(ctx, write.payload.directory ? `${write.payload.directory}/${file.name}` : file.name);
  if (file.name !== file.name.trim()) {
    throw substratError('conflict', "A file whose name starts or ends with a space can't be sent to your storage. Rename it on your storage first.");
  }
  return write;
}

/**
 * Ask for the file's current version to go to the space's bucket.
 *
 * It always asks to replace: the connector writes over an object only when Canopy wrote or copied
 * what is in it, and refuses anything else as a taken name. Every call asks; the pending row follows
 * the newest bytes.
 */
export function sendToBucket(ctx: OperationContext, file: SendableFile, connectionId: string, conflict: FileSourceConflict = 'replace') {
  const { payload, attachmentId } = bucketWrite(ctx, file, conflict);
  ctx.sql.exec(`INSERT INTO drive_source_pending (file_id, attachment_id) VALUES (?, ?) ON CONFLICT(file_id)
    DO UPDATE SET attachment_id = excluded.attachment_id, last_error = NULL, failed_at = NULL, attempts = 0`, [file.id, attachmentId]);
  beginBucketSend(ctx, file.id, connectionId, { conflict, directory: payload.directory, name: file.name });
  ctx.emit({ type: 's3.files-requested', schemaVersion: 1, entity: { entityType: 'file', entityId: file.id }, piiClass: 'none', payload });
  return payload;
}

/** Files one sweep asks for when they were never sent. */
const UNSENT_PER_SWEEP = 10;

/**
 * Files written since this space was connected to its bucket and never asked for: uploads from
 * before the drive sent them. Each is asked for once, like any other write. Files from before the connection are not touched: nobody asked for those to go out.
 * One that can't be sent is passed over: it must hold up neither the others nor the sync that asks.
 */
export function sendUnsent(ctx: OperationContext) {
  const source = readSourceRow(ctx);
  if (!source || connectorOf(source.provider).uploads?.when !== 'with-version') return;
  const files = ctx.sql.query<SendableFile>(
    `SELECT f.id, f.folder_id, f.name, f.current_version_id FROM drive_files f JOIN drive_file_versions v ON v.id = f.current_version_id
      WHERE f.state = 'live' AND v.source = 'blob' AND v.created_at >= ?
        AND NOT EXISTS (SELECT 1 FROM drive_source_items i WHERE i.kind = 'file' AND i.entity_id = f.id)
        AND NOT EXISTS (SELECT 1 FROM drive_source_pending p WHERE p.file_id = f.id)
      ORDER BY v.created_at`, [source.bound_at]);
  let asked = 0;
  for (const file of files) {
    if (asked === UNSENT_PER_SWEEP) return;
    try { bucketWrite(ctx, file, 'replace'); } catch { continue; }
    sendToBucket(ctx, file, source.connection_id);
    asked++;
  }
}
