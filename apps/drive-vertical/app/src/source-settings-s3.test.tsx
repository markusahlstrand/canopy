import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { backupSummary, folderList, formatFolderList, SourceSettings } from './source-settings';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const bucket = { provider: 'canopy.s3', connectionId: 'c1', account: 'nas.example.com:8443/family', folder: 'Shared', canUpload: true, boundAt: '2026-12-10T09:00:00.000Z' };

/** The platform as the panel sees it: an S3 source once connected, and its backup folders. */
function platform(start: { connected?: boolean; backup?: string[] | null } = {}) {
  const source: typeof bucket | null = start.connected ? bucket : null;
  let backup: string[] | null = start.backup === undefined ? [] : start.backup;
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/source/status')) return Response.json({ source, binding: source && { status: 'active', lastSyncedAt: '2026-12-10T09:01:00.000Z', lastError: null }, backup: source ? backup : null });
    if (url.endsWith('/source/backup') && init?.method === 'PUT') {
      backup = (JSON.parse(init.body as string) as { backup: string[] }).backup;
      return Response.json({ backup });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

it('adds and removes backup folders, each saved at once', async () => {
  const fetcher = platform({ connected: true, backup: ['Papers'] });
  const changed = vi.fn();
  render(<SourceSettings disabled={false} onChanged={changed} />);
  await screen.findByText('Papers');
  fireEvent.change(screen.getByLabelText('Folder to back up'), { target: { value: ' /Photos/ 2026 ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Back up' }));
  await screen.findByText('Photos/2026');
  fireEvent.click(screen.getByRole('button', { name: 'Stop backing up Papers' }));
  await waitFor(() => expect(screen.queryByText('Papers')).toBeNull());
  const saves = fetcher.mock.calls.filter(([url]) => url.endsWith('/source/backup')).map(([, init]) => JSON.parse(init!.body as string));
  expect(saves).toEqual([{ backup: ['Papers', 'Photos/2026'] }, { backup: ['Photos/2026'] }]);
  expect(changed).toHaveBeenCalledTimes(2);
});

it('says what each backup choice copies, and offers to stop copying a bucket connected before backup folders', async () => {
  expect(backupSummary([])).toMatch(/Nothing is copied/);
  expect(backupSummary([''])).toMatch(/Everything in the bucket is copied/);
  expect(backupSummary(['Papers'])).toMatch(/this folder are copied/);
  const fetcher = platform({ connected: true, backup: null });
  render(<SourceSettings disabled={false} onChanged={() => {}} />);
  expect(await screen.findByText(/connected before backup folders existed/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Copy nothing' }));
  await screen.findByText(/Nothing is copied/);
  expect(fetcher.mock.calls.some(([url, init]) => url.endsWith('/source/backup') && JSON.parse(init!.body as string).backup.length === 0)).toBe(true);
});

it('reads backup folders back losslessly, commas inside a name included', () => {
  expect(folderList('Papers, Photos/2026 ,')).toEqual(['Papers', 'Photos/2026']);
  const names = ['Tax, Private', 'a\\b', 'Papers', '/'];
  expect(folderList(formatFolderList(names))).toEqual(names);
  expect(formatFolderList(['Tax, Private'])).toBe('Tax\\, Private');
});

