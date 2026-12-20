import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { selectSite, type CalendarEvent, type Task, type TaskList } from './api';
import { resetWrites } from './pending-writes';
import { patchTasks, scheduleWrites } from './schedule-writes';
import {
  activityWritten, clearSchedule, forgetScheduleSpace, hasRead, listChanged, openSchedule, prefetchSchedule, readPeople, readTask, refreshActivity, refreshAllTasks,
  refreshCalendar, refreshTasks, savedSchedules, scheduleStored, settingsChanged, showScheduleOf, spaceKey, stepsReordered, tasksOn, writeOrigin,
} from './schedule-store';
import { clearMirror } from './scope-mirror';
import { TasksView } from './tasks-view';
import { CalendarView } from './calendar-view';
import { SaveFailures } from './save-status';

const stamps = { createdAt: '2026-11-01T00:00:00Z', createdBy: 'p1', updatedAt: '2026-11-01T00:00:00Z', updatedBy: 'p1', revision: 1 };
const task = (over: Partial<Task> & { id: string; title: string }): Task => ({
  notes: '', status: 'needs-action', due: null, assignee: null, completedAt: null, completedBy: null, recurrence: null, nextTaskId: null, listId: null, showFrom: null, showBefore: null, projectId: null, milestone: false, storeType: null, storeId: null, parentId: null, position: null,
  ...stamps, ...over,
});
const event = (over: Partial<CalendarEvent> & { id: string; title: string }): CalendarEvent => ({
  notes: '', location: '', allDay: true, start: '2026-12-10', end: '2026-12-10', timeZone: null, ...stamps, ...over,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const list = (tasks: Task[]) => ({ tasks, canWrite: true, me: 'me' });
const month = (events: CalendarEvent[], tasks: Task[] = []) => ({ events, tasks, canWrite: true, me: 'me' });
const DECEMBER = { from: '2026-11-30', to: '2027-01-11' };

/** Answers each path with what `routes` says now; anything else is an empty roster. */
function serve(routes: Record<string, (init?: RequestInit) => Response | Promise<Response>>) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.split('?')[0]!;
    const route = routes[`${init?.method ?? 'GET'} ${path}`];
    return route ? route(init) : json({ people: [] });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
const offline = () => vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
const never = () => vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
const here = () => savedSchedules().spaces.get('');
const titles = () => here()?.tasks?.map(t => t.title);

/** Drop what is in memory, as a reload would, and keep what is stored. */
async function reload(login: string | null) {
  await scheduleStored();
  resetWrites();
  await openSchedule(login);
}

beforeEach(async () => { await clearSchedule(); await openSchedule('anna@example.com'); });
afterEach(async () => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); selectSite(null); await scheduleStored(); });

