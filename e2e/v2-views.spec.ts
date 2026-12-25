import { test, expect, type Page } from '@playwright/test';
import { signIn } from './support';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

// Against the real server, in a space of the test's own. Every name here is invented.
const shot = async (page: Page, name: string) => {
  if (!process.env.V2_SHOTS) return;
  await page.mouse.move(0, 0);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.V2_SHOTS}/${test.info().project.name}-${name}.png`, animations: 'disabled', scale: 'css' });
};
const settingsOf = (page: Page, slug: string) => page.request.get('/api/space-settings', { headers: { 'x-site': slug } }).then((r) => r.json());
const categories = [{ id: 'invoice', name: 'Invoice' }, { id: 'contract', name: 'Contract', hint: 'Signed by both' }];
const byCategory = { id: 'by-category', name: 'By category', groupBy: ['category', 'type'] };

async function makeSpace(page: Page, name: string, more: object = {}) {
  await signIn(page);
  const slug = name.toLowerCase().replaceAll(' ', '-') + '-' + Date.now().toString(36);
  const made = await page.request.post('/api/sites', { data: { name, slug, settings: { name, icon: 'folder', color: '#3b82f6', ...more } } });
  expect(made.ok(), await made.text()).toBeTruthy();
  await expect
    .poll(async () => ((await (await page.request.get('/api/sites')).json()) as { slug: string }[]).some((s) => s.slug === slug), { timeout: 30_000 })
    .toBe(true);
  return slug;
}
async function store(page: Page, slug: string, name: string, category?: string, folder = 'root') {
  const headers = { 'x-site': slug };
  const answer = await page.request.post(`/api/folders/${folder}/content?name=${encodeURIComponent(name)}`, { data: 'x'.repeat(2048), headers: { ...headers, 'content-type': 'text/plain' } });
  expect(answer.ok(), await answer.text()).toBe(true);
  const { id } = (await answer.json()) as { id: string };
  if (category) {
    const put = await page.request.put(`/api/files/${id}/category`, { data: { category }, headers });
    expect(put.ok(), await put.text()).toBe(true);
  }
  return id;
}
const view = (page: Page) => page.getByRole('button', { name: /^Shown by/ });
const pick = async (page: Page, name: string) => {
  await view(page).click();
  await page.getByRole('menuitemcheckbox', { name, exact: true }).or(page.getByRole('menuitem', { name, exact: true })).click();
};
const groups = (page: Page, level: string) => page.getByRole('list', { name: level, exact: true }).getByRole('listitem');

test('a space is gone through by category, and back to its folders', async ({ page }) => {
  const slug = await makeSpace(page, 'Papers', { categories, views: [byCategory] });
  const folder = await page.request.post('/api/folders/root/folders', { data: { name: 'House' }, headers: { 'x-site': slug } }).then((r) => r.json() as Promise<{ id: string }>);
  await store(page, slug, 'Water.txt', 'invoice', folder.id);
  await store(page, slug, 'Power.txt', 'invoice');
  await store(page, slug, 'Lease.txt', 'contract');
  await store(page, slug, 'Loose.txt');
  await page.goto('/documents?space=' + slug);
  await expect(page.locator('.view-menu')).toContainText('Folders');
  await expect(page.getByText('House', { exact: true })).toBeVisible();
  await pick(page, 'By category');
  await expect(groups(page, 'Category')).toHaveText(['Contract1 document', 'Invoice2 documents', 'No category1 document']);
  await shot(page, 'view-groups');

  await page.getByRole('link', { name: /^Invoice/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Invoice' })).toBeVisible();
  await page.getByRole('link', { name: /^Notes and text/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Notes and text' })).toBeVisible();
  const table = page.locator('.documents-table');
  await expect(table.getByText('Water.txt', { exact: true })).toBeVisible();
  await expect(table.getByText('Power.txt', { exact: true })).toBeVisible();
  await expect(table.getByText('Lease.txt', { exact: true })).toHaveCount(0);
  // Where it really is, below its name.
  await expect(table.locator('.item-folder')).toHaveText(['House']);
  await shot(page, 'view-files');

  // It opens beside the list, and its category can be changed there: the list follows.
  await table.getByRole('link', { name: /Water/ }).click();
  await expect(page).toHaveURL(/view=by-category&at=invoice&at=note.*doc=/);
  await page.goBack();
  await page.goBack();
  await expect(groups(page, 'Type')).toHaveCount(1);
  await page.goBack();
  await expect(groups(page, 'Category')).toHaveCount(3);

  // The choice is kept for this person, and the folders are one choice away.
  await page.goto('/documents?space=' + slug);
  await expect(groups(page, 'Category')).toHaveCount(3);
  await pick(page, 'Folders');
  await expect(page.getByText('House', { exact: true })).toBeVisible();
  await page.goto('/documents?space=' + slug);
  await expect(page.getByText('House', { exact: true })).toBeVisible();
});

test('a space opens as its view, and a document finds its place when it gets a category', async ({ page }) => {
  const slug = await makeSpace(page, 'Archive', { categories, views: [byCategory], defaultView: 'by-category' });
  const id = await store(page, slug, 'Deed.txt');
  await page.goto('/documents?space=' + slug);
  await expect(groups(page, 'Category')).toHaveText(['No category1 document']);
  const put = await page.request.put(`/api/files/${id}/category`, { data: { category: 'contract' }, headers: { 'x-site': slug } });
  expect(put.ok()).toBe(true);
  // Coming back online asks at once, as the space's own signal does where there is one.
  await page.evaluate(() => dispatchEvent(new Event('online')));
  await expect(groups(page, 'Category')).toHaveText(['Contract1 document'], { timeout: 15_000 });
  await page.goto(`/documents?space=${slug}&file=${id}`);
  await expect(page.getByText('Contract', { exact: true }).or(page.locator('dd', { hasText: 'Contract' })).first()).toBeVisible();
  await page.getByRole('button', { name: 'Change category' }).click();
  await page.getByRole('combobox', { name: 'Category' }).selectOption('Invoice');
  await expect(page.locator('dd', { hasText: 'Invoice' })).toBeVisible();
});

test('categories are made, changed and removed in the space’s settings', async ({ page }) => {
  const slug = await makeSpace(page, 'Sorting', { autoLabel: true });
  await page.goto('/settings/spaces/' + slug);
  const part = page.getByRole('region', { name: 'Categories' });
  await expect(part.getByText('Invoice, Receipt')).toBeVisible();
  // Nothing reaches past the edge, which would widen the whole page on a phone.
  expect(await page.locator('#page').evaluate((el) => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await part.getByRole('button', { name: 'Start with 6 common ones' }).click();
  await expect(part.getByRole('button', { name: /^Edit/ })).toHaveCount(6);
  await part.getByRole('button', { name: 'Add a category' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Name' }).fill('invoice');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('There is already a category with that name.');
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Permit');
  await dialog.getByRole('textbox', { name: /What belongs here/ }).fill('Allows something to be built');
  await shot(page, 'category-dialog');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(part.getByRole('button', { name: 'Edit Permit' })).toBeVisible();
  await part.scrollIntoViewIfNeeded();
  await shot(page, 'categories');
  await part.getByRole('button', { name: 'Edit Letter' }).click();
  await dialog.getByRole('button', { name: 'Remove' }).click();
  await expect(dialog.getByRole('heading', { name: 'Remove Letter?' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Remove' }).click();
  await expect(part.getByRole('button', { name: 'Edit Letter' })).toHaveCount(0);
  const saved = (await settingsOf(page, slug)) as { autoLabel: boolean; categories: { id: string; hint?: string }[] };
  expect(saved.autoLabel).toBe(true);
  expect(saved.categories.map((c) => c.id)).toEqual(['invoice', 'receipt', 'contract', 'statement', 'certificate', 'permit']);
  expect(saved.categories.at(-1)!.hint).toBe('Allows something to be built');

  const asked: unknown[] = [];
  await page.route('**/api/label', (route) => {
    asked.push(route.request().postDataJSON());
    return route.fulfill({ status: 202, json: { queued: 3, skipped: 0, more: false } });
  });
  await part.getByRole('button', { name: 'Sort documents already here' }).click();
  await dialog.getByRole('button', { name: 'Sort them' }).click();
  await expect(part.getByRole('status')).toHaveText('Reading 3 documents. Follow it in Activity.');
  expect(asked).toEqual([{ folderId: 'root', relabel: true }]);
});

test('views are made and changed, and the space can open as one', async ({ page }) => {
  const slug = await makeSpace(page, 'Looks', { categories });
  await store(page, slug, 'Deed.txt', 'contract');
  await page.goto('/documents?space=' + slug);
  await expect(page.getByText('Deed.txt', { exact: true })).toBeVisible();
  await pick(page, 'Add a view…');
  const part = page.getByRole('region', { name: 'Views' });
  await expect(part.getByRole('heading', { name: 'Views' })).toBeFocused();
  await part.getByRole('button', { name: 'Add a view' }).click();
  await page.getByText('By category', { exact: true }).last().click();
  const dialog = page.getByRole('dialog', { name: 'Add a view' });
  await expect(dialog.getByRole('textbox', { name: 'Name' })).toHaveValue('By category');
  await dialog.getByRole('button', { name: 'Remove level 2' }).click();
  await dialog.getByRole('button', { name: 'Add a level' }).click();
  await dialog.getByRole('combobox', { name: 'Level 2' }).selectOption('Type');
  await dialog.getByRole('checkbox', { name: /Open the space like this/ }).check();
  await shot(page, 'view-dialog');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(part.getByText('Category, then type · The space opens like this')).toBeVisible();
  await shot(page, 'views');
  expect(await settingsOf(page, slug)).toMatchObject({ categories, defaultView: 'by-category', views: [{ id: 'by-category', groupBy: ['category', 'type'] }] });
  await part.getByRole('link', { name: 'Open By category' }).click();
  await expect(groups(page, 'Category')).toHaveText(['Contract1 document']);
  await page.goto('/settings/spaces/' + slug);
  await part.getByRole('button', { name: /^Edit By category/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(part.getByRole('button', { name: /^Edit/ })).toHaveCount(0);
  const now = await settingsOf(page, slug);
  expect(now.views).toBeUndefined();
  expect(now.defaultView).toBeUndefined();
});
