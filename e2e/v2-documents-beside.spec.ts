import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { mockDrive, sampleFiles } from './documents-mock';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

// Invented data only, from the Documents mock.
const list = { files: { root: sampleFiles } };
const open = (page: Page, more = '') => page.goto('/documents?space=home&folder=root' + more);
const panel = (page: Page) => page.getByRole('complementary', { name: 'Document' });
const table = (page: Page) => page.locator('.documents-table');
const row = (page: Page, name: string) => table(page).getByRole('row', { name: new RegExp(name) });
const link = (page: Page, name: string) => table(page).getByRole('link', { name: new RegExp(name) });
/** The Modified cell: part of the row that is not a link or a control. */
const pick = (page: Page, name: string) => row(page, name).getByRole('gridcell').nth(-2);
const title = (page: Page, name: string) => panel(page).getByRole('heading', { level: 2, name });
const tab = (page: Page, name: string) =>
  panel(page).getByRole('group', { name: 'Document sections' }).getByRole('button', { name, exact: true });
const docIn = (page: Page) => new URL(page.url()).searchParams.get('doc');
const phone = (info: TestInfo) => info.project.name === 'mobile';
const shots = async (page: Page, name: string, info: TestInfo) => {
  if (!process.env.V2_SHOTS) return;
  for (const mode of ['light', 'dark'] as const) {
    const background = () => page.locator('body').evaluate((e) => getComputedStyle(e).backgroundColor);
    const before = await background();
    await page.emulateMedia({ colorScheme: mode });
    // The theme follows the system setting a moment later.
    if (mode === 'dark') await expect.poll(background).not.toBe(before);
    await page.screenshot({
      path: `${process.env.V2_SHOTS}/${info.project.name}-${name}-${mode}.png`,
      animations: 'disabled',
      scale: 'css',
    });
  }
  await page.emulateMedia({ colorScheme: 'light' });
};

test('a document opens beside the list, another swaps it, and Back closes', async ({ page }, info) => {
  await mockDrive(page, list);
  await open(page);
  await expect(link(page, 'Budget.xlsx')).toHaveAttribute('href', '/documents?space=home&file=f4');
  await link(page, 'Budget.xlsx').click();
  await expect(title(page, 'Budget.xlsx')).toBeFocused();
  await expect(panel(page)).toContainText('Notes for Budget.xlsx');
  expect(docIn(page)).toBe('f4');
  if (phone(info)) {
    expect((await panel(page).boundingBox())!.width).toBe(page.viewportSize()!.width);
    await expect(page.locator('#page')).toHaveJSProperty('inert', true);
    await expect(panel(page).getByRole('button', { name: 'Open full screen' })).toBeHidden();
    await shots(page, 'open', info);
  } else {
    await expect(link(page, 'Budget.xlsx')).toHaveAttribute('aria-current', 'true');
    // By the name, by the rest of the row: either way the panel follows, and the open row is the marked one.
    await link(page, 'Winter reading').click();
    await expect(title(page, 'Winter reading')).toBeVisible();
    await expect(link(page, 'Winter reading')).toHaveAttribute('aria-current', 'true');
    await expect(table(page).locator('[aria-current]')).toHaveCount(1);
    await pick(page, 'Kitchen roof').click();
    await expect(title(page, 'Kitchen roof')).toBeVisible();
    expect(docIn(page)).toBe('f1');
    // Previous and next are the files of the list, in its order.
    await expect(panel(page).getByRole('group', { name: 'Files' })).toContainText('of 4');
    await panel(page).getByRole('button', { name: 'Previous file' }).click();
    await expect(title(page, 'Winter reading')).toBeVisible();
    // Picking several leaves the panel as it is.
    await pick(page, 'Budget.xlsx').click({ modifiers: ['ControlOrMeta'] });
    await expect(page.locator('.selection-bar')).toContainText('selected');
    await expect(title(page, 'Winter reading')).toBeVisible();
    await page.locator('.selection-bar').getByRole('button', { name: 'Clear selection' }).click();
    await shots(page, 'split', info);
  }
  // However many were shown, one Back closes; Forward and a reload show the last one again.
  const last = docIn(page);
  await page.goBack();
  await expect(panel(page)).toHaveCount(0);
  await page.goForward();
  await expect(panel(page)).toBeVisible();
  expect(docIn(page)).toBe(last);
  await page.reload();
  await expect(panel(page)).toContainText('Notes for');
  if (!phone(info)) await expect(panel(page).getByRole('group', { name: 'Files' })).toContainText('of 4');
  await panel(page).getByRole('button', { name: 'Close' }).click();
  await expect(panel(page)).toHaveCount(0);
});

