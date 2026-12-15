/**
 * Changes to a space's tasks and events: how each looks before the server has answered, and how
 * it is sent. See `pending-writes.ts` for the queue they share.
 */
import {
  ApiError, createEvent, createTask, deleteEvent, deleteTask, updateEvent, updateTask,
  type CalendarEvent, type EventInput, type NewTask, type Task, type TaskChange, type UpdatedTask,
} from './api';
import { explainWrite, onReset, placeholderId, write } from './pending-writes';

/**
 * Another space than the one on screen, for a change made from a list of several. A change is
 * still shown and reported where it was made; this only says where it is sent.
 */
export interface OtherSpace { slug: string; name: string }

export type SchedulePatch =
  /** `space` names the space a new task goes to when that is not the one on screen. */
  | { kind: 'task-add'; task: Task; space?: string }
  | { kind: 'task-change'; id: string; change: Partial<Task> }
  | { kind: 'task-remove'; id: string }
  /**
   * The next task in a repeat, as the server added it. Only ever an answer, never a pending change.
   * `after` is the task whose tick added it: it lands in the list that holds that one, which is
   * what keeps it out of another space's list.
   */
  | { kind: 'task-follow'; task: Task; after: string }
  /** `space` as for a new task: an event made from a list of several spaces' tasks. */
  | { kind: 'event-add'; event: CalendarEvent; space?: string }
  | { kind: 'event-change'; id: string; change: Partial<CalendarEvent> }
  | { kind: 'event-remove'; id: string };

/** A refusal in words: a stale edit is a reason to look again, not an error to puzzle over. */
export function scheduleErrorText(error: unknown, what: 'task' | 'event'): string {
  if (error instanceof ApiError && error.status === 409) return `Someone changed this ${what} in the meantime. Showing the latest.`;
  if (error instanceof ApiError && error.status === 403) return `You can see this space’s ${what === 'task' ? 'tasks' : 'calendar'}, but not change them.`;
  return explainWrite(error);
}

/**
 * The tasks with the changes applied; one being created goes where a read will have it. `space` says whose list
 * this is when it is not the space on screen, so a task added elsewhere lands only there.
 */
export function patchTasks(tasks: Task[], patches: readonly SchedulePatch[], space?: string): Task[] {
  return patches.reduce((rows, patch) => {
    if (patch.kind === 'task-add') return patch.space !== space || rows.some(t => t.id === patch.task.id) ? rows : follow(rows, patch.task);
    if (patch.kind === 'task-change') return rows.map(t => (t.id === patch.id ? { ...t, ...patch.change } : t));
    if (patch.kind === 'task-remove') return rows.filter(t => t.id !== patch.id);
    if (patch.kind === 'task-follow') return rows.some(t => t.id === patch.after) ? follow(rows, patch.task) : rows;
    return rows;
  }, tasks);
}

/**
 * `next` where a read will have it — open tasks come by date, undated last, then oldest first:
 * a dated one before the first open task due later or undated, an undated one after every open task.
 */
function follow(tasks: Task[], next: Task): Task[] {
  if (tasks.some(t => t.id === next.id)) return tasks;
  const open = (t: Task) => t.status !== 'completed' && t.status !== 'cancelled';
  // A task ticked off here keeps its place until the next read, so the open ones need not all come first.
  const later = next.due === null ? -1 : tasks.findIndex(t => open(t) && (t.due === null || t.due > next.due!));
  return tasks.toSpliced(later !== -1 ? later : tasks.findLastIndex(open) + 1, 0, next);
}

export function patchEvents(events: CalendarEvent[], patches: readonly SchedulePatch[], space?: string): CalendarEvent[] {
  return patches.reduce((rows, patch) => {
    if (patch.kind === 'event-add') return patch.space !== space || rows.some(e => e.id === patch.event.id) ? rows : [...rows, patch.event];
    if (patch.kind === 'event-change') return rows.map(e => (e.id === patch.id ? { ...e, ...patch.change } : e));
    if (patch.kind === 'event-remove') return rows.filter(e => e.id !== patch.id);
    return rows;
  }, events);
}

/** The tasks and events still on screen whose change is being saved. */
export const savingScheduleIds = (patches: readonly SchedulePatch[]): ReadonlySet<string> => new Set(patches.flatMap(patch =>
  patch.kind === 'task-add' ? [patch.task.id] : patch.kind === 'event-add' ? [patch.event.id]
    : patch.kind === 'task-change' || patch.kind === 'event-change' ? [patch.id] : []));

/**
 * A change as the server answered it, ready to be folded into what a view holds. A change to a
 * repeating task can also have added the next one, or taken it back.
 */
