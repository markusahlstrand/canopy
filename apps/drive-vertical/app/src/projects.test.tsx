import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { selectSite, type Project, type ShoppingRead, type Store, type Task, type TaskList } from './api';
import { resetWrites } from './pending-writes';
import {
  clearSchedule, openSchedule, projectChanged, projectRemoved, READ_AGAIN_MS, refreshShopping, savedSchedules, scheduleStored, spaceKey, writeOrigin,
} from './schedule-store';
import { StoreView, storesInOrder } from './store-view';
import { linksIn, ProjectsView, sortProjects } from './projects-view';
import { timelineOf } from './project-timeline';
import { ShoppingAdd } from './shopping-list';

const stamps = { createdAt: '2026-12-01T00:00:00Z', createdBy: 'p1', updatedAt: '2026-12-01T00:00:00Z', updatedBy: 'p1', revision: 1 };
const task = (over: Partial<Task> & { id: string; title: string }): Task => ({
  notes: '', status: 'needs-action', due: null, assignee: null, completedAt: null, completedBy: null, recurrence: null, nextTaskId: null, listId: null,
  showFrom: null, showBefore: null, projectId: null, milestone: false, storeType: null, storeId: null, parentId: null, position: null, ...stamps, ...over,
});
const list = (over: Partial<TaskList> & { id: string; name: string }): TaskList => ({ kind: 'shopping', projectId: null, ...stamps, ...over } as TaskList);
const project = (over: Partial<Project> & { id: string; name: string }): Project => ({
  description: '', notes: '', status: 'active', startDate: null, targetDate: null, emoji: null, color: null, labels: [], folderId: `f-${over.id}`, listId: `l-${over.id}`,
  openTasks: 0, doneTasks: 0, toBuy: 0, ...stamps, ...over,
});
const store = (id: string, name: string, types: Store['types']): Store => ({ id, name, types, ...stamps });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
function serve(routes: Record<string, (init?: RequestInit, url?: string) => Response | Promise<Response>>) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const route = routes[`${init?.method ?? 'GET'} ${url.split('?')[0]!}`];
    return route ? route(init, url) : json({ people: [] });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
const offline = () => vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
/** The space a request was sent to. */
const siteOf = (init?: RequestInit) => new Headers(init?.headers).get('x-site');
/** An answer that waits until `answer` is called. */
function later<T>() {
  let answer!: (value: T) => void;
  const promise = new Promise<T>(resolve => { answer = resolve; });
  return { promise, answer };
}

const DECK = project({ id: 'deck', name: 'Bygga altan', emoji: '🪚', toBuy: 2, openTasks: 1, doneTasks: 1 });
const LISTS = [list({ id: 'l-food', name: 'Mat' }), list({ id: 'l-deck', name: 'Bygga altan', projectId: 'deck' }), list({ id: 'l-todo', name: 'Hemma', kind: 'tasks' })];
const STORES = [store('s-leroy', 'Leroy Merlin', ['diy', 'paint', 'electrical', 'garden']), store('s-lidl', 'Lidl', ['groceries', 'diy']), store('s-ikea', 'IKEA', ['furniture'])];
const ITEMS = [
  task({ id: 'i1', title: 'Skruv', listId: 'l-deck', projectId: 'deck', storeType: 'diy', revision: 3 }),
  task({ id: 'i2', title: 'Mjölk', listId: 'l-food', storeType: 'groceries' }),
  task({ id: 'i3', title: 'Trall', listId: 'l-deck', projectId: 'deck', storeType: 'diy', storeId: 's-leroy' }),
  task({ id: 'i4', title: 'Lampa', listId: 'l-food', storeType: 'electrical' }),
  task({ id: 'i5', title: 'Något', listId: 'l-food' }),
];
const shopping = (over: Partial<ShoppingRead> = {}): ShoppingRead =>
  ({ items: ITEMS, lists: LISTS, projects: [DECK], stores: STORES, canWrite: true, me: 'me', next: null, ...over });

beforeEach(async () => { await clearSchedule(); await openSchedule('anna@example.com'); });
afterEach(async () => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); selectSite(null); await scheduleStored(); resetWrites(); });

