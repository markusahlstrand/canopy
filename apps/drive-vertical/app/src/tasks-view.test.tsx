import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TasksView } from './tasks-view';
import { today } from './schedule-dates';
import { SaveFailures } from './save-status';
import type { AllTasks, Site, Task, TaskPerson } from './api';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

const task = (over: Partial<Task> & { id: string; title: string }): Task => ({
  notes: '', status: 'needs-action', due: null, assignee: null,
  createdAt: '2026-11-01T00:00:00Z', createdBy: 'p1', updatedAt: '2026-11-01T00:00:00Z', updatedBy: 'p1',
  completedAt: null, completedBy: null, recurrence: null, nextTaskId: null, revision: 1, ...over,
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
    fireEvent.change(screen.getByLabelText('Due date'), { target: { value: '2026-12-20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ title: 'Renew passport', due: '2026-12-20' }),
    })));
    expect(await screen.findByText('Renew passport')).toBeTruthy();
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

  it('shows the next one when a repeating task is ticked off, and takes it away when unticked', async () => {
    const recurrence = { frequency: 'monthly' as const, interval: 1 };
    const rent = task({ id: 't1', title: 'Pay rent', due: '2026-12-01', recurrence });
    const next = task({ id: 't2', title: 'Pay rent', due: '2027-01-01', recurrence });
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
    await waitFor(() => expect(screen.getAllByRole('checkbox', { name: /Pay rent/ })).toHaveLength(2));
    expect(screen.getByRole('checkbox', { name: 'Mark as done: Pay rent' })).toBeTruthy();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Mark as not done: Pay rent' }));
    await waitFor(() => expect(screen.getAllByRole('checkbox', { name: /Pay rent/ })).toHaveLength(1));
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
        { slug: 'home', name: 'Home', current: true, me: 'me-home', canWrite: true, people: [{ principal: 'me-home', name: 'Markus', email: null }],
          tasks: [task({ id: 'h1', title: 'Pay rent', assignee: 'me-home' })] },
        { slug: 'work', name: 'Work', current: false, color: '#16a34a', me: 'me-work', canWrite: true, people: [{ principal: 'me-work', name: 'Markus', email: null }, klara],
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
