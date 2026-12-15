import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TasksView } from './tasks-view';
import { addDays, formatDay, instantOf, today } from './schedule-dates';
import { SaveFailures } from './save-status';
import type { AllTasks, ListSuggestions, Site, Task, TaskList, TaskPerson } from './api';
import { rhythmLabel } from './shopping-list';
import { suggestStoreType } from '@canopy/scope-drive/spec/model';
import type { SubKanban } from '@substrat-run/elements/kanban';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

const task = (over: Partial<Task> & { id: string; title: string }): Task => ({
  notes: '', status: 'needs-action', due: null, assignee: null, projectId: null, milestone: false, storeType: null, storeId: null,
  createdAt: '2026-11-01T00:00:00Z', createdBy: 'p1', updatedAt: '2026-11-01T00:00:00Z', updatedBy: 'p1',
  completedAt: null, completedBy: null, recurrence: null, nextTaskId: null, listId: null, showFrom: null, showBefore: null, parentId: null, position: null, revision: 1, ...over,
});

const ME = 'me';
const edda: TaskPerson = { principal: 'p2', name: 'Edda', email: 'edda@example.com' };
const markus: TaskPerson = { principal: ME, name: 'Markus', email: null };

function mockApi(tasks: Task[], { canWrite = true, conflict = false, people = [] as TaskPerson[] } = {}) {
  let current = tasks;
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url === '/api/people') return new Response(JSON.stringify({ people }));
    if (method === 'PATCH') {
      if (conflict) return new Response(JSON.stringify({ detail: 'changed' }), { status: 409 });
      const id = decodeURIComponent(url.split('/').at(-1)!);
      const body = JSON.parse(init!.body as string) as Partial<Task> & { revision: number };
      current = current.map(t => (t.id === id ? { ...t, ...body, revision: t.revision + 1 } : t));
      return new Response(JSON.stringify(current.find(t => t.id === id)));
    }
    if (method === 'POST') {
      const body = JSON.parse(init!.body as string) as { title: string; due: string | null; assignee?: string };
      const created = task({ id: `t${current.length + 1}`, title: body.title, due: body.due, assignee: body.assignee ?? null });
      current = [...current, created];
      return new Response(JSON.stringify(created));
    }
    return new Response(JSON.stringify({ tasks: current, canWrite, me: ME }));
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

