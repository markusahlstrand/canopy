/**
 * This device's copy of each space's tasks and events, so the Tasks and Calendar views draw at
 * once and read the server behind what is already on screen.
 *
 * The server stays the truth. The copy is what the last reads said, with this tab's saved changes
 * folded in. Changes still on their way are patches drawn over it (`pending-writes.ts`) and are
 * never written here, so a change that is refused leaves nothing behind.
 *
 * It is held in memory, so a view mounts with it, and in IndexedDB, so a reload does too. It is
 * the login's: switching space keeps every space's copy, while signing out, a refused session or
 * another login removes all of it, and a space that refuses a read loses its own.
 */
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import {
  ApiError, currentSite, getTask, listAllTasks, listPeople, listTasks, readCalendar, readShopping, taskActivity,
  type CalendarEvent, type Project, type ShoppingRead, type Store, type Task, type TaskActivity, type TaskDetail, type TaskList, type TaskPerson, type TaskSettings,
} from './api';
import { onReset, onSettled } from './pending-writes';
import { landedSchedule, patchEvents, patchTasks, type SchedulePatch } from './schedule-writes';
import { addDays, addMonths, monthGrid, monthOf, today } from './schedule-dates';

/** Local dates, `to` exclusive. */
export interface DateRange { from: string; to: string }

export interface SavedSchedule {
  /** Who the reader is in the space. */
  me: string | null;
  canWrite: boolean;
  /** Every to-do list as last read together; null until it has been. */
  tasks: Task[] | null;
  /** The space's lists beside its own. */
  lists: TaskList[];
  /** How far ahead the space's list looks; null until read (a copy saved before there was a setting has none either). */
  settings?: TaskSettings | null;
  /** Lists read on their own, by id: a shopping list is in no other read. */
  onList: Record<string, Task[]>;
  /** A project's tasks and things to buy, by project id, as read for its page. */
  onProject: Record<string, Task[]>;
  /** The space's projects; null until read. */
  projects: Project[] | null;
  /** The space's stores; null until read. */
  stores: Store[] | null;
  /**
   * Every open thing to buy in the space, on every shopping list and project, as last read
   * together: what a store is sorted from, with or without a connection. Null until read.
   */
  toBuy: Task[] | null;
  events: CalendarEvent[];
  /** The tasks the calendar shows on their due dates. */
  due: Task[];
  /** The ranges the calendar has read: outside them, no events is not the same as nothing planned. */
  read: DateRange[];
  people: TaskPerson[] | null;
  /** "All spaces" could not read it last time, and nothing has read it since. */
  unread: boolean;
  /** The steps of the tasks read, done or not, for their checklists (`spec/task-work.ts`). */
  steps: Task[];
  /**
   * Every task's log as far as it has been read, oldest first, and where reading it goes on from:
   * folded per task (`foldActivity`), it is each task's log and links, offline too.
   */
  activity: TaskActivity[];
  activityCursor: string | null;
}

/** A space as "All spaces" listed it; `key` is where its copy is: who the reader is there. */
export interface SavedSpace { key: string; slug: string; name: string; icon?: string; color?: string }

export interface ScheduleCopy {
  spaces: ReadonlyMap<string, SavedSchedule>;
  /** The spaces "All spaces" listed last; null until it has. */
  all: readonly SavedSpace[] | null;
}

const SCOPE_KEY = 'canopy.tasks.scope';
export type TaskScope = 'here' | 'all';
export function storedTaskScope(): TaskScope {
  try { return localStorage.getItem(SCOPE_KEY) === 'all' ? 'all' : 'here'; } catch { return 'here'; }
}
export function storeTaskScope(scope: TaskScope): void {
  try { localStorage.setItem(SCOPE_KEY, scope); } catch { /* The choice holds for this visit. */ }
}

const EMPTY: ScheduleCopy = { spaces: new Map(), all: null };
let copy = EMPTY;
/** Counts the times the copy was dropped: a read begun before one has nothing to add after it. */
let generation = 0;
/** Counts the saves answered: a read begun before one may be older than the screen. */
let saves = 0;
let asks = 0;
/** The newest ask for each thing read, which alone may be kept. */
const asked = new Map<string, number>();
/** Spaces that refused, with the last ask made before each did: no answer to one of those brings it back. */
const refusedAt = new Map<string, number>();
const refusedSince = (key: string, ticket: number) => ticket <= (refusedAt.get(key) ?? 0);
const subscribers = new Set<() => void>();
const publish = (next: ScheduleCopy) => { copy = next; for (const notify of subscribers) notify(); };
/** Who the reader is at each address of this page; the hostname's own space is at ''. */
const readers = new Map<string, string>();

/** The space on screen is `principal`'s: said when a session starts and when the space changes. */
export function showScheduleOf(principal: string): void { readers.set(currentSite() ?? '', principal); }

/**
 * Where a space's copy is. A principal is one person in one space, so it names both, which the
 * address does not: the same space is reached with `?site=` and, if it is the hostname's own,
 * without. The address stands in only while nobody has said who is reading there.
 */
export const spaceKey = (slug: string | null = currentSite()): string =>
  readers.get(slug ?? '') ?? copy.all?.find(space => space.slug === slug)?.key ?? slug ?? '';
const subscribe = (notify: () => void) => { subscribers.add(notify); return () => { subscribers.delete(notify); }; };

export const savedSchedules = (): ScheduleCopy => copy;

/**
 * The space on screen and the session it is read in, taken when a write is sent: its answer is
 * kept in that space's copy, and in none once the session has ended or the copy was dropped.
 */
