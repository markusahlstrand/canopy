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
  | 'storeId'
  | 'storeType'
  | 'projectId'
  | 'milestone'
  | 'listId'
>;
export type Draft = Parameters<DriveClient['createTask']>[0];
export type Patch = Partial<Omit<Task, 'id' | 'parentId' | 'position' | 'revision' | 'storeType'>> &
  Pick<Draft, 'storeType'>;
export type Change = Base & {
  create?: Draft;
  quickInput?: string;
  original?: Task;
  update?: Patch & { taskId: string; revision: number };
};

export function tasks(space: Space) {
  return space.queue('tasks', () => new TaskSpace(space));
}
export class TaskSpace extends Queue<Change> {
  private snapshot?: List;
  private saved = new Map<string, { version: number; task: List['tasks'][number] }>();
  readonly bought = new Map<string, Task>();
  /** What was changed in a task while an earlier change of it was on its way. Sent once that one has answered. */
  private readonly later = new Map<string, Patch>();
  error?: string;
  start() {
    return this.space.watch(reads.listTasks({}), (result) => {
      // A new watch has no local data on its first failed refresh.
      if (result.data || result.denied) this.snapshot = result.data;
      if (result.denied) {
        this.bought.clear();
        this.saved.clear();
      }
      this.error = result.error;
    });
  }
  // Each view refreshes independently. Only replace rows already in that read,
  // and let the first post-save read for that view supersede the answer.
  confirmed(rows: List['tasks'], asOf = 0) {
    return rows.map((row) => {
      const saved = this.saved.get(row.id);
      return saved && saved.version > asOf ? saved.task : row;
    });
  }
  get lists() {
    return this.snapshot?.lists ?? [];
  }
  get me() {
    return this.snapshot?.me ?? null;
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
          listId: change.create.listId ?? null,
          projectId: change.create.projectId ?? null,
          storeType: change.create.storeType ?? null,
          storeId: change.create.storeId ?? null,
          milestone: change.create.milestone ?? false,
          status: 'needs-action',
          revision: 0,
        });
      }
      const row = rows.get(id);
      if (row) rows.set(id, { ...row, ...change.update, ...this.later.get(id) });
    }
    return [...rows.values()].filter((t) => !this.lists.some((l) => l.kind === 'shopping' && l.id === t.listId));
  }
  constructor(space: Space) {
    super(space, async (api, { create, update }) => {
      const answer = create
        ? { ...(await api.createTask(create)), next: null, withdrawnTaskId: null }
        : await api.updateTask({ ...update!, ...(update?.title ? { title: update.title.trim() } : {}) });

      // Queue advances the space version when this executor returns.
      if (update) this.saved.set(answer.id, { version: space.saveVersion + 1, task: answer });
      const list = this.snapshot;
      if (list) {
        const { next, withdrawnTaskId } = answer;
        if (update?.status === 'completed' && this.lists.some((l) => l.kind === 'shopping' && l.id === answer.listId))
          this.bought.set(answer.id, answer);
        else this.bought.delete(answer.id);
        // Reconcile against server rows only, even when the overlay hid one.
        const keep = (t: Task) => t.id !== answer.id && t.id !== withdrawnTaskId && t.id !== next?.id;
        list.tasks = list.tasks.filter(keep);
        list.steps = list.steps.filter(keep);
        (answer.parentId ? list.steps : list.tasks).push(answer);
        if (next) list.tasks.push(next);
      }
    });
  }
  add(create: Draft, quickInput?: string) {
    const key = crypto.randomUUID();
    void this.send({ key, id: key, title: create.title, create, quickInput });
  }
  edit(task: Task, patch: Patch) {
    if (this.pending.has(task.id)) return;
    void this.put(task, patch);
  }
  private async put(task: Task, patch: Patch) {
    const { id } = task;
    await this.send({
      key: crypto.randomUUID(),
      id,
      title: patch.title ?? task.title,
      original: task,
      update: { taskId: id, revision: task.revision, ...patch },
    });
    const next = this.later.get(id);
    if (!next) return;
    this.later.delete(id);
    const failed = this.pending.get(id);
    // Not saved: what came after it is kept with it, for the person to put right or try again.
    if (failed?.update) {
      this.pending.set(id, { ...failed, title: next.title ?? failed.title, update: { ...failed.update, ...next } });
      this.space.emit();
    } else await this.put(this.saved.get(id)?.task ?? task, next);
  }
  /**
   * Change a task as it is written: at once, or, while a change of it is on its way, right after that one and
   * with the revision it came back with. After a refusal the change is sent anew with this one in it.
   */
  amend(task: Task, patch: Patch) {
    const now = this.pending.get(task.id);
    if (now?.create) return;
    if (now && !now.error) {
      this.later.set(task.id, { ...this.later.get(task.id), ...patch });
      return this.space.emit();
    }
    const { taskId: _task, revision: _revision, ...refused } = now?.update ?? {};
    if (now) this.pending.delete(task.id);
    void this.put(task, { ...refused, ...patch });
  }
  /** What a person has asked of a task and Canopy has not answered yet, or refused. */
  asked(id: string): Patch {
    const { taskId: _task, revision: _revision, ...patch } = this.pending.get(id)?.update ?? {};
    return { ...patch, ...this.later.get(id) };
  }
}