test('expanding takes the whole page, docking brings the list back, and the choice is kept', async ({ page }, info) => {
  test.skip(phone(info), 'A phone is covered already');
  await mockDrive(page, list);
  await open(page);
  await link(page, 'Budget.xlsx').click();
  const narrow = (await panel(page).boundingBox())!.width;
  await panel(page).getByRole('button', { name: 'Open full screen' }).click();
  await expect.poll(async () => (await panel(page).boundingBox())!.width).toBeGreaterThan(narrow + 300);
  const box = (await panel(page).boundingBox())!;
  expect(box.x + box.width).toBe(page.viewportSize()!.width);
  await expect(link(page, 'Budget.xlsx')).toBeHidden();
  await shots(page, 'full', info);
  // A reload, and the next document, open the same size.
  await page.reload();
  await expect(title(page, 'Budget.xlsx')).toBeVisible();
  await expect(panel(page).getByRole('button', { name: 'Dock to the side' })).toBeVisible();
  await panel(page).getByRole('button', { name: 'Next file' }).click();
  await expect(panel(page).getByRole('button', { name: 'Dock to the side' })).toBeVisible();
  await page.goBack();
  await expect(panel(page)).toHaveCount(0);
  await expect(link(page, 'Budget.xlsx')).toBeVisible();
  await page.goForward();
  await panel(page).getByRole('button', { name: 'Dock to the side' }).click();
  await expect(link(page, 'Budget.xlsx')).toBeVisible();
  await expect.poll(async () => (await panel(page).boundingBox())!.width).toBe(narrow);
});

test('what is known about a document and its history are a tab away, and unsaved text outlives swapping, resizing and closing', async ({ page }, info) => {
  await mockDrive(page, list);
  await open(page);
  await link(page, 'Budget.xlsx').click();
  await expect(panel(page)).toContainText('Notes for Budget.xlsx');
  await tab(page, 'About').click();
  await expect(panel(page)).toContainText('Quote for the kitchen roof');
  await expect(panel(page).getByRole('list').getByRole('listitem').filter({ hasText: /^(House|Roof)$/ })).toHaveCount(2);
  await expect(panel(page)).toContainText('CategoryInvoice (suggested)');
  await expect(panel(page)).toContainText('INV-114');
  await expect(panel(page)).toContainText('Call the roofer');
  await expect(panel(page).locator('summary', { hasText: 'Who has access?' })).toBeVisible();
  await shots(page, 'about', info);
  await panel(page).getByRole('button', { name: 'Edit description' }).click();
  await panel(page).getByRole('textbox', { name: 'Description' }).fill('Half a thought');
  await tab(page, 'History').click();
  await expect(panel(page)).toContainText('Current');
  await expect(panel(page)).toContainText('Looks right to me.');
  await panel(page).getByLabel('New comment').fill('Ask about the gutter');

  if (!phone(info)) {
    await panel(page).getByRole('button', { name: 'Open full screen' }).click();
    await expect(panel(page).getByLabel('New comment')).toHaveValue('Ask about the gutter');
    await panel(page).getByRole('button', { name: 'Dock to the side' }).click();
    await link(page, 'Winter reading').click();
    // Another document starts on its preview, with nothing of this one's text.
    await expect(tab(page, 'Preview')).toHaveAttribute('aria-pressed', 'true');
    await tab(page, 'History').click();
    await expect(panel(page).getByLabel('New comment')).toHaveValue('');
    // Going back to the first starts on its preview too.
    await link(page, 'Budget.xlsx').click();
    await expect(tab(page, 'Preview')).toHaveAttribute('aria-pressed', 'true');
  }
  await panel(page).getByRole('button', { name: 'Close' }).click();
  await link(page, 'Budget.xlsx').click();
  await tab(page, 'History').click();
  await expect(panel(page).getByLabel('New comment')).toHaveValue('Ask about the gutter');
  await tab(page, 'About').click();
  await expect(panel(page).getByRole('textbox', { name: 'Description' })).toHaveValue('Half a thought');
});

