/**
 * Who may see and change what is in the drive: the one place that asks.
 *
 * Every handler that reads or writes a file or a folder asks here, never the kernel
 * directly, so that a rule about some folders (a folder only the space's owners see,
 * issue #514) is made once and holds on every path: a folder's listing, a search hit,
 * a Memory fact read from a file, a task's linked document, the feed a device keeps
 * its copy by. `test/access.test.ts` fails for a handler that asks the kernel itself,
 * and for an operation nobody has said how it is guarded (`OPERATION_ACCESS`).
 *
 * The kernel answers first. What it cannot say is the one thing added here: a folder
 * only the space's owners see (`drive_folders.restricted`). Everything at or below one
 * also needs `drive:read-restricted` on it, which only the owner role holds and an owner
 * may grant on that folder ("Can see"). The kernel has no deny (substrat#4855), so a
 * scope-wide `drive:read` cannot be narrowed there; it is narrowed here instead.
 *
 * Restricted folders do not nest (owner decision on #514, 2026-12-23): a folder has at
 * most one restricted folder at or above it.
 */
import type { Decision, EntityRef, PermissionKey } from '@substrat-run/contracts';
import { assertAllowed, type OperationContext } from '@substrat-run/kernel';
import { CONNECTOR_SEND_OPERATIONS, type driveOperations } from '../spec/model.js';
import { DRIVE_PERM } from './manifest.js';
import { ROOT_FOLDER_ID } from './migrations.js';

export const fileRef = (id: string) => ({ entityType: 'file', entityId: id }) as const;
export const folderRef = (id: string) => ({ entityType: 'folder', entityId: id }) as const;

/**
 * SQL: the path `path` is strictly below the folder path `folder`. Compared as bytes, since
 * SQLite's `length()` of text stops at a NUL, which a name may hold: `Arch\0ive/Vault` would
 * otherwise have a length of 4 and nothing would be found below it. `substr`, not LIKE: a
 * name may hold `%` or `_`. Each argument is a column or a `?`, and a `?` is used once each
 * time it appears. `substr` of an empty BLOB is NULL, not empty, and a NULL here would drop the
 * root folder (path '') from `NOT pathAtOrBelow(...)`: hence the COALESCE.
 */
export const pathBelow = (path: string, folder: string) =>
  `COALESCE(substr(CAST(${path} AS BLOB), 1, length(CAST(${folder} AS BLOB)) + 1), x'') = CAST(${folder} || '/' AS BLOB)`;
/** SQL: `path` is the folder path `folder` or below it (see `pathBelow`). */
export const pathAtOrBelow = (path: string, folder: string) => `(${path} = ${folder} OR ${pathBelow(path, folder)})`;

/**
 * The restricted folder at or above a file or folder, if there is one. Anything else
 * (a task, a comment, the space) is in none.
 */
export function restrictedAbove(ctx: OperationContext, entity: EntityRef): string | null {
  const folder = entity.entityType === 'folder' ? 'SELECT ? AS id'
    : entity.entityType === 'file' ? 'SELECT folder_id AS id FROM drive_files WHERE id = ?'
      : null;
  if (!folder) return null;
  // Most spaces have none: one probe of the partial index, and nothing more is asked.
  if (!ctx.sql.query('SELECT 1 FROM drive_folders WHERE restricted = 1 LIMIT 1', []).length) return null;
  // The partial index keeps the outer scan to the restricted folders, which are few.
  return ctx.sql.query<{ id: string }>(
    `SELECT r.id FROM drive_folders r JOIN drive_folders d ON d.id = (${folder})
      WHERE r.restricted = 1 AND ${pathAtOrBelow('d.path', 'r.path')}
      LIMIT 1`, [entity.entityId])[0]?.id ?? null;
}

/**
 * May the caller do `key`, in the space or on one entity. The drive's `read`, `write`
 * and `manage` are asked through this and nothing else; other keys (messages, landing,
 * mail) may be asked of the kernel directly, since they guard no file or folder.
 *
 * At or below a restricted folder the caller needs `key` AND `drive:read-restricted` on
 * that folder. So someone given "Can see" there does what their role lets them do: an
 * editor changes what is in it, a viewer only reads it. A refusal for the second reason
 * reads exactly like one for the first, naming `key` and nothing about the folder.
 */
