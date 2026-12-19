/** Renaming, moving, deleting and making folders in a space whose files live at a source (#510). */
import { expect, test, type Page } from '@playwright/test';
import { change, mockDrive, sampleFiles, type Mock } from './documents-mock';

const storage = { provider: 'canopy.s3', canUpload: true };
const open = (page: Page, folder = 'docs') => page.goto('/v2/documents?space=home&folder=' + folder);
const row = (page: Page, name: string) => page.getByRole('row', { name: new RegExp(name) });
/** Its name and what is said under it. A cell is slotted in, so the row itself holds no text. */
const link = (page: Page, name: string) => page.locator('.item-name').getByRole('link', { name: new RegExp(name) });
const menu = (page: Page, name: string) => page.getByRole('button', { name: 'Actions for ' + name }).click();
const choose = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true }).click();
const dialog = (page: Page) => page.getByRole('dialog');
const bar = (page: Page) => page.locator('.selection-bar');
const status = (page: Page) => page.locator('.source-changes');
const many = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: 'm' + i, name: `Photo ${i + 10}.jpg`, updated_at: '2026-06-01T12:00:00Z' }));
/** Both projects: ticks on a phone, clicks on a desk. */
async function selectAll(page: Page) {
  await row(page, 'Photo 10').getByRole('gridcell').nth(1).click();
  await page.keyboard.press('ControlOrMeta+a');
}

test('a file is renamed on the storage first, and shows its new name once that is done', async ({ page }) => {
  const mock: Mock = { source: storage, files: { docs: [...sampleFiles] }, changes: [] };
  const log = await mockDrive(page, mock);
  await open(page);
  await menu(page, 'Budget.xlsx');
  await choose(page, 'Rename');
  await dialog(page).getByLabel('Name').fill('Budget 2027.xlsx');
  mock.changes = [change({ op: 'rename', name: 'Budget.xlsx', newName: 'Budget 2027.xlsx', entityId: 'f4' })];
  await dialog(page).getByRole('button', { name: 'Save name' }).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(log.writes).toEqual(['PATCH /api/files/f4 {"name":"Budget 2027.xlsx"}']);
  // On its way: the old name still stands, and nothing more can be asked of this file.
  await expect(link(page, 'Budget.xlsx')).toContainText('Renaming to Budget 2027.xlsx…');
  await expect(status(page)).toContainText('Renaming “Budget.xlsx” to “Budget 2027.xlsx” on the storage…');
  await menu(page, 'Budget.xlsx');
  await expect(page.getByRole('menuitem', { name: 'Delete' })).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');
  mock.files!.docs = sampleFiles.map((f) => (f.id === 'f4' ? { ...f, name: 'Budget 2027.xlsx' } : f));
  mock.changes = [];
  await expect(status(page)).toContainText('Renamed “Budget.xlsx” to “Budget 2027.xlsx” on the storage.');
  await expect(link(page, 'Budget 2027.xlsx')).not.toContainText('Renaming');
});

test('a change stopped elsewhere is not called done', async ({ page }) => {
  const mock: Mock = { source: storage, changes: [change({ op: 'move', name: 'Budget.xlsx', entityId: 'f4', toParentId: 'trips' })] };
  await mockDrive(page, mock);
  await open(page);
  await expect(link(page, 'Budget.xlsx')).toContainText('Moving…');
  mock.changes = [];
  await expect(link(page, 'Budget.xlsx')).not.toContainText('Moving…');
  await expect(status(page)).not.toContainText('Moved');
});

test('a new folder is asked of the storage', async ({ page }) => {
  const mock: Mock = { source: storage, changes: [] };
  const log = await mockDrive(page, mock);
  await open(page);
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await choose(page, 'New folder');
  await dialog(page).getByLabel('Folder name').fill('2027');
  mock.changes = [change({ op: 'create-folder', kind: 'folder', name: '2027', entityId: null })];
  await dialog(page).getByRole('button', { name: 'Create folder' }).click();
  await expect(status(page)).toContainText('Making the folder “2027” on the storage…');
  expect(log.writes).toEqual(['POST /api/folders/docs/folders {"name":"2027"}']);
});

