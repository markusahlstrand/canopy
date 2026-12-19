/**
 * What each file source takes from a space, in one place.
 *
 * A write never asks "is this a3doc?": it asks the space's OWN source, here. Adding a connector
 * means adding an entry. A source with no entry gets nothing sent to it, and a file written in such
 * a space is simply kept in Canopy. Every sentence a person can read is about the space's own source.
 *
 * Why the bucket's send sits with `drive/record-version` and not with its callers: that operation is
 * the one door every new version goes through (upload, online save, WebDAV, a flow's copy, a restored
 * version), so the version and the request to send it are one transaction. No caller can forget it.
 * a3doc's send is a step of its own after the version, because it carries the other categories and
 * a3doc keeps what it was sent for ever.
 */
import { fileSourceWriteRequest, substratError, type FileSourceConflict } from '@substrat-run/contracts';
import type { OperationContext } from '@substrat-run/kernel';
import { beginBucketSend, bucketFolderMoved, bucketOutcome, normalFolder, readSourceRow } from './source-send.js';

export interface SourceWrites {
  /** What the source is called in a sentence. */
  name: string;
  /**
   * How a new version reaches the source. `with-version`: `drive/record-version` asks for it itself.
   * `after-version`: whoever wrote the version calls `operation` next. Null: the source takes nothing.
   */
  send: null | { when: 'with-version' } | { when: 'after-version'; operation: 'drive/send-source-file'; alsoIn: boolean };
  /** Whether a document the source already holds can be given newer content. */
  newVersions: boolean;
  /**
   * Keep new names composed (NFC), and find a file by either form: macOS may send `é` as two
   * characters, and a bucket would hold both as two files that look the same.
   */
  composeNames: boolean;
  /** Why something can't be done here: `what` is a verb phrase. */
  cannot(what: string): string;
  /** Why nothing can be uploaded, when the binding says so. */
  noUploads: string;
}

const SOURCES: Readonly<Record<string, SourceWrites>> = {
  'canopy.a3doc': {
    name: 'a3doc',
    send: { when: 'after-version', operation: 'drive/send-source-file', alsoIn: true },
    newVersions: false,
    composeNames: false,
    cannot: (what) => `This space mirrors an a3doc folder, and a3doc can't ${what}.`,
    noUploads: "This space mirrors an a3doc folder, and its a3doc user can't upload.",
  },
  'canopy.s3': {
    name: 'S3 bucket',
    send: { when: 'with-version' },
    newVersions: true,
    composeNames: true,
    cannot: (what) => `This space mirrors an S3 bucket folder, and the drive can't ${what} in it yet.`,
    noUploads: 'This space mirrors an S3 bucket folder that takes no uploads.',
  },
  'canopy.qonto': {
    name: 'Qonto',
    send: null,
    newVersions: false,
    composeNames: false,
    cannot: (what) => `This space mirrors a Qonto account, so you can't ${what} here.`,
    noUploads: 'This space mirrors a Qonto account, so nothing can be uploaded here.',
  },
};
const UNLISTED: SourceWrites = {
  name: 'its source',
  send: null,
  newVersions: false,
  composeNames: false,
  cannot: (what) => `This space mirrors a connected source, so you can't ${what} here.`,
  noUploads: 'This space mirrors a connected source, so nothing can be uploaded here.',
};

/** What this source takes; one nobody listed takes nothing. */
export const sourceWrites = (provider: string): SourceWrites => (Object.hasOwn(SOURCES, provider) ? SOURCES[provider]! : UNLISTED);

interface SendableFile { id: string; folder_id: string; name: string; current_version_id: string | null }

/** A live file's current bytes as a write request into its own folder, for any file source. */
export function sourceWrite(ctx: OperationContext, file: SendableFile, conflict: FileSourceConflict, source: string) {
  const version = ctx.sql.query<{ blob_ref: string | null; size: number }>('SELECT blob_ref, size FROM drive_file_versions WHERE id = ?', [file.current_version_id])[0];
  if (!version?.blob_ref) throw substratError('conflict', `upload the file before sending it to ${source}`);
  const folder = ctx.sql.query<{ path: string }>('SELECT path FROM drive_folders WHERE id = ?', [file.folder_id])[0]!;
  const payload = fileSourceWriteRequest.parse({ directory: folder.path, files: [{ attachmentId: version.blob_ref, name: file.name, size: version.size }], conflict });
  return { payload, attachmentId: version.blob_ref };
}

const itemOf = (ctx: OperationContext, fileId: string, connectionId: string) =>
  ctx.sql.query<{ item_id: string; status: string }>("SELECT item_id, status FROM drive_source_items WHERE kind = 'file' AND entity_id = ? AND connection_id = ?", [fileId, connectionId])[0];

/**
 * Whether the bucket object a write to `path` goes to is the one the sync showed as this file.
 *
 * An item's id is its object key, so normally the two are simply compared. A file moved in the bucket
 * keeps its first key as its id; that one is trusted only while the space has stayed on one folder.
 * After a change of folder, an item can be of the old one, and the same path is another object now.
 */
