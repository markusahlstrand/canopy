// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { tasks } from './tasks/model';
import { Space, reads } from './data';
import { ShellModel } from './elements/shell-model';

afterEach(() => vi.unstubAllGlobals());

it('closes the mobile menu explicitly and toggles its expanded state', () => {
  const shell = new ShellModel();
  expect(shell.expanded).toBe(false);
  shell.toggle();
  expect(shell.expanded).toBe(true);
  shell.collapse();
  expect(shell.expanded).toBe(false);
});

it('serializes refreshes, discards pre-save answers and forgets refused data', async () => {
  const batches: ((title: string | null) => void)[] = [];
  const have: (string | undefined)[] = [];
  const row = (title: string) => ({ id: '1', title, status: 'needs-action', revision: 1, parentId: null });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/tasks/1')) return Response.json({ ...row('Saved'), next: null, withdrawnTaskId: null });
      const { reads } = JSON.parse(String(init.body)) as { reads: { id: string; operation: string; have?: string }[] };
      have.push(reads.find((r) => r.operation === 'drive/list-tasks')?.have);
      return new Promise<Response>((resolve) =>
        batches.push((title) =>
          resolve(
            Response.json({
              answers: reads.map(({ operation, id }) =>
                title === null
                  ? { id, problem: { status: 403 } }
                  : {
                      id,
                      token: title,
                      result:
                        operation === 'drive/calendar'
                          ? { events: [{ title }] }
                          : { tasks: [row(title)], steps: [], canWrite: true },
                    },
              ),
            }),
          ),
        ),
      );
    }),
  );
  const space = new Space({ name: 'Home', slug: 'home', current: true });
  try {
    const s = tasks(space);
    const stop = s.start();
    let empty = false;
    const stopAgenda = space.watch(reads.calendar({ from: '2026-06-16', to: '2026-06-17' }), (r) => {
      empty = !r.data && !!r.error;
    });
    await vi.waitFor(() => expect(batches).toHaveLength(1));
    batches[0]!('Before');
    await vi.waitFor(() => expect(s.writable).toBe(true));
    space.refresh();
    space.refresh();
    await vi.waitFor(() => expect(batches).toHaveLength(2));
    s.edit(s.rows[0]!, { title: 'Saved' });
    expect(s.rows[0]?.title).toBe('Saved');
    await vi.waitFor(() => expect(s.pending.size).toBe(0));
    expect(batches).toHaveLength(2);
    batches[1]!('Stale');
    await vi.waitFor(() => expect(batches).toHaveLength(3));
    expect(s.rows.map((t) => t.title)).toEqual(['Saved']);
    expect(have).toEqual([undefined, 'Before', undefined]);
    batches[2]!(null);
    await vi.waitFor(() => expect(s.error).toBe('Access refused'));
    expect(s.rows).toEqual([]);
    expect(empty).toBe(true);
    stop();
    stopAgenda();
    expect(s.writable).toBe(false);
  } finally {
    space.close();
  }
});

it('scopes the optional signal socket by URL because it cannot send x-site', async () => {
  const urls: string[] = [];
  vi.stubGlobal('location', { href: 'https://example.test/v2' });
  vi.stubGlobal(
    'WebSocket',
    class {
      constructor(url: string) {
        urls.push(url);
      }
      close() {}
    },
  );
  vi.stubGlobal('fetch', async () =>
    Response.json({
      answers: [
        { id: '0', result: { tasks: [], steps: [] } },
        { id: '1', result: { events: [] } },
      ],
    }),
  );
  const space = new Space({ name: 'Studio', slug: 'a&b', current: false });
  try {
    const stop = tasks(space).start();
    await vi.waitFor(() => expect(urls).toEqual(['wss://example.test/api/reads?site=a%26b']));
    stop();
  } finally {
    space.close();
  }
});

it('ignores a late response after leaving a section and stops refreshing that read', async () => {
  let answer!: (response: Response) => void;
  const fetch = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        answer = resolve;
      }),
  );
  vi.stubGlobal('fetch', fetch);
  const space = new Space({ name: 'Studio', slug: 'studio', current: true });
  const land = vi.fn();
  try {
    const stop = space.watch(reads.listTasks({}), land);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    stop();
    space.refresh();
    answer(Response.json({ answers: [{ id: '0', result: { tasks: [] } }] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(land).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
  } finally {
    space.close();
  }
});
