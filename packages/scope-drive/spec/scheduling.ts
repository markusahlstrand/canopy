/**
 * A space's tasks and calendar: what is to be done, and what happens when.
 *
 * Shaped after JSCalendar (RFC 8984) so an iCal/CalDAV export later is a projection, not a
 * redesign: a task's `status` is JSCalendar's `progress` vocabulary, an event is all-day
 * (`showWithoutTime`) or timed, and a timed event remembers the zone it was planned in.
 *
 * Two ways a calendar entry is written, never mixed in one row:
 *
 *  - **All-day:** `start` and `end` are local dates (`YYYY-MM-DD`) and `end` is the LAST day,
 *    inclusive — a one-day event has `start === end`. A birthday is on a date, not at an instant,
 *    so it stays on that date whoever looks at it from wherever.
 *  - **Timed:** `start` and `end` are UTC instants (`…Z`), `end` exclusive, and `timeZone` is the
 *    IANA zone it was planned in, for showing and exporting it the way it was meant.
 *
 * A task's `due` is a local date. A task is not copied into the calendar to show on that date:
 * the calendar reads tasks by their due date, so moving one moves it everywhere.
 *
 * A repeating task is one open row at a time, not a series expanded at read time: ticking it off
 * keeps that row as the record of who did it and when, and adds the next one (`nextDue`).
 * `recurrence` is the `frequency` and `interval` of a JSCalendar RecurrenceRule.
 *
 * A task may be assigned to one person of the space: `assignee` is their principal here, the same
 * id a share names. It says who is expected to do it and changes nothing about who may: the list
 * stays the space's, and anyone who writes the space can tick the task off or hand it on. The next
 * task of a repeat is assigned to whoever the one before it was.
 *
 * A task can wait to be shown. A bill due next month is not something to see today: it waits in
 * Later (`taskSection`) until a lead time before it is due — its own `showBefore` ("pay the
 * invoice" 3 days before, "book the car inspection" 2 weeks before, or `always` to never wait), or
 * else the space's `showDaysBefore`. A one-off task may instead name the day it shows
 * (`showFrom`, JSCalendar's `start`). What is overdue or due today is never held back. A lead time
 * is relative, so the next task of a repeat shows as long before its own due date; one that named
 * a day hands its lead on as a lead time.
 *
 * A space has one list of tasks to begin with, and may keep more (`taskList`): a task's `listId`
 * names the list it is on, null for the space's own. A list is `tasks` or `shopping`. A shopping
 * list holds things to buy rather than things to do: ticking one off says it was bought, and what
 * was bought before is what the list suggests buying again (`spec/shopping.ts`). Reading "the
 * tasks" without naming a list reads every to-do list but no shopping list, so the space's to-dos,
 * "assigned to me" and every space's tasks at once stay about things to do.
 *
 * A task may belong to a project of the space (`projectId`, `spec/projects.ts`), and one that marks
 * a point in it rather than work to do is a `milestone`. An item on a shopping list says what kind
 * of shop sells it (`storeType`), or the one store it is to be bought at (`storeId`), so a shop
 * can show what to buy there from every list at once.
 *
 * A task may hold steps, keep a log and be linked to documents (`spec/task-work.ts`): a step is a
 * task with a `parentId`, on its task's list and in its task's project.
 *
 * Not here yet, on purpose: recurring events, participants and resources (each its own slice),
 * and links between tasks, events, files and people — those go through the space's graph.
 */
import { z } from '@substrat-run/contracts';
import { storeType } from './store-types.js';

