/**
 * A space's tasks and calendar (`spec/scheduling.ts` for the shapes, migration 0021 for the tables).
 *
 * Rules that keep a shared list honest:
 *
 *  - **Space-wide.** Reading the space reads its tasks and events; writing the space writes them.
 *    There is no per-task grant: a household list is the household's, and a folder share does not
 *    reach it.
 *  - **No silent crossing.** Every change names the `revision` it read; if someone changed the
 *    row since, the change is refused as a conflict and the caller reads it again.
 *  - **Who and when stay true.** Ticking a task off records who did it and when; opening it again
 *    clears both, so the row never claims a completion that was undone.
 *  - **One open task per repeat.** Ticking off a repeating task adds the next one, due one
 *    step after the date it had (not after the day it was ticked, so nothing is skipped).
 *    Opening it again takes that next one back if nobody has touched it; otherwise the repeat
 *    has moved on, and the reopened task is done once.
 *  - **Assigned is not owned.** A task names at most one person of the space as the one expected
 *    to do it. Anyone who writes the space may still tick it off or hand it on, and a person who
 *    leaves the space leaves their tasks unassigned rather than naming someone who is gone. The
 *    next task of a repeat goes to whoever the one before it was assigned to.
 *  - **Lists are the space's too.** A space may keep lists beside its own; a task names the list
 *    it is on. Reading without naming a list reads every to-do list and no shopping list.
 *    Removing a list removes what is on it. A shopping list suggests what to buy again from what
 *    was ticked off on it (`spec/shopping.ts`); it suggests, it never adds.
 *  - **Later is not gone.** A task may wait to be shown (its own `show_before` lead time or
 *    `show_from` day, or else the space's `show_days_before` ahead of its due date). Every open task is still read: the list decides
 *    what to put in Later, and search or "assigned to me" still find it. The next task of a repeat
 *    keeps the lead time the one before had, so next month's bill waits until its lead before it is due.
 *  - **One rule for times.** An update is checked as the row it would leave behind, so moving one
 *    end of an event cannot produce a span a create would have refused.
 */
import { substratError, type HandlerInput, type HandlerOutput } from '@substrat-run/contracts';
import { assertAllowed, ulid, type OperationContext, type OperationHandler } from '@substrat-run/kernel';
import { driveCheck } from './access.js';
import { DRIVE_PERM } from './manifest.js';
import { copySteps, hasSteps, LISTED_PARAMS, LISTED_SQL, logActivity, logChanges, moveSteps, removeSteps, stepPlace, stepsOfMany, stepsUntouched } from './task-work.js';
import {
  addDays, DEFAULT_TASK_SETTINGS, suggestStoreType, eventTimesProblem, itemKey, knownItems, nextDue, nextShowBefore, OPEN_TASK_STATUSES, snoozeDays, suggestPurchases,
  taskDatesProblem, type CalendarEvent, type driveOperations, type Task, type TaskFrequency, type TaskList, type TaskListKind,
  type TaskSettings, type TaskStatus,
} from '../spec/model.js';

export type TaskRow = {
  id: string; title: string; notes: string; status: TaskStatus; due: string | null; assignee: string | null;
  created_at: string; created_by: string; updated_at: string; updated_by: string;
  completed_at: string | null; completed_by: string | null; revision: number; deleted_at: string | null;
  repeat_frequency: TaskFrequency | null; repeat_interval: number | null; repeat_anchor: string | null; next_task_id: string | null;
  list_id: string | null; show_from: string | null; show_before: string | null;
  parent_id: string | null; position: number | null;
  project_id: string | null; milestone: number; store_type: string | null; store_id: string | null;
};
export type ListRow = {
  id: string; name: string; kind: TaskListKind; project_id: string | null;
  created_at: string; created_by: string; updated_at: string; updated_by: string; revision: number; deleted_at: string | null;
};
type EventRow = {
  id: string; title: string; notes: string; location: string; all_day: number; start: string; end: string; time_zone: string | null;
  created_at: string; created_by: string; updated_at: string; updated_by: string; revision: number; deleted_at: string | null;
};

