/**
 * The drive's own changes: what each one does to a listing before the server has answered, and
 * how it is sent. See `pending-writes.ts` for the queue they share.
 */
import { createFolder, moveFile, moveFolder, renameFile, renameFolder, restoreFile, trashFile, type DriveFolder } from './api';
import { placeholderId, write } from './pending-writes';

export type DrivePatch =
  | { kind: 'rename'; id: string; name: string; isFolder: boolean }
  | { kind: 'trash'; id: string }
  | { kind: 'restore'; id: string }
  | { kind: 'move'; id: string; to: string }
  | { kind: 'new-folder'; folder: DriveFolder };

/**
 * Which list is being drawn, since one change means different things to each: one folder's
 * rows, rows from anywhere in the space (search, all files, a saved view), or the Trash.
 */
export type Listing = { kind: 'folder'; folderId: string } | { kind: 'space' } | { kind: 'trash' };

/**
 * A row as the scope will store it once renamed. Renaming a file also pins the new name and keeps
 * the one it came with (`drive/rename-file`): without that, a file shown by a suggested or pinned
 * name would go on showing it until the save landed.
 */
function renamed<T extends { name: string; original_name?: string | null }>(row: T, name: string, isFolder: boolean): T {
  if (isFolder || row.name === name) return { ...row, name };
  const first = row.original_name ?? row.name;
  return { ...row, name, pinned_name: name, original_name: first === name ? null : first };
}

/** The rows with the changes applied. The same array when none of them touches it. */
export function patchRows<T extends { id: string; name: string }>(rows: T[], patches: readonly DrivePatch[], listing: Listing): T[] {
  return patches.reduce((current, patch) => {
    if (patch.kind === 'new-folder' || !current.some(row => row.id === patch.id)) return current;
    if (patch.kind === 'rename') return current.map(row => (row.id === patch.id ? renamed(row, patch.name, patch.isFolder) : row));
    const leaves = patch.kind === 'trash' ? listing.kind !== 'trash'
      : patch.kind === 'restore' ? listing.kind === 'trash'
        : listing.kind === 'folder' && patch.to !== listing.folderId;
    return leaves ? current.filter(row => row.id !== patch.id) : current;
  }, rows);
}

/** One folder's subfolders, with those being created in it. */
export function patchFolders<T extends DriveFolder>(rows: T[], patches: readonly DrivePatch[], folderId: string): (T | DriveFolder)[] {
  const patched = patchRows<T | DriveFolder>(rows, patches, { kind: 'folder', folderId });
  return patches.reduce((current, patch) => (
    // A re-read can list the folder before its own request has answered: once is enough.
    patch.kind === 'new-folder' && patch.folder.parent_id === folderId && !current.some(row => row.id === patch.folder.id || row.name === patch.folder.name)
      ? [...current, patch.folder] : current
  ), patched);
}

/** The rows whose change is still being saved and which stay on screen, to be marked as such. */
export const savingIds = (patches: readonly DrivePatch[]): ReadonlySet<string> => new Set(patches.flatMap(patch =>
  patch.kind === 'rename' ? [patch.id] : patch.kind === 'new-folder' ? [patch.folder.id] : []));

/**
 * Why a name cannot be used, said while the dialog is still open rather than after it closed.
 * `siblings` are the rows of the same kind listed beside it. The server still has the last word:
 * it also knows the pages not loaded and the names held by files in the Trash.
 */
export function nameRefusal(name: string, kind: 'file' | 'folder', siblings: readonly { name: string }[]): string | null {
  if (/[/\\]/.test(name) || name === '.' || name === '..') return 'A name is one segment: no slashes, and not . or ..';
  return siblings.some(row => row.name === name) ? `This folder already has a ${kind} named “${name}”.` : null;
}

const send = (key: string, label: string, patch: DrivePatch, run: (site: string | null) => Promise<unknown>) =>
  write<DrivePatch>({ domain: 'drive', key, label, patch, run });

interface Target { id: string; name: string; isFolder: boolean }

export const driveWrites = {
  rename: ({ id, name, isFolder }: Target, to: string) => send(id, `Rename “${name}” to “${to}”`, { kind: 'rename', id, name: to, isFolder },
    site => (isFolder ? renameFolder(id, to, site) : renameFile(id, to, site))),
  trash: ({ id, name }: Target) => send(id, `Move “${name}” to Trash`, { kind: 'trash', id }, site => trashFile(id, site)),
  restore: ({ id, name }: Target) => send(id, `Restore “${name}”`, { kind: 'restore', id }, site => restoreFile(id, site)),
  move: ({ id, name, isFolder }: Target, into: { id: string; name: string }) => send(id, `Move “${name}” into “${into.name}”`, { kind: 'move', id, to: into.id },
    site => (isFolder ? moveFolder(id, into.id, site) : moveFile(id, into.id, site))),
  newFolder: (parentId: string, name: string) => {
    const folder: DriveFolder = { id: placeholderId(), parent_id: parentId, name, path: name, empty: true };
    return send(folder.id, `New folder “${name}”`, { kind: 'new-folder', folder }, site => createFolder(parentId, name, site));
  },
};

/**
 * A change as the server answered it, ready to be folded into what the view holds. Null when it was
 * only sent on to the storage the space is connected to (`change`): the row stays as it is until the
 * storage has made it. v1 offers none there, but may not know yet that the space is connected.
 */
export const landed = (patch: DrivePatch, answer: unknown): DrivePatch | null =>
  (answer as { change?: unknown } | null | undefined)?.change ? null :
  // Only a listing says a folder is empty, and a new one is: else "hide empty folders" would flash it.
  patch.kind === 'new-folder' && answer ? { kind: 'new-folder', folder: { empty: true, ...(answer as DriveFolder) } } : patch;
