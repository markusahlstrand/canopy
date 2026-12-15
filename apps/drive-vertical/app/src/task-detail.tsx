/**
 * What a task holds beyond its fields (`spec/task-work.ts` in `@canopy/scope-drive`): its steps,
 * what it is linked to, and its log. Shown in the task's dialog, below what the dialog saves.
 *
 * Steps are tasks, so ticking, adding and removing one goes through the same queue as any task
 * (`schedule-writes.ts`): it shows at once and is saved behind. A step with a date or a person of
 * its own is also listed on its own, under its date, saying which task it is a step of. When every
 * step is done the dialog offers to tick off the task; it never does so by itself.
 *
 * The log and the links are read from this device's copy of the space's logs (`refreshActivity`,
 * `foldActivity`), so they read offline too, and from the task itself when the server answers,
 * which names a linked document as it is called now. Notes and links are written straight to the
 * server: there is nothing to show of one that was not saved.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Checkbox, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Icon, Input, cn } from '@canopy/ui';
import { allStepsDone, foldActivity, inStepOrder, stepProgress, type TaskActivity as Entry } from '@canopy/scope-drive/spec/model';
import {
  addTaskNote, ApiError, deleteTaskNote, linkTask, reorderSteps, search, unlinkTask,
  type SearchHit, type Task, type TaskLink, type TaskList, type TaskPerson,
} from './api';
import { isPlaceholder, onSettled, usePatches } from './pending-writes';
import { patchTasks, scheduleErrorText, scheduleWrites, type OtherSpace, type SchedulePatch } from './schedule-writes';
import { activityWritten, readTask, refreshActivity, spaceKey, stepsReordered, useSchedule, writeOrigin, type SavedSchedule } from './schedule-store';
import { dueLabel, formatDay, today } from './schedule-dates';
import { parseQuickAdd, type QuickKind } from './quick-add';
import { fileLink } from './file-links';
import { SavingMark } from './save-status';
import { assigneeName, DueBadge } from './tasks-view';

const finished = (task: Pick<Task, 'status'>) => task.status === 'completed' || task.status === 'cancelled';
/** What the quick-add of a step reads: a step has no time, repeat, list, project, store or showing of its own. */
const STEP_KINDS: ReadonlySet<QuickKind> = new Set<QuickKind>(['date', 'person']);

/** Every row of a space's copy that is a step: read as a step, or listed on its own. */
function savedSteps(copy: SavedSchedule | undefined): Task[] {
  if (!copy) return [];
  const by = new Map<string, Task>();
  for (const row of [copy.steps, copy.tasks ?? [], copy.due, ...Object.values(copy.onList), ...Object.values(copy.onProject)].flat()) {
    if (row.parentId === null) continue;
    const known = by.get(row.id);
    if (!known || row.revision > known.revision) by.set(row.id, row);
  }
  return [...by.values()];
}

/** Steps in checklist order; one not saved yet has no place, and goes last. */
const ordered = (steps: readonly Task[]) => [...inStepOrder(steps.filter(s => !isPlaceholder(s.id))), ...steps.filter(s => isPlaceholder(s.id))];

/** The steps of each task of a space as drawn: saved, with the changes still on their way. */
export function stepsFor(copy: SavedSchedule | undefined, patches: readonly SchedulePatch[], slug?: string): Map<string, Task[]> {
  const by = new Map<string, Task[]>();
  // A step being added comes as a new task: it is a step by its parent.
  for (const step of patchTasks(savedSteps(copy), patches, slug).filter(t => t.parentId !== null)) {
    const list = by.get(step.parentId!);
    if (list) list.push(step); else by.set(step.parentId!, [step]);
  }
  for (const [id, list] of by) by.set(id, ordered(list));
  return by;
}

