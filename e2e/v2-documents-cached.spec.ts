import { expect, test, type Page } from '@playwright/test';
import { mockDrive, sampleFiles, type Mock } from './documents-mock';

/** Invented data. `docs` (Invoices) holds a folder `y26` (2026), which holds the sample files. */
const tree: Mock = {
  folders: { root: [{ id: 'docs', name: 'Invoices' }], docs: [{ id: 'y26', name: '2026' }] },
  files: { root: [{ id: 'r1', name: 'Welcome.txt', updated_at: '2026-06-01T12:00:00Z' }], y26: sampleFiles },
  parents: { y26: 'docs' },
};
/** The change feed, and the answers a test can hold back. */
async function setup(page: Page) {
  const log = await mockDrive(page, tree);
  const state = { hold: undefined as Promise<void> | undefined, status: 0, me: 'ada', feed: 0, feedStatus: 0 };
  const folder = (id: string, name: string, parent_id: string) => ({ id: 'e-' + id, type: 'x', entityType: 'folder', entityId: id, folder: { id, name, parent_id, path: name } });
  const changes = [
    folder('docs', 'Invoices', 'root'),
    folder('y26', '2026', 'docs'),
    ...Object.entries(tree.files!).flatMap(([folder_id, files]) =>
      files.map((file) => ({ id: 'e-' + file.id, type: 'x', entityType: 'file', entityId: file.id, file: { folder_id, state: 'live', ...file } }))),
  ];
  await page.route('**/api/changes*', (r) => {
    state.feed++;
    if (state.feedStatus) return r.fulfill({ status: state.feedStatus, json: { detail: 'no' } });
    const after = new URL(r.request().url()).searchParams.get('after');
    return r.fulfill({ json: { changes: after ? [] : changes, cursor: '01J00000000000000000000001', hasMore: false } });
  });
  const gate = async (r: Parameters<Parameters<Page['route']>[1]>[0]) => {
    await state.hold;
    if (state.status) return r.fulfill({ status: state.status, json: { detail: 'no' } }).catch(() => {});
    return r.fallback().catch(() => {});
  };
  for (const url of ['**/api/reads', '**/api/sites']) await page.route(url, gate);
  await page.route('**/api/me', async (r) => {
    await state.hold;
    if (state.status) return r.fulfill({ status: state.status, json: { detail: 'no' } }).catch(() => {});
    return r.fulfill({ json: { principal: state.me, user: { name: state.me, email: state.me + '@example.com' } } }).catch(() => {});
  });
  return { log, state };
}
const open = (page: Page, folder = 'root') => page.goto('/v2/documents?space=home&folder=' + folder);
const link = (page: Page, name: string) => page.getByRole('link', { name: new RegExp(name) });
const kept = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number>((done) => {
        const ask = indexedDB.open('canopy-tree');
        // Not there yet: looking must not make it.
        ask.onupgradeneeded = () => ask.transaction!.abort();
        ask.onerror = () => done(-1);
        ask.onsuccess = () => {
          const count = ask.result.transaction('files').objectStore('files').count();
          count.onsuccess = () => (ask.result.close(), done(count.result));
        };
      }),
  );
const never = new Promise<void>(() => {});

