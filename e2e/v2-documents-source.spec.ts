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
  await row(page, 'Photo 10').getByRole('gridcell').nth(-2).click();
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
    await row(page, 'Photo 12').getByRole('gridcell').nth(-2).click({ modifiers: ['ControlOrMeta'] });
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
  const mock: Mock = { source: storage, files: { docs: sampleFiles }, changes: [] };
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

test.describe('A change asked for while its file is still uploading', () => {
  const uploading = { state: 'sending', error: null, attempts: 0 };
  const waits = (over: Partial<Parameters<typeof change>[0]> = {}) =>
    change({ op: 'move', name: 'Budget.xlsx', entityId: 'f4', toParentId: 'trips', waiting: true, ...over });

  test('is shown as waiting, then as made, without anyone asking again', async ({ page }) => {
    const mock: Mock = { source: storage, files: { docs: [...sampleFiles], trips: [] }, changes: [waits()] };
    await mockDrive(page, mock);
    await open(page);
    await expect(link(page, 'Budget.xlsx')).toContainText('Move waits for the upload');
    await expect(status(page)).toContainText('“Budget.xlsx” is still uploading. It is moved when the storage has it.');
    await expect(status(page).locator('wa-spinner')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    mock.changes = [waits({ waiting: false })];
    await expect(status(page)).toContainText('Moving “Budget.xlsx” on the storage…');
    mock.files = { docs: sampleFiles.filter((f) => f.id !== 'f4'), trips: sampleFiles.filter((f) => f.id === 'f4') };
    mock.changes = [];
    await expect(status(page)).toContainText('Moved “Budget.xlsx” on the storage.');
    await expect(row(page, 'Budget.xlsx')).toHaveCount(0);
  });

  test('can be cancelled, one or all of them', async ({ page }) => {
    const mock: Mock = { source: storage, changes: [waits()] };
    const log = await mockDrive(page, mock);
    await open(page);
    await status(page).getByRole('button', { name: 'Cancel' }).click();
    await expect.poll(() => log.writes).toEqual(['POST /api/source/changes/c-move-Budget.xlsx {"answer":"dismiss"}']);
    await expect(link(page, 'Budget.xlsx')).not.toContainText('waits');
    await expect(status(page)).not.toContainText('Moved');
    mock.changes = [waits(), waits({ op: 'rename', name: 'Garden sketch.png', newName: 'Garden.png', entityId: 'f2', toParentId: null })];
    await page.reload();
    await expect(link(page, 'Garden sketch')).toContainText('Rename to Garden.png waits for the upload');
    await expect(status(page)).toContainText('2 changes wait for their files to finish uploading.');
    await status(page).getByRole('button', { name: 'Cancel them' }).click();
    await expect.poll(() => log.writes).toHaveLength(3);
    await expect(status(page)).not.toContainText('wait');
  });

  test('says why while the upload is tried again, and fails with it', async ({ page }) => {
    const mock: Mock = { source: storage, changes: [waits({ error: 'Its upload did not reach the storage: no answer.' })] };
    await mockDrive(page, mock);
    await open(page);
    await expect(status(page)).toContainText('The upload is being tried again: Its upload did not reach the storage: no answer.');
    await expect(status(page).getByRole('button', { name: 'Cancel' })).toBeVisible();
    mock.changes = [waits({ waiting: false, state: 'failed', canRetry: true, error: 'Its upload did not reach the storage: refused.' })];
    await expect(status(page).getByRole('alert')).toContainText('“Budget.xlsx” was not moved. Its upload did not reach the storage: refused.');
    await expect(row(page, 'Budget.xlsx')).toHaveCount(1);
  });

  test('its own page says so, and stops saying it uploads once it has arrived', async ({ page }) => {
    const mock: Mock = { source: storage, files: { docs: sampleFiles }, send: uploading, changes: [] };
    await mockDrive(page, mock);
    await page.goto('/v2/documents?space=home&file=f4');
    await expect(page.getByText('Sending to source…')).toBeVisible();
    mock.send = null;
    await expect(page.getByText('Sending to source…')).toHaveCount(0);
  });

  test('someone who can only read cannot cancel it', async ({ page }) => {
    await mockDrive(page, { source: storage, writable: false, changes: [waits()] });
    await open(page);
    await expect(status(page)).toContainText('is still uploading');
    await expect(status(page).getByRole('button')).toHaveCount(0);
  });
});

test('a file the storage never confirmed says so, and Retry sends it again', async ({ page }) => {
  const mock: Mock = {
    source: storage, files: { docs: sampleFiles },
    send: { state: 'failed', error: 'The storage has not confirmed this file, so it may or may not be there.', attempts: 0, unconfirmed: true },
  };
  const log = await mockDrive(page, mock);
  await page.goto('/v2/documents?space=home&file=f4');
  await expect(page.getByRole('alert')).toContainText('The storage has not confirmed this file');
  await expect(page.getByRole('alert')).not.toContainText('Send failed');
  mock.send = { state: 'sending', error: null, attempts: 0 };
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByText('Sending to source…')).toBeVisible();
  expect(log.writes).toHaveLength(1);
  expect(log.writes[0]).toContain('/api/files/f4/');
});

