import { connect, type ReadOf } from '@substrat-run/app-client';
import { ApiError, createClient, reads, type DriveClient } from './api.generated';
import { addDays } from '../schedule-dates';
import type { Site } from '../api';

type List = Awaited<ReturnType<DriveClient['listTasks']>>;
type Calendar = Awaited<ReturnType<DriveClient['calendar']>>;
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
export type Change = {
  key: string;
  id: string;
  title: string;
  create?: Draft;
  input?: string;
  original?: Task;
  refusal?: number;
  update?: Patch & { taskId: string; revision: number };
  error?: string;
};

export class Space {
  private connection;
  private saves = 0;
  private version = 0;
  private listeners = new Set<() => void>();
  private stop: (() => void)[] = [];
  private snapshot?: List;
  events: Calendar['events'] = [];
  errors = new Map<string, string>();
  pending = new Map<string, Change>();
  get viewer() {
    return this.snapshot?.me;
  }
  get writable() {
    return !!this.snapshot?.canWrite;
  }
  get settings() {
    return this.snapshot?.settings;
  }
  get loading() {
    return !this.snapshot && !this.errors.has('Tasks');
  }
  get rows() {
    const list = this.snapshot;
    if (!list) return [];
    const rows = new Map<string, Task>([...list.tasks, ...list.steps].map((t) => [t.id, t]));
    for (const [id, change] of this.pending) {
      if (change.create && !change.error) {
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
      if (row && !change.error) rows.set(id, { ...row, ...change.update });
    }
    return [...rows.values()];
  }
  constructor(readonly site: Site) {
    // A browser socket cannot send the x-site header used by HTTP reads.
    this.connection = connect(this.client(), { signals: '/api/reads?site=' + encodeURIComponent(site.slug) });
  }
  private client(key?: string) {
    const headers: Record<string, string> = { 'x-site': this.site.slug };
    if (key) headers['Idempotency-Key'] = key;
    return createClient({ headers: () => headers });
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  revision = () => this.version;
  private emit() {
    this.version++;
    this.listeners.forEach((fn) => fn());
  }
  refresh = () => this.connection.stale();

  // Only one read in flight per source. A save invalidates even a response
  // already on its way, including its token.
  private watch<T>(name: string, query: ReadOf<T>, land: (value?: T) => void) {
    const live = this.connection.live(query);
    let busy = false,
      again = false,
      stopped = false,
      tokenForSave = 0,
      token: string | undefined;
    const ask = async () => {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      do {
        again = false;
        const before = this.saves;
        try {
          const result = await live.read({ have: before === tokenForSave ? token : undefined });
          if (stopped) return;
          if (before !== this.saves) {
            again = true;
            continue;
          }
          if (!result.same) land(result.data as T);
          tokenForSave = before;
          token = result.token;
          this.errors.delete(name);
        } catch (error) {
          if (stopped) return;
          const { status } = error as { status: number };
          const denied = [401, 403, 404, 410].includes(status);
          if (denied) {
            token = undefined;
            land();
          }
          this.errors.set(
            name,
            status === 401 ? 'Sign in again in another tab, then refresh.' : denied ? 'Access refused' : 'Could not refresh',
          );
        }
        this.emit();
      } while (again && !stopped);
      busy = false;
    };
    const off = live.onStale(ask);
    this.stop.push(() => {
      stopped = true;
      off();
    });
    void ask();
  }
  start(day: string) {
    this.watch('Tasks', reads.listTasks({}), (value) => {
      this.snapshot = value;
    });
    this.calendar(day);
  }
  calendar(day: string) {
    if (this.stop.length > 1) this.stop.pop()?.();
    this.events = [];
    this.watch('Agenda', reads.calendar({ from: addDays(day, -1), to: addDays(day, 2) }), (value) => {
      this.events = value?.events ?? [];
    });
  }
  close() {
    this.stop.forEach((fn) => fn());
    this.connection.close();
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
  discard(id: string) {
    this.pending.delete(id);
    this.emit();
  }
  send = async (change: Change) => {
    const { id, create, update } = change;
    if (change.refusal || !this.writable || (this.pending.has(id) && !this.pending.get(id)?.error)) return;
    this.pending.set(id, { ...change, error: undefined });
    this.emit();
    try {
      // Reusing the key on retry also covers a response lost after commit.
      const api = this.client(change.key);
      const answer = create
        ? { ...(await api.createTask(create)), next: null, withdrawnTaskId: null }
        : await api.updateTask({ ...update!, ...(update?.title ? { title: update.title.trim() } : {}) });
      this.saves++;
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
      this.pending.delete(id);
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0;
      const refusal = status >= 400 && status < 500 && ![401, 408, 425, 429].includes(status) ? status : undefined;
      const retryMessage = status === 401 ? 'Sign in again, then retry.' : 'Save failed';
      this.pending.set(id, {
        ...change,
        refusal,
        error: !refusal
          ? retryMessage
          : status === 409
            ? 'Changed elsewhere. Discard and reopen to edit.'
            : (error instanceof Error && error.message) || 'The server refused this change.',
      });
    } finally {
      this.emit();
      this.refresh();
    }
  };
}
