import { createHash } from 'node:crypto';
import { expect, test, type BrowserContext, type Page, type Route } from '@playwright/test';
import { mockDrive, sampleFiles, type Mock, openFolder } from './documents-mock';
import { newItem, openNew } from './support';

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
    /** Holds only what a folder lists; the folder itself is answered. */
    lists: undefined as Promise<void> | undefined,
    listStatus: 0,
    readStatus: 0,
    /** How held reads asked from now on are answered. The ones already on their way keep theirs. */
    next: 0,
    /** Holds the space's word on who reads it. */
    changes: undefined as Promise<void> | undefined,
    sessionStatus: 0,
    spaceStatus: 0,
    reset: false,
    pages: 0,
    asked: 0,
    /** The feed says what a copy holds, as a space since #514 PR 4 does; off, it answers as one from before. */
    says: false,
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
    // As `treeHolds` works it out: the ids of every folder and file the person may see now.
    const holds = () => createHash('sha256').update(JSON.stringify([folders().map((f) => f.id).sort(), files().map((f) => f.id).sort()])).digest('hex');
    const json = { viewer: state.me, changes: [], cursor: ULID + '1', hasMore: false, reset: state.reset, ...(state.says ? { holds: holds() } : {}) };
    await state.changes;
    return status ? refuse(r, status) : r.fulfill({ json }).catch(() => {});
  });
  await page.route('**/api/reads', async (r) => {
    const listing = /drive\/list-folder/.test(r.request().postData() ?? '');
    const judged = state.reads || (listing && state.lists) ? state.next : 0;
    await state.reads;
    if (listing) await state.lists;
    const status = judged || state.sessionStatus || state.spaceStatus || state.readStatus || (listing && state.listStatus);
    return status ? refuse(r, status) : r.fallback().catch(() => {});
  });
  await page.route('**/api/me', (r) =>
    state.sessionStatus ? refuse(r, state.sessionStatus) : r.fulfill({ json: { principal: state.me, user: { name: state.me, email: state.me + '@example.com' } } }));
  return { log, state };
}
const open = (page: Page, folder = 'root') => page.goto('/documents?space=home&folder=' + folder);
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
    await openFolder(link(page, 'Invoices'));
    await openFolder(link(page, '2026'));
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
    await mayAdd(page);
    await expect(roof(page)).toBeVisible();
  });

for (const [kind, source, boxes] of [['takes changes', { provider: 'canopy.s3', canUpload: true }, 1], ['is only read', { provider: 'canopy.a3docs', canUpload: false }, 0]] as const)
  test(`a space that ${kind}: the names stay where they are when it says what may be done`, async ({ page }) => {
    const { state } = await setup(page, { source });
    const box = page.locator('sub-entity-table thead wa-checkbox');
    await open(page);
    await expect(link(page, 'Invoices')).toBeVisible();
    await expect(box).toHaveCount(boxes);
    await ready(page, state);
    const { held, open: answer } = gate();
    state.reads = held;
    await openFolder(link(page, 'Invoices'));
    await openFolder(link(page, '2026'));
    await expect(roof(page)).toBeVisible();
    await expect(box).toHaveCount(boxes);
    const before = await roof(page).boundingBox();
    // Something can be ticked before that, and nothing is offered for it.
    if (boxes) {
      await box.click();
      await expect(page.locator('.selection-bar')).toHaveCount(0);
      await box.click();
    }
    answer();
    await page.waitForTimeout(600);
    await expect(box).toHaveCount(boxes);
    expect((await roof(page).boundingBox())!.x).toBe(before!.x);
  });

/** The space has said what may be done here: New has files and folders to offer. */
async function mayAdd(page: Page) {
  await openNew(page);
  await expect(newItem(page, 'New folder')).toBeEnabled();
  await page.keyboard.press('Escape');
}