export interface WriteOrigin { key: string; generation: number; removals: number }
/** Counts the times a space's copy was removed because the space was deleted, for each key it is kept under. */
const removed = new Map<string, number>();
export const writeOrigin = (slug: string | null = currentSite()): WriteOrigin => {
  const key = spaceKey(slug);
  return { key, generation, removals: removed.get(key) ?? 0 };
};
/** Whether a write's answer may still be kept where it was sent from. */
export const stillHeld = (origin: WriteOrigin): boolean =>
  origin.generation === generation && origin.removals === (removed.get(origin.key) ?? 0);
/** Whether the space on screen is still the one a write was sent from, in the same session. */
export const stillShown = (origin: WriteOrigin): boolean => stillHeld(origin) && spaceKey() === origin.key;
export const useSchedule = (): ScheduleCopy => useSyncExternalStore(subscribe, savedSchedules);

// ---------------------------------------------------------------------------------------------
// IndexedDB

interface StoredSession { key: string; login: string; epoch: number; revoked: boolean }
interface ScheduleDb extends DBSchema {
  records: { key: string; value: { key: string; value: unknown } };
  session: { key: string; value: StoredSession };
}

const SESSION = 'current';
const ALL = 'all';
const SPACE = 'space:';
let dbPromise: Promise<IDBPDatabase<ScheduleDb>> | undefined;
const db = () => (dbPromise ??= openDB<ScheduleDb>('canopy.schedule', 1, {
  upgrade(database) {
    database.createObjectStore('records', { keyPath: 'key' });
    database.createObjectStore('session', { keyPath: 'key' });
  },
}).catch((error: unknown) => { dbPromise = undefined; throw error; }));

/** The stored session this tab writes under; null until opened, and the copy is memory only. */
let epoch: number | null = null;
let writing: Promise<void> = Promise.resolve();

/** One transaction for what changed together, refused if the session ended meanwhile. */
function persist(records: readonly (readonly [string, unknown])[]): void {
  const under = epoch;
  if (under === null || records.length === 0) return;
  writing = writing.then(async () => {
    const tx = (await db()).transaction(['records', 'session'], 'readwrite');
    const session = await tx.objectStore('session').get(SESSION);
    if (session && !session.revoked && session.epoch === under) {
      for (const [key, value] of records) {
        if (value === null) await tx.objectStore('records').delete(key);
        else await tx.objectStore('records').put({ key, value });
      }
    }
    await tx.done;
  }).catch(() => { /* A copy that cannot be stored is still on screen. */ });
}

/** For tests: wait until what has been saved is stored. */
export const scheduleStored = (): Promise<void> => writing;

/**
 * Take up the stored copy for `login`, dropping any other login's. `null` is a start without the
 * server, which may use what is stored only while nobody has signed out of it. Never rejects:
 * without IndexedDB the views still work, from memory.
 */
export async function openSchedule(login: string | null): Promise<void> {
  const from = generation;
  try {
    const tx = (await db()).transaction(['records', 'session'], 'readwrite');
    const session = await tx.objectStore('session').get(SESSION);
    const same = !!session && !session.revoked && (login === null || session.login === login);
    if (from !== generation || (login === null && !same)) { await tx.done; return; }
    const at = same ? session.epoch : (session?.epoch ?? 0) + 1;
    if (!same) {
      await tx.objectStore('records').clear();
      await tx.objectStore('session').put({ key: SESSION, login: login!, epoch: at, revoked: false });
    }
    const rows = await tx.objectStore('records').getAll();
    await tx.done;
    if (from !== generation) return;
    epoch = at;
    const stored = new Map(rows.filter(row => row.key.startsWith(SPACE))
      // Over a blank one, so a copy stored by an earlier build has every field.
      .map(row => [row.key.slice(SPACE.length), { ...blank, ...(row.value as SavedSchedule) }]));
    const all = (rows.find(row => row.key === ALL)?.value ?? null) as readonly SavedSpace[] | null;
    // Anything read while this was opening is newer than what was stored.
    publish(same ? { spaces: new Map([...stored, ...copy.spaces]), all: copy.all ?? all } : EMPTY);
  } catch {
    // Blocked or missing storage.
  }
}

/** Sign-out and a refused session: every space's tasks and events go, in memory at once. */
export async function clearSchedule(): Promise<void> {
  generation++;
  epoch = null;
  readers.clear();
  refusedAt.clear();
  publish(EMPTY);
  const tx = (await db()).transaction(['records', 'session'], 'readwrite');
  const session = await tx.objectStore('session').get(SESSION);
  await tx.objectStore('records').clear();
  await tx.objectStore('session').put({ key: SESSION, login: '', epoch: (session?.epoch ?? 0) + 1, revoked: true });
  await tx.done;
}

onReset(() => {
  generation++;
  epoch = null;
  asked.clear();
  refusedAt.clear();
  readers.clear();
  publish(EMPTY);
});

// ---------------------------------------------------------------------------------------------
// What a read or a save leaves behind

const blank: SavedSchedule = {
  me: null, canWrite: false, tasks: null, lists: [], settings: null, onList: {}, onProject: {}, projects: null, stores: null, toBuy: null,
  events: [], due: [], read: [], people: null, unread: false,
  steps: [], activity: [], activityCursor: null,
};
const saved = (key: string): SavedSchedule => copy.spaces.get(key) ?? blank;

/** Change several spaces, and the list of them, in one step. `null` removes a space's copy. */
function keep(changes: readonly (readonly [string, SavedSchedule | null])[], all?: readonly SavedSpace[]): void {
  const spaces = new Map(copy.spaces);
  for (const [key, value] of changes) {
    if (value) spaces.set(key, value);
    else spaces.delete(key);
  }
  publish({ spaces, all: all ?? copy.all });
  persist([
    ...changes.map(([key, value]) => [SPACE + key, value] as const),
    ...(all ? [[ALL, all] as const] : []),
  ]);
}

