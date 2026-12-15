import { expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { substratError } from '@substrat-run/contracts';
import { mountTasks, refused, type AllTasks, type TaskSite } from './task-routes';

const task = (id: string, assignee: string | null = null) => ({
  id, title: id, notes: '', status: 'needs-action', due: null, assignee,
  createdAt: '2026-11-01T00:00:00Z', createdBy: 'p', updatedAt: '2026-11-01T00:00:00Z', updatedBy: 'p',
  completedAt: null, completedBy: null, revision: 1,
});

function site(slug: string, answer: (operation: string, input?: Record<string, unknown>) => unknown, over: Partial<TaskSite> = {}): TaskSite {
  return { slug, name: slug[0]!.toUpperCase() + slug.slice(1), current: false, scope: { invoke: vi.fn(async (op, input) => answer(op, input)) as TaskSite['scope']['invoke'] }, ...over };
}

const groceries = {
  id: 'l1', name: 'Groceries', kind: 'shopping', openCount: 2,
  createdAt: '2026-11-01T00:00:00Z', createdBy: 'p1', updatedAt: '2026-11-01T00:00:00Z', updatedBy: 'p1', revision: 1,
};

it('reads each space as who the caller is there, with its lists, its steps and the people a task can go to', async () => {
  const step = { ...task('find-the-invoice', 'me-at-home'), parentId: 'pay-rent', position: 1 };
  const home = site('home', op => op === 'drive/list-tasks'
    ? { tasks: [task('pay-rent', 'me-at-home')], steps: [step], lists: [groceries], canWrite: true, me: 'me-at-home' }
    : { people: [{ principal: 'me-at-home', email: 'm@example.com', name: 'Markus', seen_at: '2026-11-01T00:00:00Z' }] }, { current: true, icon: 'home', color: '#16a34a' });
  const work = site('work', op => op === 'drive/list-tasks'
    ? { tasks: [task('ship-it', 'someone-else')], canWrite: false, me: 'me-at-work' }
    : { people: [] });
  const app = new Hono();
  mountTasks(app, async () => ({ sites: [home, work] }));

  const body = await (await app.request('/api/all-tasks?show=all')).json() as AllTasks;
  expect(body.unavailable).toEqual([]);
  expect(body.spaces).toEqual([
    { slug: 'home', name: 'Home', icon: 'home', color: '#16a34a', current: true, me: 'me-at-home', canWrite: true,
      tasks: [task('pay-rent', 'me-at-home')], steps: [step], lists: [groceries], people: [{ principal: 'me-at-home', email: 'm@example.com', name: 'Markus' }] },
    // A space that names no lists or steps (an older scope) has none.
    { slug: 'work', name: 'Work', current: false, me: 'me-at-work', canWrite: false, tasks: [task('ship-it', 'someone-else')], steps: [], lists: [], people: [] },
  ]);
  expect(home.scope.invoke).toHaveBeenCalledWith('drive/list-tasks', { show: 'all' });
});

it('leaves out a space whose list is not the caller’s, and names one that failed', async () => {
  const mine = site('home', op => op === 'drive/list-tasks' ? { tasks: [task('a')], canWrite: true, me: 'me' } : Promise.reject(new Error('roster down')));
  const shared = site('shared', () => { throw substratError('forbidden', 'drive:read'); });
  const broken = site('broken', () => { throw new Error('scope is restarting'); });
  const app = new Hono();
  // And one the caller is in that could not even be reached to ask.
  mountTasks(app, async () => ({ sites: [mine, shared, broken], unavailable: ['Archive'] }));

  const body = await (await app.request('/api/all-tasks')).json() as AllTasks;
  // A roster that cannot be read costs the names, not the tasks.
  expect(body.spaces.map(space => [space.slug, space.tasks.length, space.people])).toEqual([['home', 1, []]]);
  expect(body.unavailable).toEqual(['Archive', 'Broken']);
  expect(mine.scope.invoke).toHaveBeenCalledWith('drive/list-tasks', { show: 'open' });
});

it('tells an answer from a read that failed', () => {
  // Not the caller's, gone, or switched off: the space has no tasks for them.
  for (const code of ['forbidden', 'permission_denied', 'not_found', 'conflict'] as const) expect(refused(substratError(code, 'no'))).toBe(true);
  // Down, overloaded, or a throw that says nothing: missing just now, and said so.
  for (const code of ['unavailable', 'internal', 'rate_limited'] as const) expect(refused(substratError(code, 'later'))).toBe(false);
  expect(refused(new Error('network'))).toBe(false);
});