describe('a project’s timeline', () => {
  const dated = [
    task({ id: 'a', title: 'Gjuta plintar', due: '2027-04-10' }),
    task({ id: 'b', title: 'Bygglov klart', due: '2027-04-01', milestone: true, status: 'completed' }),
    task({ id: 'c', title: 'Invigning', milestone: true }),
    task({ id: 'd', title: 'Odaterad uppgift' }),
  ];

  it('lays dated tasks out between the start and the target, earliest first', () => {
    const line = timelineOf({ startDate: '2027-04-01', targetDate: '2027-04-21' }, dated, '2027-04-11');
    expect(line).toMatchObject({ from: '2027-04-01', to: '2027-04-21', fromSet: true, toSet: true, today: 0.5 });
    expect(line.marks.map(m => [m.task.id, m.at, m.milestone, m.done])).toEqual([['b', 0, true, true], ['a', 0.45, false, false]]);
    expect(line.undated.map(t => t.id)).toEqual(['c']);
  });

  it('stretches to a task outside the project’s dates, and makes up the ends it does not have', () => {
    const line = timelineOf({ startDate: '2027-04-05', targetDate: null }, dated, '2027-01-01');
    expect(line).toMatchObject({ from: '2027-04-01', fromSet: false, to: '2027-04-10', toSet: false, today: null });
    expect(timelineOf({ startDate: '2027-04-05', targetDate: null }, [], '2027-01-01')).toMatchObject({ from: '2027-04-05', to: '2027-05-05' });
    expect(timelineOf({ startDate: null, targetDate: null }, [], '2027-01-01')).toMatchObject({ from: '2027-01-01', to: '2027-01-31', today: 0 });
  });
});

describe('the pieces', () => {
  it('puts the stores picked lately first, then the rest by name', () => {
    expect(storesInOrder(STORES, ['s-lidl']).map(s => s.name)).toEqual(['Lidl', 'IKEA', 'Leroy Merlin']);
  });
  it('orders projects by where they stand, then by name', () => {
    const order = sortProjects([project({ id: 'z', name: 'Z', status: 'done' }), project({ id: 'b', name: 'b', status: 'planned' }), project({ id: 'a', name: 'A', status: 'planned' }), project({ id: 'y', name: 'Y' })]);
    expect(order.map(p => p.id)).toEqual(['y', 'a', 'b', 'z']);
  });
  it('finds the links in a project’s notes, each once', () => {
    expect(linksIn('Trall: https://www.leroymerlin.es/p/trall-123. Se även (https://bauhaus.se/x) och https://www.leroymerlin.es/p/trall-123'))
      .toEqual(['https://www.leroymerlin.es/p/trall-123', 'https://bauhaus.se/x']);
  });
});

