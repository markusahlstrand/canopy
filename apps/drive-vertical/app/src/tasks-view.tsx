/**
 * The space's to-do list (`drive/list-tasks` and friends in `@canopy/scope-drive`).
 *
 * One list per space, shared like the space: whoever reads the space reads it, and an editor
 * adds, ticks off and changes tasks. Every change shows at once and is saved behind; if someone
 * else changed the task meanwhile the scope refuses (409), the change is undone and the list read
 * again, so two people never silently overwrite each other.
 *
 * A task can repeat. The scope adds the next one when it is ticked off and sends it back with
 * the answer, so it appears in the list as soon as the tick is saved.
 *
 * A task can be assigned to one person of its space. Someone in several spaces can read them all
 * here at once, each space under its own name: a task still lives in one space, a new one asks
 * which, and who it can go to is that space's people (a person is someone else in each space).
 *
 * A space can keep more lists than its own, and shopping lists. "All tasks" reads every to-do
 * list; a shopping list is read on its own, ticks off what was bought, and suggests what is about
 * time to buy again (`shopping-list.tsx`).
 *
 * A to-do list reads in sections — Overdue, Today, Upcoming, Later, No date (`task-sections.tsx`)
 * — and what is not due to be seen yet waits folded away in Later. A search opens it; the board
 * leaves it out of To do until asked.
 *
 * The same view is a project's Tasks and To buy (`project`): its to-dos on whichever list they
 * are, or the things it needs bought, as a shopping list. A task can say which project it is for,
 * and a thing to buy what kind of shop sells it, or the one store it is to be bought at.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DetailedHTMLProps, type HTMLAttributes, type KeyboardEvent, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import '@substrat-run/elements/kanban';
import type { SubKanban } from '@substrat-run/elements/kanban';
import {
  Button, Checkbox, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Icon, Input, PersonAvatar, cn,
} from '@canopy/ui';
import {
  ApiError, createTaskList, currentSite, deleteTaskList, updateTaskList, updateTaskSettings,
  type EventInput, type NewTask, type Project, type Site, type Store, type StoreType, type Task, type TaskChange, type TaskFrequency, type TaskStatus,
  type TaskList as ListInfo, type TaskListKind, type TaskPerson, type TaskSettings,
} from './api';
import { DEFAULT_SHOW_DAYS_BEFORE, leadDays, leadOf, MAX_SHOW_DAYS_BEFORE, SHOW_ALWAYS, STORE_TYPE_NAMES, STORE_TYPES } from '@canopy/scope-drive/spec/model';
import { matches, settingsOr, showsFromLabel, showsOn, ShowAheadDialog, TaskSections, waiting } from './task-sections';
import { ShoppingAdd } from './shopping-list';
import { addDays, dueLabel, formatDay, REPEATS, repeatLabel, timedSpan, today, viewerTimeZone } from './schedule-dates';
import { completing, parseQuickAdd, tokenKey, type QuickKind, type QuickToken } from './quick-add';
import { isPlaceholder, usePatches, useSettled } from './pending-writes';
import { patchTasks, savingScheduleIds, scheduleErrorText, scheduleWrites, type OtherSpace, type SchedulePatch } from './schedule-writes';
import {
  buying, listChanged, listCreated, listRemoved, readPeople, refreshActivity, refreshAllTasks, refreshShopping, refreshTasks, settingsChanged, spaceKey,
  storedTaskScope, storeTaskScope, tasksOn, toDo, unreachable, useRevalidation, useSchedule, type ScheduleCopy, type TaskScope,
} from './schedule-store';
import { SavedCopyNote } from './saved-copy-note';
import { listedOnItsOwn } from '@canopy/scope-drive/spec/model';
import { hereKey, rowsById, StepOf, StepProgress, stepsFor, TaskWork } from './task-detail';
import { SavingMark } from './save-status';

declare module 'react' {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      'sub-kanban': DetailedHTMLProps<HTMLAttributes<SubKanban>, SubKanban> & { label?: string; sortable?: 'false'; class?: string };
    }
  }
}

export const FIELD = 'h-9 rounded-md border border-input bg-transparent px-2 text-sm shadow-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50';
/** The longest step between repeats the scope accepts. */
const MAX_INTERVAL = 99;

function RepeatSelect({ value, onChange, disabled, className }: {
  value: TaskFrequency | ''; onChange: (value: TaskFrequency | '') => void; disabled?: boolean; className?: string;
}) {
  return <select aria-label="Repeat" value={value} disabled={disabled} className={cn(FIELD, className)}
    onChange={e => onChange(e.currentTarget.value as TaskFrequency | '')}>
    <option value="">Does not repeat</option>
    {Object.entries(REPEATS).map(([frequency, { name }]) => <option key={frequency} value={frequency}>{name}</option>)}
  </select>;
}

export function DueBadge({ due, done = false }: { due: string; done?: boolean }) {
  const label = dueLabel(due, today());
  return <span className={cn('inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-xs',
    label.overdue && !done ? 'bg-destructive/10 text-destructive' : 'bg-muted text-muted-foreground')}>
    <Icon name="calendar" size={12} />{label.text}
  </span>;
}

/** The people a task can go to: the space's, and the caller even before the roster has them. */
export function assignable(people: readonly TaskPerson[], me: string | null): TaskPerson[] {
  return !me || people.some(person => person.principal === me) ? [...people] : [{ principal: me, name: null, email: null }, ...people];
}

/** What to call whoever a task is assigned to; someone who has left the list is still someone. */
export function assigneeName(assignee: string, people: readonly TaskPerson[], me: string | null): string {
  const person = people.find(p => p.principal === assignee);
  return person?.name ?? person?.email ?? (assignee === me ? 'You' : person ? 'Unnamed person' : 'Someone no longer listed');
}

/** Pick who a task goes to among a space's people, or nobody. */
function AssigneeSelect({ value, onChange, people, me, disabled, className }: {
  value: string; onChange: (principal: string) => void; people: readonly TaskPerson[]; me: string | null; disabled?: boolean; className?: string;
}) {
  const options = assignable(people, me);
  return <select aria-label="Assign to" value={value} disabled={disabled} onChange={e => onChange(e.currentTarget.value)} className={cn(FIELD, 'min-w-0', className)}>
    <option value="">Unassigned</option>
    {/* Kept selectable-as-is: an edit of something else must not quietly take the task from them. */}
    {value && !options.some(person => person.principal === value) ? <option value={value}>{assigneeName(value, people, me)}</option> : null}
    {options.map(person => {
      const name = assigneeName(person.principal, options, me);
      return <option key={person.principal} value={person.principal}>{person.principal === me && name !== 'You' ? `${name} (you)` : name}</option>;
    })}
  </select>;
}

/** One space's list as the view holds it. */
interface SpaceList {
  key: string;
  name: string; icon?: string; color?: string;
  /** Set when this is not the space on screen: where its changes are sent. */
  other?: OtherSpace;
  /** Who the reader is in this space. */
  me: string | null;
  canWrite: boolean;
  /** Shown as saved, because the last read of every space could not read this one. */
  unread?: boolean;
  tasks: Task[];
  /** The space's lists beside its own. */
  lists: ListInfo[];
  /** The list on screen has not been read here yet: no rows is not an empty list. */
  unsaved?: boolean;
  /** Its people have not been read here yet, so an unknown assignee has not left. */
  namesPending?: boolean;
  people: TaskPerson[];
  /** How far ahead its list looks. */
  settings: TaskSettings;
  /** Its projects and stores, as last read. */
  projects: Project[];
  stores: Store[];
  /** Where its saved copy is kept. */
  copyKey: string;
  /** Each task's steps, in order (`task-detail.tsx`); absent until drawn. */
  steps?: ReadonlyMap<string, Task[]>;
  /** Every task of the space by id, to name the task a step belongs to. */
  byId?: ReadonlyMap<string, Task>;
}

/** A project's page showing this view: its to-dos, or what it needs bought on its own list. */
export interface ProjectMode { id: string; listId: string | null; mode: 'tasks' | 'buy' }

/** What a kind of shop is called on screen. */
export const storeTypeName = (type: string | null): string | null =>
  (type && (STORE_TYPES as readonly string[]).includes(type) ? STORE_TYPE_NAMES[type as StoreType].en : null);

/** Where an item is to be bought, in words: "Only at IKEA", "DIY & hardware", or nothing. */
export function whereToBuy(task: Pick<Task, 'storeType' | 'storeId'>, stores: readonly Store[]): string | null {
  if (task.storeId) return `Only at ${stores.find(s => s.id === task.storeId)?.name ?? 'one store'}`;
  return storeTypeName(task.storeType);
}

const LIST_KEY = 'canopy.tasks.list';
function storedList(): string | null {
  try { return localStorage.getItem(LIST_KEY) || null; } catch { return null; }
}

const finished = (task: Task) => task.status === 'completed' || task.status === 'cancelled';

/** The list, or the board: a column per status that a card is moved between. Kept per device. */
type Layout = 'list' | 'board';
const LAYOUT_KEY = 'canopy.tasks.layout';
function storedLayout(): Layout {
  try { return localStorage.getItem(LAYOUT_KEY) === 'board' ? 'board' : 'list'; } catch { return 'list'; }
}

/** The board's columns, in order; the status a card dropped on one is given. */
export const BOARD_COLUMNS = [
  { status: 'needs-action', name: 'To do' },
  { status: 'in-process', name: 'In progress' },
  { status: 'completed', name: 'Done' },
] as const satisfies readonly { status: TaskStatus; name: string }[];
export type BoardStatus = (typeof BOARD_COLUMNS)[number]['status'];

