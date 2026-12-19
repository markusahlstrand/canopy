import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { instant, platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { driveManifest, driveMigrations, driveModule } from '../src/index.js';
import { ROLES } from '../src/provision.js';
import {
  DEFAULT_STORES, distinctLabels, gatherStore, MAX_LABELS, MAX_LABEL_LENGTH, STORE_TYPES, storeCovers, suggestStoreType,
  type Project, type ShoppingRead, type Store, type StoreView, type Task, type TaskList,
} from '../spec/model.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'projects-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir, clock: () => instant.parse('2026-12-14T10:00:00.000Z') }); host.registerModule(driveModule);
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
  return { owner: await as('owner'), member: await as('member') };
}
type Scope = Awaited<ReturnType<typeof world>>['owner']['scope'];

const newProject = (scope: Scope, input: Record<string, unknown>) => scope.invoke<Project>('drive/create-project', input);
const newList = (scope: Scope, name: string, kind: 'tasks' | 'shopping' = 'shopping') => scope.invoke<TaskList>('drive/create-task-list', { name, kind });
const add = (scope: Scope, input: Record<string, unknown>) => scope.invoke<Task>('drive/create-task', input);
const change = (scope: Scope, task: Task, input: Record<string, unknown>) =>
  scope.invoke<Task>('drive/update-task', { taskId: task.id, revision: task.revision, ...input });
const storeView = (scope: Scope, storeId: string) => scope.invoke<StoreView>('drive/store-view', { storeId });
const titles = (view: StoreView) => view.groups.map(g => [g.name, g.items.map(i => i.title)]);

describe('store types', () => {
  it('guesses the kind of shop from Swedish, Spanish and English names', () => {
    expect(suggestStoreType('Trall 28x120')).toBe('diy');
    expect(suggestStoreType('Trallskruv rostfri')).toBe('diy');
    expect(suggestStoreType('Målarfärg vit 10 l')).toBe('paint');
    expect(suggestStoreType('Träolja till altanen')).toBe('paint');
    expect(suggestStoreType('Leche entera')).toBe('groceries');
    expect(suggestStoreType('Toalettpapper')).toBe('groceries');
    expect(suggestStoreType('Konstgräs 20 m²')).toBe('garden');
    expect(suggestStoreType('Jordgubbar')).toBe('groceries');
    expect(suggestStoreType('Bombilla LED E27')).toBe('electrical');
    expect(suggestStoreType('Skåpdörr vit')).toBe('furniture');
    expect(suggestStoreType('Pelota de pádel')).toBe('sport');
    expect(suggestStoreType('Alvedon')).toBe('pharmacy');
    // A short word counts only on its own: "öl" is beer, not the "öl" inside another word.
    expect(suggestStoreType('Öl')).toBe('groceries');
    expect(suggestStoreType('Present till mormor')).toBeNull();
  });

  it('seeds only types the vocabulary has', () => {
    for (const store of DEFAULT_STORES) for (const type of store.types) expect(STORE_TYPES).toContain(type);
  });

  it('covers an item by its type, or only the store it is pinned to', () => {
    const lidl = { id: 'lidl', types: ['groceries', 'diy'] as Store['types'] };
    const ikea = { id: 'ikea', types: ['furniture'] as Store['types'] };
    expect(storeCovers(lidl, { storeType: 'diy', storeId: null })).toBe(true);
    expect(storeCovers(ikea, { storeType: 'diy', storeId: null })).toBe(false);
    // "Only at IKEA" outranks its type, both ways.
    expect(storeCovers(ikea, { storeType: 'groceries', storeId: 'ikea' })).toBe(true);
    expect(storeCovers(lidl, { storeType: 'groceries', storeId: 'ikea' })).toBe(false);
    expect(storeCovers(lidl, { storeType: null, storeId: null })).toBe(false);
  });

  it('gathers projects before lists, and keeps unsorted items apart', () => {
    const item = (title: string, listId: string, projectId: string | null, storeType: string | null) => ({ title, listId, projectId, storeType, storeId: null });
    const { groups, unsorted } = gatherStore({ id: 's', types: ['diy'] },
      [item('Skruv', 'home', null, 'diy'), item('Trall', 'p-list', 'p', 'diy'), item('Milk', 'home', null, 'groceries'), item('Gift', 'home', null, null)],
      [{ id: 'home', name: 'Hemma' }], [{ id: 'p', name: 'Bygga altan', emoji: '🪵' }]);
    expect(groups.map(g => [g.kind, g.name, g.items.map(i => i.title)])).toEqual([['project', 'Bygga altan', ['Trall']], ['list', 'Hemma', ['Skruv']]]);
    expect(unsorted.map(i => i.title)).toEqual(['Gift']);
  });
});