const finished = (task: Task) => task.status === 'completed' || task.status === 'cancelled';
const onCalendar = (task: Task) => task.due !== null && !finished(task);
/** Whether a read that names no list covers a task: every to-do list and no shopping list. */
export const toDo = (task: Task, lists: readonly TaskList[]): boolean =>
  !lists.some(list => list.id === task.listId && list.kind === 'shopping');
/** Whether a task is a thing to buy: on a shopping list. */
export const buying = (task: Task, lists: readonly TaskList[]): boolean =>
  lists.some(list => list.id === task.listId && list.kind === 'shopping');
const listStands = (listId: string | null, lists: readonly TaskList[]) => listId === null || lists.some(list => list.id === listId);
/** `rows` with what another read said of the same tasks, unless that is older than the row. */
function broughtUpToDate(rows: Task[], read: readonly Task[]): Task[] {
  const answered = new Map(read.map(task => [task.id, task]));
  return rows.map(row => {
    const answer = answered.get(row.id);
    return answer && answer.revision >= row.revision ? answer : row;
  });
}
/** Every list's own rows, changed or dropped (`null`) one list at a time. */
const eachList = (onList: SavedSchedule['onList'], change: (rows: Task[], listId: string) => Task[] | null): SavedSchedule['onList'] =>
  Object.fromEntries(Object.entries(onList).flatMap(([listId, rows]) => {
    const next = change(rows, listId);
    return next ? [[listId, next] as const] : [];
  }));
const within = (date: string, { from, to }: DateRange) => date >= from && date < to;
/** The scope's own rule for which events a range reads (`drive/calendar`). */
const overlaps = (event: CalendarEvent, { from, to }: DateRange) => (event.allDay
  ? event.start < to && event.end >= from
  : event.start < `${addDays(to, 1)}T00:00:00.000Z` && event.end > `${addDays(from, -1)}T00:00:00.000Z`);
const byStart = (a: CalendarEvent, b: CalendarEvent) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id);

function joined(ranges: readonly DateRange[], next: DateRange): DateRange[] {
  const out: DateRange[] = [];
  for (const range of [...ranges, next].sort((a, b) => a.from.localeCompare(b.from))) {
    const last = out.at(-1);
    if (last && range.from <= last.to) out[out.length - 1] = { from: last.from, to: range.to > last.to ? range.to : last.to };
    else out.push(range);
  }
  return out;
}

/** Whether the calendar has read every day of `range` here. */
export const hasRead = (schedule: SavedSchedule | undefined, { from, to }: DateRange): boolean =>
  schedule?.read.some(range => range.from <= from && range.to >= to) ?? false;

/** One list of a space as saved: read on its own, or picked out of every to-do list. Null when neither. */
export function tasksOn(schedule: SavedSchedule, listId: string): Task[] | null {
  const toDo = schedule.lists.some(list => list.id === listId && list.kind === 'tasks');
  return schedule.onList[listId] ?? (toDo ? schedule.tasks?.filter(task => task.listId === listId) ?? null : null);
}

/**
 * The steps saved, with what a read said of the steps of the tasks it read: those tasks' steps are
 * the read's now, every other task keeps the ones saved for it.
 */
function withSteps(before: readonly Task[], read: readonly Task[], steps: readonly Task[] | undefined): Task[] {
  if (!steps) return [...before];
  const parents = parentsIn(read);
  return [...before.filter(step => step.parentId === null || !parents.has(step.parentId)), ...steps];
}

/** The tasks of a read that may have steps. */
const parentsIn = (read: readonly Task[]) => new Set(read.filter(task => task.parentId === null).map(task => task.id));

/**
 * A read that says every step of the tasks it read also says which are gone: a step of one of those
 * tasks that it no longer has leaves every saved row, or another read's copy would bring it back to
 * the checklist. The steps of tasks outside the read stay as they were.
 */
function withoutGoneSteps(copy: SavedSchedule, parents: ReadonlySet<string>, kept: ReadonlySet<string>): SavedSchedule {
  const gone = (task: Task) => task.parentId !== null && parents.has(task.parentId) && !kept.has(task.id);
  const drop = (rows: Task[]) => (rows.some(gone) ? rows.filter(task => !gone(task)) : rows);
  return {
    ...copy,
    tasks: copy.tasks && drop(copy.tasks),
    due: drop(copy.due),
    toBuy: copy.toBuy && drop(copy.toBuy),
    onList: eachList(copy.onList, drop),
    onProject: Object.fromEntries(Object.entries(copy.onProject).map(([id, rows]) => [id, drop(rows)])),
  };
}

function withTasks(
  before: SavedSchedule, answer: { tasks: Task[]; steps?: Task[]; lists?: TaskList[]; settings?: TaskSettings; canWrite: boolean; me: string }, show: 'open' | 'all',
  listId?: string, projectId?: string,
): SavedSchedule {
  const next = readTasks(before, answer, show, listId, projectId);
  if (!answer.steps) return next;
  return withoutGoneSteps(next, parentsIn(answer.tasks), new Set([...answer.steps, ...answer.tasks].map(task => task.id)));
}

