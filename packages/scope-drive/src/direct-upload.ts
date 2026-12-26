/**
 * A file sent straight from a person's browser to the space's own storage, for what is too large to go
 * through Canopy. The platform signs the links and lands the file (`source-landing.ts`); here is decided
 * who may start one and where it goes.
 *
 * Every step is a proof of its own, minted for the person who asks and good for one call. The drive keeps
 * no row for an upload: until it is finished nothing is at the storage, and nothing is in the folder.
 */
import { substratError } from '@substrat-run/contracts';
import { assertAllowed, sourceWriteTypeAdmitted, type OperationContext } from '@substrat-run/kernel';
import { driveCheck } from './access.js';
import { connectorOf, sourceAbilities } from './connector-declaration.js';
import { DRIVE_PERM } from './manifest.js';
import { readSourceRow } from './source-send.js';
import { refuseWhileChanging } from './source-changes.js';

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

  return ctx.sourceItems.mintUpload({
    provider: source.provider, connectionId: source.connection_id, entity,
    directory: folder.path, name, size: input.size,
    // A page or a script is stored as plain bytes, so that nothing is ever run from the storage's address.
    contentType: sourceWriteTypeAdmitted({ contentTypes: null }, input.contentType) ? input.contentType : 'application/octet-stream',
    conflict: 'fail',
  });
}

/** The next step of an upload. The platform checks the key on its folder again, and that it is this person's. */
export const continueDirectUpload = (step: Step) => async (ctx: OperationContext, input: { sessionId: string }) => ctx.sourceItems.continueUpload(input.sessionId, step);

/** Which operation is asked for each step the upload route takes. */
export const DIRECT_UPLOAD_STEPS = {
  start: 'drive/start-direct-upload', parts: 'drive/direct-upload-parts', status: 'drive/direct-upload-status',
  complete: 'drive/finish-direct-upload', abort: 'drive/abort-direct-upload',
} as const;