describe('projects', () => {
  it('starts a project with its own folder in the drive and its own list of things to buy', async () => {
    const w = await world();
    const deck = await newProject(w.owner.scope, { name: 'Bygga altan', status: 'active', startDate: '2026-12-01', targetDate: '2027-03-01', emoji: '🪵', color: '#2f7d4f' });
    expect(deck).toMatchObject({ name: 'Bygga altan', status: 'active', emoji: '🪵', openTasks: 0, toBuy: 0, revision: 1 });
    expect(deck.folderId).toEqual(expect.any(String));
    const folder = await w.owner.scope.invoke<{ path: string }>('drive/get-folder', { folderId: deck.folderId });
    expect(folder.path).toBe('Projects/Bygga altan');
    // A second project of that name gets a folder of its own.
    const again = await newProject(w.owner.scope, { name: 'Bygga altan' });
    expect((await w.owner.scope.invoke<{ path: string }>('drive/get-folder', { folderId: again.folderId })).path).toBe('Projects/Bygga altan (2)');

    const lists = (await w.owner.scope.invoke<{ lists: TaskList[] }>('drive/list-tasks', {})).lists;
    expect(lists.find(l => l.id === deck.listId)).toMatchObject({ kind: 'shopping', projectId: deck.id, name: 'Bygga altan' });
  });

  it('refuses a target before the start, and a member who only reads', async () => {
    const w = await world();
    await expect(newProject(w.owner.scope, { name: 'X', startDate: '2026-05-01', targetDate: '2026-04-01' })).rejects.toThrow(/target/);
    await expect(newProject(w.member.scope, { name: 'X' })).rejects.toThrow();
  });

  it('reads a project’s tasks and things to buy together, and counts them', async () => {
    const w = await world();
    const deck = await newProject(w.owner.scope, { name: 'Altan' });
    const errands = await newList(w.owner.scope, 'Errands', 'tasks');
    const dig = await add(w.owner.scope, { title: 'Gräva för plintar', projectId: deck.id, due: '2026-12-20' });
    await add(w.owner.scope, { title: 'Hyra släp', projectId: deck.id, listId: errands.id });
    await add(w.owner.scope, { title: 'Altanen klar', projectId: deck.id, milestone: true, due: '2027-03-01' });
    // On the project's own list, it is the project's without saying so.
    const boards = await add(w.owner.scope, { title: 'Trall 28x120', listId: deck.listId });
    expect(boards).toMatchObject({ projectId: deck.id, storeType: 'diy' });
    await add(w.owner.scope, { title: 'Unrelated' });
    await change(w.owner.scope, dig, { status: 'completed' });

    const read = await w.owner.scope.invoke<{ tasks: Task[] }>('drive/list-tasks', { projectId: deck.id, show: 'all' });
    expect(read.tasks.map(t => t.title).sort()).toEqual(['Altanen klar', 'Gräva för plintar', 'Hyra släp', 'Trall 28x120']);
    expect(read.tasks.find(t => t.title === 'Altanen klar')?.milestone).toBe(true);
    expect(await w.owner.scope.invoke<Project>('drive/get-project', { projectId: deck.id })).toMatchObject({ openTasks: 2, doneTasks: 1, toBuy: 1 });
    // The space's own tasks still read without the project's things to buy.
    expect((await w.owner.scope.invoke<{ tasks: Task[] }>('drive/list-tasks', {})).tasks.map(t => t.title).sort())
      .toEqual(['Altanen klar', 'Hyra släp', 'Unrelated']);
  });

  it('changes a project as read, and keeps its list named after it', async () => {
    const w = await world();
    const deck = await newProject(w.owner.scope, { name: 'Altan' });
    const renamed = await w.owner.scope.invoke<Project>('drive/update-project', { projectId: deck.id, revision: 1, name: 'Bygga altan', notes: 'Offert från Bauhaus: 12 000 kr' });
    expect(renamed).toMatchObject({ name: 'Bygga altan', notes: 'Offert från Bauhaus: 12 000 kr', revision: 2 });
    await expect(w.owner.scope.invoke('drive/update-project', { projectId: deck.id, revision: 1, status: 'done' })).rejects.toThrow(/changed since/);
    const lists = (await w.owner.scope.invoke<{ lists: TaskList[] }>('drive/list-tasks', {})).lists;
    expect(lists.find(l => l.id === deck.listId)?.name).toBe('Bygga altan');
  });

  it('removes a project and nothing else: tasks unlinked, its list kept as a shopping list, its folder kept', async () => {
    const w = await world();
    const deck = await newProject(w.owner.scope, { name: 'Altan' });
    const empty = await newProject(w.owner.scope, { name: 'Konstgräs' });
    const task = await add(w.owner.scope, { title: 'Altanen klar', projectId: deck.id, milestone: true });
    const item = await add(w.owner.scope, { title: 'Trall', listId: deck.listId });

    await expect(w.owner.scope.invoke('drive/delete-task-list', { listId: deck.listId })).rejects.toThrow(/project/);
    await w.owner.scope.invoke('drive/delete-project', { projectId: deck.id });
    await w.owner.scope.invoke('drive/delete-project', { projectId: empty.id });

    const read = await w.owner.scope.invoke<{ tasks: Task[]; lists: TaskList[] }>('drive/list-tasks', { show: 'all' });
    expect(read.tasks.find(t => t.id === task.id)).toMatchObject({ projectId: null, milestone: false });
    // Its list stays, now a list of the space's own; an unused one goes.
    expect(read.lists.find(l => l.id === deck.listId)).toMatchObject({ projectId: null, kind: 'shopping', name: 'Altan', openCount: 1 });
    expect(read.lists.some(l => l.id === empty.listId)).toBe(false);
    const items = (await w.owner.scope.invoke<{ tasks: Task[] }>('drive/list-tasks', { listId: deck.listId! })).tasks;
    expect(items).toEqual([expect.objectContaining({ id: item.id, projectId: null })]);
    expect(await w.owner.scope.invoke('drive/get-folder', { folderId: deck.folderId })).toMatchObject({ path: 'Projects/Altan' });
    await expect(w.owner.scope.invoke('drive/get-project', { projectId: deck.id })).rejects.toThrow(/not found/);
    await expect(add(w.owner.scope, { title: 'Late', projectId: deck.id })).rejects.toThrow(/not found/);
  });
});

