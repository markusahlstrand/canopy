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
import type { Task, TaskList, TaskSettings } from '@canopy/scope-drive/spec/model';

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
  /** Every step of those tasks, for their checklists; absent from an answer before there were steps. */
  steps?: Task[];
  /** The space's lists, so a task on one can say which. */
  lists: TaskList[];
  /** How far ahead the space's list looks; absent from a space that has not said. */
  settings?: TaskSettings;
  people: TaskPerson[];
}

export interface AllTasks {
  spaces: SpaceTasks[];
  /** Names of spaces that could not be read just now: their tasks are missing, not absent. */
  unavailable: string[];
}

/** The spaces to read, and those that were the caller's but could not be reached at all. */
export interface TaskSites { sites: TaskSite[]; unavailable?: string[] }

/**
 * An answer, as opposed to a read that failed: the list is not the caller's to read (a folder
 * share reaches no tasks), or the space is gone or switched off. Such a space has no tasks for
 * them. Anything else, and every throw without a code, is a space that is missing just now.
 */
const REFUSED = new Set(['forbidden', 'permission_denied', 'not_found', 'conflict']);
export const refused = (error: unknown): boolean => REFUSED.has(errorCodeOf(error) ?? '');

export function mountTasks<E extends Env>(app: Hono<E>, resolve: (c: Context<E>) => Promise<TaskSites>) {
  app.get('/api/all-tasks', async (c) => {
    const show = c.req.query('show') === 'all' ? 'all' : 'open';
    const { sites, unavailable: unreachable = [] } = await resolve(c);
    const unavailable = [...unreachable];
    const spaces = await Promise.all(sites.map(async (site): Promise<SpaceTasks | null> => {
      try {
        const [list, people] = await Promise.all([
          site.scope.invoke<{ tasks: Task[]; steps?: Task[]; lists?: TaskList[]; settings?: TaskSettings; canWrite: boolean; me: string }>('drive/list-tasks', { show }),
          // Names are a nicety: a list that cannot say who is still a list.
          site.scope.invoke<{ people: TaskPerson[] }>('drive/list-people', { limit: 200 }).then(r => r.people, () => []),
        ]);
        return {
          slug: site.slug, name: site.name, icon: site.icon, color: site.color, current: site.current,
          me: list.me, canWrite: list.canWrite, tasks: list.tasks, steps: list.steps ?? [], lists: list.lists ?? [], ...(list.settings ? { settings: list.settings } : {}),
          people: people.map(({ principal, email, name }) => ({ principal, email, name })),
        };
      } catch (error) {
        if (!refused(error)) unavailable.push(site.name);
        return null;
      }
    }));
    return c.json({ spaces: spaces.filter((space): space is SpaceTasks => space !== null), unavailable } satisfies AllTasks);
  });
}