function readTasks(
  before: SavedSchedule, answer: { tasks: Task[]; steps?: Task[]; lists?: TaskList[]; settings?: TaskSettings; canWrite: boolean; me: string }, show: 'open' | 'all',
  listId?: string, projectId?: string,
): SavedSchedule {
  const listed = new Set(answer.tasks.map(t => t.id));
  const lists = answer.lists ?? [];
  const old = projectId ? before.onProject[projectId] : listId ? tasksOn(before, listId) : before.tasks?.filter(t => toDo(t, lists) && listStands(t.listId, lists));
  // A read of the open tasks says nothing about the finished ones: the saved ones stay.
  const done = show === 'open' ? (old ?? []).filter(t => finished(t) && !listed.has(t.id)) : [];
  const rows = [...answer.tasks, ...done];
  const next = {
    ...before, me: answer.me ?? null, canWrite: answer.canWrite, lists, settings: answer.settings ?? before.settings ?? null, unread: false,
    steps: withSteps(before.steps, answer.tasks, answer.steps),
  };
  // A project's read says everything about its rows and nothing about the rest, beyond bringing those up to date.
  if (projectId) {
    return {
      ...next,
      onProject: { ...before.onProject, [projectId]: rows },
      tasks: before.tasks && broughtUpToDate(before.tasks, answer.tasks).filter(t => toDo(t, lists)),
      onList: eachList(before.onList, (kept, id) => (listStands(id, lists) ? broughtUpToDate(kept, answer.tasks) : null)),
      toBuy: before.toBuy && broughtUpToDate(before.toBuy, answer.tasks),
      due: [...before.due.filter(t => t.projectId !== projectId && !listed.has(t.id)), ...answer.tasks.filter(onCalendar)],
    };
  }
  // One list read on its own says nothing about the others, beyond which of them there are.
  if (listId) {
    return {
      ...next,
      onList: { ...eachList(before.onList, (kept, id) => (listStands(id, lists) ? kept : null)), [listId]: rows },
      tasks: before.tasks && broughtUpToDate(before.tasks, answer.tasks).filter(t => toDo(t, lists)),
      // Every open task on this list was just read, so these are all the dates the calendar has from it.
      due: [...before.due.filter(t => t.listId !== listId && !listed.has(t.id)), ...answer.tasks.filter(onCalendar)],
    };
  }
  return {
    ...next,
    // A to-do list is picked out of this read from now on; a shopping list is not in it.
    onList: eachList(before.onList, (kept, id) => (lists.some(l => l.id === id && l.kind === 'shopping') ? kept : null)),
    tasks: rows,
    // Every open to-do was just read; the dates on shopping lists are not in this answer and stay.
    due: [...answer.tasks.filter(onCalendar), ...before.due.filter(t => !toDo(t, lists) && !listed.has(t.id))],
  };
}

function withCalendar(
  before: SavedSchedule, answer: { events: CalendarEvent[]; tasks: Task[]; canWrite: boolean; me?: string }, range: DateRange,
): SavedSchedule {
  const events = new Set(answer.events.map(e => e.id));
  // The newest this copy knows of each task: an answer may have been asked for before a row here was.
  const newest = new Map(answer.tasks.map(task => [task.id, task]));
  for (const row of [before.due, before.tasks ?? [], ...Object.values(before.onList)].flat()) {
    const found = newest.get(row.id);
    if (found && row.revision > found.revision) newest.set(row.id, row);
  }
  const tasks = [...newest.values()];
  return {
    ...before, me: answer.me ?? before.me, canWrite: answer.canWrite, unread: false,
    // The calendar reads only some tasks: it brings those rows up to date and says nothing of the rest.
    tasks: before.tasks && broughtUpToDate(before.tasks, tasks),
    onList: eachList(before.onList, rows => broughtUpToDate(rows, tasks)),
    // Inside the range the answer is everything: a saved row it does not name is gone or moved.
    events: [...before.events.filter(e => !events.has(e.id) && !overlaps(e, range)), ...answer.events].sort(byStart),
    due: [...before.due.filter(t => !newest.has(t.id) && !(t.due !== null && within(t.due, range))), ...tasks.filter(onCalendar)],
    read: joined(before.read, range),
  };
}

/** One saved change folded into a space's copy, or null when it is not about anything there. */
function withSaved(before: SavedSchedule, patch: SchedulePatch, home: boolean): SavedSchedule | null {
  const hasTask = (id: string) => [before.tasks ?? [], before.due, before.steps, before.toBuy ?? [], ...Object.values(before.onList), ...Object.values(before.onProject)]
    .some(rows => rows.some(t => t.id === id));
  const hasEvent = (id: string) => before.events.some(e => e.id === id);
  if (patch.kind === 'event-add') return home ? { ...before, events: patchEvents(before.events, [patch], patch.space).sort(byStart) } : null;
  if (patch.kind === 'event-change' || patch.kind === 'event-remove') {
    return hasEvent(patch.id) ? { ...before, events: patchEvents(before.events, [patch]).sort(byStart) } : null;
  }
  // A saved change carries the whole task: one this copy no longer holds (bought, then unticked in
  // the store) comes back into the space whose list it is on, and into no other.
  const landed = patch.kind === 'task-change' && (patch.change as Partial<Task>).id === patch.id ? patch.change as Partial<Task> : null;
  const returning = !!landed?.listId && before.lists.some(list => list.id === landed.listId);
  if (patch.kind === 'task-add' ? !home : !hasTask(patch.kind === 'task-follow' ? patch.after : patch.id) && !returning) return null;
  // The task as it now is, when the change leaves one.
  const arrived = patch.kind === 'task-add' || patch.kind === 'task-follow' ? patch.task
    : patch.kind === 'task-change' ? patch.change as Task : null;
  // A task removed takes its steps with it, out of every row that lists one.
  const orphaned = (task: Task) => patch.kind === 'task-remove' && task.parentId === patch.id;
  /** The change made to rows that hold the tasks `belongs` says: a move or a new date takes one out, or brings it. */
  const fold = (rows: Task[], belongs: (task: Task) => boolean) => {
    const next = patchTasks(rows, [patch], patch.kind === 'task-add' ? patch.space : undefined).filter(task => belongs(task) && !orphaned(task));
    return arrived?.id && belongs(arrived) && !next.some(t => t.id === arrived.id) ? [...next, arrived] : next;
  };
  return {
    ...before,
    tasks: before.tasks && fold(before.tasks, t => toDo(t, before.lists)),
    onList: eachList(before.onList, (rows, listId) => fold(rows, t => t.listId === listId)),
    onProject: Object.fromEntries(Object.entries(before.onProject).map(([id, rows]) => [id, fold(rows, t => t.projectId === id)])),
    // Bought is no longer to buy: a store's list loses it once the tick is saved.
    toBuy: before.toBuy && fold(before.toBuy, t => !finished(t) && buying(t, before.lists)),
    due: fold(before.due, onCalendar),
    steps: fold(before.steps, t => t.parentId !== null),
  };
}

