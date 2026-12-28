/**
 * A space's projects and stores (`spec/projects.ts` for the shapes, migration 0028 for the tables).
 *
 * Rules that keep them honest:
 *
 *  - **Nothing kept twice.** A project's tasks are the space's tasks that name it; what it needs
 *    bought is items on its own shopping list; what was found out for it is files in its folder.
 *    Ticking an item off in a store ticks that item off: there is no second copy to fall behind.
 *  - **Removing a project takes nothing with it.** Its tasks stay without it, its list stays as an
 *    ordinary shopping list under its name (or goes, when nothing was ever put on it), and its
 *    folder stays in the drive with whatever is in it.
 *  - **Space-wide, like tasks.** Reading the space reads its projects and stores; writing it writes
 *    them. A folder share reaches neither. Its folder is told only to those who may open it.
 *  - **No silent crossing.** A change names the `revision` it read, as a task's does.
 *  - **A store covers by type, or by pin.** An item pinned to one store is shown in that store
 *    only; removing the store unpins it and leaves its type, so it is not lost from every shop.
 */
import { substratError, type HandlerInput, type HandlerOutput } from '@substrat-run/contracts';
import { assertAllowed, ulid, type OperationContext, type OperationHandler } from '@substrat-run/kernel';
import { driveCheck, folderRef, reader } from './access.js';
import { DRIVE_PERM } from './manifest.js';
import { ALL_LISTS_LIMIT, canWrite, listCount, listsOf, OPEN_IN, PROJECT_LIMIT, sameRevision, taskOf, type TaskRow } from './scheduling.js';
import {
  distinctLabels, gatherStore, OPEN_TASK_STATUSES, projectDatesProblem, SHOPPING_LIMIT, sortedTypes,
  type driveOperations, type Project, type ProjectStatus, type Store, type StoreType,
} from '../spec/model.js';

type ProjectRow = {
  id: string; name: string; description: string; notes: string; status: ProjectStatus;
  start_date: string | null; target_date: string | null; emoji: string | null; color: string | null; labels_json: string;
  folder_id: string | null; list_id: string | null;
  created_at: string; created_by: string; updated_at: string; updated_by: string; revision: number; deleted_at: string | null;
};
type StoreRow = {
  id: string; name: string; types: string;
  created_at: string; created_by: string; updated_at: string; updated_by: string; revision: number; deleted_at: string | null;
};
type Counts = { open_tasks: number; done_tasks: number; to_buy: number };

/** A row nobody can read (an erased one) has no labels. */
function labelsOf(json: string): string[] {
  try { const labels: unknown = JSON.parse(json); return Array.isArray(labels) ? labels.filter(l => typeof l === 'string') : []; } catch { return []; }
}
const projectOf = (r: ProjectRow, counts: Counts): Project => ({
  id: r.id, name: r.name, description: r.description, notes: r.notes, status: r.status,
  startDate: r.start_date, targetDate: r.target_date, emoji: r.emoji, color: r.color, labels: labelsOf(r.labels_json),
  folderId: r.folder_id, listId: r.list_id,
  openTasks: counts.open_tasks, doneTasks: counts.done_tasks, toBuy: counts.to_buy,
  createdAt: r.created_at, createdBy: r.created_by, updatedAt: r.updated_at, updatedBy: r.updated_by, revision: r.revision,
});
const storeOf = (r: StoreRow): Store => {
  let types: StoreType[] = [];
  try { types = sortedTypes(JSON.parse(r.types) as StoreType[]); } catch { /* A row nobody can read sells nothing. */ }
  return { id: r.id, name: r.name, types, createdAt: r.created_at, createdBy: r.created_by, updatedAt: r.updated_at, updatedBy: r.updated_by, revision: r.revision };
};

/** How many stores a space keeps. */
const STORE_LIMIT = 200;
/** Active first, then planned, paused and done: the order a household looks at them in. */
const STATUS_ORDER = `CASE status WHEN 'active' THEN 0 WHEN 'planned' THEN 1 WHEN 'paused' THEN 2 ELSE 3 END`;