export function landedSchedule(patch: SchedulePatch, answer: unknown): SchedulePatch[] {
  if (patch.kind === 'task-add') return [{ ...patch, task: answer as Task }];
  if (patch.kind === 'event-add') return [{ ...patch, event: answer as CalendarEvent }];
  if (patch.kind === 'task-change') {
    const { next, withdrawnTaskId, ...saved } = answer as UpdatedTask;
    const changed: SchedulePatch[] = [{ ...patch, change: saved }];
    if (next) changed.push({ kind: 'task-follow', task: next, after: patch.id });
    if (withdrawnTaskId) changed.push({ kind: 'task-remove', id: withdrawnTaskId });
    return changed;
  }
  if (patch.kind === 'event-change') return [{ ...patch, change: answer as CalendarEvent }];
  return [patch];
}

/**
 * The revisions this tab's own saves have moved past, by row and revision. A second change made
 * before the first was saved (or from a dialog opened before then) still names the old revision;
 * it follows this tab's saves forward. Someone else's change is not in here, so it still refuses.
 */
const superseded = new Map<string, number>();
onReset(() => superseded.clear());
const latest = (id: string, revision: number): number => {
  let current = revision;
  for (let next = superseded.get(`${id}@${current}`); next !== undefined; next = superseded.get(`${id}@${current}`)) current = next;
  return current;
};
async function revise<T extends { revision: number }>(id: string, read: number, send: (revision: number) => Promise<T>): Promise<T> {
  const from = latest(id, read);
  const saved = await send(from);
  if (saved.revision > from) superseded.set(`${id}@${from}`, saved.revision);
  return saved;
}

const send = (what: 'task' | 'event', key: string, label: string, patch: SchedulePatch, run: (site: string | null) => Promise<unknown>) =>
  write<SchedulePatch>({ domain: 'schedule', key, label, patch, run, explain: error => scheduleErrorText(error, what) });

/** Who and when are the server's to say; a row not saved yet shows neither. */
const unsaved = () => {
  const now = new Date().toISOString();
  return { createdAt: now, createdBy: '', updatedAt: now, updatedBy: '', revision: 0 };
};

/** What a change is called when it is sent somewhere else than the space on screen. */
const where = (label: string, space?: OtherSpace) => (space ? `${label} in ${space.name}` : label);

export const scheduleWrites = {
  addTask: (input: NewTask, space?: OtherSpace) => {
    const task: Task = {
      ...unsaved(), id: placeholderId(), title: input.title, due: input.due ?? null, assignee: input.assignee ?? null, notes: '', status: 'needs-action',
      recurrence: input.recurrence ?? null, nextTaskId: null, listId: input.listId ?? null, showFrom: input.showFrom ?? null, showBefore: input.showBefore ?? null, completedAt: null, completedBy: null,
      // A step's place is the server's to give: until then it is drawn last.
      parentId: input.parentId ?? null, position: null,
      projectId: input.projectId ?? null, milestone: input.milestone ?? false, storeType: input.storeType ?? null, storeId: input.storeId ?? null,
    };
    // New rows share one key, so a re-read after one cannot already list the next beside its placeholder.
    return send('task', 'task:new', where(`Add task “${input.title}”`, space), { kind: 'task-add', task, ...(space ? { space: space.slug } : {}) },
      site => createTask(input, space?.slug ?? site));
  },
  changeTask: (task: Task, change: TaskChange, label = `Save task “${change.title ?? task.title}”`, space?: OtherSpace) =>
    send('task', `task:${task.id}`, where(label, space), { kind: 'task-change', id: task.id, change },
      site => revise(task.id, task.revision, revision => updateTask(task.id, revision, change, space?.slug ?? site))),
  removeTask: (task: Task, space?: OtherSpace) => send('task', `task:${task.id}`, where(`Delete task “${task.title}”`, space), { kind: 'task-remove', id: task.id },
    site => deleteTask(task.id, space?.slug ?? site)),
  addEvent: (input: EventInput, space?: OtherSpace) => {
    const event: CalendarEvent = { ...unsaved(), ...input, id: placeholderId(), notes: input.notes ?? '', location: input.location ?? '', timeZone: input.timeZone ?? null };
    return send('event', 'event:new', where(`Add event “${input.title}”`, space), { kind: 'event-add', event, ...(space ? { space: space.slug } : {}) },
      site => createEvent(input, space?.slug ?? site));
  },
  changeEvent: (event: CalendarEvent, input: EventInput) =>
    send('event', `event:${event.id}`, `Save event “${input.title}”`, { kind: 'event-change', id: event.id, change: input },
      site => revise(event.id, event.revision, revision => updateEvent(event.id, revision, input, site))),
  removeEvent: (event: CalendarEvent) => send('event', `event:${event.id}`, `Delete event “${event.title}”`, { kind: 'event-remove', id: event.id },
    site => deleteEvent(event.id, site)),
};