test('a name that is taken is refused in the dialog, where another can be typed', async ({ page }) => {
  await mockDrive(page, { source: storage, refuse: ['f4'] });
  await open(page);
  await menu(page, 'Budget.xlsx');
  await choose(page, 'Rename');
  await dialog(page).getByLabel('Name').fill('Garden sketch.png');
  await dialog(page).getByRole('button', { name: 'Save name' }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('You may not change this');
  await expect(dialog(page).getByLabel('Name')).toHaveValue('Garden sketch.png');
  await expect(dialog(page).getByLabel('Name')).toBeEnabled();
});

test.describe('Deleting says what is lost', () => {
  test('a file Canopy holds a copy of', async ({ page }) => {
    const mock: Mock = { source: storage, files: { docs: [{ ...sampleFiles[3]!, current_version_id: 'v1' }] }, changes: [] };
    const log = await mockDrive(page, mock);
    await open(page);
    await menu(page, 'Budget.xlsx');
    await choose(page, 'Delete');
    await expect(dialog(page)).toContainText('from the storage Home is connected to');
    await expect(dialog(page)).toContainText('can’t be restored from Canopy’s trash');
    await expect(dialog(page)).toContainText('Canopy’s own copy goes to the trash, where you can download it for at least 30 days.');
    expect(log.writes).toEqual([]);
    mock.changes = [change({ op: 'delete', name: 'Budget.xlsx', entityId: 'f4' })];
    await dialog(page).getByRole('button', { name: 'Delete from the storage' }).click();
    await expect(link(page, 'Budget.xlsx')).toContainText('Deleting…');
    expect(log.writes).toEqual(['DELETE /api/files/f4?confirm=delete-for-good ']);
    mock.files!.docs = [];
    mock.changes = [];
    await expect(status(page)).toContainText('Deleted “Budget.xlsx” on the storage.');
    await expect(row(page, 'Budget.xlsx')).toHaveCount(0);
  });

  test('a file without a copy, and cancelling', async ({ page }) => {
    const log = await mockDrive(page, { source: storage });
    await open(page);
    await menu(page, 'Budget.xlsx');
    await choose(page, 'Delete');
    await expect(dialog(page)).toContainText('Canopy holds no copy, so nothing is kept.');
    await expect(dialog(page)).not.toContainText('30 days');
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog(page)).toHaveCount(0);
    expect(log.writes).toEqual([]);
  });

  test('a folder, with what is in it', async ({ page }) => {
    const mock: Mock = { source: storage, contents: { trips: { files: 12, folders: 2, copies: 5, objects: 13 } } };
    const log = await mockDrive(page, mock);
    await open(page, 'root');
    await menu(page, 'Trips');
    await choose(page, 'Delete');
    await expect(dialog(page)).toContainText('It holds 12 files and 2 folders, deleted with it.');
    await expect(dialog(page)).toContainText('Canopy holds a copy of 5 of the 12 files.');
    await expect(dialog(page)).toContainText('Nothing is kept of the rest.');
    await dialog(page).getByRole('button', { name: 'Delete from the storage' }).click();
    await expect.poll(() => log.writes).toEqual(['DELETE /api/folders/trips?confirm=delete-for-good ']);
  });

  test('the folder that is open goes back to the one above it', async ({ page }) => {
    await mockDrive(page, { source: storage });
    await open(page);
    await menu(page, 'Invoices');
    await choose(page, 'Delete');
    await dialog(page).getByRole('button', { name: 'Delete from the storage' }).click();
    await expect(page).toHaveURL(/folder=root/);
  });
});

test.describe('Limits are the source’s own, and shown first', () => {
  test('a folder with too much in it is neither moved nor renamed', async ({ page }) => {
    const mock: Mock = { source: storage, contents: { trips: { files: 41, folders: 0, copies: 0, objects: 41 } } };
    const log = await mockDrive(page, mock);
    await open(page, 'root');
    for (const [action, button, done] of [['Move', 'Move here', 'moved'], ['Rename', 'Save name', 'renamed']] as const) {
      await menu(page, 'Trips');
      await choose(page, action);
      await expect(dialog(page)).toContainText(`A folder with up to 40 files and folders in it can be ${done} from here.`);
      await expect(dialog(page).getByRole('alert')).toContainText(`“Trips” holds 41, so it has to be ${done} on the storage itself.`);
      await expect(dialog(page).getByRole('button', { name: button })).toBeDisabled();
      await dialog(page).getByRole('button', { name: 'Close' }).click();
    }
    expect(log.writes).toEqual([]);
  });

  test('a folder within it says the limit and can be renamed', async ({ page }) => {
    const log = await mockDrive(page, { source: storage, contents: { trips: { files: 40, folders: 0, copies: 0, objects: 40 } } });
    await open(page, 'root');
    await menu(page, 'Trips');
    await choose(page, 'Rename');
    await expect(dialog(page)).toContainText('up to 40 files and folders');
    await dialog(page).getByLabel('Name').fill('Journeys');
    await dialog(page).getByRole('button', { name: 'Save name' }).click();
    await expect.poll(() => log.writes).toEqual(['PATCH /api/folders/trips {"name":"Journeys"}']);
  });

  test('more than 20 items are not deleted at once', async ({ page }, info) => {
    test.skip(info.project.name === 'mobile', 'A keyboard selects all');
    const log = await mockDrive(page, { source: storage, files: { docs: many(21) } });
    await open(page);
    await selectAll(page);
    await expect(bar(page)).toContainText('21 selected');
    await expect(bar(page)).toContainText('Up to 20 items can be deleted at once.');
    await expect(bar(page).getByRole('button', { name: 'Delete' })).toBeDisabled();
    await expect(bar(page).getByRole('button', { name: 'Move' })).toBeEnabled();
    await row(page, 'Photo 12').getByRole('gridcell').nth(1).click({ modifiers: ['ControlOrMeta'] });
    await bar(page).getByRole('button', { name: 'Delete' }).click();
    await expect(dialog(page)).toContainText('Delete 20 items from the storage');
    await dialog(page).getByRole('button', { name: 'Delete from the storage' }).click();
    await expect(bar(page)).toContainText('Asked the storage for 20 items to be deleted.');
    expect(log.writes).toHaveLength(20);
  });
});

