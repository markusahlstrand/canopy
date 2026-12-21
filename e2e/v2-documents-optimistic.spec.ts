/** What was asked of the documents is there at once, and put back, with why, when it is refused. Synthetic data. */
import { expect, test, type Page } from '@playwright/test';
import { mockDrive, sampleFiles, type Mock, openFolder } from './documents-mock';

const SHOTS = process.env.V2_SHOTS;
async function shot(page: Page, info: { project: { name: string } }, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${info.project.name}-optimistic-${name}.png`, animations: 'disabled', scale: 'css' });
}
const open = (page: Page, folder = 'docs') => page.goto('/v2/documents?space=home&folder=' + folder);
const menu = (page: Page, name: string) => page.getByRole('button', { name: 'Actions for ' + name }).click();
const choose = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true }).click();
const dialog = (page: Page) => page.getByRole('dialog');
const corner = (page: Page) => page.locator('.corner-notes');
const row = (page: Page, name: RegExp | string) => page.getByRole('row', { name });
/** Writes wait for `release()`. */
function held(): Pick<Mock, 'hold'> & { release: () => void } {
  let release = () => {};
  const hold = new Promise<void>((done) => (release = done));
  return { hold, release };
}
async function names(page: Page) {
  return page.locator('.documents-table .item-name').allInnerTexts();
}

test('a rename is on the list and in the open panel at once, and says nothing about waiting', async ({ page }, info) => {
  const gate = held();
  await mockDrive(page, { hold: gate.hold, files: { docs: [...sampleFiles] } });
  await open(page);
  await menu(page, 'Budget.xlsx');
  await choose(page, 'Rename');
  await dialog(page).getByLabel('Name').fill('Plan.xlsx');
  await dialog(page).getByRole('button', { name: 'Save name' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(row(page, /Plan\.xlsx/)).toBeVisible();
  await expect(row(page, /Budget\.xlsx/)).toHaveCount(0);
  await expect(page.getByText('Saving in')).toHaveCount(0);
  await expect(page.getByText('Leaving now will lose')).toHaveCount(0);
  await shot(page, info, 'renamed');
  gate.release();
  await expect(row(page, /Plan\.xlsx/)).toBeVisible();
});

test('a rename that is refused is put back, with the reason and another name to try', async ({ page }, info) => {
  const mock: Mock = { files: { docs: [...sampleFiles] }, refuse: ['f4'] };
  await mockDrive(page, mock);
  await open(page);
  await menu(page, 'Budget.xlsx');
  await choose(page, 'Rename');
  await dialog(page).getByLabel('Name').fill('Plan.xlsx');
  await dialog(page).getByRole('button', { name: 'Save name' }).click();
  const note = corner(page).locator('.corner-note', { hasText: 'was not renamed' });
  await expect(note).toContainText('“Budget.xlsx” was not renamed to “Plan.xlsx”. You may not change this');
  await expect(row(page, /Budget\.xlsx/)).toBeVisible();
  await expect(row(page, /Plan\.xlsx/)).toHaveCount(0);
  await shot(page, info, 'refused');
  // The name that was typed is not lost: it is the one offered again.
  await note.getByRole('button', { name: 'Pick another name' }).click();
  await expect(dialog(page).getByLabel('Name')).toHaveValue('Plan.xlsx');
  mock.refuse = [];
  await dialog(page).getByLabel('Name').fill('Plan 2.xlsx');
  await dialog(page).getByRole('button', { name: 'Try with this name' }).click();
  await expect(row(page, /Plan 2\.xlsx/)).toBeVisible();
  await expect(note).toHaveCount(0);
});

test('a refused change can be tried again, or put away', async ({ page }) => {
  const mock: Mock = { files: { docs: [...sampleFiles] }, refuse: ['f4'] };
  await mockDrive(page, mock);
  await open(page);
  await menu(page, 'Budget.xlsx');
  await choose(page, 'Rename');
  await dialog(page).getByLabel('Name').fill('Plan.xlsx');
  await dialog(page).getByRole('button', { name: 'Save name' }).click();
  const note = corner(page).locator('.corner-note', { hasText: 'was not renamed' });
  await expect(note).toBeVisible();
  mock.refuse = [];
  await note.getByRole('button', { name: 'Try again' }).click();
  await expect(row(page, /Plan\.xlsx/)).toBeVisible();
  await expect(note).toHaveCount(0);
});

test('a move leaves the list at once and is back where it was when refused', async ({ page }) => {
  const gate = held();
  const mock: Mock = { files: { docs: [...sampleFiles] }, refuse: ['f2'], hold: gate.hold };
  await mockDrive(page, mock);
  await open(page);
  await menu(page, 'Garden sketch.png');
  await choose(page, 'Move');
  await page.getByRole('button', { name: 'Trips', exact: true }).click();
  await page.getByRole('button', { name: 'Move here' }).click();
  await expect(row(page, /Garden sketch/)).toHaveCount(0);
  gate.release();
  await expect(corner(page)).toContainText('“Garden sketch.png” was not moved');
  await expect(row(page, /Garden sketch/)).toBeVisible();
});

test('a file moved to trash is off the list at once, and back with a reason when refused', async ({ page }) => {
  const gate = held();
  const mock: Mock = { files: { docs: [...sampleFiles] }, refuse: ['f2'], hold: gate.hold };
  await mockDrive(page, mock);
  await open(page);
  await menu(page, 'Garden sketch.png');
  await choose(page, 'Move to trash');
  await dialog(page).getByRole('button', { name: 'Move to trash' }).click();
  await expect(row(page, /Garden sketch/)).toHaveCount(0);
  gate.release();
  await expect(corner(page)).toContainText('“Garden sketch.png” was not moved to trash');
  await expect(row(page, /Garden sketch/)).toBeVisible();
});

test('a new folder is on the list at once, opens while it is being made, and takes its real address', async ({ page }, info) => {
  const gate = held();
  await mockDrive(page, { hold: gate.hold, folders: { root: [{ id: 'docs', name: 'Invoices' }] }, files: { docs: [...sampleFiles] } });
  await page.route('**/api/folders/docs/folders', async (r) => {
    if (r.request().method() !== 'POST') return r.fallback();
    await gate.hold;
    return r.fulfill({ json: { id: 'made1', parent_id: 'docs', path: 'Invoices/Receipts', name: 'Receipts', created_at: '', created_by: '' } });
  });
  await open(page);
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('menuitem', { name: 'New folder' }).click();
  await dialog(page).getByLabel('Folder name').fill('Receipts');
  await dialog(page).getByRole('button', { name: 'Create folder' }).click();
  await expect(dialog(page)).toHaveCount(0);
  const link = page.locator('.item-name').getByRole('link', { name: /Receipts/ });
  await expect(link).toBeVisible();
  await shot(page, info, 'new-folder');
  await openFolder(link);
  await expect(page.getByRole('heading', { level: 1, name: 'Receipts' })).toBeVisible();
  await expect(page.getByText('Saving in')).toHaveCount(0);
  gate.release();
  await expect(page).toHaveURL(/folder=made1/);
});

test('files chosen for upload are on the list at once, and the panel keeps a failed one', async ({ page }) => {
  await mockDrive(page, { files: { docs: [...sampleFiles] } });
  await open(page);
  await page.getByRole('button', { name: 'New', exact: true }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: 'Upload files' }).click();
  await (await chooser).setFiles([
    { name: 'Zebra.txt', mimeType: 'text/plain', buffer: Buffer.from('x') },
    { name: 'bad.txt', mimeType: 'text/plain', buffer: Buffer.from('x') },
  ]);
  await expect(row(page, /Zebra\.txt/)).toBeVisible();
  await expect(page.getByRole('region', { name: 'Uploads' })).toContainText('1 failed');
  await expect(page.getByRole('region', { name: 'Uploads' })).toContainText('bad.txt · Failed');
  await expect(row(page, /bad\.txt/)).toHaveCount(0);
});
