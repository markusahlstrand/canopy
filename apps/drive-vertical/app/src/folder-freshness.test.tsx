import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { checkedAgo, DEFAULT_RECHECK_WINDOW_MS, FolderFreshness, freshnessText, useFolderFreshness } from './folder-freshness';
import type { FolderRefresh, FolderRefreshAnswer } from './api';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const NOW = Date.parse('2026-11-21T10:00:00.000Z');
const state = (s: FolderRefresh['state'], extra: Partial<FolderRefresh> = {}): FolderRefresh =>
  ({ folderId: 'f1', path: 'Recibidas', state: s, checkedAt: null, error: null, changes: 0, ...extra });

function Harness({ folderId = 'f1', enabled = true, onChecked }: { folderId?: string; enabled?: boolean; onChecked: () => void }) {
  const f = useFolderFreshness(folderId, enabled, onChecked);
  return <FolderFreshness refresh={f.refresh} asking={f.asking} stalled={f.stalled} label="a3doc" onCheck={f.check} />;
}

/** The worker's answers, in order; the last repeats. */
function answers(...list: FolderRefreshAnswer[]) {
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(list.length > 1 ? list.shift() : list[0]));
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}
const bodies = (fetcher: ReturnType<typeof answers>) => fetcher.mock.calls.map(([url, init]) => [String(url).replace(/^.*\/api/, ''), JSON.parse(String(init?.body))]);

it('words the folder\'s state, and how long ago it was checked', () => {
  expect(checkedAgo('2026-11-21T09:59:30.000Z', NOW)).toBe('just now');
  expect(checkedAgo('2026-11-21T09:56:00.000Z', NOW)).toBe('4 min ago');
  // Same day and another day in LOCAL time, whatever zone the tests run in.
  const localNoon = new Date(2026, 10, 21, 12, 0).getTime();
  expect(checkedAgo(new Date(2026, 10, 21, 9, 0).toISOString(), localNoon)).toMatch(/^at /);
  expect(checkedAgo(new Date(2026, 10, 19, 9, 0).toISOString(), localNoon)).toMatch(/^on .* at /);
  expect(freshnessText(state('checking'), 'a3doc', NOW)).toBe('Checking a3doc for changes…');
  expect(freshnessText(state('checked', { checkedAt: '2026-11-21T09:59:50.000Z' }), 'a3doc', NOW)).toBe('Checked just now.');
  expect(freshnessText(state('checked', { checkedAt: '2026-11-21T09:59:50.000Z', notice: '1 item was refused.' }), 'a3doc', NOW))
    .toBe('Checked just now. 1 item was refused.');
  expect(freshnessText(state('failed', { checkedAt: '2026-11-21T09:59:50.000Z', error: 'a3doc wants MFA' }), 'a3doc', NOW))
    .toBe("Couldn't check a3doc (just now): a3doc wants MFA. Showing what's already here.");
  expect(freshnessText(state('unchecked'), 'a3doc', NOW)).toBe('Not checked against a3doc yet.');
  expect(freshnessText(state('unchecked', { notice: '1 item was refused.' }), 'a3doc', NOW))
    .toBe('Not checked against a3doc yet. 1 item was refused.');
  expect(freshnessText(state('failed', { error: 'source down', notice: '1 item was refused.' }), 'a3doc', NOW))
    .toBe("Couldn't check a3doc: source down. Showing what's already here. 1 item was refused.");
  expect(freshnessText(null, 'a3doc', NOW)).toBeNull();
});

it('asks once when a folder opens, and again for the folder opened next', async () => {
  const fetcher = answers({ refresh: state('checked', { checkedAt: new Date().toISOString() }) });
  const onChecked = vi.fn();
  const view = render(<Harness onChecked={onChecked} />);
  await screen.findByText('Checked just now.');
  view.rerender(<Harness folderId="f2" onChecked={onChecked} />);
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  expect(bodies(fetcher)).toEqual([['/source/folders/f1/refresh', { force: false }], ['/source/folders/f2/refresh', { force: false }]]);
  // Nothing changed in either: the listing is not read again.
  expect(onChecked).not.toHaveBeenCalled();
});