// Registered as the module loads, so the copy has the answer before any view hears of it.
onSettled('schedule', (write, outcome) => {
  saves++;
  if (!outcome.ok) return;
  for (const patch of landedSchedule(write.patch as SchedulePatch, outcome.value)) {
    // A new row goes to the space it was sent to; every other change finds its row by id.
    const home = spaceKey((patch.kind === 'task-add' || patch.kind === 'event-add') && patch.space ? patch.space : write.site);
    keep([...copy.spaces].flatMap(([key, before]) => {
      const after = withSaved(before, patch, key === home);
      return after ? [[key, after] as const] : [];
    }));
  }
});

// ---------------------------------------------------------------------------------------------
// Lists are changed directly rather than queued, so the server's answer is folded in as it comes.

const byName = (a: TaskList, b: TaskList) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id);
const withList = (before: SavedSchedule, list: TaskList) => [...before.lists.filter(l => l.id !== list.id), list].sort(byName);

/** A list just made, which holds nothing yet. */
export function listCreated(key: string, list: TaskList): void {
  saves++;
  const before = saved(key);
  keep([[key, { ...before, lists: withList(before, list), onList: { ...before.onList, [list.id]: [] } }]]);
}

/** A list renamed or given another kind. */
/** The space's task settings as saved: Later and Upcoming follow at once. */
export function settingsChanged(key: string, settings: TaskSettings): void {
  saves++;
  keep([[key, { ...saved(key), settings }]]);
}

export function listChanged(key: string, list: TaskList): void {
  saves++;
  const before = saved(key), lists = withList(before, list), rows = tasksOn(before, list.id);
  const joins = list.kind === 'tasks' && before.lists.some(l => l.id === list.id && l.kind === 'shopping');
  const toDos = before.tasks?.filter(t => toDo(t, lists)) ?? null;
  const known = new Set(toDos?.map(t => t.id));
  keep([[key, {
    ...before, lists,
    // What it holds stays with it, and is among the to-dos exactly while it is a to-do list.
    onList: rows ? { ...before.onList, [list.id]: rows } : before.onList,
    tasks: toDos && joins ? [...toDos, ...(rows ?? []).filter(t => !known.has(t.id))] : toDos,
  }]]);
}

/** A list removed, with everything on it. */
export function listRemoved(key: string, listId: string): void {
  saves++;
  const before = saved(key), elsewhere = (task: Task) => task.listId !== listId;
  keep([[key, {
    ...before,
    lists: before.lists.filter(l => l.id !== listId),
    onList: eachList(before.onList, (rows, id) => (id === listId ? null : rows)),
    tasks: before.tasks && before.tasks.filter(elsewhere),
    toBuy: before.toBuy && before.toBuy.filter(elsewhere),
    due: before.due.filter(elsewhere),
  }]]);
}

/** A project made, changed or read on its own: in the space's projects, where it stands among them. */
export function projectChanged(origin: WriteOrigin, project: Project): void {
  if (!stillHeld(origin)) return;
  const { key } = origin;
  saves++;
  const before = saved(key);
  keep([[key, { ...before, projects: [...(before.projects ?? []).filter(p => p.id !== project.id), project] }]]);
}

/** A project removed: its tasks stay without it, and its list stays as a list of the space's own. */
export function projectRemoved(origin: WriteOrigin | string, projectId: string): void {
  if (typeof origin !== 'string' && !stillHeld(origin)) return;
  const key = typeof origin === 'string' ? origin : origin.key;
  saves++;
  const before = saved(key);
  const unlinked = (rows: Task[]) => rows.map(t => (t.projectId === projectId ? { ...t, projectId: null, milestone: false } : t));
  const { [projectId]: _gone, ...onProject } = before.onProject;
  keep([[key, {
    ...before,
    projects: before.projects && before.projects.filter(p => p.id !== projectId),
    lists: before.lists.map(l => (l.projectId === projectId ? { ...l, projectId: null } : l)),
    onProject,
    tasks: before.tasks && unlinked(before.tasks),
    onList: eachList(before.onList, unlinked),
    toBuy: before.toBuy && unlinked(before.toBuy),
    due: unlinked(before.due),
  }]]);
}

/** The space's stores as changed here. */
export function storesChanged(origin: WriteOrigin, stores: Store[]): void {
  if (!stillHeld(origin)) return;
  saves++;
  keep([[origin.key, { ...saved(origin.key), stores }]]);
}

/**
 * A store removed: what was to be bought only there is unpinned, as the server does (a new
 * revision, its kind of store kept), so it shows in every store of that kind instead of none.
 */
