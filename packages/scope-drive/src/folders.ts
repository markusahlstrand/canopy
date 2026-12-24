/**
 * The folder rows themselves: made, renamed and moved here. Whether a change is made here or at the
 * space's source is the caller's to know (`source-changes.ts`).
 */
import { substratError } from '@substrat-run/contracts';
import { ulid, type OperationContext } from '@substrat-run/kernel';

export interface FolderRow {
  id: string;
  parent_id: string;
  path: string;
  name: string;
  created_at: string;
  created_by: string;
  /** 1 for a folder only the space's owners see (#514). Present on a row read with `SELECT *`. */
  restricted?: number;
}
const folderRef = (id: string) => ({ entityType: 'folder', entityId: id }) as const;
export const folderPath = (parent: { path: string } | undefined, name: string) => (parent?.path ? `${parent.path}/${name}` : name);

/** A new folder below `parent`, linked for the permission walk; a path already taken is a conflict. */
export function insertFolder(ctx: OperationContext, parent: FolderRow, name: string): FolderRow {
  // A path is the parent's path plus the name. It stays a derived column rather
  // than the identity: canopy addressed a file BY path, which made a rename a
  // rewrite of every descendant. Here the edge is the parent id and the path is
  // what the UI reads.
  const path = folderPath(parent, name);
  if (ctx.sql.query<FolderRow>('SELECT id FROM drive_folders WHERE path = ?', [path])[0]) {
    throw substratError('conflict', `a folder already exists at ${path}`);
  }

  const row: FolderRow = {
    id: ulid(),
    parent_id: parent.id,
    path,
    name: name,
    created_at: ctx.now(),
    created_by: ctx.principal,
  };
  ctx.sql.exec(
    'INSERT INTO drive_folders (id, parent_id, path, name, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)',
    [row.id, row.parent_id, row.path, row.name, row.created_at, row.created_by],
  );
  // The edge the permission walk follows. Declaring `parents` in the model says
  // the edge MAY exist; `ctx.link` is what makes this folder's actual parent a
  // fact the checker can walk. Without it a grant on the root reaches nothing
  // below it — which is precisely how canopy's `pathRole` walk gets replaced:
  // the ancestor chain stops being recomputed from a path string on every read.
  ctx.link(folderRef(row.id), folderRef(parent.id));
  ctx.emit({
    type: 'drive.folder-created',
    schemaVersion: 1,
    entity: { entityType: 'folder', entityId: row.id },
    piiClass: 'none',
    payload: { id: row.id, parent_id: row.parent_id, path: row.path },
  });
  return row;
}

/** Refuse a path another folder has. */
function refuseTaken(ctx: OperationContext, path: string, id: string) {
  if (ctx.sql.query<{ id: string }>('SELECT id FROM drive_folders WHERE path = ? AND id != ?', [path, id])[0]) {
    throw substratError('conflict', `a folder already exists at ${path}`);
  }
}

/**
 * The path of a folder and of every one below it, and NOTHING else.
 *
 * `path` is derived, so it is the only thing that has to follow: no grant is rewritten, no file row
 * is read. That is the difference the model change bought: canopy addressed files BY path, so a
 * rename there had to rewrite every descendant's identity and every grant that named one.
 *
 * The prefix guard compares a literal substring rather than using `LIKE`. Two traps, one after the
 * other: `LIKE old || '%'` would catch a sibling called `Documents 2026`, and `LIKE` ALSO reads `%`
 * and `_` inside the old path as wildcards: a folder named `Notes_1` would match `NotesA1/child` and
 * rewrite a stranger's path. `segment` permits both characters, so the guard cannot rely on them
 * being absent. SQL `length`, because JS counts UTF-16 units and SQLite counts characters.
 */
function rewritePaths(ctx: OperationContext, from: string, to: string) {
  ctx.sql.exec("UPDATE drive_folders SET path = ? || substr(path, length(?) + 1) WHERE path = ? OR substr(path, 1, length(?) + 1) = ? || '/'", [to, from, from, from, from]);
}

export function renameFolder(ctx: OperationContext, folder: FolderRow, parent: FolderRow | undefined, name: string): FolderRow {
  const path = folderPath(parent, name);
  refuseTaken(ctx, path, folder.id);
  rewritePaths(ctx, folder.path, path);
  ctx.sql.exec('UPDATE drive_folders SET name = ? WHERE id = ?', [name, folder.id]);
  const renamed: FolderRow = { ...folder, name, path };
  ctx.emit({ type: 'drive.folder-renamed', schemaVersion: 1, entity: folderRef(folder.id), piiClass: 'none', payload: { id: folder.id, path } });
  return renamed;
}

export function moveFolder(ctx: OperationContext, folder: FolderRow, parent: FolderRow): FolderRow {
  // `relink` refuses this too, since it knows the edge graph, but the path rewrite below would
  // already have built the cycle by then. A descendant's path starts with this one's.
  if (parent.id === folder.id || parent.path === folder.path || parent.path.startsWith(`${folder.path}/`)) {
    throw substratError('validation_failed', 'a folder cannot move inside itself');
  }
  const path = folderPath(parent, folder.name);
  refuseTaken(ctx, path, folder.id);
  rewritePaths(ctx, folder.path, path);
  ctx.sql.exec('UPDATE drive_folders SET parent_id = ? WHERE id = ?', [parent.id, folder.id]);
  // One edge for the whole subtree: everything below reaches its grants through this folder, so
  // relinking it moves access for all of them at once.
  ctx.relink(folderRef(folder.id), folderRef(folder.parent_id), folderRef(parent.id));
  ctx.emit({ type: 'drive.folder-moved', schemaVersion: 1, entity: folderRef(folder.id), piiClass: 'none', payload: { id: folder.id, parent_id: parent.id, path } });
  return { ...folder, parent_id: parent.id, path };
}
