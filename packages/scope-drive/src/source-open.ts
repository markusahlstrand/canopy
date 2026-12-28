/**
 * A file opened from the space's own storage, for one Canopy holds no copy of: everything outside a
 * bucket's backup folders, and every file too large to go through Canopy.
 *
 * What is answered is a proof that this person may read this file, good once and for a minute. The worker
 * trades it with the platform for a short-lived link and sends the browser there, so the bytes never pass
 * Canopy. Each one is kept by the platform with the person, the file and the time.
 */
import { sourceItemIdRefusal, substratError } from '@substrat-run/contracts';
import { assertAllowed, type OperationContext } from '@substrat-run/kernel';
import { driveCheck, fileRef } from './access.js';
import { connectorOf } from './connector-declaration.js';
import { DRIVE_PERM } from './manifest.js';
import { readSourceRow } from './source-send.js';

type Placed = { name: string; folder_path: string; item_id: string | null };

/** The operation the open route asks (`mountSourceItemOpen`), which names the file `entityId`. */
export const OPEN_FROM_SOURCE = 'drive/open-from-source';

export async function openFromSource(ctx: OperationContext, input: { entityId: string; inline: boolean }) {
  assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, fileRef(input.entityId)));
  const source = readSourceRow(ctx);
  const file = ctx.sql.query<Placed>(
    `SELECT f.name, d.path AS folder_path,
       (SELECT i.item_id FROM drive_source_items i WHERE i.kind = 'file' AND i.entity_id = f.id AND i.connection_id = ? AND i.status NOT IN ('removed', 'claimed')) AS item_id
     FROM drive_files f JOIN drive_folders d ON d.id = f.folder_id WHERE f.id = ? AND f.state = 'live'`,
    [source?.connection_id ?? '', input.entityId],
  )[0];
  if (!file) throw substratError('not_found', `file not found: ${input.entityId}`);
  if (!source || !connectorOf(source.provider).opens) throw substratError('conflict', "This file can't be opened from where it is kept.");
  if (!file.item_id) throw substratError('conflict', 'This file is not in your storage yet. Try again in a while.');
  const itemId = whereItIs(file, file.item_id, source.folder);
  if (sourceItemIdRefusal(itemId) !== null) throw substratError('conflict', "Your storage's name for this file, or for a folder it is in, can't be opened from here. Give it a simpler name.");
  return ctx.sourceItems.mintRead({ provider: source.provider, connectionId: source.connection_id, itemId, entity: fileRef(input.entityId), inline: input.inline });
}

/**
 * The file's name at the storage, from the connected folder. It is where the file is here: the id the
 * connector gave it is the key it was first found under, which a moved file keeps. While the two name the
 * same place the id is used, since a storage may write `é` as two characters where the drive writes one.
 */
function whereItIs(file: Placed, itemId: string, folder: string): string {
  const here = file.folder_path ? `${file.folder_path}/${file.name}` : file.name;
  const root = folder.replace(/^\/+|\/+$/g, '');
  const found = root && itemId.startsWith(`${root}/`) ? itemId.slice(root.length + 1) : itemId;
  return found.normalize('NFC') === here.normalize('NFC') ? found : here;
}
