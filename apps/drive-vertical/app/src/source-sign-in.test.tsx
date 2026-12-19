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
const ADDRESS = 'https://a3doc.wolterskluwer.es/mfa/success?mfaCompletionId=done-123456';

/** A space whose a3doc login needs a code; each PUT is answered in turn. */
function platform(answers: (() => Response)[]) {
  let needs = true;
  const puts: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/source/status')) return Response.json({ source, signIn: needs ? signIn : null, report: null, binding: { status: 'active', lastSyncedAt: '2026-12-15T10:00:00.000Z', lastError: needs ? { at: '2026-12-16T10:00:00.000Z', message: 'a3doc wants MFA' } : null } });
    if (init?.method === 'PUT') {
      puts.push(JSON.parse(init.body as string) as Record<string, unknown>);
      const answer = answers.shift()!();
      if (answer.status === 200) needs = false;
      return answer;
    }
    return new Response(null, { status: 404 });
  }));
  return puts;
}
const wantsCode = (n: number) => () => Response.json({ mfa: { url: `https://mfa.example/${n}`, attempt: `attempt-${n}` } }, { status: 202 });

it('signs in again through a3doc\'s code page, from the alert to a working source', async () => {
  const puts = platform([wantsCode(1), () => Response.json(source)]), changed = vi.fn();
  render(<SourceSettings disabled={false} onChanged={changed} />);
  expect((await screen.findByRole('alert')).textContent).toContain('a3doc now asks for a code when this user signs in.');
  expect((screen.getByRole('button', { name: 'Sync now' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByText(/a3doc wants MFA/)).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
  expect((screen.getByLabelText('User') as HTMLInputElement).value).toBe('ana');
  expect((screen.getByLabelText('a3doc folder') as HTMLInputElement).value).toBe('Facturas');
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

  const link = await screen.findByRole('link', { name: /Open a3doc/ });
  expect(link.getAttribute('href')).toBe('https://mfa.example/1');
  // With an opener, a3doc's last page closes itself before its address can be copied.
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toContain('noopener');
  expect(changed).not.toHaveBeenCalled();
  const finish = screen.getByRole('button', { name: 'Finish signing in' }) as HTMLButtonElement;
  expect(finish.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText(/last page/), { target: { value: ` ${ADDRESS} ` } });
  fireEvent.click(finish);

  await waitFor(() => expect(changed).toHaveBeenCalledOnce());
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByLabelText(/last page/)).toBeNull();
  expect(puts).toEqual([
    { companyCode: 'ACME', user: 'ana', password: 'pw', folder: 'Facturas' },
    { companyCode: 'ACME', user: 'ana', password: 'pw', folder: 'Facturas', mfaAddress: ADDRESS, attempt: 'attempt-1' },
  ]);
});

it('keeps the step when the address is refused, and starts again with a new page', async () => {
  const puts = platform([wantsCode(1), () => Response.json({ detail: 'a3doc did not confirm the code.' }, { status: 422 }), wantsCode(2)]);
  render(<SourceSettings disabled={false} onChanged={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Sign in again' }));
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  fireEvent.change(await screen.findByLabelText(/last page/), { target: { value: ADDRESS } });
  fireEvent.keyDown(screen.getByLabelText(/last page/), { key: 'Enter' });
  expect((await screen.findByRole('alert')).textContent).toContain('did not confirm the code');
  fireEvent.click(screen.getByRole('button', { name: 'Start again' }));
  await waitFor(() => expect(screen.getByRole('link', { name: /Open a3doc/ }).getAttribute('href')).toBe('https://mfa.example/2'));
  expect((screen.getByLabelText(/last page/) as HTMLInputElement).value).toBe('');
  expect(puts[2]).not.toHaveProperty('mfaAddress');
});

it('starts on the form when someone came to sign in, once', async () => {
  platform([]);
  render(<SourceSettings startSignIn disabled={false} onChanged={() => {}} />);
  expect((await screen.findByLabelText('Company code') as HTMLInputElement).value).toBe('ACME');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await screen.findByRole('button', { name: 'Sign in again' });
  expect(screen.queryByLabelText('Company code')).toBeNull();
});

it('lets someone correct the password when restarting a3doc sign-in is refused', async () => {
  const puts = platform([wantsCode(1), () => Response.json({ detail: 'a3doc refused the login.' }, { status: 422 }), wantsCode(2)]);
  render(<SourceSettings startSignIn disabled={false} onChanged={() => {}} />);
  fireEvent.change(await screen.findByLabelText('Password'), { target: { value: 'old password' } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Start again' }));
  await screen.findByText(/a3doc refused the login/);
  expect(screen.queryByLabelText(/last page/)).toBeNull();
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'corrected password' } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  expect((await screen.findByRole('link', { name: /Open a3doc/ })).getAttribute('href')).toBe('https://mfa.example/2');
  expect(puts[2]).toMatchObject({ password: 'corrected password' });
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
