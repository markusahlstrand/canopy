import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TasksView } from './tasks-view';
import { activityText } from './task-detail';
import { FileTasksPanel } from './file-tasks';
import { addDays, today } from './schedule-dates';
import { clearSchedule } from './schedule-store';
import type { Task, TaskActivity, TaskLink, TaskPerson } from './api';

afterEach(async () => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); await clearSchedule().catch(() => undefined); });

const task = (over: Partial<Task> & { id: string; title: string }): Task => ({
  notes: '', status: 'needs-action', due: null, assignee: null,
  createdAt: '2026-11-01T00:00:00Z', createdBy: 'me', updatedAt: '2026-11-01T00:00:00Z', updatedBy: 'me',
  completedAt: null, completedBy: null, recurrence: null, nextTaskId: null, listId: null, showFrom: null, showBefore: null,
  parentId: null, position: null, projectId: null, milestone: false, storeType: null, storeId: null, revision: 1, ...over,
});
const entry = (over: Partial<TaskActivity> & { id: string; taskId: string; kind: TaskActivity['kind'] }): TaskActivity => ({
  actor: 'p2', at: '2026-12-10T09:30:00Z', field: null, from: null, to: null, refId: null, linkKind: null, ref: null, title: null, body: null,
  readable: true, ...over,
});

const ME = 'me';
const edda: TaskPerson = { principal: 'p2', name: 'Edda', email: 'edda@example.com' };