/** The column a task is in: a cancelled task is finished too. */
export const boardColumn = (task: Task): BoardStatus => (task.status === 'cancelled' ? 'completed' : task.status);

/** How long a finished task stays in Done before it is only shown on asking. */
export const RECENT_DAYS = 7;
/**
 * Finished within the last week. One ticked off here and not yet saved has no time from the
 * server: it is finished just now. A cancelled task never has one, so it counts from its last change.
 */
export function recentlyDone(task: Task, now: number): boolean {
  const at = task.completedAt ?? (task.status === 'completed' ? null : task.updatedAt);
  return at === null || now - Date.parse(at) <= RECENT_DAYS * 86_400_000;
}

/** The space on screen, from this device's copy: one of its lists, a project's rows, or every to-do list. Null while none is saved. */
function thisSpace(saved: ScheduleCopy, listId: string | null, project?: ProjectMode): SpaceList[] | null {
  const here = saved.spaces.get(spaceKey());
  if (!here || (here.tasks === null && Object.keys(here.onList).length === 0 && Object.keys(here.onProject).length === 0)) return null;
  const tasks = project ? here.onProject[project.id] ?? null : listId ? tasksOn(here, listId) : here.tasks;
  return [{
    // Not offered for changes while "All spaces" last failed to read it and nothing has since.
    key: 'here', name: 'This space', me: here.me, canWrite: here.canWrite && !here.unread, tasks: tasks ?? [], unsaved: tasks === null,
    lists: here.lists, people: here.people ?? [], namesPending: here.people === null,
    settings: settingsOr(here.settings), projects: here.projects ?? [], stores: here.stores ?? [], copyKey: spaceKey(),
  }];
}

/** Every space the last read of them all listed, each from its own copy. */
function allSpaces(saved: ScheduleCopy): SpaceList[] | null {
  return saved.all && saved.all.flatMap((space): SpaceList[] => {
    const current = space.slug === currentSite() || space.key === spaceKey();
    const copy = saved.spaces.get(space.key);
    if (!copy?.tasks) return [];
    return [{
      key: space.slug, name: space.name, icon: space.icon, color: space.color,
      ...(current ? {} : { other: { slug: space.slug, name: space.name } }),
      // Such a space is not offered for changes.
      me: copy.me, canWrite: copy.canWrite && !copy.unread, unread: copy.unread, tasks: copy.tasks, lists: copy.lists, people: copy.people ?? [],
      settings: settingsOr(copy.settings), projects: copy.projects ?? [], stores: copy.stores ?? [], copyKey: space.key,
    }];
  });
}

/**
 * `sites` are the spaces this login can enter: with more than one, the list offers to read them all.
 * `project` makes it a project's Tasks or To buy, in the space on screen.
 */