describe('the saved copy', () => {
  it('survives a reload for the same login, and for a start without the server', async () => {
    serve({ 'GET /api/tasks': () => json(list([task({ id: 't1', title: 'Pay rent' })])), 'GET /api/calendar': () => json(month([event({ id: 'e1', title: 'Trip' })])) });
    await refreshTasks('open');
    await refreshCalendar(DECEMBER);

    await reload('anna@example.com');
    expect(titles()).toEqual(['Pay rent']);
    expect(here()!.events.map(e => e.title)).toEqual(['Trip']);
    expect(hasRead(here(), { from: '2026-12-01', to: '2027-01-01' })).toBe(true);
    expect(hasRead(here(), { from: '2027-02-01', to: '2027-03-01' })).toBe(false);

    await reload(null);
    expect(titles()).toEqual(['Pay rent']);
  });

  it('keeps how far ahead the space looks, for a list drawn offline', async () => {
    const bill = task({ id: 't1', title: 'Pay the electricity bill', due: '2027-01-31', showFrom: '2027-01-24' });
    serve({ 'GET /api/tasks': () => json({ ...list([bill]), settings: { showDaysBefore: 14 } }) });
    await refreshTasks('open');
    expect(here()!.settings).toEqual({ showDaysBefore: 14 });
    settingsChanged('', { showDaysBefore: 3 });
    offline();
    await reload('anna@example.com');
    expect(here()!.settings).toEqual({ showDaysBefore: 3 });
    expect(here()!.tasks![0]!.showFrom).toBe('2027-01-24');
    // A read that says nothing of it (an older server) leaves what is saved.
    serve({ 'GET /api/tasks': () => json(list([bill])) });
    await refreshTasks('open');
    expect(here()!.settings).toEqual({ showDaysBefore: 3 });
  });

  it('is never another login’s', async () => {
    serve({ 'GET /api/tasks': () => json(list([task({ id: 't1', title: 'Anna’s' })])) });
    await refreshTasks('open');
    await reload('bo@example.com');
    expect(here()).toBeUndefined();
    await reload('anna@example.com');
    expect(here()).toBeUndefined();
  });

  it('is gone after a sign-out, in memory at once and in storage', async () => {
    serve({ 'GET /api/tasks': () => json(list([task({ id: 't1', title: 'Secret' })])) });
    await refreshTasks('open');
    await scheduleStored();
    const cleared = clearMirror();
    expect(here()).toBeUndefined();
    await cleared;
    await openSchedule(null);
    expect(here()).toBeUndefined();
  });

  it('takes nothing from a read that answers after a sign-out', async () => {
    let answer = (_: Response) => {};
    serve({ 'GET /api/tasks': () => new Promise<Response>(resolve => { answer = resolve; }) });
    const reading = refreshTasks('open');
    await clearSchedule();
    answer(json(list([task({ id: 't1', title: 'Late' })])));
    await reading;
    expect(here()).toBeUndefined();
  });

  it('loses a space that refuses a read, and keeps it through an outage', async () => {
    serve({ 'GET /api/tasks': () => json(list([task({ id: 't1', title: 'Kept' })])) });
    await refreshTasks('open');
    offline();
    await expect(refreshTasks('open')).rejects.toThrow();
    serve({ 'GET /api/tasks': () => json({ detail: 'broken' }, 503) });
    await expect(refreshTasks('open')).rejects.toThrow();
    expect(titles()).toEqual(['Kept']);
    serve({ 'GET /api/tasks': () => json({ detail: 'no' }, 403) });
    await expect(refreshTasks('open')).rejects.toThrow();
    expect(here()).toBeUndefined();
  });

  it('ignores a refusal that answers after a newer read of the same list', async () => {
    let refuse = (_: Response) => {};
    let reads = 0;
    serve({ 'GET /api/tasks': () => (reads++ === 0 ? new Promise<Response>(resolve => { refuse = resolve; }) : json(list([task({ id: 't1', title: 'Newer' })]))) });
    const older = refreshTasks('open');
    await refreshTasks('open');
    refuse(json({ detail: 'no' }, 403));
    await expect(older).rejects.toThrow();
    expect(titles()).toEqual(['Newer']);
  });

  it('gives the to-do list what the calendar read of its tasks, and leaves the rest', async () => {
    const dated = task({ id: 't1', title: 'Old', due: '2026-12-01' });
    serve({ 'GET /api/tasks': () => json(list([dated, task({ id: 't2', title: 'Someday' })])) });
    await refreshTasks('open');
    serve({ 'GET /api/calendar': () => json(month([], [{ ...dated, title: 'New', revision: 2 }, task({ id: 't3', title: 'Not listed', due: '2026-12-02' })])) });
    await refreshCalendar(DECEMBER);
    expect(titles()).toEqual(['New', 'Someday']);
    // An answer older than the row it names changes nothing there, nor on the calendar.
    serve({ 'GET /api/calendar': () => json(month([], [dated])) });
    await refreshCalendar(DECEMBER);
    expect(titles()).toEqual(['New', 'Someday']);
    expect(here()!.due.map(t => [t.title, t.revision])).toEqual([['New', 2]]);
  });

  it('is not brought back by a read asked for before the space refused, and is by one asked after', async () => {
    let calendar = (_: Response) => {}, people = (_: Response) => {}, all = (_: Response) => {};
    serve({
      'GET /api/calendar': () => new Promise<Response>(resolve => { calendar = resolve; }),
      'GET /api/people': () => new Promise<Response>(resolve => { people = resolve; }),
      'GET /api/all-tasks': () => new Promise<Response>(resolve => { all = resolve; }),
      'GET /api/tasks': () => json({ detail: 'no' }, 403),
    });
    showScheduleOf('p-home');
    const earlier = [refreshCalendar(DECEMBER), readPeople(), refreshAllTasks('open')];
    await expect(refreshTasks('open')).rejects.toThrow();
    calendar(json(month([event({ id: 'e1', title: 'Late' })])));
    people(json({ people: [{ principal: 'p2', name: 'Edda', email: null }] }));
    all(json({ unavailable: [], spaces: [{ slug: 'home', name: 'Home', current: true, me: 'p-home', canWrite: true, people: [], tasks: [] }] }));
    await Promise.all(earlier);
    expect(savedSchedules().spaces.has('p-home')).toBe(false);
    serve({ 'GET /api/tasks': () => json(list([task({ id: 't1', title: 'Let in again' })])) });
    await refreshTasks('open');
    expect(savedSchedules().spaces.get('p-home')!.tasks!.map(t => t.title)).toEqual(['Let in again']);
  });

  it('keeps each space apart, and every one across a switch', async () => {
    serve({ 'GET /api/tasks': () => json(list([task({ id: 'h', title: 'Home task' })])) });
    await refreshTasks('open');
    selectSite('work');
    const fetch = serve({ 'GET /api/tasks': () => json(list([task({ id: 'w', title: 'Work task' })])) });
    await refreshTasks('open');
    expect(fetch.mock.calls[0]![1]!.headers).toMatchObject({ 'x-site': 'work' });
    expect(savedSchedules().spaces.get('work')!.tasks!.map(t => t.title)).toEqual(['Work task']);
    expect(titles()).toEqual(['Home task']);
  });

  it('is one copy of a space, whether or not the address names it', async () => {
    showScheduleOf('p-home');
    serve({ 'GET /api/tasks': () => json(list([task({ id: 't1', title: 'Pay rent' })])) });
    await refreshTasks('open');
    // Reloaded on the address the drive writes, which names the space.
    await reload('anna@example.com');
    selectSite('home');
    showScheduleOf('p-home');
    expect(savedSchedules().spaces.get(spaceKey())!.tasks!.map(t => t.title)).toEqual(['Pay rent']);
  });

  it('keeps a change saved after a switch in the space it was made in', async () => {
    showScheduleOf('p-home');
    serve({ 'GET /api/tasks': () => json(list([])) });
    await refreshTasks('open');
    let answer = (_: Response) => {};
    serve({ 'POST /api/tasks': () => new Promise<Response>(resolve => { answer = resolve; }), 'GET /api/tasks': () => json(list([])) });
    const adding = scheduleWrites.addTask({ title: 'Made at home' });
    selectSite('work');
    showScheduleOf('p-work');
    await refreshTasks('open');
    answer(json(task({ id: 't9', title: 'Made at home' })));
    await adding;
    expect(savedSchedules().spaces.get('p-home')!.tasks!.map(t => t.title)).toEqual(['Made at home']);
    expect(savedSchedules().spaces.get('p-work')!.tasks).toEqual([]);
  });

  it('keeps finished tasks through a read of the open ones, and replaces them in a read of all', async () => {
    const done = task({ id: 'd', title: 'Done', status: 'completed' });
    serve({ 'GET /api/tasks': () => json(list([done])) });
    await refreshTasks('all');
    serve({ 'GET /api/tasks': () => json(list([task({ id: 'o', title: 'Open' })])) });
    await refreshTasks('open');
    expect(titles()).toEqual(['Open', 'Done']);
    await refreshTasks('all');
    expect(titles()).toEqual(['Open']);
  });

  it('drops what a read of a range no longer names, and keeps what lies outside it', async () => {
    const gone = event({ id: 'e1', title: 'Cancelled' });
    const march = event({ id: 'e2', title: 'In March', start: '2027-03-02', end: '2027-03-02' });
    serve({ 'GET /api/calendar': () => json(month([march])) });
    await refreshCalendar({ from: '2027-03-01', to: '2027-04-01' });
    serve({ 'GET /api/calendar': () => json(month([gone], [task({ id: 't', title: 'Due', due: '2026-12-15' })])) });
    await refreshCalendar(DECEMBER);
    serve({ 'GET /api/calendar': () => json(month([])) });
    await refreshCalendar(DECEMBER);
    expect(here()!.events.map(e => e.title)).toEqual(['In March']);
    expect(here()!.due).toEqual([]);
  });

  it('drops a space no longer listed among all spaces, and keeps one that could not be read', async () => {
    const space = (slug: string, name: string, current: boolean) => ({ slug, name, current, me: `p-${slug}`, canWrite: true, people: [], tasks: [task({ id: slug, title: name })] });
    serve({ 'GET /api/all-tasks': () => json({ unavailable: [], spaces: [space('home', 'Home', true), space('work', 'Work', false), space('club', 'Club', false)] }) });
    await refreshAllTasks('open');
    serve({ 'GET /api/all-tasks': () => json({ unavailable: ['Work'], spaces: [space('home', 'Home', true)] }) });
    await refreshAllTasks('open');
    expect(savedSchedules().all!.map(s => s.slug)).toEqual(['home', 'work']);
    expect([...savedSchedules().spaces.keys()].sort()).toEqual(['p-home', 'p-work']);
    await reload('anna@example.com');
    expect([...savedSchedules().spaces.keys()].sort()).toEqual(['p-home', 'p-work']);
  });
});