export async function driveCheck(ctx: OperationContext, key: PermissionKey, entity?: EntityRef): Promise<Decision> {
  if (!entity) return ctx.check(key);
  const decision = await ctx.check(key, entity);
  if (!decision.allowed) return decision;
  const restricted = restrictedAbove(ctx, entity);
  if (!restricted) return decision;
  const seen = await ctx.check(DRIVE_PERM.readRestricted, folderRef(restricted));
  return seen.allowed ? decision : { allowed: false, checked: key, node: seen.node };
}

/**
 * May the caller be told of a folder that is gone (`drive/changes`). It can't be asked about where it
 * was, so the event that took it away says which restricted folder it was in, if any (`removeFolders`),
 * and only who may see into that one is told: of that event and of every earlier one about the folder.
 * Otherwise a member would learn the id of a hidden folder, and how many went. One deleted before
 * events said so is told, as before.
 */
export async function goneFolderSeen(ctx: OperationContext, folderId: string): Promise<{ allowed: boolean }> {
  const last = ctx.sql.query<{ payload: string | null }>(
    "SELECT payload FROM _substrat_outbox WHERE entity_type = 'folder' AND entity_id = ? AND type = 'drive.folder-moved' ORDER BY id DESC LIMIT 1",
    [folderId],
  )[0];
  let restricted: unknown;
  try { restricted = (JSON.parse(last?.payload ?? '{}') as { restricted?: unknown }).restricted; } catch { restricted = undefined; }
  if (typeof restricted !== 'string') return { allowed: true };
  return ctx.check(DRIVE_PERM.readRestricted, folderRef(restricted));
}

/** Whether the caller may read a live file, asked once per file per call. */
export function fileReader(ctx: OperationContext): (fileId: string) => Promise<boolean> {
  const known = new Map<string, boolean>();
  return async (fileId) => {
    let ok = known.get(fileId);
    if (ok === undefined) {
      const live = ctx.sql.query<{ n: number }>("SELECT 1 AS n FROM drive_files WHERE id = ? AND state = 'live'", [fileId]).length > 0;
      ok = live && (await driveCheck(ctx, DRIVE_PERM.read, fileRef(fileId))).allowed;
      known.set(fileId, ok);
    }
    return ok;
  };
}

/** Whether the caller may read an entity, asked once per entity per call. Unlike `fileReader`, a trashed file still counts. */
export function reader(ctx: OperationContext): (entity: EntityRef) => Promise<boolean> {
  // The answer being waited for, so asking about one file many times at once is one check.
  const known = new Map<string, Promise<boolean>>();
  return (entity) => {
    const key = `${entity.entityType}:${entity.entityId}`;
    let ok = known.get(key);
    if (!ok) known.set(key, ok = driveCheck(ctx, DRIVE_PERM.read, entity).then((r) => r.allowed));
    return ok;
  };
}

/**
 * The folders a listing may draw rows from, as a fragment to join on: everything when
 * the caller reads the whole space, otherwise the folders a grant reaches. Refuses one
 * who reads nothing. Never use the share projection here: it only records write and
 * manage grants.
 */
export async function readableFolders(ctx: OperationContext): Promise<{ from: string; where: string; params: string[] }> {
  // A root grant covers the whole tree, just like list-subtree-files. For a
  // folder-only grant, the kernel enumerates live, checked descendants.
  const root = await driveCheck(ctx, DRIVE_PERM.read, folderRef(ROOT_FOLDER_ID));
  const all = { from: '', where: '', params: [] as string[] };
  if (root.allowed) return all;
  const ids = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await ctx.grantedEntities(DRIVE_PERM.read, 'folder', { cursor });
    if (page.kind === 'all') return all;
    if (page.kind === 'incomplete') { assertAllowed(root); break; }
    for (const id of page.ids) ids.add(id);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  if (!ids.size) assertAllowed(root);
  // CROSS JOIN pins the small set of readable folders as the outer loop.
  return {
    from: 'json_each(?) AS visible CROSS JOIN ',
    where: 'r.folder_id = visible.value AND ',
    params: [JSON.stringify([...ids])],
  };
}

/** A folder whose content a caller may not see, though they read the space. */
export interface HiddenFolder { id: string; path: string }

/**
 * The restricted folders the caller may not see into, although the kernel may let them
 * read the space. A listing drawn straight from SQL keeps to `outside` these, since no
 * per-row question is asked there.
 */