/** What is open, done and still to buy of each project, by id. A to-buy item is one on a shopping list; a step counts in its task. */
function countsOf(ctx: OperationContext, ids: readonly string[]): Map<string, Counts> {
  const counts = new Map<string, Counts>(ids.map(id => [id, { open_tasks: 0, done_tasks: 0, to_buy: 0 }]));
  if (ids.length === 0) return counts;
  const rows = ctx.sql.query<{ project_id: string; shopping: number; open: number; n: number }>(
    `SELECT t.project_id, (l.kind = 'shopping') AS shopping, (t.${OPEN_IN}) AS open, COUNT(*) AS n
     FROM drive_tasks t LEFT JOIN drive_task_lists l ON l.id = t.list_id
     WHERE t.deleted_at IS NULL AND t.project_id IN (${ids.map(() => '?').join(', ')}) AND t.status != 'cancelled'
       AND t.parent_id IS NULL
     GROUP BY t.project_id, shopping, open`,
    [...OPEN_TASK_STATUSES, ...ids],
  );
  for (const row of rows) {
    const c = counts.get(row.project_id);
    if (!c) continue;
    if (row.shopping === 1) { if (row.open === 1) c.to_buy += row.n; }
    else if (row.open === 1) c.open_tasks += row.n;
    else c.done_tasks += row.n;
  }
  return counts;
}

function liveProject(ctx: OperationContext, id: string): ProjectRow {
  const row = ctx.sql.query<ProjectRow>('SELECT * FROM drive_projects WHERE id = ? AND deleted_at IS NULL', [id])[0];
  if (!row) throw substratError('not_found', `project not found: ${id}`);
  return row;
}
/** Projects as the caller may see them: a folder they cannot open is left out, as if there were none. */
async function shownProjects(ctx: OperationContext, rows: readonly ProjectRow[]): Promise<Project[]> {
  const may = reader(ctx);
  const counts = countsOf(ctx, rows.map(r => r.id));
  return Promise.all(rows.map(async row => projectOf(
    { ...row, folder_id: row.folder_id && await may(folderRef(row.folder_id)) ? row.folder_id : null }, counts.get(row.id)!)));
}
const withCounts = async (ctx: OperationContext, row: ProjectRow): Promise<Project> => (await shownProjects(ctx, [row]))[0]!;

function projectsOf(ctx: OperationContext): Promise<Project[]> {
  return shownProjects(ctx, ctx.sql.query<ProjectRow>(
    `SELECT * FROM drive_projects WHERE deleted_at IS NULL ORDER BY ${STATUS_ORDER}, target_date IS NULL, target_date, name COLLATE NOCASE, id LIMIT ?`,
    [PROJECT_LIMIT],
  ));
}

function liveStore(ctx: OperationContext, id: string): StoreRow {
  const row = ctx.sql.query<StoreRow>('SELECT * FROM drive_stores WHERE id = ? AND deleted_at IS NULL', [id])[0];
  if (!row) throw substratError('not_found', `store not found: ${id}`);
  return row;
}
const storesOf = (ctx: OperationContext): Store[] =>
  ctx.sql.query<StoreRow>('SELECT * FROM drive_stores WHERE deleted_at IS NULL ORDER BY name COLLATE NOCASE, id LIMIT ?', [STORE_LIMIT]).map(storeOf);