describe('saved changes', () => {
  beforeEach(async () => {
    serve({
      'GET /api/tasks': () => json(list([task({ id: 't1', title: 'Pay rent', due: '2026-12-01' }), task({ id: 't2', title: 'Someday' })])),
      'GET /api/calendar': () => json(month([event({ id: 'e1', title: 'Trip' })], [task({ id: 't1', title: 'Pay rent', due: '2026-12-01' })])),
    });
    await refreshTasks('open');
    await refreshCalendar(DECEMBER);
  });

  it('land in the copy with no view open, and are stored', async () => {
    serve({
      'PATCH /api/tasks/t2': () => json({ ...task({ id: 't2', title: 'Someday', due: '2026-12-20', revision: 2 }), next: null, withdrawnTaskId: null }),
      'POST /api/events': () => json(event({ id: 'e2', title: 'Dinner' })),
      'DELETE /api/events/e1': () => json({ ok: true }),
    });
    await scheduleWrites.changeTask(here()!.tasks![1]!, { due: '2026-12-20' });
    await scheduleWrites.addEvent({ title: 'Dinner', allDay: true, start: '2026-12-10', end: '2026-12-10' });
    await scheduleWrites.removeEvent(here()!.events.find(e => e.id === 'e1')!);

    await reload('anna@example.com');
    expect(here()!.tasks!.find(t => t.id === 't2')!.due).toBe('2026-12-20');
    // A date given to an undated task puts it on the calendar without another read.
    expect(here()!.due.map(t => t.id)).toEqual(['t1', 't2']);
    expect(here()!.events.map(e => e.id)).toEqual(['e2']);
  });

  it('adds the next of a repeat to the list and the calendar', async () => {
    const next = task({ id: 't3', title: 'Pay rent', due: '2027-01-01' });
    serve({ 'PATCH /api/tasks/t1': () => json({ ...task({ id: 't1', title: 'Pay rent', due: '2026-12-01', status: 'completed', revision: 2 }), next, withdrawnTaskId: null }) });
    await scheduleWrites.changeTask(here()!.tasks![0]!, { status: 'completed' });
    expect(here()!.tasks!.map(t => t.id)).toContain('t3');
    expect(here()!.due.map(t => t.id)).toContain('t3');
  });

  it('leave nothing behind when refused', async () => {
    const before = here();
    serve({ 'PATCH /api/tasks/t1': () => json({ detail: 'changed' }, 409) });
    await scheduleWrites.changeTask(here()!.tasks![0]!, { title: 'Mine' });
    expect(here()).toBe(before);
  });

  it('are not undone by a read that was already on its way', async () => {
    let answer = (_: Response) => {};
    let reads = 0;
    const renamed = task({ id: 't1', title: 'Pay the rent', due: '2026-12-01', revision: 2 });
    serve({
      'GET /api/tasks': () => (reads++ === 0 ? new Promise<Response>(resolve => { answer = resolve; }) : json(list([renamed]))),
      'PATCH /api/tasks/t1': () => json({ ...renamed, next: null, withdrawnTaskId: null }),
    });
    const reading = refreshTasks('open');
    await scheduleWrites.changeTask(here()!.tasks![0]!, { title: 'Pay the rent' });
    answer(json(list([task({ id: 't1', title: 'Pay rent', due: '2026-12-01' })])));
    await reading;
    expect(reads).toBe(2);
    expect(titles()).toEqual(['Pay the rent']);
  });
});

