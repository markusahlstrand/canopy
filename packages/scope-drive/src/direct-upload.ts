/**
 * A file sent straight from a person's browser to the space's own storage, for what is too large to go
 * through Canopy. The platform signs the links and lands the file (`source-landing.ts`); here is decided
 * who may start one and where it goes.
 *
 * Every step is a proof of its own, minted for the person who asks and good for one call. Until it is
 * finished nothing is at the storage, and nothing is in the folder.
 *
 * The upload completes into the folder as it is at completion. The storage's key is fixed at the start, so
 * the drive keeps the folder's id and where it was then (`drive_direct_uploads`), and every later step finds
 * the folder by that id again: it goes on only while the folder is there, at the same place, seen by the same
 * people, and the person may still add files to it. The finished file lands in that folder by its id
 * (`source-landing.ts`), never by a path.
 */
import { substratError } from '@substrat-run/contracts';
import { assertAllowed, sourceWriteTypeAdmitted, type OperationContext } from '@substrat-run/kernel';
import { driveCheck, folderRef, restrictedAbove } from './access.js';
import { connectorOf, sourceAbilities } from './connector-declaration.js';
import { DRIVE_PERM } from './manifest.js';
import { readSourceRow } from './source-send.js';
import { refuseWhileChanging } from './source-changes.js';
import { AGE_TYPE, isSealedType, sealedEnding } from '../spec/sealed.js';

type Step = 'parts' | 'status' | 'complete' | 'abort';
type Start = { folderId: string; name: string; size: number; contentType: string };

/** Open an upload into a folder, under a name nothing there has. */
export async function startDirectUpload(ctx: OperationContext, input: Start) {
  const entity = { entityType: 'folder', entityId: input.folderId };
  assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, entity));
  const folder = ctx.sql.query<{ id: string; path: string }>('SELECT id, path FROM drive_folders WHERE id = ?', [input.folderId])[0];
  if (!folder) throw substratError('not_found', `folder not found: ${input.folderId}`);
  const source = readSourceRow(ctx);
  if (!source) throw substratError('conflict', 'This space keeps its files in Canopy, so a file can only be uploaded through Canopy.');
  const { directBytes, upload } = sourceAbilities({ provider: source.provider, canUpload: source.can_upload === 1 });
  if (!upload) throw substratError('forbidden', connectorOf(source.provider).says.noUploads);
  if (directBytes === null) throw substratError('conflict', `Files can't be sent straight to ${connectorOf(source.provider).name}.`);

  // The storage tells `é` as one character from `é` as two; a name is kept composed, as every upload here is.
  const name = input.name.normalize('NFC');
  const path = folder.path ? `${folder.path}/${name}` : name;
  if (folder.path.split('/').some((part) => part !== part.trim())) {
    throw substratError('conflict', "Files can't be sent to a folder whose name starts or ends with a space. Rename that folder on your storage first.");
  }
  refuseWhileChanging(ctx, path);
  // Said before anything is sent. The storage is asked again before the upload is finished.
  const taken = ctx.sql.query<{ state: string }>('SELECT state FROM drive_files WHERE folder_id = ? AND name IN (?, ?, ?)', [folder.id, name, input.name, name.normalize('NFD')])[0];
  if (taken) {
    throw substratError('conflict', taken.state === 'trashed'
      ? `A file in the trash is called '${name}'. Restore it, or give this one another name.`
      : `This folder already has a file called '${name}'. Give this one another name.`);
  }
  if (ctx.sql.query('SELECT id FROM drive_folders WHERE path = ?', [path]).length) throw substratError('conflict', `This folder already has a folder called '${name}'. Give the file another name.`);

  const proof = await ctx.sourceItems.mintUpload({
    provider: source.provider, connectionId: source.connection_id, entity,
    directory: folder.path, name, size: input.size,
    // Only the storage gets these bytes, so an age file is known by its name (the browser looks at how it starts).
    // A page or a script is stored as plain bytes, so that nothing is ever run from the storage's address.
    contentType: sealedEnding(name) === '.age' ? AGE_TYPE : !isSealedType(input.contentType) && sourceWriteTypeAdmitted({ contentTypes: null }, input.contentType) ? input.contentType : 'application/octet-stream',
    conflict: 'fail',
  });
  forgetEndedUploads(ctx);
  ctx.sql.exec(
    'INSERT INTO drive_direct_uploads (session_id, folder_id, directory, name, restricted_above, started_at) VALUES (?, ?, ?, ?, ?, ?)',
    [proof.sessionId, folder.id, folder.path, name, restrictedAbove(ctx, entity) ?? '', ctx.now()],
  );
  return proof;
}