/** Open items on the space's shopping lists, oldest first: `where` narrows them, and a page holds `limit`. */
const openItems = (ctx: OperationContext, where = '', params: readonly string[] = [], limit = SHOPPING_LIMIT): TaskRow[] => ctx.sql.query<TaskRow>(
  `SELECT t.* FROM drive_tasks t JOIN drive_task_lists l ON l.id = t.list_id AND l.kind = 'shopping' AND l.deleted_at IS NULL
   WHERE t.deleted_at IS NULL AND t.${OPEN_IN} ${where} ORDER BY t.created_at, t.id LIMIT ?`,
  [...OPEN_TASK_STATUSES, ...params, limit],
);
/** A page's place in that order, and back: the last item's time and id. */
const cursorOf = (row: TaskRow) => `${row.created_at}|${row.id}`;
function afterCursor(after: string | undefined): { where: string; params: string[] } {
  if (after === undefined) return { where: '', params: [] };
  const at = after.lastIndexOf('|');
  if (at <= 0 || at === after.length - 1) throw substratError('validation_failed', 'after is not a page of this read');
  const created = after.slice(0, at), id = after.slice(at + 1);
  return { where: 'AND (t.created_at > ? OR (t.created_at = ? AND t.id > ?))', params: [created, created, id] };
}
/**
 * What one store sells, or nobody has said where to buy, as SQL over `drive_tasks t`: matched
 * before any limit, so the items of a store are never the ones a page of others left out.
 */
function coveredBy(store: Store): { where: string; params: string[] } {
  const types = store.types.length ? `OR (t.store_id IS NULL AND t.store_type IN (${store.types.map(() => '?').join(', ')}))` : '';
  return { where: `AND (t.store_id = ? ${types} OR (t.store_id IS NULL AND t.store_type IS NULL))`, params: [store.id, ...store.types] };
}

function datesFit(start: string | null, target: string | null): void {
  const problem = projectDatesProblem(start, target);
  if (problem) throw substratError('validation_failed', problem);
}

/**
 * How a project's folder is made: in `Projects/` of the space's drive, under a name no other
 * folder there has yet. Null where the drive cannot make folders (it mirrors a source), or where
 * the caller may not write in `Projects/`. Given by the module, which owns folders.
 */
export type ProjectFolderMaker = (ctx: OperationContext, name: string) => Promise<string | null>;

type Ops = typeof driveOperations;
type ProjectOp = 'drive/list-projects' | 'drive/get-project' | 'drive/create-project' | 'drive/update-project' | 'drive/delete-project'
  | 'drive/list-stores' | 'drive/create-store' | 'drive/update-store' | 'drive/delete-store' | 'drive/shopping' | 'drive/store-view';

