import type { Page } from '@playwright/test';

/** Invented data only. A single signed-in person and one space, `home`, that tests shape per case. */
export type Mock = {
  name?: string;
  writable?: boolean;
  /** A connected space (the source note, and uploads only where it says so). */
  source?: { provider: string; canUpload?: boolean } | null;
  signIn?: boolean;
  /** The folder read is refused. */
  folderRefused?: boolean;
  /** The source read is refused. */
  sourceRefused?: boolean;
  /** Writes wait for this before they answer. */
  hold?: Promise<void>;
  /** Per folder id. */
  files?: Record<string, { id: string; name: string; updated_at: string; pinned_name?: string; suggested_name?: string; original_name?: string; current_version_id?: string; size?: number; added_by?: string; added_by_label?: string; /** Canopy holds no copy of it: it is only at the space's storage. */ noCopy?: boolean }[]>;
  folders?: Record<string, { id: string; name: string }[]>;
  /** Per folder id, the folder it is in. The top one unless said. */
  parents?: Record<string, string>;
  /** Folder reads wait for this. */
  slowFolders?: Promise<void>;
  /** Writes to these ids are refused. */
  refuse?: string[];
  /** Files that were there and are no more. */
  gone?: string[];
  /** What the source is being asked to change. A test edits it as the source would. */
  changes?: Change[];
  /** Per folder id: what it holds at any depth. */
  contents?: Record<string, { files: number; folders: number; copies: number; objects: number; here?: boolean; seen?: string }>;
  /** Files with something the storage never got: a delete of one has to be confirmed. */
  unsent?: string[];
  /** A delete that can be undone is asked for, but nothing is heard back. */
  unreachable?: boolean;
  /** A delete that can be undone is done at once, but its answer waits for this. */
  slow?: Promise<void>;
  /** An Undo that comes too late. */
  tooLate?: boolean;
  trash?: { id: string; name: string; current_version_id?: string }[];
  /** The file page's last send to the source. */
  send?: { state: string; error: string | null; attempts: number; unconfirmed?: boolean } | null;
  /** The viewers the person added. */
  plugins?: object[];
};
export type Change = {
  id: string;
  op: 'create-folder' | 'rename' | 'move' | 'delete';
  kind: 'file' | 'folder';
  entityId: string | null;
  parentId: string;
  toParentId: string | null;
  name: string;
  newName: string | null;
  at: string;
  state: 'sending' | 'failed';
  error: string | null;
  taken: boolean;
  canRetry: boolean;
  /** Kept until the file's upload has arrived. */
  waiting: boolean;
  made: boolean;
  undo: boolean | null;
};
export const change = (over: Partial<Change> & Pick<Change, 'op' | 'name'>): Change => ({
  id: 'c-' + over.op + '-' + over.name,
  kind: 'file',
  entityId: 'f1',
  parentId: 'docs',
  toParentId: null,
  newName: null,
  at: '2026-06-20T10:00:00Z',
  state: 'sending',
  error: null,
  taken: false,
  canRetry: over.state === 'failed',
  waiting: false,
  made: false,
  undo: null,
  ...over,
});
export const sampleFiles = [
  { id: 'f1', name: 'Roof estimate.pdf', updated_at: '2026-06-14T12:00:00Z', pinned_name: 'Kitchen roof', size: 2_400_000, added_by: 'ada', added_by_label: 'Ada Green' },
  { id: 'f2', name: 'Garden sketch.png', updated_at: '2026-06-12T12:00:00Z', size: 48_000, added_by: 'bo', added_by_label: 'Bo Lind' },
  { id: 'f3', name: 'Reading list.txt', updated_at: '2026-06-16T12:00:00Z', suggested_name: 'Winter reading', size: 320 },
  // Renamed by a person and not pinned: it has another name, and nothing in front of it.
  { id: 'f4', name: 'Budget.xlsx', updated_at: '2026-05-02T12:00:00Z', original_name: 'scan-0042.xlsx' },
];
export async function mockDrive(page: Page, mock: Mock = {}) {
  const { name = 'Home', writable = true, source = null, signIn = false } = mock;
  const log = { reads: [] as { operation: string; input?: any }[], uploads: [] as string[], writes: [] as string[] };
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'home', name }] }));
  await page.route('**/api/folders/*/content*', async (r) => {
    const url = new URL(r.request().url());
    const file = url.searchParams.get('name') ?? '';
    log.uploads.push(file);
    if (file.startsWith('bad')) return r.fulfill({ status: 500, json: { detail: 'The store refused this file' } });
    return r.fulfill({ json: { id: 'new-' + log.uploads.length, name: file, folder_id: 'docs' } });
  });
  const nameOf = (id: string) => Object.values(mock.folders ?? {}).flat().find((f) => f.id === id)?.name ?? 'Invoices';
  const sourceJson = () => ({
    source: source ? { connectionId: 'c1', account: 'studio@example.com', folder: 'Shared', canUpload: false, ...source } : null,
    ...(signIn ? { signIn: {}, waiting: 2 } : {}),
  });
  // The upload checks the folder and the source again just before it sends each file.
  await page.route('**/api/source', (r) => r.fulfill({ json: sourceJson() }));
  await page.route('**/api/folders/*/metadata', (r) => {
    const id = r.request().url().split('/folders/')[1]!.split('/')[0]!;
    return r.fulfill({ json: { id, canWrite: writable, path: id === 'root' ? '' : nameOf(id) } });
  });
  const listed = (operation: 'folders' | 'files', folder: string, input: any) => {
    if (operation === 'folders') {
      const all = (mock.folders ?? { root: [{ id: 'docs', name: 'Invoices' }, { id: 'trips', name: 'Trips' }] })[folder] ?? [];
      const rows = all.map((f) => ({ parent_id: folder, path: (folder === 'root' ? '' : 'Invoices/') + f.name, ...f }));
      return input?.order === 'desc' ? rows.reverse() : rows;
    }
    const files = (mock.files ?? ({ docs: sampleFiles } as NonNullable<Mock['files']>))[folder] ?? [];
    if (input?.by === 'size') return [...files].sort((a, b) => ((a.size ?? -1) - (b.size ?? -1)) * (input.order === 'desc' ? -1 : 1)).map((f) => ({ folder_id: folder, ...f }));
    const key = input?.sort === 'updated_at' ? 'updated_at' : 'name';
    return [...files]
      .sort((a, b) => {
        const x = String(a[key as 'name']),
          y = String(b[key as 'name']);
        return (x < y ? -1 : x > y ? 1 : 0) * (input?.order === 'desc' ? -1 : 1);
      })
      .map((f) => ({ folder_id: folder, ...f }));
  };
  const fileNow = (id: string) => {
    for (const folder of mock.files ? Object.keys(mock.files) : ['docs']) {
      const file = listed('files', folder, {}).find((f) => 'id' in f && f.id === id);
      if (file) return { state: 'live', ...file } as Record<string, unknown>;
    }
  };
  // A folder opened in place is read directly, a page at a time.
  await page.route(/\/api\/folders\/[^/]+\/(folders|files)(\?.*)?$/, async (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const url = new URL(r.request().url());
    const [, folder, kind] = url.pathname.match(/folders\/([^/]+)\/(folders|files)/)!;
    const input = Object.fromEntries(url.searchParams) as { limit?: string; order?: string; sort?: string; from?: string };
    log.reads.push({ operation: 'http/list-' + kind, input: { folderId: folder, ...input } });
    const all = listed(kind as 'folders' | 'files', folder!, input);
    const from = Number(input.from ?? 0);
    const end = from + Number(input.limit ?? 50);
    url.searchParams.set('from', String(end));
    return r.fulfill({
      json: all.slice(from, end),
      headers: end < all.length ? { Link: `<${url.pathname}${url.search}>; rel="next"` } : {},
    });
  });
  const none = { files: 0, folders: 0, copies: 0, objects: 1 };
  await page.route('**/api/folders/*/contents', (r) => {
    const folder = r.request().url().split('/folders/')[1]!.split('/')[0]!;
    log.reads.push({ operation: 'http/folder-contents', input: { folderId: folder } });
    return r.fulfill({ json: { here: false, seen: 's-' + folder, ...(mock.contents?.[folder] ?? none) } });
  });
  // Where a file or folder is, as the app asks once a change is no longer listed.
  await page.route(/\/api\/files\/[^/]+$/, (r) => {
    if (r.request().method() !== 'GET') return r.fallback();
    const id = r.request().url().split('/files/')[1]!;
    const file = fileNow(id);
    return file ? r.fulfill({ json: { file, canWrite: writable } }) : r.fulfill({ status: 404, json: { detail: 'gone' } });
  });
  await page.route('**/api/source/folders/*/refresh', (r) => r.fulfill({ json: { refresh: null } }));
  await page.route('**/api/source/changes', (r) => r.fulfill({ json: { changes: mock.changes ?? [] } }));
  await page.route('**/api/source/changes/*', (r) => {
    const { pathname } = new URL(r.request().url());
    log.writes.push('POST ' + pathname + ' ' + (r.request().postData() ?? ''));
    const id = decodeURIComponent(pathname.split('/').pop()!);
    if (mock.tooLate) return r.fulfill({ status: 409, contentType: 'application/problem+json', json: { detail: 'It is too late to undo.' } });
    mock.changes = mock.changes?.filter((c) => c.id !== id);
    return r.fulfill({ json: { change: null } });
  });
  // Registered after the reads above, so it sees a request first: every write, and nothing else.
  await page.route(/\/api\/(folders|files)\/[^/]+(\/[a-z-]+)?$/, async (r) => {
    const m = r.request().method();
    if (m === 'GET' || r.request().url().includes('/content')) return r.fallback();
    await mock.hold;
    const { pathname: path, search } = new URL(r.request().url());
    if (mock.refuse?.includes(path.split('/')[3]!))
      return r.fulfill({ status: 403, contentType: 'application/problem+json', json: { detail: 'You may not change this' } });
    const undoable = m === 'DELETE' && search.includes('delete-after-undo');
    const id = path.split('/')[3]!;
    if (undoable && mock.unreachable) return r.abort();
    if (undoable && mock.unsent?.includes(id))
      return r.fulfill({ status: 412, contentType: 'application/problem+json', json: { detail: 'Its delete has to be confirmed.' } });
    log.writes.push(m + ' ' + path + search + ' ' + (r.request().postData() ?? ''));
    if (undoable) {
      const asked = change({ id: 'undo-' + id, op: 'delete', name: String(fileNow(id)?.name), entityId: id, undo: true });
      mock.changes = [...(mock.changes ?? []), asked];
      await mock.slow;
      return r.fulfill({ json: { change: asked } });
    }
    // A connected space answers that it asked its source, which is all it knows.
    return r.fulfill({ json: source?.canUpload ? { change: { state: 'sending' } } : {} });
  });
  await page.route('**/api/reads', async (r) => {
    if (r.request().postData()?.includes('drive/get-folder')) await mock.slowFolders;
    const body = r.request().postDataJSON() as { reads: { id: string; operation: string; input?: any; pages?: number }[] };
    return r.fulfill({
      json: {
        answers: body.reads.map(({ id, operation, input, pages }) => {
          log.reads.push({ operation, input });
          if (mock.sourceRefused && operation === 'drive/get-source') return { id, problem: { status: 403 } };
          if (mock.folderRefused && operation === 'drive/get-folder') return { id, problem: { status: 403 } };
          if (mock.gone?.includes(input?.fileId)) return { id, problem: { status: 404 } };
          const folder = input?.folderId ?? 'root';
          const meta = (folder === 'root'
            ? { id: 'root', name: 'Root', path: '', parent_id: null }
            : { id: folder, name: nameOf(folder), path: nameOf(folder), parent_id: mock.parents?.[folder] ?? 'root' }) as Record<string, unknown>;
          const results: Record<string, unknown> = {
            'drive/get-folder': { ...meta, canWrite: writable, canManage: writable },
            'drive/list-recent': { entries: [], next: null },
            'drive/get-source': sourceJson(),
            'drive/people-access': { canManage: writable },
            'drive/list-people': { people: [] },
            'drive/list-folder-shares': { shares: [] },
            'drive/list-trash': mock.trash ?? [],
            'drive/source-changes': { changes: mock.changes ?? [] },
            'drive/get-file': { file: fileNow(input?.fileId), version: null, canWrite: writable },
            'drive/file-graph': { claims: [], canWrite: writable },
            'drive/file-tasks': { tasks: [] },
            'drive/file-details': {
              description: '', labels: [], revision: 0, category: null, canWrite: writable, send: mock.send ?? null,
            },
            'drive/search': { hits: sampleFiles },
            'drive/list-shared-folders': { folders: [] },
            'drive/list-plugins': { plugins: mock.plugins ?? [] },
          };
          if (operation === 'drive/list-folders' || operation === 'drive/list-folder') {
            const all = listed(operation === 'drive/list-folders' ? 'folders' : 'files', folder, input);
            const end = (input?.limit ?? 50) * (pages ?? 1);
            return { id, result: all.slice(0, end), more: end < all.length };
          }
          const own = input?.fileId ? about(mock, operation, input.fileId, writable) : undefined;
          return { id, result: own ?? results[operation] ?? [] };
        }),
      },
    });
  });
  // What a file's preview shows: invented text, long enough to scroll.
  await page.route('**/api/files/*/versions/*/content*', (r) => {
    const id = r.request().url().split('/files/')[1]!.split('/')[0]!;
    const name = sampleFiles.find((f) => f.id === id)?.name ?? id;
    return r.fulfill({
      body: `Notes for ${name}\n` + 'A synthetic line about the house and garden.\n'.repeat(60),
      contentType: 'text/plain; charset=utf-8',
    });
  });
  return log;
}