/** Every task a space's copy holds, by id, newest of each: what a step's task is looked up in. */
export function rowsById(copy: SavedSchedule | undefined): Map<string, Task> {
  const by = new Map<string, Task>();
  if (!copy) return by;
  for (const row of [copy.tasks ?? [], copy.due, copy.steps, ...Object.values(copy.onList), ...Object.values(copy.onProject)].flat()) {
    const known = by.get(row.id);
    if (!known || row.revision > known.revision) by.set(row.id, row);
  }
  return by;
}

export function useSteps(copyKey: string, other?: OtherSpace): Map<string, Task[]> {
  const saved = useSchedule();
  const patches = usePatches<SchedulePatch>('schedule');
  const copy = saved.spaces.get(copyKey);
  return useMemo(() => stepsFor(copy, patches, other?.slug), [copy, patches, other?.slug]);
}

/** "2/5" beside a task with steps. */
export function StepProgress({ steps, className }: { steps: readonly Task[] | undefined; className?: string }) {
  if (!steps?.length) return null;
  const { done, total } = stepProgress(steps);
  return <span aria-label={`${done} of ${total} steps done`} title={`${done} of ${total} steps done`}
    className={cn('inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-xs',
      done === total ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground', className)}>
    <Icon name="list-checks" size={12} />{done}/{total}
  </span>;
}

/** "↳ Renovate bathroom" on a step listed on its own. */
export function StepOf({ title }: { title: string }) {
  return <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
    <span aria-hidden>↳</span><span className="sr-only">Step of</span><span className="truncate">{title}</span>
  </span>;
}

interface Space {
  /** Where the space's copy is kept. */
  copyKey: string;
  /** Set when the task is not in the space on screen: where its changes are sent. */
  other?: OtherSpace;
}

/** The task's log and links: this device's copy, and the server's answer when there is one. */
function useTaskWork(task: Task, { copyKey, other }: Space, steps: readonly Task[]) {
  const saved = useSchedule();
  const copy = saved.spaces.get(copyKey);
  const folded = useMemo(() => foldActivity(copy?.activity ?? []).get(task.id), [copy?.activity, task.id]);
  const [fresh, setFresh] = useState<{ links: TaskLink[]; activity: Entry[] } | null>(null);
  const [offline, setOffline] = useState(false);
  const asked = useRef(0);
  const reload = useCallback(async () => {
    if (isPlaceholder(task.id)) return;
    const ticket = ++asked.current;
    void refreshActivity(other?.slug ?? undefined).catch(() => { /* The saved log stands. */ });
    try {
      // The task's steps as the server has them go into the copy too, so a step gone elsewhere leaves the checklist.
      const detail = await readTask(task.id, other?.slug);
      if (ticket === asked.current) { setFresh({ links: detail.links, activity: detail.activity }); setOffline(false); }
    } catch (e) {
      if (ticket === asked.current) setOffline(!(e instanceof ApiError) || e.status >= 500);
    }
  }, [task.id, other?.slug]);
  useEffect(() => { void reload(); }, [reload]);
  // A step ticked, added or removed here is logged on this task once the server has it: read the log again then.
  const mine = useRef(new Set<string>());
  mine.current = new Set([task.id, ...steps.map(step => step.id)]);
  useEffect(() => onSettled('schedule', (entry, outcome) => {
    const patch = entry.patch as SchedulePatch;
    const touched = patch.kind === 'task-add' ? patch.task.parentId === task.id
      : patch.kind === 'task-change' || patch.kind === 'task-remove' ? mine.current.has(patch.id) : false;
    if (outcome.ok && touched) void reload();
  }), [reload, task.id]);
  // What this tab wrote since the server answered is in the copy: the two are joined by entry, and
  // the server's answer has the last word on an entry both hold (a document linked is named as it is now).
  const activity = useMemo(() => {
    const by = new Map<string, Entry>();
    for (const entry of [...(folded?.log ?? []), ...(fresh?.activity ?? [])]) by.set(entry.id, entry);
    const removed = new Set([...by.values()].filter(e => e.kind === 'note-removed').map(e => e.refId));
    return [...by.values()].filter(e => !(e.kind === 'note' && removed.has(e.id))).sort((a, b) => a.id.localeCompare(b.id));
  }, [fresh, folded]);
  return { links: fresh?.links ?? folded?.links ?? [], activity, known: !!fresh || !!folded || (copy?.activityCursor ?? null) !== null, offline, reload };
}

/**
 * Steps, links and log for a task's dialog. `onComplete` ticks off the task (with whatever else the
 * dialog holds); `onOpenTask` opens another task, the one a step belongs to.
 */
export function TaskWork({ task, canWrite, people, me, lists, space, parent, onComplete, onOpenTask }: {
  task: Task; canWrite: boolean; people: readonly TaskPerson[]; me: string | null; lists: readonly TaskList[];
  space: Space; parent: Task | null; onComplete: () => void; onOpenTask?: (task: Task) => void;
}) {
  const steps = useSteps(space.copyKey, space.other).get(task.id) ?? [];
  const work = useTaskWork(task, space, steps);
  const [error, setError] = useState<string | null>(null);
  const unsaved = isPlaceholder(task.id);
  const shopping = lists.some(list => list.id === task.listId && list.kind === 'shopping');
  return <div className="space-y-4 border-t pt-3">
    {error ? <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p> : null}
    {task.parentId !== null ? <p className="flex items-center gap-1 text-sm text-muted-foreground">
      Step of{' '}
      {parent && onOpenTask ? <button type="button" className="truncate font-medium text-foreground underline-offset-2 hover:underline" onClick={() => onOpenTask(parent)}>{parent.title}</button>
        : <span className="truncate font-medium text-foreground">{parent?.title ?? 'a task'}</span>}
    </p> : shopping ? null : <Steps task={task} steps={steps} canWrite={canWrite && !unsaved} people={people} me={me} space={space}
      onError={setError} onComplete={onComplete} onOpen={onOpenTask} />}
    <Links task={task} links={work.links} canWrite={canWrite && !unsaved} space={space} onError={setError} onChanged={work.reload} />
    <Log task={task} entries={work.activity} known={work.known} offline={work.offline} canWrite={canWrite && !unsaved} people={people} me={me}
      lists={lists} space={space} onError={setError} onChanged={work.reload} />
  </div>;
}

function SectionTitle({ children, aside }: { children: React.ReactNode; aside?: React.ReactNode }) {
  return <div className="flex items-center gap-2"><h3 className="text-sm font-medium">{children}</h3>{aside}</div>;
}

function Steps({ task, steps, canWrite, people, me, space, onError, onComplete, onOpen }: {
  task: Task; steps: Task[]; canWrite: boolean; people: readonly TaskPerson[]; me: string | null; space: Space;
  onError: (error: string | null) => void; onComplete: () => void; onOpen?: (task: Task) => void;
}) {
  const [text, setText] = useState('');
  const add = () => {
    // A step has a date and a person of its own and nothing more: every other word stays in its title.
    const quick = parseQuickAdd(text, {
      today: today(), people: people.map(p => ({ principal: p.principal, name: p.name ?? p.email ?? '', email: p.email })), me, kinds: STEP_KINDS,
    });
    const title = quick.title.trim() || text.trim();
    if (!title) return;
    onError(null);
    void scheduleWrites.addTask({
      title, parentId: task.id, ...(quick.due ? { due: quick.due } : {}), ...(quick.assignee ? { assignee: quick.assignee } : {}),
    }, space.other);
    setText('');
  };
  const move = (step: Task, by: -1 | 1) => {
    const saved = steps.filter(s => !isPlaceholder(s.id));
    const at = saved.findIndex(s => s.id === step.id), to = at + by;
    if (at < 0 || to < 0 || to >= saved.length) return;
    const order = saved.map(s => s.id);
    [order[at], order[to]] = [order[to]!, order[at]!];
    onError(null);
    const origin = writeOrigin(space.other?.slug);
    void reorderSteps(task.id, order, space.other?.slug)
      .then(answer => stepsReordered(origin, task.id, answer.steps), e => onError(scheduleErrorText(e, 'task')));
  };
  const done = allStepsDone(steps);
  return <section aria-label="Steps" className="space-y-1.5">
    <SectionTitle aside={<StepProgressText steps={steps} />}>Steps</SectionTitle>
    {steps.length ? <ul className="flex flex-col">
      {steps.map((step, i) => {
        const unnamed = isPlaceholder(step.id);
        const who = step.assignee ? assigneeName(step.assignee, people, me) : null;
        return <li key={step.id} className="group flex items-center gap-2 rounded-md px-1 py-1 hover:bg-accent/60">
          <Checkbox checked={step.status === 'completed'} disabled={!canWrite || unnamed}
            aria-label={`${step.status === 'completed' ? 'Mark step as not done' : 'Mark step as done'}: ${step.title}`}
            onCheckedChange={() => {
              onError(null);
              const status = step.status === 'completed' ? 'needs-action' : 'completed';
              void scheduleWrites.changeTask(step, { status }, `Mark step “${step.title}” as ${status === 'completed' ? 'done' : 'not done'}`, space.other);
            }} />
          <button type="button" disabled={unnamed || !onOpen} onClick={() => onOpen?.(step)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
            <span className={cn('min-w-0 flex-1 truncate text-sm', finished(step) && 'text-muted-foreground line-through')}>{step.title}</span>
            {unnamed ? <SavingMark /> : null}
            {who ? <span className="hidden max-w-24 truncate text-xs text-muted-foreground sm:inline">{who}</span> : null}
            {step.due ? <DueBadge due={step.due} done={finished(step)} /> : null}
          </button>
          {canWrite && !unnamed ? <span className="flex shrink-0 items-center opacity-70 group-hover:opacity-100">
            <Button type="button" variant="ghost" size="sm" className="h-7 w-7 p-0" aria-label={`Move “${step.title}” up`} disabled={i === 0} onClick={() => move(step, -1)}>
              <Icon name="chevron-up" size={14} /></Button>
            <Button type="button" variant="ghost" size="sm" className="h-7 w-7 p-0" aria-label={`Move “${step.title}” down`} disabled={i === steps.length - 1} onClick={() => move(step, 1)}>
              <Icon name="chevron-down" size={14} /></Button>
            <Button type="button" variant="ghost" size="sm" className="h-7 w-7 p-0" aria-label={`Remove step “${step.title}”`}
              onClick={() => { onError(null); void scheduleWrites.removeTask(step, space.other); }}>
              <Icon name="x" size={14} /></Button>
          </span> : null}
        </li>;
      })}
    </ul> : null}
    {done && !finished(task) && canWrite ? <div role="status" className="flex flex-wrap items-center gap-2 rounded-md bg-primary/10 px-3 py-2 text-sm">
      <span className="flex-1">Every step is done.</span>
      <Button type="button" size="sm" onClick={onComplete}><Icon name="check" size={14} /> Complete task</Button>
    </div> : null}
    {canWrite ? <form noValidate className="flex items-center gap-2" onSubmit={e => { e.preventDefault(); add(); }}>
      <Input value={text} onChange={e => setText(e.currentTarget.value)} maxLength={500} aria-label="Add a step"
        placeholder="Add a step — “Call the garage friday +Anna”" className="h-8 flex-1" />
      <Button type="submit" size="sm" variant="outline" disabled={!text.trim()}><Icon name="plus" size={14} /> Add</Button>
    </form> : steps.length === 0 ? <p className="text-sm text-muted-foreground">No steps.</p> : null}
    {steps.some(s => s.due || s.assignee) ? <p className="text-xs text-muted-foreground">A step with its own date or person also shows on its own in the list, under its date.</p> : null}
  </section>;
}

function StepProgressText({ steps }: { steps: readonly Task[] }) {
  if (!steps.length) return null;
  const { done, total } = stepProgress(steps);
  return <span className="text-xs text-muted-foreground">{done}/{total}</span>;
}

function Links({ task, links, canWrite, space, onError, onChanged }: {
  task: Task; links: readonly TaskLink[]; canWrite: boolean; space: Space; onError: (error: string | null) => void; onChanged: () => void;
}) {
  const [picking, setPicking] = useState(false);
  // Documents are found by searching the space on screen.
  const canLink = canWrite && !space.other;
  return <section aria-label="Linked documents" className="space-y-1.5">
    <SectionTitle>Documents</SectionTitle>
    {links.length ? <ul className="flex flex-col gap-1">
      {links.map(link => <li key={link.id} className="flex items-center gap-2 rounded-md border px-2 py-1.5 text-sm">
        <Icon name="file-text" size={14} className="shrink-0 text-muted-foreground" />
        {link.readable ? <a href={fileLink(link.ref, space.other?.slug ?? undefined)} className="min-w-0 flex-1 truncate underline-offset-2 hover:underline">{link.title}</a>
          : <span className="min-w-0 flex-1 truncate text-muted-foreground">A document you can’t open</span>}
        {canWrite ? <Button type="button" variant="ghost" size="sm" className="h-7 w-7 p-0" aria-label={`Unlink “${link.readable ? link.title : 'document'}”`}
          onClick={() => { onError(null); void unlinkTask(task.id, link.id, space.other?.slug).then(onChanged, e => onError(scheduleErrorText(e, 'task'))); }}>
          <Icon name="x" size={14} /></Button> : null}
      </li>)}
    </ul> : <p className="text-sm text-muted-foreground">No documents linked.</p>}
    {canLink ? <Button type="button" variant="outline" size="sm" onClick={() => setPicking(true)}><Icon name="link" size={14} /> Link document</Button> : null}
    {picking ? <DocumentPicker title="Link a document" onClose={() => setPicking(false)} onPick={file => {
      setPicking(false); onError(null);
      void linkTask(task.id, file.id).then(onChanged, e => onError(scheduleErrorText(e, 'task')));
    }} /> : null}
  </section>;
}

/** Find a document of the space on screen by name or content. */
export function DocumentPicker({ title, onPick, onClose }: { title: string; onPick: (file: SearchHit) => void; onClose: () => void }) {
  const [term, setTerm] = useState('');
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const query = term.trim();
    if (query.length < 2) { setHits(null); return; }
    let live = true;
    const timer = setTimeout(() => {
      search(query, 20).then(answer => { if (live) { setHits(answer.hits); setError(null); } },
        () => { if (live) setError('Documents can’t be searched just now.'); });
    }, 200);
    return () => { live = false; clearTimeout(timer); };
  }, [term]);
  return <Dialog open onOpenChange={next => { if (!next) onClose(); }}>
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>Search this space’s documents by name or what is in them.</DialogDescription>
      </DialogHeader>
      <Input autoFocus type="search" value={term} onChange={e => setTerm(e.currentTarget.value)} aria-label="Search documents" placeholder="Invoice, receipt, offer…" />
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      <ul className="max-h-72 overflow-y-auto">
        {(hits ?? []).map(hit => <li key={hit.id}>
          <button type="button" onClick={() => onPick(hit)} className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-accent">
            <Icon name="file-text" size={14} className="shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate">{hit.name}</span>
          </button>
        </li>)}
        {hits && hits.length === 0 ? <li className="px-2 py-2 text-sm text-muted-foreground">No documents match.</li> : null}
      </ul>
    </DialogContent>
  </Dialog>;
}

/** Who did something, as the space calls them. */
const whoOf = (principal: string, people: readonly TaskPerson[], me: string | null) => (principal === me ? 'You' : assigneeName(principal, people, me));

const STATUS_WORDS: Record<string, string> = { 'needs-action': 'To do', 'in-process': 'In progress', completed: 'Done', cancelled: 'Cancelled' };

const day = (date: string | null) => (date ? dueLabel(date, today()).text : null);
const showWords = (value: string | null) => {
  if (value === null) return 'the space’s default';
  if (value === 'always') return 'always';
  const lead = /^P(\d+)([DW])$/.exec(value);
  if (lead) return `${lead[1]} ${lead[2] === 'W' ? 'week' : 'day'}${lead[1] === '1' ? '' : 's'} before it’s due`;
  return `from ${formatDay(value)}`;
};
const repeatWords = (value: string | null) => {
  if (!value) return null;
  const [frequency, interval] = value.split('/');
  return interval === '1' ? frequency! : `every ${interval} ${frequency}`;
};

/** What one entry of the log says happened. */
export function activityText(entry: Entry, people: readonly TaskPerson[], me: string | null, lists: readonly TaskList[]): string {
  const name = (principal: string | null) => (principal ? whoOf(principal, people, me) : null);
  const list = (id: string | null) => (id ? lists.find(l => l.id === id)?.name ?? 'another list' : 'Tasks');
  const quoted = (title: string | null) => `“${title ?? ''}”`;
  switch (entry.kind) {
    case 'changed': switch (entry.field) {
      case 'title': return `renamed it from ${quoted(entry.from)} to ${quoted(entry.to)}`;
      case 'status': return entry.to === 'completed' ? 'marked it as done'
        : entry.from === 'completed' || entry.from === 'cancelled' ? `opened it again (${STATUS_WORDS[entry.to ?? ''] ?? entry.to})`
        : `moved it to ${STATUS_WORDS[entry.to ?? ''] ?? entry.to}`;
      case 'due': return entry.to ? `set it due ${day(entry.to)}${entry.from ? ` (was ${day(entry.from)})` : ''}` : 'took the due date away';
      case 'assignee': return entry.to ? `assigned it to ${name(entry.to) === 'You' ? 'you' : name(entry.to)}` : `took it from ${name(entry.from) ?? 'whoever had it'}`;
      case 'show': return `made it show ${showWords(entry.to)}`;
      case 'list': return `moved it to ${list(entry.to)}`;
      case 'repeat': return entry.to ? `made it repeat ${repeatWords(entry.to)}` : 'stopped it repeating';
      default: return 'changed it';
    }
    case 'note': return 'wrote';
    case 'note-removed': return 'took back a note';
    case 'step-added': return `added the step ${quoted(entry.title)}`;
    case 'step-done': return `ticked off ${quoted(entry.title)}`;
    case 'step-reopened': return `opened ${quoted(entry.title)} again`;
    case 'step-removed': return `removed the step ${quoted(entry.title)}`;
    case 'steps-reordered': return 'put the steps in a new order';
    case 'link-added': return entry.readable ? `linked ${quoted(entry.title)}` : 'linked a document';
    case 'link-removed': return entry.readable ? `unlinked ${quoted(entry.title)}` : 'unlinked a document';
  }
}

const whenFormat = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const when = (at: string) => (Number.isFinite(Date.parse(at)) ? whenFormat.format(new Date(at)) : '');

function Log({ task, entries, known, offline, canWrite, people, me, lists, space, onError, onChanged }: {
  task: Task; entries: readonly Entry[]; known: boolean; offline: boolean; canWrite: boolean; people: readonly TaskPerson[]; me: string | null;
  lists: readonly TaskList[]; space: Space; onError: (error: string | null) => void; onChanged: () => void;
}) {
  const [body, setBody] = useState('');
  const [attachment, setAttachment] = useState<SearchHit | null>(null);
  const [picking, setPicking] = useState(false);
  const [sending, setSending] = useState(false);
  const send = async () => {
    const text = body.trim();
    if (!text || sending) return;
    setSending(true); onError(null);
    const origin = writeOrigin(space.other?.slug);
    try {
      const entry = await addTaskNote(task.id, text, attachment?.id, space.other?.slug);
      activityWritten(origin, entry);
      setBody(''); setAttachment(null);
      onChanged();
    } catch (e) {
      onError(e instanceof TypeError ? 'A note can’t be saved without a connection. Try again when you’re online.' : scheduleErrorText(e, 'task'));
    } finally {
      setSending(false);
    }
  };
  const created = task.createdBy && !isPlaceholder(task.id);
  return <section aria-label="Activity" className="space-y-2">
    <SectionTitle>Activity</SectionTitle>
    <ol className="space-y-2 text-sm">
      {created ? <li className="flex gap-2">
        <Icon name="plus" size={14} className="mt-0.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1"><span className="font-medium">{whoOf(task.createdBy, people, me)}</span> created it
          <span className="ml-1.5 text-xs text-muted-foreground">{when(task.createdAt)}</span></span>
      </li> : null}
      {entries.map(entry => <li key={entry.id} className="flex gap-2">
        <Icon name={entry.kind === 'note' ? 'note' : entry.kind.startsWith('link') ? 'link' : entry.kind.startsWith('step') ? 'list-checks' : 'history'}
          size={14} className="mt-0.5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <span className="font-medium">{whoOf(entry.actor, people, me)}</span> {activityText(entry, people, me, lists)}
          <span className="ml-1.5 text-xs text-muted-foreground">{when(entry.at)}</span>
          {entry.kind === 'note' ? <div className="mt-1 rounded-md bg-muted/60 px-2.5 py-1.5">
            <p className="whitespace-pre-wrap break-words">{entry.body}</p>
            {entry.ref ? (entry.readable
              ? <a href={fileLink(entry.ref, space.other?.slug ?? undefined)} className="mt-1 inline-flex items-center gap-1 text-xs underline-offset-2 hover:underline">
                <Icon name="paperclip" size={12} />{entry.title}</a>
              : <span className="mt-1 inline-flex items-center gap-1 text-xs text-muted-foreground"><Icon name="paperclip" size={12} />A document you can’t open</span>) : null}
            {canWrite && entry.actor === me ? <button type="button" className="ml-2 text-xs text-muted-foreground underline-offset-2 hover:underline"
              onClick={() => { onError(null); void deleteTaskNote(task.id, entry.id, space.other?.slug).then(onChanged, e => onError(scheduleErrorText(e, 'task'))); }}>
              Remove</button> : null}
          </div> : null}
        </div>
      </li>)}
    </ol>
    {!known && offline ? <p className="text-xs text-muted-foreground">This task’s log isn’t saved on this device yet.</p> : null}
    {canWrite ? <form noValidate className="space-y-1.5" onSubmit={e => { e.preventDefault(); void send(); }}>
      <textarea value={body} onChange={e => setBody(e.currentTarget.value)} maxLength={10_000} rows={2} aria-label="Add a note"
        placeholder="Add a note — “Called the garage, they get back Friday”"
        onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); } }}
        className="w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50" />
      <div className="flex flex-wrap items-center gap-2">
        {attachment ? <span className="inline-flex min-w-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs">
          <Icon name="paperclip" size={12} /><span className="max-w-40 truncate">{attachment.name}</span>
          <button type="button" aria-label="Remove attachment" onClick={() => setAttachment(null)}><Icon name="x" size={12} /></button>
        </span> : !space.other ? <Button type="button" variant="ghost" size="sm" onClick={() => setPicking(true)}><Icon name="paperclip" size={14} /> Attach</Button> : null}
        <Button type="submit" size="sm" variant="outline" className="ml-auto" disabled={!body.trim() || sending}>Add note</Button>
      </div>
    </form> : null}
    {picking ? <DocumentPicker title="Attach a document" onClose={() => setPicking(false)} onPick={file => { setPicking(false); setAttachment(file); }} /> : null}
  </section>;
}

/** The copy key of the space on screen, for a dialog opened without one. */
export const hereKey = () => spaceKey();