test('a file that failed to reach any source can be sent again', async ({ page }) => {
  await mockDrive(page, { source: storage, send: { state: 'failed', error: 'The name is taken.', attempts: 1 } });
  await page.goto('/v2/documents?space=home&file=f4');
  await expect(page.getByRole('alert')).toContainText('Send failed · The name is taken.');
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
});

const panel = (page: Page) => page.getByRole('complementary', { name: 'Document' });
const tab = (page: Page, name: string) =>
  panel(page).getByRole('group', { name: 'Document sections' }).getByRole('button', { name, exact: true });
/** The Details tab's own menu. The list beside it says the same things, so all of this is looked for in the panel. */
async function inPanel(page: Page, action: string) {
  await tab(page, 'Details').click();
  await panel(page).getByRole('button', { name: 'Actions', exact: true }).click();
  await choose(page, action);
}
const phone = (page: Page) => page.viewportSize()!.width < 768;

test.describe('Ticking rows', () => {
  test('one tick offers Move and Delete, in the words of a connected space', async ({ page }) => {
    const mock: Mock = { source: storage, files: { docs: sampleFiles }, changes: [] };
    const log = await mockDrive(page, mock);
    await open(page);
    await row(page, 'Budget.xlsx').locator('wa-checkbox').click();
    await expect(bar(page)).toContainText('1 selected');
    await expect(bar(page).locator('wa-button')).toHaveText(['Move', 'Delete', 'Clear selection']);
    await row(page, 'Garden sketch').locator('wa-checkbox').click();
    await expect(bar(page)).toContainText('2 selected');
    await bar(page).getByRole('button', { name: 'Delete' }).click();
    await expect(dialog(page)).toContainText('Delete 2 items from the storage Home is connected to?');
    await expect(dialog(page)).toContainText('can’t be restored from Canopy’s trash');
    expect(log.writes).toEqual([]);
    await dialog(page).getByRole('button', { name: 'Delete from the storage' }).click();
    await expect(bar(page)).toContainText('Asked the storage for 2 items to be deleted.');
    expect([...log.writes].sort()).toEqual(['DELETE /api/files/f2?confirm=delete-for-good ', 'DELETE /api/files/f4?confirm=delete-for-good ']);
  });

  test('a ticked folder too big to move says so, and nothing is asked', async ({ page }) => {
    const log = await mockDrive(page, { source: storage, contents: { trips: { files: 41, folders: 0, copies: 0, objects: 41 } } });
    await open(page, 'root');
    await row(page, 'Trips').locator('wa-checkbox').click();
    await bar(page).getByRole('button', { name: 'Move' }).click();
    await expect(dialog(page).getByRole('alert')).toContainText('“Trips” holds 41');
    await expect(dialog(page).getByRole('button', { name: 'Move here' })).toBeDisabled();
    expect(log.writes).toEqual([]);
  });

  test('past the limit the bar says it, and Delete is off', async ({ page }) => {
    await mockDrive(page, { source: storage, files: { docs: many(21) } });
    await open(page);
    for (let i = 10; i < 31; i++) await row(page, `Photo ${i}`).locator('wa-checkbox').click();
    await expect(bar(page)).toContainText('21 selected');
    await expect(bar(page)).toContainText('Up to 20 items can be deleted at once.');
    await expect(bar(page).getByRole('button', { name: 'Delete' })).toBeDisabled();
  });

  test('no checkbox where the source takes neither', async ({ page }) => {
    await mockDrive(page, { source: { ...storage, canUpload: false } });
    await open(page);
    await expect(row(page, 'Budget.xlsx')).toHaveCount(1);
    await expect(page.locator('.documents-table wa-checkbox')).toHaveCount(0);
  });
});