export function storeRemoved(origin: WriteOrigin, storeId: string): void {
  if (!stillHeld(origin)) return;
  saves++;
  const before = saved(origin.key);
  const unpinned = (rows: Task[]) => rows.map(t => (t.storeId === storeId ? { ...t, storeId: null, revision: t.revision + 1 } : t));
  keep([[origin.key, {
    ...before,
    stores: before.stores && before.stores.filter(s => s.id !== storeId),
    tasks: before.tasks && unpinned(before.tasks),
    onList: eachList(before.onList, unpinned),
    onProject: Object.fromEntries(Object.entries(before.onProject).map(([id, rows]) => [id, unpinned(rows)])),
    toBuy: before.toBuy && unpinned(before.toBuy),
    due: unpinned(before.due),
  }]]);
}

// ---------------------------------------------------------------------------------------------
// Reading

/** The server did not answer, as opposed to answering no. */
export const unreachable = (error: unknown): boolean =>
  error instanceof TypeError || (error instanceof ApiError && error.status >= 500);

/** The space refused the login: its copy goes, and what was asked for before this stays out. */
function forgetSpace(key: string): void {
  refusedAt.set(key, asks);
  keep([[key, null]]);
}

/**
 * One space was deleted: its tasks and events go, from memory and from storage, which is written
 * here directly because a page need not have opened the copy (v2 never does).
 */
export async function forgetScheduleSpace(slug: string, principal?: string): Promise<void> {
  const keys = new Set([principal, readers.get(slug), copy.all?.find(space => space.slug === slug)?.key, slug]);
  const others = copy.all?.filter(space => space.slug !== slug);
  for (const key of keys) if (key) { refusedAt.set(key, asks); removed.set(key, (removed.get(key) ?? 0) + 1); }
  keep([...keys].flatMap(key => (key ? [[key, null] as const] : [])), others);
  readers.delete(slug);
  await writing;
  const tx = (await db()).transaction('records', 'readwrite');
  const all = ((await tx.store.get(ALL))?.value ?? null) as readonly SavedSpace[] | null;
  keys.add(all?.find(space => space.slug === slug)?.key);
  for (const key of keys) if (key) await tx.store.delete(SPACE + key);
  if (all) await tx.store.put({ key: ALL, value: all.filter(space => space.slug !== slug) });
  await tx.done;
}

/**
 * Ask the server and keep the answer, unless a newer ask for the same thing has been made or the
 * copy was dropped meanwhile. A save answered while this was on its way makes the answer too old
 * to keep, so it is asked again. `refuse` hears a 403 or 404, to remove what was saved, under the
 * same condition: an older ask has nothing to say about what a newer one brought.
 */
async function read<T>(
  what: string, refuse: ((status: number) => void) | null, load: () => Promise<T>, fold: (answer: T, ticket: number) => void,
): Promise<{ answer: T; kept: boolean; superseded: boolean }> {
  const ticket = ++asks;
  asked.set(what, ticket);
  const from = generation;
  const current = () => from === generation && asked.get(what) === ticket;
  for (let attempt = 0; ; attempt++) {
    const before = saves;
    let answer: T;
    try {
      answer = await load();
    } catch (error) {
      const refused = error instanceof ApiError && (error.status === 403 || error.status === 404);
      if (refused && current()) refuse?.(error.status);
      throw error;
    }
    if (!current()) return { answer, kept: false, superseded: true };
    if (before === saves) { fold(answer, ticket); return { answer, kept: true, superseded: false }; }
    if (attempt === 2) return { answer, kept: false, superseded: false };
  }
}

/** How many pages of the log one catch-up reads at most; the next one goes on from there. */
const ACTIVITY_PAGES = 20;

/**
 * Catch up with the task logs of a space: what came after the last entry this device has, so every
 * task's log and links read offline too. `slug` is the space, the one on screen unless said.
 */
export async function refreshActivity(slug: string | null = currentSite()): Promise<void> {
  const key = spaceKey(slug);
  // Only a space that turned the reader away is forgotten: a 404 here says nothing of its tasks.
  await read(`activity:${key}`, status => { if (status === 403) forgetSpace(key); }, async () => {
    const entries: TaskActivity[] = [];
    let cursor = saved(key).activityCursor;
    for (let page = 0; page < ACTIVITY_PAGES; page++) {
      const answer = await taskActivity(cursor, slug);
      entries.push(...answer.entries);
      cursor = answer.cursor;
      if (!answer.hasMore) break;
    }
    return { entries, cursor, from: saved(key).activityCursor };
  }, (answer, ticket) => {
    const before = saved(key);
    // Another catch-up got there first: this one starts from where that one began, so it adds nothing new.
    if (refusedSince(key, ticket) || before.activityCursor !== answer.from) return;
    const known = new Set(before.activity.map(entry => entry.id));
    keep([[key, { ...before, activity: [...before.activity, ...answer.entries.filter(entry => !known.has(entry.id))], activityCursor: answer.cursor }]]);
  });
}

/**
 * Every step a task has now, said by the server: they replace the ones saved for it, and a step
 * of it that is no longer among them leaves every saved row.
 */
function withStepsOf(before: SavedSchedule, parentId: string, steps: readonly Task[]): SavedSchedule {
  const next = { ...before, steps: [...before.steps.filter(step => step.parentId !== parentId), ...steps] };
  return withoutGoneSteps(next, new Set([parentId]), new Set(steps.map(step => step.id)));
}

/**
 * A task with its steps, links and log, from the server. The steps of a task (not of a step) are
 * kept in the copy of the space it was asked in, unless a save was answered meanwhile.
 */