describe('labels', () => {
  const all = async (scope: Scope) => (await scope.invoke<{ projects: Project[] }>('drive/list-projects', {})).projects;
  const update = (scope: Scope, p: Project, input: Record<string, unknown>) =>
    scope.invoke<Project>('drive/update-project', { projectId: p.id, revision: p.revision, ...input });

  it('keeps a project’s labels trimmed and each once whatever its case, in every read', async () => {
    const { owner, member } = await world();
    const hall = await newProject(owner.scope, { name: 'Hall', labels: [' house ', 'House', 'paint', 'Målning', 'MÅLNING'] });
    expect(hall.labels).toEqual(['house', 'paint', 'Målning']);
    const plain = await newProject(owner.scope, { name: 'Plain' });
    expect(plain.labels).toEqual([]);
    // Whoever reads the space reads them.
    expect(Object.fromEntries((await all(member.scope)).map(p => [p.name, p.labels]))).toEqual({ Hall: ['house', 'paint', 'Målning'], Plain: [] });
    expect((await member.scope.invoke<Project>('drive/get-project', { projectId: hall.id })).labels).toEqual(hall.labels);
    expect((await owner.scope.invoke<ShoppingRead>('drive/shopping', {})).projects.find(p => p.id === hall.id)?.labels).toEqual(hall.labels);
  });

  it('replaces them all on an update that names them, and leaves them on one that does not', async () => {
    const { owner, member } = await world();
    const made = await newProject(owner.scope, { name: 'Hall', labels: ['house', 'paint'] });
    const renamed = await update(owner.scope, made, { name: 'The hall' });
    expect(renamed).toMatchObject({ labels: ['house', 'paint'], revision: 2 });
    const fewer = await update(owner.scope, renamed, { labels: ['House'] });
    expect(fewer).toMatchObject({ labels: ['House'], revision: 3 });
    // As read: someone else's change is never saved over unseen, and who only reads may not label.
    await expect(update(owner.scope, renamed, { labels: [] })).rejects.toThrow(/changed since/);
    await expect(update(member.scope, fewer, { labels: [] })).rejects.toThrow();
    expect((await all(owner.scope))[0]!.labels).toEqual(['House']);
    expect((await update(owner.scope, fewer, { labels: [] })).labels).toEqual([]);
  });

  it('refuses an empty label, one too long, and too many', async () => {
    const { owner } = await world();
    const label = (n: number) => 'x'.repeat(n);
    for (const labels of [['  '], [label(MAX_LABEL_LENGTH + 1)], Array.from({ length: MAX_LABELS + 1 }, (_, i) => `l${i}`)])
      await expect(newProject(owner.scope, { name: 'X', labels })).rejects.toThrow();
    expect((await newProject(owner.scope, { name: 'X', labels: [label(MAX_LABEL_LENGTH)] })).labels).toHaveLength(1);
  });

  it('compares the same letter written two ways as one', () => {
    expect(distinctLabels(['caf\u00e9', 'cafe\u0301', ''])).toEqual(['caf\u00e9']);
  });

  it('gives the projects of an older space no labels and changes nothing else in them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'projects-')); dirs.push(dir);
    const open = (migrations: typeof driveMigrations) => {
      const host = new SqliteScopeHost({ dir }); host.registerModule({ ...driveModule, migrations }); return host;
    };
    const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid()), who = principalId.parse(ulid());
    const before = open(driveMigrations.filter(m => m.version < '0037'));
    await before.admin.createTenant(staff, { id: t, slug: 'home', name: 'Home' });
    await before.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
    await before.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
    await before.admin.activateScope(staff, t, s);
    for (const role of ROLES) await before.admin.defineRole(staff, t, role);
    await before.admin.assignRole(staff, { principalId: who, roleKey: 'owner', node: { tenantId: t, scopeId: s } });
    await before.getScope(who, t, s);
    const db = (before as unknown as { scopeDbFor(t: string, s: string): { prepare(sql: string): { run(...args: unknown[]): unknown; all(): Record<string, unknown>[] } } }).scopeDbFor(t, s);
    db.prepare(`INSERT INTO drive_projects (id, name, description, notes, status, created_at, created_by, updated_at, updated_by, revision)
      VALUES ('old', 'Old deck', 'From before', 'A note', 'paused', '2026-01-01T00:00:00.000Z', ?, '2026-02-01T00:00:00.000Z', ?, 4)`).run(who, who);
    const old = db.prepare('SELECT * FROM drive_projects').all()[0]!;
    expect(old).not.toHaveProperty('labels_json');
    await before.close();

    const after = open(driveMigrations);
    const scope = await after.getScope(who, t, s);
    const [read] = await all(scope);
    expect(read).toMatchObject({ id: 'old', name: 'Old deck', description: 'From before', notes: 'A note', status: 'paused', revision: 4, updatedAt: '2026-02-01T00:00:00.000Z', labels: [] });
    const now = (after as unknown as { scopeDbFor(t: string, s: string): typeof db }).scopeDbFor(t, s).prepare('SELECT * FROM drive_projects').all()[0];
    expect(now).toEqual({ ...old, labels_json: '[]' });
    expect((await update(scope, read!, { labels: ['house'] })).labels).toEqual(['house']);
    await after.close();
  });
});