export function TasksView({ sites, project }: { sites?: readonly Site[] | null; project?: ProjectMode } = {}) {
  const saved = useSchedule();
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [chosenScope, setScope] = useState<TaskScope>(storedTaskScope);
  // A project lives in one space.
  const scope: TaskScope = project ? 'here' : chosenScope;
  // The list on screen in this space; null is every to-do list.
  const [chosenList, setListId] = useState<string | null>(storedList);
  // A project's To buy is its own list; its Tasks are on whichever lists they are.
  const listId = project ? (project.mode === 'buy' ? project.listId : null) : chosenList;
  const [listDialog, setListDialog] = useState<'new' | ListInfo | null>(null);
  // Bumped on every read, so what hangs off the list (a shopping list's suggestions) follows it.
  const [readCount, setReadCount] = useState(0);
  const [showDone, setShowDone] = useState(false);
  const [layout, setLayout] = useState<Layout>(storedLayout);
  // The board's Done column shows the last week unless asked for older.
  const [showOlder, setShowOlder] = useState(false);
  const [onlyMine, setOnlyMine] = useState(false);
  // Later folded away until asked for; a search shows what it finds there too.
  const [showLater, setShowLater] = useState(false);
  const [query, setQuery] = useState('');
  const [settingsFor, setSettingsFor] = useState<SpaceList | null>(null);
  // Why a change to a list or a suggestion failed; a failed read says its own.
  const [error, setError] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  // How the last read went: refused or broken, or not answered at all.
  const [failed, setFailed] = useState(false);
  const [offline, setOffline] = useState(false);
  const [editing, setEditing] = useState<{ task: Task; key: string } | null>(null);
  // Ticked off here since the last read: they stay where they were, struck through, until the
  // list is read again — a row that vanishes under the pointer cannot be unticked.
  const [lingering, setLingering] = useState<ReadonlySet<string>>(new Set());
  const reads = useRef(0);
  const reading = useRef(false);
  // This space's people are read once: a save re-reads the tasks, not who is here.
  const roster = useRef(false);
  // Likewise the space's projects and stores.
  const stores = useRef(false);
  const patches = usePatches<SchedulePatch>('schedule');
  // This device's copy; what is drawn is that with the unsaved changes over it.
  const listed = useMemo(() => (scope === 'all' ? allSpaces(saved) : thisSpace(saved, listId, project)), [saved, scope, listId, project]);
  // Nothing saved and nothing to come: an empty list under the reason, rather than loading for ever.
  const lists = useMemo(() => (listed ?? (failed && !offline ? [] : null))?.map(list => {
    const copy = saved.spaces.get(list.copyKey);
    // The tasks as drawn: a task ticked off or removed a moment ago has its steps go with it at once.
    const held = rowsById(copy);
    const byId = new Map(patchTasks([...held.values()], patches, list.other?.slug).map(task => [task.id, task]));
    // A step of a task that is finished, or being removed, is not anyone's next thing to do on its own.
    const parentOpen = (task: Task) => {
      if (task.parentId === null) return true;
      const parent = byId.get(task.parentId);
      return parent ? !finished(parent) : !held.has(task.parentId);
    };
    return {
      ...list, steps: stepsFor(copy, patches, list.other?.slug), byId,
      // An unsaved task shows only on the list it is going to; a step only with a date or a person of its own.
      tasks: patchTasks(list.tasks, patches, list.other?.slug)
        .filter(task => (project ? task.projectId === project.id && (project.mode === 'buy' ? buying(task, list.lists) : toDo(task, list.lists))
          : scope === 'here' && listId ? task.listId === listId : toDo(task, list.lists)))
        .filter(task => listedOnItsOwn(task) && parentOpen(task)),
    };
  }) ?? null, [listed, failed, offline, patches, scope, listId, project, saved]);
  const saving = useMemo(() => savingScheduleIds(patches), [patches]);

  // A shopping list is a list to tick off, never a board.
  const onShopping = project?.mode === 'buy' || (scope === 'here' && listId !== null && saved.spaces.get(spaceKey())?.lists.find(l => l.id === listId)?.kind === 'shopping');
  const board = layout === 'board' && !onShopping;

  const reload = useCallback(async () => {
    const read = ++reads.current, site = currentSite();
    reading.current = true;
    // The board always has a Done column to fill.
    const show = showDone || board ? 'all' : 'open';
    // A view left behind by a change of space has nothing more to say, least of all about which list is open.
    const stale = () => read !== reads.current || currentSite() !== site;
    try {
      let missing: string[] = [];
      if (scope === 'all') {
        const result = await refreshAllTasks(show);
        // A newer read took over: its answer, not this one, is what is on screen.
        if (!result.kept) return;
        missing = result.unavailable;
      } else {
        if (!roster.current) {
          roster.current = true;
          void readPeople().then(people => { if (!people) roster.current = false; });
        }
        // Projects and stores, for the pickers and the chips: read once, as the people are, and again until a read succeeds.
        if (!stores.current) {
          stores.current = true;
          // The saved ones do until the next read; one that kept nothing is not a success either.
          void refreshShopping().then(outcome => { if (outcome === 'stale') stores.current = false; }, () => { stores.current = false; });
        }
        await refreshTasks(show, project ? undefined : listId ?? undefined, project?.id);
        // Every task's log and links, so a task opened later reads offline too.
        void refreshActivity().catch(() => { /* The saved log stands; the next read catches up. */ });
      }
      if (stale()) return;
      setUnavailable(missing);
      setLingering(new Set());
      setReadCount(count => count + 1);
      setFailed(false);
      setOffline(false);
      setReadError(null);
    } catch (e) {
      if (stale()) return;
      // The list was removed (here or by someone else): back to every to-do list.
      if (!project && scope === 'here' && listId && e instanceof ApiError && e.status === 404) { pickList(null); return; }
      setFailed(true);
      setOffline(unreachable(e));
      if (!unreachable(e)) setReadError(scheduleErrorText(e, 'task'));
    } finally {
      if (read === reads.current) reading.current = false;
    }
  }, [showDone, board, scope, listId, project?.id]);
  useEffect(() => { void reload(); }, [reload]);
  useRevalidation(reload, offline);

  useSettled<SchedulePatch>('schedule', (patch, outcome) => {
    // A saved tick is not read back, or the row would leave from under the pointer. A read
    // already on its way began before the save, so it is asked again.
    const ticked = patch.kind === 'task-change' && patch.change.status !== undefined;
    if (!outcome.ok || !ticked || reading.current) void reload();
  });

  function pickList(next: string | null) {
    try { if (next) localStorage.setItem(LIST_KEY, next); else localStorage.removeItem(LIST_KEY); } catch { /* The choice holds for this visit. */ }
    setError(null); setReadError(null); setEditing(null); setLingering(new Set()); setFailed(false); setOffline(false);
    setListId(next);
  }

  const choose = (next: TaskScope) => {
    if (next === scope) return;
    storeTaskScope(next);
    setError(null); setReadError(null); setEditing(null); setUnavailable([]); setFailed(false); setOffline(false);
    setScope(next);
  };

  const pickLayout = (next: Layout) => {
    try { localStorage.setItem(LAYOUT_KEY, next); } catch { /* The choice holds for this visit. */ }
    setLayout(next);
  };

  /** A card moved to another column: it takes that column's status. */
  const move = (list: SpaceList, task: Task, status: BoardStatus) => {
    if (boardColumn(task) === status) return;
    const name = BOARD_COLUMNS.find(c => c.status === status)!.name;
    setError(null);
    void scheduleWrites.changeTask(task, { status }, `Move “${task.title}” to ${name}`, list.other);
  };

  const toggle = (list: SpaceList, task: Task) => {
    const status = task.status === 'completed' ? 'needs-action' : 'completed';
    setError(null);
    if (status === 'completed') setLingering(current => new Set(current).add(task.id));
    void scheduleWrites.changeTask(task, { status }, `Mark “${task.title}” as ${status === 'completed' ? 'done' : 'not done'}`, list.other);
  };

  const all = scope === 'all';
  const here = !all ? lists?.[0] ?? null : null;
  const spaceLists = here?.lists ?? [];
  // A project's own list is its To buy, not one of the space's lists to pick.
  const ownLists = spaceLists.filter(l => !l.projectId);
  const current = !all && listId ? spaceLists.find(l => l.id === listId) ?? null : null;
  const shopping = current?.kind === 'shopping' || project?.mode === 'buy';
  const searching = query.trim() !== '';
  const laterOpen = showLater || searching;
  const now = today();
  // Kept while nothing changes: the board starts again from every new set of cards.
  const mine = useMemo(() => (lists ?? []).map(list => ({
    list, tasks: list.tasks.filter(task => (!onlyMine || (task.assignee !== null && task.assignee === list.me)) && (!searching || matches(task, query))),
  })), [lists, onlyMine, searching, query]);
  // The board's To do leaves out what waits in Later, unless asked for it.
  const { onBoard, waitingCount } = useMemo(() => {
    if (laterOpen) return { onBoard: mine, waitingCount: 0 };
    let count = 0;
    const kept = mine.map(({ list, tasks }) => ({ list, tasks: tasks.filter(task => {
      const later = waiting(task, now, list.settings) && task.status === 'needs-action';
      if (later) count++;
      return !later;
    }) }));
    return { onBoard: kept, waitingCount: count };
  }, [mine, laterOpen, now]);
  const shown = mine.map(({ list, tasks }) => {
    return {
      list,
      open: tasks.filter(t => !finished(t) || lingering.has(t.id)),
      // The saved copy holds finished tasks whether or not they are asked for.
      done: showDone ? tasks.filter(t => finished(t) && !lingering.has(t.id)) : [],
    };
  });
  const empty = shown.every(({ open, done }) => open.length === 0 && done.length === 0);
  const writable = (lists ?? []).filter(list => list.canWrite);
  const canWrite = writable.length > 0;
  const edited = editing && lists?.find(list => list.key === editing.key);
  const stale = (lists ?? []).filter(list => list.unread).map(list => list.name);
  const missing = unavailable.filter(name => !stale.includes(name));
  // The rows of the list on screen are not here yet: neither empty nor to be drawn.
  const unsaved = lists?.some(list => list.unsaved) ?? false;
  const loading = <p role="status" className="px-2 py-4 text-sm text-muted-foreground">Loading tasks…</p>;
  const rows = (list: SpaceList, tasks: Task[], later = false) => <TaskList tasks={tasks} saving={saving} list={list}
    // On one list, saying which list each is on says nothing.
    showList={!current && !project}
    showProject={!project}
    showsFrom={later ? task => showsFromLabel(task, now, list.settings) : undefined}
    onToggle={task => toggle(list, task)} onOpen={task => setEditing({ task, key: list.key })} />;
  // A shopping list is a list of things to buy, not of days: it is read as it is.
  const sectioned = (list: SpaceList, open: Task[]) => (shopping ? rows(list, open)
    : <TaskSections tasks={open} now={now} settings={list.settings} later={laterOpen} onLater={setShowLater}
      rows={(run, section) => rows(list, run, section === 'later')}
      onSettings={list.canWrite && !searching ? () => setSettingsFor(list) : undefined} />);
  const saveSettings = (list: SpaceList, next: TaskSettings) => {
    setSettingsFor(null); setError(null);
    void (async () => {
      try { settingsChanged(list.copyKey, await updateTaskSettings(next, list.other?.slug)); } catch (e) { setError(scheduleErrorText(e, 'task')); }
      void reload();
    })();
  };
  /** Change a list of the space on screen; `key` is where its saved copy is, `still` whether it is on screen yet. */
  const writeList = async (run: (key: string, still: () => boolean) => Promise<unknown>) => {
    const key = spaceKey(), site = currentSite();
    const still = () => currentSite() === site;
    setError(null);
    try { await run(key, still); } catch (e) { setError(scheduleErrorText(e, 'task')); }
    if (still()) void reload();
  };

  // On a project's page it is part of the project's card, not a card of its own.
  return <section aria-label="Tasks" className={cn('flex min-h-0 min-w-0 flex-1 flex-col', !project && 'rounded-lg border bg-card')}>
    <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-3">
      <Icon name={shopping ? 'shopping-cart' : 'check-square'} size={18} className="-mr-2" />
      <h2 className="min-w-0 flex-1 truncate font-medium">{project ? (project.mode === 'buy' ? 'To buy' : 'Tasks') : current ? current.name : 'Tasks'}</h2>
      {/* One space decides nothing: the choice is offered once there is more than one to read. */}
      {!project && (all || (sites?.length ?? 0) > 1) ? <div role="group" aria-label="Which tasks" className="flex rounded-md border p-0.5">
        {([['here', 'This space'], ['all', 'All spaces']] as const).map(([value, label]) =>
          <button key={value} type="button" aria-pressed={scope === value} onClick={() => choose(value)}
            className={cn('rounded px-2.5 py-1 text-sm', scope === value ? 'bg-accent font-medium' : 'text-muted-foreground hover:text-foreground')}>{label}</button>)}
      </div> : null}
      <div className="relative">
        <Icon name="search" size={14} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground" />
        <Input type="search" value={query} onChange={e => setQuery(e.currentTarget.value)} aria-label="Search tasks" placeholder="Search"
          className="h-8 w-32 pl-7 sm:w-44" />
      </div>
      <label className="flex items-center gap-2 text-sm text-muted-foreground">
        <Checkbox checked={onlyMine} onCheckedChange={value => setOnlyMine(value === true)} aria-label="Assigned to me" />
        Assigned to me
      </label>
      {!shopping ? <div role="group" aria-label="Layout" className="flex rounded-md border p-0.5">
        {([['list', 'List'], ['board', 'Board']] as const).map(([value, label]) =>
          <button key={value} type="button" aria-pressed={layout === value} aria-label={label} title={label} onClick={() => pickLayout(value)}
            className={cn('inline-flex items-center gap-1.5 rounded px-2 py-1 text-sm', layout === value ? 'bg-accent font-medium' : 'text-muted-foreground hover:text-foreground')}>
            <Icon name={value} size={14} /><span className="hidden sm:inline">{label}</span>
          </button>)}
      </div> : null}
      {board ? null : <label className="flex items-center gap-2 text-sm text-muted-foreground">
        <Checkbox checked={showDone} onCheckedChange={value => setShowDone(value === true)} aria-label="Show completed" />
        {shopping ? 'Show bought' : 'Show completed'}
      </label>}
    </header>
    {here && !project && (ownLists.length > 0 || here.canWrite) ? <nav aria-label="Lists" className="flex items-center gap-1 overflow-x-auto border-b px-3 py-2">
      {[null, ...ownLists].map(l => {
        const id = l?.id ?? null;
        return <button key={id ?? 'all'} type="button" aria-pressed={listId === id} onClick={() => { if (listId !== id) pickList(id); }}
          className={cn('inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-sm',
            listId === id ? 'bg-accent font-medium' : 'text-muted-foreground hover:text-foreground')}>
          <Icon name={l?.kind === 'shopping' ? 'shopping-cart' : 'check-square'} size={14} />
          <span className="max-w-40 truncate">{l ? l.name : 'All tasks'}</span>
          {l && l.openCount > 0 ? <span className="text-xs text-muted-foreground">{l.openCount}</span> : null}
        </button>;
      })}
      {current && here.canWrite ? <Button type="button" variant="ghost" size="sm" aria-label={`Edit list ${current.name}`} onClick={() => setListDialog(current)}>
        <Icon name="edit" size={14} />
      </Button> : null}
      {here.canWrite ? <Button type="button" variant="ghost" size="sm" className="ml-auto shrink-0" onClick={() => setListDialog('new')}>
        <Icon name="plus" size={14} /> New list
      </Button> : null}
    </nav> : null}
    {shopping && here && current ? <ShoppingAdd listId={current.id} open={here.tasks.filter(t => !finished(t))} canWrite={here.canWrite} version={readCount}
      projects={project ? [] : here.projects} stores={here.stores}
      onError={setError}
      onAdd={item => { setError(null); void scheduleWrites.addTask({ ...item, listId: current.id, ...(project ? { projectId: project.id } : {}) }); }} />
      // Until the list on screen is known, a new task would land on the space's own.
      : canWrite && (all || !listId || current) ? <NewTaskForm lists={writable} chooseSpace={all} inProject={!!project}
      // A list named in the title (`#Errands`) wins over the one on screen, and a project over the one whose page this is.
      onAdd={(list, input) => {
        setError(null);
        const onto = current && !input.listId ? { ...input, listId: current.id } : input;
        void scheduleWrites.addTask(project && input.projectId === undefined ? { ...onto, projectId: project.id } : onto, list.other);
      }}
      onAddEvent={(list, input) => { setError(null); void scheduleWrites.addEvent(input, list.other); }} /> : null}
    {error ?? readError ? <p role="alert" className="mx-4 mt-3 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{error ?? readError}</p> : null}
    {offline ? <SavedCopyNote onRetry={() => void reload()}>
      {!listed ? 'No tasks are saved on this device yet.'
        : unsaved ? 'This list isn’t saved on this device yet.'
        : 'Showing the tasks saved on this device. Changes can’t be saved until the server answers.'}
    </SavedCopyNote> : null}
    {stale.length ? <p role="status" className="mx-4 mt-3 rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
      Tasks in {stale.join(', ')} could not be read just now, so these are the ones saved on this device.
    </p> : null}
    {missing.length ? <p role="status" className="mx-4 mt-3 rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
      Tasks in {missing.join(', ')} could not be read just now, so they are missing from this list.
    </p> : null}
    <div className={cn('min-h-0 flex-1 px-2 py-2', board && lists !== null && !unsaved ? 'flex flex-col overflow-hidden' : 'overflow-y-auto')}>
      {lists === null || unsaved ? (offline ? null : !failed ? loading
        : <div className="px-2 py-4"><Button size="sm" variant="outline" onClick={() => void reload()}>Try again</Button></div>)
        : board ? <TaskBoard spaces={onBoard} waitingCount={waitingCount} showWaiting={showLater} onShowWaiting={setShowLater} saving={saving} all={all} showList={!current} showOlder={showOlder} onShowOlder={setShowOlder}
          onMove={move} onOpen={(list, task) => setEditing({ task, key: list.key })} />
        : empty ? <div className="grid place-items-center gap-2 px-4 py-12 text-center">
          <Icon name={shopping ? 'shopping-cart' : 'check-square'} size={28} className="text-muted-foreground" />
          <p className="font-medium">{searching ? `No tasks match “${query.trim()}”` : onlyMine ? 'Nothing assigned to you' : shopping ? 'Nothing to buy' : 'Nothing to do'}</p>
          <p className="max-w-sm text-sm text-muted-foreground">{searching ? 'Search looks through every open task, Later too, and completed ones when they are shown.'
            : onlyMine ? `Tasks assigned to you in ${all ? 'any of your spaces' : 'this space'} show up here.`
            : project && shopping ? 'Add what the project needs. Each thing shows up in every store that sells it, under the project’s name.'
            : project ? 'Add the first step. Project tasks show up among the space’s tasks too.'
            : shopping ? 'Add what you need above. Tick things off as you buy them, and the list learns what to suggest next time.'
            : all ? 'Tasks from every space you are in show up here.'
            : canWrite ? 'Add the first task above. Everyone in this space sees the same list.' : 'When someone adds a task to this space, it shows up here.'}</p>
        </div>
        : all ? shown.filter(({ open, done }) => open.length + done.length > 0).map(({ list, open, done }) =>
          <section key={list.key} aria-label={list.name} className="pb-3">
            <h3 className="flex items-center gap-2 px-2 pb-1 pt-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
              <span aria-hidden className="size-2 rounded-full bg-muted-foreground" style={list.color ? { background: list.color } : undefined} />
              <span className="truncate">{list.name}</span>
            </h3>
            {sectioned(list, open)}
            {done.length > 0 ? <>
              <h3 className="px-2 pb-1 pt-3 text-xs font-medium uppercase tracking-wide text-muted-foreground">Completed</h3>
              {rows(list, done)}
            </> : null}
          </section>)
        : shown.map(({ list, open, done }) => <div key={list.key}>
          {sectioned(list, open)}
          {done.length > 0 ? <>
            <h3 className="px-2 pb-1 pt-4 text-xs font-medium uppercase tracking-wide text-muted-foreground">Completed</h3>
            {rows(list, done)}
          </> : null}
        </div>)}
    </div>
    {listDialog ? <ListDialog list={listDialog === 'new' ? null : listDialog} onClose={() => setListDialog(null)}
      onCreate={(name, kind) => { setListDialog(null); void writeList(async (key, still) => {
        const made = await createTaskList(name, kind);
        listCreated(key, made);
        if (still()) pickList(made.id);
      }); }}
      onSave={(list, change) => { setListDialog(null); void writeList(async key => listChanged(key, await updateTaskList(list.id, list.revision, change))); }}
      onDelete={list => { setListDialog(null); void writeList(async (key, still) => {
        await deleteTaskList(list.id);
        listRemoved(key, list.id);
        if (still()) pickList(null);
      }); }} /> : null}
    {settingsFor ? <ShowAheadDialog settings={settingsFor.settings} spaceName={all ? settingsFor.name : undefined}
      onClose={() => setSettingsFor(null)} onSave={next => saveSettings(settingsFor, next)} /> : null}
    {editing && edited ? <TaskDialog key={editing.task.id} task={editing.task} canWrite={edited.canWrite} people={edited.people} me={edited.me} spaceName={all ? edited.name : undefined}
      lists={edited.lists.filter(l => !l.projectId || l.id === editing.task.listId)} settings={edited.settings} projects={edited.projects} stores={edited.stores}
      copyKey={edited.copyKey} other={edited.other}
      parent={editing.task.parentId ? edited.byId?.get(editing.task.parentId) ?? null : null}
      onOpenTask={task => setEditing({ task, key: editing.key })}
      onClose={() => setEditing(null)}
      onSave={change => { void scheduleWrites.changeTask(editing.task, change, undefined, edited.other); setEditing(null); }}
      onDelete={() => { void scheduleWrites.removeTask(editing.task, edited.other); setEditing(null); }} /> : null}
  </section>;
}

function TaskList({ tasks, saving, list, showList, showProject = true, showsFrom, onToggle, onOpen }: {
  tasks: Task[]; saving: ReadonlySet<string>; list: SpaceList; showList: boolean;
  /** Say which project each is for: not on a project's own page. */
  showProject?: boolean;
  /** In Later: when each comes into view. */
  showsFrom?: (task: Task) => string | null;
  onToggle: (task: Task) => void; onOpen: (task: Task) => void;
}) {
  return <ul className="flex flex-col">
    {tasks.map(task => {
      const done = finished(task);
      // Until the server has named a new task there is nothing to tick or open.
      const unnamed = isPlaceholder(task.id);
      const assignee = task.assignee && (!list.namesPending || task.assignee === list.me) ? assigneeName(task.assignee, list.people, list.me) : null;
      const onList = showList && task.listId ? list.lists.find(l => l.id === task.listId && !l.projectId)?.name : undefined;
      const shows = showsFrom?.(task);
      const forProject = showProject && task.projectId ? list.projects.find(p => p.id === task.projectId) : undefined;
      const where = buying(task, list.lists) ? whereToBuy(task, list.stores) : null;
      return <li key={task.id} className="group flex items-center gap-3 rounded-md px-2 py-2 hover:bg-accent/60">
        <Checkbox checked={task.status === 'completed'} disabled={!list.canWrite || unnamed} onCheckedChange={() => onToggle(task)}
          aria-label={`${task.status === 'completed' ? 'Mark as not done' : 'Mark as done'}: ${task.title}`} />
        <button type="button" disabled={unnamed} onClick={() => onOpen(task)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className={cn('truncate text-sm', done && 'text-muted-foreground line-through')}>{task.title}</span>
            {saving.has(task.id) ? <SavingMark /> : null}
            {task.parentId ? <StepOf title={list.byId?.get(task.parentId)?.title ?? 'a task'} /> : null}
          </span>
          <StepProgress steps={list.steps?.get(task.id)} />
          {task.status === 'in-process' ? <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-xs text-primary">In progress</span> : null}
          {shows ? <span className="shrink-0 text-xs text-muted-foreground">{shows}</span> : null}
          {task.milestone ? <span className="inline-flex shrink-0 items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-xs text-amber-700 dark:text-amber-300"><Icon name="flag" size={12} />Milestone</span> : null}
          {forProject ? <span className="hidden max-w-36 shrink-0 truncate rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground sm:inline">
            {forProject.emoji ? `${forProject.emoji} ` : ''}{forProject.name}</span> : null}
          {where ? <span className="max-w-36 shrink-0 truncate rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{where}</span> : null}
          {onList ? <span className="hidden max-w-32 shrink-0 truncate rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground sm:inline">{onList}</span> : null}
          {task.notes ? <span className="inline-flex shrink-0 text-muted-foreground"><Icon name="note" size={14} /><span className="sr-only">Has notes</span></span> : null}
          {task.recurrence ? <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
            <Icon name="repeat" size={12} />{repeatLabel(task.recurrence)}
          </span> : null}
          {assignee ? <span aria-label={`Assigned to ${assignee}`} className="inline-flex min-w-0 shrink-0 items-center gap-1.5">
            <PersonAvatar name={assignee} size="xs" className="ring-0" />
            <span className="hidden max-w-28 truncate text-xs text-muted-foreground sm:inline">{assignee}</span>
          </span> : null}
          {task.due ? <DueBadge due={task.due} done={done} /> : null}
        </button>
      </li>;
    })}
  </ul>;
}

/** A task on the board, with the space it lives in. */
interface BoardCard { key: string; list: SpaceList; task: Task }

/**
 * The tasks as a board: To do, In progress and Done, drawn by Substrat's `<sub-kanban>`. The
 * element owns moving a card — the drag (a mouse after a few pixels, a finger after a long
 * press), the keyboard (Space, arrows, Space) and what is announced — and hands each move to
 * `move`, which gives the task that column's status. A click on a card opens it.
 *
 * Cards are React, portalled into the light-DOM elements the board's `mount` hands over, as
 * the file list's cells are. A column keeps no order of its own (`sortable` off): open tasks
 * stand as they are read, Done latest first. Done holds what was finished in the last week;
 * older ones are shown on asking.
 */
function TaskBoard({ spaces, waitingCount, showWaiting, onShowWaiting, saving, all, showList, showOlder, onShowOlder, onMove, onOpen }: {
  spaces: { list: SpaceList; tasks: Task[] }[]; saving: ReadonlySet<string>;
  /** To do tasks left off the board because they wait in Later, and whether they are asked for. */
  waitingCount: number; showWaiting: boolean; onShowWaiting: (show: boolean) => void;
  /** Among several spaces: each card says which it is in. */
  all: boolean;
  showList: boolean; showOlder: boolean; onShowOlder: (show: boolean) => void;
  onMove: (list: SpaceList, task: Task, status: BoardStatus) => void; onOpen: (list: SpaceList, task: Task) => void;
}) {
  const board = useRef<SubKanban<BoardCard>>(null);
  const { cards, older } = useMemo(() => {
    const now = Date.now();
    const every = spaces.flatMap(({ list, tasks }) => tasks.map((task): BoardCard => ({ key: `${list.key}:${task.id}`, list, task })));
    // Latest first; one finished just now (no time yet) on top.
    const finishedAt = (task: Task) => task.completedAt ?? (task.status === 'completed' ? '\uffff' : task.updatedAt);
    const done = every.filter(card => finished(card.task)).sort((a, b) => finishedAt(b.task).localeCompare(finishedAt(a.task)));
    const recent = done.filter(card => recentlyDone(card.task, now));
    return { cards: [...every.filter(card => !finished(card.task)), ...(showOlder ? done : recent)], older: done.length - recent.length };
  }, [spaces, showOlder]);
  const byKey = useMemo(() => new Map(cards.map(card => [card.key, card])), [cards]);
  // The card elements the board has handed over, and whose card each holds.
  const [mounted, setMounted] = useState<ReadonlyMap<HTMLElement, string>>(new Map());
  const latest = useRef({ onMove, onOpen });
  useLayoutEffect(() => { latest.current = { onMove, onOpen }; });

  useEffect(() => {
    const el = board.current!;
    el.columns = BOARD_COLUMNS.map(column => ({ key: column.status, label: column.name }));
    el.keyOf = card => card.key;
    el.columnOf = card => boardColumn(card.task);
    el.labelOf = card => card.task.title;
    // Until the server has named a new task there is nothing to move.
    el.canDrag = card => card.list.canWrite && !isPlaceholder(card.task.id);
    // Saved behind like a tick: the board already shows it, and a failed save reads the list again.
    el.move = move => { latest.current.onMove(move.card.list, move.card.task, move.to as BoardStatus); };
    el.mount = (cell, card) => {
      setMounted(m => new Map(m).set(cell, card.key));
      return {
        update: next => setMounted(m => (m.get(cell) === next.key ? m : new Map(m).set(cell, next.key))),
        unmount: () => setMounted(m => { const next = new Map(m); next.delete(cell); return next; }),
      };
    };
    const open = (e: Event) => {
      const { card } = (e as CustomEvent<{ card: BoardCard }>).detail;
      if (!isPlaceholder(card.task.id)) latest.current.onOpen(card.list, card.task);
    };
    el.addEventListener('sub-card-open', open);
    return () => el.removeEventListener('sub-card-open', open);
  }, []);
  useEffect(() => { board.current!.cards = cards; }, [cards]);

  return <>
    {older > 0 || showOlder || waitingCount > 0 || showWaiting ? <div className="flex justify-end gap-1 px-1 pb-1">
      {waitingCount > 0 || showWaiting ? <button type="button" onClick={() => onShowWaiting(!showWaiting)} className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
        {showWaiting ? 'Hide later tasks in To do' : `Show ${waitingCount} later in To do`}
      </button> : null}
      {older > 0 || showOlder ? <button type="button" onClick={() => onShowOlder(!showOlder)} className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
        {showOlder ? 'Show only the last week in Done' : `Show ${older} older in Done`}
      </button> : null}
    </div> : null}
    <sub-kanban ref={board} label="Tasks board" sortable="false" class="canopy-board" />
    {[...mounted].map(([cell, key]) => {
      const card = byKey.get(key);
      return card ? createPortal(<BoardCardBody card={card} saving={saving.has(card.task.id)} spaceName={all ? card.list.name : undefined} showList={showList} />, cell, key) : null;
    })}
  </>;
}

function BoardCardBody({ card: { list, task }, saving, spaceName, showList }: { card: BoardCard; saving: boolean; spaceName?: string; showList: boolean }) {
  const done = finished(task);
  const assignee = task.assignee && (!list.namesPending || task.assignee === list.me) ? assigneeName(task.assignee, list.people, list.me) : null;
  const onList = showList && task.listId ? list.lists.find(l => l.id === task.listId)?.name : undefined;
  const meta = spaceName || onList || task.due || task.recurrence || task.notes || assignee;
  const steps = list.steps?.get(task.id);
  return <div className="text-left">
    <span className="flex items-start gap-1.5">
      <span className={cn('min-w-0 flex-1 break-words text-sm', done && 'text-muted-foreground line-through')}>{task.title}</span>
      {saving ? <SavingMark /> : null}
    </span>
    {task.parentId ? <span className="mt-1 block"><StepOf title={list.byId?.get(task.parentId)?.title ?? 'a task'} /></span> : null}
    {meta || steps?.length ? <span className="mt-2 flex flex-wrap items-center gap-1.5">
      <StepProgress steps={steps} />
      {spaceName ? <span className="inline-flex max-w-32 items-center gap-1 truncate rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
        <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-muted-foreground" style={list.color ? { background: list.color } : undefined} />
        <span className="truncate">{spaceName}</span>
      </span> : null}
      {onList ? <span className="max-w-32 truncate rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{onList}</span> : null}
      {task.due ? <DueBadge due={task.due} done={done} /> : null}
      {/* `Icon` takes no label: what it means is said in words a screen reader reads. */}
      {task.recurrence ? <span className="inline-flex text-muted-foreground"><Icon name="repeat" size={12} /><span className="sr-only">{`Repeats ${repeatLabel(task.recurrence).toLowerCase()}`}</span></span> : null}
      {task.notes ? <span className="inline-flex text-muted-foreground"><Icon name="note" size={12} /><span className="sr-only">Has notes</span></span> : null}
      {assignee ? <span aria-label={`Assigned to ${assignee}`} title={assignee} className="ml-auto"><PersonAvatar name={assignee} size="xs" className="ring-0" /></span> : null}
    </span> : null}
  </div>;
}

/**
 * A new task: what, by when, how often, and for whom. Among several spaces it also asks which one,
 * starting from the one on screen; the people offered follow the space, because a person in one
 * space is someone else in the next.
 *
 * The title can say the rest (`quick-add.ts`): "beställa starlink imorgon +Anna #Ärenden". What
 * it reads shows as chips under the field, each of which turns back into words when clicked, and
 * the pickers beside it show what was read; picking there instead puts the words back.
 *
 * A time of day makes it an appointment, not a task: "däckverkstan idag kl 9" goes to the space's
 * calendar as an event from 9 to 10, and the form says so before and after.
 */
function NewTaskForm({ lists, chooseSpace, inProject = false, onAdd, onAddEvent }: {
  lists: SpaceList[]; chooseSpace: boolean;
  /** On a project's page: it is that project's unless `/another` says otherwise. */
  inProject?: boolean;
  onAdd: (list: SpaceList, input: NewTask) => void;
  onAddEvent: (list: SpaceList, input: EventInput) => void;
}) {
  const [title, setTitle] = useState('');
  const [caret, setCaret] = useState(0);
  // Parts the reader turned back into words, by `tokenKey`.
  const [ignored, setIgnored] = useState<ReadonlySet<string>>(new Set());
  const [pickedProject, setPickedProject] = useState<string | null>(null);
  const [due, setDue] = useState('');
  const [frequency, setFrequency] = useState<TaskFrequency | ''>('');
  // The space the reader picked, by name too: if a later read comes back without it, it is still
  // what they chose, and the task must not quietly go to another space with other readers.
  const [picked, setPicked] = useState<{ key: string; name: string } | null>(null);
  const [assignee, setAssignee] = useState('');
  const [highlight, setHighlight] = useState(0);
  const [closed, setClosed] = useState(false);
  // What the last event added was, said until typing starts again: it left this list for the calendar.
  const [added, setAdded] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const choice = chooseSpace ? picked : null;
  const list = choice ? lists.find(l => l.key === choice.key) ?? null : lists.find(l => !l.other) ?? lists[0]!;
  const people = useMemo(() => {
    const options = assignable(list?.people ?? [], list?.me ?? null);
    return options.map(person => ({ principal: person.principal, name: assigneeName(person.principal, options, list?.me ?? null), email: person.email }));
  }, [list]);
  // Shopping lists take what is bought on their own page: a task sent to one would vanish from here.
  const taskLists = useMemo(() => (list?.lists ?? []).filter(l => l.kind === 'tasks'), [list]);
  const projects = useMemo(() => (list?.projects ?? []).filter(p => p.status !== 'done'), [list]);
  const now = today();
  // A repeat picked beside the field keeps it a task, with any time left in the title.
  const read = useMemo(() => parseQuickAdd(title, {
    today: now, people, me: list?.me ?? null, lists: taskLists, projects, ignored, repeating: frequency !== '',
    kinds: QUICK_TASK_KINDS, pickedProject,
  }), [title, now, people, list, taskLists, projects, ignored, frequency, pickedProject]);
  const said = <K extends QuickKind>(kind: K) => read.tokens.find((token): token is Extract<QuickToken, { kind: K }> => token.kind === kind);
  /** Put a part back into words, so a pick beside the field is what counts. */
  const unsay = (kind: QuickKind) => {
    const token = said(kind);
    if (token) setIgnored(current => new Set(current).add(tokenKey(token)));
  };
  // Someone picked in one space is nobody in another.
  const chosen = list && people.some(person => person.principal === assignee) ? assignee : '';
  const whom = read.assignee ?? chosen;
  const repeats = read.recurrence?.frequency ?? frequency;
  // A said date, else a picked one, else the weekday a repeat starts on ("every monday").
  const when = said('date')?.due ?? (due || said('repeat')?.due || '');

  // The `+name` or `#list` being typed, and what it may be.
  const typing = closed ? null : completing(title, caret);
  const offers = typing ? (typing.kind === 'person'
    ? people.map(person => ({ key: person.principal, name: person.name }))
    : typing.kind === 'project' ? projects.map(p => ({ key: p.id, name: p.name }))
    : taskLists.map(l => ({ key: l.id, name: l.name })))
    .filter(offer => offer.name.toLowerCase().includes(typing.query.toLowerCase())).slice(0, 6) : [];
  const offering = typing !== null && offers.length > 0;
  const accept = ({ key, name }: { key: string; name: string }) => {
    if (!typing) return;
    // Its id goes with the name, which another project may share.
    if (typing.kind === 'project') setPickedProject(key);
    const before = `${title.slice(0, typing.start)}${typing.kind === 'person' ? '+' : typing.kind === 'project' ? '/' : '#'}${name} `;
    const next = before + title.slice(caret).replace(/^\S*\s?/, '');
    setTitle(next); setCaret(before.length); setHighlight(0);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(before.length, before.length); });
  };

  // An event has no one assigned and sits on no list yet: what was said or picked of those stays unused.
  const unused = !read.time ? [] : [
    ...read.tokens.filter(token => token.kind === 'person' || token.kind === 'list' || token.kind === 'project').map(token => token.text),
    ...(whom && !read.assignee ? [people.find(person => person.principal === whom)?.name ?? 'the person picked'] : []),
  ];
  const eventWhen = read.time ? `${dueLabel(when || now, now).text} ${read.time.at}${read.time.until ? `–${read.time.until}` : ''}` : '';

  const submit = () => {
    if (!read.title || !list) return;
    if (read.time) {
      onAddEvent(list, { title: read.title, allDay: false, ...timedSpan(when || now, read.time.at, read.time.until), timeZone: viewerTimeZone() });
      setAdded(`Added “${read.title}” to the calendar, ${eventWhen}.`);
    } else onAdd(list, {
      title: read.title,
      // A repeat counts from a date: without one, it starts today.
      ...(repeats ? { due: when || now, recurrence: read.recurrence ?? { frequency: repeats, interval: 1 } } : { due: when || null }),
      ...(whom ? { assignee: whom } : {}),
      ...(read.listId ? { listId: read.listId } : {}),
      ...(read.projectId ? { projectId: read.projectId } : {}),
      // A day to show from after the day it is due says nothing a due date does not.
      ...(read.showFrom && (repeats || when ? read.showFrom <= (when || now) : true) ? { showFrom: read.showFrom } : {}),
      ...(read.showBefore ? { showBefore: read.showBefore } : {}),
    });
    setTitle(''); setCaret(0); setIgnored(new Set()); setDue(''); setFrequency(''); setAssignee(''); setPickedProject(null);
    input.current?.focus();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // Enter or Tab that confirms what an input method is composing is not a choice of suggestion.
    if (!offering || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlight(at => (at + (e.key === 'ArrowDown' ? 1 : offers.length - 1)) % offers.length);
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      accept(offers[Math.min(highlight, offers.length - 1)]!);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setClosed(true);
    }
  };
  const track = (e: SyntheticEvent<HTMLInputElement>) => setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length);

  return <form onSubmit={e => { e.preventDefault(); submit(); }} className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
    <div className="relative min-w-48 flex-1">
      <Input ref={input} value={title} placeholder={inProject ? 'Add a step, e.g. “Hyra släp på lördag +Anna”' : 'Add a task, e.g. “Order Starlink tomorrow +Anna”'} aria-label="New task" maxLength={500}
        role="combobox" aria-expanded={offering} aria-autocomplete="list" aria-controls={offering ? 'quick-add-offers' : undefined}
        aria-activedescendant={offering ? `quick-add-offer-${Math.min(highlight, offers.length - 1)}` : undefined}
        onChange={e => {
          const value = e.currentTarget.value, lower = value.toLowerCase();
          setTitle(value); track(e); setClosed(false); setHighlight(0); setAdded(null);
          // Words turned back into text are read again once they have left the title and come back.
          setIgnored(current => {
            const kept = [...current].filter(key => lower.includes(key.slice(key.indexOf(':') + 1)));
            return kept.length === current.size ? current : new Set(kept);
          });
        }}
        onSelect={track} onKeyDown={onKeyDown} onBlur={() => setClosed(true)} onFocus={() => setClosed(false)} />
      {offering ? <ul id="quick-add-offers" role="listbox" aria-label={typing.kind === 'person' ? 'People' : typing.kind === 'project' ? 'Projects' : 'Lists'}
        className="absolute left-0 top-full z-20 mt-1 max-h-60 w-64 overflow-y-auto rounded-md border bg-popover p-1 text-sm shadow-md">
        {offers.map((offer, at) => <li key={offer.key} id={`quick-add-offer-${at}`} role="option" aria-selected={at === highlight}
          // Chosen before the field loses focus, which would close the list.
          onMouseDown={e => { e.preventDefault(); accept(offer); }}
          className={cn('flex cursor-pointer items-center gap-2 rounded px-2 py-1.5', at === highlight && 'bg-accent')}>
          <span aria-hidden className="contents">{typing.kind === 'person' ? <PersonAvatar name={offer.name} size="xs" className="ring-0" /> : <Icon name={typing.kind === 'project' ? 'folder' : 'hash'} size={14} />}</span>
          <span className="truncate">{offer.name}</span>
        </li>)}
      </ul> : null}
    </div>
    {chooseSpace ? <select aria-label="Space" value={choice?.key ?? list!.key} className={cn(FIELD, 'min-w-0 max-w-44')}
      onChange={e => { const next = lists.find(l => l.key === e.currentTarget.value); if (next) setPicked({ key: next.key, name: next.name }); setAssignee(''); }}>
      {lists.map(l => <option key={l.key} value={l.key}>{l.name}</option>)}
      {choice && !list ? <option value={choice.key}>{choice.name} (not available)</option> : null}
    </select> : null}
    <AssigneeSelect value={whom} onChange={next => { unsay('person'); setAssignee(next); }} people={list?.people ?? []} me={list?.me ?? null} disabled={!list} className="max-w-44" />
    <Input type="date" value={when} onChange={e => { unsay('date'); setDue(e.currentTarget.value); }}
      aria-label="Due date" className="w-40" />
    <RepeatSelect value={repeats} onChange={next => { unsay('repeat'); setFrequency(next); if (next && !when) setDue(now); }} />
    <Button type="submit" size="sm" disabled={!read.title || !list}>
      <Icon name={read.time ? 'calendar-plus' : 'plus'} size={15} /> {read.time ? 'Add to calendar' : 'Add'}
    </Button>
    {read.tokens.length > 0 ? <ul aria-label="Read from the title" className="flex basis-full flex-wrap gap-1.5">
      {read.tokens.map(token => <li key={`${token.kind}:${token.start}`}>
        <button type="button" onClick={() => setIgnored(current => new Set(current).add(tokenKey(token)))}
          aria-label={`${tokenLabel(token, now)}, from “${token.text}”. Keep as text`} title={`Keep “${token.text}” as text`}
          className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary hover:bg-primary/15">
          {token.kind === 'person' ? <PersonAvatar name={token.name} size="xs" className="ring-0" />
            : <Icon name={token.kind === 'date' ? 'calendar' : token.kind === 'repeat' ? 'repeat' : token.kind === 'time' ? 'clock' : token.kind === 'show' ? 'eye'
              : token.kind === 'project' ? 'folder' : token.kind === 'store' ? 'shopping-cart' : 'hash'} size={12} />}
          {tokenLabel(token, now)}
          <Icon name="x" size={12} className="opacity-60" />
        </button>
      </li>)}
    </ul> : null}
    {read.time ? <p className="basis-full text-xs text-muted-foreground">
      An appointment: it goes to the calendar, {eventWhen}.{unused.length ? ` Events have no one assigned or list yet, so ${unused.join(' and ')} is left out.` : ''}
    </p> : added ? <p role="status" className="basis-full text-xs text-muted-foreground">{added}</p> : null}
  </form>;
}

/** When a task with a due date shows, in words: "3 days before it’s due", or shorter, "3 days before". */
const showAhead = (days: number, short = false) => (days === 0 ? (short ? 'same day' : 'on the day it’s due')
  : `${days % 7 === 0 ? `${days / 7} ${days === 7 ? 'week' : 'weeks'}` : `${days} ${days === 1 ? 'day' : 'days'}`} before${short ? '' : ' it’s due'}`);

/** The lead times offered by name; anything else is Custom. */
const SHOW_PRESETS = [['P0D', 'Same day'], ['P3D', '3 days before'], ['P1W', '1 week before'], ['P2W', '2 weeks before']] as const;
/** What the Show field holds: the space's rule (''), a lead time by name, a custom one, a day, or always. */
type ShowChoice = '' | (typeof SHOW_PRESETS)[number][0] | 'custom' | 'date' | typeof SHOW_ALWAYS;
function showChoiceOf(task: Task): ShowChoice {
  if (task.showFrom) return 'date';
  if (!task.showBefore) return '';
  if (task.showBefore === SHOW_ALWAYS) return SHOW_ALWAYS;
  const days = leadDays(task.showBefore);
  return SHOW_PRESETS.find(([value]) => leadDays(value) === days)?.[0] ?? 'custom';
}
/** What the Show field means for this task, in a sentence. */
function showHint(show: ShowChoice, due: string, days: number, spaceDays: number, repeats: boolean): string {
  if (show === SHOW_ALWAYS) return 'Never waits in Later.';
  if (show === 'date') return `Waits in Later until then.${repeats ? ' The next one keeps the same lead.' : ''}`;
  const lead = show === '' ? spaceDays : show === 'custom' ? days : leadDays(show) ?? spaceDays;
  if (!due) return 'Shows now: it has no due date.';
  if (!Number.isInteger(lead) || lead < 0) return '';
  const on = addDays(due, -lead);
  return `Shows ${on <= today() ? 'now' : `on ${formatDay(on)}`}, ${showAhead(lead)}.${repeats ? ' Each repeat shows as long before its own due date.' : ''}`;
}

/** What a new task's title is read for: everything but where to buy, which is for things to buy. */
const QUICK_TASK_KINDS: ReadonlySet<QuickKind> = new Set(['date', 'time', 'repeat', 'person', 'list', 'project', 'show']);

/** What a part read from the title says, as its chip reads. */
export function tokenLabel(token: QuickToken, now: string): string {
  switch (token.kind) {
    case 'date': return dueLabel(token.due, now).text;
    case 'time': return token.until ? `${token.at}–${token.until}` : token.at;
    case 'repeat': return token.due ? `${repeatLabel(token.recurrence)} from ${dueLabel(token.due, now).text}` : repeatLabel(token.recurrence);
    case 'person': return token.name;
    case 'list': return token.name;
    case 'project': return token.name;
    case 'store': return token.storeId ? `Only at ${token.name}` : token.name;
    case 'show': return token.showFrom ? showsOn(token.showFrom, now)
      : token.showBefore === SHOW_ALWAYS ? 'Always shows' : `Shows ${showAhead(leadDays(token.showBefore ?? 'P0D') ?? 0, true)}`;
  }
}

/**
 * One task, opened: change its title, date, repeat, notes and who it is assigned to, or remove
 * it. Read-only for a viewer. `people` are the people of the task's own space.
 */
export function TaskDialog({
  task, canWrite, people = [], me = null, spaceName, lists = [], settings, projects = [], stores = [], copyKey, other, parent = null, onOpenTask,
  onClose, onSave, onDelete,
}: {
  task: Task; canWrite: boolean; people?: readonly TaskPerson[]; me?: string | null;
  /** The projects of the task's space, to put it in one. */
  projects?: readonly Project[];
  /** The stores of the task's space, to pin a thing to buy to one. */
  stores?: readonly Store[];
  /** Where the task's space keeps its copy, and where its changes go when it is not the space on screen. */
  copyKey?: string; other?: OtherSpace;
  /** The task this one is a step of, when it is one. */
  parent?: Task | null;
  /** Open another task in its place: a step, or the task a step belongs to. */
  onOpenTask?: (task: Task) => void;
  /** How far ahead the task's space looks, to say when a task with no show-from date shows. */
  settings?: TaskSettings;
  /** The lists of the task's space beside its own, to move it between. */
  lists?: readonly ListInfo[];
  /** Said when the task is shown among other spaces' tasks. */
  spaceName?: string;
  onClose: () => void; onSave: (change: TaskChange) => void; onDelete: () => void;
}) {
  const [title, setTitle] = useState(task.title);
  const [due, setDue] = useState(task.due ?? '');
  const [show, setShow] = useState<ShowChoice>(() => showChoiceOf(task));
  const [showFrom, setShowFrom] = useState(task.showFrom ?? '');
  const [showDays, setShowDays] = useState(() => String((task.showBefore && leadDays(task.showBefore)) ?? settings?.showDaysBefore ?? DEFAULT_SHOW_DAYS_BEFORE));
  const [notes, setNotes] = useState(task.notes);
  const [frequency, setFrequency] = useState<TaskFrequency | ''>(task.recurrence?.frequency ?? '');
  const [every, setEvery] = useState(String(task.recurrence?.interval ?? 1));
  const [assignee, setAssignee] = useState(task.assignee ?? '');
  const [listId, setListId] = useState(task.listId ?? '');
  const [projectId, setProjectId] = useState(task.projectId ?? '');
  const [milestone, setMilestone] = useState(task.milestone);
  const [storeType, setStoreType] = useState(task.storeType ?? '');
  const [storeId, setStoreId] = useState(task.storeId ?? '');
  const [chosenStatus, setStatus] = useState<TaskStatus>(task.status);
  // A step goes with its task: its list and project are its task's.
  const isStep = task.parentId !== null;
  // A thing to buy says where; a to-do does not.
  const toBuy = lists.some(l => l.id === (listId || null) && l.kind === 'shopping');
  const [error, setError] = useState<string | null>(null);
  // Ticked off: the repeat has gone on to the next task (or is about to, while the tick is saved).
  const movedOn = task.nextTaskId !== null || (task.status === 'completed' && task.recurrence !== null);
  const save = (finish?: 'completed') => {
    const status = finish ?? chosenStatus;
    const trimmed = title.trim();
    if (!canWrite || !trimmed) return;
    // One rule at a time: a day of its own, a lead time of its own, or the space's.
    const lead = Number(showDays);
    if (show === 'custom' && (showDays.trim() === '' || !Number.isInteger(lead) || lead < 0 || lead > MAX_SHOW_DAYS_BEFORE)) {
      setError(`Show it 0 to ${MAX_SHOW_DAYS_BEFORE} days before it’s due.`); return;
    }
    if (show === 'date' && !showFrom) { setError('Pick the day it shows from.'); return; }
    if (show === 'date' && due && showFrom > due) { setError('Show it from a day on or before it’s due.'); return; }
    const nextFrom = show === 'date' ? showFrom : null;
    const nextBefore = show === '' || show === 'date' ? null : show === 'custom' ? leadOf(lead) : show;
    const interval = Number(every);
    if (frequency && !movedOn) {
      if (!due) { setError('A repeating task needs a due date.'); return; }
      if (!Number.isInteger(interval) || interval < 1 || interval > MAX_INTERVAL) { setError(`Repeat every 1 to ${MAX_INTERVAL} ${REPEATS[frequency].units}.`); return; }
    }
    // Sent only when changed here, so saving anything else never writes the repeat back.
    const recurrence = frequency ? { frequency, interval } : null;
    const repeatChanged = !movedOn && (recurrence?.frequency !== task.recurrence?.frequency || recurrence?.interval !== task.recurrence?.interval);
    // The same for who it is assigned to: an edit of the rest cannot undo a handover made meanwhile.
    const reassigned = (assignee || null) !== task.assignee;
    const moved = (listId || null) !== task.listId;
    const progressed = status !== task.status;
    const deferred = nextFrom !== task.showFrom;
    const led = nextBefore !== task.showBefore;
    const nextProject = projectId || null;
    const regrouped = nextProject !== task.projectId;
    const marked = (nextProject !== null && milestone) !== task.milestone;
    const nextType = (toBuy ? storeType || null : task.storeType) as StoreType | null;
    const nextStore = toBuy ? storeId || null : task.storeId;
    const placed = nextType !== task.storeType || nextStore !== task.storeId;
    if (trimmed === task.title && (due || null) === task.due && notes === task.notes && !repeatChanged && !reassigned && !moved && !progressed && !deferred && !led
      && !regrouped && !marked && !placed) onClose();
    else onSave({
      ...(regrouped ? { projectId: nextProject } : {}), ...(marked ? { milestone: nextProject !== null && milestone } : {}),
      ...(nextType !== task.storeType ? { storeType: nextType } : {}), ...(nextStore !== task.storeId ? { storeId: nextStore } : {}),
      title: trimmed, due: due || null, notes, ...(repeatChanged ? { recurrence } : {}), ...(reassigned ? { assignee: assignee || null } : {}),
      ...(moved ? { listId: listId || null } : {}), ...(progressed ? { status } : {}), ...(deferred ? { showFrom: nextFrom } : {}),
      ...(led ? { showBefore: nextBefore } : {}),
    });
  };
  return <Dialog open onOpenChange={next => { if (!next) onClose(); }}>
    <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>{canWrite ? 'Edit task' : 'Task'}</DialogTitle>
        <DialogDescription>Everyone in {spaceName ?? 'this space'} sees this task.</DialogDescription>
      </DialogHeader>
      <form noValidate onSubmit={e => { e.preventDefault(); save(); }} className="space-y-3">
        <label className="block space-y-1 text-sm"><span className="font-medium">Title</span>
          <Input autoFocus value={title} onChange={e => setTitle(e.currentTarget.value)} maxLength={500} disabled={!canWrite} /></label>
        <label className="block space-y-1 text-sm"><span className="font-medium">Status</span>
          <select aria-label="Status" value={chosenStatus} disabled={!canWrite} onChange={e => setStatus(e.currentTarget.value as TaskStatus)} className={cn(FIELD, 'block w-full')}>
            {BOARD_COLUMNS.map(c => <option key={c.status} value={c.status}>{c.name}</option>)}
            {task.status === 'cancelled' ? <option value="cancelled">Cancelled</option> : null}
          </select></label>
        <div className="space-y-1 text-sm">
          <div className="grid grid-cols-2 gap-2">
            <label className="block space-y-1"><span className="font-medium">Due</span>
              <Input type="date" value={due} onChange={e => { setDue(e.currentTarget.value); setError(null); }} disabled={!canWrite} /></label>
            <label className="block space-y-1"><span className="font-medium">Show</span>
              <select aria-label="Show" value={show} disabled={!canWrite} onChange={e => { setShow(e.currentTarget.value as ShowChoice); setError(null); }} className={cn(FIELD, 'block w-full')}>
                <option value="">{`Space default (${showAhead(settings?.showDaysBefore ?? DEFAULT_SHOW_DAYS_BEFORE, true)})`}</option>
                {SHOW_PRESETS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                <option value="custom">Custom…</option>
                <option value="date">On a date…</option>
                <option value={SHOW_ALWAYS}>Always</option>
              </select></label>
          </div>
          {show === 'custom' ? <label className="flex items-center gap-2">
            <Input type="number" min={0} max={MAX_SHOW_DAYS_BEFORE} value={showDays} onChange={e => { setShowDays(e.currentTarget.value); setError(null); }}
              disabled={!canWrite} aria-label="Days before due" className="w-20" />days before it’s due</label> : null}
          {show === 'date' ? <label className="flex items-center gap-2">Shows from
            <Input type="date" value={showFrom} max={due || undefined} onChange={e => { setShowFrom(e.currentTarget.value); setError(null); }}
              disabled={!canWrite} aria-label="Show from" className="w-44" /></label> : null}
          <p className="text-muted-foreground">{showHint(show, due, Number(showDays), settings?.showDaysBefore ?? DEFAULT_SHOW_DAYS_BEFORE, task.recurrence !== null)}</p>
        </div>
        {movedOn ? (task.recurrence ? <p className="text-sm text-muted-foreground">Repeats: {repeatLabel(task.recurrence)}. The next one is on the list; change the repeat there.</p> : null)
          : <div className="space-y-1 text-sm">
            <span className="font-medium">Repeat</span>
            <div className="flex flex-wrap items-center gap-2">
              <RepeatSelect value={frequency} disabled={!canWrite} className="min-w-40 flex-1"
                onChange={next => { setFrequency(next); setError(null); if (next && !due) setDue(today()); }} />
              {frequency ? <label className="flex items-center gap-2">every
                <Input type="number" min={1} max={MAX_INTERVAL} value={every} onChange={e => { setEvery(e.currentTarget.value); setError(null); }}
                  disabled={!canWrite} aria-label="Repeat interval" className="w-16" />
                {REPEATS[frequency].units}</label> : null}
            </div>
            {frequency && canWrite ? <p className="text-muted-foreground">Ticking it off adds the next one. Deleting it stops the repeat.</p> : null}
          </div>}
        <label className="block space-y-1 text-sm"><span className="font-medium">Assigned to</span>
          <AssigneeSelect value={assignee} onChange={setAssignee} people={people} me={me} disabled={!canWrite} className="block w-full" /></label>
        {lists.length > 0 ? <label className="block space-y-1 text-sm"><span className="font-medium">List</span>
          <select aria-label="List" value={listId} disabled={!canWrite || isStep} title={isStep ? 'A step is on its task’s list' : undefined} onChange={e => setListId(e.currentTarget.value)} className={cn(FIELD, 'block w-full')}>
            <option value="">Tasks</option>
            {lists.map(l => <option key={l.id} value={l.id}>{l.projectId ? `${l.name} (project, to buy)` : l.name}</option>)}
            {listId && !lists.some(l => l.id === listId) ? <option value={listId}>A list no longer there</option> : null}
          </select></label> : null}
        {projects.length > 0 || task.projectId ? <div className="space-y-1 text-sm">
          <label className="block space-y-1"><span className="font-medium">Project</span>
            <select aria-label="Project" value={projectId} disabled={!canWrite || isStep} title={isStep ? 'A step is in its task’s project' : undefined} onChange={e => setProjectId(e.currentTarget.value)} className={cn(FIELD, 'block w-full')}>
              <option value="">No project</option>
              {projects.map(p => <option key={p.id} value={p.id}>{p.emoji ? `${p.emoji} ` : ''}{p.name}</option>)}
              {projectId && !projects.some(p => p.id === projectId) ? <option value={projectId}>A project no longer there</option> : null}
            </select></label>
          {projectId && !toBuy ? <label className="flex items-center gap-2">
            <Checkbox checked={milestone} disabled={!canWrite || isStep} onCheckedChange={value => setMilestone(value === true)} aria-label="Milestone" />
            A milestone: a point in the project, shown on its timeline</label> : null}
        </div> : null}
        {toBuy ? <div className="grid grid-cols-2 gap-2 text-sm">
          <label className="block space-y-1"><span className="font-medium">Where to buy</span>
            <select aria-label="Where to buy" value={storeType} disabled={!canWrite} onChange={e => setStoreType(e.currentTarget.value)} className={cn(FIELD, 'block w-full')}>
              <option value="">Not said</option>
              {STORE_TYPES.map(type => <option key={type} value={type}>{STORE_TYPE_NAMES[type].en}</option>)}
            </select></label>
          <label className="block space-y-1"><span className="font-medium">Only at</span>
            <select aria-label="Only at" value={storeId} disabled={!canWrite} onChange={e => setStoreId(e.currentTarget.value)} className={cn(FIELD, 'block w-full')}>
              <option value="">Any store</option>
              {stores.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              {storeId && !stores.some(s => s.id === storeId) ? <option value={storeId}>A store no longer there</option> : null}
            </select></label>
        </div> : null}
        <label className="block space-y-1 text-sm"><span className="font-medium">Notes</span>
          <textarea value={notes} onChange={e => setNotes(e.currentTarget.value)} maxLength={10_000} rows={4} disabled={!canWrite}
            className="w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50" /></label>
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <DialogFooter className="gap-2 sm:justify-between">
          {canWrite ? <Button type="button" variant="outline" size="sm" onClick={onDelete}><Icon name="trash" size={14} /> Delete</Button> : <span />}
          <div className="flex gap-2">
            <Button type="button" variant="outline" size="sm" onClick={onClose}>{canWrite ? 'Cancel' : 'Close'}</Button>
            {canWrite ? <Button type="submit" size="sm" disabled={!title.trim()}>Save</Button> : null}
          </div>
        </DialogFooter>
      </form>
      <TaskWork task={task} canWrite={canWrite} people={people} me={me} lists={lists} parent={parent}
        space={{ copyKey: copyKey ?? hereKey(), other }} onOpenTask={onOpenTask} onComplete={() => save('completed')} />
    </DialogContent>
  </Dialog>;
}

/** A new list, or one of the space's opened: its name, what it holds, or removing it with what is on it. */
function ListDialog({ list, onClose, onCreate, onSave, onDelete }: {
  list: ListInfo | null;
  onClose: () => void;
  onCreate: (name: string, kind: TaskListKind) => void;
  onSave: (list: ListInfo, change: { name?: string; kind?: TaskListKind }) => void;
  onDelete: (list: ListInfo) => void;
}) {
  const [name, setName] = useState(list?.name ?? '');
  const [kind, setKind] = useState<TaskListKind>(list?.kind ?? 'tasks');
  const [confirming, setConfirming] = useState(false);
  const save = () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    if (!list) { onCreate(trimmed, kind); return; }
    if (trimmed === list.name && kind === list.kind) { onClose(); return; }
    onSave(list, { ...(trimmed !== list.name ? { name: trimmed } : {}), ...(kind !== list.kind ? { kind } : {}) });
  };
  return <Dialog open onOpenChange={next => { if (!next) onClose(); }}>
    <DialogContent className="sm:max-w-sm">
      <DialogHeader>
        <DialogTitle>{list ? 'Edit list' : 'New list'}</DialogTitle>
        <DialogDescription>Everyone in this space sees the same lists.</DialogDescription>
      </DialogHeader>
      <form noValidate onSubmit={e => { e.preventDefault(); save(); }} className="space-y-3">
        <label className="block space-y-1 text-sm"><span className="font-medium">Name</span>
          <Input autoFocus value={name} onChange={e => setName(e.currentTarget.value)} maxLength={100} placeholder={kind === 'shopping' ? 'Groceries' : 'Errands'} /></label>
        <fieldset className="space-y-1 text-sm">
          <legend className="font-medium">Kind</legend>
          {([['tasks', 'To-do list', 'Things to do, with dates, repeats and people.'],
            ['shopping', 'Shopping list', 'Things to buy. Suggests what you usually buy once it is about time again.']] as const).map(([value, label, hint]) =>
            <label key={value} className="flex items-start gap-2 rounded-md px-1 py-1">
              <input type="radio" name="list-kind" value={value} checked={kind === value} onChange={() => setKind(value)} className="mt-1" />
              <span><span className="block">{label}</span><span className="block text-muted-foreground">{hint}</span></span>
            </label>)}
        </fieldset>
        {confirming && list ? <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
          Remove “{list.name}” and everything on it ({list.openCount} open)? This cannot be undone here.
        </p> : null}
        <DialogFooter className="gap-2 sm:justify-between">
          {list ? <Button type="button" variant="outline" size="sm" onClick={() => (confirming ? onDelete(list) : setConfirming(true))}>
            <Icon name="trash" size={14} /> {confirming ? 'Remove list' : 'Delete'}
          </Button> : <span />}
          <div className="flex gap-2">
            <Button type="button" variant="outline" size="sm" onClick={onClose}>Cancel</Button>
            <Button type="submit" size="sm" disabled={!name.trim()}>{list ? 'Save' : 'Create'}</Button>
          </div>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
