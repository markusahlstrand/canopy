/**
 * The tasks a document is linked to, in its details (`drive/file-tasks`), and linking it to one
 * more. The other side of a task's "Link document": a link made from either side shows on both,
 * and in the task's log.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Icon, Input, cn } from '@canopy/ui';
import { fileTasks, linkTask, unlinkTask, type Task } from './api';
import { latestOnly } from './reads';
import { refreshActivity, refreshTasks, spaceKey, useSchedule } from './schedule-store';
import { scheduleErrorText } from './schedule-writes';
import { DueBadge } from './tasks-view';

const finished = (task: Pick<Task, 'status'>) => task.status === 'completed' || task.status === 'cancelled';

export function FileTasksPanel({ fileId }: { fileId: string }) {
  const [answer, setAnswer] = useState<{ tasks: (Task & { linkId: string })[]; canWrite: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [guard] = useState(latestOnly);
  const load = useCallback(async () => {
    const ticket = guard.take();
    try {
      const got = await fileTasks(fileId);
      // A server from before links answers something else: no tasks, rather than a broken panel.
      if (guard.current(ticket)) { setAnswer({ tasks: Array.isArray(got?.tasks) ? got.tasks : [], canWrite: got?.canWrite === true }); setError(null); }
    } catch (e) {
      if (guard.current(ticket)) setError(e instanceof TypeError ? 'Linked tasks can’t be read without a connection.' : scheduleErrorText(e, 'task'));
    }
  }, [fileId, guard]);
  useEffect(() => { void load(); }, [load]);
  const changed = () => { void load(); void refreshActivity().catch(() => { /* The logs come with the next read. */ }); };

  return <section aria-label="Tasks" className="mt-4 space-y-2 border-t pt-3 text-sm">
    <h3 className="flex items-center gap-2 text-sm font-medium"><Icon name="check-square" size={14} />Tasks</h3>
    {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    {answer?.tasks.length ? <ul className="flex flex-col gap-1">
      {answer.tasks.map(task => <li key={task.linkId} className="flex items-center gap-2 rounded-md border px-2 py-1.5 text-sm">
        <Icon name={finished(task) ? 'circle-check' : 'check-square'} size={14} className="shrink-0 text-muted-foreground" />
        <span className={cn('min-w-0 flex-1 truncate', finished(task) && 'text-muted-foreground line-through')}>{task.title}</span>
        {task.due ? <DueBadge due={task.due} done={finished(task)} /> : null}
        {answer.canWrite ? <Button type="button" variant="ghost" size="sm" className="h-7 w-7 p-0" aria-label={`Unlink from “${task.title}”`}
          onClick={() => { setError(null); void unlinkTask(task.id, task.linkId).then(changed, e => setError(scheduleErrorText(e, 'task'))); }}>
          <Icon name="x" size={14} /></Button> : null}
      </li>)}
    </ul> : answer ? <p className="text-sm text-muted-foreground">Not linked to a task.</p> : null}
    {answer?.canWrite ? <Button type="button" variant="outline" size="sm" onClick={() => setPicking(true)}><Icon name="link" size={14} /> Link to task</Button> : null}
    {picking ? <TaskPicker linked={new Set(answer?.tasks.map(t => t.id))} onClose={() => setPicking(false)} onPick={task => {
      setPicking(false); setError(null);
      void linkTask(task.id, fileId).then(changed, e => setError(scheduleErrorText(e, 'task')));
    }} /> : null}
  </section>;
}

/** Pick one of the open tasks of the space on screen, from this device's copy of them. */
function TaskPicker({ linked, onPick, onClose }: { linked: ReadonlySet<string>; onPick: (task: Task) => void; onClose: () => void }) {
  const saved = useSchedule();
  const [query, setQuery] = useState('');
  useEffect(() => { void refreshTasks('open').catch(() => { /* The saved copy is what there is. */ }); }, []);
  const tasks = useMemo(() => {
    const copy = saved.spaces.get(spaceKey());
    const rows = (copy?.tasks ?? []).filter(task => !finished(task) && !linked.has(task.id));
    const term = query.trim().toLowerCase();
    return term ? rows.filter(task => task.title.toLowerCase().includes(term)) : rows;
  }, [saved, query, linked]);
  return <Dialog open onOpenChange={next => { if (!next) onClose(); }}>
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>Link to a task</DialogTitle>
        <DialogDescription>The document shows in the task, and the task in the document’s details.</DialogDescription>
      </DialogHeader>
      <Input autoFocus type="search" value={query} onChange={e => setQuery(e.currentTarget.value)} aria-label="Search tasks" placeholder="Search open tasks" />
      <ul className="max-h-72 overflow-y-auto">
        {tasks.map(task => <li key={task.id}>
          <button type="button" onClick={() => onPick(task)} className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-accent">
            <Icon name="check-square" size={14} className="shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate">{task.title}</span>
            {task.due ? <DueBadge due={task.due} /> : null}
          </button>
        </li>)}
        {tasks.length === 0 ? <li className="px-2 py-2 text-sm text-muted-foreground">{query.trim() ? 'No open tasks match.' : 'No open tasks in this space.'}</li> : null}
      </ul>
    </DialogContent>
  </Dialog>;
}
