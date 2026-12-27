/**
 * A task's steps, log and links (`spec/task-work.ts` for the rules, migration 0029 for the tables).
 *
 *  - **The log is written with the change.** Every change it records is made in the same
 *    operation that adds its entry, so the log cannot say something happened that did not, or
 *    miss something that did. It is only ever added to: a note taken back is blanked and a
 *    `note-removed` entry follows it, and a link taken off is `link-removed`.
 *  - **Space-wide, like tasks.** Reading the space reads every task's log; writing it writes
 *    notes and links. A note is taken back only by whoever wrote it.
 *  - **A document is the reader's to name.** A task is the space's, a document is its folder's:
 *    a link to a document the reader may not open says that there is one and nothing more, not
 *    its name or which one it is. Linking a document, or attaching it to a note, needs reading it.
 *  - **A document in a folder only the space's owners see is not there at all** for one who may
 *    not see into it (#514): no link, no entry in the log or the feed, no place in a count or a
 *    page. A note attached to one is a note without a file. Their edits leave such a link as it is.
 */
import { substratError, type HandlerInput, type HandlerOutput } from '@substrat-run/contracts';
import { assertAllowed, ulid, type OperationContext, type OperationHandler } from '@substrat-run/kernel';
import { driveCheck, filesOutside, hiddenFolders, reader, type HiddenFolder } from './access.js';
import { DRIVE_PERM } from './manifest.js';
import { liveTask, taskOf, type TaskRow } from './scheduling.js';
import {
  inStepOrder, MAX_LINKS, MAX_STEPS, OPEN_TASK_STATUSES, type driveOperations, type TaskActivity, type TaskActivityKind,
  type TaskChangedField, type TaskLink, type TaskLinkKind,
} from '../spec/model.js';

type ActivityRow = {
  id: string; task_id: string; kind: TaskActivityKind; actor: string; at: string;
  field: TaskChangedField | null; from_value: string | null; to_value: string | null;
  ref_id: string | null; link_kind: TaskLinkKind | null; ref: string | null; title: string | null;
  body: string | null; deleted_at: string | null;
};
type LinkRow = {
  id: string; task_id: string; kind: TaskLinkKind; ref: string; title: string;
  linked_by: string; linked_at: string; unlinked_at: string | null;
};
type FileRow = { id: string; name: string; state: string };

const fileRef = (id: string) => ({ entityType: 'file', entityId: id }) as const;
/** Open, as a SQL condition over `status` (built here: `scheduling.ts` imports this module). */
const OPEN_IN_SQL = `status IN (${OPEN_TASK_STATUSES.map(() => '?').join(', ')})`;

/** What one entry says, beyond which task, who and when. */
type Entry = Partial<Omit<ActivityRow, 'id' | 'task_id' | 'kind' | 'actor' | 'at' | 'deleted_at'>>;

