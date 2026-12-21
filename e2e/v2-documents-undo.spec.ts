/** A file deleted at once with an Undo, a folder that is here before the storage has it, and a folder delete tried again. */
import { expect, test, type Page } from '@playwright/test';
import { deploy } from './deploy';
import { change, mockDrive, sampleFiles, type Mock, openFolder } from './documents-mock';
import { v2Menu } from './support';

const storage = { provider: 'canopy.s3', canUpload: true };
const open = (page: Page, folder = 'docs') => page.goto('/v2/documents?space=home&folder=' + folder);
const row = (page: Page, name: string) => page.getByRole('row', { name: new RegExp(name) });
const link = (page: Page, name: string) => page.locator('.item-name').getByRole('link', { name: new RegExp(name) });
const menu = (page: Page, name: string) => page.getByRole('button', { name: 'Actions for ' + name }).click();
const choose = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true }).click();
const dialog = (page: Page) => page.getByRole('dialog');
const status = (page: Page) => page.locator('.source-changes');
const notes = (page: Page) => page.locator('.corner-notes');
const undo = (page: Page, name = 'Budget.xlsx') => notes(page).getByRole('button', { name: `Undo deleting ${name}` });
const panel = (page: Page) => page.getByRole('complementary', { name: 'Document' });
const ASKED = 'DELETE /api/files/f4?confirm=delete-after-undo ';
const DISMISSED = 'POST /api/source/changes/undo-f4 {"answer":"dismiss"}';
const shots = process.env.SHOTS;
const shot = async (page: Page, name: string) => {
  if (shots) await page.screenshot({ path: `${shots}/${page.viewportSize()!.width < 768 ? 'mobile' : 'desktop'}-${name}.png`, animations: 'disabled' });
};

async function start(page: Page, over: Partial<Mock> = {}) {
  const mock: Mock = { source: storage, files: { docs: [...sampleFiles] }, changes: [], ...over };
  return { mock, log: await mockDrive(page, mock) };
}
async function remove(page: Page, name = 'Budget.xlsx') {
  await menu(page, name);
  await choose(page, 'Delete');
}