it('shows "Checking…" while a check runs elsewhere, asks again, and re-reads the folder when it ends', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const fetcher = answers({ refresh: state('checking'), retryAfterMs: 5_000 }, { refresh: state('checked', { checkedAt: new Date().toISOString(), changes: 2 }) });
  const onChecked = vi.fn();
  render(<Harness onChecked={onChecked} />);
  await screen.findByText('Checking a3doc for changes…');
  expect((screen.getByRole('button', { name: 'Check this folder in a3doc now' }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  await screen.findByText('Checked just now.');
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(onChecked).toHaveBeenCalledTimes(1);
});

it('checks on demand with the refresh button, and shows a failure quietly', async () => {
  const fetcher = answers(
    { refresh: state('checked', { checkedAt: new Date(Date.now() - 5 * 60_000).toISOString() }) },
    { refresh: state('failed', { checkedAt: new Date().toISOString(), error: 'a3doc wants MFA' }) },
  );
  render(<Harness onChecked={() => {}} />);
  await screen.findByText('Checked 5 min ago.');
  fireEvent.click(screen.getByRole('button', { name: 'Check this folder in a3doc now' }));
  await screen.findByText(/Couldn't check a3doc \(just now\): a3doc wants MFA/);
  expect(bodies(fetcher)[1]).toEqual(['/source/folders/f1/refresh', { force: true }]);
  // It is a status line, not an alert: the listing stays usable.
  expect(screen.queryByRole('alert')).toBeNull();
});

it('asks nothing for a folder that is not a source\'s, and says nothing when the worker cannot be reached', async () => {
  const fetcher = vi.fn(async () => { throw new TypeError('offline'); });
  vi.stubGlobal('fetch', fetcher);
  const view = render(<Harness enabled={false} onChecked={() => {}} />);
  expect(fetcher).not.toHaveBeenCalled();
  view.rerender(<Harness onChecked={() => {}} />);
  await waitFor(() => expect(fetcher).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByTestId('folder-freshness')).toBeNull());
});

it('keeps asking for the window the server names, then stops spinning and lets the person ask again', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const fetcher = answers({ refresh: state('checking'), retryAfterMs: 5_000, recheckWindowMs: 20_000 });
  render(<Harness onChecked={() => {}} />);
  await screen.findByText('Checking a3doc for changes…');
  const button = () => screen.getByRole('button', { name: 'Check this folder in a3doc now' }) as HTMLButtonElement;
  expect(button().disabled).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  // Asked at 0, 5, 10, 15 and 20 seconds; the next would land past the window.
  await screen.findByText('No answer from a3doc yet. Check now to ask again.');
  expect(fetcher).toHaveBeenCalledTimes(5);
  expect(button().disabled).toBe(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(fetcher).toHaveBeenCalledTimes(5);
  // Asking again is a forced check, and the page waits a whole window again.
  fireEvent.click(button());
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(6));
  expect(bodies(fetcher)[5]).toEqual(['/source/folders/f1/refresh', { force: true }]);
  await screen.findByText('Checking a3doc for changes…');
});

it('waits longer by default than the server keeps a taken request checking', () => {
  // TAKEN_RETRY_MS in @canopy/scope-drive is three minutes; the server's own window says so too.
  expect(DEFAULT_RECHECK_WINDOW_MS).toBeGreaterThan(3 * 60_000);
});

it('keeps the line and its button for a folder that has never been checked', async () => {
  answers({ refresh: state('unchecked') });
  render(<Harness onChecked={() => {}} />);
  await screen.findByText('Not checked against a3doc yet.');
  expect((screen.getByRole('button', { name: 'Check this folder in a3doc now' }) as HTMLButtonElement).disabled).toBe(false);
});

it('allows a long refusal notice to wrap while keeping the check button available', () => {
  const notice = `1 item was not updated. ${'LongFilename'.repeat(12)}.pdf: another file in Canopy has this name.`;
  const onCheck = vi.fn();
  render(<FolderFreshness refresh={state('unchecked', { notice })} asking={false} label="a3doc" onCheck={onCheck} />);

  const status = screen.getByText(`Not checked against a3doc yet. ${notice}`);
  expect(status.classList.contains('truncate')).toBe(false);
  expect(status.classList.contains('[overflow-wrap:anywhere]')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Check this folder in a3doc now' }));
  expect(onCheck).toHaveBeenCalledOnce();
});

it('tries a failed recheck again while "Checking…", and stops spinning when the window is up', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let calls = 0;
  const fetcher = vi.fn(async () => {
    calls++;
    if (calls === 1) return Response.json({ refresh: state('checking'), retryAfterMs: 5_000, recheckWindowMs: 15_000 });
    throw new TypeError('offline');
  });
  vi.stubGlobal('fetch', fetcher);
  render(<Harness onChecked={() => {}} />);
  await screen.findByText('Checking a3doc for changes…');
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  // Asked at 0; failed at 5 and 10, each tried again; at 15 the window is up.
  await screen.findByText('No answer from a3doc yet. Check now to ask again.');
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect((screen.getByRole('button', { name: 'Check this folder in a3doc now' }) as HTMLButtonElement).disabled).toBe(false);
});

it('allows one check at a time, and never lets an older answer replace a newer one', async () => {
  const resolvers: ((r: Response) => void)[] = [];
  const fetcher = vi.fn(() => new Promise<Response>(resolve => resolvers.push(resolve)));
  vi.stubGlobal('fetch', fetcher);
  const old = new Date(Date.now() - 5 * 60_000).toISOString();
  render(<Harness onChecked={() => {}} />);
  await waitFor(() => expect(resolvers).toHaveLength(1));
  resolvers[0]!(Response.json({ refresh: state('checked', { checkedAt: old }) }));
  await screen.findByText('Checked 5 min ago.');
  const button = () => screen.getByRole('button', { name: 'Check this folder in a3doc now' }) as HTMLButtonElement;
  fireEvent.click(button());
  // While that check is asked, the button cannot start another.
  await waitFor(() => expect(button().disabled).toBe(true));
  fireEvent.click(button());
  expect(fetcher).toHaveBeenCalledTimes(2);
  resolvers[1]!(Response.json({ refresh: state('checked', { checkedAt: new Date().toISOString() }) }));
  await screen.findByText('Checked just now.');
  expect(button().disabled).toBe(false);
});