test.describe('A folder seen in the change feed is drawn before the server answers', () => {
  test('a folder never opened, with the way to it, while its reads are held', async ({ page }) => {
    const { state, log } = await setup(page);
    await open(page);
    await expect(link(page, 'Invoices')).toBeVisible();
    await expect.poll(() => kept(page)).toBe(5);
    let answer!: () => void;
    state.hold = new Promise((done) => (answer = done));
    const before = log.reads.length;
    await link(page, 'Invoices').click();
    await link(page, '2026').click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('2026');
    await expect(link(page, 'Kitchen roof')).toBeVisible();
    // A phone has the step up only, a wider page every level.
    await expect(page.getByRole('link', { name: 'Up to Invoices' })).toBeVisible();
    expect(log.reads.length).toBe(before);
    // Looking only: nothing can be changed until the space has said it may be.
    await page.getByRole('button', { name: /Actions for Kitchen roof|Actions for Roof/ }).click();
    await expect(page.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Rename' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    answer();
    await expect(page.getByRole('button', { name: 'New', exact: true })).toBeVisible();
  });

  test('a reload, before it is known who is signed in', async ({ page }) => {
    const { state } = await setup(page);
    await open(page, 'y26');
    await expect(link(page, 'Kitchen roof')).toBeVisible();
    await expect.poll(() => kept(page)).toBe(5);
    let answer!: () => void;
    state.hold = new Promise((done) => (answer = done));
    await page.reload();
    await expect(link(page, 'Kitchen roof')).toBeVisible();
    // A phone has the step up only, a wider page every level.
    await expect(page.getByRole('link', { name: 'Up to Invoices' })).toBeVisible();
    // The answer that says the same does not start the page over.
    await page.evaluate(() => ((document.querySelector('.documents') as HTMLElement).dataset.mine = 'yes'));
    answer();
    await expect(page.getByRole('button', { name: 'New', exact: true })).toBeVisible();
    await expect(page.locator('.documents[data-mine=yes]')).toBeVisible();
  });

  test('the live answer wins', async ({ page }) => {
    const { state } = await setup(page);
    await open(page);
    await expect.poll(() => kept(page)).toBe(5);
    let answer!: () => void;
    state.hold = new Promise((done) => (answer = done));
    const was = tree.files!.y26!;
    tree.files!.y26 = [{ id: 'f9', name: 'Newer.txt', updated_at: '2026-06-18T12:00:00Z' }];
    try {
      await open(page, 'y26');
      await expect(link(page, 'Kitchen roof')).toBeVisible();
      answer();
      await expect(link(page, 'Newer.txt')).toBeVisible();
      await expect(link(page, 'Kitchen roof')).toHaveCount(0);
    } finally {
      tree.files!.y26 = was;
    }
  });
});

test.describe('What is kept goes when it may no longer be seen', () => {
  test.beforeEach(async ({ page }, info) => {
    const { state } = await setup(page);
    (info as unknown as { state: typeof state }).state = state;
    await open(page, 'y26');
    await expect.poll(() => kept(page)).toBe(5);
  });
  const stateOf = (info: object) => (info as { state: Awaited<ReturnType<typeof setup>>['state'] }).state;

  test('a session that ended: sign-in now, and nothing on the next reload', async ({ page }, info) => {
    const state = stateOf(info);
    state.status = 401;
    await page.reload();
    await expect(page.getByText('Sign in to Canopy')).toBeVisible();
    await expect(link(page, 'Kitchen roof')).toHaveCount(0);
    await expect.poll(() => kept(page)).toBe(0);
    state.hold = never;
    await page.reload();
    await page.waitForTimeout(700);
    await expect(link(page, 'Kitchen roof')).toHaveCount(0);
  });

  test('a space that refuses', async ({ page }, info) => {
    stateOf(info).feedStatus = 403;
    await page.reload();
    await expect.poll(() => kept(page)).toBe(0);
  });

  test('another person in this browser', async ({ page }, info) => {
    const state = stateOf(info);
    state.me = 'bo';
    state.feedStatus = 500;
    await page.reload();
    await expect.poll(() => kept(page)).toBe(0);
  });

  test('signing out in another tab', async ({ page, context }) => {
    const other = await context.newPage();
    await setup(other);
    await other.goto('/v2/documents?space=home&folder=y26');
    await expect(link(other, 'Kitchen roof')).toBeVisible();
    await other.locator('sub-user-menu').first().evaluate((el) => el.dispatchEvent(new CustomEvent('sub-sign-out', { cancelable: true })));
    await expect.poll(() => kept(page).catch(() => -1)).toBe(0);
    await expect(link(page, 'Kitchen roof')).toHaveCount(0);
  });
});
