import { Queue, reads, type Change as Base, type Space } from '../data';
import type { DriveClient } from '../api.generated';
type List = Awaited<ReturnType<DriveClient['listTasks']>>;
export type Task = Pick<
  List['tasks'][number],
  | 'id'
  | 'title'
  | 'notes'
  | 'status'
  | 'due'
  | 'recurrence'
  | 'parentId'
  | 'position'
  | 'assignee'
  | 'showFrom'
  | 'showBefore'
  | 'revision'
>;
export type Draft = Parameters<DriveClient['createTask']>[0];
type Patch = Partial<Pick<Task, 'title' | 'notes' | 'due' | 'status'>>;
export type Change = Base & {
  create?: Draft;
  input?: string;
  original?: Task;
  update?: Patch & { taskId: string; revision: number };
};

export function tasks(space: Space) {
  return space.queue('tasks', () => new TaskSpace(space));
}
export class TaskSpace extends Queue<Change> {
  private snapshot?: List;
  error?: string;
  start() {
    return this.space.watch(reads.listTasks({}), (result) => {
      // A new watch has no local data on its first failed refresh.
      if (result.data || result.denied) this.snapshot = result.data;
      this.error = result.error;
    });
  }
  get writable() {
    return !!this.snapshot?.canWrite;
  }
  get settings() {
    return this.snapshot?.settings;
  }
  get loading() {
    return !this.snapshot && !this.error;
  }
  get rows() {
    const list = this.snapshot;
    if (!list) return [];
    const rows = new Map<string, Task>([...list.tasks, ...list.steps].map((t) => [t.id, t]));
    for (const change of this.optimistic) {
      const { id } = change;
      if (change.create) {
        const {
          title,
          notes = '',
          due = null,
          parentId = null,
          assignee = null,
          showFrom = null,
          showBefore = null,
        } = change.create;
        rows.set(id, {
          id,
          title,
          notes,
          due,
          parentId,
          assignee,
          showFrom,
          showBefore,
          recurrence: change.create.recurrence
            ? { ...change.create.recurrence, interval: change.create.recurrence.interval ?? 1 }
            : null,
          position: null,
          status: 'needs-action',
          revision: 0,
        });
      }
      const row = rows.get(id);
      if (row) rows.set(id, { ...row, ...change.update });
    }
    return [...rows.values()];
  }
  constructor(space: Space) {
    super(space, async (api, { create, update }) => {
      const answer = create
        ? { ...(await api.createTask(create)), next: null, withdrawnTaskId: null }
        : await api.updateTask({ ...update!, ...(update?.title ? { title: update.title.trim() } : {}) });

      const list = this.snapshot;
      if (list) {
        const { next, withdrawnTaskId } = answer;
        // Reconcile against server rows only, even when the overlay hid one.
        const keep = (t: Task) => t.id !== answer.id && t.id !== withdrawnTaskId && t.id !== next?.id;
        list.tasks = list.tasks.filter(keep);
        list.steps = list.steps.filter(keep);
        (answer.parentId ? list.steps : list.tasks).push(answer);
        if (next) list.tasks.push(next);
      }
    });
  }
  add(create: Draft, input = create.title) {
    const key = crypto.randomUUID();
    void this.send({ key, id: key, title: create.title, create, input });
  }
  edit(task: Task, patch: Patch) {
    if (this.pending.has(task.id)) return;
    void this.send({
      key: crypto.randomUUID(),
      id: task.id,
      title: patch.title ?? task.title,
      original: task,
      update: { taskId: task.id, revision: task.revision, ...patch },
    });
  }
}