describe('the tasks view', () => {
  it('lists the space’s tasks and ticks one off against the revision it read', async () => {
    const fetch = mockApi([task({ id: 't1', title: 'Pay the electricity bill', due: '2026-01-05', revision: 4 }), task({ id: 't2', title: 'Book dentist' })]);
    render(<TasksView />);
    expect(await screen.findByText('Pay the electricity bill')).toBeTruthy();
    // Long past: flagged.
    expect(screen.getByText(/5 Jan|Jan 5/).closest('span')?.className).toContain('destructive');

    fireEvent.click(screen.getByRole('checkbox', { name: 'Mark as done: Pay the electricity bill' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks/t1', expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ revision: 4, status: 'completed' }),
    })));
    expect(await screen.findByRole('checkbox', { name: 'Mark as not done: Pay the electricity bill' })).toBeTruthy();
  });

  it('adds a task with a due date', async () => {
    const fetch = mockApi([]);
    render(<TasksView />);
    expect(await screen.findByText('Nothing to do')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('New task'), { target: { value: 'Renew passport' } });
    const due = addDays(today(), 3);
    fireEvent.change(screen.getByLabelText('Due date'), { target: { value: due } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ title: 'Renew passport', due }),
    })));
    expect(within(await screen.findByRole('region', { name: 'Upcoming' })).getByText('Renew passport')).toBeTruthy();
  });

  it('adds an appointment with a time to the calendar instead of the list', async () => {
    const fetch = mockApi([]);
    render(<TasksView />);
    const field = await screen.findByLabelText('New task');
    fireEvent.change(field, { target: { value: 'Däckverkstan idag kl 9' } });
    expect(screen.getByText(/An appointment: it goes to the calendar, Today 09:00/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add to calendar' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/events', expect.objectContaining({ method: 'POST' })));
    const body = JSON.parse(fetch.mock.calls.find(([url, init]) => url === '/api/events' && init?.method === 'POST')![1]!.body as string);
    expect(body).toMatchObject({ title: 'Däckverkstan', allDay: false, start: instantOf(today(), '09:00'), end: instantOf(today(), '10:00') });
    expect(fetch.mock.calls.some(([url, init]) => url === '/api/tasks' && init?.method === 'POST')).toBe(false);
    expect(screen.getByRole('status').textContent).toContain('Added “Däckverkstan” to the calendar, Today 09:00.');
  });

  it('keeps it a task, time and all, when a repeat is picked beside the field', async () => {
    const fetch = mockApi([]);
    render(<TasksView />);
    fireEvent.change(await screen.findByLabelText('New task'), { target: { value: 'Träning kl 18' } });
    expect(screen.getByRole('button', { name: 'Add to calendar' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Repeat'), { target: { value: 'weekly' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks', expect.objectContaining({ method: 'POST' })));
    const body = JSON.parse(fetch.mock.calls.find(([url, init]) => url === '/api/tasks' && init?.method === 'POST')![1]!.body as string);
    expect(body).toMatchObject({ title: 'Träning kl 18', recurrence: { frequency: 'weekly', interval: 1 } });
    expect(fetch.mock.calls.some(([url]) => url === '/api/events')).toBe(false);
  });

  it('says that a person picked for an appointment is left out', async () => {
    mockApi([], { people: [edda] });
    render(<TasksView />);
    fireEvent.change(await screen.findByLabelText('New task'), { target: { value: 'Dentist at 9am' } });
    await screen.findByRole('option', { name: 'Edda' });
    fireEvent.change(screen.getByLabelText('Assign to'), { target: { value: 'p2' } });
    expect(screen.getByText(/so Edda is left out/)).toBeTruthy();
  });

  it('adds a repeating task, starting today when no date is given', async () => {
    const fetch = mockApi([]);
    render(<TasksView />);
    await screen.findByText('Nothing to do');
    fireEvent.change(screen.getByLabelText('New task'), { target: { value: 'Water plants' } });
    fireEvent.change(screen.getByLabelText('Repeat'), { target: { value: 'weekly' } });
    expect((screen.getByLabelText('Due date') as HTMLInputElement).value).toBe(today());
    fireEvent.change(screen.getByLabelText('Due date'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ title: 'Water plants', due: today(), recurrence: { frequency: 'weekly', interval: 1 } }),
    })));
  });

  it('keeps the next one in Later when a repeating task is ticked off, and takes it away when unticked', async () => {
    const recurrence = { frequency: 'monthly' as const, interval: 1 };
    const rent = task({ id: 't1', title: 'Pay rent', due: addDays(today(), -9), recurrence });
    const next = task({ id: 't2', title: 'Pay rent', due: addDays(today(), 22), recurrence });
    const answers = [
      { ...rent, status: 'completed', revision: 2, nextTaskId: 't2', next, withdrawnTaskId: null },
      { ...rent, revision: 3, next: null, withdrawnTaskId: 't2' },
    ];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => new Response(JSON.stringify(
      url === '/api/people' ? { people: [] } : init?.method === 'PATCH' ? answers.shift() : { tasks: [rent], canWrite: true, me: ME }))));
    render(<TasksView />);
    // The badge on the row, not the choice of the same name in the new-task form.
    expect(await screen.findByText('Monthly', { selector: 'span' })).toBeTruthy();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Mark as done: Pay rent' }));
    // Due next month: it waits in Later, not on the list straight after this month's.
    const later = await screen.findByRole('button', { name: 'Later · 1' });
    expect(screen.getAllByRole('checkbox', { name: /Pay rent/ })).toHaveLength(1);
    fireEvent.click(later);
    const waitingRow = within(screen.getByRole('region', { name: 'Later' }));
    expect(waitingRow.getByRole('checkbox', { name: 'Mark as done: Pay rent' })).toBeTruthy();
    expect(waitingRow.getByText(/^Shows /)).toBeTruthy();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Mark as not done: Pay rent' }));
    await waitFor(() => expect(screen.getAllByRole('checkbox', { name: /Pay rent/ })).toHaveLength(1));
    expect(screen.queryByRole('region', { name: 'Later' })).toBeNull();
  });

  it('changes how often a task repeats, and asks for a date to repeat from', async () => {
    const fetch = mockApi([task({ id: 't1', title: 'Backup', due: '2026-12-01', recurrence: { frequency: 'weekly', interval: 1 } })]);
    render(<TasksView />);
    fireEvent.click(await screen.findByText('Backup'));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('Repeat interval'), { target: { value: '2' } });
    fireEvent.change(dialog.getByLabelText('Due'), { target: { value: '' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    expect(dialog.getByRole('alert').textContent).toBe('A repeating task needs a due date.');

    fireEvent.change(dialog.getByLabelText('Due'), { target: { value: '2026-12-02' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks/t1', expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ revision: 1, title: 'Backup', due: '2026-12-02', notes: '', recurrence: { frequency: 'weekly', interval: 2 } }),
    })));
    expect(await screen.findByText('Every 2 weeks')).toBeTruthy();
  });

  it('leaves the repeat out of a save that did not change it', async () => {
    const fetch = mockApi([task({ id: 't1', title: 'Backup', due: '2026-12-01', recurrence: { frequency: 'weekly', interval: 1 } })]);
    render(<TasksView />);
    fireEvent.click(await screen.findByText('Backup'));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('Title'), { target: { value: 'Backup to the NAS' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks/t1', expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ revision: 1, title: 'Backup to the NAS', due: '2026-12-01', notes: '' }),
    })));
  });

  it('says so and reads again when someone changed the task first', async () => {
    const fetch = mockApi([task({ id: 't1', title: 'Water plants' })], { conflict: true });
    render(<><SaveFailures /><TasksView /></>);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Mark as done: Water plants' }));
    expect(await screen.findByText('Someone changed this task in the meantime. Showing the latest.')).toBeTruthy();
    // The tick is undone on screen, and a refusal is not offered again.
    expect(await screen.findByRole('checkbox', { name: 'Mark as done: Water plants' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    await waitFor(() => expect(fetch.mock.calls.filter(([url]) => String(url).startsWith('/api/tasks?')).length).toBe(2));
  });

  it('shows changes before they are saved, and sends a second tick on the revision the first produced', async () => {
    const waiting: Array<() => void> = [];
    const sent: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url === '/api/people') return Promise.resolve(new Response(JSON.stringify({ people: [] })));
      if (!init?.method || init.method === 'GET') return Promise.resolve(new Response(JSON.stringify({ tasks: [task({ id: 't1', title: 'Water plants', revision: 7 })], canWrite: true, me: ME })));
      const body = JSON.parse(init.body as string) as { revision?: number; title?: string; status?: Task['status'] };
      sent.push(body);
      return new Promise<Response>(resolve => waiting.push(() => resolve(new Response(JSON.stringify(init.method === 'POST'
        ? task({ id: 't2', title: body.title! })
        : task({ id: 't1', title: 'Water plants', status: body.status, revision: body.revision! + 1 }))))));
    }));
    render(<TasksView />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Mark as done: Water plants' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Mark as not done: Water plants' }));
    expect(screen.getByRole('checkbox', { name: 'Mark as done: Water plants' })).toBeTruthy();
    expect(sent).toEqual([{ revision: 7, status: 'completed' }]);
    waiting.shift()!();
    await waitFor(() => expect(sent).toEqual([{ revision: 7, status: 'completed' }, { revision: 8, status: 'needs-action' }]));
    expect(screen.getByRole('checkbox', { name: 'Mark as done: Water plants' })).toBeTruthy();
    waiting.shift()!();

    // A new task is listed at once, with nothing to tick until the server has named it.
    fireEvent.change(screen.getByLabelText('New task'), { target: { value: 'Renew passport' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByRole('checkbox', { name: 'Mark as done: Renew passport' }).hasAttribute('disabled')).toBe(true);
    expect((screen.getByLabelText('New task') as HTMLInputElement).value).toBe('');
    expect(within(screen.getByText('Renew passport').closest('li')!).getByText('Saving…')).toBeTruthy();
  });

  it('is read-only for someone who can only read the space', async () => {
    mockApi([task({ id: 't1', title: 'Water plants' })], { canWrite: false });
    render(<TasksView />);
    const box = await screen.findByRole('checkbox', { name: 'Mark as done: Water plants' });
    expect(box.hasAttribute('disabled')).toBe(true);
    expect(screen.queryByLabelText('New task')).toBeNull();
  });

  it('assigns a new task to someone in the space, and hands an existing one on', async () => {
    const fetch = mockApi([task({ id: 't1', title: 'Water plants', revision: 3 })], { people: [markus, edda] });
    render(<TasksView />);
    await screen.findByText('Water plants');
    expect(within(screen.getByText('Water plants').closest('li')!).queryByLabelText(/^Assigned to /)).toBeNull();

    fireEvent.change(screen.getByLabelText('New task'), { target: { value: 'File the VAT return' } });
    const pick = screen.getByLabelText('Assign to') as HTMLSelectElement;
    expect([...pick.options].map(option => option.text)).toEqual(['Unassigned', 'Markus (you)', 'Edda']);
    fireEvent.change(pick, { target: { value: 'p2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ title: 'File the VAT return', due: null, assignee: 'p2' }),
    })));
    expect(within((await screen.findByText('File the VAT return')).closest('li')!).getByLabelText('Assigned to Edda')).toBeTruthy();
    // The form is ready for the next one, which is nobody's until someone says so.
    expect((screen.getByLabelText('Assign to') as HTMLSelectElement).value).toBe('');

    fireEvent.click(screen.getByText('Water plants'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Assign to'), { target: { value: ME } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks/t1', expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ revision: 3, title: 'Water plants', due: null, notes: '', assignee: ME }),
    })));
    expect(within(screen.getByText('Water plants').closest('li')!).getByLabelText('Assigned to Markus')).toBeTruthy();
  });

  it('leaves the assignment out of an edit that did not change it', async () => {
    const fetch = mockApi([task({ id: 't1', title: 'Water plants', assignee: 'p2' })], { people: [markus, edda] });
    render(<TasksView />);
    fireEvent.click(await screen.findByText('Water plants'));
    const dialog = await screen.findByRole('dialog');
    expect((within(dialog).getByLabelText('Assign to') as HTMLSelectElement).value).toBe('p2');
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Water the plants' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks/t1', expect.objectContaining({
      body: JSON.stringify({ revision: 1, title: 'Water the plants', due: null, notes: '' }),
    })));
  });

  it('narrows the list to what is assigned to the reader', async () => {
    mockApi([task({ id: 't1', title: 'Mine', assignee: ME }), task({ id: 't2', title: 'Theirs', assignee: 'p2' }), task({ id: 't3', title: 'Anyone’s' })], { people: [markus, edda] });
    render(<TasksView />);
    await screen.findByText('Theirs');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Assigned to me' }));
    expect(screen.getByText('Mine')).toBeTruthy();
    expect(screen.queryByText('Theirs')).toBeNull();
    expect(screen.queryByText('Anyone’s')).toBeNull();
  });

  it('names someone who has left the list rather than showing nobody', async () => {
    mockApi([task({ id: 't1', title: 'Orphaned', assignee: 'gone' })], { people: [markus] });
    render(<TasksView />);
    expect(await screen.findByLabelText('Assigned to Someone no longer listed')).toBeTruthy();
  });
});

