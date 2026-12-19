import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { backupSummary, folderList, formatFolderList, SourceSettings } from './source-settings';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const bucket = { provider: 'canopy.s3', connectionId: 'c1', account: 'nas.example.com:8443/family', folder: 'Shared', canUpload: true, boundAt: '2026-12-10T09:00:00.000Z' };

/** The platform as the panel sees it: an S3 source once connected, and its backup folders. */
function platform(start: { connected?: boolean; backup?: string[] | null } = {}) {
  let source: typeof bucket | null = start.connected ? bucket : null;
  let backup: string[] | null = start.backup === undefined ? [] : start.backup;
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/source/status')) return Response.json({ source, binding: source && { status: 'active', lastSyncedAt: '2026-12-10T09:01:00.000Z', lastError: null }, backup: source ? backup : null });
    if (url.endsWith('/source/backup') && init?.method === 'PUT') {
      backup = (JSON.parse(init.body as string) as { backup: string[] }).backup;
      return Response.json({ backup });
    }
    if (url.endsWith('/source') && init?.method === 'PUT') {
      source = bucket;
      backup = (JSON.parse(init.body as string) as { backup: string[] }).backup;
      return Response.json(source);
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

it('connects an S3 bucket with its endpoint, the folder it mirrors and the folders it backs up', async () => {
  const fetcher = platform();
  render(<SourceSettings disabled={false} onChanged={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Connect S3' }));
  expect(screen.getByRole('group', { name: 'Connect S3' })).toBeTruthy();
  const connect = screen.getByRole('button', { name: 'Connect' }) as HTMLButtonElement;
  for (const [label, value] of [['Endpoint', 'nas.local'], ['Bucket', 'family'], ['Access key ID', 'AK'], ['Secret access key', 'sk']]) {
    fireEvent.change(screen.getByLabelText(label!), { target: { value } });
  }
  // An endpoint must be an address the platform can reach.
  expect(connect.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Endpoint'), { target: { value: ' https://nas.example.com:8443 ' } });
  fireEvent.change(screen.getByLabelText('Folder in the bucket (optional)'), { target: { value: 'Shared' } });
  fireEvent.change(screen.getByLabelText('Backup folders (optional)'), { target: { value: 'Papers, Photos/2026 ,' } });
  expect(connect.disabled).toBe(false);
  fireEvent.click(connect);
  await screen.findByText('S3 · nas.example.com:8443/family');
  const put = fetcher.mock.calls.find(([url, init]) => url.endsWith('/source') && init?.method === 'PUT')!;
  expect(JSON.parse(put[1]!.body as string)).toEqual({
    provider: 'canopy.s3', endpoint: 'https://nas.example.com:8443', bucket: 'family', accessKeyId: 'AK', secretAccessKey: 'sk', folder: 'Shared', backup: ['Papers', 'Photos/2026'],
  });
  expect(screen.getByText(/Mirrors the folder Shared\. Uploads go on to the bucket\./)).toBeTruthy();
  expect(screen.getByText('Papers')).toBeTruthy();
  expect(screen.getByText(/Only the files in these folders are copied/)).toBeTruthy();
});

it('shows why the bucket did not connect, and keeps the form', async () => {
  const detail = 'Canopy may not connect to nas.example.com yet. The request was stopped before it left Canopy, so the storage was never asked.';
  const base = platform();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => init?.method === 'PUT' ? Response.json({ error: detail, detail }, { status: 422 }) : base(url, init)));
  render(<SourceSettings disabled={false} onChanged={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Connect S3' }));
  for (const [label, value] of [['Endpoint', 'https://nas.example.com'], ['Bucket', 'family'], ['Access key ID', 'AK'], ['Secret access key', 'sk']]) {
    fireEvent.change(screen.getByLabelText(label!), { target: { value } });
  }
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  expect((await screen.findByRole('alert')).textContent).toBe(detail);
  expect((screen.getByLabelText('Bucket') as HTMLInputElement).value).toBe('family');
});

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

it('connects again with the backup folders as they are, a comma in a name kept', async () => {
  const fetcher = platform({ connected: true, backup: ['Tax, Private', 'Papers'] });
  render(<SourceSettings disabled={false} onChanged={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Connect again' }));
  for (const [label, value] of [['Access key ID', 'AK'], ['Secret access key', 'sk']]) fireEvent.change(screen.getByLabelText(label!), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(fetcher.mock.calls.some(([url, init]) => url.endsWith('/source') && init?.method === 'PUT')).toBe(true));
  const put = fetcher.mock.calls.find(([url, init]) => url.endsWith('/source') && init?.method === 'PUT')!;
  expect(JSON.parse(put[1]!.body as string).backup).toEqual(['Tax, Private', 'Papers']);
});