test.describe('In the panel beside the list', () => {
  const start = async (page: Page, over: Partial<Mock> = {}) => {
    const mock: Mock = { source: storage, files: { docs: [...sampleFiles] }, changes: [], ...over };
    const log = await mockDrive(page, mock);
    await open(page);
    await link(page, 'Budget.xlsx').click();
    await expect(panel(page).getByRole('heading', { level: 2 })).toHaveText('Budget.xlsx');
    return { mock, log };
  };
  const comment = async (page: Page, text: string) => {
    await tab(page, 'Comments').click();
    await panel(page).getByRole('textbox').fill(text);
  };

  test('a rename shows on its way, then the new name, and keeps a comment being written', async ({ page }) => {
    const { mock, log } = await start(page);
    await comment(page, 'Half a thought');
    await inPanel(page, 'Rename');
    await dialog(page).getByLabel('Name').fill('Plan.xlsx');
    mock.changes = [change({ op: 'rename', name: 'Budget.xlsx', newName: 'Plan.xlsx', entityId: 'f4' })];
    await dialog(page).getByRole('button', { name: 'Save name' }).click();
    await expect(panel(page).locator('.source-changes')).toContainText('Renaming “Budget.xlsx” to “Plan.xlsx” on the storage…');
    mock.files!.docs = sampleFiles.map((f) => (f.id === 'f4' ? { ...f, name: 'Plan.xlsx', original_name: undefined } : f));
    mock.changes = [];
    await expect(panel(page).getByRole('heading', { level: 2 })).toHaveText('Plan.xlsx');
    await expect(panel(page).locator('.source-changes')).toContainText('Renamed “Budget.xlsx” to “Plan.xlsx” on the storage.');
    await tab(page, 'Comments').click();
    await expect(panel(page).getByRole('textbox')).toHaveValue('Half a thought');
    expect(log.writes).toEqual(['PATCH /api/files/f4 {"name":"Plan.xlsx"}']);
  });

  test('a move leaves the document open when its row goes to the other folder', async ({ page }) => {
    const { mock, log } = await start(page, { folders: { root: [{ id: 'docs', name: 'Invoices' }, { id: 'trips', name: 'Trips' }] } });
    await comment(page, 'Half a thought');
    await inPanel(page, 'Move');
    await dialog(page).getByRole('button', { name: 'Trips' }).click();
    mock.changes = [change({ op: 'move', name: 'Budget.xlsx', entityId: 'f4', toParentId: 'trips' })];
    await dialog(page).getByRole('button', { name: 'Move here' }).click();
    await expect(panel(page).locator('.source-changes')).toContainText('Moving “Budget.xlsx” on the storage…');
    expect(log.writes).toHaveLength(1);
    mock.files = { docs: sampleFiles.filter((f) => f.id !== 'f4'), trips: [sampleFiles[3]!] };
    mock.changes = [];
    await expect(panel(page).locator('.source-changes')).toContainText('Moved “Budget.xlsx” on the storage.');
    if (!phone(page)) await expect(row(page, 'Budget.xlsx')).toHaveCount(0);
    await expect(panel(page).getByRole('heading', { level: 2 })).toHaveText('Budget.xlsx');
    await tab(page, 'Comments').click();
    await expect(panel(page).getByRole('textbox')).toHaveValue('Half a thought');
  });

  test('a delete asks first, shows on its way, and closes the panel once it is done', async ({ page }) => {
    const { mock, log } = await start(page);
    await inPanel(page, 'Delete');
    await expect(dialog(page)).toContainText('Canopy holds no copy, so nothing is kept.');
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    expect(log.writes).toEqual([]);
    await inPanel(page, 'Delete');
    mock.changes = [change({ op: 'delete', name: 'Budget.xlsx', entityId: 'f4' })];
    await dialog(page).getByRole('button', { name: 'Delete from the storage' }).click();
    await expect(panel(page).locator('.source-changes')).toContainText('Deleting “Budget.xlsx” on the storage…');
    expect(log.writes).toEqual(['DELETE /api/files/f4?confirm=delete-for-good ']);
    mock.files!.docs = sampleFiles.filter((f) => f.id !== 'f4');
    mock.gone = ['f4'];
    mock.changes = [];
    await expect(panel(page)).toHaveCount(0);
    await expect(page).toHaveURL(/folder=docs$/);
    await expect(row(page, 'Budget.xlsx')).toHaveCount(0);
  });

  test('a delete that failed says so there, and the document stays', async ({ page }) => {
    const { mock } = await start(page);
    await inPanel(page, 'Delete');
    mock.changes = [change({ op: 'delete', name: 'Budget.xlsx', entityId: 'f4', state: 'failed', error: 'The storage refused it.' })];
    await dialog(page).getByRole('button', { name: 'Delete from the storage' }).click();
    await expect(panel(page).getByRole('alert')).toContainText('“Budget.xlsx” was not deleted. The storage refused it.');
    await expect(panel(page).getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(panel(page).getByRole('heading', { level: 2 })).toHaveText('Budget.xlsx');
  });

  test('text that was never saved stays on screen when the file is gone', async ({ page }) => {
    const { mock } = await start(page);
    await comment(page, 'Ask about the second line');
    await inPanel(page, 'Delete');
    mock.changes = [change({ op: 'delete', name: 'Budget.xlsx', entityId: 'f4' })];
    await dialog(page).getByRole('button', { name: 'Delete from the storage' }).click();
    await expect(panel(page).locator('.source-changes')).toContainText('Deleting');
    mock.files!.docs = sampleFiles.filter((f) => f.id !== 'f4');
    mock.gone = ['f4'];
    mock.changes = [];
    const left = panel(page).getByRole('group', { name: 'Unsaved text' });
    await expect(left.getByLabel('Comment')).toHaveValue('Ask about the second line');
    // Thrown away on purpose, there is nothing left to show.
    await left.getByRole('button', { name: 'Discard this text' }).click();
    await expect(panel(page)).toHaveCount(0);
  });
});

test('the file’s own page also keeps text that was never saved', async ({ page }) => {
  const mock: Mock = { source: storage, files: { docs: sampleFiles }, changes: [] };
  await mockDrive(page, mock);
  await page.goto('/v2/documents?space=home&file=f4');
  await page.locator('summary', { hasText: 'Comments' }).click();
  await page.getByRole('textbox').last().fill('Ask about the second line');
  await page.getByRole('button', { name: 'Actions', exact: true }).click();
  await choose(page, 'Delete');
  mock.changes = [change({ op: 'delete', name: 'Budget.xlsx', entityId: 'f4' })];
  await dialog(page).getByRole('button', { name: 'Delete from the storage' }).click();
  await expect(status(page)).toContainText('Deleting “Budget.xlsx” on the storage…');
  mock.gone = ['f4'];
  mock.changes = [];
  await expect(page.getByRole('group', { name: 'Unsaved text' }).getByLabel('Comment')).toHaveValue('Ask about the second line');
});

test('a photo is uploaded into a new folder as soon as the storage has made it', async ({ page }) => {
  const mock: Mock = { source: storage, folders: { root: [] }, files: { root: [] }, changes: [] };
  const log = await mockDrive(page, mock);
  await open(page, 'root');
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await choose(page, 'New folder');
  await dialog(page).getByLabel('Folder name').fill('Trip photos');
  mock.changes = [change({ op: 'create-folder', kind: 'folder', name: 'Trip photos', entityId: null, parentId: 'root' })];
  await dialog(page).getByRole('button', { name: 'Create folder' }).click();
  await expect(status(page)).toContainText('Making the folder “Trip photos” on the storage…');
  // It shows by itself once made, and can be used at once.
  mock.folders!.root = [{ id: 'trip', name: 'Trip photos' }];
  mock.changes = [];
  await link(page, 'Trip photos').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Trip photos');
  await page.getByRole('button', { name: 'New', exact: true }).click();
  const chooser = page.waitForEvent('filechooser');
  await choose(page, 'Upload files');
  mock.files!.trip = [{ id: 'p1', name: 'IMG_0001.jpg', updated_at: '2026-06-20T10:00:00Z' }];
  await (await chooser).setFiles({ name: 'IMG_0001.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('synthetic') });
  await expect(page.getByRole('region', { name: 'Uploads' })).toContainText('1 of 1 uploaded');
  expect(log.uploads).toEqual(['IMG_0001.jpg']);
  await expect(link(page, 'IMG_0001.jpg')).toBeVisible();
});