describe('tasks across spaces', () => {
  const sites: Site[] = [{ slug: 'home', name: 'Home', current: true }, { slug: 'work', name: 'Work', current: false }];
  const klara: TaskPerson = { principal: 'w2', name: 'Klara', email: null };

  /** Two spaces: the one on screen and another, where the reader is a different principal. */
  function mockSpaces(change: (all: AllTasks) => AllTasks = all => all, patched?: unknown) {
    const all = (): AllTasks => change({
      unavailable: [],
      spaces: [
        { slug: 'home', name: 'Home', current: true, me: 'me-home', canWrite: true, lists: [], people: [{ principal: 'me-home', name: 'Markus', email: null }],
          tasks: [task({ id: 'h1', title: 'Pay rent', assignee: 'me-home' })] },
        { slug: 'work', name: 'Work', current: false, color: '#16a34a', me: 'me-work', canWrite: true, lists: [], people: [{ principal: 'me-work', name: 'Markus', email: null }, klara],
          tasks: [task({ id: 'w1', title: 'Ship the release', assignee: 'w2', revision: 5 }), task({ id: 'w2', title: 'Review budget', assignee: 'me-work' })] },
      ],
    });
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url === '/api/people') return new Response(JSON.stringify({ people: [] }));
      if (url.startsWith('/api/all-tasks')) return new Response(JSON.stringify(all()));
      if (method === 'POST') {
        const body = JSON.parse(init!.body as string) as { title: string; due: string | null; assignee?: string };
        return new Response(JSON.stringify(task({ id: 'new', title: body.title, due: body.due, assignee: body.assignee ?? null })));
      }
      if (method === 'PATCH') {
        const body = JSON.parse(init!.body as string) as Partial<Task> & { revision: number };
        return new Response(JSON.stringify(patched ?? task({ id: 'w1', title: 'Ship the release', assignee: 'w2', ...body, revision: body.revision + 1 })));
      }
      return new Response(JSON.stringify({ tasks: [task({ id: 'h1', title: 'Pay rent', assignee: 'me-home' })], canWrite: true, me: 'me-home' }));
    });
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }
  const sentTo = (fetch: ReturnType<typeof mockSpaces>, method: string) =>
    fetch.mock.calls.filter(([, init]) => init?.method === method).map(([url, init]) => [url, (init!.headers as Record<string, string>)['x-site']]);

  it('offers every space only to someone who has more than one', async () => {
    mockSpaces();
    render(<TasksView sites={[sites[0]!]} />);
    await screen.findByText('Pay rent');
    expect(screen.queryByRole('button', { name: 'All spaces' })).toBeNull();
  });

  it('reads each space under its own name, and tells mine apart by who I am there', async () => {
    const fetch = mockSpaces();
    render(<TasksView sites={sites} />);
    await screen.findByText('Pay rent');
    expect(screen.queryByText('Ship the release')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'All spaces' }));
    const work = await screen.findByRole('region', { name: 'Work' });
    expect(fetch).toHaveBeenCalledWith('/api/all-tasks?show=open', expect.anything());
    expect(within(work).getByText('Ship the release')).toBeTruthy();
    expect(within(within(work).getByText('Ship the release').closest('li')!).getByLabelText('Assigned to Klara')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Home' })).getByText('Pay rent')).toBeTruthy();

    // A different principal in each space, and still one "mine".
    fireEvent.click(screen.getByRole('checkbox', { name: 'Assigned to me' }));
    expect(screen.getByText('Pay rent')).toBeTruthy();
    expect(screen.getByText('Review budget')).toBeTruthy();
    expect(screen.queryByText('Ship the release')).toBeNull();
  });

  it('asks which space a new task goes to, offers that space’s people, and sends it there', async () => {
    const fetch = mockSpaces();
    localStorage.setItem('canopy.tasks.scope', 'all');
    render(<TasksView sites={sites} />);
    await screen.findByRole('region', { name: 'Work' });

    // It starts in the space on screen, with the people of that space.
    const space = screen.getByLabelText('Space') as HTMLSelectElement;
    expect(space.value).toBe('home');
    expect([...(screen.getByLabelText('Assign to') as HTMLSelectElement).options].map(option => option.text)).toEqual(['Unassigned', 'Markus (you)']);

    fireEvent.change(space, { target: { value: 'work' } });
    expect([...(screen.getByLabelText('Assign to') as HTMLSelectElement).options].map(option => option.text)).toEqual(['Unassigned', 'Markus (you)', 'Klara']);
    fireEvent.change(screen.getByLabelText('Assign to'), { target: { value: 'w2' } });
    fireEvent.change(screen.getByLabelText('New task'), { target: { value: 'Book the offsite' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));

    // Listed at once, in the space it was added to.
    expect(within(screen.getByRole('region', { name: 'Work' })).getByText('Book the offsite')).toBeTruthy();
    await waitFor(() => expect(sentTo(fetch, 'POST')).toEqual([['/api/tasks', 'work']]));
    expect(JSON.parse(fetch.mock.calls.find(([, init]) => init?.method === 'POST')![1]!.body as string)).toEqual({ title: 'Book the offsite', due: null, assignee: 'w2' });
  });

  it('keeps the space the reader chose when a read comes back without it, rather than sending the task elsewhere', async () => {
    let reads = 0;
    const fetch = mockSpaces(all => (reads++ === 0 ? all : { unavailable: ['Work'], spaces: all.spaces.filter(space => space.slug !== 'work') }));
    localStorage.setItem('canopy.tasks.scope', 'all');
    render(<TasksView sites={sites} />);
    await screen.findByRole('region', { name: 'Work' });
    fireEvent.change(screen.getByLabelText('Space'), { target: { value: 'work' } });
    fireEvent.change(screen.getByLabelText('New task'), { target: { value: 'Book the offsite' } });

    // Any re-read will do; this one comes back without Work.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show completed' }));
    await screen.findByText(/Tasks in Work could not be read just now/);
    expect((screen.getByLabelText('Space') as HTMLSelectElement).selectedOptions[0]!.text).toBe('Work (not available)');
    expect(screen.getByRole('button', { name: 'Add' }).hasAttribute('disabled')).toBe(true);
    expect((screen.getByLabelText('Assign to') as HTMLSelectElement).disabled).toBe(true);
    fireEvent.submit(screen.getByLabelText('New task').closest('form')!);
    expect(sentTo(fetch, 'POST')).toEqual([]);

    // Choosing a space that is there is a choice; falling back to one is not.
    fireEvent.change(screen.getByLabelText('Space'), { target: { value: 'home' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(sentTo(fetch, 'POST')).toEqual([['/api/tasks', undefined]]));
  });

  it('sends a change to the space the task is in', async () => {
    const fetch = mockSpaces();
    localStorage.setItem('canopy.tasks.scope', 'all');
    render(<TasksView sites={sites} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Mark as done: Ship the release' }));
    await waitFor(() => expect(sentTo(fetch, 'PATCH')).toEqual([['/api/tasks/w1', 'work']]));
    expect(JSON.parse(fetch.mock.calls.find(([, init]) => init?.method === 'PATCH')![1]!.body as string)).toEqual({ revision: 5, status: 'completed' });
    expect(await screen.findByRole('checkbox', { name: 'Mark as not done: Ship the release' })).toBeTruthy();
  });

  it('adds the next of a repeat only in the space its task is in, still assigned to the same person', async () => {
    const report = task({ id: 'w9', title: 'Weekly report', due: '2026-12-04', assignee: 'w2', recurrence: { frequency: 'weekly', interval: 1 } });
    mockSpaces(all => ({ ...all, spaces: all.spaces.map(space => (space.slug === 'work' ? { ...space, tasks: [report] } : space)) }),
      { ...report, status: 'completed', revision: 2, nextTaskId: 'w10', withdrawnTaskId: null, next: { ...report, id: 'w10', due: '2026-12-11' } });
    localStorage.setItem('canopy.tasks.scope', 'all');
    render(<TasksView sites={sites} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Mark as done: Weekly report' }));
    const work = screen.getByRole('region', { name: 'Work' });
    await waitFor(() => expect(within(work).getAllByRole('checkbox', { name: /Weekly report/ })).toHaveLength(2));
    expect(within(work).getAllByLabelText('Assigned to Klara')).toHaveLength(2);
    expect(within(screen.getByRole('region', { name: 'Home' })).queryByText('Weekly report')).toBeNull();
  });

  it('offers no space the reader cannot write, and says when one could not be read', async () => {
    mockSpaces(all => ({ unavailable: ['Archive'], spaces: all.spaces.map(space => (space.slug === 'work' ? { ...space, canWrite: false } : space)) }));
    localStorage.setItem('canopy.tasks.scope', 'all');
    render(<TasksView sites={sites} />);
    await screen.findByRole('region', { name: 'Work' });
    expect([...(screen.getByLabelText('Space') as HTMLSelectElement).options].map(option => option.text)).toEqual(['Home']);
    expect(screen.getByRole('checkbox', { name: 'Mark as done: Ship the release' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByText(/Tasks in Archive could not be read just now/)).toBeTruthy();
  });
});

describe('lists', () => {
  const groceries: TaskList = {
    id: 'l1', name: 'Groceries', kind: 'shopping', projectId: null, openCount: 1,
    createdAt: '2026-11-01T00:00:00Z', createdBy: 'p1', updatedAt: '2026-11-01T00:00:00Z', updatedBy: 'p1', revision: 1,
  };
  const errands: TaskList = { ...groceries, id: 'l2', name: 'Errands', kind: 'tasks' };
  const suggested: ListSuggestions = {
    suggestions: [
      { key: 'toilet paper', title: 'Toilet paper', times: 4, lastBoughtAt: '2026-10-25T00:00:00Z', everyDays: 30, sinceDays: 33 },
      { key: 'milk', title: 'Milk', times: 9, lastBoughtAt: '2026-11-26T00:00:00Z', everyDays: 4, sinceDays: 4 },
    ],
    known: [{ key: 'coffee', title: 'Coffee', times: 3, lastBoughtAt: '2026-11-20T00:00:00Z' }],
  };

  function mockLists() {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url === '/api/people') return new Response(JSON.stringify({ people: [] }));
      if (url === '/api/task-lists/l1/suggestions') return new Response(JSON.stringify(suggested));
      if (url === '/api/task-lists/l1/snoozes') return new Response(JSON.stringify({ until: '2026-12-30T00:00:00Z' }));
      if (url === '/api/task-lists' && method === 'POST') {
        const body = JSON.parse(init!.body as string) as { name: string; kind: 'tasks' | 'shopping' };
        return new Response(JSON.stringify({ ...groceries, id: 'l3', ...body, openCount: 0 }));
      }
      if (url === '/api/tasks' && method === 'POST') {
        const body = JSON.parse(init!.body as string) as { title: string; listId?: string };
        return new Response(JSON.stringify(task({ id: 'new', title: body.title, listId: body.listId ?? null })));
      }
      const tasks = url.includes('listId=l1') ? [task({ id: 'i1', title: 'Bananas', listId: 'l1' })]
        : [task({ id: 't1', title: 'Post the parcel', listId: 'l2' }), task({ id: 't2', title: 'Pay rent' })];
      return new Response(JSON.stringify({ tasks, lists: [errands, groceries], canWrite: true, me: ME }));
    });
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }

  it('says which list a task is on among all of them', async () => {
    mockLists();
    render(<TasksView />);
    const row = (await screen.findByText('Post the parcel')).closest('li')!;
    expect(within(row).getByText('Errands')).toBeTruthy();
    expect(within(screen.getByText('Pay rent').closest('li')!).queryByText('Errands')).toBeNull();
  });

  it('opens a shopping list, adds what it suggests, and holds one back', async () => {
    const fetch = mockLists();
    render(<TasksView />);
    fireEvent.click(await screen.findByRole('button', { name: /Groceries/ }));
    expect(await screen.findByText('Bananas')).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith('/api/tasks?show=open&listId=l1', expect.anything());
    expect(screen.getByRole('heading', { name: 'Groceries' })).toBeTruthy();

    fireEvent.click(await screen.findByRole('button', { name: 'Add Toilet paper' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks', expect.objectContaining({
      // Where to buy it is guessed here, from the same words the scope uses.
      method: 'POST', body: JSON.stringify({ title: 'Toilet paper', storeType: suggestStoreType('Toilet paper'), listId: 'l1' }),
    })));
    expect(screen.queryByRole('button', { name: 'Add Toilet paper' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Not now: Milk' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/task-lists/l1/snoozes', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ key: 'milk' }),
    })));
    expect(screen.queryByRole('button', { name: 'Add Milk' })).toBeNull();
  });

  it('writes a typed item the way it was bought before', async () => {
    const fetch = mockLists();
    localStorage.setItem('canopy.tasks.list', 'l1');
    render(<TasksView />);
    await screen.findByText('Bananas');
    await screen.findByRole('button', { name: 'Add Milk' });
    fireEvent.change(screen.getByLabelText('New item'), { target: { value: 'coffee ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ title: 'Coffee', storeType: suggestStoreType('Coffee'), listId: 'l1' }),
    })));
  });

  it('creates a shopping list and opens it', async () => {
    const fetch = mockLists();
    render(<TasksView />);
    fireEvent.click(await screen.findByRole('button', { name: /New list/ }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Pharmacy' } });
    fireEvent.click(screen.getByLabelText(/Shopping list/));
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/task-lists', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ name: 'Pharmacy', kind: 'shopping' }),
    })));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks?show=open&listId=l3', expect.anything()));
  });

  it('puts a rhythm in words', () => {
    expect([1, 4, 14, 30, 60, 365].map(rhythmLabel)).toEqual(['daily', 'every 4 days', 'every 2 weeks', 'about monthly', 'every 2 months', 'about yearly']);
  });
});

