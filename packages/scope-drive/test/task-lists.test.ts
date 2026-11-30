import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { instant, platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { driveManifest, driveModule } from '../src/index.js';
import { ROLES } from '../src/provision.js';
import { itemKey, knownItems, snoozeDays, suggestPurchases, type Purchase, type Task, type TaskList } from '../spec/model.js';

const DAY = 86_400_000;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A space with a clock that moves only when told to. */
async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'task-lists-')); dirs.push(dir);
  let now = Date.parse('2026-01-01T10:00:00.000Z');
  const host = new SqliteScopeHost({ dir, clock: () => instant.parse(new Date(now).toISOString()) }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'home', name: 'Home' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  const as = async (roleKey: string) => {
    const who = principalId.parse(ulid());
    await host.admin.assignRole(staff, { principalId: who, roleKey, node: { tenantId: t, scopeId: s } });
    return { id: who, scope: await host.getScope(who, t, s) };
  };
  const owner = await as('owner'), member = await as('member');
  return { owner, member, pass: (days: number) => { now += days * DAY; } };
}

type Scope = Awaited<ReturnType<typeof world>>['owner']['scope'];
type Read = { tasks: Task[]; lists: TaskList[]; canWrite: boolean; me: string };
type Suggestions = { suggestions: (ReturnType<typeof suggestPurchases>[number])[]; known: ReturnType<typeof knownItems> };
const read = (scope: Scope, input: Record<string, unknown> = {}) => scope.invoke<Read>('drive/list-tasks', input);
const newList = (scope: Scope, name: string, kind?: 'tasks' | 'shopping') =>
  scope.invoke<TaskList>('drive/create-task-list', kind ? { name, kind } : { name });
const add = (scope: Scope, input: Record<string, unknown>) => scope.invoke<Task>('drive/create-task', input);
const tick = (scope: Scope, task: Task) => scope.invoke<Task>('drive/update-task', { taskId: task.id, revision: task.revision, status: 'completed' });
const suggestions = (scope: Scope, listId: string) => scope.invoke<Suggestions>('drive/list-suggestions', { listId });
/** Put an item on the list and buy it. */
const buy = async (scope: Scope, listId: string, title: string) => tick(scope, await add(scope, { title, listId }));