describe('stores', () => {
  it('starts every space with stores common in Spain and Sweden', async () => {
    const w = await world();
    const { stores } = await w.member.scope.invoke<{ stores: Store[] }>('drive/list-stores', {});
    expect(stores.find(s => s.name === 'Lidl')?.types).toEqual(['groceries', 'diy']);
    expect(stores.find(s => s.name === 'Leroy Merlin')?.types).toEqual(['diy', 'paint', 'electrical', 'garden']);
    expect(stores).toHaveLength(DEFAULT_STORES.length);
  });

  it('gathers what to buy in a store from every shopping list and every project', async () => {
    const w = await world();
    const groceries = await newList(w.owner.scope, 'Mercadona');
    const deck = await newProject(w.owner.scope, { name: 'Bygga altan', emoji: '🪵' });
    const grass = await newProject(w.owner.scope, { name: 'Lägga konstgräs' });
    await add(w.owner.scope, { title: 'Leche', listId: groceries.id });
    await add(w.owner.scope, { title: 'Spikar', listId: groceries.id });
    await add(w.owner.scope, { title: 'Trall 28x120', listId: deck.listId });
    await add(w.owner.scope, { title: 'Träolja', listId: deck.listId });
    await add(w.owner.scope, { title: 'Konstgräs 20 m²', listId: grass.listId });
    await add(w.owner.scope, { title: 'Present', listId: groceries.id });
    // A to-do is never something to buy, whatever it is called.
    await add(w.owner.scope, { title: 'Köpa trall', projectId: deck.id });

    const leroy = await storeView(w.owner.scope, 'store-leroy-merlin');
    expect(titles(leroy)).toEqual([['Bygga altan', ['Trall 28x120', 'Träolja']], ['Lägga konstgräs', ['Konstgräs 20 m²']], ['Mercadona', ['Spikar']]]);
    expect(leroy.unsorted.map(i => i.title)).toEqual(['Present']);
    expect(titles(await storeView(w.owner.scope, 'store-lidl'))).toEqual([['Bygga altan', ['Trall 28x120']], ['Mercadona', ['Leche', 'Spikar']]]);
    expect(titles(await storeView(w.owner.scope, 'store-ikea'))).toEqual([]);

    // The device's copy: the same items, with what it needs to sort them offline.
    const all = await w.member.scope.invoke<ShoppingRead>('drive/shopping', {});
    expect(all.items.map(i => i.title).sort()).toEqual(['Konstgräs 20 m²', 'Leche', 'Present', 'Spikar', 'Trall 28x120', 'Träolja']);
    expect(all.projects.map(p => p.name).sort()).toEqual(['Bygga altan', 'Lägga konstgräs']);
    expect(all.stores.length).toBe(DEFAULT_STORES.length);
    expect(all.canWrite).toBe(false);
  });

  it('shows an item pinned to a store there only, until the store is removed', async () => {
    const w = await world();
    const list = await newList(w.owner.scope, 'Hem');
    const shelf = await add(w.owner.scope, { title: 'Hylla', listId: list.id, storeType: 'diy', storeId: 'store-ikea' });
    expect(titles(await storeView(w.owner.scope, 'store-ikea'))).toEqual([['Hem', ['Hylla']]]);
    // Its type alone would put it in Leroy Merlin: the pin says not.
    expect(titles(await storeView(w.owner.scope, 'store-leroy-merlin'))).toEqual([]);

    await w.owner.scope.invoke('drive/delete-store', { storeId: 'store-ikea' });
    const [after] = (await w.owner.scope.invoke<{ tasks: Task[] }>('drive/list-tasks', { listId: list.id })).tasks;
    expect(after).toMatchObject({ id: shelf.id, storeId: null, storeType: 'diy' });
    expect(titles(await storeView(w.owner.scope, 'store-leroy-merlin'))).toEqual([['Hem', ['Hylla']]]);
    await expect(add(w.owner.scope, { title: 'X', listId: list.id, storeId: 'store-ikea' })).rejects.toThrow(/not found/);
  });

  it('ticks off the item itself from the store, so every list and project sees it bought', async () => {
    const w = await world();
    const deck = await newProject(w.owner.scope, { name: 'Altan' });
    await add(w.owner.scope, { title: 'Trall', listId: deck.listId });
    const [group] = (await storeView(w.owner.scope, 'store-bauhaus')).groups;
    const bought = await change(w.owner.scope, group!.items[0]!, { status: 'completed' });
    expect(bought.completedBy).toBe(w.owner.id);
    expect((await storeView(w.owner.scope, 'store-bauhaus')).groups).toEqual([]);
    expect(await w.owner.scope.invoke<Project>('drive/get-project', { projectId: deck.id })).toMatchObject({ toBuy: 0 });
    // Bought on the project's list, it is what that list suggests from next time.
    const read = await w.owner.scope.invoke<{ tasks: Task[] }>('drive/list-tasks', { listId: deck.listId!, show: 'all' });
    expect(read.tasks).toEqual([expect.objectContaining({ title: 'Trall', status: 'completed' })]);
  });

  it('keeps a type that was said, even none, and lets a store be renamed and retyped', async () => {
    const w = await world();
    const list = await newList(w.owner.scope, 'Hem');
    expect(await add(w.owner.scope, { title: 'Mjölk', listId: list.id, storeType: null })).toMatchObject({ storeType: null });
    expect(await add(w.owner.scope, { title: 'Mjölk', listId: list.id, storeType: 'other' })).toMatchObject({ storeType: 'other' });
    // A to-do is not guessed for: it is not bought.
    expect(await add(w.owner.scope, { title: 'Mjölk' })).toMatchObject({ storeType: null });

    const corner = await w.owner.scope.invoke<Store>('drive/create-store', { name: 'Chino', types: ['other', 'groceries'] });
    expect(corner.types).toEqual(['groceries', 'other']);
    const retyped = await w.owner.scope.invoke<Store>('drive/update-store', { storeId: corner.id, revision: 1, types: ['groceries'] });
    expect(retyped).toMatchObject({ types: ['groceries'], revision: 2 });
    await expect(w.owner.scope.invoke('drive/update-store', { storeId: corner.id, revision: 1, name: 'Bazar' })).rejects.toThrow(/changed since/);
  });
});

