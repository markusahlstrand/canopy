import { afterEach, expect, it, vi } from 'vitest';
import type { OldCopies } from './api';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { backupSummary, copiesNote, folderList, formatFolderList, OldCopiesCard, SourceSettings } from './source-settings';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const bucket = { provider: 'canopy.s3', connectionId: 'c1', account: 'nas.example.com:8443/family', folder: 'Shared', canUpload: true, boundAt: '2026-12-10T09:00:00.000Z' };

/** The platform as the panel sees it: an S3 source once connected, and its backup folders. */
function platform(start: { connected?: boolean; backup?: string[] | null; old?: OldCopies } = {}) {
  let source: typeof bucket | null = start.connected ? bucket : null;
  let backup: string[] | null = start.backup === undefined ? [] : start.backup;
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/source/status')) return Response.json({ source, binding: source && { status: 'active', lastSyncedAt: '2026-12-10T09:01:00.000Z', lastError: null }, backup: source ? backup : null });
    if (url.endsWith('/source/copies/count')) return Response.json({ old: start.old ?? null });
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
  expect(screen.getByText(/The files in these folders are copied/)).toBeTruthy();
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
  expect(backupSummary([])).toMatch(/Nothing is backed up/);
  // True until a file can be opened from the storage: what is added here keeps its copy.
  expect(backupSummary([])).toMatch(/for now keeps its copy here too/);
  expect(backupSummary([''])).toMatch(/Everything in the bucket is copied/);
  expect(backupSummary(['Papers'])).toMatch(/files in this folder are copied/);
  const fetcher = platform({ connected: true, backup: null });
  render(<SourceSettings disabled={false} onChanged={() => {}} />);
  expect(await screen.findByText(/connected before backup folders existed/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Copy nothing' }));
  await screen.findByText(/Nothing is backed up/);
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

const old: OldCopies = { count: 12, bytes: 5 * 1024 * 1024, earlier: { count: 3, bytes: 2048 } };

it('says that copies stay when a folder stops being backed up and they can\'t be removed yet', async () => {
  const fetcher = platform({ connected: true, backup: ['Papers'] });
  render(<SourceSettings disabled={false} onChanged={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Stop backing up Papers' }));
  expect(await screen.findByText(/copies already in Canopy stay for now/)).toBeTruthy();
  expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/source/backup')).map(([, init]) => JSON.parse(init!.body as string))).toEqual([{ backup: [] }]);
});

it.each([['Stop and remove the copies', { backup: [], remove: old }], ['Stop and keep the copies', { backup: [] }]])('shows what would go before a folder stops being backed up: %s', async (button, body) => {
  const fetcher = platform({ connected: true, backup: ['Papers'], old });
  render(<SourceSettings disabled={false} onChanged={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Stop backing up Papers' }));
  expect(await screen.findByText(/12 copies \(5\.0 MB\) in Canopy’s storage would be removed.*3 copies \(2\.0 kB\) of these are earlier versions.*gone for good/)).toBeTruthy();
  const saves = () => fetcher.mock.calls.filter(([url]) => url.endsWith('/source/backup')).map(([, init]) => JSON.parse(init!.body as string));
  expect(saves()).toEqual([]);
  expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/copies/count')).map(([, init]) => JSON.parse(init!.body as string))).toEqual([{ backup: [] }]);
  fireEvent.click(screen.getByRole('button', { name: button }));
  await waitFor(() => expect(saves()).toEqual([body]));
});

it('removes old copies only after the count was shown and agreed to', async () => {
  let left: OldCopies = old;
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/copies/count')) return Response.json({ old: left });
    left = { count: 0, bytes: 0, earlier: { count: 0, bytes: 0 } };
    return Response.json({ confirmed: 12, body: init?.body });
  });
  vi.stubGlobal('fetch', fetcher);
  const removals = () => fetcher.mock.calls.filter(([url]) => url.endsWith('/copies/remove')).map(([, init]) => JSON.parse(init!.body as string));
  render(<OldCopiesCard revision={1} disabled={false} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Remove old copies' }));
  expect(screen.getByText('Remove 12 copies (5.0 MB)?')).toBeTruthy();
  expect(removals()).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'Yes, remove' }));
  expect(await screen.findByText(/removed a few at a time/)).toBeTruthy();
  expect(removals()).toEqual([old]);
});

it('shows the new count, and removes nothing, when the copies changed meanwhile', async () => {
  let count = 12;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/copies/count')) return Response.json({ old: { ...old, count } });
    count = 13;
    return Response.json({ error: 'conflict', detail: 'The copies changed since they were counted.' }, { status: 409 });
  }));
  render(<OldCopiesCard revision={1} disabled={false} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Remove old copies' }));
  fireEvent.click(screen.getByRole('button', { name: 'Yes, remove' }));
  expect(await screen.findByText(/13 copies/)).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toMatch(/changed/);
  expect(screen.queryByRole('button', { name: 'Yes, remove' })).toBeNull();
});

it('says so when every copy is an earlier version, and shows nothing where there is nothing to remove', async () => {
  expect(copiesNote({ count: 1, bytes: 10, earlier: { count: 1, bytes: 10 } })).toMatch(/^1 copy \(10 B\).*All of them are earlier versions/);
  const fetcher = platform({ connected: true });
  const { container } = render(<OldCopiesCard revision={1} disabled={false} />);
  await waitFor(() => expect(fetcher).toHaveBeenCalled());
  expect(container.textContent).toBe('');
});

it('says when the old copies could not be counted, and counts again on request', async () => {
  let fails = true;
  vi.stubGlobal('fetch', vi.fn(async () => fails ? Response.json({ detail: 'too much' }, { status: 503 }) : Response.json({ old })));
  render(<OldCopiesCard revision={1} disabled={false} />);
  expect(await screen.findByText(/could not be counted/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Remove old copies' })).toBeNull();
  fails = false;
  fireEvent.click(screen.getByRole('button', { name: 'Count again' }));
  expect(await screen.findByRole('button', { name: 'Remove old copies' })).toBeTruthy();
  expect(screen.queryByText(/could not be counted/)).toBeNull();
});

it.each(['fails', 'never answers'])('stops backing up a folder also when the count %s, and keeps every copy', async (how) => {
  const base = platform({ connected: true, backup: ['Papers'] });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => !url.endsWith('/copies/count') ? base(url, init)
    : how === 'fails' ? Response.json({ detail: 'too much' }, { status: 503 }) : new Promise<Response>(() => {})));
  render(<SourceSettings disabled={false} onChanged={() => {}} />);
  const stop = await screen.findByRole('button', { name: 'Stop backing up Papers' });
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    fireEvent.click(stop);
    await vi.advanceTimersByTimeAsync(21_000);
  } finally { vi.useRealTimers(); }
  expect(await screen.findByText(/could not be counted, so they all stay/)).toBeTruthy();
  expect(base.mock.calls.filter(([url]) => url.endsWith('/source/backup')).map(([, init]) => JSON.parse(init!.body as string))).toEqual([{ backup: [] }]);
});