describe('at the store', () => {
  it('gathers what a store sells from every list and project, under what each is for', async () => {
    serve({ 'GET /api/shopping': () => json(shopping()) });
    localStorage.setItem('canopy.store.recent:', JSON.stringify(['s-leroy']));
    render(<StoreView />);
    expect(await screen.findByRole('heading', { name: 'At Leroy Merlin' })).toBeTruthy();
    const deck = screen.getByRole('region', { name: 'Bygga altan' });
    expect(within(deck).getAllByRole('checkbox').map(c => c.getAttribute('aria-label'))).toEqual(['Skruv', 'Trall']);
    expect(within(deck).getByText('Only here')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Mat' })).getByRole('checkbox', { name: 'Lampa' })).toBeTruthy();
    // Groceries are not sold here; the item nobody sorted is offered to be.
    expect(screen.queryByText('Mjölk')).toBeNull();
    expect(within(screen.getByRole('region', { name: 'Not sorted yet' })).getByText('Något')).toBeTruthy();
    // Projects come before lists.
    expect(screen.getAllByRole('region').map(r => r.getAttribute('aria-label'))).toEqual(['At Leroy Merlin', 'Bygga altan', 'Mat', 'Not sorted yet']);
  });

  it('leaves an item pinned to one store out of the others that sell its kind', async () => {
    serve({ 'GET /api/shopping': () => json(shopping()) });
    render(<StoreView />);
    // No store picked before: the picker, with what each has to buy.
    fireEvent.click(await screen.findByRole('button', { name: /Lidl/ }));
    expect(await screen.findByRole('heading', { name: 'At Lidl' })).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Bygga altan' })).getAllByRole('checkbox').map(c => c.getAttribute('aria-label'))).toEqual(['Skruv']);
    expect(within(screen.getByRole('region', { name: 'Mat' })).getAllByRole('checkbox').map(c => c.getAttribute('aria-label'))).toEqual(['Mjölk']);
    // Remembered: the next visit starts there.
    expect(JSON.parse(localStorage.getItem('canopy.store.recent:')!)).toEqual(['s-lidl']);
  });

  it('ticks off the item itself, on its own list, and keeps it in sight struck through', async () => {
    const fetch = serve({
      'GET /api/shopping': () => json(shopping()),
      'PATCH /api/tasks/i1': init => json({ ...ITEMS[0]!, ...JSON.parse(init!.body as string), revision: 4 }),
    });
    localStorage.setItem('canopy.store.recent:', JSON.stringify(['s-leroy']));
    render(<StoreView />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Skruv' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks/i1', expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ revision: 3, status: 'completed' }),
    })));
    expect(await screen.findByRole('checkbox', { name: 'Skruv, bought' })).toBeTruthy();
    expect(screen.getByText('Skruv').className).toContain('line-through');
    // The saved copy no longer has it to buy: the next store visit will not show it.
    await waitFor(() => expect(savedSchedules().spaces.get(spaceKey())?.toBuy?.map(t => t.id)).not.toContain('i1'));
  });

  it('puts an item ticked by mistake back to buy when it is unticked', async () => {
    let revision = 3;
    serve({
      'GET /api/shopping': () => json(shopping()),
      'PATCH /api/tasks/i1': init => json({ ...ITEMS[0]!, ...JSON.parse(init!.body as string), revision: ++revision }),
    });
    localStorage.setItem('canopy.store.recent:', JSON.stringify(['s-leroy']));
    render(<StoreView />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Skruv' }));
    await waitFor(() => expect(savedSchedules().spaces.get(spaceKey())?.toBuy?.map(t => t.id)).not.toContain('i1'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Skruv, bought' }));
    await waitFor(() => expect(savedSchedules().spaces.get(spaceKey())?.toBuy?.find(t => t.id === 'i1')?.status).toBe('needs-action'));
  });

  it('reads every page of things to buy into the device’s copy', async () => {
    const more = task({ id: 'i9', title: 'Färg', listId: 'l-food', storeType: 'paint' });
    serve({ 'GET /api/shopping': (_init, url) => json(url!.includes('after=p2') ? shopping({ items: [more] }) : shopping({ next: 'p2' })) });
    await refreshShopping();
    expect(savedSchedules().spaces.get(spaceKey())?.toBuy?.map(t => t.id)).toEqual([...ITEMS.map(t => t.id), 'i9']);
  });

  it('follows every page, however many, and keeps none as all of it while there is more', async () => {
    const pages = 25;
    serve({
      'GET /api/shopping': (_init, url) => {
        const at = Number(new URL(url!, 'http://x').searchParams.get('after') ?? 0);
        return json(shopping({ items: [task({ id: `p${at}`, title: `Sak ${at}`, listId: 'l-food' })], next: at + 1 < pages ? String(at + 1) : null }));
      },
    });
    expect(await refreshShopping()).toBe('kept');
    expect(savedSchedules().spaces.get(spaceKey())?.toBuy).toHaveLength(pages);
  });

  it('reads from the start again when a store goes between pages', async () => {
    const unpinned = ITEMS.map(t => (t.storeId === 's-leroy' ? { ...t, storeId: null, revision: 2 } : t));
    const without = STORES.filter(s => s.id !== 's-leroy');
    let firsts = 0;
    serve({
      'GET /api/shopping': (_init, url) => {
        if (url!.includes('after=')) return json(shopping({ items: [], stores: without }));
        // The first page was read while Leroy Merlin was still there, with Trall pinned to it.
        return json(firsts++ === 0 ? shopping({ next: 'p2' }) : shopping({ items: unpinned, stores: without, next: 'p2' }));
      },
    });
    await refreshShopping();
    const saved = savedSchedules().spaces.get(spaceKey())!;
    expect(saved.stores?.map(s => s.id)).toEqual(['s-lidl', 's-ikea']);
    expect(saved.toBuy?.find(t => t.id === 'i3')?.storeId).toBeNull();
  });

  it('keeps nothing from a read that saves kept overtaking, says so, and asks again', async () => {
    serve({ 'GET /api/shopping': () => json(shopping()) });
    await refreshShopping();
    offline();
    localStorage.setItem('canopy.store.recent:', JSON.stringify(['s-ikea']));
    render(<StoreView />);
    expect(await screen.findByText(/Couldn’t reach the server/)).toBeTruthy();
    // Back online, but a save lands during every attempt of the next read.
    let reads = 0;
    serve({ 'GET /api/shopping': () => { if (++reads <= 3) projectChanged(writeOrigin(), DECK); return json(shopping({ stores: [...STORES, store('s-new', 'Brico', ['diy'])] })); } });
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(reads).toBe(3));
    expect(savedSchedules().spaces.get(spaceKey())?.stores?.some(s => s.id === 's-new')).toBe(false);
    expect(screen.getByText(/Couldn’t reach the server/)).toBeTruthy();
    // Asked again shortly, it is kept and the note goes.
    await waitFor(() => expect(screen.queryByText(/Couldn’t reach the server/)).toBeNull(), { timeout: READ_AGAIN_MS + 2_000 });
    expect(savedSchedules().spaces.get(spaceKey())?.stores?.some(s => s.id === 's-new')).toBe(true);
  }, 10_000);

  it('unpins what was to be bought only at a store removed, even when the read after it fails', async () => {
    let up = true;
    serve({
      'GET /api/shopping': () => (up ? json(shopping()) : json({ error: 'down' }, 500)),
      'DELETE /api/stores/s-leroy': () => { up = false; return json({ ok: true }); },
    });
    render(<StoreView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Stores' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Leroy Merlin/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove store' }));
    await waitFor(() => expect(savedSchedules().spaces.get(spaceKey())?.stores?.some(s => s.id === 's-leroy')).toBe(false));
    const trall = savedSchedules().spaces.get(spaceKey())?.toBuy?.find(t => t.id === 'i3');
    expect(trall).toMatchObject({ storeId: null, storeType: 'diy', revision: 2 });
    // So it shows in Lidl, which sells its kind.
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    fireEvent.click(await screen.findByRole('button', { name: /Lidl/ }));
    expect(within(screen.getByRole('region', { name: 'Bygga altan' })).getByRole('checkbox', { name: 'Trall' })).toBeTruthy();
  });

  it('sorts from this device’s copy when the server cannot be reached', async () => {
    serve({ 'GET /api/shopping': () => json(shopping()) });
    await refreshShopping();
    offline();
    localStorage.setItem('canopy.store.recent:', JSON.stringify(['s-ikea']));
    render(<StoreView />);
    expect(await screen.findByText(/Couldn’t reach the server/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'At IKEA' })).toBeTruthy();
    expect(screen.getByText('Nothing to buy at IKEA')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Change store' }));
    fireEvent.click(screen.getByRole('button', { name: /Leroy Merlin/ }));
    // Read, not ticked: nothing can be saved without the server.
    expect(within(screen.getByRole('region', { name: 'Bygga altan' })).getByRole('checkbox', { name: 'Trall' })).toHaveProperty('disabled', true);
    expect(screen.getByLabelText('Where to buy Något')).toHaveProperty('disabled', true);
  });

  it('sends a kind of store for an item nobody sorted', async () => {
    const fetch = serve({
      'GET /api/shopping': () => json(shopping()),
      'PATCH /api/tasks/i5': init => json({ ...ITEMS[4]!, ...JSON.parse(init!.body as string), revision: 2 }),
    });
    localStorage.setItem('canopy.store.recent:', JSON.stringify(['s-leroy']));
    render(<StoreView />);
    fireEvent.change(await screen.findByLabelText('Where to buy Något'), { target: { value: 'garden' } });
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks/i5', expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ revision: 1, storeType: 'garden' }),
    })));
  });
});