describe('limits and edges', () => {
  it('reads every thing to buy a page at a time, and finds a store’s items however many others there are', async () => {
    const { owner } = await world();
    const food = await newList(owner.scope, 'Mat');
    for (let i = 0; i < 1_000; i++) await add(owner.scope, { title: `Mjölk ${i}`, listId: food.id, storeType: 'groceries' });
    await add(owner.scope, { title: 'Trallskruv', listId: food.id, storeType: 'diy' });
    const first = await owner.scope.invoke<ShoppingRead>('drive/shopping', {});
    expect(first.items).toHaveLength(1_000);
    expect(first.next).not.toBeNull();
    const second = await owner.scope.invoke<ShoppingRead>('drive/shopping', { after: first.next });
    expect(second.items.map(i => i.title)).toEqual(['Trallskruv']);
    expect(second.next).toBeNull();
    await expect(owner.scope.invoke('drive/shopping', { after: 'nonsense' })).rejects.toThrow();
    // The newest item is the one a single page leaves out; the store matches before it limits.
    const diy = await owner.scope.invoke<Store>('drive/create-store', { name: 'Brico', types: ['diy'] });
    expect(titles(await storeView(owner.scope, diy.id))).toEqual([['Mat', ['Trallskruv']]]);
  }, 60_000);

  it('reads a project’s tasks and its things to buy each within its own limits', async () => {
    const { owner } = await world();
    const deck = await newProject(owner.scope, { name: 'Altan' });
    const milestone = await add(owner.scope, { title: 'Golv lagt', milestone: true, projectId: deck.id, due: '2026-01-01' });
    await owner.scope.invoke('drive/update-task', { taskId: milestone.id, revision: milestone.revision, status: 'completed' });
    // Bought after the milestone was reached, so newer among the finished; and more open than one read's open limit.
    for (let i = 0; i < 100; i++) {
      const bought = await add(owner.scope, { title: `Skruv ${i}`, listId: deck.listId });
      await owner.scope.invoke('drive/update-task', { taskId: bought.id, revision: bought.revision, status: 'completed' });
    }
    for (let i = 0; i < 500; i++) await add(owner.scope, { title: `Bräda ${i}`, listId: deck.listId, due: '2026-01-01' });
    await add(owner.scope, { title: 'Gjut plintar', projectId: deck.id, due: '2027-06-01' });
    const read = await owner.scope.invoke<{ tasks: Task[] }>('drive/list-tasks', { projectId: deck.id, show: 'all' });
    const titles = new Set(read.tasks.map(t => t.title));
    expect(titles.has('Gjut plintar')).toBe(true);
    expect(titles.has('Golv lagt')).toBe(true);
    expect(read.tasks.filter(t => t.listId === deck.listId && t.status !== 'completed')).toHaveLength(500);
  }, 120_000);

  it('keeps a milestone only in a project', async () => {
    const { owner } = await world();
    const deck = await newProject(owner.scope, { name: 'Altan' });
    expect((await add(owner.scope, { title: 'Klart', milestone: true })).milestone).toBe(false);
    expect((await add(owner.scope, { title: 'Golv lagt', milestone: true, projectId: deck.id })).milestone).toBe(true);
  });

  it('starts a project beside a hundred lists, and reads its list with them', async () => {
    const { owner } = await world();
    for (let i = 0; i < 100; i++) await newList(owner.scope, `Lista ${String(i).padStart(3, '0')}`, 'tasks');
    await expect(newList(owner.scope, 'En till')).rejects.toThrow(/at most 100 lists/);
    // "Ö" sorts after every "Lista": the last list a read returns.
    const project = await newProject(owner.scope, { name: 'Öppen spis' });
    const read = await owner.scope.invoke<ShoppingRead>('drive/shopping', {});
    expect(read.lists.some(l => l.id === project.listId)).toBe(true);
  }, 60_000);

  it('gives a project a folder of its own even when a hundred share its name', async () => {
    const { owner } = await world();
    const folders = new Set<string | null>();
    for (let i = 0; i < 101; i++) folders.add((await newProject(owner.scope, { name: 'Altan' })).folderId);
    expect(folders.has(null)).toBe(false);
    expect(folders.size).toBe(101);
  }, 60_000);
});