function seenAtPath(ctx: OperationContext, fileId: string, connectionId: string, path: string): boolean {
  const item = itemOf(ctx, fileId, connectionId);
  if (!item || item.status === 'removed') return false;
  const folder = normalFolder(readSourceRow(ctx)?.folder ?? ''), prefix = folder ? `${folder}/` : '';
  return item.item_id === `${prefix}${path}` || (item.item_id.startsWith(prefix) && !bucketFolderMoved(ctx));
}

/**
 * The file is listed here but its only content is at the source: too large to copy, outside the
 * space's backup folders, or listed by a sync that has not fetched it yet. It has no version, and that must never be read as "nothing there yet".
 */
export function contentAtSource(ctx: OperationContext, file: { id: string; current_version_id: string | null }): boolean {
  if (file.current_version_id) return false;
  const source = readSourceRow(ctx);
  const status = source && itemOf(ctx, file.id, source.connection_id)?.status;
  // `claimed` is this space's own file on its way out, and `removed` is gone.
  return !!status && status !== 'claimed' && status !== 'removed';
}

/** The file's current bytes as a create-only write, or a refusal when they would land under another name. */
function bucketWrite(ctx: OperationContext, file: SendableFile) {
  const write = sourceWrite(ctx, file, 'fail', 'the bucket');
  // The connector trims each name on the way, so the bytes would go to another object than this file's.
  if (write.payload.directory.split('/').some((part) => part !== part.trim())) {
    throw substratError('conflict', "Files can't be sent to a folder whose name starts or ends with a space. Rename that folder on your storage first.");
  }
  if (file.name !== file.name.trim()) {
    throw substratError('conflict', "A file whose name starts or ends with a space can't be sent to your storage. Rename it on your storage first.");
  }
  return write;
}

/**
 * Ask for the file's current version to go to the space's bucket.
 *
 * Without a `conflict` named, a file the bucket is known to hold is replaced, and any other is
 * written only if the bucket has nothing by that name (`fail`): something this space has not seen
 * yet is never overwritten. The same goes for trying again after the bucket said the name is taken,
 * and for newer content while the first send is out: the sync may have found another file by that
 * name and tied it to this one, which says whose name it is and not that anyone saw what is in it.
 * Every call asks; the pending row follows the newest bytes.
 */
export function sendToBucket(ctx: OperationContext, file: SendableFile, connectionId: string, conflict?: FileSourceConflict) {
  const outcome = bucketOutcome(ctx, file.id, connectionId);
  const pending = ctx.sql.query<{ attachment_id: string }>('SELECT attachment_id FROM drive_source_pending WHERE file_id = ?', [file.id])[0];
  const write = bucketWrite(ctx, file);
  const path = write.payload.directory ? `${write.payload.directory}/${file.name}` : file.name;
  const unseen = !outcome.written && ((!!pending && outcome.unseen) || !seenAtPath(ctx, file.id, connectionId, path));
  const refusedBefore = outcome.refused && pending?.attachment_id === write.attachmentId;
  const payload = { ...write.payload, conflict: conflict ?? (!unseen && !refusedBefore ? 'replace' as const : 'fail' as const) };
  ctx.sql.exec(`INSERT INTO drive_source_pending (file_id, attachment_id) VALUES (?, ?) ON CONFLICT(file_id)
    DO UPDATE SET attachment_id = excluded.attachment_id, last_error = NULL, failed_at = NULL, attempts = 0`, [file.id, write.attachmentId]);
  // A mode someone named, and the caution after a refusal, hold even once the bucket is known to have the file.
  beginBucketSend(ctx, file.id, connectionId, { conflict: payload.conflict, replaceOwn: conflict === undefined && !refusedBefore, unseen });
  ctx.emit({ type: 's3.files-requested', schemaVersion: 1, entity: { entityType: 'file', entityId: file.id }, piiClass: 'none', payload });
  return payload;
}

/** Files one sweep asks for when they were never sent. */
const UNSENT_PER_SWEEP = 10;

/**
 * Files written since this space was connected to its bucket and never asked for: uploads from
 * before the drive sent them. Each is asked for once, as a new name, so nothing in the bucket is
 * overwritten. Files from before the connection are not touched: nobody asked for those to go out.
 * One that can't be sent is passed over: it must hold up neither the others nor the sync that asks.
 */
export function sendUnsent(ctx: OperationContext) {
  const source = readSourceRow(ctx);
  if (!source || sourceWrites(source.provider).send?.when !== 'with-version') return;
  const files = ctx.sql.query<SendableFile>(
    `SELECT f.id, f.folder_id, f.name, f.current_version_id FROM drive_files f JOIN drive_file_versions v ON v.id = f.current_version_id
      WHERE f.state = 'live' AND v.source = 'blob' AND v.created_at >= ?
        AND NOT EXISTS (SELECT 1 FROM drive_source_items i WHERE i.kind = 'file' AND i.entity_id = f.id)
        AND NOT EXISTS (SELECT 1 FROM drive_source_pending p WHERE p.file_id = f.id)
      ORDER BY v.created_at`, [source.bound_at]);
  let asked = 0;
  for (const file of files) {
    if (asked === UNSENT_PER_SWEEP) return;
    try { bucketWrite(ctx, file); } catch { continue; }
    sendToBucket(ctx, file, source.connection_id);
    asked++;
  }
}