/** Add an entry to a task's log, as the caller, now. */
export function logActivity(ctx: OperationContext, taskId: string, kind: TaskActivityKind, entry: Entry = {}): ActivityRow {
  const row: ActivityRow = {
    id: ulid(), task_id: taskId, kind, actor: ctx.principal, at: ctx.now(),
    field: entry.field ?? null, from_value: entry.from_value ?? null, to_value: entry.to_value ?? null,
    ref_id: entry.ref_id ?? null, link_kind: entry.link_kind ?? null, ref: entry.ref ?? null, title: entry.title ?? null,
    body: entry.body ?? null, deleted_at: null,
  };
  ctx.sql.exec(
    `INSERT INTO drive_task_activity (id, task_id, kind, actor, at, field, from_value, to_value, ref_id, link_kind, ref, title, body)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [row.id, row.task_id, row.kind, row.actor, row.at, row.field, row.from_value, row.to_value, row.ref_id, row.link_kind, row.ref, row.title, row.body],
  );
  return row;
}

/** A repeat as one value for the log: `monthly/1`. */
const repeatOf = (row: TaskRow) => (row.repeat_frequency ? `${row.repeat_frequency}/${row.repeat_interval ?? 1}` : null);
/** When a task shows, as one value for the log: its own day, its own lead time, or null for the space's. */
const showOf = (row: TaskRow) => row.show_from ?? row.show_before;

/**
 * What an update changed, each field as an entry of the task's log; and, for a step ticked off or
 * opened again, an entry in its task's log too.
 */
export function logChanges(ctx: OperationContext, before: TaskRow, after: TaskRow): void {
  const fields: [TaskChangedField, string | null, string | null][] = [
    ['title', before.title, after.title],
    ['status', before.status, after.status],
    ['due', before.due, after.due],
    ['assignee', before.assignee, after.assignee],
    ['show', showOf(before), showOf(after)],
    ['list', before.list_id, after.list_id],
    ['repeat', repeatOf(before), repeatOf(after)],
  ];
  for (const [field, from, to] of fields) {
    if (from !== to) logActivity(ctx, after.id, 'changed', { field, from_value: from, to_value: to });
  }
  if (after.parent_id && before.status !== after.status) {
    const done = (s: string) => s === 'completed' || s === 'cancelled';
    if (done(after.status) !== done(before.status)) {
      logActivity(ctx, after.parent_id, done(after.status) ? 'step-done' : 'step-reopened', { ref_id: after.id, title: after.title });
    }
  }
}

/** A task's live steps, in checklist order. */
export function stepsOf(ctx: OperationContext, parentId: string): TaskRow[] {
  return inStepOrder(ctx.sql.query<TaskRow>('SELECT * FROM drive_tasks WHERE parent_id = ? AND deleted_at IS NULL', [parentId]));
}

/**
 * Where a new step of `parent` goes: at the end of its checklist, on its list. Refused for a step
 * of a step, a step of a repeat of its own, or a checklist already full.
 */
export function stepPlace(ctx: OperationContext, parentId: string): { parent: TaskRow; position: number } {
  const parent = liveTask(ctx, parentId);
  if (parent.parent_id !== null) throw substratError('validation_failed', 'a step has no steps of its own');
  const shopping = parent.list_id !== null && ctx.sql.query(
    "SELECT 1 FROM drive_task_lists WHERE id = ? AND kind = 'shopping'", [parent.list_id]).length > 0;
  if (shopping) throw substratError('validation_failed', 'a thing to buy has no steps');
  const row = ctx.sql.query<{ n: number; last: number | null }>(
    'SELECT COUNT(*) AS n, MAX(position) AS last FROM drive_tasks WHERE parent_id = ? AND deleted_at IS NULL', [parent.id],
  )[0];
  if ((row?.n ?? 0) >= MAX_STEPS) throw substratError('validation_failed', `a task holds at most ${MAX_STEPS} steps`);
  return { parent, position: (row?.last ?? 0) + 1 };
}

/**
 * The steps of a repeating task that was ticked off, again, on the next one: none of them ticked,
 * each at its place, with whoever it was assigned to, and a date of its own moved as far as the
 * task's due date moved. The steps ticked off stay with the task they were ticked on.
 */
export function copySteps(ctx: OperationContext, from: TaskRow, to: TaskRow, insert: (row: TaskRow) => void): void {
  const shift = from.due && to.due ? Date.parse(`${to.due}T00:00:00Z`) - Date.parse(`${from.due}T00:00:00Z`) : 0;
  const moved = (date: string | null) => (date === null ? null : new Date(Date.parse(`${date}T00:00:00Z`) + shift).toISOString().slice(0, 10));
  const now = ctx.now();
  for (const step of stepsOf(ctx, from.id)) {
    const due = moved(step.due);
    insert({
      ...step, id: ulid(), parent_id: to.id, list_id: to.list_id, project_id: to.project_id, status: 'needs-action', due,
      // A day to show from moves with the task, and is never after the day the step is due, when it has one.
      show_from: step.show_from === null ? null : due ? [moved(step.show_from)!, due].sort()[0]! : moved(step.show_from),
      created_at: now, created_by: ctx.principal, updated_at: now, updated_by: ctx.principal,
      completed_at: null, completed_by: null, revision: 1, deleted_at: null, next_task_id: null,
    });
  }
}

/**
 * A task and its steps as they were added: nobody has changed, ticked or removed a step, and
 * nothing is in the log of the task or of a step (a step added, a note, a link, a new order).
 */
export function stepsUntouched(ctx: OperationContext, parentId: string): boolean {
  return ctx.sql.query('SELECT 1 FROM drive_tasks WHERE parent_id = ? AND (revision != 1 OR deleted_at IS NOT NULL) LIMIT 1', [parentId]).length === 0
    && ctx.sql.query(
      'SELECT 1 FROM drive_task_activity WHERE task_id = ? OR task_id IN (SELECT id FROM drive_tasks WHERE parent_id = ?) LIMIT 1', [parentId, parentId],
    ).length === 0;
}

/** A task's steps go with it. */
export function removeSteps(ctx: OperationContext, parentId: string): void {
  const now = ctx.now();
  ctx.sql.exec('UPDATE drive_tasks SET deleted_at = ?, updated_at = ?, updated_by = ?, revision = revision + 1 WHERE parent_id = ? AND deleted_at IS NULL',
    [now, now, ctx.principal, parentId]);
}

/**
 * A task's steps are on its list and in its project: moving it moves them, and each step's log
 * says it went to another list, as it would had it been moved by itself.
 */
export function moveSteps(ctx: OperationContext, parent: Pick<TaskRow, 'id' | 'list_id' | 'project_id'>): void {
  const moved = ctx.sql.query<{ id: string; list_id: string | null }>(
    'SELECT id, list_id FROM drive_tasks WHERE parent_id = ? AND deleted_at IS NULL AND list_id IS NOT ?', [parent.id, parent.list_id],
  );
  ctx.sql.exec('UPDATE drive_tasks SET list_id = ?, project_id = ? WHERE parent_id = ? AND deleted_at IS NULL',
    [parent.list_id, parent.project_id, parent.id]);
  for (const step of moved) logActivity(ctx, step.id, 'changed', { field: 'list', from_value: step.list_id, to_value: parent.list_id });
}

/** Whether a task has a step that is not removed: what a thing to buy may not have. */
export const hasSteps = (ctx: OperationContext, parentId: string): boolean =>
  ctx.sql.query('SELECT 1 FROM drive_tasks WHERE parent_id = ? AND deleted_at IS NULL LIMIT 1', [parentId]).length > 0;

/**
 * Which of a set of tasks are listed on their own (`listedOnItsOwn`): a task of its own, or a step
 * with a date or a person of its own whose task is still open. A SQL condition over `drive_tasks`.
 */
export const LISTED_SQL = `(parent_id IS NULL OR ((due IS NOT NULL OR assignee IS NOT NULL) AND parent_id IN (
  SELECT p.id FROM drive_tasks p WHERE p.deleted_at IS NULL AND p.${OPEN_IN_SQL})))`;
export const LISTED_PARAMS: readonly string[] = OPEN_TASK_STATUSES;

/** Every live step of these tasks, done or not, for their checklists. */
export function stepsOfMany(ctx: OperationContext, parentIds: readonly string[]): TaskRow[] {
  if (parentIds.length === 0) return [];
  return ctx.sql.query<TaskRow>(
    `SELECT * FROM drive_tasks WHERE deleted_at IS NULL AND parent_id IN (SELECT value FROM json_each(?)) ORDER BY parent_id, position, id`,
    [JSON.stringify(parentIds)],
  );
}

// ---------------------------------------------------------------------------------------------
// Documents, as the reader may see them

/** Whether the reader may open each file, a trashed one included: its link still says what it was. */
function fileReader(ctx: OperationContext) {
  const may = reader(ctx);
  return (fileId: string): Promise<boolean> => may(fileRef(fileId));
}

/** A live document the caller may read, to link or attach. */
async function readableFile(ctx: OperationContext, fileId: string): Promise<FileRow> {
  assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, fileRef(fileId)));
  const file = ctx.sql.query<FileRow>('SELECT id, name, state FROM drive_files WHERE id = ?', [fileId])[0];
  if (!file || file.state !== 'live') throw substratError('not_found', `file not found: ${fileId}`);
  return file;
}

/**
 * Links and log entries about a document in a folder hidden from the caller, as a SQL condition that
 * leaves them out: before a limit or a cursor, so neither a page nor where it ends tells of them. A
 * note stays, without its file (`activityOf`). `prefix`: the table's alias, with its dot.
 */
function aboutVisible(hidden: readonly HiddenFolder[], kind: 'link' | 'entry', prefix = ''): { sql: string; params: string[] } {
  if (!hidden.length) return { sql: '1', params: [] };
  const seen = filesOutside(hidden, `${prefix}ref`);
  return kind === 'link'
    ? { sql: `(${prefix}kind <> 'file' OR ${seen.sql})`, params: seen.params }
    : { sql: `(${prefix}link_kind IS NOT 'file' OR ${prefix}kind = 'note' OR ${prefix}ref IS NULL OR ${seen.sql})`, params: seen.params };
}

/** Whether a file is in a folder hidden from the caller: then nothing about it is said, not even that it is there. */
function hiddenFile(ctx: OperationContext, hidden: readonly HiddenFolder[]) {
  const seen = filesOutside(hidden, '?');
  return (fileId: string) => hidden.length > 0 && !ctx.sql.query(`SELECT 1 WHERE ${seen.sql}`, [fileId, ...seen.params]).length;
}

async function activityOf(row: ActivityRow, canRead: (fileId: string) => Promise<boolean>, hidden: (fileId: string) => boolean = () => false): Promise<TaskActivity> {
  // A note attached to a document they may not know of is a note, and only that.
  if (row.kind === 'note' && row.link_kind === 'file' && row.ref && hidden(row.ref)) row = { ...row, link_kind: null, ref: null, title: null };
  const readable = row.link_kind === 'file' && row.ref ? await canRead(row.ref) : true;
  return {
    id: row.id, taskId: row.task_id, kind: row.kind, actor: row.actor, at: row.at,
    field: row.field, from: row.from_value, to: row.to_value, refId: row.ref_id, linkKind: row.link_kind, ref: readable ? row.ref : '',
    title: readable ? row.title : '', body: row.body, readable,
  };
}

async function linkOf(ctx: OperationContext, row: LinkRow, canRead: (fileId: string) => Promise<boolean>): Promise<TaskLink> {
  if (row.kind !== 'file') return { ...linkBase(row), title: row.title, readable: true };
  if (!(await canRead(row.ref))) return { ...linkBase(row), ref: '', title: '', readable: false };
  // What it is called now, while it is there; what it was called, once it is not.
  const file = ctx.sql.query<FileRow>('SELECT id, name, state FROM drive_files WHERE id = ?', [row.ref])[0];
  return { ...linkBase(row), title: file?.state === 'live' ? file.name : row.title, readable: true };
}
const linkBase = (row: LinkRow) => ({ id: row.id, taskId: row.task_id, kind: row.kind, ref: row.ref, linkedBy: row.linked_by, linkedAt: row.linked_at });

const canWrite = async (ctx: OperationContext) => (await driveCheck(ctx, DRIVE_PERM.write)).allowed;

/** How much of a task's log one read of it holds; the rest is read on from its cursor. */
const ACTIVITY_LIMIT = 2000;
const FEED_LIMIT = 200;

type Ops = typeof driveOperations;
type TaskWorkOp = 'drive/get-task' | 'drive/reorder-steps' | 'drive/add-task-note' | 'drive/delete-task-note'
  | 'drive/link-task' | 'drive/unlink-task' | 'drive/file-tasks' | 'drive/task-activity';

export const taskWorkHandlers = {
  'drive/get-task': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    const row = liveTask(ctx, input.taskId);
    const canRead = fileReader(ctx), hidden = await hiddenFolders(ctx), isHidden = hiddenFile(ctx, hidden);
    const linked = aboutVisible(hidden, 'link'), logged = aboutVisible(hidden, 'entry');
    const links = ctx.sql.query<LinkRow>(`SELECT * FROM drive_task_links WHERE task_id = ? AND unlinked_at IS NULL AND ${linked.sql} ORDER BY linked_at, id`, [row.id, ...linked.params]);
    // A note taken back is not read; that one was, is. One more than a page says whether there is more.
    const rows = ctx.sql.query<ActivityRow>(
      `SELECT * FROM drive_task_activity WHERE task_id = ? AND deleted_at IS NULL AND ${logged.sql}${input.activityAfter ? ' AND id > ?' : ''} ORDER BY id LIMIT ?`,
      [row.id, ...logged.params, ...(input.activityAfter ? [input.activityAfter] : []), ACTIVITY_LIMIT + 1],
    );
    const activity = rows.slice(0, ACTIVITY_LIMIT);
    return {
      task: taskOf(row),
      steps: row.parent_id ? [] : stepsOf(ctx, row.id).map(taskOf),
      links: await Promise.all(links.map(link => linkOf(ctx, link, canRead))),
      activity: await Promise.all(activity.map(entry => activityOf(entry, canRead, isHidden))),
      activityCursor: activity.at(-1)?.id ?? input.activityAfter ?? null,
      hasMoreActivity: rows.length > ACTIVITY_LIMIT,
      canWrite: await canWrite(ctx),
    };
  },

  'drive/reorder-steps': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const parent = liveTask(ctx, input.taskId);
    const steps = stepsOf(ctx, parent.id);
    const named = new Set(input.order);
    if (named.size !== input.order.length || named.size !== steps.length || steps.some(step => !named.has(step.id))) {
      throw substratError('conflict', 'the steps changed since they were read — read them again');
    }
    const unchanged = steps.every((step, i) => step.id === input.order[i]);
    if (!unchanged) {
      input.order.forEach((id, i) => ctx.sql.exec('UPDATE drive_tasks SET position = ? WHERE id = ?', [i + 1, id]));
      logActivity(ctx, parent.id, 'steps-reordered', { to_value: input.order.join(',') });
    }
    return { steps: stepsOf(ctx, parent.id).map(taskOf) };
  },

  'drive/add-task-note': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const task = liveTask(ctx, input.taskId);
    const file = input.fileId ? await readableFile(ctx, input.fileId) : null;
    const row = logActivity(ctx, task.id, 'note', {
      body: input.body, ...(file ? { link_kind: 'file' as const, ref: file.id, title: file.name } : {}),
    });
    return activityOf(row, async () => true);
  },

  'drive/delete-task-note': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const task = liveTask(ctx, input.taskId);
    const note = ctx.sql.query<ActivityRow>(
      `SELECT * FROM drive_task_activity WHERE id = ? AND task_id = ? AND kind = 'note' AND deleted_at IS NULL`, [input.noteId, task.id],
    )[0];
    if (!note) throw substratError('not_found', `note not found: ${input.noteId}`);
    if (note.actor !== ctx.principal) throw substratError('forbidden', 'a note is taken back by whoever wrote it');
    ctx.sql.exec('UPDATE drive_task_activity SET body = NULL, title = NULL, ref = NULL, link_kind = NULL, deleted_at = ? WHERE id = ?', [ctx.now(), note.id]);
    logActivity(ctx, task.id, 'note-removed', { ref_id: note.id });
    return { ok: true as const };
  },

  'drive/link-task': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const task = liveTask(ctx, input.taskId);
    const file = await readableFile(ctx, input.ref);
    const canRead = fileReader(ctx);
    const existing = ctx.sql.query<LinkRow>(
      'SELECT * FROM drive_task_links WHERE task_id = ? AND kind = ? AND ref = ? AND unlinked_at IS NULL', [task.id, input.kind, file.id],
    )[0];
    if (existing) return linkOf(ctx, existing, canRead);
    // Of the links the caller knows of: a refusal short of the limit would tell them of others.
    const linked = aboutVisible(await hiddenFolders(ctx), 'link');
    const count = ctx.sql.query<{ n: number }>(`SELECT COUNT(*) AS n FROM drive_task_links WHERE task_id = ? AND unlinked_at IS NULL AND ${linked.sql}`, [task.id, ...linked.params])[0]?.n ?? 0;
    if (count >= MAX_LINKS) throw substratError('validation_failed', `a task keeps at most ${MAX_LINKS} links`);
    const row: LinkRow = {
      id: ulid(), task_id: task.id, kind: input.kind, ref: file.id, title: file.name,
      linked_by: ctx.principal, linked_at: ctx.now(), unlinked_at: null,
    };
    ctx.sql.exec('INSERT INTO drive_task_links (id, task_id, kind, ref, title, linked_by, linked_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [row.id, row.task_id, row.kind, row.ref, row.title, row.linked_by, row.linked_at]);
    logActivity(ctx, task.id, 'link-added', { ref_id: row.id, link_kind: row.kind, ref: row.ref, title: row.title });
    return linkOf(ctx, row, canRead);
  },

  'drive/unlink-task': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const task = liveTask(ctx, input.taskId);
    // One they may not know of is not there for them, as for any link that is not.
    const linked = aboutVisible(await hiddenFolders(ctx), 'link');
    const link = ctx.sql.query<LinkRow>(`SELECT * FROM drive_task_links WHERE id = ? AND task_id = ? AND unlinked_at IS NULL AND ${linked.sql}`, [input.linkId, task.id, ...linked.params])[0];
    if (!link) throw substratError('not_found', `link not found: ${input.linkId}`);
    ctx.sql.exec('UPDATE drive_task_links SET unlinked_at = ? WHERE id = ?', [ctx.now(), link.id]);
    logActivity(ctx, task.id, 'link-removed', { ref_id: link.id, link_kind: link.kind, ref: link.ref, title: link.title });
    return { ok: true as const };
  },

  'drive/file-tasks': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, fileRef(input.fileId)));
    // Tasks are the space's: one who reads the document but not the space sees none.
    if (!(await driveCheck(ctx, DRIVE_PERM.read)).allowed) return { tasks: [], canWrite: false };
    const rows = ctx.sql.query<TaskRow & { link_id: string }>(
      `SELECT t.*, l.id AS link_id FROM drive_task_links l JOIN drive_tasks t ON t.id = l.task_id
       WHERE l.kind = 'file' AND l.ref = ? AND l.unlinked_at IS NULL AND t.deleted_at IS NULL
       ORDER BY t.${OPEN_IN_SQL} DESC, t.due IS NULL, t.due, l.linked_at LIMIT 200`,
      [input.fileId, ...OPEN_TASK_STATUSES],
    );
    return { tasks: rows.map(({ link_id, ...row }) => ({ ...taskOf(row), linkId: link_id })), canWrite: await canWrite(ctx) };
  },

  'drive/task-activity': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    const limit = input.limit ?? FEED_LIMIT;
    // One more than asked answers hasMore without handing out an entry nobody scanned.
    const hidden = await hiddenFolders(ctx), logged = aboutVisible(hidden, 'entry');
    const rows = ctx.sql.query<ActivityRow>(
      `SELECT * FROM drive_task_activity WHERE ${logged.sql}${input.after ? ' AND id > ?' : ''} ORDER BY id LIMIT ?`,
      [...logged.params, ...(input.after ? [input.after] : []), limit + 1],
    );
    const page = rows.slice(0, limit);
    const canRead = fileReader(ctx), isHidden = hiddenFile(ctx, hidden);
    return {
      entries: await Promise.all(page.map(row => activityOf(row, canRead, isHidden))),
      cursor: page.at(-1)?.id ?? input.after ?? null,
      hasMore: rows.length > limit,
    };
  },
} satisfies {
  [K in TaskWorkOp]: OperationHandler<HandlerInput<Ops[K]>, HandlerOutput<Ops[K]>>;
};
