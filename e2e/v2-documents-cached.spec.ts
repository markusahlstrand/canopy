import { expect, test, type Page, type Route } from '@playwright/test';
import { mockDrive, sampleFiles, type Mock } from './documents-mock';

/** Invented data. `docs` (Invoices) holds a folder `y26` (2026), which holds the sample files, and an empty one. */
const tree = (): Mock => ({
  folders: { root: [{ id: 'docs', name: 'Invoices' }], docs: [{ id: 'y26', name: '2026' }, { id: 'y27', name: '2027' }] },
  files: { root: [{ id: 'r1', name: 'Welcome.txt', updated_at: '2026-06-01T12:00:00Z' }], y26: [...sampleFiles] },
  parents: { y26: 'docs', y27: 'docs' },
});
const FILES = 5;
const ULID = '01J0000000000000000000000';
/** The space as the two reads of the copy tell it, and the answers a test can hold back or refuse. */
async function setup(page: Page, more: Partial<Mock> = {}) {
  const mock = { ...tree(), ...more };
  const log = await mockDrive(page, mock);
  const state = {
    mock,
    me: 'ada',
    /** Holds the reads of what is on screen. */
    reads: undefined as Promise<void> | undefined,
    /** Holds the space's word on who reads it. */
    changes: undefined as Promise<void> | undefined,
    sessionStatus: 0,
    spaceStatus: 0,
    reset: false,
    pages: 0,
    asked: 0,
  };
  const refuse = (r: Route, status: number) => r.fulfill({ status, json: { detail: 'no' } }).catch(() => {});
  const folders = () => Object.entries(mock.folders!).flatMap(([parent_id, list]) => list.map((f) => ({ parent_id, path: f.name, created_at: '', created_by: '', ...f })));
  const files = () => Object.entries(mock.files!).flatMap(([folder_id, list]) => list.map((f) => ({ folder_id, state: 'live', ...f })));
  await page.route('**/api/tree*', (r) => {
    state.pages++;
    const status = state.sessionStatus || state.spaceStatus;
    if (status) return refuse(r, status);
    state.reset = false;
    const second = new URL(r.request().url()).searchParams.has('after');
    return r.fulfill({ json: { viewer: state.me, folders: second ? [] : folders(), files: second ? files() : [], next: second ? null : 'folder:z', cursor: ULID + '1' } });
  });
  await page.route('**/api/changes*', async (r) => {
    state.asked++;
    const status = state.sessionStatus || state.spaceStatus;
    const json = { viewer: state.me, changes: [], cursor: ULID + '1', hasMore: false, reset: state.reset };
    await state.changes;
    return status ? refuse(r, status) : r.fulfill({ json }).catch(() => {});
  });
  await page.route('**/api/reads', async (r) => {
    await state.reads;
    const status = state.sessionStatus || state.spaceStatus;
    return status ? refuse(r, status) : r.fallback().catch(() => {});
  });
  await page.route('**/api/me', (r) =>
    state.sessionStatus ? refuse(r, state.sessionStatus) : r.fulfill({ json: { principal: state.me, user: { name: state.me, email: state.me + '@example.com' } } }));
  return { log, state };
}
const open = (page: Page, folder = 'root') => page.goto('/v2/documents?space=home&folder=' + folder);
const link = (page: Page, name: string) => page.getByRole('link', { name: new RegExp(name) });
const roof = (page: Page) => link(page, 'Kitchen roof');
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
/** The copy is here, and this page has been told it may show it. */
const ready = async (page: Page, state: { asked: number }) => {
  await expect.poll(() => kept(page)).toBe(FILES);
  await expect.poll(() => state.asked).toBeGreaterThan(0);
};
function gate() {
  let open!: () => void;
  const held = new Promise<void>((done) => (open = done));
  return { held, open };
}
const never = new Promise<void>(() => {});

for (const [kind, source] of [['an ordinary space', null], ['a connected space', { provider: 'canopy.s3', canUpload: true }]] as const)
  test(`${kind}: folders never opened are drawn, with the way to them, while their reads are held`, async ({ page }) => {
    const { state, log } = await setup(page, { source });
    await open(page);
    await expect(link(page, 'Invoices')).toBeVisible();
    await ready(page, state);
    const { held, open: answer } = gate();
    state.reads = held;
    const before = log.reads.length;
    await link(page, 'Invoices').click();
    await link(page, '2026').click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('2026');
    await expect(roof(page)).toBeVisible();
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
    await expect(roof(page)).toBeVisible();
  });

test('an empty folder is said to be empty, and takes no files yet', async ({ page }) => {
  const { state } = await setup(page);
  await open(page, 'docs');
  await ready(page, state);
  state.reads = never;
  await link(page, '2027').click();
  await expect(page.getByText('This folder is empty.', { exact: true })).toBeVisible();
});