describe('projects', () => {
  const GRASS = project({ id: 'grass', name: 'Lägga konstgräs', status: 'planned', targetDate: '2027-05-01' });

  it('lists the space’s projects, the ones under way first', async () => {
    serve({ 'GET /api/shopping': () => json(shopping({ projects: [GRASS, DECK] })) });
    render(<ProjectsView />);
    const cards = await screen.findAllByRole('button', { name: /^Open / });
    expect(cards.map(c => c.getAttribute('aria-label'))).toEqual(['Open Bygga altan', 'Open Lägga konstgräs']);
    expect(within(cards[0]!).getByText('2 to buy')).toBeTruthy();
    expect(within(cards[0]!).getByText('1 of 2 tasks done')).toBeTruthy();
    expect(within(cards[1]!).getByText('Planned')).toBeTruthy();
  });

  it('makes a project and opens its page', async () => {
    const made = project({ id: 'cupboard', name: 'Skåp i tvättstugan', status: 'planned', emoji: '🧺' });
    let projects: Project[] = [];
    const fetch = serve({
      'GET /api/shopping': () => json(shopping({ projects })),
      'POST /api/projects': () => { projects = [made]; return json(made); },
      'GET /api/tasks': () => json({ tasks: [], lists: LISTS, canWrite: true, me: 'me' }),
    });
    render(<ProjectsView />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'New project' }))[0]!);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Skåp i tvättstugan' } });
    fireEvent.click(screen.getByRole('button', { name: 'Emoji 🧺' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/projects', expect.objectContaining({ method: 'POST' })));
    const sent = JSON.parse(fetch.mock.calls.find(([url, init]) => url === '/api/projects' && init?.method === 'POST')![1]!.body as string);
    expect(sent).toMatchObject({ name: 'Skåp i tvättstugan', status: 'planned', emoji: '🧺', startDate: null, targetDate: null });
    expect(await screen.findByRole('heading', { name: 'Skåp i tvättstugan' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Tasks' })).toBeTruthy();
  });

  it('refuses a target before the start without asking the server', async () => {
    const fetch = serve({ 'GET /api/shopping': () => json(shopping({ projects: [] })) });
    render(<ProjectsView />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'New project' }))[0]!);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Altan' } });
    fireEvent.change(screen.getByLabelText('Start'), { target: { value: '2027-05-01' } });
    fireEvent.change(screen.getByLabelText('Target'), { target: { value: '2027-04-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    expect(await screen.findByText('The target date can’t be before the start.')).toBeTruthy();
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('says what stays before deleting a project, and leaves its tasks without it', async () => {
    let gone = false;
    const fetch = serve({
      // The server unlinks what the project held, as `drive/delete-project` does.
      'GET /api/shopping': () => json(gone ? shopping({ projects: [], items: ITEMS.map(t => ({ ...t, projectId: null })), lists: LISTS.map(l => ({ ...l, projectId: null })) }) : shopping()),
      'GET /api/tasks': () => json({ tasks: [task({ id: 't1', title: 'Gjuta plintar', projectId: 'deck', listId: 'l-todo' })], lists: LISTS, canWrite: true, me: 'me' }),
      'DELETE /api/projects/deck': () => { gone = true; return json({ ok: true }); },
    });
    render(<ProjectsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open Bygga altan' }));
    expect(await screen.findByText('Gjuta plintar')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete…' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Its tasks stay where they are, without a project.')).toBeTruthy();
    expect(within(dialog).getByText(/Its folder, and every file in it, stays in the drive/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete project' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/projects/deck', expect.objectContaining({ method: 'DELETE' })));
    // Back on the index, and the device's copy has the task without its project.
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Bygga altan' })).toBeNull());
    const saved = savedSchedules().spaces.get(spaceKey())!;
    expect(saved.toBuy?.filter(t => t.projectId === 'deck')).toEqual([]);
  });

  it('keeps tasks and the list when a project is removed from the device’s copy', async () => {
    serve({ 'GET /api/shopping': () => json(shopping()) });
    await refreshShopping();
    projectRemoved(spaceKey(), 'deck');
    const saved = savedSchedules().spaces.get(spaceKey())!;
    expect(saved.projects).toEqual([]);
    expect(saved.toBuy?.map(t => [t.id, t.projectId])).toEqual([['i1', null], ['i2', null], ['i3', null], ['i4', null], ['i5', null]]);
    expect(saved.lists.find(l => l.id === 'l-deck')).toMatchObject({ projectId: null });
  });

  it('a new task on a project’s page belongs to the project', async () => {
    const fetch = serve({
      'GET /api/shopping': () => json(shopping()),
      'GET /api/tasks': () => json({ tasks: [], lists: LISTS, canWrite: true, me: 'me' }),
      'POST /api/tasks': init => json(task({ id: 'new', title: 'x', ...JSON.parse(init!.body as string) })),
    });
    render(<ProjectsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open Bygga altan' }));
    fireEvent.change(await screen.findByLabelText('New task'), { target: { value: 'Gjuta plintar' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks', expect.objectContaining({ method: 'POST' })));
    const sent = JSON.parse(fetch.mock.calls.find(([url, init]) => url === '/api/tasks' && init?.method === 'POST')![1]!.body as string);
    expect(sent).toMatchObject({ title: 'Gjuta plintar', projectId: 'deck' });
  });
});

describe('the shopping field', () => {
  it('reads a store dismissed earlier again once its words left the field and came back', async () => {
    serve({ 'GET /api/task-lists/l-food/suggestions': () => json({ suggestions: [], known: [] }) });
    const onAdd = vi.fn();
    render(<ShoppingAdd listId="l-food" open={[]} canWrite version={0} stores={STORES} onAdd={onAdd} onError={() => {}} />);
    const field = screen.getByLabelText('New item');
    fireEvent.change(field, { target: { value: 'Hyllplan $IKEA' } });
    fireEvent.click(screen.getByTitle('Keep “$IKEA” as text'));
    expect(screen.queryByText('Only at IKEA')).toBeNull();
    // Still in the field: still text.
    fireEvent.change(field, { target: { value: 'Hyllplan $IKEA vit' } });
    expect(screen.queryByText('Only at IKEA')).toBeNull();
    // Gone and typed again: read again.
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.change(field, { target: { value: 'Hyllplan $IKEA' } });
    expect(screen.getByText('Only at IKEA')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ title: 'Hyllplan', storeId: 's-ikea' }));
  });

  it('pins the store said in the name even after a kind of shop was picked beside it', async () => {
    serve({ 'GET /api/task-lists/l-food/suggestions': () => json({ suggestions: [], known: [] }) });
    const onAdd = vi.fn();
    render(<ShoppingAdd listId="l-food" open={[]} canWrite version={0} stores={STORES} onAdd={onAdd} onError={() => {}} />);
    const field = screen.getByLabelText('New item');
    fireEvent.change(field, { target: { value: 'Hyllplan' } });
    fireEvent.change(screen.getByLabelText('Where to buy'), { target: { value: 'diy' } });
    fireEvent.change(field, { target: { value: 'Hyllplan $IKEA' } });
    expect(screen.getByText('Only at IKEA')).toBeTruthy();
    expect(screen.queryByLabelText('Where to buy')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ title: 'Hyllplan', storeId: 's-ikea' }));
  });
});

describe('a project’s page', () => {
  const file = (id: string, name: string) => ({ id, name, pinned_name: null, updated_at: '2026-12-01T00:00:00Z' });
  const openTab = async (name: string) => {
    fireEvent.click(await screen.findByRole('button', { name: 'Open Bygga altan' }));
    fireEvent.mouseDown(await screen.findByRole('tab', { name }), { button: 0 });
  };

  it('keeps saying an upload failed when the folder is listed again, and lists the rest of a big folder', async () => {
    serve({
      'GET /api/shopping': () => json(shopping()),
      'GET /api/tasks': () => json({ tasks: [], lists: LISTS, canWrite: true, me: 'me' }),
      'GET /api/folders/f-deck/all-files': (_init, url) => json(url!.includes('after=n1')
        ? { entries: [file('f2', 'offert.pdf')], next: null } : { entries: [file('f1', 'ritning.jpg')], next: 'n1' }),
      'POST /api/folders/f-deck/content': () => json({ error: 'too big' }, 413),
    });
    render(<ProjectsView />);
    await openTab('Research');
    expect(await screen.findByText('ritning.jpg')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show more files' }));
    expect(await screen.findByText('offert.pdf')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show more files' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Upload to the project folder'), { target: { files: [new File(['x'], 'stor.png')] } });
    expect(await screen.findByText('“stor.png” couldn’t be uploaded.')).toBeTruthy();
    // The listing read after it answered; the failure is still said.
    await waitFor(() => expect(screen.queryByText('Uploading…')).toBeNull());
    expect(screen.getByText('“stor.png” couldn’t be uploaded.')).toBeTruthy();
  });

  it('uploads every file of a batch to the space it was picked in', async () => {
    selectSite('home');
    const first = later<Response>();
    const sent: (string | null)[] = [];
    serve({
      'GET /api/shopping': () => json(shopping()),
      'GET /api/tasks': () => json({ tasks: [], lists: LISTS, canWrite: true, me: 'me' }),
      'GET /api/folders/f-deck/all-files': () => json({ entries: [], next: null }),
      'POST /api/folders/f-deck/content': init => { sent.push(siteOf(init)); return sent.length === 1 ? first.promise : json({ id: 'x' }); },
    });
    render(<ProjectsView />);
    await openTab('Research');
    await screen.findByText(/Nothing here yet/);
    fireEvent.change(screen.getByLabelText('Upload to the project folder'), { target: { files: [new File(['a'], 'a.png'), new File(['b'], 'b.png')] } });
    await waitFor(() => expect(sent).toHaveLength(1));
    // Another space is opened while the first file is on its way.
    selectSite('away');
    first.answer(json({ id: 'a' }));
    await waitFor(() => expect(sent).toEqual(['home', 'home']));
  });

  it('keeps a project saved after another space was opened in the space it was saved in', async () => {
    selectSite('home');
    const answer = later<Response>();
    serve({
      'GET /api/shopping': () => json(shopping()),
      'GET /api/tasks': () => json({ tasks: [], lists: LISTS, canWrite: true, me: 'me' }),
      'PATCH /api/projects/deck': () => answer.promise,
    });
    render(<ProjectsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open Bygga altan' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Bygga altan i lärk' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    selectSite('away');
    answer.answer(json({ ...DECK, name: 'Bygga altan i lärk', revision: 2 }));
    await waitFor(() => expect(savedSchedules().spaces.get('home')?.projects?.[0]?.name).toBe('Bygga altan i lärk'));
    expect(savedSchedules().spaces.get('away')?.projects ?? null).toBeNull();
  });

  it('keeps no answer of a save made before signing out', async () => {
    const answer = later<Response>();
    serve({
      'GET /api/shopping': () => json(shopping()),
      'GET /api/tasks': () => json({ tasks: [], lists: LISTS, canWrite: true, me: 'me' }),
      'PATCH /api/projects/deck': () => answer.promise,
    });
    render(<ProjectsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open Bygga altan' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Bygga altan i lärk' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await clearSchedule();
    answer.answer(json({ ...DECK, name: 'Bygga altan i lärk', revision: 2 }));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(savedSchedules().spaces.size).toBe(0);
  });

  it('asks before leaving notes that were not saved', async () => {
    serve({
      'GET /api/shopping': () => json(shopping()),
      'GET /api/tasks': () => json({ tasks: [], lists: LISTS, canWrite: true, me: 'me' }),
      'GET /api/folders/f-deck/all-files': () => json({ entries: [], next: null }),
    });
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    render(<ProjectsView />);
    await openTab('Research');
    fireEvent.change(await screen.findByLabelText('Project notes'), { target: { value: 'Mät två gånger' } });
    fireEvent.click(screen.getByRole('button', { name: 'All projects' }));
    expect(confirm).toHaveBeenCalled();
    expect(screen.getByLabelText('Project notes')).toHaveProperty('value', 'Mät två gånger');
  });

  it('saves again over someone else’s change with the revision now read, keeping what was typed', async () => {
    let current = DECK;
    const fetch = serve({
      'GET /api/shopping': () => json(shopping({ projects: [current] })),
      'GET /api/tasks': () => json({ tasks: [], lists: LISTS, canWrite: true, me: 'me' }),
      'PATCH /api/projects/deck': init => {
        const body = JSON.parse(init!.body as string);
        if (body.revision !== current.revision) return json({ error: 'conflict' }, 409);
        current = { ...current, ...body, revision: current.revision + 1 };
        return json(current);
      },
    });
    render(<ProjectsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open Bygga altan' }));
    // Someone else changes it meanwhile.
    current = { ...DECK, description: 'Lärk', revision: 2 };
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Bygga altan i lärk' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/Someone else changed this project meanwhile/)).toBeTruthy();
    expect(screen.getByLabelText('Name')).toHaveProperty('value', 'Bygga altan i lärk');
    await waitFor(() => expect(savedSchedules().spaces.get(spaceKey())?.projects?.[0]?.revision).toBe(2));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('heading', { name: 'Bygga altan i lärk' })).toBeTruthy();
    const patches = fetch.mock.calls.filter(([url, init]) => url === '/api/projects/deck' && init?.method === 'PATCH').map(([, init]) => JSON.parse(init!.body as string));
    // Only what was changed is sent: their description stays.
    expect(patches).toEqual([{ revision: 1, name: 'Bygga altan i lärk' }, { revision: 2, name: 'Bygga altan i lärk' }]);
    expect(current.description).toBe('Lärk');
  });

  it('never saves a draft over a change read after it was started, unseen', async () => {
    let current = DECK;
    const fetch = serve({
      'GET /api/shopping': () => json(shopping({ projects: [current] })),
      'GET /api/tasks': () => json({ tasks: [], lists: LISTS, canWrite: true, me: 'me' }),
      'PATCH /api/projects/deck': init => {
        const body = JSON.parse(init!.body as string);
        if (body.revision !== current.revision) return json({ error: 'conflict' }, 409);
        current = { ...current, ...body, revision: current.revision + 1 };
        return json(current);
      },
    });
    render(<ProjectsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open Bygga altan' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Tryckimpregnerat' } });
    // Someone else sets the target, and this device reads it while the dialog is open.
    current = { ...DECK, targetDate: '2027-06-01', revision: 2 };
    await refreshShopping();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/Someone else changed this project meanwhile/)).toBeTruthy();
    // Their target is in the form now; the description typed stays.
    await waitFor(() => expect(screen.getByLabelText('Target')).toHaveProperty('value', '2027-06-01'));
    expect(screen.getByLabelText('Description')).toHaveProperty('value', 'Tryckimpregnerat');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(current.revision).toBe(3));
    expect(current).toMatchObject({ targetDate: '2027-06-01', description: 'Tryckimpregnerat' });
    const sent = fetch.mock.calls.filter(([url, init]) => url === '/api/projects/deck' && init?.method === 'PATCH').map(([, init]) => JSON.parse(init!.body as string));
    expect(sent).toEqual([{ revision: 1, description: 'Tryckimpregnerat' }, { revision: 2, description: 'Tryckimpregnerat' }]);
  });

  it('saves notes with the revision they were written from, and over theirs only once theirs was read', async () => {
    let current = DECK;
    const fetch = serve({
      'GET /api/shopping': () => json(shopping({ projects: [current] })),
      'GET /api/tasks': () => json({ tasks: [], lists: LISTS, canWrite: true, me: 'me' }),
      'GET /api/folders/f-deck/all-files': () => json({ entries: [], next: null }),
      'PATCH /api/projects/deck': init => {
        const body = JSON.parse(init!.body as string);
        if (body.revision !== current.revision) return json({ error: 'conflict' }, 409);
        current = { ...current, ...body, revision: current.revision + 1 };
        return json(current);
      },
    });
    render(<ProjectsView />);
    await openTab('Research');
    fireEvent.change(await screen.findByLabelText('Project notes'), { target: { value: 'Mina mått' } });
    current = { ...DECK, notes: 'Deras mått', revision: 2 };
    await refreshShopping();
    // Still what was typed, still unsaved.
    expect(screen.getByLabelText('Project notes')).toHaveProperty('value', 'Mina mått');
    fireEvent.click(screen.getByRole('button', { name: 'Save notes' }));
    expect(await screen.findByText(/Someone else changed this project meanwhile/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save notes' }));
    await waitFor(() => expect(current.notes).toBe('Mina mått'));
    const sent = fetch.mock.calls.filter(([url, init]) => url === '/api/projects/deck' && init?.method === 'PATCH').map(([, init]) => JSON.parse(init!.body as string).revision);
    expect(sent).toEqual([1, 2]);
  });
});