/** One space, its tasks and steps, the log feed, and what each write is answered. */
function mockApi({ tasks, steps = [], feed = [], links = [], offlineDetail = false, detailActivity }: {
  tasks: Task[]; steps?: Task[]; feed?: TaskActivity[]; links?: TaskLink[]; offlineDetail?: boolean;
  /** What a read of the task says its log is, when not what the feed says. */
  detailActivity?: TaskActivity[];
}) {
  let rows = [...tasks, ...steps];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const path = url.split('?')[0]!;
    const body = init?.body ? JSON.parse(init.body as string) as Record<string, unknown> : {};
    if (path === '/api/people') return Response.json({ people: [edda] });
    if (path === '/api/task-activity') return Response.json({ entries: url.includes('after=') ? [] : feed, cursor: feed.at(-1)?.id ?? null, hasMore: false });
    if (path === '/api/search') return Response.json({ hits: [{ id: 'f1', name: 'Offert verkstad.pdf', via: 'name' }] });
    const detail = /^\/api\/tasks\/([^/]+)$/.exec(path);
    if (detail && method === 'GET') {
      if (offlineDetail) throw new TypeError('Failed to fetch');
      const id = decodeURIComponent(detail[1]!);
      return Response.json({ task: rows.find(t => t.id === id), steps: rows.filter(t => t.parentId === id), links, activity: (detailActivity ?? feed).filter(e => e.taskId === id), activityCursor: null, hasMoreActivity: false, canWrite: true });
    }
    if (detail && method === 'PATCH') {
      const id = decodeURIComponent(detail[1]!);
      rows = rows.map(t => (t.id === id ? { ...t, ...body, revision: t.revision + 1 } as Task : t));
      return Response.json({ ...rows.find(t => t.id === id), next: null, withdrawnTaskId: null });
    }
    if (/\/notes$/.test(path) && method === 'POST') {
      return Response.json(entry({ id: '01NOTE', taskId: path.split('/')[3]!, kind: 'note', actor: ME, body: body.body as string }));
    }
    if (/\/links$/.test(path) && method === 'POST') {
      return Response.json({ id: 'l1', taskId: path.split('/')[3]!, kind: 'file', ref: body.ref, title: 'Offert verkstad.pdf', readable: true, linkedBy: ME, linkedAt: '2026-12-14T10:00:00Z' });
    }
    if (path === '/api/tasks' && method === 'POST') {
      const created = task({ id: `s${rows.length + 1}`, title: body.title as string, parentId: (body.parentId as string) ?? null, due: (body.due as string) ?? null, position: 9 });
      rows = [...rows, created];
      return Response.json(created);
    }
    if (path === '/api/tasks') {
      const listed = rows.filter(t => t.parentId === null || t.due !== null || t.assignee !== null);
      return Response.json({ tasks: listed, steps: rows.filter(t => t.parentId !== null), canWrite: true, me: ME, lists: [] });
    }
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

const car = task({ id: 't1', title: 'Fix the car', revision: 3 });
const call = task({ id: 's1', title: 'Call the garage', parentId: 't1', position: 1, status: 'completed' });
const book = task({ id: 's2', title: 'Book a time', parentId: 't1', position: 2, due: addDays(today(), 2) });
const pay = task({ id: 's3', title: 'Pay the invoice', parentId: 't1', position: 3 });

describe('steps', () => {
  it('shows a task’s progress on its row, and a step with a date of its own under its date, saying whose step it is', async () => {
    mockApi({ tasks: [car], steps: [call, book, pay] });
    render(<TasksView />);
    expect(await screen.findByLabelText('1 of 3 steps done')).toBeTruthy();
    // Listed on its own under its date, saying whose step it is; the quiet ones live in the checklist only.
    const upcoming = await screen.findByRole('region', { name: 'Upcoming' });
    expect(within(upcoming).getByText('Book a time')).toBeTruthy();
    expect(within(upcoming).getByText('Fix the car')).toBeTruthy();
    expect(screen.queryByText('Pay the invoice')).toBeNull();
    expect(screen.queryByText('Call the garage')).toBeNull();
  });

  it('ticks, adds by quick add and offers to complete the task once every step is done — never doing it by itself', async () => {
    const fetch = mockApi({ tasks: [car], steps: [call, task({ ...pay, id: 's2', position: 2 })] });
    render(<TasksView />);
    fireEvent.click(await screen.findByText('Fix the car'));
    const steps = await screen.findByRole('region', { name: 'Steps' });
    expect(within(steps).getByText('1/2')).toBeTruthy();

    fireEvent.change(within(steps).getByLabelText('Add a step'), { target: { value: 'Pick up the car tomorrow' } });
    fireEvent.click(within(steps).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ title: 'Pick up the car', parentId: 't1', due: addDays(today(), 1) }),
    })));
    expect(await within(steps).findByText('Pick up the car')).toBeTruthy();

    const reads = () => fetch.mock.calls.filter(([url, init]) => url === '/api/tasks/t1' && (init?.method ?? 'GET') === 'GET').length;
    const before = reads();
    fireEvent.click(within(steps).getByRole('checkbox', { name: 'Mark step as done: Pay the invoice' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks/s2', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ revision: 1, status: 'completed' }) })));
    // Once the server has the tick, the task's log is read again: it now says so.
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    fireEvent.click(within(steps).getByRole('checkbox', { name: 'Mark step as done: Pick up the car' }));
    const offer = await within(steps).findByRole('status');
    expect(offer.textContent).toContain('Every step is done');
    // Offered, not done: the task has not been sent a status.
    expect(fetch.mock.calls.some(([url, init]) => url === '/api/tasks/t1' && init?.method === 'PATCH')).toBe(false);
    fireEvent.click(within(offer).getByRole('button', { name: 'Complete task' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks/t1', expect.objectContaining({
      method: 'PATCH', body: expect.stringContaining('"status":"completed"'),
    })));
  });

  it('reads only a date and a person in a step\'s quick add: every other word stays in its title', async () => {
    const fetch = mockApi({ tasks: [car], steps: [call] });
    render(<TasksView />);
    fireEvent.click(await screen.findByText('Fix the car'));
    const steps = await screen.findByRole('region', { name: 'Steps' });
    fireEvent.change(within(steps).getByLabelText('Add a step'), { target: { value: 'Drop it off tomorrow at 9 every week' } });
    fireEvent.click(within(steps).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ title: 'Drop it off at 9 every week', parentId: 't1', due: addDays(today(), 1) }),
    })));
  });

  it('takes a step listed on its own off the list as soon as its task is ticked off, before that is saved', async () => {
    const fetch = mockApi({ tasks: [car], steps: [call, book] });
    render(<TasksView />);
    const upcoming = await screen.findByRole('region', { name: 'Upcoming' });
    expect(await within(upcoming).findByText('Book a time')).toBeTruthy();
    const answer = fetch.getMockImplementation()!;
    // The tick is on its way and stays so.
    fetch.mockImplementation((url: string, init?: RequestInit) => (init?.method === 'PATCH' ? new Promise<Response>(() => {}) : answer(url, init)));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Mark as done: Fix the car' }));
    await waitFor(() => expect(screen.queryByText('Book a time')).toBeNull());
  });

  it('opens a step on its own and goes back to its task', async () => {
    mockApi({ tasks: [car], steps: [call, book] });
    render(<TasksView />);
    fireEvent.click(await screen.findByText('Book a time'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('region', { name: 'Steps' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Fix the car' }));
    expect(await screen.findByRole('region', { name: 'Steps' })).toBeTruthy();
  });
});

describe('the log and links', () => {
  const log = [
    entry({ id: '01A', taskId: 't1', kind: 'changed', field: 'status', from: 'needs-action', to: 'in-process' }),
    entry({ id: '01B', taskId: 't1', kind: 'note', body: 'Ringde verkstaden, återkommer fredag' }),
    entry({ id: '01C', taskId: 't1', kind: 'link-added', refId: 'l0', linkKind: 'file', ref: 'f0', title: 'Kvitto.pdf' }),
  ];

  it('reads who did what, adds a note and links a document from the task', async () => {
    const fetch = mockApi({ tasks: [car], feed: log, links: [{ id: 'l0', taskId: 't1', kind: 'file', ref: 'f0', title: 'Kvitto.pdf', readable: true, linkedBy: 'p2', linkedAt: '2026-12-10T09:30:00Z' }] });
    render(<TasksView />);
    fireEvent.click(await screen.findByText('Fix the car'));
    const activity = await screen.findByRole('region', { name: 'Activity' });
    expect(await within(activity).findByText('Ringde verkstaden, återkommer fredag')).toBeTruthy();
    expect(within(activity).getByText(/moved it to In progress/)).toBeTruthy();
    expect(within(activity).getAllByText('Edda').length).toBeGreaterThan(0);
    expect(within(activity).getByText(/created it/)).toBeTruthy();

    fireEvent.change(within(activity).getByLabelText('Add a note'), { target: { value: 'Bilen klar på måndag' } });
    fireEvent.click(within(activity).getByRole('button', { name: 'Add note' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks/t1/notes', expect.objectContaining({ method: 'POST', body: JSON.stringify({ body: 'Bilen klar på måndag' }) })));
    expect(await within(activity).findByText('Bilen klar på måndag')).toBeTruthy();

    const documents = screen.getByRole('region', { name: 'Linked documents' });
    expect(within(documents).getByRole('link', { name: 'Kvitto.pdf' }).getAttribute('href')).toContain('file=f0');
    fireEvent.click(within(documents).getByRole('button', { name: 'Link document' }));
    fireEvent.change(await screen.findByLabelText('Search documents'), { target: { value: 'offert' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Offert verkstad.pdf' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks/t1/links', expect.objectContaining({ method: 'POST', body: JSON.stringify({ kind: 'file', ref: 'f1' }) })));
  });

  it('shows an entry as the server says it now, over what this device kept of it', async () => {
    mockApi({
      tasks: [car], feed: [entry({ id: '01C', taskId: 't1', kind: 'link-added', refId: 'l0', linkKind: 'file', ref: 'f0', title: '', readable: false })],
      detailActivity: [entry({ id: '01C', taskId: 't1', kind: 'link-added', refId: 'l0', linkKind: 'file', ref: 'f0', title: 'Kvitto.pdf' })],
    });
    render(<TasksView />);
    fireEvent.click(await screen.findByText('Fix the car'));
    const activity = await screen.findByRole('region', { name: 'Activity' });
    expect(await within(activity).findByText(/linked “Kvitto.pdf”/)).toBeTruthy();
    expect(within(activity).queryByText(/linked a document/)).toBeNull();
  });

  it('reads a task’s log from this device when the server does not answer', async () => {
    mockApi({ tasks: [car], feed: log, offlineDetail: true });
    render(<TasksView />);
    // The list read catches up with the space's logs.
    fireEvent.click(await screen.findByText('Fix the car'));
    const activity = await screen.findByRole('region', { name: 'Activity' });
    expect(await within(activity).findByText('Ringde verkstaden, återkommer fredag')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Linked documents' })).getByRole('link', { name: 'Kvitto.pdf' })).toBeTruthy();
  });

  it('says a document the reader may not open is there, without naming it', () => {
    expect(activityText(entry({ id: '1', taskId: 't', kind: 'link-added', readable: false, title: '' }), [edda], ME, [])).toBe('linked a document');
    expect(activityText(entry({ id: '2', taskId: 't', kind: 'changed', field: 'assignee', to: ME }), [edda], ME, [])).toBe('assigned it to you');
    expect(activityText(entry({ id: '3', taskId: 't', kind: 'changed', field: 'show', to: 'P2W' }), [], ME, [])).toBe('made it show 2 weeks before it’s due');
    expect(activityText(entry({ id: '4', taskId: 't', kind: 'changed', field: 'status', from: 'completed', to: 'needs-action' }), [], ME, [])).toBe('opened it again (To do)');
    expect(activityText(entry({ id: '5', taskId: 't', kind: 'step-done', title: 'Measure' }), [], ME, [])).toBe('ticked off “Measure”');
    expect(activityText(entry({ id: '6', taskId: 't', kind: 'changed', field: 'repeat', to: 'monthly/1' }), [], ME, [])).toBe('made it repeat monthly');
  });

  it('lists a document’s tasks in its details and links it to one more from there', async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/files/f1/tasks') return Response.json({ tasks: [{ ...car, linkId: 'l9' }], canWrite: true });
      if (url.startsWith('/api/tasks?')) return Response.json({ tasks: [car, task({ id: 't2', title: 'Insurance claim' })], steps: [], canWrite: true, me: ME, lists: [] });
      if (url === '/api/tasks/t2/links' && init?.method === 'POST') return Response.json({ id: 'l10' });
      return Response.json({ entries: [], cursor: null, hasMore: false });
    });
    vi.stubGlobal('fetch', fetch);
    render(<FileTasksPanel fileId="f1" />);
    const panel = await screen.findByRole('region', { name: 'Tasks' });
    expect(await within(panel).findByText('Fix the car')).toBeTruthy();
    fireEvent.click(within(panel).getByRole('button', { name: 'Link to task' }));
    // A task it is linked to already is not offered again.
    fireEvent.click(await screen.findByRole('button', { name: 'Insurance claim' }));
    expect(screen.queryByRole('button', { name: /^Fix the car/ })).toBeNull();
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tasks/t2/links', expect.objectContaining({ method: 'POST', body: JSON.stringify({ kind: 'file', ref: 'f1' }) })));
  });
});