describe('quick add', () => {
  const errands: TaskList = {
    id: 'l2', name: 'Errands', kind: 'tasks', projectId: null, openCount: 0,
    createdAt: '2026-11-01T00:00:00Z', createdBy: 'p1', updatedAt: '2026-11-01T00:00:00Z', updatedBy: 'p1', revision: 1,
  };
  /** A space with a list of errands and two people; what was posted, as sent. */
  function mockSpace() {
    const posted: unknown[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url === '/api/people') return new Response(JSON.stringify({ people: [markus, edda] }));
      if (url === '/api/tasks' && method === 'POST') {
        const body = JSON.parse(init!.body as string) as { title: string; due?: string | null; listId?: string };
        posted.push(body);
        return new Response(JSON.stringify(task({ id: `t${posted.length}`, title: body.title, due: body.due ?? null, listId: body.listId ?? null })));
      }
      return new Response(JSON.stringify({ tasks: [], lists: [errands, groceries], canWrite: true, me: ME }));
    });
    vi.stubGlobal('fetch', fetch);
    return posted;
  }
  const groceries: TaskList = { ...errands, id: 'l1', name: 'Groceries', kind: 'shopping' };
  const type = (value: string) => {
    const field = screen.getByLabelText('New task') as HTMLInputElement;
    fireEvent.change(field, { target: { value, selectionStart: value.length } });
    return field;
  };

  it('reads the date, repeat, person and list from the title', async () => {
    const posted = mockSpace();
    render(<TasksView />);
    await screen.findByText('Nothing to do');
    await screen.findByRole('option', { name: 'Edda' });
    type('@today beställa starlink +Edda #Errands varje vecka');
    const read = screen.getByRole('list', { name: 'Read from the title' });
    expect(within(read).getAllByRole('button').map(chip => chip.getAttribute('aria-label'))).toEqual([
      'Today, from “@today”. Keep as text', 'Edda, from “+Edda”. Keep as text', 'Errands, from “#Errands”. Keep as text', 'Weekly, from “varje vecka”. Keep as text',
    ]);
    expect((screen.getByLabelText('Due date') as HTMLInputElement).value).toBe(today());
    expect((screen.getByLabelText('Repeat') as HTMLSelectElement).value).toBe('weekly');
    expect((screen.getByLabelText('Assign to') as HTMLSelectElement).value).toBe('p2');
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(posted).toEqual([{
      title: 'beställa starlink', due: today(), recurrence: { frequency: 'weekly', interval: 1 }, assignee: 'p2', listId: 'l2',
    }]));
    expect((screen.getByLabelText('New task') as HTMLInputElement).value).toBe('');
    expect(screen.queryByRole('list', { name: 'Read from the title' })).toBeNull();
  });

  it('turns a part back into words when its chip is clicked', async () => {
    const posted = mockSpace();
    render(<TasksView />);
    await screen.findByText('Nothing to do');
    type('Write the monthly report tomorrow');
    fireEvent.click(screen.getByRole('button', { name: /^Monthly, from “monthly”/ }));
    expect((screen.getByLabelText('Repeat') as HTMLSelectElement).value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(posted).toEqual([{ title: 'Write the monthly report', due: addDays(today(), 1) }]));
  });

  it('lets a picker beside the field overrule what was read', async () => {
    const posted = mockSpace();
    render(<TasksView />);
    await screen.findByText('Nothing to do');
    type('Renew passport tomorrow');
    fireEvent.change(screen.getByLabelText('Due date'), { target: { value: '2027-01-15' } });
    // The words are words again, and in the title.
    expect(screen.queryByRole('list', { name: 'Read from the title' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(posted).toEqual([{ title: 'Renew passport tomorrow', due: '2027-01-15' }]));
  });

  it('keeps a picked date when the title says another date later on', async () => {
    const posted = mockSpace();
    render(<TasksView />);
    await screen.findByText('Nothing to do');
    type('move meeting from tomorrow to friday');
    fireEvent.change(screen.getByLabelText('Due date'), { target: { value: '2027-01-15' } });
    expect((screen.getByLabelText('Due date') as HTMLInputElement).value).toBe('2027-01-15');
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(posted).toEqual([{ title: 'move meeting from tomorrow to friday', due: '2027-01-15' }]));
  });

  it('offers the space’s people after +, and its lists after #', async () => {
    const posted = mockSpace();
    render(<TasksView />);
    await screen.findByText('Nothing to do');
    await screen.findByRole('option', { name: 'Edda' });
    const field = type('Call the bank +ed');
    const offers = screen.getByRole('listbox', { name: 'People' });
    expect(within(offers).getAllByRole('option')).toHaveLength(1);
    expect(within(offers).getByRole('option', { name: 'Edda' })).toBeTruthy();
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(field.value).toBe('Call the bank +Edda ');
    type('Call the bank +Edda #');
    fireEvent.mouseDown(within(screen.getByRole('listbox', { name: 'Lists' })).getByRole('option', { name: 'Errands' }));
    expect(field.value).toBe('Call the bank +Edda #Errands ');
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(posted).toEqual([{ title: 'Call the bank', due: null, assignee: 'p2', listId: 'l2' }]));
  });

  it('names only to-do lists after #, not shopping lists', async () => {
    const posted = mockSpace();
    render(<TasksView />);
    await screen.findByText('Nothing to do');
    type('Buy milk #');
    expect(within(screen.getByRole('listbox', { name: 'Lists' })).getAllByRole('option').map(o => o.textContent)).toEqual(['Errands']);
    type('Buy milk #Groceries');
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(posted).toEqual([{ title: 'Buy milk #Groceries', due: null }]));
  });

  it('tells assistive technology which suggestion is highlighted', async () => {
    mockSpace();
    render(<TasksView />);
    await screen.findByText('Nothing to do');
    await screen.findByRole('option', { name: 'Edda' });
    const field = type('Call +');
    expect(field.getAttribute('role')).toBe('combobox');
    expect(field.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(field, { key: 'ArrowDown' });
    const active = document.getElementById(field.getAttribute('aria-activedescendant')!)!;
    expect(active.getAttribute('aria-selected')).toBe('true');
    expect(active.textContent).toContain('Edda');
  });

  it('leaves a suggestion alone while an input method is composing', async () => {
    mockSpace();
    render(<TasksView />);
    await screen.findByText('Nothing to do');
    await screen.findByRole('option', { name: 'Edda' });
    const field = type('Call +ed');
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
    expect(field.value).toBe('Call +ed');
    fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 });
    expect(field.value).toBe('Call +ed');
  });

  it('reads words again that were kept as text once they leave the title and come back', async () => {
    mockSpace();
    render(<TasksView />);
    await screen.findByText('Nothing to do');
    type('Write the monthly report');
    fireEvent.click(screen.getByRole('button', { name: /^Monthly, from “monthly”/ }));
    type('Write the report');
    type('pay rent monthly');
    expect(screen.getByRole('button', { name: /^Monthly, from “monthly”/ })).toBeTruthy();
  });

  it('needs words left over for a title', async () => {
    mockSpace();
    render(<TasksView />);
    await screen.findByText('Nothing to do');
    type('imorgon');
    expect((screen.getByRole('button', { name: 'Add' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('the tasks board', () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const kanban = () => document.querySelector('sub-kanban') as SubKanban;
  /** The titles in a column, as the board draws it. */
  const column = (status: string) => (kanban().board.get(status) ?? []).map(key => key.slice(key.indexOf(':') + 1));

  it('shows To do, In progress and Done, reads finished tasks too, and is remembered on this device', async () => {
    const fetch = mockApi([
      task({ id: 't1', title: 'Book dentist' }),
      task({ id: 't2', title: 'Paint the fence', status: 'in-process' }),
      task({ id: 't3', title: 'Pay rent', status: 'completed', completedAt: daysAgo(1) }),
    ]);
    render(<TasksView />);
    await screen.findByText('Book dentist');
    // The list shows what is under way.
    expect(screen.getByText('In progress')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Board' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks?show=all', expect.anything()));
    await waitFor(() => expect(column('completed')).toEqual(['t3']));
    expect(column('needs-action')).toEqual(['t1']);
    expect(column('in-process')).toEqual(['t2']);
    expect(kanban().columns.map(c => c.label)).toEqual(['To do', 'In progress', 'Done']);
    // Each card is drawn by the view.
    expect(await screen.findByText('Pay rent')).toBeTruthy();
    expect(screen.queryByLabelText('Show completed')).toBeNull();
    expect(localStorage.getItem('canopy.tasks.layout')).toBe('board');
  });

  it('gives a moved card its column’s status', async () => {
    localStorage.setItem('canopy.tasks.layout', 'board');
    const fetch = mockApi([task({ id: 't1', title: 'Book dentist', revision: 2 })]);
    render(<TasksView />);
    await waitFor(() => expect(column('needs-action')).toEqual(['t1']));
    expect(await kanban().moveTo('here:t1', 'in-process')).toBe(true);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks/t1', expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ revision: 2, status: 'in-process' }),
    })));
    await waitFor(() => expect(column('in-process')).toEqual(['t1']));
  });

  it('keeps a viewer’s cards where they are', async () => {
    localStorage.setItem('canopy.tasks.layout', 'board');
    mockApi([task({ id: 't1', title: 'Book dentist' })], { canWrite: false });
    render(<TasksView />);
    await waitFor(() => expect(column('needs-action')).toEqual(['t1']));
    expect(kanban().canDrag!(kanban().cards[0]!)).toBe(false);
  });

  it('says in words what a card’s icons mean', async () => {
    localStorage.setItem('canopy.tasks.layout', 'board');
    mockApi([task({ id: 't1', title: 'Water plants', due: '2026-12-07', notes: 'The big ones', recurrence: { frequency: 'weekly', interval: 2 } })]);
    render(<TasksView />);
    expect(await screen.findByText('Repeats every 2 weeks')).toBeTruthy();
    expect(screen.getByText('Has notes')).toBeTruthy();
  });

  it('opens a card that is clicked', async () => {
    localStorage.setItem('canopy.tasks.layout', 'board');
    mockApi([task({ id: 't1', title: 'Book dentist' })]);
    render(<TasksView />);
    await waitFor(() => expect(column('needs-action')).toEqual(['t1']));
    kanban().dispatchEvent(new CustomEvent('sub-card-open', { detail: { card: kanban().cards[0] } }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Book dentist');
  });

  it('keeps Done to the last week until older ones are asked for', async () => {
    localStorage.setItem('canopy.tasks.layout', 'board');
    mockApi([
      task({ id: 't1', title: 'Pay rent', status: 'completed', completedAt: daysAgo(2) }),
      task({ id: 't2', title: 'File taxes', status: 'completed', completedAt: daysAgo(30) }),
      task({ id: 't3', title: 'Renew passport', status: 'completed', completedAt: daysAgo(1) }),
    ]);
    render(<TasksView />);
    // Latest first.
    await waitFor(() => expect(column('completed')).toEqual(['t3', 't1']));
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 older in Done' }));
    await waitFor(() => expect(column('completed')).toEqual(['t3', 't1', 't2']));
    fireEvent.click(screen.getByRole('button', { name: 'Show only the last week in Done' }));
    await waitFor(() => expect(column('completed')).toEqual(['t3', 't1']));
  });

  it('sets a task in progress from its dialog', async () => {
    const fetch = mockApi([task({ id: 't1', title: 'Book dentist' })]);
    render(<TasksView />);
    fireEvent.click(await screen.findByText('Book dentist'));
    fireEvent.change(await screen.findByLabelText('Status'), { target: { value: 'in-process' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks/t1', expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ revision: 1, title: 'Book dentist', due: null, notes: '', status: 'in-process' }),
    })));
  });
});

describe('sections', () => {
  const on = (days: number) => addDays(today(), days);
  const kanban = () => document.querySelector('sub-kanban') as SubKanban;
  const column = (status: string) => (kanban().board.get(status) ?? []).map(key => key.slice(key.indexOf(':') + 1));
  const titlesIn = (name: string) => within(screen.getByRole('region', { name })).getAllByRole('listitem').map(li => li.textContent);
  const spread = () => [
    task({ id: 'o', title: 'Return the library books', due: on(-2) }),
    task({ id: 'd', title: 'Call the plumber', due: on(0) }),
    task({ id: 'u', title: 'Book the car service', due: on(7) }),
    task({ id: 'l', title: 'Pay the electricity bill', due: on(20), assignee: ME }),
    task({ id: 'w', title: 'Renew the passport', showFrom: on(3) }),
    task({ id: 'n', title: 'Fix the gate' }),
  ];

  it('reads Overdue, Today, Upcoming, Later and No date, with Later folded away as a count', async () => {
    mockApi(spread());
    render(<TasksView />);
    await screen.findByText('Call the plumber');
    const headings = within(screen.getByRole('region', { name: 'Tasks' })).getAllByRole('heading', { level: 3 }).map(h => h.textContent);
    expect(headings).toEqual(['Overdue', 'Today', 'Upcoming', 'Later · 2', 'No date']);
    expect(titlesIn('Overdue')[0]).toContain('Return the library books');
    expect(titlesIn('Today')[0]).toContain('Call the plumber');
    expect(titlesIn('Upcoming')[0]).toContain('Book the car service');
    expect(titlesIn('No date')[0]).toContain('Fix the gate');
    expect(screen.queryByText('Pay the electricity bill')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Later · 2' }));
    expect(screen.getByRole('button', { name: 'Later · 2' }).getAttribute('aria-expanded')).toBe('true');
    const later = titlesIn('Later');
    expect(later[0]).toContain('Pay the electricity bill');
    // Shown a week before it is due, by the space's default.
    expect(later[0]).toContain(`Shows on ${formatDay(on(13))}`);
    expect(later[1]).toContain('Renew the passport');
  });

  it('finds a task in Later by search, and counts it under “Assigned to me”', async () => {
    mockApi(spread());
    render(<TasksView />);
    await screen.findByText('Call the plumber');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search tasks' }), { target: { value: 'electricity' } });
    expect(titlesIn('Later')).toHaveLength(1);
    expect(screen.getByText('Pay the electricity bill')).toBeTruthy();
    expect(screen.queryByText('Call the plumber')).toBeNull();
    // Accents and case do not matter.
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search tasks' }), { target: { value: 'PASSPÖRT' } });
    expect(screen.getByText('Renew the passport')).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search tasks' }), { target: { value: 'nothing like it' } });
    expect(screen.getByText('No tasks match “nothing like it”')).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search tasks' }), { target: { value: '' } });

    fireEvent.click(screen.getByRole('checkbox', { name: 'Assigned to me' }));
    expect(screen.getByText('Nothing due right now.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Later · 1' }));
    expect(screen.getByText('Pay the electricity bill')).toBeTruthy();
  });

  it('follows the space’s setting, which an editor changes from Later', async () => {
    let settings = { showDaysBefore: 7 };
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/people') return new Response(JSON.stringify({ people: [] }));
      if (init?.method === 'PUT') { settings = JSON.parse(init.body as string) as typeof settings; return new Response(JSON.stringify(settings)); }
      return new Response(JSON.stringify({ tasks: spread(), settings, canWrite: true, me: ME }));
    });
    vi.stubGlobal('fetch', fetch);
    render(<TasksView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Later · 2' }));
    expect(screen.getByText(/Tasks show up 7 days before they’re due/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    fireEvent.change(screen.getByLabelText('Days before due'), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/task-settings', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ showDaysBefore: 30 }),
    })));
    // A month ahead: the bill is Upcoming; the passport keeps its own day.
    await waitFor(() => expect(titlesIn('Upcoming').join()).toContain('Pay the electricity bill'));
    expect(screen.getByRole('button', { name: 'Later · 1' })).toBeTruthy();
  });

  it('gives one task its own lead time, a day, or none at all', async () => {
    const fetch = mockApi([task({ id: 't1', title: 'Pay invoice', due: on(5) })]);
    render(<TasksView />);
    // Five days off: Upcoming, by the space's week.
    fireEvent.click(within(await screen.findByRole('region', { name: 'Upcoming' })).getByText('Pay invoice'));
    const show = screen.getByLabelText('Show') as HTMLSelectElement;
    expect(show.value).toBe('');
    expect(screen.getByRole('option', { name: 'Space default (1 week before)' })).toBeTruthy();
    fireEvent.change(show, { target: { value: 'P3D' } });
    expect(screen.getByText(`Shows on ${formatDay(on(2))}, 3 days before it’s due.`)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks/t1', expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ revision: 1, title: 'Pay invoice', due: on(5), notes: '', showBefore: 'P3D' }),
    })));
    // Three days before: it waits.
    fireEvent.click(await screen.findByRole('button', { name: 'Later · 1' }));
    expect(within(screen.getByRole('region', { name: 'Later' })).getByText(`Shows on ${formatDay(on(2))}`)).toBeTruthy();

    // Read back as the choice it was, and turned into a custom lead.
    fireEvent.click(screen.getByText('Pay invoice'));
    expect((screen.getByLabelText('Show') as HTMLSelectElement).value).toBe('P3D');
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'custom' } });
    fireEvent.change(screen.getByLabelText('Days before due'), { target: { value: '400' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert').textContent).toBe('Show it 0 to 365 days before it’s due.');
    fireEvent.change(screen.getByLabelText('Days before due'), { target: { value: '14' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks/t1', expect.objectContaining({
      body: JSON.stringify({ revision: 2, title: 'Pay invoice', due: on(5), notes: '', showBefore: 'P2W' }),
    })));

    // A day of its own, for a one-off: it must come before the due date.
    fireEvent.click(await screen.findByText('Pay invoice'));
    expect((screen.getByLabelText('Show') as HTMLSelectElement).value).toBe('P2W');
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'date' } });
    fireEvent.change(screen.getByLabelText('Show from'), { target: { value: on(6) } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert').textContent).toBe('Show it from a day on or before it’s due.');
    fireEvent.change(screen.getByLabelText('Show from'), { target: { value: on(4) } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks/t1', expect.objectContaining({
      body: JSON.stringify({ revision: 3, title: 'Pay invoice', due: on(5), notes: '', showFrom: on(4), showBefore: null }),
    })));
  });

  it('never holds back a task set to always show', async () => {
    const fetch = mockApi([task({ id: 't1', title: 'Renew the radio licence', due: on(60) })]);
    render(<TasksView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Later · 1' }));
    fireEvent.click(screen.getByText('Renew the radio licence'));
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'always' } });
    expect(screen.getByText('Never waits in Later.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks/t1', expect.objectContaining({
      body: JSON.stringify({ revision: 1, title: 'Renew the radio licence', due: on(60), notes: '', showBefore: 'always' }),
    })));
    expect(within(await screen.findByRole('region', { name: 'Upcoming' })).getByText('Renew the radio licence')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Later' })).toBeNull();
  });

  it('adds a task with a lead time said in the title', async () => {
    const fetch = mockApi([]);
    render(<TasksView />);
    fireEvent.change(await screen.findByLabelText('New task'), { target: { value: `Boka bilbesiktningen ${on(30)} visa 2 veckor innan` } });
    expect(screen.getByRole('button', { name: /^Shows 2 weeks before, from “visa 2 veckor innan”/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ title: 'Boka bilbesiktningen', due: on(30), showBefore: 'P2W' }),
    })));
  });

  it('adds a task with a show-from date said in the title', async () => {
    const fetch = mockApi([]);
    render(<TasksView />);
    fireEvent.change(await screen.findByLabelText('New task'), { target: { value: `Betala elräkningen ${on(20)} visa från ${on(14)}` } });
    expect(screen.getByRole('button', { name: new RegExp(`^Shows on ${formatDay(on(14))}, from`) })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ title: 'Betala elräkningen', due: on(20), showFrom: on(14) }),
    })));
  });

  it('leaves Later out of the board’s To do until asked, but never what is under way', async () => {
    localStorage.setItem('canopy.tasks.layout', 'board');
    mockApi([
      task({ id: 't1', title: 'Book dentist', due: on(1) }),
      task({ id: 't2', title: 'Pay the electricity bill', due: on(20) }),
      task({ id: 't3', title: 'Plan the trip', due: on(30), status: 'in-process' }),
    ]);
    render(<TasksView />);
    await waitFor(() => expect(column('needs-action')).toEqual(['t1']));
    expect(column('in-process')).toEqual(['t3']);
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 later in To do' }));
    await waitFor(() => expect(column('needs-action')).toEqual(['t1', 't2']));
    fireEvent.click(screen.getByRole('button', { name: 'Hide later tasks in To do' }));
    await waitFor(() => expect(column('needs-action')).toEqual(['t1']));
  });
});
