/** The source line, the notifications in the corner, the way up, and the rows' icons. */
import { expect, test, type Page } from '@playwright/test';
import { change, mockDrive, sampleFiles, type Mock } from './documents-mock';

const storage = { provider: 'canopy.s3', canUpload: true };
const open = (page: Page, folder = 'docs') => page.goto('/v2/documents?space=home&folder=' + folder);
const menu = (page: Page, name: string) => page.getByRole('button', { name: 'Actions for ' + name }).click();
const choose = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true }).click();
const dialog = (page: Page) => page.getByRole('dialog');
const corner = (page: Page) => page.locator('.corner-notes');
const note = (page: Page, text: string) => corner(page).locator('.corner-note', { hasText: text });
const path = (page: Page) => page.locator('.documents .path');
const crumbs = (page: Page) => page.getByRole('navigation', { name: 'Breadcrumb' });
const phone = (page: Page) => page.viewportSize()!.width < 690;
const deep: Partial<Mock> = {
  folders: { root: [{ id: 'a', name: 'Household' }], a: [{ id: 'b', name: 'Insurance' }], b: [{ id: 'c', name: 'Claims' }], c: [{ id: 'd', name: 'Winter storm' }], d: [{ id: 'e', name: 'Photos' }] },
  parents: { b: 'a', c: 'b', d: 'c', e: 'd' },
  files: { d: [...sampleFiles] },
};

test('a source that needs nothing has no line about it', async ({ page }) => {
  await mockDrive(page, { source: storage });
  await open(page);
  await expect(page.getByRole('row', { name: /Budget/ })).toBeVisible();
  await expect(page.locator('.source-note')).toHaveCount(0);
});

/** A rename the storage does at once, so there is something to say. */
async function rename(page: Page, mock: Mock) {
  await menu(page, 'Budget.xlsx');
  await choose(page, 'Rename');
  await dialog(page).getByLabel('Name').fill('Plan.xlsx');
  mock.changes = [change({ op: 'rename', name: 'Budget.xlsx', newName: 'Plan.xlsx', entityId: 'f4' })];
  await dialog(page).getByRole('button', { name: 'Save name' }).click();
  await expect(page.locator('.source-changes')).toContainText('Renaming');
  mock.files!.docs = sampleFiles.map((f) => (f.id === 'f4' ? { ...f, name: 'Plan.xlsx' } : f));
  mock.changes = [];
}