describe('lists in the copy', () => {
  const shop: TaskList = { id: 'l1', name: 'Groceries', kind: 'shopping', projectId: null, openCount: 1, ...stamps };
  const errands: TaskList = { ...shop, id: 'l2', name: 'Errands', kind: 'tasks' };
  const bananas = task({ id: 'i1', title: 'Bananas', listId: 'l1', due: '2026-12-03' });
  const parcel = task({ id: 't1', title: 'Post the parcel', listId: 'l2' });
  const rent = task({ id: 't2', title: 'Pay rent' });
  /** The scope's two kinds of read: one list named, or every to-do list. */
  const tasksRoute = (url?: string) => json({
    tasks: url?.includes('listId=l1') ? [bananas] : [parcel, rent], lists: [errands, shop], canWrite: true, me: 'me',
  });
  function serveLists(routes: Parameters<typeof serve>[0] = {}) {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const route = routes[`${init?.method ?? 'GET'} ${url.split('?')[0]}`];
      if (route) return route(init);
      if (url.startsWith('/api/tasks')) return tasksRoute(url);
      return json(url.startsWith('/api/calendar') ? month([], [bananas]) : { people: [], suggestions: [], known: [] });
    });
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }
  const rows = (listId: string) => tasksOn(here()!, listId)?.map(t => t.title);
  const both = async () => { await refreshTasks('open'); await refreshTasks('open', 'l1'); };

  it('reads each shopping list ahead, which no other read covers', async () => {
    const fetch = serveLists();
    await prefetchSchedule();
    const asked = fetch.mock.calls.map(([url]) => url).filter(url => url.includes('listId='));
    expect(asked).toEqual(['/api/tasks?show=all&listId=l1']);
    expect(rows('l1')).toEqual(['Bananas']);
    // A to-do list is picked out of the read of them all.
    expect(rows('l2')).toEqual(['Post the parcel']);
  });

  it('draws the shopping list that was open at once, after a reload too', async () => {
    serveLists();
    await both();
    await reload('anna@example.com');
    localStorage.setItem('canopy.tasks.list', 'l1');
    never();
    render(<TasksView />);
    expect(screen.getByText('Bananas')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Groceries' })).toBeTruthy();
    expect(screen.queryByText('Pay rent')).toBeNull();
    expect(screen.queryByText('Loading tasks…')).toBeNull();
  });

  it('keeps the dates on a shopping list on the calendar through a read of the to-dos', async () => {
    serveLists();
    await refreshCalendar(DECEMBER);
    await refreshTasks('open');
    expect(here()!.due.map(t => t.title)).toEqual(['Bananas']);
  });

  it('puts a saved item on its own list, and moves a task from one to another', async () => {
    serveLists({
      'POST /api/tasks': () => json(task({ id: 'i2', title: 'Milk', listId: 'l1' })),
      'PATCH /api/tasks/t2': () => json({ ...rent, listId: 'l1', revision: 2, next: null, withdrawnTaskId: null }),
    });
    await both();
    await scheduleWrites.addTask({ title: 'Milk', listId: 'l1' });
    expect(rows('l1')).toEqual(['Bananas', 'Milk']);
    expect(titles()).toEqual(['Post the parcel', 'Pay rent']);
    await scheduleWrites.changeTask(rent, { listId: 'l1' });
    expect(rows('l1')).toEqual(['Bananas', 'Milk', 'Pay rent']);
    expect(titles()).toEqual(['Post the parcel']);
  });

  it('shows an unsaved task where the saved one will be, not first', () => {
    const rows = [
      task({ id: 'a', title: 'Soon', due: '2026-12-02' }), task({ id: 'b', title: 'Later', due: '2026-12-09' }),
      task({ id: 'c', title: 'Someday' }), task({ id: 'd', title: 'Done', status: 'completed' }),
    ];
    const add = (over: Partial<Task>) => patchTasks(rows, [{ kind: 'task-add', task: task({ id: 'new', title: 'New', ...over }) }]).map(t => t.title);
    expect(add({})).toEqual(['Soon', 'Later', 'Someday', 'New', 'Done']);
    expect(add({ due: '2026-12-05' })).toEqual(['Soon', 'New', 'Later', 'Someday', 'Done']);
    expect(add({ due: '2026-12-31' })).toEqual(['Soon', 'Later', 'New', 'Someday', 'Done']);
  });

  it('shows an unsaved item only on the list it is going to', async () => {
    serveLists({ 'POST /api/tasks': () => new Promise<Response>(() => {}) });
    await both();
    void scheduleWrites.addTask({ title: 'Milk', listId: 'l1' });
    render(<TasksView />);
    expect(screen.getByText('Pay rent')).toBeTruthy();
    expect(screen.queryByText('Milk')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Groceries/ }));
    expect(screen.getByText('Milk')).toBeTruthy();
  });

  it('loses only a list that is not found', async () => {
    serveLists();
    await both();
    serveLists({ 'GET /api/tasks': () => json({ detail: 'list not found' }, 404) });
    await expect(refreshTasks('open', 'l1')).rejects.toThrow();
    expect(here()!.lists.map(l => l.id)).toEqual(['l2']);
    expect(rows('l1')).toBeUndefined();
    expect(titles()).toEqual(['Post the parcel', 'Pay rent']);
    expect(here()!.due).toEqual([]);
  });

  it('takes a removed list’s tasks off the screen before the next read answers', async () => {
    let removed = false;
    serveLists({
      'DELETE /api/task-lists/l2': () => { removed = true; return json({ ok: true }); },
      'GET /api/tasks': () => (removed ? new Promise<Response>(() => {}) : json({ tasks: [parcel, rent], lists: [errands, shop], canWrite: true, me: 'me' })),
    });
    localStorage.setItem('canopy.tasks.list', 'l2');
    await refreshTasks('open');
    render(<TasksView />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit list Errands' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove list' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Errands/ })).toBeNull());
    expect(screen.getByText('Pay rent')).toBeTruthy();
    expect(screen.queryByText('Post the parcel')).toBeNull();
  });

  it('adds a shopping list’s rows to the to-dos when it becomes a to-do list, and takes them out again', async () => {
    serveLists();
    await both();
    listChanged('', { ...shop, kind: 'tasks', revision: 2 });
    expect(titles()).toEqual(['Post the parcel', 'Pay rent', 'Bananas']);
    listChanged('', { ...shop, revision: 3 });
    expect(titles()).toEqual(['Post the parcel', 'Pay rent']);
    expect(rows('l1')).toEqual(['Bananas']);
  });

  it('does not call the to-dos read because a list became one of them', async () => {
    serveLists();
    await refreshTasks('open', 'l1');
    listChanged('', { ...shop, kind: 'tasks', revision: 2 });
    expect(here()!.tasks).toBeNull();
    expect(rows('l1')).toEqual(['Bananas']);
  });

  it('draws the rows without waiting for the people, and calls nobody gone before they are read', async () => {
    serve({
      'GET /api/tasks': () => json({ tasks: [{ ...rent, assignee: 'p2' }], lists: [], canWrite: true, me: 'me' }),
      'GET /api/people': () => new Promise<Response>(() => {}),
    });
    render(<TasksView />);
    expect(await screen.findByText('Pay rent')).toBeTruthy();
    expect(screen.queryByLabelText(/Assigned to Someone/)).toBeNull();
  });

  it('offers to try again, rather than loading for ever, when a list cannot be read', async () => {
    serveLists();
    await refreshTasks('open');
    localStorage.setItem('canopy.tasks.list', 'l1');
    serveLists({ 'GET /api/tasks': () => json({ detail: 'Slow down' }, 429) });
    render(<TasksView />);
    expect((await screen.findByRole('alert')).textContent).toContain('Slow down');
    expect(screen.queryByText('Loading tasks…')).toBeNull();
    expect(screen.queryByText('Nothing to buy')).toBeNull();
    serveLists();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Bananas')).toBeTruthy();
  });

  it('leaves the open list of the space switched to alone when a change in the one left answers', async () => {
    let answer = (_: Response) => {};
    const fetch = serveLists({ 'DELETE /api/task-lists/l2': () => new Promise<Response>(resolve => { answer = resolve; }) });
    localStorage.setItem('canopy.tasks.list', 'l2');
    await refreshTasks('open');
    render(<TasksView />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit list Errands' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove list' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/task-lists/l2', expect.anything()));
    selectSite('work');
    localStorage.setItem('canopy.tasks.list', 'the-other-space’s');
    const asked = fetch.mock.calls.length;
    answer(json({ ok: true }));
    await waitFor(() => expect(here()!.lists.map(l => l.id)).toEqual(['l1']));
    expect(localStorage.getItem('canopy.tasks.list')).toBe('the-other-space’s');
    expect(fetch.mock.calls).toHaveLength(asked);
  });

  it('suggests a held-back item again once a read asked after the hold says so', async () => {
    const milk = { key: 'milk', title: 'Milk', times: 9, lastBoughtAt: '2026-11-26T00:00:00Z', everyDays: 4, sinceDays: 4 };
    serveLists({
      'GET /api/task-lists/l1/suggestions': () => json({ suggestions: [milk], known: [] }),
      'POST /api/task-lists/l1/snoozes': () => json({ until: '2026-12-04T00:00:00Z' }),
    });
    localStorage.setItem('canopy.tasks.list', 'l1');
    render(<TasksView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Not now: Milk' }));
    expect(screen.queryByRole('button', { name: 'Add Milk' })).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 0));
    // Anything that reads the list again.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show completed' }));
    expect(await screen.findByRole('button', { name: 'Add Milk' })).toBeTruthy();
  });

  it('says that a list was never saved here rather than that it is empty', async () => {
    serveLists();
    await refreshTasks('open');
    localStorage.setItem('canopy.tasks.list', 'l1');
    offline();
    render(<TasksView />);
    expect(await screen.findByText(/This list isn’t saved on this device yet/)).toBeTruthy();
    expect(screen.queryByText('Nothing to buy')).toBeNull();
  });
});