/** One file's own reads: the file itself, and what the panel and the file page show about it. */
function about(mock: Mock, operation: string, fileId: string, writable: boolean): unknown {
  const all = [...Object.values(mock.files ?? {}).flat(), ...sampleFiles];
  const file = all.find((f) => f.id === fileId);
  const folder = Object.entries(mock.files ?? {}).find(([, files]) => files.some((f) => f.id === fileId))?.[0] ?? 'root';
  const version = { id: 'v-' + fileId, mime: 'text/plain', size: 2600, source: 'blob', blob_ref: 'b', created_at: '2026-06-16T10:00:00Z' };
  return {
    'drive/get-file': file && { file: { folder_id: folder, ...file }, version: 'noCopy' in file && file.noCopy ? null : version, canWrite: writable },
    'drive/file-details': {
      labels: ['House', 'Roof'],
      description: 'Quote for the kitchen roof, spring.',
      category: { id: 'Invoice', source: 'ai' },
      revision: 0,
      canWrite: writable,
      send: mock.send ?? null,
    },
    'drive/file-tasks': {
      tasks: [{ id: 't1', linkId: 'l1', title: 'Call the roofer', status: 'open', due: '2026-06-20' }],
      canWrite: writable,
    },
    'drive/file-graph': {
      claims: [],
      canWrite: writable,
      readings: [{ id: 'r1', versionId: 'v-' + fileId, predicate: 'invoiceNumber', value: 'INV-114', quote: 'Invoice INV-114' }],
    },
    'drive/list-comments': [
      { id: 'c1', authorLabel: 'Ada Green', created_at: '2026-06-16T11:00:00Z', body: 'Looks right to me.', canDelete: false },
    ],
    'drive/file-versions': [{ ...version, created_by: 'Ada Green', keep: false }],
  }[operation];
}

/** Opens a folder from its name: a double-click with a mouse (one click only picks it), a tap on touch. */
export async function openFolder(target: import('@playwright/test').Locator) {
  const touch = await target.page().evaluate(() => matchMedia('(pointer: coarse)').matches);
  if (touch) await target.click();
  else await target.dblclick();
}
