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
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Button, Checkbox, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Icon, Input, cn,
} from '@canopy/ui';
import { listTasks, type NewTask, type Task, type TaskChange, type TaskFrequency } from './api';
import { dueLabel, REPEATS, repeatLabel, today } from './schedule-dates';
import { isPlaceholder, usePatches, useSettled } from './pending-writes';
import { landedSchedule, patchTasks, savingScheduleIds, scheduleErrorText, scheduleWrites, type SchedulePatch } from './schedule-writes';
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

export function TasksView() {
  // What the server last said; what is drawn is this with the unsaved changes over it.
  const [listed, setTasks] = useState<Task[] | null>(null);
  const [canWrite, setCanWrite] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Task | null>(null);
  // Ticked off here since the last read: they stay where they were, struck through, until the
  // list is read again — a row that vanishes under the pointer cannot be unticked.
  const [lingering, setLingering] = useState<ReadonlySet<string>>(new Set());
  const reads = useRef(0);
  const reading = useRef(false);
  const patches = usePatches<SchedulePatch>('schedule');
  const tasks = useMemo(() => listed && patchTasks(listed, patches), [listed, patches]);
  const saving = useMemo(() => savingScheduleIds(patches), [patches]);

  const reload = useCallback(async () => {
    const read = ++reads.current;
    reading.current = true;
    try {
      const result = await listTasks(showDone ? 'all' : 'open');
      if (read !== reads.current) return;
      setTasks(result.tasks);
      setCanWrite(result.canWrite);
      setLingering(new Set());
    } catch (e) {
      if (read === reads.current) { setTasks(current => current ?? []); setError(scheduleErrorText(e, 'task')); }
    } finally {
      if (read === reads.current) reading.current = false;
    }
  }, [showDone]);
  useEffect(() => { void reload(); }, [reload]);

  useSettled<SchedulePatch>('schedule', (patch, outcome) => {
    if (outcome.ok) setTasks(current => current && patchTasks(current, landedSchedule(patch, outcome.value)));
    // A saved tick is not read back, or the row would leave from under the pointer. A read
    // already on its way began before the save, so it is asked again.
    const ticked = patch.kind === 'task-change' && patch.change.status !== undefined;
    if (!outcome.ok || !ticked || reading.current) void reload();
  });

  const toggle = (task: Task) => {
    const status = task.status === 'completed' ? 'needs-action' : 'completed';
    setError(null);
    if (status === 'completed') setLingering(current => new Set(current).add(task.id));
    void scheduleWrites.changeTask(task, { status }, `Mark “${task.title}” as ${status === 'completed' ? 'done' : 'not done'}`);
  };

  const finished = (t: Task) => t.status === 'completed' || t.status === 'cancelled';
  const open = tasks?.filter(t => !finished(t) || lingering.has(t.id)) ?? [];
  const done = tasks?.filter(t => finished(t) && !lingering.has(t.id)) ?? [];

  return <section aria-label="Tasks" className="flex min-h-0 min-w-0 flex-1 flex-col rounded-lg border bg-card">
    <header className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
      <Icon name="check-square" size={18} />
      <h2 className="min-w-0 flex-1 truncate font-medium">Tasks</h2>
      <label className="flex items-center gap-2 text-sm text-muted-foreground">
        <Checkbox checked={showDone} onCheckedChange={value => setShowDone(value === true)} aria-label="Show completed" />
        Show completed
      </label>
    </header>
    {canWrite ? <NewTaskForm onAdd={input => { setError(null); void scheduleWrites.addTask(input); }} /> : null}
    {error ? <p role="alert" className="mx-4 mt-3 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p> : null}
    <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
      {tasks === null ? <p role="status" className="px-2 py-4 text-sm text-muted-foreground">Loading tasks…</p>
        : open.length === 0 && done.length === 0 ? <div className="grid place-items-center gap-2 px-4 py-12 text-center">
          <Icon name="check-square" size={28} className="text-muted-foreground" />
          <p className="font-medium">Nothing to do</p>
          <p className="max-w-sm text-sm text-muted-foreground">{canWrite ? 'Add the first task above. Everyone in this space sees the same list.' : 'When someone adds a task to this space, it shows up here.'}</p>
        </div>
        : <>
          <TaskList tasks={open} saving={saving} canWrite={canWrite} onToggle={toggle} onOpen={setEditing} />
          {showDone && done.length > 0 ? <>
            <h3 className="px-2 pb-1 pt-4 text-xs font-medium uppercase tracking-wide text-muted-foreground">Completed</h3>
            <TaskList tasks={done} saving={saving} canWrite={canWrite} onToggle={toggle} onOpen={setEditing} />
          </> : null}
        </>}
    </div>
    {editing ? <TaskDialog task={editing} canWrite={canWrite} onClose={() => setEditing(null)}
      onSave={change => { void scheduleWrites.changeTask(editing, change); setEditing(null); }}
      onDelete={() => { void scheduleWrites.removeTask(editing); setEditing(null); }} /> : null}
  </section>;
}

function TaskList({ tasks, saving, canWrite, onToggle, onOpen }: {
  tasks: Task[]; saving: ReadonlySet<string>; canWrite: boolean; onToggle: (task: Task) => void; onOpen: (task: Task) => void;
}) {
  return <ul className="flex flex-col">
    {tasks.map(task => {
      const done = task.status === 'completed' || task.status === 'cancelled';
      // Until the server has named a new task there is nothing to tick or open.
      const unnamed = isPlaceholder(task.id);
      return <li key={task.id} className="group flex items-center gap-3 rounded-md px-2 py-2 hover:bg-accent/60">
        <Checkbox checked={task.status === 'completed'} disabled={!canWrite || unnamed} onCheckedChange={() => onToggle(task)}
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
          {task.due ? <DueBadge due={task.due} done={done} /> : null}
        </button>
      </li>;
    })}
  </ul>;
}

function NewTaskForm({ onAdd }: { onAdd: (input: NewTask) => void }) {
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');
  const [frequency, setFrequency] = useState<TaskFrequency | ''>('');
  const input = useRef<HTMLInputElement>(null);
  const submit = () => {
    const trimmed = title.trim();
    if (!trimmed) return;
    // A repeat counts from a date: without one, it starts today.
    onAdd(frequency
      ? { title: trimmed, due: due || today(), recurrence: { frequency, interval: 1 } }
      : { title: trimmed, due: due || null });
    setTitle(''); setDue(''); setFrequency('');
    input.current?.focus();
  };
  return <form onSubmit={e => { e.preventDefault(); submit(); }} className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
    <Input ref={input} value={title} onChange={e => setTitle(e.currentTarget.value)} placeholder="Add a task" aria-label="New task" maxLength={500} className="min-w-48 flex-1" />
    <Input type="date" value={due} onChange={e => setDue(e.currentTarget.value)} aria-label="Due date" className="w-40" />
    <RepeatSelect value={frequency} onChange={next => { setFrequency(next); if (next && !due) setDue(today()); }} />
    <Button type="submit" size="sm" disabled={!title.trim()}><Icon name="plus" size={15} /> Add</Button>
  </form>;
}

/** One task, opened: change its title, date, repeat and notes, or remove it. Read-only for a viewer. */
export function TaskDialog({ task, canWrite, onClose, onSave, onDelete }: {
  task: Task; canWrite: boolean; onClose: () => void; onSave: (change: TaskChange) => void; onDelete: () => void;
}) {
  const [title, setTitle] = useState(task.title);
  const [due, setDue] = useState(task.due ?? '');
  const [notes, setNotes] = useState(task.notes);
  const [frequency, setFrequency] = useState<TaskFrequency | ''>(task.recurrence?.frequency ?? '');
  const [every, setEvery] = useState(String(task.recurrence?.interval ?? 1));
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
    if (trimmed === task.title && (due || null) === task.due && notes === task.notes && !repeatChanged) onClose();
    else onSave({ title: trimmed, due: due || null, notes, ...(repeatChanged ? { recurrence } : {}) });
  };
  return <Dialog open onOpenChange={next => { if (!next) onClose(); }}>
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{canWrite ? 'Edit task' : 'Task'}</DialogTitle>
        <DialogDescription>{task.status === 'completed' ? 'Done.' : 'Open.'} Everyone in this space sees this task.</DialogDescription>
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