test.describe('A change that did not work', () => {
  test('says why, leaves the file, and can be tried again or put away', async ({ page }) => {
    const failed = () => change({ op: 'delete', name: 'Budget.xlsx', entityId: 'f4', state: 'failed', error: 'The storage refused it: this login may not change files there.' });
    const mock: Mock = { source: storage, changes: [failed()] };
    const log = await mockDrive(page, mock);
    await open(page);
    await expect(status(page).getByRole('alert')).toContainText('“Budget.xlsx” was not deleted. The storage refused it');
    await expect(link(page, 'Budget.xlsx')).toContainText('Delete failed');
    await status(page).getByRole('button', { name: 'Try again' }).click();
    await expect.poll(() => log.writes).toEqual(['POST /api/source/changes/c-delete-Budget.xlsx {"answer":"retry","confirm":"delete-for-good"}']);
    await expect(status(page).getByRole('alert')).toHaveCount(0);
    mock.changes = [failed()];
    await page.reload();
    await status(page).getByRole('button', { name: 'Dismiss' }).click();
    await expect(status(page).getByRole('alert')).toHaveCount(0);
    expect(log.writes[1]).toContain('"answer":"dismiss"');
    await expect(row(page, 'Budget.xlsx')).toHaveCount(1);
  });

  test('offers another name where the name was taken', async ({ page }) => {
    const mock: Mock = {
      source: storage,
      changes: [change({ op: 'rename', name: 'Budget.xlsx', newName: 'Plan.xlsx', entityId: 'f4', state: 'failed', taken: true, error: '“Plan.xlsx” already exists there.' })],
    };
    const log = await mockDrive(page, mock);
    await open(page);
    await status(page).getByRole('button', { name: 'Pick another name' }).click();
    await expect(dialog(page).getByLabel('Name')).toHaveValue('Plan.xlsx');
    await dialog(page).getByLabel('Name').fill('Plan B.xlsx');
    await dialog(page).getByRole('button', { name: 'Try with this name' }).click();
    await expect.poll(() => log.writes).toEqual(['POST /api/source/changes/c-rename-Budget.xlsx {"answer":"retry","name":"Plan B.xlsx"}']);
  });

  test('a move to where the name is taken offers to rename the file first', async ({ page }) => {
    const mock: Mock = {
      source: storage,
      changes: [change({ op: 'move', name: 'Budget.xlsx', entityId: 'f4', toParentId: 'trips', state: 'failed', taken: true, error: '“Budget.xlsx” already exists there.' })],
    };
    const log = await mockDrive(page, mock);
    await open(page);
    await status(page).getByRole('button', { name: 'Rename it, then move' }).click();
    await dialog(page).getByLabel('Name').fill('Budget B.xlsx');
    await dialog(page).getByRole('button', { name: 'Save name' }).click();
    await expect.poll(() => log.writes).toEqual(['PATCH /api/files/f4 {"name":"Budget B.xlsx"}']);
  });

  test('one the storage keeps failing at says so, and can be stopped', async ({ page }) => {
    const mock: Mock = { source: storage, changes: [change({ op: 'move', name: 'Budget.xlsx', entityId: 'f4', toParentId: 'trips', error: 'The storage did not answer.' })] };
    const log = await mockDrive(page, mock);
    await open(page);
    await expect(status(page)).toContainText('The storage has not done it yet and is being asked again: The storage did not answer.');
    await expect(status(page).getByRole('button', { name: 'Try again' })).toHaveCount(0);
    await status(page).getByRole('button', { name: 'Stop trying' }).click();
    await expect.poll(() => log.writes.join()).toContain('"answer":"dismiss"');
  });

  test('someone who can only read sees it without buttons', async ({ page }) => {
    await mockDrive(page, {
      source: storage, writable: false,
      changes: [change({ op: 'delete', name: 'Budget.xlsx', entityId: 'f4', state: 'failed', error: 'Refused.' })],
    });
    await open(page);
    await expect(status(page).getByRole('alert')).toContainText('was not deleted');
    await expect(status(page).getByRole('button')).toHaveCount(0);
    await menu(page, 'Budget.xlsx');
    await expect(page.getByRole('menuitem', { name: 'Rename' })).toHaveCount(0);
    await expect(page.getByRole('menuitem', { name: 'Delete' })).toHaveCount(0);
  });
});

