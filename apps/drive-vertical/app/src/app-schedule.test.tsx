import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { openDB } from 'idb';
import App from './App';
import { resetWrites } from './pending-writes';
import { openSchedule, savedSchedules, scheduleStored } from './schedule-store';
import { clearMirror } from './scope-mirror';

// The boot is what is under test; the drive it ends in is not.
vi.mock('./drive', () => ({ DriveScreen: () => <p>the drive</p> }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const task = {
  id: 't1', title: 'Pay rent', notes: '', status: 'needs-action', due: null, assignee: null, recurrence: null, nextTaskId: null,
  createdAt: '2026-11-01T00:00:00Z', createdBy: 'p1', updatedAt: '2026-11-01T00:00:00Z', updatedBy: 'p1', completedAt: null, completedBy: null, revision: 1,
};

/** Sign in as Anna, let the read-ahead answer, then drop what is in memory as a reload would. */
async function bootAndReload() {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(
    url === '/api/me' ? { principal: 'p-anna', user: { email: 'anna@example.com' } }
      : url.startsWith('/api/tasks') ? { tasks: [task], canWrite: true, me: 'p-anna' }
        : url.startsWith('/api/calendar') ? { events: [], tasks: [], canWrite: true, me: 'p-anna' }
          : { people: [] },
  ))));
  render(<App />);
  expect(await screen.findByText('the drive')).toBeTruthy();
  await waitFor(() => expect(savedSchedules().spaces.get('p-anna')?.tasks).toHaveLength(1));
  await scheduleStored();
  cleanup();
  resetWrites();
  await openSchedule(null);
}

it('stores tasks and events although the file mirror cannot be opened', async () => {
  // A mirror left by a newer build: opening it at this build's version is refused.
  (await openDB('canopy.scope-mirror', 99)).close();
  await bootAndReload();
  expect(savedSchedules().spaces.get('p-anna')?.tasks?.map(t => t.title)).toEqual(['Pay rent']);
});

it('draws, reads and stores nothing for a session signed out of while it started', async () => {
  let me = (_: Response) => {};
  const fetch = vi.fn((_url: string) => new Promise<Response>(resolve => { me = resolve; }));
  vi.stubGlobal('fetch', fetch);
  render(<App />);
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  // What a sign-out in another tab does here, while the page is still asking who it is.
  await clearMirror().catch(() => {});
  expect(await screen.findByText('Sign in to this space')).toBeTruthy();
  // Then the answer arrives, and the rest of the start runs out.
  await act(async () => {
    me(new Response(JSON.stringify({ principal: 'p-anna', user: { email: 'anna@example.com' } })));
    await new Promise(resolve => setTimeout(resolve, 100));
  });
  expect(screen.getByText('Sign in to this space')).toBeTruthy();
  expect(screen.queryByText('the drive')).toBeNull();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/me']);
  await openSchedule(null);
  expect(savedSchedules().spaces.size).toBe(0);
});