export const taskOf = (r: TaskRow): Task => ({
  id: r.id, title: r.title, notes: r.notes, status: r.status, due: r.due, assignee: r.assignee,
  recurrence: r.repeat_frequency ? { frequency: r.repeat_frequency, interval: r.repeat_interval ?? 1 } : null,
  nextTaskId: r.next_task_id, listId: r.list_id, showFrom: r.show_from, showBefore: r.show_before,
  parentId: r.parent_id, position: r.position,
  projectId: r.project_id, milestone: r.milestone === 1, storeType: r.store_type, storeId: r.store_id,
  createdAt: r.created_at, createdBy: r.created_by, updatedAt: r.updated_at, updatedBy: r.updated_by,
  completedAt: r.completed_at, completedBy: r.completed_by, revision: r.revision,
});
const listOf = (r: ListRow, openCount: number): TaskList => ({
  id: r.id, name: r.name, kind: r.kind, projectId: r.project_id, openCount,
  createdAt: r.created_at, createdBy: r.created_by, updatedAt: r.updated_at, updatedBy: r.updated_by, revision: r.revision,
});
const eventOf = (r: EventRow): CalendarEvent => ({
  id: r.id, title: r.title, notes: r.notes, location: r.location, allDay: r.all_day === 1, start: r.start, end: r.end,
  timeZone: r.time_zone, createdAt: r.created_at, createdBy: r.created_by, updatedAt: r.updated_at, updatedBy: r.updated_by,
  revision: r.revision,
});

/** How many open tasks one read returns, and how many finished ones `show: 'all'` adds. */
const OPEN_LIMIT = 500;
const DONE_LIMIT = 100;
/** How many lists of its own a space keeps, and how many purchases a shopping list's suggestions are read from. */
const LIST_LIMIT = 100;
/** How many projects a space keeps: each brings a list of things to buy. */
export const PROJECT_LIMIT = 200;
/**
 * How many lists there are at most, projects' included, and so how many one read returns. Every
 * list made, a project's too, is checked against it; a removed project's list that stays becomes
 * one of the space's own without making more of them.
 */
export const ALL_LISTS_LIMIT = LIST_LIMIT + PROJECT_LIMIT;
/** How many live lists the space has. */
export const listCount = (ctx: OperationContext, ownOnly = false): number =>
  ctx.sql.query<{ n: number }>(`SELECT COUNT(*) AS n FROM drive_task_lists WHERE deleted_at IS NULL${ownOnly ? ' AND project_id IS NULL' : ''}`)[0]?.n ?? 0;
const PURCHASE_LIMIT = 5000;
/** How many events one calendar window returns: a busy month, several times over. */
const EVENT_LIMIT = 1000;

export const OPEN_IN = `status IN (${OPEN_TASK_STATUSES.map(() => '?').join(', ')})`;
/** Open first by date, undated after; the order a to-do list is read in. */
const OPEN_ORDER = 'ORDER BY due IS NULL, due, created_at, id';

export const canWrite = async (ctx: OperationContext) => (await driveCheck(ctx, DRIVE_PERM.write)).allowed;

export function liveTask(ctx: OperationContext, id: string): TaskRow {
  const row = ctx.sql.query<TaskRow>('SELECT * FROM drive_tasks WHERE id = ? AND deleted_at IS NULL', [id])[0];
  if (!row) throw substratError('not_found', `task not found: ${id}`);
  return row;
}
export function liveList(ctx: OperationContext, id: string): ListRow {
  const row = ctx.sql.query<ListRow>('SELECT * FROM drive_task_lists WHERE id = ? AND deleted_at IS NULL', [id])[0];
  if (!row) throw substratError('not_found', `list not found: ${id}`);
  return row;
}
/** The space's lists, by name, each with how much is open on it. */
export function listsOf(ctx: OperationContext): TaskList[] {
  const rows = ctx.sql.query<ListRow & { open_count: number }>(
    `SELECT l.*, (SELECT COUNT(*) FROM drive_tasks t WHERE t.list_id = l.id AND t.deleted_at IS NULL AND t.${OPEN_IN}) AS open_count
     FROM drive_task_lists l WHERE l.deleted_at IS NULL ORDER BY l.name COLLATE NOCASE, l.id LIMIT ?`,
    [...OPEN_TASK_STATUSES, ALL_LISTS_LIMIT],
  );
  return rows.map(({ open_count, ...row }) => listOf(row, open_count));
}
const SHOPPING_LISTS = `SELECT id FROM drive_task_lists WHERE kind = 'shopping'`;
const NOT_SHOPPING = `AND (list_id IS NULL OR list_id NOT IN (${SHOPPING_LISTS}))`;
/**
 * Which tasks a read covers, as one or more parts each read within its own limits: one list; a
 * project's tasks and, apart, its things to buy, so neither crowds the other out of the answer;
 * or every to-do list and no shopping list.
 */