test('Enter opens, Escape closes, focus returns to the row, and a modified click opens a tab', async ({ page, context }, info) => {
  test.skip(phone(info), 'A keyboard');
  await mockDrive(page, list);
  await open(page);
  await row(page, 'Budget.xlsx').focus();
  await page.keyboard.press('Enter');
  await expect(title(page, 'Budget.xlsx')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await expect(row(page, 'Budget.xlsx')).toBeFocused();
  // With focus still on a row, one Escape is enough.
  await pick(page, 'Winter reading').click();
  await expect(panel(page)).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(title(page, 'Winter reading')).toBeVisible();
  await pick(page, 'Budget.xlsx').click();
  await expect(title(page, 'Budget.xlsx')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await expect(row(page, 'Budget.xlsx')).toBeFocused();

  for (const how of [{ modifiers: ['ControlOrMeta' as const] }, { button: 'middle' as const }]) {
    const opened = context.waitForEvent('page');
    await link(page, 'Budget.xlsx').click(how);
    const tabbed = await opened;
    await expect(tabbed).toHaveURL(/\/documents\?space=home&file=f4/);
    await tabbed.close();
    await expect(panel(page)).toHaveCount(0);
  }
});

test('every row has a checkbox, and one ticked row can be moved', async ({ page }, info) => {
  await mockDrive(page, list);
  await open(page);
  await expect(table(page).locator('tbody wa-checkbox')).toHaveCount(6);
  await expect(row(page, 'Budget.xlsx').locator('wa-checkbox')).toBeVisible();
  await row(page, 'Budget.xlsx').locator('wa-checkbox').click();
  const bar = page.locator('.selection-bar');
  await expect(bar).toContainText('1 selected');
  await expect(bar.getByRole('button', { name: 'Move', exact: true })).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  await row(page, 'Garden sketch').locator('wa-checkbox').click();
  await expect(bar).toContainText('2 selected');
  // One count, in the bar below the list: nothing is added above the rows.
  await expect(page.getByText('2 selected').filter({ visible: true })).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await shots(page, 'checkboxes', info);
});

test('a connected space opens beside the list the same way', async ({ page }) => {
  await mockDrive(page, { ...list, source: { provider: 'canopy.any-source', canUpload: true } });
  await open(page);
  await link(page, 'Budget.xlsx').click();
  await expect(panel(page)).toContainText('Notes for Budget.xlsx');
  await tab(page, 'About').click();
  // Where the files come from is in Connections, not beside the document.
  await expect(panel(page)).not.toContainText('studio@example.com');
  // Nothing can be changed there yet, but who may open it can be seen.
  await panel(page).getByRole('button', { name: 'Actions', exact: true }).click();
  await expect(page.getByRole('menuitem').filter({ visible: true })).toHaveText([/^\s*Open with…/, 'Who has access?']);
});

test('with several rows ticked, Escape on a checkbox clears them before it closes the panel', async ({ page }, info) => {
  test.skip(phone(info), 'A keyboard');
  await mockDrive(page, list);
  await open(page);
  await link(page, 'Budget.xlsx').click();
  await expect(title(page, 'Budget.xlsx')).toBeVisible();
  const box = (name: string) => row(page, name).locator('wa-checkbox');
  await box('Garden sketch').click();
  await box('Winter reading').click();
  const bar = page.locator('.selection-bar');
  await expect(bar).toContainText('2 selected');
  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);
  await expect(panel(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
});

test.describe('Trash from the panel', () => {
  const trash = async (page: Page) => {
    await link(page, 'Budget.xlsx').click();
    await panel(page).getByRole('button', { name: 'Actions', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Move to trash' }).click();
    await page.getByRole('dialog', { name: 'Move to trash' }).getByRole('button', { name: 'Move to trash' }).click();
  };

  test('closes the panel and leaves focus in the list', async ({ page }) => {
    const files = [...sampleFiles];
    await mockDrive(page, { files: { root: files } });
    await page.route('**/api/files/f4', (r) => {
      if (r.request().method() !== 'DELETE') return r.fallback();
      files.splice(files.findIndex((f) => f.id === 'f4'), 1);
      return r.fulfill({ json: {} });
    });
    await open(page);
    await trash(page);
    await expect(panel(page)).toHaveCount(0);
    await expect(link(page, 'Budget.xlsx')).toHaveCount(0);
    expect(docIn(page)).toBeNull();
    await expect(table(page).locator(':focus')).toHaveCount(1);
  });

  test('after a rename has moved a row, focus goes to the file that is next on screen', async ({ page }) => {
    const files = sampleFiles.map((f) => ({ ...f }));
    await mockDrive(page, { files: { root: files } });
    await page.route(/\/api\/files\/f[14](\/rename)?$/, (r) => {
      const method = r.request().method();
      if (method === 'GET') return r.fallback();
      if (method === 'DELETE') files.splice(files.findIndex((f) => f.id === 'f1'), 1);
      else files.find((f) => f.id === 'f4')!.name = 'Zebra.xlsx';
      return r.fulfill({ json: {} });
    });
    await open(page);
    const choose = async (file: string, item: string) => {
      await link(page, file).click();
      await panel(page).getByRole('button', { name: 'Actions', exact: true }).click();
      await page.getByRole('menuitem', { name: item }).click();
    };
    // Budget becomes Zebra and goes last, while its row stays the one made first.
    await choose('Budget.xlsx', 'Rename');
    const rename = page.getByRole('dialog', { name: 'Rename file' });
    await rename.getByLabel('Name').fill('Zebra.xlsx');
    await rename.getByRole('button', { name: 'Save name' }).click();
    await expect(table(page).getByRole('row').last()).toHaveAccessibleName(/Zebra/);
    await panel(page).getByRole('button', { name: 'Close' }).click();
    // Kitchen roof is now just above it.
    await choose('Kitchen roof', 'Move to trash');
    await page.getByRole('dialog', { name: 'Move to trash' }).getByRole('button', { name: 'Move to trash' }).click();
    await expect(panel(page)).toHaveCount(0);
    await expect(link(page, 'Kitchen roof')).toHaveCount(0);
    await expect(link(page, 'Zebra.xlsx')).toBeFocused();
  });

  test('puts the file back, and says why, when it fails', async ({ page }) => {
    await mockDrive(page, { ...list, refuse: ['f4'] });
    await open(page);
    await trash(page);
    await expect(page.locator('.corner-note', { hasText: 'was not moved to trash' })).toContainText('You may not change this');
    await expect(link(page, 'Budget.xlsx')).toBeVisible();
  });
});

test('tags are saved one by one, and a description being written goes on', async ({ page }) => {
  await mockDrive(page, list);
  const sent: { description: string; labels: string[]; expectedRevision: number }[] = [];
  let details = { description: 'Quote for the kitchen roof, spring.', labels: ['House', 'Roof'], revision: 0, canWrite: true };
  let refuse = false;
  await page.route('**/api/files/f4/details', (r) => {
    if (r.request().method() === 'GET') return r.fallback();
    if (refuse) return r.fulfill({ status: 409, json: { detail: 'Someone else changed it' } });
    const body = r.request().postDataJSON();
    sent.push(body);
    details = { ...details, description: body.description, labels: body.labels, revision: details.revision + 1 };
    return r.fulfill({ json: { fileId: 'f4', ...details } });
  });
  await open(page);
  await link(page, 'Budget.xlsx').click();
  await tab(page, 'About').click();
  await panel(page).getByRole('button', { name: 'Edit description' }).click();
  await panel(page).getByRole('textbox', { name: 'Description' }).fill('Half a thought');
  await panel(page).getByRole('button', { name: 'Add a tag' }).click();
  const field = panel(page).getByRole('textbox', { name: 'New tag' });
  await expect(field).toBeFocused();
  await field.fill('Kitchen');
  await field.press('Enter');
  await expect.poll(() => sent.length).toBe(1);
  // The text being written is not sent with it.
  expect(sent[0]).toMatchObject({ labels: ['House', 'Roof', 'Kitchen'], description: 'Quote for the kitchen roof, spring.', expectedRevision: 0 });
  await expect(field).toHaveValue('');
  // Escape leaves the field, not the document.
  await field.press('Escape');
  await expect(field).toHaveCount(0);
  await expect(panel(page)).toBeVisible();
  await expect(panel(page).getByRole('button', { name: 'Add a tag' })).toBeFocused();
  await expect(panel(page).getByRole('textbox', { name: 'Description' })).toHaveValue('Half a thought');
  await expect(panel(page).getByText('Changed elsewhere')).toHaveCount(0);

  refuse = true;
  await panel(page).getByRole('button', { name: 'Remove tag Roof' }).click();
  await expect(panel(page).getByRole('alert')).toContainText('Someone else changed it');
  await expect(panel(page).getByRole('button', { name: 'Remove tag Roof' })).toBeVisible();
});

test('over the whole page the document has what is known about it beside it', async ({ page }, info) => {
  test.skip(phone(info), 'A phone has one thing at a time');
  await mockDrive(page, list);
  await open(page);
  await link(page, 'Budget.xlsx').click();
  await panel(page).getByRole('button', { name: 'Open full screen' }).click();
  await expect(panel(page)).toContainText('Notes for Budget.xlsx');
  await expect(tab(page, 'Preview')).toHaveCount(0);
  await expect(tab(page, 'About')).toHaveAttribute('aria-pressed', 'true');
  await expect(panel(page)).toContainText('Quote for the kitchen roof');
  await tab(page, 'History').click();
  await expect(panel(page)).toContainText('Looks right to me.');
  await expect(panel(page).getByText('Notes for Budget.xlsx')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
});
