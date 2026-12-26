/**
 * Uploads from the browser straight into a space's own bucket (substrat#4315 §5).
 *
 * The bytes never pass through Canopy. The worker's `mountSourceUpload` runs one of these operations
 * for each step, as the signed-in person; each checks the folder and mints the one proof the platform
 * redeems to make that step at the storage (`ctx.sourceItems`). The module's `sourceWrites` names the
 * same key, `drive:write` on the folder, so the platform checks it again as the minter when it redeems.
 *
 * What the kernel's check cannot see is a folder only the space's owners see (`access.ts`): every step
 * asks `driveCheck` too, after the mint, so a refusal rolls the proof back with the rest.
 *
 * **Exactly once.** Nothing is landed here. Once the platform completes the upload, the object is in the
 * bucket at a key the platform built from the folder's path and the name, and the bucket's sync lands
 * it like any other object there: by its key, the item id, into one row (`drive/land-source-change` is
 * an upsert on the connection and the item). The completion asks for a check of the folder, which the
 * worker follows with a poll, and the browser asks again when it is told; if both are lost (the
 * browser closed just after its last part, the worker's poll failed), the sync's own pass reaches the
 * key. Whichever comes first lands it, and every later one finds it held.
 *
 * So the start refuses a name any file in the folder holds, live or in the trash: the landing would
 * refuse the object for an occupied name, and the file would sit in the bucket unseen.
 */
import { substratError, type HandlerInput, type HandlerOutput } from '@substrat-run/contracts';
import { assertAllowed, type OperationContext, type OperationHandler } from '@substrat-run/kernel';
import type { driveOperations } from '../spec/model.js';
import { driveCheck, folderRef } from './access.js';
import { connectorOf, sourceAbilities } from './connector-declaration.js';
import { askFolderCheck } from './folder-refresh.js';
import { DRIVE_PERM, driveManifest } from './manifest.js';

type Ops = typeof driveOperations;
type UploadOp = 'drive/source-upload-start' | 'drive/source-upload-parts' | 'drive/source-upload-status' | 'drive/source-upload-complete' | 'drive/source-upload-abort';

/**
 * The space's own source, when it takes a file straight from the browser: its connector says so, the
 * drive's `sourceWrites` names it (what the platform checks), and the binding takes uploads at all.
 * Otherwise a refusal that says why, which the browser reads as "upload the ordinary way".
 */
function bucketOf(ctx: OperationContext): { provider: string; connectionId: string } {
  const row = ctx.sql.query<{ provider: string; connection_id: string; can_upload: number }>('SELECT provider, connection_id, can_upload FROM drive_source WHERE id = 1')[0];
  if (!row) throw substratError('conflict', 'This space keeps its files in Canopy, so files are uploaded to it the ordinary way.', { reason: 'not_a_bucket_space' });
  const declared = (driveManifest.sourceWrites ?? []).some((w) => w.provider === row.provider);
  if (!declared || !connectorOf(row.provider).uploads?.fromBrowser) {
    throw substratError('conflict', 'This space\'s source takes no uploads from the browser.', { reason: 'not_a_bucket_space' });
  }
  if (!sourceAbilities({ provider: row.provider, canUpload: row.can_upload === 1 }).upload) {
    throw substratError('forbidden', connectorOf(row.provider).says.noUploads, { reason: 'source_write_refused' });
  }
  return { provider: row.provider, connectionId: row.connection_id };
}

async function continued(ctx: OperationContext, sessionId: string, step: 'parts' | 'status' | 'complete' | 'abort') {
  const proof = await ctx.sourceItems.continueUpload(sessionId, step);
  // The session's folder, asked again now: it may have been restricted since the upload started.
  assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, proof.entity));
  return proof;
}

export const sourceUploadHandlers = {
  'drive/source-upload-start': async (ctx, input) => {
    // Asked before anything about the folder is said, so a refusal tells nobody whether it exists.
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, folderRef(input.folderId)));
    const folder = ctx.sql.query<{ path: string }>('SELECT path FROM drive_folders WHERE id = ?', [input.folderId])[0];
    if (!folder) throw substratError('not_found', 'There is no such folder in this space.', { reason: 'folder_gone' });
    const { provider, connectionId } = bucketOf(ctx);
    // Kept composed where the source asks it, as every other write there is (`drive/ensure-file`).
    const name = connectorOf(provider).uploads?.composeNames ? input.name.normalize('NFC') : input.name;
    // Composed and decomposed accents are the same name to a person, and to the landing's lookup.
    const forms = [...new Set([name, name.normalize('NFC'), name.normalize('NFD')])];
    const holder = ctx.sql.query<{ state: string }>(
      `SELECT state FROM drive_files WHERE folder_id = ? AND name IN (${forms.map(() => '?').join(', ')}) LIMIT 1`, [input.folderId, ...forms],
    )[0];
    if (holder) {
      throw substratError('conflict', holder.state === 'live'
        ? `This folder already has a file named '${name}'.`
        : `A file named '${name}' from this folder is in the trash. Empty it from the trash, or upload under another name.`,
      { reason: 'source_item_exists' });
    }
    return ctx.sourceItems.mintUpload({
      provider,
      connectionId,
      entity: folderRef(input.folderId),
      // Paths in the space are the bucket's under the bound prefix, as the sync reads them back.
      directory: folder.path,
      name,
      size: input.size,
      contentType: input.contentType?.trim() || 'application/octet-stream',
      // Never over an object already there: a name taken in the bucket is refused, not overwritten.
      conflict: 'fail',
    });
  },
  'drive/source-upload-parts': (ctx, input) => continued(ctx, input.sessionId, 'parts'),
  'drive/source-upload-status': (ctx, input) => continued(ctx, input.sessionId, 'status'),
  'drive/source-upload-complete': async (ctx, input) => {
    const proof = await continued(ctx, input.sessionId, 'complete');
    // Asked now, in the same transaction as the proof: a check of the folder that finds nothing new (the
    // completion then failed) costs one listing, and one that is never asked for costs a file.
    askFolderCheck(ctx, proof.entity.entityId);
    return proof;
  },
  'drive/source-upload-abort': (ctx, input) => continued(ctx, input.sessionId, 'abort'),
} satisfies {
  [K in UploadOp]: OperationHandler<HandlerInput<Ops[K]>, HandlerOutput<Ops[K]>>;
};