function onList(listId: string | undefined, projectId?: string): { sql: string; params: string[] }[] {
  const project = projectId ? { sql: ' AND project_id = ?', params: [projectId] } : { sql: '', params: [] };
  if (listId) return [{ sql: `AND list_id = ?${project.sql}`, params: [listId, ...project.params] }];
  if (projectId) {
    return [
      { sql: `AND project_id = ? ${NOT_SHOPPING}`, params: [projectId] },
      { sql: `AND project_id = ? AND list_id IN (${SHOPPING_LISTS})`, params: [projectId] },
    ];
  }
  return [{ sql: NOT_SHOPPING, params: [] }];
}

/** A project of the space, still there. */
function assertProject(ctx: OperationContext, id: string | null): void {
  if (id !== null && ctx.sql.query('SELECT 1 FROM drive_projects WHERE id = ? AND deleted_at IS NULL', [id]).length === 0) {
    throw substratError('not_found', `project not found: ${id}`);
  }
}
/** A store of the space, still there. */
function assertStore(ctx: OperationContext, id: string | null): void {
  if (id !== null && ctx.sql.query('SELECT 1 FROM drive_stores WHERE id = ? AND deleted_at IS NULL', [id]).length === 0) {
    throw substratError('not_found', `store not found: ${id}`);
  }
}
/** The list a task is put on, when it is a list: its kind, and the project it is the to-buy list of. */
const listFacts = (ctx: OperationContext, id: string | null): { kind: TaskListKind; projectId: string | null } | null => {
  if (id === null) return null;
  const row = liveList(ctx, id);
  return { kind: row.kind, projectId: row.project_id };
};

function liveEvent(ctx: OperationContext, id: string): EventRow {
  const row = ctx.sql.query<EventRow>('SELECT * FROM drive_events WHERE id = ? AND deleted_at IS NULL', [id])[0];
  if (!row) throw substratError('not_found', `event not found: ${id}`);
  return row;
}
export function sameRevision(found: number, read: number, what: string): void {
  if (found !== read) throw substratError('conflict', `${what} changed since it was read — read it again`);
}

/** Completion follows status: who ticked it and when, kept only while it stays ticked. */
function completion(ctx: OperationContext, status: TaskStatus, before?: TaskRow): { completed_at: string | null; completed_by: string | null } {
  if (status !== 'completed') return { completed_at: null, completed_by: null };
  if (before?.status === 'completed') return { completed_at: before.completed_at, completed_by: before.completed_by };
  return { completed_at: ctx.now(), completed_by: ctx.principal };
}

function needsDue(row: TaskRow): void {
  if (row.repeat_frequency && !row.due) throw substratError('validation_failed', 'a repeating task needs a due date');
  if (row.repeat_frequency && row.parent_id) throw substratError('validation_failed', 'a step does not repeat: its task does');
  const problem = taskDatesProblem(row.due, row.show_from);
  if (problem) throw substratError('validation_failed', problem);
}

/** The space's task settings: its row, or the defaults while nobody has changed them. */
function settingsOf(ctx: OperationContext): TaskSettings {
  const row = ctx.sql.query<{ show_days_before: number }>('SELECT show_days_before FROM drive_task_settings WHERE id = 1')[0];
  return row ? { showDaysBefore: row.show_days_before } : { ...DEFAULT_TASK_SETTINGS };
}

