import { expect, test, type Locator, type Page } from '@playwright/test';
import { mockDrive, sampleFiles } from './documents-mock';
import { signIn } from './support';

const list = { folders: { root: [{ id: 'docs', name: 'Invoices' }, { id: 'trips', name: 'Trips' }] }, files: { root: sampleFiles.map((f) => ({ ...f, current_version_id: 'v-' + f.id })) } };
const items = (page: Page) => page.getByRole('menuitem');
const item = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true });
const row = (page: Page, name: string) => page.locator('.documents-table').getByRole('row', { name });
const shot = async (page: Page, project: string, name: string) => {
  if (!process.env.V2_SHOTS) return;
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${process.env.V2_SHOTS}/${name}-${project}.png`, animations: 'disabled' });
};

/** A finger put down in the middle of something, kept there, and lifted. */
async function hold(page: Page, on: Locator, ms = 700) {
  const box = (await on.boundingBox())!;
  const at = { x: box.x + Math.min(box.width / 2, 90), y: box.y + box.height / 2 };
  const touch = await page.context().newCDPSession(page);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
  await page.waitForTimeout(ms);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}
/** The menu of something, as it is asked for on this screen. */
const ask = (page: Page, project: string, on: Locator) => (project === 'mobile' ? hold(page, on) : on.click({ button: 'right' }));

test('a document: the same menu for a right button and a held finger, with what takes away last', async ({ page }, info) => {
  const { name: project } = info.project;
  const log = await mockDrive(page, list);
  await page.goto('/v2/documents?space=home');
  const budget = page.locator('.item-name').filter({ hasText: 'Budget.xlsx' });
  await expect(budget).toBeVisible();
  await ask(page, project, budget);
  // The four wanted most are the large buttons at the top of a sheet.
  const sheet = ['Rename', 'Move', 'Download', 'Who has access?', 'Open', 'Open in new tab', 'Move to trash'];
  await expect(items(page)).toHaveText(project === 'mobile' ? sheet : ['Open', 'Open in new tab', 'Rename', 'Move', 'Download', 'Who has access?', 'Move to trash']);
  await shot(page, project, 'document');
  // Lifting the finger opened nothing.
  await expect(page).not.toHaveURL(/doc=/);
  await item(page, 'Rename').click();
  await expect(page.getByRole('dialog', { name: 'Rename file' }).getByLabel('Name')).toHaveValue('Budget.xlsx');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await ask(page, project, budget);
  await item(page, 'Move to trash').click();
  await page.getByRole('dialog', { name: 'Move to trash' }).getByRole('button', { name: 'Move to trash' }).click();
  await expect.poll(() => log.writes.join()).toContain('DELETE /api/files/f4');
});

test('a sheet closes by a tap beside it, and a short tap still opens the document', async ({ page }, info) => {
  test.skip(info.project.name !== 'mobile', 'A finger');
  await mockDrive(page, list);
  await page.goto('/v2/documents?space=home');
  const budget = page.locator('.item-name').filter({ hasText: 'Budget.xlsx' });
  await hold(page, budget);
  await expect(page.getByRole('dialog', { name: 'Actions for Budget.xlsx' })).toBeVisible();
  await page.touchscreen.tap(150, 40);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: 'Actions for Budget.xlsx' }).tap();
  await expect(item(page, 'Open')).toBeVisible();
  await page.touchscreen.tap(150, 40);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page).not.toHaveURL(/doc=/);
  await hold(page, budget, 60);
  await expect(page).toHaveURL(/doc=f4/);
});

test('keys do the same from a row, for all that is picked, and never while typing', async ({ page }, info) => {
  test.skip(info.project.name === 'mobile', 'A keyboard');
  await mockDrive(page, list);
  // Watched from the start: the browser is told to hand over its file picker a moment after the first asks.
  let choosers = 0;
  page.on('filechooser', () => choosers++);
  await page.goto('/v2/documents?space=home');
  await row(page, 'Budget.xlsx').focus();
  await page.keyboard.press('F2');
  await expect(page.getByRole('dialog', { name: 'Rename file' })).toBeVisible();
  // Letters are letters here.
  const field = page.getByRole('textbox', { name: 'Name' });
  await field.fill('');
  await page.keyboard.type('Mum');
  await expect(field).toHaveValue('Mum');
  await page.keyboard.press('Escape');
  await expect(row(page, 'Budget.xlsx')).toBeFocused();
  await page.keyboard.press('m');
  await expect(page.getByRole('dialog', { name: 'Move file' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(row(page, 'Budget.xlsx')).toBeFocused();
  await page.keyboard.press(' ');
  await page.keyboard.press('Shift+ArrowDown');
  await expect(page.locator('.selection-bar')).toContainText('2 selected');
  await page.keyboard.press('m');
  await expect(page.getByRole('dialog', { name: 'Move 2 items' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Shift+N');
  await expect(page.getByRole('dialog', { name: 'New folder' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.keyboard.press('u');
  await expect.poll(() => choosers).toBe(1);
});

test('empty space has a menu for the folder, and a read-only one offers only to refresh', async ({ page }, info) => {
  const { name: project } = info.project;
  await mockDrive(page, list);
  await page.goto('/v2/documents?space=home');
  await expect(page.locator('.item-name').first()).toBeVisible();
  const below = async () => {
    const table = (await page.locator('.documents-table').boundingBox())!;
    const at = { x: table.x + 60, y: table.y + table.height + 30 };
    if (project !== 'mobile') return page.mouse.click(at.x, at.y, { button: 'right' });
    const touch = await page.context().newCDPSession(page);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
    await page.waitForTimeout(700);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  await below();
  await expect(items(page)).toHaveText(['New folder', 'Upload files', 'Refresh']);
  await shot(page, project, 'empty');
  await item(page, 'New folder').click();
  await expect(page.getByRole('dialog', { name: 'New folder' })).toBeVisible();
  await mockDrive(page, { ...list, writable: false });
  await page.reload();
  await expect(page.locator('.item-name').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Actions for Budget.xlsx' })).toBeVisible();
  await below();
  await expect(items(page)).toHaveText(['Refresh']);
});

test('a task is done, put off and deleted from its menu', async ({ page }, info) => {
  const { name: project } = info.project;
  await signIn(page);
  const title = 'Menu task ' + project + ' ' + Date.now();
  expect((await page.request.post('/api/tasks', { data: { title } })).ok()).toBeTruthy();
  await page.goto('/v2/tasks/all');
  const task = page.getByRole('button', { name: new RegExp(title) });
  await expect(task).toBeVisible();
  await ask(page, project, task);
  await expect(items(page)).toHaveText(['Open', 'Mark as done', 'Due tomorrow', 'Due next week', 'Delete']);
  await shot(page, project, 'task');
  const saved = page.waitForRequest((r) => r.method() === 'PATCH' && r.url().includes('/api/tasks/'));
  await item(page, 'Due tomorrow').click();
  expect((await saved).postDataJSON().due).toMatch(/^\d{4}-\d\d-\d\d$/);
  await expect(page.getByRole('menuitem')).toHaveCount(0);
  await expect(task).toBeEnabled();
  await ask(page, project, task);
  await item(page, 'Delete').click();
  await page.getByRole('dialog', { name: 'Delete task?' }).getByRole('button', { name: 'Delete' }).click();
  await expect(task).toHaveCount(0);
});

test('an event is moved a day, duplicated and deleted from its menu', async ({ page }, info) => {
  const { name: project } = info.project;
  await signIn(page);
  const title = 'Menu event ' + project + ' ' + Date.now();
  const day = project === 'mobile' ? '2027-03-10' : '2027-03-17';
  const next = project === 'mobile' ? '2027-03-11' : '2027-03-18';
  const made = await page.request.post('/api/events', { data: { title, allDay: true, start: day, end: next } });
  expect(made.ok(), await made.text()).toBeTruthy();
  await page.goto('/v2/calendar/day/' + day);
  const event = page.getByRole('button', { name: new RegExp(title) }).locator('visible=true');
  await ask(page, project, event);
  await expect(items(page)).toHaveText(['Open', 'Move to the next day', 'Duplicate', 'Delete']);
  await shot(page, project, 'event');
  await item(page, 'Move to the next day').click();
  await expect(event).toHaveCount(0);
  await page.goto('/v2/calendar/day/' + next);
  await ask(page, project, event);
  await item(page, 'Duplicate').click();
  await expect(page.getByRole('textbox', { name: 'Title' })).toHaveValue(title);
  await page.getByRole('button', { name: 'Save event' }).click();
  await expect(event).toHaveCount(2);
  for (const left of [1, 0]) {
    await expect(event.first()).toBeEnabled();
    await ask(page, project, event.first());
    await item(page, 'Delete').click();
    await page.getByRole('dialog', { name: 'Delete event?' }).getByRole('button', { name: 'Delete' }).click();
    await expect(event).toHaveCount(left);
  }
});