test.describe('After a reload', () => {
  test('nothing is drawn until the space has answered, though the person is signed in; then the copy is', async ({ page }) => {
    const { state } = await setup(page);
    await open(page, 'y26');
    await ready(page, state);
    const { held, open: answer } = gate();
    state.reads = never;
    state.changes = held;
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toBeAttached();
    await page.waitForTimeout(700);
    await expect(roof(page)).toHaveCount(0);
    expect(await page.content()).not.toMatch(/Invoices|2026</);
    const { pages } = state;
    answer();
    await expect(roof(page)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Up to Invoices' })).toBeVisible();
    expect(state.pages).toBe(pages);
  });

  test('the live answer wins over the copy', async ({ page }) => {
    const { state } = await setup(page);
    await open(page);
    await ready(page, state);
    const { held, open: answer } = gate();
    state.reads = held;
    state.mock.files!.y26 = [{ id: 'f9', name: 'Newer.txt', updated_at: '2026-06-18T12:00:00Z' }];
    await open(page, 'y26');
    await expect(roof(page)).toBeVisible();
    answer();
    await expect(link(page, 'Newer.txt')).toBeVisible();
    await expect(roof(page)).toHaveCount(0);
  });

  test('a copy that can no longer be followed is read again, and not shown meanwhile', async ({ page }) => {
    const { state } = await setup(page);
    await open(page, 'y26');
    await ready(page, state);
    const { pages } = state;
    state.reset = true;
    state.mock.files!.y26 = [{ id: 'f9', name: 'Newer.txt', updated_at: '2026-06-18T12:00:00Z' }];
    state.reads = never;
    await page.reload();
    await expect(link(page, 'Newer.txt')).toBeVisible();
    await expect(roof(page)).toHaveCount(0);
    expect(state.pages).toBe(pages + 2);
  });

  test('a session that ended: sign-in, and nothing kept', async ({ page }) => {
    const { state } = await setup(page);
    await open(page, 'y26');
    await ready(page, state);
    state.sessionStatus = 401;
    await page.reload();
    await expect(page.getByText('Sign in to Canopy')).toBeVisible();
    await expect(roof(page)).toHaveCount(0);
    await expect.poll(() => kept(page)).toBe(0);
  });

  for (const status of [403, 404])
    test(`signed in, but the space answers ${status}: nothing shown, nothing kept`, async ({ page }) => {
      const { state } = await setup(page);
      await open(page, 'y26');
      await ready(page, state);
      state.spaceStatus = status;
      state.reads = never;
      await page.reload();
      await expect.poll(() => kept(page)).toBe(0);
      await expect(roof(page)).toHaveCount(0);
    });

  test('another person in this browser is shown nothing of the first one’s', async ({ page }) => {
    const { state } = await setup(page);
    await open(page, 'y26');
    await ready(page, state);
    state.me = 'bo';
    state.reads = never;
    state.changes = never;
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toBeAttached();
    await page.waitForTimeout(500);
    await expect(roof(page)).toHaveCount(0);
  });
});

test.describe('What is on screen from the copy goes', () => {
  /** A folder drawn from the copy alone: its own reads never answer. */
  async function drawn(page: Page) {
    const { state } = await setup(page);
    await open(page, 'docs');
    await ready(page, state);
    state.reads = never;
    await link(page, '2026').click();
    await expect(roof(page)).toBeVisible();
    return state;
  }
  test('when the space refuses this tab', async ({ page }) => {
    const state = await drawn(page);
    state.spaceStatus = 403;
    // As when the person comes back to the tab.
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(roof(page)).toHaveCount(0);
    expect(await page.content()).not.toContain('Invoices');
    await expect.poll(() => kept(page)).toBe(0);
  });
  test('when the space refuses another tab', async ({ page, context }) => {
    await drawn(page);
    const other = await context.newPage();
    const { state } = await setup(other);
    state.spaceStatus = 403;
    await other.goto('/v2/documents?space=home&folder=y26');
    await expect(roof(page)).toHaveCount(0);
    await expect.poll(() => kept(page)).toBe(0);
  });
  test('when someone else signs in in another tab', async ({ page, context }) => {
    await drawn(page);
    const other = await context.newPage();
    const { state } = await setup(other);
    state.me = 'bo';
    await other.goto('/v2/documents?space=home&folder=y26');
    await expect(roof(other)).toBeVisible();
    await expect(roof(page)).toHaveCount(0);
  });
  test('when the person signs out in another tab', async ({ page, context }) => {
    await drawn(page);
    const other = await context.newPage();
    await setup(other);
    await other.goto('/v2/documents?space=home&folder=y26');
    await expect(roof(other)).toBeVisible();
    await other.locator('sub-user-menu').first().evaluate((el) => el.dispatchEvent(new CustomEvent('sub-sign-out', { cancelable: true })));
    await expect(roof(page)).toHaveCount(0);
    await expect.poll(() => kept(page).catch(() => -1)).toBeLessThanOrEqual(0);
  });
});

test('without storage, Documents works as before', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, 'indexedDB', { get: () => undefined }));
  await setup(page);
  await open(page);
  await link(page, 'Invoices').click();
  await link(page, '2026').click();
  await expect(roof(page)).toBeVisible();
  await expect(page.getByRole('button', { name: 'New', exact: true })).toBeVisible();
});

test('on the worker: the space is read whole once, followed after a change, and drawn while the reads are held', async ({ page }) => {
  const { signIn, createFolder } = await import('./support');
  await signIn(page);
  const name = 'Kept ' + Date.now().toString(36);
  await createFolder(page, name);
  const asked: string[] = [];
  page.on('response', async (r) => /\/api\/(tree|changes)/.test(r.url()) && asked.push(r.status() + ' ' + new URL(r.url()).pathname));
  await page.goto('/v2/documents?space=local-drive');
  await expect(link(page, name)).toBeVisible();
  await expect.poll(() => asked).toContain('200 /api/changes');
  expect(asked.filter((a) => a === '200 /api/tree')).toHaveLength(1);
  const { held, open: answer } = gate();
  await page.route('**/api/reads', async (r) => (await held, r.continue().catch(() => {})));
  await page.reload();
  await expect(link(page, name)).toBeVisible();
  await link(page, name).click();
  await expect(page.getByText('This folder is empty.', { exact: true })).toBeVisible();
  expect(asked.filter((a) => a === '200 /api/tree')).toHaveLength(1);
  answer();
  await expect(page.getByRole('button', { name: 'New', exact: true })).toBeVisible();
});