export async function readTask(taskId: string, slug: string | null = currentSite()): Promise<TaskDetail> {
  const key = spaceKey(slug);
  const { answer } = await read(`task:${key}:${taskId}`, null, () => getTask(taskId, slug), (answer, ticket) => {
    if (refusedSince(key, ticket) || answer.task.parentId !== null) return;
    keep([[key, withStepsOf(saved(key), taskId, answer.steps)]]);
  });
  return answer;
}

/** A task's steps as the server put them in order, kept where the reorder was sent from. */
export function stepsReordered(origin: WriteOrigin, parentId: string, steps: readonly Task[]): void {
  saves++;
  if (!stillHeld(origin)) return;
  const before = saved(origin.key), next = withStepsOf(before, parentId, steps);
  keep([[origin.key, { ...next, tasks: next.tasks && broughtUpToDate(next.tasks, steps) }]]);
}

/** An entry this tab just wrote, shown before the next catch-up reads it, where it was written. */
export function activityWritten(origin: WriteOrigin, entry: TaskActivity): void {
  if (!stillHeld(origin)) return;
  const before = saved(origin.key);
  if (before.activity.some(e => e.id === entry.id)) return;
  keep([[origin.key, { ...before, activity: [...before.activity, entry] }]]);
}

/** The people of the space on screen, or null when they could not be read. */
export async function readPeople(): Promise<TaskPerson[] | null> {
  const site = currentSite(), key = spaceKey(site), from = generation, ticket = ++asks;
  try {
    const people = (await listPeople(site)).people ?? [];
    if (from === generation && !refusedSince(key, ticket)) keep([[key, { ...saved(key), people }]]);
    return people;
  } catch {
    return null;
  }
}

/**
 * The tasks of the space on screen: every to-do list, or `listId` alone. The space's people are
 * read apart (`readPeople`), so the rows never wait for them.
 */
export async function refreshTasks(show: 'open' | 'all', listId?: string, projectId?: string): Promise<void> {
  const site = currentSite(), key = spaceKey(site);
  // A list or project that is not found takes only itself: the rest of the space has not refused anything.
  const refuse = (status: number) => (status === 404 && projectId ? projectRemoved(key, projectId)
    : listId && status === 404 ? listRemoved(key, listId) : forgetSpace(key));
  await read(`tasks:${key}:${listId ?? ''}:${projectId ?? ''}`, refuse, () => listTasks(show, listId, site, projectId), (answer, ticket) => {
    if (!refusedSince(key, ticket)) keep([[key, withTasks(saved(key), answer, show, listId, projectId)]]);
  });
}

/** How many times a read of everything to buy starts over because the stores, lists or projects changed under it. */
const SHOPPING_RESTARTS = 3;

/** What says where an item is bought and whose it is: when it changes between pages, the pages read so far may be sorted wrongly. */
const catalogueOf = (answer: Pick<ShoppingRead, 'lists' | 'projects' | 'stores'>): string =>
  [answer.stores, answer.lists, answer.projects].map(rows => rows.map(r => `${r.id}:${r.revision}`).sort().join(',')).join('|');

/**
 * How a read of everything to buy ended: `kept` in the copy, `superseded` by a newer ask for it
 * (which keeps its own answer), or `stale`: saves kept landing while it was read, so nothing was
 * kept and it is worth asking again.
 */
export type ShoppingOutcome = 'kept' | 'superseded' | 'stale';

/** How soon a read that kept nothing, because saves landed while it was on its way, is asked again. */
export const READ_AGAIN_MS = 2_000;

/**
 * Every open thing to buy in the space on screen, with its lists, projects and stores: what the
 * store view and the projects are drawn from, saved so a shop without a signal still shows them.
 */
export async function refreshShopping(): Promise<ShoppingOutcome> {
  const site = currentSite(), key = spaceKey(site);
  // Only a refusal of the space takes its copy: a server without this read (404) says nothing about the rest.
  const refuse = (status: number) => { if (status === 403) forgetSpace(key); };
  const page = async (after: string | null) => {
    const answer = await readShopping(site, after);
    if (!Array.isArray(answer?.items) || !Array.isArray(answer.lists) || !Array.isArray(answer.projects) || !Array.isArray(answer.stores)) {
      throw new Error('The server answered the shopping read with something else.');
    }
    return answer;
  };
  // Every page, so a store is sorted from everything there is to buy, and none is kept as all of it
  // while there is more. Pages read while a store, list or project changed are read again from the start.
  const load = async () => {
    for (let restarts = 0; ; restarts++) {
      let answer = await page(null);
      const catalogue = catalogueOf(answer), items = [...answer.items], seen = new Set<string>();
      let moved = false;
      while (answer.next) {
        if (seen.has(answer.next)) throw new Error('The shopping read went round in a circle.');
        seen.add(answer.next);
        answer = await page(answer.next);
        if (catalogueOf(answer) !== catalogue) { moved = true; break; }
        items.push(...answer.items);
      }
      if (!moved) return { ...answer, items };
      if (restarts === SHOPPING_RESTARTS) throw new Error('The stores and lists kept changing while what to buy was read.');
    }
  };
  const { kept, superseded } = await read(`shopping:${key}`, refuse, load, (answer, ticket) => {
    if (refusedSince(key, ticket)) return;
    const before = saved(key);
    keep([[key, {
      ...before, me: answer.me, canWrite: answer.canWrite, lists: answer.lists, projects: answer.projects, stores: answer.stores,
      toBuy: answer.items, unread: false,
      // The items it read are the newest there are; the rest of the copy is brought up to them.
      tasks: before.tasks && broughtUpToDate(before.tasks, answer.items),
      onList: eachList(before.onList, (rows, id) => (listStands(id, answer.lists) ? broughtUpToDate(rows, answer.items) : null)),
      onProject: Object.fromEntries(Object.entries(before.onProject).filter(([id]) => answer.projects.some(p => p.id === id))
        .map(([id, rows]) => [id, broughtUpToDate(rows, answer.items)])),
    }]]);
  });
  return kept ? 'kept' : superseded ? 'superseded' : 'stale';
}