describe('task lists', () => {
  it('keeps tasks on the list they were added to, and the space’s own list without one', async () => {
    const w = await world();
    const work = await newList(w.owner.scope, 'Work');
    expect(work).toMatchObject({ name: 'Work', kind: 'tasks', openCount: 0, revision: 1, createdBy: w.owner.id });
    await add(w.owner.scope, { title: 'Call the plumber' });
    const report = await add(w.owner.scope, { title: 'Write report', listId: work.id });
    expect(report.listId).toBe(work.id);

    expect((await read(w.owner.scope, { listId: work.id })).tasks.map(t => t.title)).toEqual(['Write report']);
    // Without a list: every to-do list, so nothing to do goes missing from the space's tasks.
    const all = await read(w.owner.scope);
    expect(all.tasks.map(t => t.title).sort()).toEqual(['Call the plumber', 'Write report']);
    expect(all.lists).toEqual([expect.objectContaining({ id: work.id, openCount: 1 })]);
  });

  it('keeps shopping out of the space’s tasks and the calendar’s reading of them', async () => {
    const w = await world();
    const shop = await newList(w.owner.scope, 'Groceries', 'shopping');
    await add(w.owner.scope, { title: 'Milk', listId: shop.id });
    await add(w.owner.scope, { title: 'Pay rent' });
    expect((await read(w.owner.scope)).tasks.map(t => t.title)).toEqual(['Pay rent']);
    expect((await read(w.owner.scope, { listId: shop.id })).tasks.map(t => t.title)).toEqual(['Milk']);
  });

  it('moves a task to another list, and refuses a list that is not there', async () => {
    const w = await world();
    const errands = await newList(w.owner.scope, 'Errands');
    const task = await add(w.owner.scope, { title: 'Post the parcel' });
    const moved = await w.owner.scope.invoke<Task>('drive/update-task', { taskId: task.id, revision: 1, listId: errands.id });
    expect(moved.listId).toBe(errands.id);
    const back = await w.owner.scope.invoke<Task>('drive/update-task', { taskId: task.id, revision: 2, listId: null });
    expect(back.listId).toBeNull();

    await expect(add(w.owner.scope, { title: 'Nowhere', listId: 'no-such-list' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(read(w.owner.scope, { listId: 'no-such-list' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('keeps the next task of a repeat on the same list', async () => {
    const w = await world();
    const chores = await newList(w.owner.scope, 'Chores');
    const task = await add(w.owner.scope, { title: 'Water plants', listId: chores.id, due: '2026-01-02', recurrence: { frequency: 'weekly' } });
    const done = await w.owner.scope.invoke<{ next: Task }>('drive/update-task', { taskId: task.id, revision: 1, status: 'completed' });
    expect(done.next).toMatchObject({ listId: chores.id, due: '2026-01-09' });
  });

  it('renames a list against the revision it read', async () => {
    const w = await world();
    const list = await newList(w.owner.scope, 'Shopping');
    const renamed = await w.owner.scope.invoke<TaskList>('drive/update-task-list', { listId: list.id, revision: 1, name: 'Groceries', kind: 'shopping' });
    expect(renamed).toMatchObject({ name: 'Groceries', kind: 'shopping', revision: 2 });
    await expect(w.owner.scope.invoke('drive/update-task-list', { listId: list.id, revision: 1, name: 'Stale' }))
      .rejects.toMatchObject({ code: 'conflict' });
  });

  it('removes a list with everything on it', async () => {
    const w = await world();
    const list = await newList(w.owner.scope, 'Trip');
    await add(w.owner.scope, { title: 'Pack', listId: list.id });
    await add(w.owner.scope, { title: 'Stay' });
    await w.owner.scope.invoke('drive/delete-task-list', { listId: list.id });
    const after = await read(w.owner.scope, { show: 'all' });
    expect(after.lists).toEqual([]);
    expect(after.tasks.map(t => t.title)).toEqual(['Stay']);
    await expect(read(w.owner.scope, { listId: list.id })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('lets a member read lists but not add, change or remove them', async () => {
    const w = await world();
    const list = await newList(w.owner.scope, 'Groceries', 'shopping');
    expect((await read(w.member.scope)).lists.map(l => l.name)).toEqual(['Groceries']);
    await expect(newList(w.member.scope, 'Mine')).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(w.member.scope.invoke('drive/delete-task-list', { listId: list.id })).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(w.member.scope.invoke('drive/snooze-suggestion', { listId: list.id, key: 'milk' })).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(suggestions(w.member.scope, list.id)).resolves.toEqual({ suggestions: [], known: [] });
  });

  it('refuses a list without a name', async () => {
    const w = await world();
    await expect(newList(w.owner.scope, '   ')).rejects.toThrow();
  });
});

describe('shopping suggestions', () => {
  it('suggests an item again once its usual time since the last purchase has about passed', async () => {
    const w = await world();
    const shop = await newList(w.owner.scope, 'Groceries', 'shopping');
    for (let month = 0; month < 3; month++) {
      await buy(w.owner.scope, shop.id, 'Toilet paper');
      w.pass(30);
    }
    // Bought on days 0, 30 and 60; today is day 90.
    const now = await suggestions(w.owner.scope, shop.id);
    expect(now.suggestions).toEqual([expect.objectContaining({ key: 'toilet paper', title: 'Toilet paper', times: 3, everyDays: 30, sinceDays: 30 })]);
    expect(now.known).toEqual([expect.objectContaining({ key: 'toilet paper', times: 3 })]);
  });

  it('says nothing while an item is on the list already, or was bought only once', async () => {
    const w = await world();
    const shop = await newList(w.owner.scope, 'Groceries', 'shopping');
    await buy(w.owner.scope, shop.id, 'Coffee');
    w.pass(7);
    await buy(w.owner.scope, shop.id, 'Coffee');
    await buy(w.owner.scope, shop.id, 'Saffron');
    w.pass(8);
    expect((await suggestions(w.owner.scope, shop.id)).suggestions.map(s => s.key)).toEqual(['coffee']);
    await add(w.owner.scope, { title: 'coffee ', listId: shop.id });
    const later = await suggestions(w.owner.scope, shop.id);
    expect(later.suggestions).toEqual([]);
    expect(later.known.map(k => k.key)).toEqual(['coffee', 'saffron']);
  });

  it('holds back an item after “not now” until about its rhythm has passed again', async () => {
    const w = await world();
    const shop = await newList(w.owner.scope, 'Groceries', 'shopping');
    await buy(w.owner.scope, shop.id, 'Milk');
    w.pass(4);
    await buy(w.owner.scope, shop.id, 'Milk');
    w.pass(4);
    expect((await suggestions(w.owner.scope, shop.id)).suggestions.map(s => s.key)).toEqual(['milk']);

    const { until } = await w.owner.scope.invoke<{ until: string }>('drive/snooze-suggestion', { listId: shop.id, key: 'Milk' });
    // Four days after today (day 8), Milk's rhythm.
    expect(until).toBe('2026-01-13T10:00:00.000Z');
    expect((await suggestions(w.owner.scope, shop.id)).suggestions).toEqual([]);
    w.pass(4);
    expect((await suggestions(w.owner.scope, shop.id)).suggestions.map(s => s.key)).toEqual(['milk']);
  });

  it('suggests nothing on a list of things to do', async () => {
    const w = await world();
    const list = await newList(w.owner.scope, 'Chores');
    await buy(w.owner.scope, list.id, 'Hoover');
    w.pass(7);
    await buy(w.owner.scope, list.id, 'Hoover');
    w.pass(7);
    expect(await suggestions(w.owner.scope, list.id)).toEqual({ suggestions: [], known: [] });
  });
});

describe('suggestPurchases', () => {
  const at = (day: number) => new Date(Date.parse('2026-01-01T00:00:00Z') + day * DAY).toISOString();
  const bought = (title: string, ...days: number[]): Purchase[] => days.map(day => ({ title, completedAt: at(day) }));

  it('reads one item under any case and spacing, and keeps the latest way it was written', () => {
    expect(itemKey('  Toilet   Paper ')).toBe('toilet paper');
    const [item] = suggestPurchases([...bought('toilet paper', 0), ...bought('Toilet  Paper', 30)], new Set(), [], at(30));
    expect(item).toBeUndefined();
    expect(knownItems([...bought('toilet paper', 0), ...bought('Toilet Paper', 30)])).toEqual([
      { key: 'toilet paper', title: 'Toilet Paper', times: 2, lastBoughtAt: at(30) },
    ]);
  });

  it('counts ticks within half a day as one shopping trip', () => {
    const purchases = [...bought('Bread', 0), { title: 'Bread', completedAt: new Date(Date.parse(at(0)) + 3_600_000).toISOString() }];
    expect(knownItems(purchases)[0]!.times).toBe(1);
    expect(suggestPurchases(purchases, new Set(), [], at(5))).toEqual([]);
  });

  it('takes the median of the latest gaps, so one odd trip does not move the rhythm', () => {
    const [item] = suggestPurchases(bought('Milk', 0, 3, 6, 20, 23), new Set(), [], at(26));
    expect(item).toMatchObject({ everyDays: 3, sinceDays: 3 });
  });

  it('suggests a little early, and not long before', () => {
    expect(suggestPurchases(bought('Soap', 0, 30), new Set(), [], at(56))).toEqual([]);
    expect(suggestPurchases(bought('Soap', 0, 30), new Set(), [], at(57))).toHaveLength(1);
  });

  it('lets an item go quiet once it has been missing for far longer than it ever was', () => {
    expect(suggestPurchases(bought('Nappies', 0, 7), new Set(), [], at(7 + 35))).toHaveLength(1);
    expect(suggestPurchases(bought('Nappies', 0, 7), new Set(), [], at(7 + 36))).toEqual([]);
  });

  it('puts what is most overdue against its own rhythm first', () => {
    const purchases = [...bought('Milk', 0, 4, 8), ...bought('Toilet paper', 0, 30)];
    // Milk: 4 days since a 4-day rhythm (1.0). Toilet paper: 33 days since a 30-day rhythm (1.1).
    expect(suggestPurchases(purchases, new Set(), [], at(12)).map(s => s.key)).toEqual(['milk']);
    expect(suggestPurchases(purchases, new Set(), [], at(63)).map(s => s.key)).toEqual(['toilet paper']);
    // Milk: 5 days since a 4-day rhythm (1.25). Toilet paper: 33 days since a 30-day rhythm (1.1).
    expect(suggestPurchases([...bought('Milk', 0, 4, 8, 28), ...bought('Toilet paper', -30, 0)], new Set(), [], at(33)).map(s => s.key))
      .toEqual(['milk', 'toilet paper']);
  });

  it('lets a purchase after “not now” outrank it', () => {
    const snooze = { key: 'milk', until: at(100), at: at(9) };
    expect(suggestPurchases(bought('Milk', 0, 4, 8), new Set(), [snooze], at(12))).toEqual([]);
    expect(suggestPurchases(bought('Milk', 0, 4, 8, 10), new Set(), [snooze], at(14))).toHaveLength(1);
  });

  it('holds back for one rhythm, at least a day and at most three months', () => {
    expect(snoozeDays(null)).toBe(7);
    expect(snoozeDays(0.3)).toBe(1);
    expect(snoozeDays(30)).toBe(30);
    expect(snoozeDays(365)).toBe(90);
  });
});
