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
  files?: Record<string, { id: string; name: string; updated_at: string; pinned_name?: string; suggested_name?: string }[]>;
  folders?: Record<string, { id: string; name: string }[]>;
};
export const sampleFiles = [
  { id: 'f1', name: 'Roof estimate.pdf', updated_at: '2026-06-14T12:00:00Z', pinned_name: 'Kitchen roof' },
  { id: 'f2', name: 'Garden sketch.png', updated_at: '2026-06-12T12:00:00Z' },
  { id: 'f3', name: 'Reading list.txt', updated_at: '2026-06-16T12:00:00Z', suggested_name: 'Winter reading' },
  { id: 'f4', name: 'Budget.xlsx', updated_at: '2026-05-02T12:00:00Z' },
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
  await page.route(/\/api\/(folders|files)\/[^/]+(\/[a-z-]+)?$/, async (r) => {
    const m = r.request().method();
    if (m !== 'GET' && !r.request().url().includes('/content')) {
      await mock.hold;
      log.writes.push(m + ' ' + new URL(r.request().url()).pathname + ' ' + (r.request().postData() ?? ''));
      return r.fulfill({ json: {} });
    }
    return r.fallback();
  });
  const sourceJson = () => ({
    source: source ? { connectionId: 'c1', account: 'studio@example.com', folder: 'Shared', canUpload: false, ...source } : null,
    ...(signIn ? { signIn: {}, waiting: 2 } : {}),
  });
  // The upload checks the folder and the source again just before it sends each file.
  await page.route('**/api/source', (r) => r.fulfill({ json: sourceJson() }));
  await page.route('**/api/folders/*/metadata', (r) => {
    const id = r.request().url().split('/folders/')[1]!.split('/')[0]!;
    return r.fulfill({ json: { id, canWrite: writable, path: id === 'root' ? '' : 'Invoices' } });
  });
  await page.route('**/api/reads', (r) => {
    const body = r.request().postDataJSON() as { reads: { id: string; operation: string; input?: any }[] };
    return r.fulfill({
      json: {
        answers: body.reads.map(({ id, operation, input }) => {
          log.reads.push({ operation, input });
          if (mock.sourceRefused && operation === 'drive/get-source') return { id, problem: { status: 403 } };
          if (mock.folderRefused && operation === 'drive/get-folder') return { id, problem: { status: 403 } };
          const folder = input?.folderId ?? 'root';
          const meta = (folder === 'root'
            ? { id: 'root', name: 'Root', path: '', parent_id: null }
            : { id: folder, name: 'Invoices', path: 'Invoices', parent_id: 'root' }) as Record<string, unknown>;
          const files = (mock.files ?? { docs: sampleFiles })[folder] ?? [];
          const sorted = [...files].sort((a, b) => {
            const key = input?.sort === 'updated_at' ? 'updated_at' : 'name';
            const x = String(a[key as 'name']),
              y = String(b[key as 'name']);
            return (x < y ? -1 : x > y ? 1 : 0) * (input?.order === 'desc' ? -1 : 1);
          });
          const results: Record<string, unknown> = {
            'drive/get-folder': { ...meta, canWrite: writable, canManage: writable },
            'drive/get-source': sourceJson(),
            'drive/list-folders': (mock.folders ?? { root: [{ id: 'docs', name: 'Invoices' }, { id: 'trips', name: 'Trips' }] })[folder] ?? [],
            'drive/list-folder': sorted,
            'drive/people-access': { canManage: writable },
            'drive/list-people': { people: [] },
            'drive/list-folder-shares': { shares: [] },
            'drive/list-trash': [],
            'drive/search': { hits: sampleFiles },
            'drive/list-shared-folders': { folders: [] },
          };
          return { id, result: results[operation] ?? [] };
        }),
      },
    });
  });
  return log;
}