export async function hiddenFolders(ctx: OperationContext): Promise<HiddenFolder[]> {
  const restricted = ctx.sql.query<HiddenFolder>('SELECT id, path FROM drive_folders WHERE restricted = 1 ORDER BY path', []);
  const hidden: HiddenFolder[] = [];
  for (const folder of restricted) {
    if (!(await ctx.check(DRIVE_PERM.readRestricted, folderRef(folder.id))).allowed) hidden.push(folder);
  }
  return hidden;
}

/**
 * A condition on a folder path column, true for a row neither at nor below any hidden
 * folder, compared as `pathAtOrBelow` does. With nothing hidden it is `1`, so a query asks
 * nothing more than before. The folders go in as one JSON array of ids, however many there are:
 * a Durable Object takes 100 bound parameters in a query. Their paths are read from the table.
 */
export function outside(hidden: readonly HiddenFolder[], pathColumn: string): { sql: string; params: string[] } {
  if (!hidden.length) return { sql: '1', params: [] };
  return {
    // The inner select gives out one name only, so `pathColumn` is the caller's even when it is a bare `path`.
    sql: `NOT EXISTS (SELECT 1 FROM (SELECT path AS hidden_path FROM drive_folders WHERE id IN (SELECT value FROM json_each(?)))
      WHERE ${pathAtOrBelow(pathColumn, 'hidden_path')})`,
    params: [JSON.stringify(hidden.map(({ id }) => id))],
  };
}

/**
 * The same for a column holding a file's id: true for a file in none of the hidden folders.
 * What is read out of files is drawn through this, so a limit or a count is of rows the
 * caller may be told about, and a hidden one never takes a place in a page.
 */
export function filesOutside(hidden: readonly HiddenFolder[], fileColumn: string): { sql: string; params: string[] } {
  if (!hidden.length) return { sql: '1', params: [] };
  const away = outside(hidden, 'hd.path');
  return {
    sql: `${fileColumn} NOT IN (SELECT hf.id FROM drive_files hf JOIN drive_folders hd ON hd.id = hf.folder_id WHERE NOT (${away.sql}))`,
    params: away.params,
  };
}

/**
 * The restricted folders a file's own place does not see into: every one but the folder it is in,
 * if it is in one (#514). Restricted folders do not nest, so that is all of them for an open file.
 *
 * What is worked out for a file without a person deciding it (which entity a name or an email in it
 * is, whether a fact it gives was confirmed before) is drawn only from files outside these. So an open
 * file is never joined to what only hidden files say, two restricted folders never meet, and a hidden
 * file changes nothing that is worked out for an open one.
 */
export function awayFrom(ctx: OperationContext, fileId: string): HiddenFolder[] {
  const own = restrictedAbove(ctx, fileRef(fileId));
  return ctx.sql.query<HiddenFolder>('SELECT id, path FROM drive_folders WHERE restricted = 1 AND id IS NOT ? ORDER BY path', [own]);
}

/** Whether a file is outside `away`, asked of one file at a time and remembered. */
export function seenFrom(ctx: OperationContext, away: readonly HiddenFolder[]): (fileId: string) => boolean {
  if (!away.length) return () => true;
  const known = new Map<string, boolean>();
  const outsideAway = filesOutside(away, '?');
  return (fileId) => {
    let seen = known.get(fileId);
    if (seen === undefined) known.set(fileId, seen = ctx.sql.query(`SELECT 1 WHERE ${outsideAway.sql}`, [fileId, ...outsideAway.params]).length > 0);
    return seen;
  };
}

/** Whether a folder at `path` holds a hidden folder, at or below it. */
export const hiddenWithin = (hidden: readonly HiddenFolder[], path: string) =>
  hidden.some((h) => !path || h.path === path || h.path.startsWith(`${path}/`));

/** A restricted folder at or below a folder path (three times the path). */
export const RESTRICTED_WITHIN =
  `SELECT id FROM drive_folders WHERE restricted = 1 AND ${pathAtOrBelow('path', '?')} LIMIT 1`;

/** A restricted folder strictly above a path (the path is its one parameter). */
export const RESTRICTED_ABOVE_PATH =
  `SELECT id FROM drive_folders WHERE restricted = 1 AND ${pathBelow('?', 'path')} AND path != '' LIMIT 1`;

/** Whether a path is at or below a hidden folder. */
export const isHidden = (hidden: readonly HiddenFolder[], path: string) =>
  hidden.some((h) => path === h.path || path.startsWith(`${h.path}/`));