export function projectHandlers(makeFolder: ProjectFolderMaker) {
  return {
    'drive/list-projects': async (ctx) => {
      assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
      return { projects: await projectsOf(ctx), canWrite: await canWrite(ctx), me: ctx.principal };
    },

    'drive/get-project': async (ctx, input) => {
      assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
      return withCounts(ctx, liveProject(ctx, input.projectId));
    },

    'drive/create-project': async (ctx, input) => {
      assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
      const count = ctx.sql.query<{ n: number }>('SELECT COUNT(*) AS n FROM drive_projects WHERE deleted_at IS NULL')[0]?.n ?? 0;
      if (count >= PROJECT_LIMIT) throw substratError('validation_failed', `a space keeps at most ${PROJECT_LIMIT} projects`);
      // Its list must be one the lists read returns, or its things to buy would not show as such.
      if (listCount(ctx) >= ALL_LISTS_LIMIT) throw substratError('validation_failed', 'this space has as many lists as it can keep: remove one to start a project');
      const start = input.startDate ?? null, target = input.targetDate ?? null;
      datesFit(start, target);
      const now = ctx.now();
      // Its own list of things to buy: a shopping list like any other, that the Tasks view leaves to it.
      const listId = ulid();
      const row: ProjectRow = {
        id: ulid(), name: input.name, description: input.description ?? '', notes: '', status: input.status ?? 'planned',
        start_date: start, target_date: target, emoji: input.emoji ?? null, color: input.color ?? null, labels_json: JSON.stringify(distinctLabels(input.labels ?? [])),
        folder_id: await makeFolder(ctx, input.name), list_id: listId,
        created_at: now, created_by: ctx.principal, updated_at: now, updated_by: ctx.principal, revision: 1, deleted_at: null,
      };
      ctx.sql.exec(
        `INSERT INTO drive_task_lists (id, name, kind, project_id, created_at, created_by, updated_at, updated_by, revision) VALUES (?, ?, 'shopping', ?, ?, ?, ?, ?, 1)`,
        [listId, row.name, row.id, now, ctx.principal, now, ctx.principal],
      );
      ctx.sql.exec(
        `INSERT INTO drive_projects (id, name, description, notes, status, start_date, target_date, emoji, color, labels_json, folder_id, list_id,
           created_at, created_by, updated_at, updated_by, revision)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [row.id, row.name, row.description, row.notes, row.status, row.start_date, row.target_date, row.emoji, row.color, row.labels_json, row.folder_id, row.list_id,
          row.created_at, row.created_by, row.updated_at, row.updated_by, row.revision],
      );
      return projectOf(row, { open_tasks: 0, done_tasks: 0, to_buy: 0 });
    },

    'drive/update-project': async (ctx, input) => {
      assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
      const before = liveProject(ctx, input.projectId);
      sameRevision(before.revision, input.revision, 'this project');
      const now = ctx.now();
      const row: ProjectRow = {
        ...before,
        name: input.name ?? before.name,
        description: input.description ?? before.description,
        notes: input.notes ?? before.notes,
        status: input.status ?? before.status,
        start_date: input.startDate === undefined ? before.start_date : input.startDate,
        target_date: input.targetDate === undefined ? before.target_date : input.targetDate,
        emoji: input.emoji === undefined ? before.emoji : input.emoji,
        color: input.color === undefined ? before.color : input.color,
        labels_json: input.labels === undefined ? before.labels_json : JSON.stringify(distinctLabels(input.labels)),
        updated_at: now, updated_by: ctx.principal, revision: before.revision + 1,
      };
      datesFit(row.start_date, row.target_date);
      ctx.sql.exec(
        `UPDATE drive_projects SET name = ?, description = ?, notes = ?, status = ?, start_date = ?, target_date = ?, emoji = ?, color = ?, labels_json = ?,
           updated_at = ?, updated_by = ?, revision = ? WHERE id = ? AND revision = ?`,
        [row.name, row.description, row.notes, row.status, row.start_date, row.target_date, row.emoji, row.color, row.labels_json,
          row.updated_at, row.updated_by, row.revision, row.id, before.revision],
      );
      // Its list carries its name, so the list it leaves behind if it is removed says whose it was.
      if (row.name !== before.name && row.list_id) {
        ctx.sql.exec('UPDATE drive_task_lists SET name = ?, updated_at = ?, updated_by = ?, revision = revision + 1 WHERE id = ? AND deleted_at IS NULL',
          [row.name, now, ctx.principal, row.list_id]);
      }
      return withCounts(ctx, row);
    },

    'drive/delete-project': async (ctx, input) => {
      assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
      const row = liveProject(ctx, input.projectId);
      const now = ctx.now();
      // Its tasks and things to buy stay where they are, without it; a milestone of nothing is a task.
      ctx.sql.exec(
        'UPDATE drive_tasks SET project_id = NULL, milestone = 0, updated_at = ?, updated_by = ?, revision = revision + 1 WHERE project_id = ? AND deleted_at IS NULL',
        [now, ctx.principal, row.id],
      );
      // Its list stays as a shopping list of the space's own, unless nothing was ever put on it.
      if (row.list_id) {
        const used = ctx.sql.query('SELECT 1 FROM drive_tasks WHERE list_id = ? AND deleted_at IS NULL LIMIT 1', [row.list_id]).length > 0;
        ctx.sql.exec(
          used ? 'UPDATE drive_task_lists SET project_id = NULL, updated_at = ?, updated_by = ?, revision = revision + 1 WHERE id = ?'
            : 'UPDATE drive_task_lists SET project_id = NULL, deleted_at = ?, updated_at = ?, updated_by = ?, revision = revision + 1 WHERE id = ?',
          used ? [now, ctx.principal, row.list_id] : [now, now, ctx.principal, row.list_id],
        );
      }
      ctx.sql.exec('UPDATE drive_projects SET deleted_at = ?, updated_at = ?, updated_by = ?, revision = revision + 1 WHERE id = ?',
        [now, now, ctx.principal, row.id]);
      return { ok: true as const };
    },

    'drive/list-stores': async (ctx) => {
      assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
      return { stores: storesOf(ctx), canWrite: await canWrite(ctx) };
    },

    'drive/create-store': async (ctx, input) => {
      assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
      const count = ctx.sql.query<{ n: number }>('SELECT COUNT(*) AS n FROM drive_stores WHERE deleted_at IS NULL')[0]?.n ?? 0;
      if (count >= STORE_LIMIT) throw substratError('validation_failed', `a space keeps at most ${STORE_LIMIT} stores`);
      const now = ctx.now();
      const row: StoreRow = {
        id: ulid(), name: input.name, types: JSON.stringify(sortedTypes(input.types)),
        created_at: now, created_by: ctx.principal, updated_at: now, updated_by: ctx.principal, revision: 1, deleted_at: null,
      };
      ctx.sql.exec('INSERT INTO drive_stores (id, name, types, created_at, created_by, updated_at, updated_by, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [row.id, row.name, row.types, row.created_at, row.created_by, row.updated_at, row.updated_by, row.revision]);
      return storeOf(row);
    },

    'drive/update-store': async (ctx, input) => {
      assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
      const before = liveStore(ctx, input.storeId);
      sameRevision(before.revision, input.revision, 'this store');
      const row: StoreRow = {
        ...before, name: input.name ?? before.name, types: input.types ? JSON.stringify(sortedTypes(input.types)) : before.types,
        updated_at: ctx.now(), updated_by: ctx.principal, revision: before.revision + 1,
      };
      ctx.sql.exec('UPDATE drive_stores SET name = ?, types = ?, updated_at = ?, updated_by = ?, revision = ? WHERE id = ? AND revision = ?',
        [row.name, row.types, row.updated_at, row.updated_by, row.revision, row.id, before.revision]);
      return storeOf(row);
    },

    'drive/delete-store': async (ctx, input) => {
      assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
      const row = liveStore(ctx, input.storeId);
      const now = ctx.now();
      // Unpinned, an item keeps its type: it shows in every store of that kind instead of none.
      ctx.sql.exec('UPDATE drive_tasks SET store_id = NULL, updated_at = ?, updated_by = ?, revision = revision + 1 WHERE store_id = ? AND deleted_at IS NULL',
        [now, ctx.principal, row.id]);
      ctx.sql.exec('UPDATE drive_stores SET deleted_at = ?, updated_at = ?, updated_by = ?, revision = revision + 1 WHERE id = ?',
        [now, now, ctx.principal, row.id]);
      return { ok: true as const };
    },

    'drive/shopping': async (ctx, input) => {
      assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
      const page = afterCursor(input.after);
      // One past the page says whether there is another.
      const rows = openItems(ctx, page.where, page.params, SHOPPING_LIMIT + 1);
      const items = rows.slice(0, SHOPPING_LIMIT);
      return {
        items: items.map(taskOf), lists: listsOf(ctx), projects: await projectsOf(ctx), stores: storesOf(ctx),
        canWrite: await canWrite(ctx), me: ctx.principal,
        next: rows.length > SHOPPING_LIMIT ? cursorOf(items.at(-1)!) : null,
      };
    },

    'drive/store-view': async (ctx, input) => {
      assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
      const found = storeOf(liveStore(ctx, input.storeId));
      const covered = coveredBy(found);
      const gathered = gatherStore(found, openItems(ctx, covered.where, covered.params).map(taskOf), listsOf(ctx), await projectsOf(ctx));
      return { store: found, ...gathered, canWrite: await canWrite(ctx) };
    },
  } satisfies {
    [K in ProjectOp]: OperationHandler<HandlerInput<Ops[K]>, HandlerOutput<Ops[K]>>;
  };
}