test.describe('Notifications in the corner', () => {
  const done = 'Renamed “Budget.xlsx” to “Plan.xlsx” on the storage.';

  test('what was done is said there, and goes by itself, but not while it is pointed at or has the focus', async ({ page }) => {
    await page.clock.install();
    const mock: Mock = { source: storage, files: { docs: [...sampleFiles] }, changes: [] };
    await mockDrive(page, mock);
    await open(page);
    await rename(page, mock);
    await page.clock.runFor(5_500);
    await expect(note(page, done)).toBeVisible();
    await expect(corner(page)).toHaveAttribute('role', 'status');
    const box = (await note(page, done).boundingBox())!;
    const view = page.viewportSize()!;
    expect(view.width - box.x - box.width).toBeLessThan(24);
    // On a phone it is above New and the tabs.
    expect(view.height - box.y - box.height).toBeLessThan(phone(page) ? 160 : 24);
    await note(page, done).hover();
    await page.clock.runFor(20_000);
    await expect(note(page, done)).toBeVisible();
    await page.mouse.move(1, 1);
    await note(page, done).getByRole('button', { name: 'Dismiss' }).focus();
    await page.clock.runFor(20_000);
    await expect(note(page, done)).toBeVisible();
    await page.locator('body').click({ position: { x: 2, y: 2 } });
    await page.clock.runFor(7_000);
    await expect(note(page, done)).toHaveCount(0);
  });

  test('is stacked with an Undo, neither over the other, and both reachable by keyboard', async ({ page }) => {
    const mock: Mock = { source: storage, files: { docs: [...sampleFiles] }, changes: [] };
    await mockDrive(page, mock);
    await open(page);
    await rename(page, mock);
    await expect(note(page, done)).toBeVisible({ timeout: 8000 });
    await menu(page, 'Reading list.txt');
    await choose(page, 'Delete');
    const undo = corner(page).getByRole('button', { name: 'Undo deleting Reading list.txt' });
    await expect(undo).toBeFocused();
    const [a, b] = await Promise.all([note(page, done).boundingBox(), note(page, 'is being deleted').boundingBox()]);
    expect(a!.y + a!.height).toBeLessThanOrEqual(b!.y);
    await page.keyboard.press('Shift+Tab');
    await expect(note(page, done).getByRole('button', { name: 'Dismiss' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(note(page, done)).toHaveCount(0);
    await expect(undo).toBeFocused();
  });

  test('stays above the panel of uploads', async ({ page }) => {
    const mock: Mock = { source: storage, files: { docs: [...sampleFiles] }, changes: [] };
    await mockDrive(page, mock);
    await open(page);
    await page.locator('.documents input[type=file]').setInputFiles({ name: 'Note.txt', mimeType: 'text/plain', buffer: Buffer.from('synthetic') });
    const uploads = page.getByRole('region', { name: 'Uploads' });
    await expect(uploads).toContainText('1 of 1 uploaded');
    await menu(page, 'Reading list.txt');
    await choose(page, 'Delete');
    const undo = note(page, 'is being deleted');
    await expect
      .poll(async () => (await undo.boundingBox())!.y + (await undo.boundingBox())!.height - (await uploads.boundingBox())!.y)
      .toBeLessThanOrEqual(0);
  });
});

test.describe('The way up', () => {
  test('is before the name, with the folders that fit written out in one style and the first ones in a menu', async ({ page }) => {
    await mockDrive(page, deep);
    await open(page, 'e');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Photos');
    const up = page.getByRole('link', { name: 'Up to Winter storm' });
    await expect(up).toBeVisible();
    await expect(page.getByRole('button', { name: 'Actions for Photos' })).toBeVisible();
    // Drawn anew once the folder has answered.
    await page.waitForLoadState('networkidle');
    const [row, heading] = await Promise.all([path(page).boundingBox(), page.getByRole('heading', { level: 1 }).boundingBox()]);
    if (phone(page)) {
      // On a row of its own; wider, both are on one line in the top bar.
      expect(row!.y + row!.height).toBeLessThanOrEqual(heading!.y);
      await expect(up).toContainText('Winter storm');
      await expect(crumbs(page)).toBeHidden();
    } else {
      expect(row!.x + row!.width).toBeLessThanOrEqual(heading!.x);
      await expect(crumbs(page).getByRole('link')).toHaveText(['Insurance', 'Claims', 'Winter storm']);
      const style = (el: Element) => (({ fontSize, fontFamily, fontWeight }) => [fontSize, fontFamily, fontWeight].join())(getComputedStyle(el));
      expect(await crumbs(page).getByRole('link').first().evaluate(style)).toBe(await page.getByRole('heading', { level: 1 }).evaluate(style));
      await crumbs(page).getByRole('button', { name: 'Folders above' }).click();
      await expect(page.getByRole('menuitem')).toHaveText(['Documents', 'Home', 'Household']);
      await page.keyboard.press('Escape');
      // More room, more of it written out; and the other way.
      const size = page.viewportSize()!;
      await page.setViewportSize({ width: 1900, height: size.height });
      await expect(crumbs(page).getByRole('link')).toHaveText(['Documents', 'Home', 'Household', 'Insurance', 'Claims', 'Winter storm']);
      await page.setViewportSize({ width: 960, height: size.height });
      await expect(crumbs(page).getByRole('link')).toHaveText(['Winter storm']);
      await page.setViewportSize(size);
    }
    await up.click();
    await expect(page).toHaveURL(/folder=d$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Winter storm');
  });

  test('is there while the folder loads, and nothing under it moves', async ({ page }) => {
    let answer = () => {};
    await mockDrive(page, { slowFolders: new Promise<void>((done) => (answer = done)) });
    await open(page);
    await expect(page.getByRole('link', { name: 'Up to Home' })).toBeVisible();
    const before = (await page.getByRole('heading', { level: 1 }).boundingBox())!;
    answer();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Invoices');
    await expect(page.getByRole('link', { name: 'Up to Home' })).toBeVisible();
    expect((await page.getByRole('heading', { level: 1 }).boundingBox())!.y).toBe(before.y);
  });

  test('is on a file’s own page, up to its folder', async ({ page }) => {
    await mockDrive(page, { files: { docs: [...sampleFiles] } });
    await page.goto('/v2/documents?space=home&file=f4');
    const up = page.getByRole('link', { name: 'Up to Invoices' });
    await expect(up).toBeVisible();
    await expect(path(page)).toHaveCount(1);
    await up.click();
    await expect(page).toHaveURL(/folder=docs/);
  });
});

for (const [how, source] of [['with', null], ['without', { provider: 'canopy.a3doc' }]] as const)
  test(`a folder’s icon and a file’s share one box and left edge, ${how} checkboxes`, async ({ page }) => {
    await mockDrive(page, {
      source,
      folders: { root: [{ id: 'trips', name: 'Trips' }] },
      files: { root: [...sampleFiles] },
    });
    await open(page, 'root');
    await expect(page.locator('.item-name .item-icon')).toHaveCount(5);
    const boxes = await page.locator('.item-name .item-icon').evaluateAll((all) =>
      all.map((el) => {
        const box = el.getBoundingClientRect();
        const glyph = el.querySelector('svg')!.getBoundingClientRect();
        return [box.x, box.width, box.height, glyph.x, glyph.width, getComputedStyle(el).backgroundColor].join(' ');
      }),
    );
    expect(new Set(boxes).size).toBe(1);
    expect(boxes[0]).toContain('rgba(0, 0, 0, 0)');
  });

test('a pending delete is in the corner once, with its Undo', async ({ page }) => {
  const waits = change({ id: 'undo-f4', op: 'delete', name: 'Budget.xlsx', entityId: 'f4', undo: true });
  await mockDrive(page, { source: storage, files: { docs: [...sampleFiles] }, changes: [waits] });
  await open(page);
  await expect(corner(page).getByRole('button', { name: 'Undo deleting Budget.xlsx' })).toHaveCount(1);
  await expect(corner(page).locator('.corner-note')).toHaveCount(1);
});
