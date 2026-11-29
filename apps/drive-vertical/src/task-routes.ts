/**
 * The tasks of every space a login can enter, in one read.
 *
 * A task belongs to one space and a person is a different principal in each, so there is no one
 * list to query: each space is read as who the caller is THERE, and answers with its own tasks,
 * who the caller is in it (`me`, what "assigned to me" compares against) and the people a task
 * in it can be assigned to. Writes still go to the space a task is in, through its own routes.
 */
import type { Context, Env, Hono } from 'hono';
import { errorCodeOf } from '@substrat-run/contracts';
import type { Task } from '@canopy/scope-drive/spec/model';

/** A space the caller can enter, as the caller there. */
export interface TaskSite {
  slug: string; name: string; icon?: string; color?: string;
  /** The space this request is looking at. */
  current: boolean;
  scope: { invoke<T>(operation: string, input?: Record<string, unknown>): Promise<T> };
}

export interface TaskPerson { principal: string; email: string | null; name: string | null }

export interface SpaceTasks {
  slug: string; name: string; icon?: string; color?: string; current: boolean;
  /** The caller's principal in this space. */
  me: string;
  canWrite: boolean;
  tasks: Task[];
  people: TaskPerson[];
}

export interface AllTasks {
  spaces: SpaceTasks[];
  /** Names of spaces that could not be read just now: their tasks are missing, not absent. */
  unavailable: string[];
}

/** A space whose list is not the caller's to read (a folder share reaches no tasks) has none for them. */
const REFUSED = new Set(['forbidden', 'permission_denied', 'not_found']);

export function mountTasks<E extends Env>(app: Hono<E>, sites: (c: Context<E>) => Promise<TaskSite[]>) {
  app.get('/api/all-tasks', async (c) => {
    const show = c.req.query('show') === 'all' ? 'all' : 'open';
    const unavailable: string[] = [];
    const spaces = await Promise.all((await sites(c)).map(async (site): Promise<SpaceTasks | null> => {
      try {
        const [list, people] = await Promise.all([
          site.scope.invoke<{ tasks: Task[]; canWrite: boolean; me: string }>('drive/list-tasks', { show }),
          // Names are a nicety: a list that cannot say who is still a list.
          site.scope.invoke<{ people: TaskPerson[] }>('drive/list-people', { limit: 200 }).then(r => r.people, () => []),
        ]);
        return {
          slug: site.slug, name: site.name, icon: site.icon, color: site.color, current: site.current,
          me: list.me, canWrite: list.canWrite, tasks: list.tasks,
          people: people.map(({ principal, email, name }) => ({ principal, email, name })),
        };
      } catch (error) {
        if (!REFUSED.has(errorCodeOf(error) ?? '')) unavailable.push(site.name);
        return null;
      }
    }));
    return c.json({ spaces: spaces.filter((space): space is SpaceTasks => space !== null), unavailable } satisfies AllTasks);
  });
}
