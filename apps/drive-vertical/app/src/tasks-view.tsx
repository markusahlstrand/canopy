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
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Button, Checkbox, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Icon, Input, PersonAvatar, cn,
} from '@canopy/ui';
import { listAllTasks, listPeople, listTasks, type NewTask, type Site, type Task, type TaskChange, type TaskFrequency, type TaskPerson } from './api';
import { dueLabel, REPEATS, repeatLabel, today } from './schedule-dates';
import { isPlaceholder, usePatches, useSettled } from './pending-writes';
import { landedSchedule, patchTasks, savingScheduleIds, scheduleErrorText, scheduleWrites, type OtherSpace, type SchedulePatch } from './schedule-writes';
import { SavingMark } from './save-status';

const FIELD = 'h-9 rounded-md border border-input bg-transparent px-2 text-sm shadow-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50';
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
  tasks: Task[];
  people: TaskPerson[];
}

type TaskScope = 'here' | 'all';
const SCOPE_KEY = 'canopy.tasks.scope';
function storedScope(): TaskScope {
  try { return localStorage.getItem(SCOPE_KEY) === 'all' ? 'all' : 'here'; } catch { return 'here'; }
}

const finished = (task: Task) => task.status === 'completed' || task.status === 'cancelled';

/** `sites` are the spaces this login can enter: with more than one, the list offers to read them all. */
export function TasksView({ sites }: { sites?: readonly Site[] | null } = {}) {
  // What the server last said; what is drawn is this with the unsaved changes over it.
  const [listed, setLists] = useState<SpaceList[] | null>(null);
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [scope, setScope] = useState<TaskScope>(storedScope);
  const [showDone, setShowDone] = useState(false);
  const [onlyMine, setOnlyMine] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ task: Task; key: string } | null>(null);
  // Ticked off here since the last read: they stay where they were, struck through, until the
  // list is read again — a row that vanishes under the pointer cannot be unticked.
  const [lingering, setLingering] = useState<ReadonlySet<string>>(new Set());
  const reads = useRef(0);
  const reading = useRef(false);
  // This space's people, read once: a save re-reads the tasks, not who is here.
  const roster = useRef<Promise<TaskPerson[]> | null>(null);
  const patches = usePatches<SchedulePatch>('schedule');
  const lists = useMemo(() => listed && listed.map(list => ({ ...list, tasks: patchTasks(list.tasks, patches, list.other?.slug) })), [listed, patches]);
  const saving = useMemo(() => savingScheduleIds(patches), [patches]);

  const reload = useCallback(async () => {
    const read = ++reads.current;
    reading.current = true;
    const show = showDone ? 'all' : 'open';
    try {
      let next: SpaceList[], missing: string[] = [];
      if (scope === 'all') {
        const result = await listAllTasks(show);
        missing = result.unavailable;
        next = result.spaces.map(space => ({
          key: space.slug, name: space.name, icon: space.icon, color: space.color,
          ...(space.current ? {} : { other: { slug: space.slug, name: space.name } }),
          me: space.me, canWrite: space.canWrite, tasks: space.tasks, people: space.people,
        }));
      } else {
        roster.current ??= listPeople().then(result => result.people, () => { roster.current = null; return []; });
        const [result, people] = await Promise.all([listTasks(show), roster.current]);
        next = [{ key: 'here', name: 'This space', me: result.me ?? null, canWrite: result.canWrite, tasks: result.tasks, people }];
      }
      if (read !== reads.current) return;
      setLists(next);
      setUnavailable(missing);
      setLingering(new Set());
    } catch (e) {
      if (read === reads.current) { setLists(current => current ?? []); setError(scheduleErrorText(e, 'task')); }
    } finally {
      if (read === reads.current) reading.current = false;
    }
  }, [showDone, scope]);
  useEffect(() => { void reload(); }, [reload]);

  useSettled<SchedulePatch>('schedule', (patch, outcome) => {
    if (outcome.ok) {
      const landed = landedSchedule(patch, outcome.value);
      setLists(current => current && current.map(list => ({ ...list, tasks: patchTasks(list.tasks, landed, list.other?.slug) })));
    }
    // A saved tick is not read back, or the row would leave from under the pointer. A read
    // already on its way began before the save, so it is asked again.
    const ticked = patch.kind === 'task-change' && patch.change.status !== undefined;
    if (!outcome.ok || !ticked || reading.current) void reload();
  });

  const choose = (next: TaskScope) => {
    if (next === scope) return;
    try { localStorage.setItem(SCOPE_KEY, next); } catch { /* The choice holds for this visit. */ }
    setError(null); setEditing(null); setLists(null); setUnavailable([]);
    setScope(next);
  };

  const toggle = (list: SpaceList, task: Task) => {
    const status = task.status === 'completed' ? 'needs-action' : 'completed';
    setError(null);
    if (status === 'completed') setLingering(current => new Set(current).add(task.id));
    void scheduleWrites.changeTask(task, { status }, `Mark “${task.title}” as ${status === 'completed' ? 'done' : 'not done'}`, list.other);
  };

  const all = scope === 'all';
  const shown = (lists ?? []).map(list => {
    const tasks = onlyMine ? list.tasks.filter(task => task.assignee !== null && task.assignee === list.me) : list.tasks;
    return {
      list,
      open: tasks.filter(t => !finished(t) || lingering.has(t.id)),
      done: tasks.filter(t => finished(t) && !lingering.has(t.id)),
    };
  });
  const empty = shown.every(({ open, done }) => open.length === 0 && done.length === 0);
  const writable = (lists ?? []).filter(list => list.canWrite);
  const canWrite = writable.length > 0;
  const edited = editing && lists?.find(list => list.key === editing.key);
  const rows = (list: SpaceList, tasks: Task[]) => <TaskList tasks={tasks} saving={saving} list={list}
    onToggle={task => toggle(list, task)} onOpen={task => setEditing({ task, key: list.key })} />;

  return <section aria-label="Tasks" className="flex min-h-0 min-w-0 flex-1 flex-col rounded-lg border bg-card">
    <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-3">
      <Icon name="check-square" size={18} className="-mr-2" />
      <h2 className="min-w-0 flex-1 truncate font-medium">Tasks</h2>
      {/* One space decides nothing: the choice is offered once there is more than one to read. */}
      {all || (sites?.length ?? 0) > 1 ? <div role="group" aria-label="Which tasks" className="flex rounded-md border p-0.5">
        {([['here', 'This space'], ['all', 'All spaces']] as const).map(([value, label]) =>
          <button key={value} type="button" aria-pressed={scope === value} onClick={() => choose(value)}
            className={cn('rounded px-2.5 py-1 text-sm', scope === value ? 'bg-accent font-medium' : 'text-muted-foreground hover:text-foreground')}>{label}</button>)}
      </div> : null}
      <label className="flex items-center gap-2 text-sm text-muted-foreground">
        <Checkbox checked={onlyMine} onCheckedChange={value => setOnlyMine(value === true)} aria-label="Assigned to me" />
        Assigned to me
      </label>
      <label className="flex items-center gap-2 text-sm text-muted-foreground">
        <Checkbox checked={showDone} onCheckedChange={value => setShowDone(value === true)} aria-label="Show completed" />
        Show completed
      </label>
    </header>
    {canWrite ? <NewTaskForm lists={writable} chooseSpace={all}
      onAdd={(list, input) => { setError(null); void scheduleWrites.addTask(input, list.other); }} /> : null}
    {error ? <p role="alert" className="mx-4 mt-3 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p> : null}
    {unavailable.length ? <p role="status" className="mx-4 mt-3 rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
      Tasks in {unavailable.join(', ')} could not be read just now, so they are missing from this list.
    </p> : null}
    <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
      {lists === null ? <p role="status" className="px-2 py-4 text-sm text-muted-foreground">Loading tasks…</p>
        : empty ? <div className="grid place-items-center gap-2 px-4 py-12 text-center">
          <Icon name="check-square" size={28} className="text-muted-foreground" />
          <p className="font-medium">{onlyMine ? 'Nothing assigned to you' : 'Nothing to do'}</p>
          <p className="max-w-sm text-sm text-muted-foreground">{onlyMine ? `Tasks assigned to you in ${all ? 'any of your spaces' : 'this space'} show up here.`
            : all ? 'Tasks from every space you are in show up here.'
            : canWrite ? 'Add the first task above. Everyone in this space sees the same list.' : 'When someone adds a task to this space, it shows up here.'}</p>
        </div>
        : all ? shown.filter(({ open, done }) => open.length + done.length > 0).map(({ list, open, done }) =>
          <section key={list.key} aria-label={list.name} className="pb-3">
            <h3 className="flex items-center gap-2 px-2 pb-1 pt-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
              <span aria-hidden className="size-2 rounded-full bg-muted-foreground" style={list.color ? { background: list.color } : undefined} />
              <span className="truncate">{list.name}</span>
            </h3>
            {rows(list, [...open, ...done])}
          </section>)
        : shown.map(({ list, open, done }) => <div key={list.key}>
          {rows(list, open)}
          {showDone && done.length > 0 ? <>
            <h3 className="px-2 pb-1 pt-4 text-xs font-medium uppercase tracking-wide text-muted-foreground">Completed</h3>
            {rows(list, done)}
          </> : null}
        </div>)}
    </div>
    {editing && edited ? <TaskDialog task={editing.task} canWrite={edited.canWrite} people={edited.people} me={edited.me} spaceName={all ? edited.name : undefined}
      onClose={() => setEditing(null)}
      onSave={change => { void scheduleWrites.changeTask(editing.task, change, undefined, edited.other); setEditing(null); }}
      onDelete={() => { void scheduleWrites.removeTask(editing.task, edited.other); setEditing(null); }} /> : null}
  </section>;
}