/**
 * How an operation is kept to what its caller may see. Every drive operation has one,
 * and the test fails for one without, so a new read cannot ship unconsidered.
 *
 * - `entity`: names a file or folder and asks about it before anything else.
 * - `listing`: answers about many files or folders, and asks about each row it returns
 *   (or draws them from `readableFolders`) — never one question for the whole answer.
 * - `derived`: answers with something read out of files (Memory, a task's linked
 *   document, a contact's documents) and asks `fileReader` about each file it comes from.
 * - `space`: drive data nobody narrower than the space reads: settings, plugins, people,
 *   flows, the storage connection. Held by the whole space or only by its owners.
 * - `platform`: called by the platform or a connector, not by a person.
 * - `messages`: a person's own conversations, guarded by `drive:read-messages`; no file or folder.
 */
export type OperationAccess = 'entity' | 'listing' | 'derived' | 'space' | 'platform' | 'messages';

type OperationName = keyof typeof driveOperations;

/** One storage connector's own sends: each asks about the one file or folder it sends. */
const connectorSends = Object.fromEntries(CONNECTOR_SEND_OPERATIONS.map((op) => [op, 'entity'])) as Record<(typeof CONNECTOR_SEND_OPERATIONS)[number], 'entity'>;

export const OPERATION_ACCESS = {
  // The storage connection and its sends.
  'drive/send-source-file': 'entity',
  ...connectorSends,
  'drive/source-write-journal': 'platform',
  'drive/land-source-change': 'platform',
  'drive/get-source': 'space',
  'drive/source-access': 'space',
  'drive/record-source': 'space',
  'drive/clear-source': 'space',
  'drive/start-connect': 'space',
  'drive/advance-connects': 'space',
  'drive/answer-connect-code': 'space',
  'drive/cancel-connect': 'space',
  'drive/disconnect-source': 'space',
  'drive/request-folder-refresh': 'entity',
  'drive/settle-folder-refresh': 'entity',
  'drive/source-folder-requests': 'platform',
  'drive/source-folder-checked': 'platform',
  'drive/receive-mail': 'platform',
  'drive/land-message-changes': 'platform',
  // A person's conversations.
  'drive/add-message-source': 'messages',
  'drive/remove-message-source': 'messages',
  'drive/message-sources': 'messages',
  'drive/list-message-threads': 'messages',
  'drive/get-message-thread': 'messages',
  'drive/search-messages': 'messages',
  'drive/relevant-threads': 'messages',
  'drive/vote-message-thread': 'messages',
  'drive/put-away-message-thread': 'messages',
  'drive/relevance-weights': 'messages',
  'drive/set-relevance-weight': 'messages',
  'drive/mail-access': 'space',
  'drive/change-mail-address': 'space',
  // Files and folders.
  'drive/list-folder': 'entity',
  'drive/create-folder': 'entity',
  'drive/ensure-folder-path': 'entity',
  'drive/ensure-file': 'entity',
  // The platform holds the session to its folder and to the person who started it.
  'drive/start-direct-upload': 'entity',
  'drive/direct-upload-parts': 'entity',
  'drive/direct-upload-status': 'entity',
  'drive/finish-direct-upload': 'entity',
  'drive/abort-direct-upload': 'entity',
  'drive/record-version': 'entity',
  'drive/get-file': 'entity',
  'drive/open-from-source': 'entity',
  'drive/rename-file': 'entity',
  'drive/rename-folder': 'entity',
  'drive/move-file': 'entity',
  'drive/move-folder': 'entity',
  'drive/delete-folder': 'entity',
  'drive/folder-contents': 'entity',
  'drive/source-changes': 'entity',
  'drive/answer-source-change': 'entity',
  'drive/trash-file': 'entity',
  'drive/restore-file': 'entity',
  'drive/list-trash': 'listing',
  'drive/file-versions': 'entity',
  'drive/add-comment': 'entity',
  'drive/delete-comment': 'entity',
  'drive/list-comments': 'entity',
  'drive/file-details': 'entity',
  'drive/update-file-details': 'entity',
  'drive/set-file-category': 'entity',
  'drive/set-file-name': 'entity',
  'drive/retry-source-send': 'entity',
  // Flows: owners only, and a flow reads files as its author.
  'drive/delete-flow': 'space',
  'drive/flow-deliveries': 'listing',
  'drive/legacy-flows': 'space',
  'drive/record-model-usage': 'space',
  'drive/release-model-usage': 'space',
  'drive/automation-pending': 'listing',
  'drive/automation-claim': 'entity',
  'drive/automation-ack': 'entity',
  'drive/file-facts': 'entity',
  'drive/flow-candidates': 'listing',
  'drive/record-flow-delivery': 'entity',
  'drive/record-file-origin': 'entity',
  // Memory.
  'drive/record-graph-suggestions': 'entity',
  'drive/file-graph': 'entity',
  'drive/decide-graph-claims': 'entity',
  'drive/manage-address-aliases': 'derived',
  'drive/correct-graph-fact': 'entity',
  'drive/remove-graph-entity': 'derived',
  'drive/graph-suggestions': 'derived',
  'drive/entity-review': 'derived',
  'drive/graph-entity': 'derived',
  'drive/graph-entities': 'derived',
  'drive/find-in-memory': 'derived',
  'drive/merge-graph-entities': 'derived',
  // Tasks, projects, stores, calendar: their own objects, which may link a document.
  'drive/list-tasks': 'derived',
  'drive/get-task': 'derived',
  'drive/reorder-steps': 'derived',
  'drive/add-task-note': 'derived',
  'drive/delete-task-note': 'derived',
  'drive/link-task': 'derived',
  'drive/unlink-task': 'derived',
  'drive/file-tasks': 'entity',
  'drive/task-activity': 'derived',
  'drive/update-task-settings': 'space',
  // Over every waiting suggestion, but each fact only when the caller reads every file it rests on.
  'drive/agreement-preview': 'derived',
  'drive/set-agreement': 'space',
  'drive/create-task': 'derived',
  'drive/update-task': 'derived',
  'drive/delete-task': 'derived',
  'drive/create-task-list': 'space',
  'drive/update-task-list': 'space',
  'drive/delete-task-list': 'space',
  'drive/list-suggestions': 'derived',
  'drive/snooze-suggestion': 'derived',
  'drive/list-projects': 'derived',
  'drive/get-project': 'derived',
  'drive/create-project': 'derived',
  'drive/update-project': 'derived',
  'drive/delete-project': 'derived',
  'drive/list-stores': 'space',
  'drive/create-store': 'space',
  'drive/update-store': 'space',
  'drive/delete-store': 'space',
  'drive/shopping': 'derived',
  'drive/store-view': 'derived',
  'drive/calendar': 'derived',
  'drive/create-event': 'derived',
  'drive/update-event': 'derived',
  'drive/delete-event': 'derived',
  // Contacts: a contact's id is a Memory entity's, and it counts the documents naming it.
  'drive/list-contacts': 'derived',
  'drive/get-contact': 'derived',
  'drive/create-contact': 'derived',
  'drive/update-contact': 'derived',
  'drive/delete-contact': 'derived',
  // More of files and folders.
  'drive/keep-version': 'entity',
  'drive/restore-version': 'entity',
  'drive/get-version': 'entity',
  'drive/list-folders': 'listing',
  'drive/get-folder': 'entity',
  'drive/folder-by-path': 'entity',
  'drive/file-by-name': 'entity',
  'drive/resolve-files': 'listing',
  'drive/list-file-entries': 'entity',
  'drive/list-mail': 'listing',
  'drive/list-recent': 'listing',
  'drive/list-subtree-files': 'listing',
  'drive/file-text': 'entity',
  'drive/file-text-excerpt': 'entity',
  // Sharing and people.
  'drive/share-folder': 'entity',
  'drive/unshare-folder': 'entity',
  'drive/restrict-folder': 'entity',
  'drive/restricted-folders': 'listing',
  'drive/list-folder-shares': 'entity',
  'drive/list-shared-folders': 'listing',
  'drive/record-person': 'space',
  'drive/forget-person': 'space',
  'drive/list-people': 'space',
  'drive/people-access': 'space',
  'drive/search': 'listing',
  'drive/request-space': 'space',
  'drive/archive-space': 'space',
  'drive/space-requests': 'space',
  // Plugins: code a person installed, not drive content.
  'drive/list-plugins': 'space',
  'drive/plugin-source': 'space',
  'drive/save-plugin': 'space',
  'drive/keep-viewer': 'space',
  'drive/use-viewer': 'space',
  'drive/toggle-plugin': 'space',
  'drive/remove-plugin': 'space',
  // What a device keeps its copy by.
  'drive/changes': 'listing',
  'drive/list-tree': 'listing',
} satisfies Record<OperationName, OperationAccess>;