test('a file’s own page has the same actions and says the same', async ({ page }) => {
  const mock: Mock = { source: storage, changes: [] };
  const log = await mockDrive(page, mock);
  await page.goto('/v2/documents?space=home&file=f4');
  await page.getByRole('button', { name: 'Actions', exact: true }).click();
  await choose(page, 'Rename');
  await dialog(page).getByLabel('Name').fill('Plan.xlsx');
  mock.changes = [change({ op: 'rename', name: 'Budget.xlsx', newName: 'Plan.xlsx', entityId: 'f4' }), change({ op: 'delete', name: 'Other.txt', entityId: 'f9' })];
  await dialog(page).getByRole('button', { name: 'Save name' }).click();
  await expect(status(page)).toContainText('Renaming “Budget.xlsx” to “Plan.xlsx” on the storage…');
  mock.changes = [];
  await page.getByRole('button', { name: 'Actions', exact: true }).click();
  await choose(page, 'Delete');
  await dialog(page).getByRole('button', { name: 'Delete from the storage' }).click();
  await expect(page).toHaveURL(/folder=docs/);
  expect(log.writes).toEqual(['PATCH /api/files/f4 {"name":"Plan.xlsx"}', 'DELETE /api/files/f4?confirm=delete-for-good ']);
});

test('the trash of a connected space gives its copies back as downloads, and restores nothing', async ({ page }) => {
  await mockDrive(page, { source: storage, trash: [{ id: 'f7', name: 'Old plan.pdf (removed f7)', current_version_id: 'v7' }] });
  await open(page, 'root');
  await menu(page, 'Home');
  await choose(page, 'View trash');
  await expect(dialog(page)).toContainText('They are not put back there: download one to keep it.');
  await expect(dialog(page).getByRole('link', { name: 'Download Old plan.pdf' })).toHaveAttribute('href', /f7.*v7/);
  await expect(dialog(page)).not.toContainText('removed f7');
  await expect(dialog(page).getByRole('button', { name: 'Restore' })).toHaveCount(0);
});

for (const source of [{ provider: 'canopy.a3doc', canUpload: true }, { provider: 'canopy.any-source', canUpload: true }, { ...storage, canUpload: false }]) {
  test(`nothing is offered that ${source.provider}${source.canUpload ? '' : ', read only,'} does not take`, async ({ page }) => {
    await mockDrive(page, { source });
    await open(page);
    await menu(page, 'Budget.xlsx');
    await expect(page.getByRole('menuitem', { name: 'Who has access?' })).toBeVisible();
    for (const name of ['Rename', 'Move', 'Delete', 'Move to trash']) await expect(page.getByRole('menuitem', { name, exact: true })).toHaveCount(0);
  });
}

test('a space of Canopy’s own keeps its trash, and asks for no changes', async ({ page }) => {
  const log = await mockDrive(page);
  await open(page);
  await menu(page, 'Budget.xlsx');
  await choose(page, 'Move to trash');
  await expect(dialog(page)).toContainText('It can be restored from View trash in Home.');
  await dialog(page).getByRole('button', { name: 'Move to trash' }).click();
  // Nothing here is for good, so nothing is said to be.
  await expect.poll(() => log.writes).toEqual(['DELETE /api/files/f4 ']);
  expect(log.reads.some((r) => r.operation === 'drive/source-changes')).toBe(false);
});

test('a file that failed to reach any source can be sent again', async ({ page }) => {
  await mockDrive(page, { source: storage, send: { state: 'failed', error: 'The name is taken.', attempts: 1 } });
  await page.goto('/v2/documents?space=home&file=f4');
  await expect(page.getByRole('alert')).toContainText('Send failed · The name is taken.');
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
});