test.describe('One file is deleted at once, with Undo', () => {
  test('from its row: no dialog, off the list, and Undo brings it back', async ({ page }) => {
    const { log } = await start(page);
    await open(page);
    await remove(page);
    await expect(notes(page)).toContainText('“Budget.xlsx” is being deleted from the storage.');
    await expect(dialog(page)).toHaveCount(0);
    await expect(row(page, 'Budget.xlsx')).toHaveCount(0);
    await expect(row(page, 'Garden sketch')).toHaveCount(1);
    expect(log.writes).toEqual([ASKED]);
    await shot(page, 'undo');
    await undo(page).click();
    await expect(notes(page)).toContainText('“Budget.xlsx” was kept. Nothing was deleted.');
    await expect(row(page, 'Budget.xlsx')).toHaveCount(1);
    expect(log.writes).toEqual([ASKED, DISMISSED]);
    await shot(page, 'undone');
  });

  test('a new version does not reload the offer away', async ({ page }) => {
    await start(page);
    await open(page);
    await page.waitForLoadState('networkidle');
    const state = await deploy(page);
    await remove(page);
    await expect(undo(page)).toBeVisible();
    await v2Menu(page);
    await page.getByRole('link', { name: 'Calendar', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Canopy has been updated.' })).toBeVisible();
    expect(state.loads).toBe(0);
    await expect(undo(page)).toBeVisible();
  });

  test('nor an Undo still finding out which delete it is', async ({ page }) => {
    await start(page);
    let deleted = () => {};
    const slow = new Promise<void>((done) => (deleted = done));
    await page.route('**/api/files/f4?*', async (r) => {
      if (r.request().method() !== 'DELETE') return r.fallback();
      await slow;
      await r.fulfill({ json: {} });
    });
    await open(page);
    await page.waitForLoadState('networkidle');
    const state = await deploy(page);
    await remove(page);
    await page.route('**/api/source/changes', () => {});
    const looked = page.waitForRequest('**/api/source/changes');
    await undo(page).click();
    await looked;
    const answered = page.waitForResponse((r) => r.request().method() === 'DELETE');
    deleted();
    await answered;
    await v2Menu(page);
    await page.getByRole('link', { name: 'Calendar', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Canopy has been updated.' })).toBeVisible();
    expect(state.loads).toBe(0);
  });

  test('nor the way back shown in the folder', async ({ page }) => {
    await start(page, { changes: [change({ id: 'undo-f4', op: 'delete', name: 'Budget.xlsx', entityId: 'f4', undo: true })] });
    await open(page);
    await expect(undo(page)).toBeVisible();
    await page.waitForLoadState('networkidle');
    const state = await deploy(page);
    await link(page, 'Garden sketch').click();
    await expect(page.getByRole('alert').filter({ hasText: 'Canopy has been updated.' })).toBeVisible();
    expect(state.loads).toBe(0);
  });

  for (const [how, over, button] of [
    ['waits for its upload', {}, 'Undo deleting Budget.xlsx'],
    ['waits for an upload that is tried again', { error: 'Its upload did not reach the storage: no answer.' }, 'Cancel'],
  ] as const)
    test(`nor the way back for a delete that ${how}, which still works after`, async ({ page }) => {
      const { log } = await start(page, { changes: [change({ id: 'undo-f4', op: 'delete', name: 'Budget.xlsx', entityId: 'f4', undo: true, waiting: true, ...over })] });
      await open(page);
      const back = (button === 'Cancel' ? status(page) : notes(page)).getByRole('button', { name: button });
      await expect(back).toBeVisible();
      await page.waitForLoadState('networkidle');
      const state = await deploy(page);
      await link(page, 'Garden sketch').click();
      await expect(page.getByRole('alert').filter({ hasText: 'Canopy has been updated.' })).toBeVisible();
      expect(state.loads).toBe(0);
      // On a phone the panel covers the list.
      await page.getByRole('button', { name: 'Close', exact: true }).click();
      await back.click();
      await expect.poll(() => log.writes).toEqual([DISMISSED]);
    });

  test('by keyboard: focus goes to Undo, and back to the row', async ({ page }) => {
    await start(page);
    await open(page);
    await remove(page);
    await expect(undo(page)).toBeFocused();
    await expect(notes(page)).toHaveAttribute('role', 'status');
    await page.keyboard.press('Enter');
    await expect(link(page, 'Budget.xlsx')).toBeFocused();
  });

  test('when the time is over the offer goes, focus moves on, and the file stays off the list', async ({ page }) => {
    await page.clock.install();
    const { mock, log } = await start(page);
    await open(page);
    await remove(page);
    await expect(undo(page)).toBeFocused();
    await page.clock.runFor(9_000);
    await expect(undo(page)).toBeVisible();
    mock.changes = mock.changes!.map((c) => ({ ...c, undo: false }));
    await page.clock.runFor(1_500);
    await expect(undo(page)).toHaveCount(0);
    await expect(link(page, 'Garden sketch')).toBeFocused();
    await page.clock.runFor(5_000);
    await expect(status(page)).toContainText('Deleting “Budget.xlsx” on the storage…');
    await expect(row(page, 'Budget.xlsx')).toHaveCount(0);
    mock.files!.docs = sampleFiles.filter((f) => f.id !== 'f4');
    mock.gone = ['f4'];
    mock.changes = [];
    await page.clock.runFor(5_000);
    await expect(notes(page)).toContainText('Deleted “Budget.xlsx” on the storage.');
    await page.clock.runFor(80_000);
    await expect(row(page, 'Budget.xlsx')).toHaveCount(0);
    expect(log.writes).toEqual([ASKED]);
  });

  test('from the panel, which closes; Undo is still there', async ({ page }) => {
    const { log } = await start(page);
    await open(page);
    await link(page, 'Budget.xlsx').click();
    await panel(page).getByRole('group', { name: 'Document sections' }).getByRole('button', { name: 'Details', exact: true }).click();
    await panel(page).getByRole('button', { name: 'Actions', exact: true }).click();
    await choose(page, 'Delete');
    await expect(panel(page)).toHaveCount(0);
    await expect(row(page, 'Budget.xlsx')).toHaveCount(0);
    await expect(undo(page)).toBeFocused();
    await undo(page).click();
    await expect(row(page, 'Budget.xlsx')).toHaveCount(1);
    expect(log.writes).toEqual([ASKED, DISMISSED]);
  });

  test('from its own page, which goes to the folder; Undo is still there', async ({ page }) => {
    const { log } = await start(page);
    await page.goto('/v2/documents?space=home&file=f4');
    await page.getByRole('button', { name: 'Actions', exact: true }).click();
    await choose(page, 'Delete');
    await expect(page).toHaveURL(/folder=docs/);
    await undo(page).click();
    await expect(row(page, 'Budget.xlsx')).toHaveCount(1);
    expect(log.writes).toEqual([ASKED, DISMISSED]);
  });

  test('two files, each with its own', async ({ page }) => {
    const { mock } = await start(page);
    await open(page);
    await remove(page);
    await expect(undo(page)).toBeVisible();
    await remove(page, 'Reading list.txt');
    await expect(undo(page, 'Reading list.txt')).toBeVisible();
    await undo(page).click();
    await expect(row(page, 'Budget.xlsx')).toHaveCount(1);
    await expect(row(page, 'Reading list.txt')).toHaveCount(0);
    expect(mock.changes!.map((c) => c.entityId)).toEqual(['f3']);
  });

  test('after a reload the way back is in the folder', async ({ page }) => {
    const { log } = await start(page);
    await open(page);
    await remove(page);
    await expect(undo(page)).toBeVisible();
    await page.reload();
    await expect(row(page, 'Garden sketch')).toHaveCount(1);
    await expect(row(page, 'Budget.xlsx')).toHaveCount(0);
    await undo(page).click();
    await expect(row(page, 'Budget.xlsx')).toHaveCount(1);
    expect(log.writes).toEqual([ASKED, DISMISSED]);
  });

  test('one still uploading has an Undo for as long as the upload takes, and no second way back', async ({ page }) => {
    const waits = change({ id: 'undo-f4', op: 'delete', name: 'Budget.xlsx', entityId: 'f4', undo: true, waiting: true });
    const { mock, log } = await start(page, { changes: [waits] });
    await open(page);
    await expect(notes(page)).toContainText('“Budget.xlsx” is still uploading. It is deleted when the storage has it.');
    await expect(row(page, 'Budget.xlsx')).toHaveCount(0);
    await expect(notes(page).getByRole('button')).toHaveCount(1);
    await expect(status(page).getByRole('button')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await undo(page).click();
    await expect.poll(() => log.writes).toEqual([DISMISSED]);
    await expect(row(page, 'Budget.xlsx')).toHaveCount(1);
    // One whose upload failed is on the list again, and says why it was not deleted.
    mock.changes = [{ ...waits, state: 'failed', waiting: false, undo: false, canRetry: true, error: 'Its upload did not reach the storage: refused.' }];
    await page.reload();
    await expect(status(page).getByRole('alert')).toContainText('“Budget.xlsx” was not deleted. Its upload did not reach the storage: refused.');
    await expect(row(page, 'Budget.xlsx')).toHaveCount(1);
  });

  test('an Undo that comes too late says so', async ({ page }) => {
    await start(page, { tooLate: true });
    await open(page);
    await remove(page);
    await undo(page).click();
    await expect(notes(page).getByRole('alert')).toContainText('“Budget.xlsx” could not be kept. It is too late to undo.');
    await expect(row(page, 'Budget.xlsx')).toHaveCount(0);
    await notes(page).getByRole('button', { name: 'Dismiss' }).click();
    await expect(notes(page).getByRole('alert')).toHaveCount(0);
  });

  test('when Canopy can’t be reached the file is back, and it is said', async ({ page }) => {
    await start(page, { unreachable: true });
    await open(page);
    await remove(page);
    await expect(notes(page).getByRole('alert')).toContainText('Canopy did not answer, so “Budget.xlsx” may still be deleted.');
    await expect(row(page, 'Budget.xlsx')).toHaveCount(1);
  });

  test('Undo does not wait for a slow answer to the delete', async ({ page }) => {
    let answer = () => {};
    const { log } = await start(page, { slow: new Promise<void>((done) => (answer = done)) });
    await open(page);
    await remove(page);
    await undo(page).click();
    await expect(notes(page)).toContainText('“Budget.xlsx” was kept.');
    expect(log.writes).toEqual([ASKED, DISMISSED]);
    await expect(row(page, 'Budget.xlsx')).toHaveCount(1);
    // And the answer, when it comes, takes nothing away again.
    answer();
    await page.waitForTimeout(500);
    await expect(row(page, 'Budget.xlsx')).toHaveCount(1);
    await expect(undo(page)).toHaveCount(0);
  });

  for (const [how, then] of [['the storage refused', 'failed'], ['someone undid it elsewhere', 'gone']] as const)
    test(`the file is back on the list when ${how}`, async ({ page }) => {
      const { mock } = await start(page);
      await open(page);
      await remove(page);
      await expect(undo(page)).toBeVisible();
      await expect(row(page, 'Budget.xlsx')).toHaveCount(0);
      mock.changes = then === 'gone' ? [] : mock.changes!.map((c) => ({ ...c, state: 'failed', error: 'The storage said no.', canRetry: true, undo: false }));
      await expect(link(page, 'Budget.xlsx')).toHaveCount(1, { timeout: 8000 });
      await expect(undo(page)).toHaveCount(0);
    });

  test('Undo can be reached with another document open', async ({ page }) => {
    const { log } = await start(page);
    await open(page);
    await remove(page);
    await expect(undo(page)).toBeVisible();
    await link(page, 'Garden sketch').click();
    await expect(panel(page)).toBeVisible();
    await undo(page).click();
    await expect(notes(page)).toContainText('was kept');
    expect(log.writes).toEqual([ASKED, DISMISSED]);
  });

  test('not while a fact is being written on the file’s own page: that is asked about', async ({ page }) => {
    const { log } = await start(page);
    await page.goto('/v2/documents?space=home&file=f4');
    await expect(page.getByRole('button', { name: 'Actions', exact: true })).toBeVisible();
    // The form as the page shows it; its own specs are with Memory.
    await page.evaluate(() => document.getElementById('page')!.querySelector('.documents')!.insertAdjacentHTML('beforeend', '<fieldset class="fact-form"><input value="half a fact"></fieldset>'));
    await page.getByRole('button', { name: 'Actions', exact: true }).click();
    await choose(page, 'Delete');
    await expect(dialog(page)).toContainText('You have written something about it that is not saved.');
    expect(log.writes).toEqual([]);
  });

  test('not for one with a version the storage never got: that is asked about', async ({ page }) => {
    const { log } = await start(page, { unsent: ['f4'] });
    await open(page);
    await remove(page);
    await expect(dialog(page)).toContainText('It has a version that never reached the storage.');
    await expect(notes(page)).toBeEmpty();
    await shot(page, 'never-sent');
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(row(page, 'Budget.xlsx')).toHaveCount(1);
    expect(log.writes).toEqual([]);
  });
});

test.describe('A new folder is in Canopy at once', () => {
  const made = (over = {}) => change({ op: 'create-folder', kind: 'folder', name: 'Trip photos', entityId: 'trip', parentId: 'root', ...over });

  test('and takes a photo while the storage has not heard of it', async ({ page }) => {
    const { mock, log } = await start(page, { folders: { root: [] }, files: { root: [] } });
    await open(page, 'root');
    await page.getByRole('button', { name: 'New', exact: true }).click();
    await choose(page, 'New folder');
    await dialog(page).getByLabel('Folder name').fill('Trip photos');
    mock.folders!.root = [{ id: 'trip', name: 'Trip photos' }];
    mock.changes = [made()];
    await dialog(page).getByRole('button', { name: 'Create folder' }).click();
    await openFolder(link(page, 'Trip photos'));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Trip photos');
    // Nothing is in the way of it, and nobody is told to wait.
    await expect(status(page)).toHaveText('');
    await menu(page, 'Trip photos');
    await expect(page.getByRole('menuitem', { name: 'Rename' })).not.toHaveAttribute('aria-disabled', 'true');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'New', exact: true }).click();
    const chooser = page.waitForEvent('filechooser');
    await choose(page, 'Upload files');
    mock.files!.trip = [{ id: 'p1', name: 'IMG_0001.jpg', updated_at: '2026-06-20T10:00:00Z' }];
    await (await chooser).setFiles({ name: 'IMG_0001.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('synthetic') });
    await expect(page.getByRole('region', { name: 'Uploads' })).toContainText('1 of 1 uploaded');
    expect(log.uploads).toEqual(['IMG_0001.jpg']);
    await expect(link(page, 'IMG_0001.jpg')).toBeVisible();
  });

  test('a name taken on the storage is said on the folder, and another can be picked', async ({ page }) => {
    const { log } = await start(page, {
      folders: { root: [{ id: 'trip', name: 'Trip photos' }] },
      changes: [made({ state: 'failed', taken: true, error: 'A file called ‘Trip photos’ already exists there.' })],
    });
    await open(page, 'root');
    await expect(link(page, 'Trip photos')).toContainText('Not on the storage');
    await expect(status(page).getByRole('alert')).toContainText('The folder “Trip photos” is in Canopy, but not on the storage. A file called');
    await shot(page, 'name-taken');
    await status(page).getByRole('button', { name: 'Pick another name' }).click();
    await expect(dialog(page).getByLabel('Folder name')).toHaveValue('Trip photos');
    await dialog(page).getByLabel('Folder name').fill('Trip');
    await dialog(page).getByRole('button', { name: 'Try with this name' }).click();
    await expect.poll(() => log.writes).toEqual(['POST /api/source/changes/c-create-folder-Trip photos {"answer":"retry","name":"Trip"}'.replace('Trip photos ', 'Trip%20photos ')]);
  });

  test('one that could not be made can be used as it is, and one that was there already is said to be', async ({ page }) => {
    const { mock } = await start(page, { folders: { root: [{ id: 'trip', name: 'Trip photos' }] }, changes: [made({ state: 'failed', error: 'The storage did not answer.' })] });
    await open(page, 'root');
    await expect(status(page).getByRole('alert')).toContainText('You can use it as it is: its first file makes it there.');
    mock.changes = [made({ state: 'failed', canRetry: false, made: true, error: 'The storage already had a folder called ‘Trip photos’.' })];
    await page.reload();
    await expect(status(page)).toContainText('The storage already had a folder');
    await expect(status(page).locator('wa-button')).toHaveText(['Dismiss']);
    await expect(link(page, 'Trip photos')).not.toContainText('Not on the storage');
  });

  test('deleting one that is only here says so', async ({ page }) => {
    const { log } = await start(page, {
      folders: { root: [{ id: 'trip', name: 'Trip photos' }] }, contents: { trip: { files: 0, folders: 0, copies: 0, objects: 1, here: true, seen: 's1' } },
    });
    await open(page, 'root');
    await remove(page, 'Trip photos');
    await expect(dialog(page)).toContainText('It is empty, and only in Canopy: the storage Home is connected to has not got it.');
    await shot(page, 'only-here');
    await dialog(page).getByRole('button', { name: 'Delete', exact: true }).click();
    await expect.poll(() => log.writes).toEqual(['DELETE /api/folders/trip?confirm=delete-for-good&seen=s1 ']);
  });
});

test('a folder delete that failed is asked about again, with what the folder holds now', async ({ page }) => {
  const { mock, log } = await start(page, {
    contents: { trips: { files: 3, folders: 0, copies: 0, objects: 3, seen: 'now' } },
    changes: [change({ op: 'delete', kind: 'folder', name: 'Trips', entityId: 'trips', parentId: 'root', state: 'failed', error: 'The storage did not answer.' })],
    refuse: ['trips'],
  });
  await open(page, 'root');
  await status(page).getByRole('button', { name: 'Try again' }).click();
  await expect(dialog(page)).toContainText('It holds 3 files, deleted with it.');
  expect(log.writes).toEqual([]);
  await shot(page, 'folder-again');
  // Refused: the folder is back on the list, the reason is in the corner, and the same yes can be given again.
  await dialog(page).getByRole('button', { name: 'Delete from the storage' }).click();
  await expect(dialog(page)).toHaveCount(0);
  const refused = page.locator('.corner-note', { hasText: 'was not deleted' });
  await expect(refused).toContainText('You may not change this');
  mock.refuse = [];
  await refused.getByRole('button', { name: 'Try again' }).click();
  await expect.poll(() => log.writes).toEqual(['DELETE /api/folders/trips?confirm=delete-for-good&seen=now ']);
});

test('and where it holds something else by the time of the yes, the new count is shown', async ({ page }) => {
  const { mock } = await start(page, { contents: { trips: { files: 3, folders: 0, copies: 0, objects: 3, seen: 'then' } } });
  await open(page, 'root');
  await remove(page, 'Trips');
  await expect(dialog(page)).toContainText('It holds 3 files');
  await page.route('**/api/folders/trips?*', (r) => r.fulfill({ status: 412, contentType: 'application/problem+json', json: { detail: 'Nothing was deleted. ‘Trips’ holds something else than when you confirmed.' } }));
  mock.contents!.trips = { files: 4, folders: 0, copies: 0, objects: 4, seen: 'now' };
  await dialog(page).getByRole('button', { name: 'Delete from the storage' }).click();
  // The folder is back, and the new count is asked about before anything goes.
  const note = page.locator('.corner-note', { hasText: 'Nothing was deleted.' });
  await expect(note).toBeVisible();
  await note.getByRole('button', { name: 'Count again' }).click();
  await expect(dialog(page)).toContainText('It holds 4 files');
});