describe('the views over the copy', () => {
  it('draw the tasks at once, before the server has answered', async () => {
    serve({ 'GET /api/tasks': () => json(list([task({ id: 't1', title: 'Pay rent' })])) });
    await refreshTasks('open');
    await reload('anna@example.com');
    never();
    render(<TasksView />);
    expect(screen.getByText('Pay rent')).toBeTruthy();
    expect(screen.queryByText('Loading tasks…')).toBeNull();
  });

  it('draw the calendar at once, before the server has answered', async () => {
    serve({ 'GET /api/calendar': () => json(month([event({ id: 'e1', title: 'Trip' })])) });
    await refreshCalendar(DECEMBER);
    never();
    render(<CalendarView initialMonth="2026-12-01" />);
    expect(screen.getByText('Trip')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New event' })).toBeTruthy();
  });

  it('say that the tasks shown are the saved ones, and undo a change that cannot be sent', async () => {
    serve({ 'GET /api/tasks': () => json(list([task({ id: 't1', title: 'Pay rent' })])) });
    await refreshTasks('open');
    offline();
    render(<><SaveFailures /><TasksView /></>);
    expect(await screen.findByText(/Showing the tasks saved on this device/)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Mark as done: Pay rent' }));
    const failures = await screen.findByRole('alert', { name: 'Changes not saved' });
    expect(within(failures).getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: 'Mark as done: Pay rent' })).toBeTruthy();

    // Back again: the note goes with the next answer.
    serve({ 'GET /api/tasks': () => json(list([task({ id: 't1', title: 'Pay rent' })])) });
    fireEvent(window, new Event('online'));
    await waitFor(() => expect(screen.queryByText(/Showing the tasks saved on this device/)).toBeNull());
  });

  it('say that nothing is saved rather than that there is nothing to do', async () => {
    offline();
    render(<TasksView />);
    expect(await screen.findByText(/No tasks are saved on this device yet/)).toBeTruthy();
    expect(screen.queryByText('Nothing to do')).toBeNull();
    expect(screen.queryByText('Loading tasks…')).toBeNull();
  });

  it('keep a space that could not be read read-only until it has been read', async () => {
    const space = (slug: string, name: string, current: boolean) => ({ slug, name, current, me: `p-${slug}`, canWrite: true, people: [], tasks: [task({ id: slug, title: `${name} task` })] });
    const both = { unavailable: [], spaces: [space('home', 'Home', true), space('work', 'Work', false)] };
    serve({ 'GET /api/all-tasks': () => json(both) });
    await refreshAllTasks('open');
    localStorage.setItem('canopy.tasks.scope', 'all');
    serve({ 'GET /api/all-tasks': () => json({ unavailable: ['Work'], spaces: [both.spaces[0]] }), 'GET /api/tasks': () => json(list([])) });
    const view = render(<TasksView sites={[{ slug: 'home', name: 'Home', current: true }, { slug: 'work', name: 'Work', current: false }]} />);
    await screen.findByText(/Tasks in Work could not be read just now/);
    const box = () => screen.getByRole('checkbox', { name: 'Mark as done: Work task' });
    expect(box().hasAttribute('disabled')).toBe(true);

    // Neither another list and back, nor opening the view again, makes it writable.
    never();
    fireEvent.click(screen.getByRole('button', { name: 'This space' }));
    fireEvent.click(screen.getByRole('button', { name: 'All spaces' }));
    expect(box().hasAttribute('disabled')).toBe(true);
    view.unmount();
    await reload('anna@example.com');
    render(<TasksView />);
    expect(box().hasAttribute('disabled')).toBe(true);

    serve({ 'GET /api/all-tasks': () => json(both) });
    fireEvent(window, new Event('online'));
    await waitFor(() => expect(box().hasAttribute('disabled')).toBe(false));
    expect(screen.queryByText(/could not be read just now/)).toBeNull();
  });

  it('keep a space that could not be read read-only on its own list too, until it is read', async () => {
    showScheduleOf('p-work');
    const space = { slug: 'work', name: 'Work', current: false, me: 'p-work', canWrite: true, people: [], tasks: [task({ id: 'w', title: 'Work task' })] };
    serve({ 'GET /api/all-tasks': () => json({ unavailable: [], spaces: [space] }) });
    await refreshAllTasks('open');
    serve({ 'GET /api/all-tasks': () => json({ unavailable: ['Work'], spaces: [] }) });
    await refreshAllTasks('open');
    selectSite('work');
    showScheduleOf('p-work');
    never();
    render(<><CalendarView initialMonth="2026-12-01" /><TasksView /></>);
    expect(screen.getByRole('checkbox', { name: 'Mark as done: Work task' }).hasAttribute('disabled')).toBe(true);
    expect(screen.queryByRole('button', { name: 'New event' })).toBeNull();
  });

  it('take nothing from a read of every space that a newer one has overtaken', async () => {
    const answers: ((response: Response) => void)[] = [];
    serve({ 'GET /api/all-tasks': () => new Promise<Response>(resolve => { answers.push(resolve); }) });
    localStorage.setItem('canopy.tasks.scope', 'all');
    render(<TasksView />);
    await waitFor(() => expect(answers).toHaveLength(1));
    const newer = refreshAllTasks('all');
    answers[0]!(json({ unavailable: ['Archive'], spaces: [] }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(screen.queryByText(/could not be read just now/)).toBeNull();
    expect(screen.getByText('Loading tasks…')).toBeTruthy();
    answers[1]!(json({ unavailable: [], spaces: [] }));
    await newer;
  });

  it('say whether the month on screen was ever saved', async () => {
    serve({ 'GET /api/calendar': () => json(month([])) });
    await refreshCalendar(DECEMBER);
    offline();
    render(<CalendarView initialMonth="2026-12-01" />);
    expect(await screen.findByText(/Showing the calendar saved on this device/)).toBeTruthy();
    for (let i = 0; i < 3; i++) fireEvent.click(screen.getByRole('button', { name: 'Next month' }));
    expect(await screen.findByText(/This month isn’t saved on this device/)).toBeTruthy();
  });

  it('read the months either side of the one on screen', async () => {
    const fetch = serve({ 'GET /api/calendar': () => json(month([])) });
    render(<CalendarView initialMonth="2026-12-01" />);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/calendar?from=2026-10-26&to=2027-02-01', expect.anything()));
  });
});

describe('steps in the copy', () => {
  it('drops a step its task no longer has from every saved row, after a read of one list too', async () => {
    const errands: TaskList = { id: 'l2', name: 'Errands', kind: 'tasks', projectId: null, openCount: 1, ...stamps };
    const car = task({ id: 't1', title: 'Fix the car', listId: 'l2' });
    const call = task({ id: 's1', title: 'Call the garage', listId: 'l2', parentId: 't1', position: 1, due: '2026-12-20' });
    const other = task({ id: 't9', title: 'Paint the shed' });
    const paint = task({ id: 's9', title: 'Buy paint', parentId: 't9', position: 1, due: '2026-12-21' });
    let answer = { tasks: [car, call, other, paint], steps: [call, paint] };
    serve({ 'GET /api/tasks': () => json({ ...answer, lists: [errands], canWrite: true, me: 'me' }) });
    await refreshTasks('open');
    expect(here()!.tasks!.map(t => t.id)).toEqual(['t1', 's1', 't9', 's9']);

    // Removed elsewhere: a read of its list says its task has no steps now.
    answer = { tasks: [car], steps: [] };
    await refreshTasks('open', 'l2');
    const ids = (rows: readonly Task[] | null | undefined) => (rows ?? []).map(t => t.id);
    expect(ids(here()!.tasks)).toEqual(['t1', 't9', 's9']);
    expect(ids(here()!.due)).not.toContain('s1');
    expect(ids(here()!.steps)).toEqual(['s9']);
    expect(ids(tasksOn(here()!, 'l2'))).toEqual(['t1']);
  });

  const ids = (rows: readonly Task[] | null | undefined) => (rows ?? []).map(t => t.id);
  const errands: TaskList = { id: 'l2', name: 'Errands', kind: 'tasks', projectId: null, openCount: 1, ...stamps };
  const car = task({ id: 't1', title: 'Fix the car', listId: 'l2' });
  const call = task({ id: 's1', title: 'Call the garage', listId: 'l2', parentId: 't1', position: 1, due: '2026-12-20' });
  const wash = task({ id: 's2', title: 'Wash it', listId: 'l2', parentId: 't1', position: 2 });
  const readAll = async (routes: Record<string, (init?: RequestInit) => Response | Promise<Response>> = {}) => {
    serve({ 'GET /api/tasks': () => json({ tasks: [car, call], steps: [call, wash], lists: [errands], canWrite: true, me: 'me' }), ...routes });
    await refreshTasks('open');
    await refreshTasks('open', 'l2');
    expect(ids(here()!.tasks)).toEqual(['t1', 's1']);
  };

  it('takes a removed task\'s steps out of every saved row once the removal is saved', async () => {
    await readAll({ 'DELETE /api/tasks/t1': () => json({ ok: true }) });
    await scheduleWrites.removeTask(car);
    expect(ids(here()!.tasks)).toEqual([]);
    expect(ids(here()!.due)).toEqual([]);
    expect(ids(here()!.steps)).toEqual([]);
    expect(ids(tasksOn(here()!, 'l2'))).toEqual([]);
  });

  it('keeps the steps a read of the task says it has, and drops the rest everywhere', async () => {
    const detail = { task: car, steps: [wash], links: [], activity: [], activityCursor: null, hasMoreActivity: false, canWrite: true };
    await readAll({ 'GET /api/tasks/t1': () => json(detail) });
    await readTask('t1');
    expect(ids(here()!.steps)).toEqual(['s2']);
    expect(ids(here()!.tasks)).toEqual(['t1']);
    expect(ids(here()!.due)).toEqual([]);
    expect(ids(tasksOn(here()!, 'l2'))).toEqual(['t1']);
  });

  it('keeps a new order and a note only in the session they were written in', async () => {
    await readAll();
    const origin = writeOrigin();
    const note = { id: '01JNOTE0000000000000000000', taskId: 't1', kind: 'note' as const, actor: 'me', at: '2026-12-01T10:00:00Z',
      field: null, from: null, to: null, refId: null, linkKind: null, ref: null, title: null, body: 'Called', readable: true };
    stepsReordered(origin, 't1', [{ ...wash, position: 1 }, { ...call, position: 2 }]);
    activityWritten(origin, note);
    expect(here()!.steps.map(s => [s.id, s.position])).toEqual([['s2', 1], ['s1', 2]]);
    expect(here()!.activity.map(e => e.body)).toEqual(['Called']);

    // Signed out meanwhile: the answers land nowhere.
    await clearSchedule();
    await openSchedule('anna@example.com');
    stepsReordered(origin, 't1', [call, wash]);
    activityWritten(origin, { ...note, id: '01JNOTE0000000000000000001' });
    expect(here()?.steps ?? []).toEqual([]);
    expect(here()?.activity ?? []).toEqual([]);
  });

  it('keeps nothing of a write whose space was deleted while its answer was on its way', async () => {
    const note = { id: '01JNOTE0000000000000000000', taskId: 't1', kind: 'note' as const, actor: 'me', at: '2026-12-01T10:00:00Z',
      field: null, from: null, to: null, refId: null, linkKind: null, ref: null, title: null, body: 'Called', readable: true };
    const sent = writeOrigin('maple');
    const other = writeOrigin('oak');
    await forgetScheduleSpace('maple');
    activityWritten(sent, note);
    expect(savedSchedules().spaces.get(sent.key)?.activity ?? []).toEqual([]);
    // Another space's answer is still kept.
    activityWritten(other, note);
    expect(savedSchedules().spaces.get(other.key)?.activity.map(e => e.body)).toEqual(['Called']);
  });

  it('keeps a space whose log is not found, and forgets one that turns the reader away', async () => {
    await readAll({ 'GET /api/task-activity': () => json({ detail: 'not found' }, 404) });
    await expect(refreshActivity()).rejects.toThrow();
    expect(ids(here()!.tasks)).toEqual(['t1', 's1']);
    serve({ 'GET /api/task-activity': () => json({ detail: 'forbidden' }, 403) });
    await expect(refreshActivity()).rejects.toThrow();
    expect(here()).toBeUndefined();
  });
});
