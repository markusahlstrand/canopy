import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SourceSettings, sourceSyncNote } from './source-settings';
import { DriveScreen } from './drive';
import { FileAutomation } from './file-automation';
import { watchDriveChanges } from './live-updates';
vi.mock('./live-updates', () => ({ watchDriveChanges: vi.fn(() => () => {}) }));
afterEach(() => { cleanup(); vi.mocked(watchDriveChanges).mockClear(); vi.unstubAllGlobals(); });

const source = { provider: 'canopy.a3doc', connectionId: 'c1', account: 'ACME', user: 'ana', folder: 'Facturas', canUpload: true, boundAt: '2026-10-31T09:00:00.000Z' };
const signIn = { reason: 'mfa', since: '2026-12-16T10:00:00.000Z' };

it('says the source needs a person, and starts no sync that could only fail', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ source, signIn, report: null, binding: { status: 'active', lastSyncedAt: '2026-12-15T10:00:00.000Z', lastError: { at: signIn.since, message: 'a3doc wants MFA' } } })));
  render(<SourceSettings disabled={false} onChanged={() => {}} />);
  expect((await screen.findByRole('alert')).textContent).toContain('a3doc now asks for a code when this user signs in.');
  expect((screen.getByRole('button', { name: 'Sync now' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByText(/a3doc wants MFA/)).toBeNull();
  expect(screen.getByRole('button', { name: 'Sign in again' })).toBeTruthy();
});

it('puts the needed sign-in before any other sync note', () => {
  const status = { source, signIn: { reason: 'expired' as const, since: signIn.since }, report: null, binding: { status: 'active', lastSyncedAt: null, lastError: { at: signIn.since, message: 'anything' } } };
  expect(sourceSyncNote(status)).toMatchObject({ failed: true, text: expect.stringContaining('The a3doc sign-in has ended.') });
  expect(sourceSyncNote(status)!.text).not.toContain('wait');
  expect(sourceSyncNote({ ...status, waiting: 3 })!.text).toContain('3 files wait to be sent, and go by themselves after a sign-in.');
});

it.each([[true, 'Sign in again'], [false, null]])('says so in the space itself (manager: %s)', async (canManage, button) => {
  const fetcher = vi.fn(async (url: string) => Response.json(url === '/api/source' ? { source, signIn } : url.endsWith('/access') ? { canManage } : []));
  vi.stubGlobal('fetch', fetcher);
  render(<DriveScreen onError={() => {}} auth={{ user: {} }} onSignIn={() => {}} onSignOut={() => {}} />);
  const alert = await screen.findByText(/a3doc now asks for a code/);
  if (button) await screen.findByRole('button', { name: button });
  else expect(alert.textContent).toContain('Ask someone who manages this space');
  // No folder check either: it could only fail the same way.
  expect(fetcher.mock.calls.some(([url]) => url.endsWith('/refresh'))).toBe(false);
});

it('updates sign-in and folder checks on manual and live refreshes', async () => {
  let needsSignIn = false;
  let delayed: Promise<Response> | undefined;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/source') {
      if (delayed) {
        const answer = delayed;
        delayed = undefined;
        return answer;
      }
      return Response.json({ source, signIn: needsSignIn ? signIn : null });
    }
    if (url.endsWith('/refresh')) return Response.json({ refresh: { state: 'unchecked' } });
    return Response.json(url.endsWith('/access') ? { canManage: true } : []);
  }));
  render(<DriveScreen onError={() => {}} auth={{ user: {}, principal: 'owner' }} onSignIn={() => {}} onSignOut={() => {}} />);
  const check = { name: /Check this folder in a3doc/ };
  await screen.findByRole('button', check);

  needsSignIn = true;
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await screen.findByText(/a3doc now asks for a code/);
  expect(screen.queryByRole('button', check)).toBeNull();

  let finishOldRead!: (answer: Response) => void;
  delayed = new Promise(resolve => { finishOldRead = resolve; });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  needsSignIn = false;
  const [notify] = vi.mocked(watchDriveChanges).mock.calls[0]!;
  await act(async () => { notify(); });
  await screen.findByRole('button', check);
  await act(async () => { finishOldRead(Response.json({ source, signIn })); });
  expect(screen.queryByText(/a3doc now asks for a code/)).toBeNull();
  expect(screen.getByRole('button', check)).toBeTruthy();
});

it('keeps refreshing the listing while a live source status read is still pending', async () => {
  let stallSource = false;
  let listings = 0;
  let finishStatus!: (answer: Response) => void;
  const stalled = new Promise<Response>(resolve => { finishStatus = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/source') return stallSource ? stalled : Response.json({ source: null });
    if (url.startsWith('/api/folders/root/files')) listings++;
    return Response.json([]);
  }));
  render(<DriveScreen onError={() => {}} auth={{ user: {}, principal: 'owner' }} onSignIn={() => {}} onSignOut={() => {}} />);
  await waitFor(() => expect(listings).toBeGreaterThan(0));
  const before = listings;
  const [notify] = vi.mocked(watchDriveChanges).mock.calls[0]!;
  stallSource = true;
  try {
    await act(async () => { notify(); });
    await waitFor(() => expect(listings).toBe(before + 1));
    await act(async () => { notify(); });
    await waitFor(() => expect(listings).toBe(before + 2));
  } finally {
    await act(async () => { finishStatus(Response.json({ source: null })); });
  }
});

it('shows a file held by the sign-in as waiting, with nothing to press, and a failed one with Retry', () => {
  const details = { fileId: 'f', description: '', labels: [], revision: 0, canWrite: true, send: { state: 'waiting' as const, error: 'a3doc requires this user to confirm sign-in with MFA.', failedAt: signIn.since, attempts: 0, provider: 'canopy.a3doc' } };
  const { rerender } = render(<FileAutomation details={details} onChanged={() => {}} />);
  expect(screen.getByRole('status').textContent).toContain('Waiting for sign-in');
  expect(screen.getByRole('status').textContent).toContain('goes to a3doc by itself after that');
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  rerender(<FileAutomation details={{ ...details, send: { ...details.send, state: 'failed' } }} onChanged={() => {}} />);
  expect(screen.getByRole('alert').textContent).toContain('The last send to a3doc failed');
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
});
