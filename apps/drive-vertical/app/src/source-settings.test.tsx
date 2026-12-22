import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { fullReadSummary, SourceSettings, sourceSyncNote } from './source-settings';
import type { SourceStatus } from './api';
import { actionsFor } from './file-table';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const connected = { provider: 'canopy.a3doc', connectionId: 'c1', account: 'ACME', folder: 'Facturas', canUpload: false, boundAt: '2026-10-31T09:00:00.000Z' };

function platform(start: typeof connected | null = connected) {
  let source = start;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/source/status')) return Response.json({ source, binding: source && { status: 'active', lastSyncedAt: null, lastError: { at: '2026-10-31T09:05:00.000Z', message: 'a3doc did not answer' } } });
    if (init?.method === 'DELETE') { source = null; return new Response(null, { status: 204 }); }
    return new Response(null, { status: 404 });
  }));
}
/** Where a press of this leads, since the page itself goes there. */
async function leadsTo(name: string) {
  const assign = vi.fn();
  vi.stubGlobal('location', { ...window.location, assign });
  fireEvent.click(await screen.findByRole('button', { name }));
  return assign.mock.calls[0]?.[0] as string | undefined;
}

it('shows what the space mirrors and how it syncs, and disconnects it', async () => {
  const changed = vi.fn();
  platform();
  render(<SourceSettings disabled={false} onChanged={changed} />);
  await screen.findByText('a3doc · ACME');
  expect(screen.getByText(/can only read, so nothing can be uploaded/)).toBeTruthy();
  expect(screen.getByText(/Last sync failed .*a3doc did not answer/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
  await screen.findByText('Canopy storage');
  expect(changed).toHaveBeenCalledOnce();
});

it('asks for no login itself: connecting and signing in again are in the new version', async () => {
  platform(null);
  const { unmount } = render(<SourceSettings disabled={false} onChanged={() => {}} />);
  expect(await leadsTo('Connect a source')).toMatch(/^\/v2\/settings\/spaces\//);
  expect(document.querySelector('input')).toBeNull();
  unmount();
  platform();
  render(<SourceSettings disabled={false} onChanged={() => {}} />);
  expect(await leadsTo('Change or sign in again')).toMatch(/^\/v2\/settings\/spaces\//);
});

it('offers only what a3doc can do on a mirrored row (the AI items aside, which the space owns)', () => {
  const file = { id: 'f', name: 'a.pdf', isFolder: false } as Parameters<typeof actionsFor>[0];
  const folder = { ...file, isFolder: true };
  expect(actionsFor(file, false, false, true)).toEqual(['Open', 'Download']);
  expect(actionsFor(folder, false, false, true)).toEqual(['Open', 'Share']);
  expect(actionsFor(file, false, true, true)).toEqual([]);
});

const status = (over: Partial<SourceStatus> = {}): SourceStatus => ({ source: connected, binding: { status: 'active', lastSyncedAt: '2026-11-06T22:00:00.000Z', lastError: null }, report: null, ...over });
const read = { at: '2026-11-06T22:00:00.000Z', complete: true, total: 2, read: 2, skipped: 0, skippedContainers: [], files: 2 };

it('says what a sync found, a current failure first', () => {
  expect(sourceSyncNote(status({ source: null }))).toBeNull();
  expect(sourceSyncNote(status({ binding: { status: 'active', lastSyncedAt: null, lastError: null } }))?.text).toMatch(/^The first sync is under way/);
  expect(sourceSyncNote(status({ report: { ...read, total: 0, read: 0, files: 0 } }))).toMatchObject({ failed: true, text: expect.stringContaining('a3doc listed no documents') });
  expect(sourceSyncNote(status({ report: { ...read, complete: false, read: 1 } }))).toEqual({ failed: false, text: 'Syncing: read 1 of 2 documents so far.' });
  expect(sourceSyncNote(status({ report: read }))?.text).toContain('all 2 documents read, one file here for each.');
  // One document a3doc files in two folders is two files here, and the line says why.
  expect(sourceSyncNote(status({ report: { ...read, total: 280, read: 280, files: 283 } }))?.text)
    .toContain('all 280 documents read, 283 files here: a document can sit in more than one a3doc folder, and shows in each.');
  expect(fullReadSummary({ total: 3, read: 2, skipped: 0, files: 1 })).toBe('2 of 3 documents read, 1 file here');
  expect(sourceSyncNote(status({ report: read, binding: { status: 'active', lastSyncedAt: null, lastError: { at: '2026-11-06T22:05:00.000Z', message: 'a3doc refused' } } }))).toMatchObject({ failed: true, text: expect.stringContaining('a3doc refused') });
});

function syncing(options: { sync?: () => Response; firstSync?: boolean } = {}) {
  const binding = options.firstSync
    ? { status: 'active', lastSyncedAt: null, lastError: null }
    : { status: 'active', lastSyncedAt: '2026-10-31T09:05:00.000Z', lastError: null };
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/source/status')) return Response.json({ source: connected, binding, report: null });
    if (url.endsWith('/source/sync') && init?.method === 'POST') return options.sync?.() ?? Response.json({ outcome: 'landed', at: '2026-10-31T09:06:00.000Z', pending: true });
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

it('syncs now and says what the sync did', async () => {
  const fetcher = syncing(), changed = vi.fn();
  render(<SourceSettings disabled={false} onChanged={changed} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Sync now' }));
  expect(await screen.findByText(/^Synced: new or changed documents arrived\. More is left/)).toBeTruthy();
  expect(fetcher.mock.calls.some(([url, init]) => String(url).endsWith('/source/sync') && init?.method === 'POST')).toBe(true);
  expect(changed).toHaveBeenCalledOnce();
});

it('says why a sync now was refused', async () => {
  syncing({ sync: () => Response.json({ detail: 'This space synced less than a minute ago. Try again in a minute.' }, { status: 429 }) });
  render(<SourceSettings disabled={false} onChanged={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Sync now' }));
  expect((await screen.findByRole('alert')).textContent).toContain('less than a minute ago');
});

it('follows the first sync until it has finished once', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const fetcher = syncing({ firstSync: true });
    render(<SourceSettings disabled={false} onChanged={() => {}} />);
    await screen.findByText('First sync under way.');
    const reads = () => fetcher.mock.calls.filter(([url]) => String(url).endsWith('/source/status')).length;
    const before = reads();
    await vi.advanceTimersByTimeAsync(10_000);
    await waitFor(() => expect(reads()).toBe(before + 1));
  } finally {
    vi.useRealTimers();
  }
});