function insertTask(ctx: OperationContext, row: TaskRow): void {
  ctx.sql.exec(
    `INSERT INTO drive_tasks (id, title, notes, status, due, assignee, created_at, created_by, updated_at, updated_by, completed_at, completed_by, revision,
       repeat_frequency, repeat_interval, repeat_anchor, next_task_id, list_id, show_from, show_before, project_id, milestone, store_type, store_id,
       parent_id, position)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [row.id, row.title, row.notes, row.status, row.due, row.assignee, row.created_at, row.created_by, row.updated_at, row.updated_by, row.completed_at, row.completed_by, row.revision,
      row.repeat_frequency, row.repeat_interval, row.repeat_anchor, row.next_task_id, row.list_id, row.show_from, row.show_before,
      row.project_id, row.milestone, row.store_type, row.store_id, row.parent_id, row.position],
  );
}

/**
 * The task after a repeating one that was just ticked off, or null when none is due to be added.
 * It is the same task again, so it stays with whoever the one before it was assigned to, and is
 * shown as long before it is due as the one before it was.
 */
function successor(ctx: OperationContext, done: TaskRow): TaskRow | null {
  if (!done.repeat_frequency || !done.due || done.next_task_id) return null;
  const due = nextDue(done.due, done.repeat_frequency, done.repeat_interval ?? 1, done.repeat_anchor ?? done.due);
  if (!due) return null;
  const now = ctx.now();
  return {
    ...done, id: ulid(), status: 'needs-action', due,
    // A lead time, never a day: each task of the repeat shows as long before its own due date.
    show_from: null, show_before: nextShowBefore({ due: done.due, showFrom: done.show_from, showBefore: done.show_before }),
    created_at: now, created_by: ctx.principal, updated_at: now, updated_by: ctx.principal,
    completed_at: null, completed_by: null, revision: 1,
  };
}

/** Still exactly as it was added: nobody changed, ticked or removed it, its steps, or wrote in its log. */
function untouched(ctx: OperationContext, id: string): boolean {
  return ctx.sql.query('SELECT 1 FROM drive_tasks WHERE id = ? AND revision = 1 AND deleted_at IS NULL', [id]).length > 0 && stepsUntouched(ctx, id);
}

/** Removed with its steps. */
function removeTask(ctx: OperationContext, id: string): void {
  const now = ctx.now();
  ctx.sql.exec('UPDATE drive_tasks SET deleted_at = ?, updated_at = ?, updated_by = ?, revision = revision + 1 WHERE id = ?',
    [now, now, ctx.principal, id]);
  removeSteps(ctx, id);
}

/** The next task of a repeat, added with the steps of the one before it, none ticked. */
function addSuccessor(ctx: OperationContext, done: TaskRow, next: TaskRow): void {
  insertTask(ctx, next);
  copySteps(ctx, done, next, step => insertTask(ctx, step));
}

/**
 * A task is assigned to someone the space has seen: a person who has signed in here, or the
 * caller. That is the roster a share picks from, and like it includes a person whose issuer
 * released neither name nor address. An id nobody answers to would show as a task that is
 * somebody's and nobody's.
 */
function assertAssignable(ctx: OperationContext, assignee: string): void {
  if (assignee === ctx.principal) return;
  if (ctx.sql.query('SELECT 1 FROM drive_people WHERE principal = ?', [assignee]).length === 0) {
    throw substratError('validation_failed', 'a task is assigned to someone in this space');
  }
}

/** A person who leaves the space leaves their tasks to whoever picks them up, which each task's log says. */
export function unassignTasksOf(ctx: OperationContext, principal: string): void {
  const theirs = ctx.sql.query<{ id: string }>('SELECT id FROM drive_tasks WHERE assignee = ? AND deleted_at IS NULL', [principal]);
  ctx.sql.exec(
    'UPDATE drive_tasks SET assignee = NULL, updated_at = ?, updated_by = ?, revision = revision + 1 WHERE assignee = ?',
    [ctx.now(), ctx.principal, principal],
  );
  for (const task of theirs) logActivity(ctx, task.id, 'changed', { field: 'assignee', from_value: principal, to_value: null });
}

/** What was bought on a list (ticked off and still there), and what is on it to buy now, by item. */
function purchasesOn(ctx: OperationContext, listId: string) {
  const purchases = ctx.sql.query<{ title: string; completedAt: string }>(
    `SELECT title, completed_at AS completedAt FROM drive_tasks
     WHERE list_id = ? AND deleted_at IS NULL AND status = 'completed' AND completed_at IS NOT NULL
     ORDER BY completed_at DESC LIMIT ?`,
    [listId, PURCHASE_LIMIT],
  );
  const open = ctx.sql.query<{ title: string }>(
    `SELECT title FROM drive_tasks WHERE list_id = ? AND deleted_at IS NULL AND ${OPEN_IN} LIMIT ?`,
    [listId, ...OPEN_TASK_STATUSES, OPEN_LIMIT],
  );
  return { purchases, open: new Set(open.map(row => itemKey(row.title))) };
}
function snoozesOn(ctx: OperationContext, listId: string) {
  return ctx.sql.query<{ key: string; until: string; at: string }>(
    'SELECT item_key AS key, until, snoozed_at AS at FROM drive_list_snoozes WHERE list_id = ?', [listId],
  );
}

type Ops = typeof driveOperations;
type SchedulingOp = 'drive/list-tasks' | 'drive/create-task' | 'drive/update-task' | 'drive/delete-task' | 'drive/update-task-settings'
  | 'drive/create-task-list' | 'drive/update-task-list' | 'drive/delete-task-list' | 'drive/list-suggestions' | 'drive/snooze-suggestion'
  | 'drive/calendar' | 'drive/create-event' | 'drive/update-event' | 'drive/delete-event';

export const schedulingHandlers = {
  'drive/list-tasks': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    if (input.listId) liveList(ctx, input.listId);
    if (input.projectId) assertProject(ctx, input.projectId);
    const parts = onList(input.listId, input.projectId);
    // A step is read on its own only with a date or a person of its own (`spec/task-work.ts`).
    const open = parts.flatMap(part => ctx.sql.query<TaskRow>(
      `SELECT * FROM drive_tasks WHERE deleted_at IS NULL AND ${OPEN_IN} ${part.sql} AND ${LISTED_SQL} ${OPEN_ORDER} LIMIT ?`,
      [...OPEN_TASK_STATUSES, ...part.params, ...LISTED_PARAMS, OPEN_LIMIT],
    ));
    const done = input.show === 'all'
      ? parts.flatMap(part => ctx.sql.query<TaskRow>(
        `SELECT * FROM drive_tasks WHERE deleted_at IS NULL AND NOT ${OPEN_IN} ${part.sql} AND ${LISTED_SQL} ORDER BY COALESCE(completed_at, updated_at) DESC, id DESC LIMIT ?`,
        [...OPEN_TASK_STATUSES, ...part.params, ...LISTED_PARAMS, DONE_LIMIT],
      ))
      : [];
    const tasks = [...open, ...done];
    return {
      tasks: tasks.map(taskOf),
      steps: stepsOfMany(ctx, tasks.filter(task => task.parent_id === null).map(task => task.id)).map(taskOf),
      lists: listsOf(ctx), settings: settingsOf(ctx), canWrite: await canWrite(ctx), me: ctx.principal,
    };
  },

  'drive/create-task': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const now = ctx.now();
    const status = input.status ?? 'needs-action';
    const due = input.due ?? null;
    const assignee = input.assignee ?? null;
    if (assignee) assertAssignable(ctx, assignee);
    // A step is on its task's list and in its task's project, at the end of its checklist.
    const place = input.parentId ? stepPlace(ctx, input.parentId) : null;
    const listId = place ? place.parent.list_id : input.listId ?? null;
    const onto = place ? null : listFacts(ctx, listId);
    // Put on a project's own list, it is that project's unless it says otherwise.
    const projectId = place ? place.parent.project_id : input.projectId !== undefined ? input.projectId : onto?.projectId ?? null;
    if (!place) assertProject(ctx, projectId);
    const storeId = input.storeId ?? null;
    assertStore(ctx, storeId);
    // A thing to buy says what kind of shop sells it; left unsaid, its name is the best guess.
    const storeType = input.storeType !== undefined ? input.storeType : onto?.kind === 'shopping' ? suggestStoreType(input.title) : null;
    const row: TaskRow = {
      id: ulid(), title: input.title, notes: input.notes ?? '', status, due, assignee,
      created_at: now, created_by: ctx.principal, updated_at: now, updated_by: ctx.principal,
      ...completion(ctx, status), revision: 1, deleted_at: null,
      repeat_frequency: input.recurrence?.frequency ?? null, repeat_interval: input.recurrence?.interval ?? null,
      repeat_anchor: input.recurrence ? due : null, next_task_id: null, list_id: listId, show_from: input.showFrom ?? null,
      show_before: input.showBefore ?? null, parent_id: place?.parent.id ?? null, position: place?.position ?? null,
      // A milestone is a point in a project: one in none is a task, as an update leaves it. A step is never one.
      project_id: projectId, milestone: !place && projectId !== null && input.milestone ? 1 : 0, store_type: storeType, store_id: storeId,
    };
    needsDue(row);
    const next = status === 'completed' ? successor(ctx, row) : null;
    if (next) { row.next_task_id = next.id; insertTask(ctx, next); }
    insertTask(ctx, row);
    if (place) logActivity(ctx, place.parent.id, 'step-added', { ref_id: row.id, title: row.title });
    return taskOf(row);
  },

  'drive/update-task': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const before = liveTask(ctx, input.taskId);
    sameRevision(before.revision, input.revision, 'this task');
    const status = input.status ?? before.status;
    const due = input.due === undefined ? before.due : input.due;
    const assignee = input.assignee === undefined ? before.assignee : input.assignee;
    // Only a new name is checked: an edit that leaves the assignment alone is not about it.
    if (assignee && assignee !== before.assignee) assertAssignable(ctx, assignee);
    const listId = input.listId === undefined ? before.list_id : input.listId;
    if (listId !== before.list_id && before.parent_id) throw substratError('validation_failed', 'a step is on its task\'s list: move the task');
    const onto = listId !== before.list_id ? listFacts(ctx, listId) : null;
    // Moved onto a project's own list, it goes with it unless the change says otherwise.
    const projectId = input.projectId !== undefined ? input.projectId : onto?.projectId ?? before.project_id;
    if (projectId !== before.project_id && before.parent_id) throw substratError('validation_failed', 'a step is in its task\'s project: move the task');
    // A thing to buy has no steps: a task with some stays off shopping lists until they are gone.
    if (onto?.kind === 'shopping' && hasSteps(ctx, before.id)) throw substratError('validation_failed', 'a thing to buy has no steps: remove the steps first');
    if (projectId !== before.project_id) assertProject(ctx, projectId);
    const storeId = input.storeId === undefined ? before.store_id : input.storeId;
    if (storeId !== before.store_id) assertStore(ctx, storeId);
    // Opened again: the next task is taken back if it is as it was added, else the repeat is its now.
    const reopened = before.status === 'completed' && status !== 'completed' && before.next_task_id !== null;
    const withdrawn = reopened && untouched(ctx, before.next_task_id!) ? before.next_task_id : null;
    const movedOn = reopened && withdrawn === null;
    // That outranks a repeat sent along (an unchanged one echoed back would make a second series).
    const frequency = movedOn ? null : input.recurrence !== undefined ? input.recurrence?.frequency ?? null : before.repeat_frequency;
    const interval = movedOn ? null : input.recurrence !== undefined ? input.recurrence?.interval ?? null : before.repeat_interval;
    const row: TaskRow = {
      ...before,
      title: input.title ?? before.title,
      notes: input.notes ?? before.notes,
      due, assignee, status, ...completion(ctx, status, before),
      repeat_frequency: frequency, repeat_interval: interval,
      // A new date or a new kind of repeat is a new day to keep; an edit of anything else keeps the old.
      repeat_anchor: !frequency ? null : due !== before.due || frequency !== before.repeat_frequency ? due : before.repeat_anchor,
      next_task_id: reopened ? null : before.next_task_id, list_id: listId,
      show_from: input.showFrom === undefined ? before.show_from : input.showFrom,
      show_before: input.showBefore === undefined ? before.show_before : input.showBefore,
      project_id: projectId,
      // A milestone is a point in a project: one taken out of its project is a task again.
      milestone: projectId === null || before.parent_id ? 0 : input.milestone === undefined ? before.milestone : input.milestone ? 1 : 0,
      store_type: input.storeType === undefined ? before.store_type : input.storeType,
      store_id: storeId,
      updated_at: ctx.now(), updated_by: ctx.principal, revision: before.revision + 1,
    };
    needsDue(row);
    if (withdrawn) removeTask(ctx, withdrawn);
    const next = status === 'completed' && before.status !== 'completed' ? successor(ctx, row) : null;
    if (next) { row.next_task_id = next.id; addSuccessor(ctx, row, next); }
    if (row.list_id !== before.list_id || row.project_id !== before.project_id) moveSteps(ctx, row);
    logChanges(ctx, before, row);
    ctx.sql.exec(
      `UPDATE drive_tasks SET title = ?, notes = ?, due = ?, assignee = ?, status = ?, completed_at = ?, completed_by = ?, updated_at = ?, updated_by = ?, revision = ?,
         repeat_frequency = ?, repeat_interval = ?, repeat_anchor = ?, next_task_id = ?, list_id = ?, show_from = ?, show_before = ?,
         project_id = ?, milestone = ?, store_type = ?, store_id = ?
       WHERE id = ? AND revision = ?`,
      [row.title, row.notes, row.due, row.assignee, row.status, row.completed_at, row.completed_by, row.updated_at, row.updated_by, row.revision,
        row.repeat_frequency, row.repeat_interval, row.repeat_anchor, row.next_task_id, row.list_id, row.show_from, row.show_before,
        row.project_id, row.milestone, row.store_type, row.store_id, row.id, before.revision],
    );
    return { ...taskOf(row), next: next ? taskOf(next) : null, withdrawnTaskId: withdrawn };
  },

  'drive/delete-task': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const row = liveTask(ctx, input.taskId);
    removeTask(ctx, row.id);
    if (row.parent_id) logActivity(ctx, row.parent_id, 'step-removed', { ref_id: row.id, title: row.title });
    return { ok: true as const };
  },

  'drive/update-task-settings': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    ctx.sql.exec(
      `INSERT INTO drive_task_settings (id, show_days_before, updated_at, updated_by) VALUES (1, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET show_days_before = excluded.show_days_before, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      [input.showDaysBefore, ctx.now(), ctx.principal],
    );
    return settingsOf(ctx);
  },

  'drive/create-task-list': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    // Projects' lists do not count against the space's own; every list counts against what one read returns.
    if (listCount(ctx, true) >= LIST_LIMIT || listCount(ctx) >= ALL_LISTS_LIMIT) {
      throw substratError('validation_failed', `a space keeps at most ${LIST_LIMIT} lists`);
    }
    const now = ctx.now();
    const row: ListRow = {
      id: ulid(), name: input.name, kind: input.kind, project_id: null,
      created_at: now, created_by: ctx.principal, updated_at: now, updated_by: ctx.principal, revision: 1, deleted_at: null,
    };
    ctx.sql.exec(
      `INSERT INTO drive_task_lists (id, name, kind, created_at, created_by, updated_at, updated_by, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [row.id, row.name, row.kind, row.created_at, row.created_by, row.updated_at, row.updated_by, row.revision],
    );
    return listOf(row, 0);
  },

  'drive/update-task-list': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const before = liveList(ctx, input.listId);
    sameRevision(before.revision, input.revision, 'this list');
    if (before.project_id && input.kind && input.kind !== before.kind) throw substratError('conflict', 'a project’s list of things to buy stays a shopping list');
    const stepped = input.kind === 'shopping' && before.kind !== 'shopping' && ctx.sql.query(
      'SELECT 1 FROM drive_tasks WHERE list_id = ? AND parent_id IS NOT NULL AND deleted_at IS NULL LIMIT 1', [before.id]).length > 0;
    if (stepped) throw substratError('conflict', 'a list whose tasks have steps stays a list of things to do: a thing to buy has no steps');
    const row: ListRow = {
      ...before, name: input.name ?? before.name, kind: input.kind ?? before.kind,
      updated_at: ctx.now(), updated_by: ctx.principal, revision: before.revision + 1,
    };
    ctx.sql.exec('UPDATE drive_task_lists SET name = ?, kind = ?, updated_at = ?, updated_by = ?, revision = ? WHERE id = ? AND revision = ?',
      [row.name, row.kind, row.updated_at, row.updated_by, row.revision, row.id, before.revision]);
    const open = ctx.sql.query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM drive_tasks WHERE list_id = ? AND deleted_at IS NULL AND ${OPEN_IN}`, [row.id, ...OPEN_TASK_STATUSES],
    )[0]?.n ?? 0;
    return listOf(row, open);
  },

  'drive/delete-task-list': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const row = liveList(ctx, input.listId);
    if (row.project_id) throw substratError('conflict', 'this is a project’s list of things to buy: it goes when the project does, and stays as a list then');
    const now = ctx.now();
    ctx.sql.exec('UPDATE drive_tasks SET deleted_at = ?, updated_at = ?, updated_by = ?, revision = revision + 1 WHERE list_id = ? AND deleted_at IS NULL',
      [now, now, ctx.principal, row.id]);
    ctx.sql.exec('UPDATE drive_task_lists SET deleted_at = ?, updated_at = ?, updated_by = ?, revision = revision + 1 WHERE id = ?',
      [now, now, ctx.principal, row.id]);
    ctx.sql.exec('DELETE FROM drive_list_snoozes WHERE list_id = ?', [row.id]);
    return { ok: true as const };
  },

  'drive/list-suggestions': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    const list = liveList(ctx, input.listId);
    if (list.kind !== 'shopping') return { suggestions: [], known: [] };
    const read = purchasesOn(ctx, list.id);
    return {
      suggestions: suggestPurchases(read.purchases, read.open, snoozesOn(ctx, list.id), ctx.now()),
      known: knownItems(read.purchases),
    };
  },

  'drive/snooze-suggestion': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const list = liveList(ctx, input.listId);
    const key = itemKey(input.key);
    if (!key) throw substratError('validation_failed', 'name the item to hold back');
    const now = ctx.now();
    const read = purchasesOn(ctx, list.id);
    // Held for one of its rhythms, as the list reads it now, whether or not it is suggested.
    const suggested = suggestPurchases(read.purchases, new Set(), [], now).find(s => s.key === key);
    const until = new Date(Date.parse(now) + snoozeDays(suggested?.everyDays ?? null) * 86_400_000).toISOString();
    ctx.sql.exec(
      `INSERT INTO drive_list_snoozes (list_id, item_key, until, snoozed_at, snoozed_by) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (list_id, item_key) DO UPDATE SET until = excluded.until, snoozed_at = excluded.snoozed_at, snoozed_by = excluded.snoozed_by`,
      [list.id, key, until, now, ctx.principal],
    );
    return { until };
  },

  'drive/calendar': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    // All-day rows are local dates with an inclusive end: they overlap [from, to) when they
    // start before `to` and end on or after `from`.
    const allDay = ctx.sql.query<EventRow>(
      `SELECT * FROM drive_events WHERE deleted_at IS NULL AND all_day = 1 AND start < ? AND "end" >= ? ORDER BY start, id LIMIT ?`,
      [input.to, input.from, EVENT_LIMIT],
    );
    // Timed rows are UTC instants: a local day can begin up to 14 hours either side of UTC
    // midnight, so the window is read a day wider each way and the client places each event.
    const timed = ctx.sql.query<EventRow>(
      `SELECT * FROM drive_events WHERE deleted_at IS NULL AND all_day = 0 AND start < ? AND "end" > ? ORDER BY start, id LIMIT ?`,
      [`${addDays(input.to, 1)}T00:00:00.000Z`, `${addDays(input.from, -1)}T00:00:00.000Z`, EVENT_LIMIT],
    );
    const tasks = ctx.sql.query<TaskRow>(
      `SELECT * FROM drive_tasks WHERE deleted_at IS NULL AND ${OPEN_IN} AND due >= ? AND due < ? AND ${LISTED_SQL} ${OPEN_ORDER} LIMIT ?`,
      [...OPEN_TASK_STATUSES, input.from, input.to, ...LISTED_PARAMS, OPEN_LIMIT],
    );
    return {
      events: [...allDay, ...timed].map(eventOf).sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id)),
      tasks: tasks.map(taskOf),
      canWrite: await canWrite(ctx),
      me: ctx.principal,
    };
  },

  'drive/create-event': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const now = ctx.now();
    const row: EventRow = {
      id: ulid(), title: input.title, notes: input.notes ?? '', location: input.location ?? '',
      all_day: input.allDay ? 1 : 0, start: input.start, end: input.end,
      // A zone means "planned at this local time"; an all-day event is on a date, not in a zone.
      time_zone: input.allDay ? null : input.timeZone ?? null,
      created_at: now, created_by: ctx.principal, updated_at: now, updated_by: ctx.principal, revision: 1, deleted_at: null,
    };
    ctx.sql.exec(
      `INSERT INTO drive_events (id, title, notes, location, all_day, start, "end", time_zone, created_at, created_by, updated_at, updated_by, revision)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [row.id, row.title, row.notes, row.location, row.all_day, row.start, row.end, row.time_zone, row.created_at, row.created_by, row.updated_at, row.updated_by, row.revision],
    );
    return eventOf(row);
  },

  'drive/update-event': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const before = liveEvent(ctx, input.eventId);
    sameRevision(before.revision, input.revision, 'this event');
    const allDay = input.allDay ?? before.all_day === 1;
    const start = input.start ?? before.start, end = input.end ?? before.end;
    const problem = eventTimesProblem(allDay, start, end);
    if (problem) throw substratError('validation_failed', problem);
    const row: EventRow = {
      ...before,
      title: input.title ?? before.title,
      notes: input.notes ?? before.notes,
      location: input.location ?? before.location,
      all_day: allDay ? 1 : 0, start, end,
      time_zone: allDay ? null : input.timeZone === undefined ? before.time_zone : input.timeZone,
      updated_at: ctx.now(), updated_by: ctx.principal, revision: before.revision + 1,
    };
    ctx.sql.exec(
      `UPDATE drive_events SET title = ?, notes = ?, location = ?, all_day = ?, start = ?, "end" = ?, time_zone = ?, updated_at = ?, updated_by = ?, revision = ?
       WHERE id = ? AND revision = ?`,
      [row.title, row.notes, row.location, row.all_day, row.start, row.end, row.time_zone, row.updated_at, row.updated_by, row.revision, row.id, before.revision],
    );
    return eventOf(row);
  },

  'drive/delete-event': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const row = liveEvent(ctx, input.eventId);
    ctx.sql.exec('UPDATE drive_events SET deleted_at = ?, updated_at = ?, updated_by = ?, revision = revision + 1 WHERE id = ?',
      [ctx.now(), ctx.now(), ctx.principal, row.id]);
    return { ok: true as const };
  },
} satisfies {
  [K in SchedulingOp]: OperationHandler<HandlerInput<Ops[K]>, HandlerOutput<Ops[K]>>;
};
