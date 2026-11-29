import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TasksView } from './tasks-view';
import { today } from './schedule-dates';
import { SaveFailures } from './save-status';
import type { Task } from './api';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const task = (over: Partial<Task> & { id: string; title: string }): Task => ({
  notes: '', status: 'needs-action', due: null,
  createdAt: '2026-11-01T00:00:00Z', createdBy: 'p1', updatedAt: '2026-11-01T00:00:00Z', updatedBy: 'p1',
  completedAt: null, completedBy: null, recurrence: null, nextTaskId: null, revision: 1, ...over,
});

function mockApi(tasks: Task[], { canWrite = true, conflict = false } = {}) {
  let current = tasks;
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (method === 'PATCH') {
      if (conflict) return new Response(JSON.stringify({ detail: 'changed' }), { status: 409 });
      const id = decodeURIComponent(url.split('/').at(-1)!);
      const body = JSON.parse(init!.body as string) as Partial<Task> & { revision: number };
      current = current.map(t => (t.id === id ? { ...t, ...body, revision: t.revision + 1 } : t));
      return new Response(JSON.stringify(current.find(t => t.id === id)));
    }
    if (method === 'POST') {
      const body = JSON.parse(init!.body as string) as { title: string; due: string | null };
      const created = task({ id: `t${current.length + 1}`, title: body.title, due: body.due });
      current = [...current, created];
      return new Response(JSON.stringify(created));
    }
    return new Response(JSON.stringify({ tasks: current, canWrite }));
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
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => new Response(JSON.stringify(
      init?.method === 'PATCH' ? answers.shift() : { tasks: [rent], canWrite: true }))));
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
      if (!init?.method || init.method === 'GET') return Promise.resolve(new Response(JSON.stringify({ tasks: [task({ id: 't1', title: 'Water plants', revision: 7 })], canWrite: true })));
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
});