/** The to-do list of every space the login can enter. `kept` says whether this answer is what is saved now. */
export async function refreshAllTasks(show: 'open' | 'all'): Promise<{ unavailable: string[]; kept: boolean }> {
  const site = currentSite();
  const { answer, kept } = await read('all-tasks', null, () => listAllTasks(show, site), (answer, ticket) => {
    const spaces = answer.spaces.filter(space => !refusedSince(space.me, ticket));
    const listed = spaces.map(space => ({ key: space.me, slug: space.slug, name: space.name, icon: space.icon, color: space.color }));
    const current = spaces.find(space => space.current);
    if (current) readers.set(site ?? '', current.me);
    const slugs = new Set(listed.map(s => s.slug)), missing = new Set(answer.unavailable);
    // A space that could not be read keeps its copy, marked; one no longer listed at all loses it.
    const absent = (copy.all ?? []).filter(s => !slugs.has(s.slug));
    const unread = absent.filter(s => missing.has(s.name));
    const gone = absent.filter(s => !missing.has(s.name));
    for (const space of gone) refusedAt.set(space.key, asks);
    keep([
      ...gone.map(s => [s.key, null] as const),
      ...unread.flatMap(s => {
        const before = copy.spaces.get(s.key);
        return before ? [[s.key, { ...before, unread: true }] as const] : [];
      }),
      // People who could not be read come back as none; the saved ones are better than that.
      ...spaces.map(space => {
        const next = withTasks(saved(space.me), space, show);
        return [space.me, { ...next, people: space.people.length ? space.people : next.people }] as const;
      }),
    ], [...listed, ...unread]);
  });
  return { unavailable: answer.unavailable, kept };
}

/** The events, and the tasks due, of the space on screen in `range`. */
export async function refreshCalendar(range: DateRange): Promise<void> {
  const site = currentSite(), key = spaceKey(site);
  await read(`calendar:${key}:${range.from}`, () => forgetSpace(key), () => readCalendar(range.from, range.to, site), (answer, ticket) => {
    if (!refusedSince(key, ticket)) keep([[key, withCalendar(saved(key), answer, range)]]);
  });
}

/**
 * The month before `month` through the month after, as one read: from the first day the earlier
 * grid shows, as far as three months need and within what one read may cover.
 */
export function monthsAround(month: string): DateRange {
  const from = monthGrid(addMonths(month, -1))[0]!;
  return { from, to: addDays(from, 98) };
}

/** Shopping lists are in no other read, so each is read ahead on its own: this many at most. */
const PREFETCH_LISTS = 10;

async function prefetchTasks(): Promise<void> {
  await Promise.allSettled([refreshTasks('all'), refreshShopping()]);
  await refreshActivity().catch(() => { /* The logs come with the next read. */ });
  // A project's list is read with its project, and its items with everything to buy.
  const shopping = saved(spaceKey()).lists.filter(list => list.kind === 'shopping' && !list.projectId).slice(0, PREFETCH_LISTS);
  await Promise.allSettled(shopping.map(list => refreshTasks('all', list.id)));
}

/** Read what the views open on before anyone asks for it. */
export async function prefetchSchedule(): Promise<void> {
  await Promise.allSettled([
    readPeople(),
    prefetchTasks(),
    refreshCalendar(monthsAround(monthOf(today()))),
    // Every space costs a read per space, so only for someone who looks at them together.
    ...(storedTaskScope() === 'all' ? [refreshAllTasks('all')] : []),
  ]);
}

/** How soon after a prefetch a returning tab is worth another. */
const PREFETCH_GAP_MS = 60_000;
/** How often a view asks again while the server is not answering. */
const RETRY_MS = 30_000;

/** Keep the copy ready for `session` (null when signed out): now, and when the tab or the connection returns. */
export function useSchedulePrefetch(session: string | null): void {
  useEffect(() => {
    if (session === null) return;
    let last = 0;
    const ahead = () => {
      if (document.visibilityState === 'hidden' || Date.now() - last < PREFETCH_GAP_MS) return;
      last = Date.now();
      void prefetchSchedule();
    };
    const back = () => { last = 0; ahead(); };
    ahead();
    window.addEventListener('online', back);
    document.addEventListener('visibilitychange', ahead);
    return () => {
      window.removeEventListener('online', back);
      document.removeEventListener('visibilitychange', ahead);
    };
  }, [session]);
}

/**
 * Ask again when what a view shows may be old: the tab or the connection came back, and every
 * half minute while the server is not answering.
 */
export function useRevalidation(reload: () => unknown, offline: boolean): void {
  const latest = useRef(reload);
  useLayoutEffect(() => { latest.current = reload; });
  useEffect(() => {
    const again = () => { if (document.visibilityState !== 'hidden') void latest.current(); };
    // Going offline is worth asking too: the answer is what says the screen is a saved copy.
    window.addEventListener('online', again);
    window.addEventListener('offline', again);
    document.addEventListener('visibilitychange', again);
    return () => {
      window.removeEventListener('online', again);
      window.removeEventListener('offline', again);
      document.removeEventListener('visibilitychange', again);
    };
  }, []);
  useEffect(() => {
    if (!offline) return;
    const timer = setInterval(() => { void latest.current(); }, RETRY_MS);
    return () => clearInterval(timer);
  }, [offline]);
}