function TaskList({ tasks, saving, list, onToggle, onOpen }: {
  tasks: Task[]; saving: ReadonlySet<string>; list: SpaceList; onToggle: (task: Task) => void; onOpen: (task: Task) => void;
}) {
  return <ul className="flex flex-col">
    {tasks.map(task => {
      const done = finished(task);
      // Until the server has named a new task there is nothing to tick or open.
      const unnamed = isPlaceholder(task.id);
      const assignee = task.assignee ? assigneeName(task.assignee, list.people, list.me) : null;
      return <li key={task.id} className="group flex items-center gap-3 rounded-md px-2 py-2 hover:bg-accent/60">
        <Checkbox checked={task.status === 'completed'} disabled={!list.canWrite || unnamed} onCheckedChange={() => onToggle(task)}
          aria-label={`${task.status === 'completed' ? 'Mark as not done' : 'Mark as done'}: ${task.title}`} />
        <button type="button" disabled={unnamed} onClick={() => onOpen(task)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className={cn('truncate text-sm', done && 'text-muted-foreground line-through')}>{task.title}</span>
            {saving.has(task.id) ? <SavingMark /> : null}
          </span>
          {task.notes ? <Icon name="note" size={14} className="shrink-0 text-muted-foreground" aria-label="Has notes" /> : null}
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

/**
 * A new task: what, by when, how often, and for whom. Among several spaces it also asks which one,
 * starting from the one on screen; the people offered follow the space, because a person in one
 * space is someone else in the next.
 */
function NewTaskForm({ lists, chooseSpace, onAdd }: {
  lists: SpaceList[]; chooseSpace: boolean; onAdd: (list: SpaceList, input: NewTask) => void;
}) {
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');
  const [frequency, setFrequency] = useState<TaskFrequency | ''>('');
  // The space the reader picked, by name too: if a later read comes back without it, it is still
  // what they chose, and the task must not quietly go to another space with other readers.
  const [picked, setPicked] = useState<{ key: string; name: string } | null>(null);
  const [assignee, setAssignee] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const choice = chooseSpace ? picked : null;
  const list = choice ? lists.find(l => l.key === choice.key) ?? null : lists.find(l => !l.other) ?? lists[0]!;
  // Someone picked in one space is nobody in another.
  const chosen = list && assignable(list.people, list.me).some(person => person.principal === assignee) ? assignee : '';
  const submit = () => {
    const trimmed = title.trim();
    if (!trimmed || !list) return;
    onAdd(list, {
      title: trimmed,
      // A repeat counts from a date: without one, it starts today.
      ...(frequency ? { due: due || today(), recurrence: { frequency, interval: 1 } } : { due: due || null }),
      ...(chosen ? { assignee: chosen } : {}),
    });
    setTitle(''); setDue(''); setFrequency(''); setAssignee('');
    input.current?.focus();
  };
  return <form onSubmit={e => { e.preventDefault(); submit(); }} className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
    <Input ref={input} value={title} onChange={e => setTitle(e.currentTarget.value)} placeholder="Add a task" aria-label="New task" maxLength={500} className="min-w-48 flex-1" />
    {chooseSpace ? <select aria-label="Space" value={choice?.key ?? list!.key} className={cn(FIELD, 'min-w-0 max-w-44')}
      onChange={e => { const next = lists.find(l => l.key === e.currentTarget.value); if (next) setPicked({ key: next.key, name: next.name }); setAssignee(''); }}>
      {lists.map(l => <option key={l.key} value={l.key}>{l.name}</option>)}
      {choice && !list ? <option value={choice.key}>{choice.name} (not available)</option> : null}
    </select> : null}
    <AssigneeSelect value={chosen} onChange={setAssignee} people={list?.people ?? []} me={list?.me ?? null} disabled={!list} className="max-w-44" />
    <Input type="date" value={due} onChange={e => setDue(e.currentTarget.value)} aria-label="Due date" className="w-40" />
    <RepeatSelect value={frequency} onChange={next => { setFrequency(next); if (next && !due) setDue(today()); }} />
    <Button type="submit" size="sm" disabled={!title.trim() || !list}><Icon name="plus" size={15} /> Add</Button>
  </form>;
}

/**
 * One task, opened: change its title, date, repeat, notes and who it is assigned to, or remove
 * it. Read-only for a viewer. `people` are the people of the task's own space.
 */
export function TaskDialog({ task, canWrite, people = [], me = null, spaceName, onClose, onSave, onDelete }: {
  task: Task; canWrite: boolean; people?: readonly TaskPerson[]; me?: string | null;
  /** Said when the task is shown among other spaces' tasks. */
  spaceName?: string;
  onClose: () => void; onSave: (change: TaskChange) => void; onDelete: () => void;
}) {
  const [title, setTitle] = useState(task.title);
  const [due, setDue] = useState(task.due ?? '');
  const [notes, setNotes] = useState(task.notes);
  const [frequency, setFrequency] = useState<TaskFrequency | ''>(task.recurrence?.frequency ?? '');
  const [every, setEvery] = useState(String(task.recurrence?.interval ?? 1));
  const [assignee, setAssignee] = useState(task.assignee ?? '');
  const [error, setError] = useState<string | null>(null);
  // Ticked off: the repeat has gone on to the next task (or is about to, while the tick is saved).
  const movedOn = task.nextTaskId !== null || (task.status === 'completed' && task.recurrence !== null);
  const save = () => {
    const trimmed = title.trim();
    if (!canWrite || !trimmed) return;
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
    if (trimmed === task.title && (due || null) === task.due && notes === task.notes && !repeatChanged && !reassigned) onClose();
    else onSave({ title: trimmed, due: due || null, notes, ...(repeatChanged ? { recurrence } : {}), ...(reassigned ? { assignee: assignee || null } : {}) });
  };
  return <Dialog open onOpenChange={next => { if (!next) onClose(); }}>
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{canWrite ? 'Edit task' : 'Task'}</DialogTitle>
        <DialogDescription>{task.status === 'completed' ? 'Done.' : 'Open.'} Everyone in {spaceName ?? 'this space'} sees this task.</DialogDescription>
      </DialogHeader>
      <form noValidate onSubmit={e => { e.preventDefault(); save(); }} className="space-y-3">
        <label className="block space-y-1 text-sm"><span className="font-medium">Title</span>
          <Input autoFocus value={title} onChange={e => setTitle(e.currentTarget.value)} maxLength={500} disabled={!canWrite} /></label>
        <label className="block space-y-1 text-sm"><span className="font-medium">Due</span>
          <Input type="date" value={due} onChange={e => { setDue(e.currentTarget.value); setError(null); }} disabled={!canWrite} /></label>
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
    </DialogContent>
  </Dialog>;
}