test('an empty folder is said to be empty, and takes no files yet', async ({ page }) => {
  const { state } = await setup(page);
  await open(page, 'docs');
  await ready(page, state);
  state.reads = never;
  await openFolder(link(page, '2027'));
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
    await openFolder(link(page, '2026'));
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
    await other.goto('/documents?space=home&folder=y26');
    await expect(roof(page)).toHaveCount(0);
    await expect.poll(() => kept(page)).toBe(0);
  });

  /** A folder whose 120 files are drawn from the copy while reads are held: all of them, or only its list's once the folder has answered. */
  async function listed(page: Page, what: 'folder' | 'list' | 'more') {
    const { state } = await setup(page);
    state.mock.files!.y26 = Array.from({ length: 120 }, (_, i) => ({ id: 'n' + i, name: `Note ${String(i).padStart(3, '0')}.txt`, updated_at: '2026-06-01T12:00:00Z' }));
    await open(page, 'docs');
    await expect.poll(() => kept(page)).toBe(121);
    const { held, open: answer } = gate();
    state[what === 'folder' ? 'reads' : 'lists'] = held;
    await openFolder(link(page, '2026'));
    await expect(link(page, 'Note 000')).toBeVisible();
    // Only the folder's own answer says what may be added.
    if (what !== 'folder') await mayAdd(page);
    if (what === 'more')
      await expect(async () => {
        await page.locator('sub-entity-table a').last().scrollIntoViewIfNeeded();
        await expect(link(page, 'Note 060')).toHaveCount(1, { timeout: 500 });
      }).toPass();
    return { state, answer };
  }
  /** Another tab of this browser, where the space or the session is lost. */
  async function lose(context: BrowserContext, how: 'refused' | 'signed out' | 'another login') {
    const other = await context.newPage();
    const { state } = await setup(other);
    if (how === 'refused') state.spaceStatus = 403;
    if (how === 'another login') state.me = 'bo';
    await other.goto('/documents?space=home&folder=y26');
    if (how !== 'signed out') return;
    await expect(roof(other)).toBeVisible();
    await other.locator('sub-user-menu').first().evaluate((el) => el.dispatchEvent(new CustomEvent('sub-sign-out', { cancelable: true })));
  }
  /** Whether a name of the copy is on the page at any moment from now on, however briefly. */
  const watchFor = (page: Page, names: string[]) =>
    page.evaluate((names) => {
      const seen = () => {
        const name = names.find((name) => document.body.textContent!.includes(name));
        if (name) (window as any).seenAgain = name;
      };
      new MutationObserver(seen).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
      seen();
    }, names);
  const held = { folder: 'all its reads are', list: 'the read of its list is', more: 'the read of more of its list is' };
  for (const how of ['refused', 'signed out', 'another login'] as const)
    for (const where of ['this tab', 'a tab already open'] as const)
      for (const what of ['folder', 'list', 'more'] as const)
        test(`${how}, in ${where}, while ${held[what]} held: gone at once, and not back with the late answer`, async ({ page, context }) => {
          const { state, answer } = await listed(page, what);
          // What was asked before is still answered with the names, only too late. What is asked from now on is refused.
          state.next = how === 'signed out' ? 401 : 403;
          if (where === 'a tab already open') {
            // The session is the browser's, so it has ended for this tab too: it goes to the sign-in page.
            if (how === 'signed out') state.sessionStatus = 401;
            await lose(context, how);
          } else if (how === 'refused') {
            state.spaceStatus = 403;
            await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
          } else if (how === 'signed out') {
            // Leaves the page open, where late answers can still reach it.
            await page.evaluate(() => (window as any).navigation.addEventListener('navigate', (e: Event) => e.preventDefault()));
            await page.locator('sub-user-menu').first().evaluate((el) => el.dispatchEvent(new CustomEvent('sub-sign-out', { cancelable: true })));
          } else {
            // Signing in as someone else loads the page anew. This one may not read the space.
            state.me = 'bo';
            state.spaceStatus = 403;
            await page.reload();
          }
          await expect(link(page, 'Note ')).toHaveCount(0);
          // Where the folder itself had been answered, its own name is not from the copy.
          const names = what === 'folder' ? ['Note 0', '2026', 'Invoices'] : ['Note 0'];
          for (const name of names) await expect(page.locator('body')).not.toContainText(name);
          await watchFor(page, names);
          answer();
          await page.waitForTimeout(600);
          expect(await page.evaluate(() => (window as any).seenAgain)).toBeUndefined();
          await expect(link(page, 'Note ')).toHaveCount(0);
        });
  test('also from a dialog opened on a row of the copy, after the list has answered', async ({ page, context }) => {
    const { state, answer } = await listed(page, 'list');
    await page.getByRole('button', { name: 'Actions for Note 000.txt' }).click();
    await page.getByRole('menuitem', { name: 'Rename' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Note 000');
    // The list answers, without that file, and is then held again.
    state.mock.files!.y26 = state.mock.files!.y26!.slice(1);
    answer();
    await expect(link(page, 'Note 001')).toBeVisible();
    await expect(link(page, 'Note 000')).toHaveCount(0);
    state.reads = never;
    await lose(context, 'refused');
    await expect(page.locator('body')).not.toContainText('Note 000');
  });
  test('also when the list cannot be read: that is said, and Refresh brings it back', async ({ page, context }) => {
    const { state, answer } = await listed(page, 'more');
    state.listStatus = 500;
    answer();
    const refresh = page.getByRole('button', { name: 'Refresh' }).first();
    await expect(refresh).toBeVisible();
    // Nothing was refused, so what the copy said is still there.
    await expect(link(page, 'Note 000')).toHaveCount(1);
    await lose(context, 'refused');
    await expect(link(page, 'Note ')).toHaveCount(0);
    await expect(refresh).toBeVisible();
    // Still so once the reads that the loss asked for have failed as well.
    await page.waitForTimeout(500);
    await expect(refresh).toBeVisible();
    await expect(link(page, 'Note ')).toHaveCount(0);
    state.listStatus = 0;
    await refresh.click();
    await expect(link(page, 'Note 000')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Refresh' })).toHaveCount(0);
  });
  test('also when nothing of the folder can be read: that is said, and Refresh brings it back', async ({ page, context }) => {
    const { state } = await setup(page);
    await open(page, 'docs');
    await ready(page, state);
    const { held, open: answer } = gate();
    state.reads = held;
    await openFolder(link(page, '2026'));
    await expect(roof(page)).toBeVisible();
    state.readStatus = 500;
    answer();
    const refresh = page.getByRole('button', { name: 'Refresh' }).first();
    await expect(refresh).toBeVisible();
    await expect(roof(page)).toBeVisible();
    await lose(context, 'refused');
    await expect(roof(page)).toHaveCount(0);
    await page.waitForTimeout(500);
    await expect(refresh).toBeVisible();
    state.readStatus = 0;
    await refresh.click();
    await expect(roof(page)).toBeVisible();
  });
  test('when someone else signs in in another tab', async ({ page, context }) => {
    await drawn(page);
    const other = await context.newPage();
    const { state } = await setup(other);
    state.me = 'bo';
    await other.goto('/documents?space=home&folder=y26');
    await expect(roof(other)).toBeVisible();
    await expect(roof(page)).toHaveCount(0);
  });
  test('when the person signs out in another tab', async ({ page, context }) => {
    await drawn(page);
    const other = await context.newPage();
    await setup(other);
    await other.goto('/documents?space=home&folder=y26');
    await expect(roof(other)).toBeVisible();
    await other.locator('sub-user-menu').first().evaluate((el) => el.dispatchEvent(new CustomEvent('sub-sign-out', { cancelable: true })));
    await expect(roof(page)).toHaveCount(0);
    await expect.poll(() => kept(page).catch(() => -1)).toBeLessThanOrEqual(0);
  });
});

test('who has access waits for the space to say who manages the folder', async ({ page }) => {
  const { state } = await setup(page);
  await open(page, 'docs');
  await ready(page, state);
  const { held, open: answer } = gate();
  state.reads = held;
  await openFolder(link(page, '2026'));
  await page.getByRole('button', { name: 'Actions for 2026' }).click();
  await page.getByRole('menuitem', { name: 'Who has access?' }).click();
  const dialog = page.getByRole('dialog', { name: 'Who has access?' });
  await expect(dialog.getByText('Loading folder grants…')).toBeVisible();
  await page.waitForTimeout(500);
  await expect(dialog.getByText(/Only managers/)).toHaveCount(0);
  answer();
  await expect(dialog.getByText(/^Direct on/)).toBeVisible();
  await expect(dialog.getByText(/^Inherited from/)).toBeVisible();
  await expect(dialog.getByText('Loading folder grants…')).toHaveCount(0);
  await expect(dialog.getByText(/Only managers/)).toHaveCount(0);
});

test('a folder opened right after a save is drawn once the copy has heard of it', async ({ page }) => {
  const { state } = await setup(page);
  await open(page, 'docs');
  await ready(page, state);
  const { held, open: hear } = gate();
  state.changes = held;
  await openNew(page);
  await newItem(page, 'New folder').click();
  const dialog = page.getByRole('dialog', { name: 'New folder' });
  await dialog.getByRole('textbox').fill('2028');
  const asked = state.asked;
  state.reads = never;
  await page.keyboard.press('Enter');
  await expect.poll(() => state.asked).toBeGreaterThan(asked);
  await expect(dialog).toHaveCount(0);
  await openFolder(link(page, '2026'));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('2026');
  // Long enough for the copy to have been drawn, had it been used.
  await page.waitForTimeout(500);
  await expect(roof(page)).toHaveCount(0);
  hear();
  await expect(roof(page)).toBeVisible();
});

test('without storage, Documents works as before', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, 'indexedDB', { get: () => undefined }));
  await setup(page);
  await open(page);
  await openFolder(link(page, 'Invoices'));
  await openFolder(link(page, '2026'));
  await expect(roof(page)).toBeVisible();
  await mayAdd(page);
});