/** JSCalendar's `progress` for a task. A checkbox reads `completed` as ticked, everything else as open. */
export const TASK_STATUSES = ['needs-action', 'in-process', 'completed', 'cancelled'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const OPEN_TASK_STATUSES: readonly TaskStatus[] = ['needs-action', 'in-process'];

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z$/;

/** A calendar date that exists: `2026-02-30` is a typo, not a day. */
export function isLocalDate(value: string): boolean {
  const m = DATE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/** A UTC instant written the one way rows store it. */
export function isInstant(value: string): boolean {
  return INSTANT.test(value) && Number.isFinite(Date.parse(value));
}

/** The longest an event may last: past a year it is a season, not an entry. */
export const MAX_EVENT_DAYS = 366;
/** The widest window one calendar read covers: a month grid with its edges, and then some. */
export const MAX_CALENDAR_WINDOW_DAYS = 100;

const DAY_MS = 86_400_000;
const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / DAY_MS;

/** Days from `from` to `to`, both local dates. */
export const daysBetween = (from: string, to: string) => dayNumber(to) - dayNumber(from);

/** `date` moved by `days`, still a local date. */
export function addDays(date: string, days: number): string {
  return new Date((dayNumber(date) + days) * DAY_MS).toISOString().slice(0, 10);
}

/** How often a repeating task comes back. */
export const TASK_FREQUENCIES = ['daily', 'weekly', 'monthly', 'yearly'] as const;
export type TaskFrequency = (typeof TASK_FREQUENCIES)[number];
export const MAX_RECURRENCE_INTERVAL = 99;

/**
 * The due date after `due`: one `interval` of days, weeks, months or years later. Monthly and
 * yearly take their day of the month from `anchor`, the date the repeat was set on, and fall back
 * to the last day of a month too short for it — the 31st gives 28 February, then 31 March again.
 * Null when there is no such date to give (past year 9999).
 */
export function nextDue(due: string, frequency: TaskFrequency, interval: number, anchor: string): string | null {
  let next: string;
  if (frequency === 'daily' || frequency === 'weekly') {
    next = addDays(due, interval * (frequency === 'weekly' ? 7 : 1));
  } else {
    const [year, month] = due.split('-').map(Number) as [number, number];
    const months = year * 12 + (month - 1) + interval * (frequency === 'yearly' ? 12 : 1);
    const [y, m] = [Math.floor(months / 12), months % 12];
    const day = Math.min(Number(anchor.slice(8, 10)), new Date(Date.UTC(y, m + 1, 0)).getUTCDate());
    next = `${String(y).padStart(4, '0')}-${String(m + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }
  return isLocalDate(next) ? next : null;
}

/** How many days before it is due a task without its own `showFrom` is shown, unless the space says otherwise. */
export const DEFAULT_SHOW_DAYS_BEFORE = 7;
/** The furthest ahead a space may look: past a year, "later" means nothing. */
export const MAX_SHOW_DAYS_BEFORE = 365;

/** A space's settings for its tasks. */
export const taskSettings = z.object({
  /**
   * How many days before its due date a task is shown, when it names no `showFrom` of its own.
   * It is also how far ahead Upcoming reaches: what is due further out waits in Later.
   */
  showDaysBefore: z.number().int().min(0).max(MAX_SHOW_DAYS_BEFORE),
});
export type TaskSettings = z.infer<typeof taskSettings>;
export const DEFAULT_TASK_SETTINGS: TaskSettings = { showDaysBefore: DEFAULT_SHOW_DAYS_BEFORE };

/** Where an open task stands on a list, in the order the list shows them. */
export const TASK_SECTIONS = ['overdue', 'today', 'upcoming', 'later', 'no-date'] as const;
export type TaskSection = (typeof TASK_SECTIONS)[number];

/** A task that is never held back in Later. */
export const SHOW_ALWAYS = 'always';
const LEAD = /^P(\d{1,3})([DW])$/;

/** Days a lead time (`P3D`, `P2W`) stands for; null for `always`, or for anything else. */
export function leadDays(showBefore: string): number | null {
  const m = LEAD.exec(showBefore);
  if (!m) return null;
  const days = Number(m[1]) * (m[2] === 'W' ? 7 : 1);
  return days <= MAX_SHOW_DAYS_BEFORE ? days : null;
}
/** A lead time of `days`, in weeks when it is whole weeks: `P2W`, `P3D`, `P0D`. */
export const leadOf = (days: number): string => (days > 0 && days % 7 === 0 ? `P${days / 7}W` : `P${days}D`);
const isLead = (value: string) => value === SHOW_ALWAYS || leadDays(value) !== null;

/** What decides when a task shows: its own day, its own lead time, or the space's. */
export interface ShowRule { due: string | null; showFrom?: string | null; showBefore?: string | null }

/**
 * The day a task is shown from: its own `showFrom`; else its own lead time, or the space's
 * `showDaysBefore`, before it is due. Null when it always shows: no date to wait for, or `always`.
 */
export function shownFrom(task: ShowRule, showDaysBefore: number): string | null {
  if (task.showFrom) return task.showFrom;
  if (!task.due || task.showBefore === SHOW_ALWAYS) return null;
  const own = task.showBefore ? leadDays(task.showBefore) : null;
  return addDays(task.due, -(own ?? showDaysBefore));
}

/**
 * The section an open task is in on `today` (a local date, the reader's): Overdue and Today by its
 * due date, whatever else it says; Later until the day it is shown from; then Upcoming when it has
 * a due date, and No date when it has none. A task shown early by its own `showFrom` is Upcoming
 * however far off it is due: someone asked to see it.
 */
export function taskSection(task: ShowRule, today: string, settings: TaskSettings = DEFAULT_TASK_SETTINGS): TaskSection {
  if (task.due !== null && task.due < today) return 'overdue';
  if (task.due === today) return 'today';
  const from = shownFrom(task, settings.showDaysBefore);
  if (from !== null && from > today) return 'later';
  return task.due === null ? 'no-date' : 'upcoming';
}

/**
 * The lead time the task after a repeating one keeps: its own, or, when it named a day to show
 * from, as many days before its due date as that day was. Null stays null: the space decides.
 */
export function nextShowBefore(task: { due: string; showFrom: string | null; showBefore: string | null }): string | null {
  return task.showFrom ? leadOf(Math.min(MAX_SHOW_DAYS_BEFORE, Math.max(0, daysBetween(task.showFrom, task.due)))) : task.showBefore;
}

/** Why a task's dates cannot stand together, or null when they can. */
export function taskDatesProblem(due: string | null, showFrom: string | null): string | null {
  return due !== null && showFrom !== null && showFrom > due ? 'a task is shown from a day on or before it is due' : null;
}

/**
 * Why an event's times are not a span, or null when they are. One rule for create and update,
 * so an update that changes only `end` is held to what a create would have been.
 */
export function eventTimesProblem(allDay: boolean, start: string, end: string): string | null {
  if (allDay) {
    if (!isLocalDate(start) || !isLocalDate(end)) return 'an all-day event starts and ends on dates (YYYY-MM-DD)';
    const days = daysBetween(start, end);
    if (days < 0) return 'an event cannot end before it starts';
    if (days + 1 > MAX_EVENT_DAYS) return `an event lasts at most ${MAX_EVENT_DAYS} days`;
    return null;
  }
  if (!isInstant(start) || !isInstant(end)) return 'a timed event starts and ends at UTC instants (…Z)';
  const ms = Date.parse(end) - Date.parse(start);
  if (ms <= 0) return 'an event must end after it starts';
  if (ms > MAX_EVENT_DAYS * DAY_MS) return `an event lasts at most ${MAX_EVENT_DAYS} days`;
  return null;
}

/** An IANA zone name as the browser reports it (`Europe/Madrid`, `UTC`). Checked for shape, not membership. */
export const timeZoneName = z.string().regex(/^[A-Za-z][A-Za-z0-9_+\-]*(?:\/[A-Za-z0-9_+\-]+){0,2}$/).max(64);

export const localDate = z.string().refine(isLocalDate, { message: 'a date, as YYYY-MM-DD' });

const title = z.string().trim().min(1).max(500);
const notes = z.string().max(10_000);
const location = z.string().trim().max(500);

const frequency = z.enum(TASK_FREQUENCIES);
const interval = z.number().int().min(1).max(MAX_RECURRENCE_INTERVAL);
export const taskRecurrence = z.object({ frequency, interval });
export type TaskRecurrence = z.infer<typeof taskRecurrence>;
/** As written by a caller: "every month" needs no interval. */
const recurrenceInput = z.object({ frequency, interval: interval.default(1) });

/** What a list holds: things to do, or things to buy. */
export const TASK_LIST_KINDS = ['tasks', 'shopping'] as const;
export type TaskListKind = (typeof TASK_LIST_KINDS)[number];

export const taskList = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(TASK_LIST_KINDS),
  /** The project it is the to-buy list of, or null for a list of the space's own. */
  projectId: z.string().nullable(),
  /** Open tasks (or items to buy) on it now. */
  openCount: z.number().int(),
  createdAt: z.string(), createdBy: z.string(),
  updatedAt: z.string(), updatedBy: z.string(),
  revision: z.number().int(),
});
export type TaskList = z.infer<typeof taskList>;

const listName = z.string().trim().min(1).max(100);
export const createTaskListInput = z.object({ name: listName, kind: z.enum(TASK_LIST_KINDS).default('tasks') });
export const updateTaskListInput = z.object({
  listId: z.string(), revision: z.number().int(), name: listName.optional(), kind: z.enum(TASK_LIST_KINDS).optional(),
});

/** A list of the space by id; null is the space's own list. */
const listRef = z.string().min(1).max(100).nullable();
/** A project of the space by id; null for none. */
const projectRef = z.string().min(1).max(100).nullable().describe('A project of the space (drive_list-projects); null for none');
/** Where to buy an item: a kind of shop, or one store of the space. */
const storeTypeRef = storeType.nullable().describe('What kind of shop sells it: groceries, diy, paint, electrical, garden, furniture, sport, pharmacy or other; null for not said. Left out on a shopping list, it is guessed from the title');
const storeRef = z.string().min(1).max(100).nullable().describe('Pin it to one store of the space (drive_list-stores): only that store shows it; null for any store of its type');

export const task = z.object({
  id: z.string(),
  title: z.string(),
  notes: z.string(),
  status: z.enum(TASK_STATUSES),
  due: z.string().nullable(),
  /** How it repeats, or null for a task done once. A repeating task always has a `due`. */
  recurrence: taskRecurrence.nullable(),
  /** The task that ticking this repeating one off added. */
  nextTaskId: z.string().nullable(),
  /** Who is expected to do it: a principal of this space, or null when it is anyone's. */
  assignee: z.string().nullable(),
  /** The list it is on, or null for the space's own. */
  listId: z.string().nullable(),
  /** The day it is shown from (JSCalendar `start`), or null to follow the space's `showDaysBefore`. */
  showFrom: z.string().nullable(),
  /** How long before it is due it shows (`P3D`, `P2W`, `always`), or null to follow the space's `showDaysBefore`. */
  showBefore: z.string().nullable(),
  /** The task this is a step of (JSCalendar `relatedTo` parent), or null for a task of its own. */
  parentId: z.string().nullable(),
  /** A step's place in its task's checklist; null for a task of its own. */
  position: z.number().int().nullable(),
  /** The project it belongs to, or null. */
  projectId: z.string().nullable(),
  /** A point in its project ("the deck is done") rather than work to do. */
  milestone: z.boolean(),
  /** What kind of shop sells it (`STORE_TYPES`), for an item to buy; null when not said. */
  storeType: z.string().nullable(),
  /** The one store it is to be bought at, outranking its type; null for any store of its type. */
  storeId: z.string().nullable(),
  createdAt: z.string(), createdBy: z.string(),
  updatedAt: z.string(), updatedBy: z.string(),
  completedAt: z.string().nullable(), completedBy: z.string().nullable(),
  /** Bumped on every change; an update names the one it read, so two edits cannot silently cross. */
  revision: z.number().int(),
});
export type Task = z.infer<typeof task>;

/** A changed task, with what the change did to the one after it in a repeat. */
export const updatedTask = task.extend({
  /** The next task, when this change ticked a repeating one off. */
  next: task.nullable(),
  /** The next task taken off again, when this change reopened one before anyone touched it. */
  withdrawnTaskId: z.string().nullable(),
});
export type UpdatedTask = z.infer<typeof updatedTask>;

export const calendarEvent = z.object({
  id: z.string(),
  title: z.string(),
  notes: z.string(),
  location: z.string(),
  allDay: z.boolean(),
  start: z.string(),
  end: z.string(),
  timeZone: z.string().nullable(),
  createdAt: z.string(), createdBy: z.string(),
  updatedAt: z.string(), updatedBy: z.string(),
  revision: z.number().int(),
});
export type CalendarEvent = z.infer<typeof calendarEvent>;

/** A principal of the space; null takes the task back from whoever had it. */
const assignee = z.string().min(1).max(100).nullable();

/** Hold a task back until a day: "pay the bill" shown from the 25th. Null follows the space's setting. */
const showFrom = localDate.nullable().describe('YYYY-MM-DD, for a one-off task: keep it in Later until this day (JSCalendar start). Outranks showBefore; null drops it');
/** How long before it is due a task shows: a lead time that every task of a repeat keeps. */
const showBefore = z.string().refine(isLead, { message: `a lead time as P<n>D or P<n>W (at most ${MAX_SHOW_DAYS_BEFORE} days), or "${SHOW_ALWAYS}"` }).nullable()
  .describe('How long before its due date the task shows, kept by every repeat: "P3D" = 3 days, "P2W" = 2 weeks, "P0D" = on the day, "always" = never held back in Later; null follows the space\'s showDaysBefore (7 days unless changed)');

export const createTaskInput = z.object({
  title, notes: notes.optional(), due: localDate.nullable().optional(), status: z.enum(TASK_STATUSES).optional(),
  showFrom: showFrom.optional(),
  showBefore: showBefore.optional(),
  recurrence: recurrenceInput.nullable().optional(),
  assignee: assignee.optional(),
  listId: listRef.optional(),
  /** Add it as the last step of this task: it goes on that task's list, and cannot repeat. */
  parentId: z.string().min(1).max(100).optional()
    .describe('Add this as a step of that task (the last of its checklist). A step is on its task\'s list, never repeats, and has no steps of its own'),
  projectId: projectRef.optional(),
  milestone: z.boolean().optional(),
  storeType: storeTypeRef.optional(),
  storeId: storeRef.optional(),
});
export const updateTaskInput = z.object({
  taskId: z.string(), revision: z.number().int(),
  title: title.optional(), notes: notes.optional(), due: localDate.nullable().optional(), status: z.enum(TASK_STATUSES).optional(),
  showFrom: showFrom.optional(),
  showBefore: showBefore.optional(),
  /**
   * Null stops the repeat; left out, it stays as it is. Ignored when reopening a task whose repeat
   * has moved on to a next one that was since changed or removed.
   */
  recurrence: recurrenceInput.nullable().optional(),
  assignee: assignee.optional(),
  /** Moves it to another list of the space; null to the space's own. */
  listId: listRef.optional(),
  projectId: projectRef.optional(),
  milestone: z.boolean().optional(),
  storeType: storeTypeRef.optional(),
  storeId: storeRef.optional(),
});

/** What a shopping list suggests buying again, and every item bought on it before. */
const knownItem = z.object({ key: z.string(), title: z.string(), times: z.number().int(), lastBoughtAt: z.string() });
export const listSuggestions = z.object({
  suggestions: z.array(knownItem.extend({ everyDays: z.number(), sinceDays: z.number() })),
  known: z.array(knownItem),
});
export type ListSuggestions = z.infer<typeof listSuggestions>;

const eventFields = {
  title, notes: notes.optional(), location: location.optional(),
  allDay: z.boolean(), start: z.string().max(40), end: z.string().max(40),
  timeZone: timeZoneName.nullable().optional(),
};
export const createEventInput = z.object(eventFields).superRefine((value, ctx) => {
  const problem = eventTimesProblem(value.allDay, value.start, value.end);
  if (problem) ctx.addIssue({ code: 'custom', path: ['end'], message: problem });
});
/** Times are checked against the row they land on: an update may move only one end. */
export const updateEventInput = z.object({
  eventId: z.string(), revision: z.number().int(),
  title: title.optional(), notes: notes.optional(), location: location.optional(),
  allDay: z.boolean().optional(), start: z.string().max(40).optional(), end: z.string().max(40).optional(),
  timeZone: timeZoneName.nullable().optional(),
});

/** A calendar read: local dates, `to` exclusive. */
export const calendarWindow = z.object({ from: localDate, to: localDate }).superRefine((value, ctx) => {
  const days = daysBetween(value.from, value.to);
  if (days <= 0) ctx.addIssue({ code: 'custom', path: ['to'], message: 'the window ends after it starts' });
  else if (days > MAX_CALENDAR_WINDOW_DAYS) ctx.addIssue({ code: 'custom', path: ['to'], message: `a window covers at most ${MAX_CALENDAR_WINDOW_DAYS} days` });
});
