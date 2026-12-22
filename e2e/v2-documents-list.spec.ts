import { expect, test, type Page } from '@playwright/test';
import { mockDrive, sampleFiles } from './documents-mock';

const open = (page: Page, folder = 'docs') => page.goto('/v2/documents?space=home&folder=' + folder);
const row = (page: Page, name: string) => page.getByRole('row', { name: new RegExp(name) });
const selected = (page: Page) => page.locator('.documents-table').getByRole('row', { selected: true });
const link = (page: Page, name: string) => page.getByRole('link', { name: new RegExp(name) });
/** The part of a row that is not the link or a control: where a click picks the row. */
const pick = (page: Page, name: string, options: Parameters<ReturnType<Page['getByRole']>['click']>[0] = {}) =>
  row(page, name).getByRole('gridcell').nth(-2).click(options);
const bar = (page: Page) => page.locator('.selection-bar');
const rootFiles = { root: sampleFiles };
const list = { files: { root: sampleFiles } };

test.describe('One list', () => {
  test('folders lead the files, and a folder opens in place', async ({ page }) => {
    const log = await mockDrive(page, {
      files: { ...rootFiles, docs: [{ id: 'n1', name: 'Invoice 12.pdf', updated_at: '2026-06-01T12:00:00Z' }] },
    });
    await open(page, 'root');
    await expect(page.getByRole('row')).toHaveCount(1 + 2 + 4);
    await expect(page.getByRole('row').nth(1)).toHaveAccessibleName(/Invoices/);
    await expect(page.getByRole('row').nth(2)).toHaveAccessibleName(/Trips/);
    await row(page, 'Invoices').focus();
    await page.keyboard.press('ArrowRight');
    await expect(link(page, 'Invoice 12.pdf')).toBeVisible();
    expect(log.reads.some((r) => r.operation === 'http/list-files' && r.input.folderId === 'docs')).toBe(true);
    // A save reads the opened folder again, though nothing at this level changed.
    const reads = () => log.reads.filter((r) => r.operation === 'http/list-files').length;
    const before = reads();
    await page.getByRole('button', { name: 'Actions for Invoice 12.pdf' }).click();
    await page.getByRole('menuitem', { name: 'Move to trash' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Move to trash' }).click();
    await expect.poll(reads).toBeGreaterThan(before);
    await row(page, 'Invoices').focus();
    await page.keyboard.press('ArrowLeft');
    await expect(link(page, 'Invoice 12.pdf')).toHaveCount(0);
  });

  test('one click on a folder name picks it, a double-click or Enter opens it, back returns', async ({ page }, info) => {
    test.skip(info.project.name === 'mobile', 'Pointer only');
    await mockDrive(page, list);
    await open(page, 'root');
    await expect(link(page, 'Trips')).toHaveAttribute('data-href', '/v2/documents?space=home&folder=trips');
    await link(page, 'Trips').click();
    await expect(selected(page)).toHaveCount(1);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Home');
    await expect(page).toHaveURL(/folder=root|space=home$/);
    await link(page, 'Trips').dblclick();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Invoices');
    await page.goBack();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Home');
    await expect(link(page, 'Budget.xlsx')).toBeVisible();
    // Enter on the focused name opens too.
    await row(page, 'Trips').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Invoices');
  });

  test('cmd/ctrl-click on a folder name opens a new tab', async ({ page, context }, info) => {
    test.skip(info.project.name === 'mobile', 'Pointer only');
    await mockDrive(page, list);
    await open(page, 'root');
    const popup = context.waitForEvent('page');
    await link(page, 'Trips').click({ modifiers: ['ControlOrMeta'] });
    expect((await popup).url()).toContain('folder=trips');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Home');
  });
});

test.describe('Selection and keyboard', () => {
  test.beforeEach(({}, info) => test.skip(info.project.name === 'mobile', 'A pointer and a keyboard'));

  test('click, shift, cmd/ctrl, all, and Escape', async ({ page }) => {
    await mockDrive(page, list);
    await open(page, 'root');
    await pick(page, 'Trips');
    await expect(selected(page)).toHaveCount(1);
    await pick(page, 'Garden sketch', { modifiers: ['Shift'] });
    await expect(selected(page)).toHaveCount(3);
    await expect(bar(page)).toContainText('3 selected');
    await pick(page, 'Roof estimate', { modifiers: ['ControlOrMeta'] });
    await expect(selected(page)).toHaveCount(4);
    await pick(page, 'Roof estimate', { modifiers: ['ControlOrMeta'] });
    await expect(selected(page)).toHaveCount(3);
    await page.keyboard.press('ControlOrMeta+a');
    await expect(selected(page)).toHaveCount(6);
    // Folders have no trash to go to.
    await expect(bar(page).getByRole('button', { name: 'Move to trash' })).toBeDisabled();
    await expect(bar(page)).toContainText('Folders cannot be moved to trash.');
    await page.keyboard.press('Escape');
    await expect(selected(page)).toHaveCount(0);
    await expect(bar(page)).toHaveCount(0);
  });

  test('arrows move, Space picks, Shift extends, Enter opens', async ({ page }) => {
    await mockDrive(page, list);
    await open(page, 'root');
    await row(page, 'Invoices').focus();
    await page.keyboard.press('ArrowDown');
    await expect(row(page, 'Trips')).toBeFocused();
    await page.keyboard.press(' ');
    await expect(selected(page)).toHaveCount(1);
    await page.keyboard.press('Shift+ArrowDown');
    await expect(selected(page)).toHaveCount(2);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/doc=f4/);
  });
});

test.describe('Row menu', () => {
  const items = ['Open', 'Open in new tab', 'Rename', 'Move', 'Who has access?', 'Move to trash'];

  test('the same by the button and by right-click', async ({ page }, info) => {
    await mockDrive(page, list);
    await open(page, 'root');
    await page.getByRole('button', { name: 'Actions for Budget.xlsx' }).click();
    // A sheet has what is wanted most as large buttons on top.
    const sheet = ['Rename', 'Move', 'Who has access?', 'Open', 'Open in new tab', 'Move to trash'];
    await expect(page.getByRole('menuitem')).toHaveText(info.project.name === 'mobile' ? sheet : items);
    await page.keyboard.press('Escape');
    // Gone before the next one, or its items would answer for it.
    await expect(page.getByRole('menuitem')).toHaveCount(0);
    test.skip(info.project.name === 'mobile', 'A right button');
    await pick(page, 'Budget.xlsx', { button: 'right' });
    await expect(page.getByRole('menuitem')).toHaveText(items);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menuitem')).toHaveCount(0);
    // A folder has no trash.
    await page.getByRole('button', { name: 'Actions for Trips' }).click();
    await expect(page.getByRole('menuitem')).toHaveText(['Open', 'Open in new tab', 'New folder inside', 'Rename', 'Move', 'Who has access?']);
  });

  test('rename, trash, access and a new tab', async ({ page }) => {
    const log = await mockDrive(page, list);
    await open(page, 'root');
    const more = page.getByRole('button', { name: 'Actions for Budget.xlsx' });
    const choose = async (name: string) => {
      await more.click();
      await page.getByRole('menuitem', { name, exact: true }).click();
    };
    await choose('Rename');
    await expect(page.getByRole('dialog', { name: 'Rename file' }).getByLabel('Name')).toHaveValue('Budget.xlsx');
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
    await choose('Who has access?');
    await expect(page.getByRole('dialog', { name: 'Who has access?' })).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
    const tab = page.waitForEvent('popup');
    await choose('Open in new tab');
    await expect(await tab).toHaveURL(/file=f4/);
    await choose('Move to trash');
    await page.getByRole('dialog', { name: 'Move to trash' }).getByRole('button', { name: 'Move to trash' }).click();
    await expect.poll(() => log.writes.join()).toContain('DELETE /api/files/f4');
  });
});

test.describe('Several at once', () => {
  const pickTwoFilesAndOne = async (page: Page, mobile: boolean) => {
    for (const name of ['Budget.xlsx', 'Garden sketch', 'Reading list'])
      if (mobile) await row(page, name).locator('wa-checkbox').click();
      else await pick(page, name, { modifiers: ['ControlOrMeta'] });
  };

  test('trash says how many went, and keeps what was refused selected', async ({ page }, info) => {
    let release = () => {};
    const hold = new Promise<void>((done) => (release = done));
    const log = await mockDrive(page, { ...list, refuse: ['f2'], hold });
    await open(page, 'root');
    await expect(link(page, 'Budget.xlsx')).toBeVisible();
    await pickTwoFilesAndOne(page, info.project.name === 'mobile');
    await bar(page).getByRole('button', { name: 'Move to trash' }).click();
    await page.getByRole('dialog', { name: 'Move to trash' }).getByRole('button', { name: 'Move to trash' }).click();
    // Two are gone at once; the refused one is back, and says why in the corner.
    await expect(link(page, 'Budget.xlsx')).toHaveCount(0);
    release();
    const note = page.locator('.corner-note', { hasText: 'was not moved to trash' });
    await expect(note).toContainText('“Garden sketch.png” was not moved to trash. You may not change this');
    await expect(link(page, 'Garden sketch')).toBeVisible();
    await expect.poll(() => log.writes.filter((w) => w.startsWith('DELETE')).length).toBe(2);
    await note.getByRole('button', { name: 'Dismiss' }).click();
    await expect(note).toHaveCount(0);
  });

  test('move goes to the chosen folder', async ({ page }, info) => {
    const log = await mockDrive(page, list);
    await open(page, 'root');
    await expect(link(page, 'Budget.xlsx')).toBeVisible();
    await pickTwoFilesAndOne(page, info.project.name === 'mobile');
    await bar(page).getByRole('button', { name: 'Move', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Move 3 items' });
    await expect(dialog.getByRole('button', { name: 'Move here' })).toBeDisabled();
    await dialog.getByRole('button', { name: 'Trips' }).click();
    await dialog.getByRole('button', { name: 'Move here' }).click();
    await expect(link(page, 'Budget.xlsx')).toHaveCount(0);
    await expect.poll(() => log.writes.filter((w) => /\/api\/files\/f[234]\/move .*"trips"/.test(w))).toHaveLength(3);
    expect(log.writes.filter((w) => /\/api\/files\/f[234]\/move .*"trips"/.test(w))).toHaveLength(3);
  });
});

test.describe('Drag', () => {
  test.beforeEach(({}, info) => test.skip(info.project.name === 'mobile', 'A mouse drag'));

  test('a row dropped on a folder moves it, and is not an upload', async ({ page }) => {
    let release = () => {};
    const hold = new Promise<void>((done) => (release = done));
    const log = await mockDrive(page, { ...list, hold });
    await open(page, 'root');
    await link(page, 'Budget.xlsx').dragTo(row(page, 'Trips').getByRole('gridcell').nth(-2));
    await expect(link(page, 'Budget.xlsx')).toHaveCount(0);
    release();
    await expect.poll(() => log.writes.join()).toContain('/api/files/f4/move {"folderId":"trips"}');
    await expect(page.locator('.drop-overlay')).toHaveCount(0);
    expect(log.uploads).toEqual([]);
  });

  test('a selection dragged together all moves, and a file takes no drop', async ({ page }) => {
    const log = await mockDrive(page, list);
    await open(page, 'root');
    await pick(page, 'Budget.xlsx');
    await pick(page, 'Garden sketch', { modifiers: ['Shift'] });
    await link(page, 'Budget.xlsx').dragTo(row(page, 'Reading list').getByRole('gridcell').nth(-2));
    await link(page, 'Budget.xlsx').dragTo(row(page, 'Invoices').getByRole('gridcell').nth(-2));
    await expect.poll(() => log.writes.filter((w) => w.includes('"docs"'))).toHaveLength(2);
    expect(log.writes).toHaveLength(2);
  });
});

for (const [name, mock] of [
  ['a connected space', { source: { provider: 'canopy.any-source', canUpload: true } }],
  ['a read-only folder', { writable: false }],
] as const)
  test(`${name} offers no change to what is there`, async ({ page }, info) => {
    const log = await mockDrive(page, { ...list, ...mock });
    await open(page, 'root');
    await page.getByRole('button', { name: 'Actions for Budget.xlsx' }).click();
    await expect(page.getByRole('menuitem')).toHaveText(['Open', 'Open in new tab', 'Who has access?']);
    await page.keyboard.press('Escape');
    await expect(row(page, 'Budget.xlsx')).not.toHaveAttribute('draggable', 'true');
    if (info.project.name === 'mobile') await expect(page.getByRole('checkbox')).toHaveCount(0);
    else {
      await pick(page, 'Budget.xlsx');
      await pick(page, 'Garden sketch', { modifiers: ['Shift'] });
      await expect(bar(page)).toHaveCount(0);
      await link(page, 'Budget.xlsx').dragTo(row(page, 'Trips').getByRole('gridcell').nth(-2));
      expect(log.writes).toEqual([]);
    }
  });

test.describe('Several pages', () => {
  const many = Array.from({ length: 130 }, (_, i) => ({
    id: 'm' + i,
    name: `Note ${String(i).padStart(3, '0')}.txt`,
    updated_at: '2026-06-01T12:00:00Z',
  }));
  const folders = Array.from({ length: 60 }, (_, i) => ({ id: 'd' + i, name: `Box ${String(i).padStart(2, '0')}` }));

  test('every folder and then every file arrives on scrolling, each a page at a time', async ({ page }) => {
    const log = await mockDrive(page, { files: { root: many }, folders: { root: folders } });
    await open(page, 'root');
    await expect(link(page, 'Box 00')).toBeVisible();
    // No file before the last folder.
    await expect(link(page, 'Note 000')).toHaveCount(0);
    const rows = page.locator('.documents-table').getByRole('row');
    await expect
      .poll(
        async () => {
          await rows.last().scrollIntoViewIfNeeded();
          return rows.count();
        },
        { timeout: 30_000 },
      )
      .toBe(1 + 60 + 130);
    await expect(rows.nth(60)).toHaveAccessibleName(/Box 59/);
    await expect(rows.nth(61)).toHaveAccessibleName(/Note 000/);
    await expect(rows.last()).toHaveAccessibleName(/Note 129/);
    expect(log.reads.filter((r) => r.operation === 'drive/list-folder').every((r) => r.input.limit === 50)).toBe(true);
    // A save reads the list again and keeps every page.
    await page.getByRole('button', { name: 'Actions for Note 129.txt' }).click();
    await page.getByRole('menuitem', { name: 'Move to trash' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Move to trash' }).click();
    await expect.poll(() => log.writes.length).toBe(1);
    await page.waitForTimeout(500);
    await expect(rows).toHaveCount(1 + 60 + 130);
  });
});

test('a further page of an opened folder keeps the order the header shows', async ({ page }) => {
  await mockDrive(page, {
    folders: {
      root: [{ id: 'docs', name: 'Invoices' }],
      docs: Array.from({ length: 60 }, (_, i) => ({ id: 'd' + i, name: `Box ${String(i).padStart(2, '0')}` })),
    },
    files: {
      docs: ['Alpha.txt', 'Omega.txt'].map((name) => ({ id: name, name, updated_at: '2026-06-01T12:00:00Z' })),
    },
  });
  await open(page, 'root');
  await page.getByRole('columnheader', { name: 'Name' }).getByRole('button').click();
  await expect(page.getByRole('columnheader', { name: 'Name' })).toHaveAttribute('aria-sort', 'descending');
  // Focus comes back to the heading once the new order is drawn; only then is it free to move to a row.
  await expect(page.getByRole('columnheader', { name: 'Name' }).getByRole('button')).toBeFocused();
  await row(page, 'Invoices').focus();
  await page.keyboard.press('ArrowRight');
  await expect(link(page, 'Box 59')).toBeVisible();
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(link(page, 'Alpha.txt')).toBeVisible();
  const rows = page.locator('.documents-table').getByRole('row');
  // The header row, the folder, its 60 folders, then its files, last name first.
  await expect(rows.nth(62)).toHaveAccessibleName(/Omega/);
  await expect(rows.nth(63)).toHaveAccessibleName(/Alpha/);
});

test('a move asked for while another is on its way is drawn at once and sent after it', async ({ page }, info) => {
  test.skip(info.project.name === 'mobile', 'A mouse drag');
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  const log = await mockDrive(page, { ...list, hold });
  await open(page, 'root');
  const onto = (name: string, folder: string) => link(page, name).dragTo(row(page, folder).getByRole('gridcell').nth(-2));
  await onto('Budget.xlsx', 'Trips');
  await expect(link(page, 'Budget.xlsx')).toHaveCount(0);
  await onto('Garden sketch', 'Invoices');
  await expect(link(page, 'Garden sketch')).toHaveCount(0);
  expect(log.writes).toHaveLength(0);
  release();
  await expect.poll(() => log.writes).toHaveLength(2);
});

test.describe('Selection across opened folders', () => {
  test.beforeEach(({}, info) => test.skip(info.project.name === 'mobile', 'A pointer and a keyboard'));
  const nested = {
    folders: {
      root: [
        { id: 'docs', name: 'Invoices' },
        { id: 'trips', name: 'Trips' },
      ],
      docs: [{ id: 'deep', name: 'Archive' }],
    },
    files: { root: sampleFiles, deep: [{ id: 'n1', name: 'Old.pdf', updated_at: '2026-06-01T12:00:00Z' }] },
  };
  const openBoth = async (page: Page) => {
    await open(page, 'root');
    await row(page, 'Invoices').focus();
    await page.keyboard.press('ArrowRight');
    await row(page, 'Archive').focus();
    await page.keyboard.press('ArrowRight');
    await expect(link(page, 'Old.pdf')).toBeVisible();
  };

  test('a selected file stays selected, and counted, when its folder is closed', async ({ page }) => {
    await mockDrive(page, nested);
    await openBoth(page);
    await pick(page, 'Old.pdf');
    await pick(page, 'Budget.xlsx', { modifiers: ['ControlOrMeta'] });
    await row(page, 'Archive').focus();
    await page.keyboard.press('ArrowLeft');
    await expect(link(page, 'Old.pdf')).toHaveCount(0);
    await expect(bar(page)).toContainText('2 selected');
    await bar(page).getByRole('button', { name: 'Move to trash' }).click();
    await expect(page.getByRole('dialog')).toContainText('Move 2 files to trash?');
  });

  test('a folder dragged with something deep inside it moves once, whole', async ({ page }) => {
    const log = await mockDrive(page, nested);
    await openBoth(page);
    await pick(page, 'Invoices');
    await pick(page, 'Old.pdf', { modifiers: ['ControlOrMeta'] });
    await link(page, 'Invoices').dragTo(row(page, 'Trips').getByRole('gridcell').nth(-2));
    await expect.poll(() => log.writes).toHaveLength(1);
    expect(log.writes[0]).toContain('/api/folders/docs/move');
  });

  test('Escape on a right-click menu goes back to the row', async ({ page }) => {
    await mockDrive(page, list);
    await open(page, 'root');
    await pick(page, 'Budget.xlsx', { button: 'right' });
    await expect(page.getByRole('menuitem').first()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menuitem')).toHaveCount(0);
    await expect(row(page, 'Budget.xlsx')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(row(page, 'Garden sketch')).toBeFocused();
  });
});

test.describe('Touch', () => {
  test.beforeEach(({}, info) => test.skip(info.project.name !== 'mobile', 'Touch only'));

  test('a tap opens, a checkbox picks, the menu is in reach, and the page does not overflow', async ({ page }) => {
    await mockDrive(page, list);
    await open(page, 'root');
    await expect(page.getByRole('button', { name: 'Actions for Budget.xlsx' })).toBeInViewport();
    await expect(page.getByRole('button', { name: 'Actions for Budget.xlsx' })).toHaveCSS('opacity', '1');
    await row(page, 'Budget.xlsx').locator('wa-checkbox').tap();
    await expect(selected(page)).toHaveCount(1);
    await expect(bar(page).getByRole('button', { name: 'Move', exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    await pick(page, 'Trips');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Invoices');
  });

  test('a tap on a folder name opens it directly', async ({ page }) => {
    await mockDrive(page, list);
    await open(page, 'root');
    await link(page, 'Trips').tap();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Invoices');
  });
});