test('on the worker: the space is read whole once, followed after a change, and drawn while the reads are held', async ({ page }) => {
  const { signIn, createFolder } = await import('./support');
  const asked: string[] = [];
  page.on('response', async (r) => /\/api\/(tree|changes)/.test(r.url()) && asked.push(r.status() + ' ' + new URL(r.url()).pathname));
  await signIn(page);
  const name = 'Kept ' + Date.now().toString(36);
  await createFolder(page, name);
  await page.goto('/documents?space=local-drive');
  await expect(link(page, name)).toBeVisible();
  await expect.poll(() => asked).toContain('200 /api/changes');
  expect(asked.filter((a) => a === '200 /api/tree')).toHaveLength(1);
  const { held, open: answer } = gate();
  await page.route('**/api/reads', async (r) => (await held, r.continue().catch(() => {})));
  await page.reload();
  await expect(link(page, name)).toBeVisible();
  await openFolder(link(page, name));
  await expect(page.getByText('This folder is empty.', { exact: true })).toBeVisible();
  expect(asked.filter((a) => a === '200 /api/tree')).toHaveLength(1);
  answer();
  await mayAdd(page);
});

test.describe('a folder the person may no longer see (#514)', () => {
  /** Takes `Invoices`, and all that is in it, out of what the person sees. The feed says nothing of it. */
  const hide = (mock: Mock) => {
    mock.folders!.root = mock.folders!.root!.filter((f) => f.id !== 'docs');
    delete mock.folders!.docs;
    delete mock.files!.y26;
  };

  test('goes from the copy and from every open tab, and is not read again while nothing changes', async ({ page }) => {
    const { state } = await setup(page);
    state.says = true;
    const other = await page.context().newPage();
    // The same space, as the other tab is told it.
    const there = await setup(other, { folders: state.mock.folders, files: state.mock.files, parents: state.mock.parents });
    there.state.says = true;
    await open(page);
    await ready(page, state);
    await open(other);
    await expect(link(other, 'Invoices')).toBeVisible();
    // A copy that holds what the space says is not read again.
    const pages = state.pages + there.state.pages;
    await page.reload();
    await expect(link(page, 'Invoices')).toBeVisible();
    await expect.poll(() => state.asked).toBeGreaterThan(1);
    expect(state.pages + there.state.pages).toBe(pages);

    hide(state.mock);
    await page.reload();
    await expect(link(page, 'Welcome')).toBeVisible();
    await expect(link(page, 'Invoices')).toHaveCount(0);
    await expect.poll(() => kept(page)).toBe(1);
    // Not reloaded: it is told by the one that found out.
    await expect(link(other, 'Invoices')).toHaveCount(0);
    await expect(link(other, 'Welcome')).toBeVisible();
  });

  test('a device that was away shows nothing of it, even while what is on screen is still being asked', async ({ page }) => {
    const { state } = await setup(page);
    state.says = true;
    await open(page);
    await ready(page, state);
    await page.goto('about:blank');
    hide(state.mock);
    // What a folder lists is held back: anything drawn now could only come from the copy.
    state.lists = never;
    await open(page, 'docs');
    await expect.poll(() => kept(page)).toBe(1);
    await expect(roof(page)).toHaveCount(0);
    await expect(page.getByText('2026')).toHaveCount(0);
  });
});