const KEPT_MS = 8 * 24 * 60 * 60_000;

/** Forget uploads the platform has ended: every one is, within 7 days of its start. Asked at every start and every landing. */
export function forgetEndedUploads(ctx: OperationContext) {
  ctx.sql.exec('DELETE FROM drive_direct_uploads WHERE started_at < ?', [new Date(Date.parse(ctx.now()) - KEPT_MS).toISOString()]);
}

/** An upload under way, as its start left it. */
export type DirectUpload = { session_id: string; folder_id: string; directory: string; name: string; restricted_above: string };

/**
 * Why the folder an upload was started in is no longer where it was, said for the person, or null.
 * Found by its id, never by a path.
 */
function folderMoved(ctx: OperationContext, upload: DirectUpload): string | null {
  const folder = ctx.sql.query<{ path: string }>('SELECT path FROM drive_folders WHERE id = ?', [upload.folder_id])[0];
  if (!folder) return 'The folder this file was going to is gone. Nothing was added: start the upload again in another folder.';
  if (folder.path !== upload.directory) return 'The folder this file was going to was renamed or moved while the file was being sent. Nothing was added: start the upload again.';
  return null;
}

/** Why its folder is seen by other people than at the start: made or no longer one only the owners see. */
function seenByOthers(ctx: OperationContext, upload: DirectUpload): string | null {
  return (restrictedAbove(ctx, folderRef(upload.folder_id)) ?? '') === upload.restricted_above ? null
    : 'Who may see the folder changed while the file was being sent. Nothing was added: start the upload again.';
}

/** Why the folder an upload was started in no longer takes it, or null while it does. */
export const folderNoLongerTakes = (ctx: OperationContext, upload: DirectUpload) => folderMoved(ctx, upload) ?? seenByOthers(ctx, upload);

/**
 * The next step of an upload. The platform checks the key on its folder again, and that it is this person's;
 * the drive first finds the folder by its id and asks whether it still takes the file. Calling one off is
 * always allowed.
 */
export const continueDirectUpload = (step: Step) => async (ctx: OperationContext, input: { sessionId: string }) => {
  const upload = ctx.sql.query<DirectUpload>('SELECT * FROM drive_direct_uploads WHERE session_id = ?', [input.sessionId])[0];
  if (step === 'abort') {
    const proof = await ctx.sourceItems.continueUpload(input.sessionId, step);
    ctx.sql.exec('DELETE FROM drive_direct_uploads WHERE session_id = ?', [input.sessionId]);
    return proof;
  }
  // Landed already (an answer lost on the way back), called off, ended, or begun before the drive kept uploads.
  if (!upload) throw substratError('conflict', 'This upload can no longer go on: it was finished, called off or ended. If the file is not in the folder, start it again.');
  const moved = folderMoved(ctx, upload);
  if (moved) throw substratError('conflict', moved);
  // The platform asks the key alone; the drive also asks who may see a restricted folder.
  assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, folderRef(upload.folder_id)));
  const seen = seenByOthers(ctx, upload);
  if (seen) throw substratError('conflict', seen);
  // Only the person who started it gets a proof: the platform refuses everyone else.
  const proof = await ctx.sourceItems.continueUpload(input.sessionId, step);
  if (step === 'complete') ctx.sql.exec('UPDATE drive_direct_uploads SET finishing_at = ? WHERE session_id = ?', [ctx.now(), input.sessionId]);
  return proof;
};

/** Which operation is asked for each step the upload route takes. */
export const DIRECT_UPLOAD_STEPS = {
  start: 'drive/start-direct-upload', parts: 'drive/direct-upload-parts', status: 'drive/direct-upload-status',
  complete: 'drive/finish-direct-upload', abort: 'drive/abort-direct-upload',
} as const;
