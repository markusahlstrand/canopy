import { test, expect, type Page } from '@playwright/test';
import { signIn } from './support';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

// Against the real server, in spaces of the test's own. Every name here is invented.
const shot = async (page: Page, name: string) => {
  if (!process.env.V2_SHOTS) return;
  await page.mouse.move(0, 0);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.V2_SHOTS}/${test.info().project.name}-${name}.png`, animations: 'disabled', scale: 'css' });
};
const at = (slug: string) => ({ 'x-site': slug });
async function makeSpace(page: Page, name: string, more: object = {}) {
  const slug = name.toLowerCase().replaceAll(' ', '-') + '-' + Date.now().toString(36);
  const made = await page.request.post('/api/sites', { data: { name, slug, settings: { name, icon: 'folder', color: '#3b82f6', ...more } } });
  expect(made.ok(), await made.text()).toBeTruthy();
  await expect
    .poll(async () => ((await (await page.request.get('/api/sites')).json()) as { slug: string }[]).some((s) => s.slug === slug), { timeout: 30_000 })
    .toBe(true);
  return slug;
}
async function folder(page: Page, slug: string, name: string, parent = 'root') {
  const answer = await page.request.post(`/api/folders/${parent}/folders`, { data: { name }, headers: at(slug) });
  expect(answer.ok(), await answer.text()).toBe(true);
  return ((await answer.json()) as { id: string }).id;
}
async function store(page: Page, slug: string, name: string, into = 'root') {
  const answer = await page.request.post(`/api/folders/${into}/content?name=${encodeURIComponent(name)}`, { data: 'x', headers: { ...at(slug), 'content-type': 'text/plain' } });
  expect(answer.ok(), await answer.text()).toBe(true);
}
type Flow = { id: string; name: string; enabled: boolean; graph: { nodes: Record<string, unknown>[]; edges: unknown[]; versions: string } };
const flows = async (page: Page) => ((await (await page.request.get('/api/flows')).json()) as { flows: Flow[] }).flows;
const add = async (page: Page, button: ReturnType<Page['getByRole']>, what: string) => {
  await button.click();
  await page.getByRole('menuitem', { name: what, exact: true }).click();
};
const step = (page: Page, says: RegExp | string) => page.locator('.step').filter({ hasText: says });

test.beforeEach(async ({ page }) => {
  await signIn(page);
  for (const { id } of await flows(page)) await page.request.delete('/api/flows/' + id);
});

test('a flow is made from the top down, shows what it would act on, and is saved', async ({ page }) => {
  const mine = test.info().project.name;
  const bank = await makeSpace(page, `Bank ${mine}`);
  const books = await makeSpace(page, `Books ${mine}`);
  const year = await folder(page, bank, '2026', await folder(page, bank, 'Invoices'));
  await store(page, bank, 'Paper.pdf', await folder(page, bank, '11', year));
  await store(page, bank, 'Ink.pdf', await folder(page, bank, '12', year));
  await store(page, bank, 'Loose.pdf');
  await folder(page, books, 'Accounting');

  await page.goto('/flows');
  await page.getByRole('button', { name: 'New flow' }).click();
  await expect(page).toHaveURL(/\/flows\/new$/);
  const save = page.getByRole('button', { name: 'Save', exact: true });
  await expect(save).toBeDisabled();
  await page.getByRole('textbox', { name: 'Name' }).fill('Invoices to the books');
  await shot(page, 'flow-new');

  await step(page, /^When/).getByRole('button', { expanded: false }).click();
  await page.locator('.pick').filter({ hasText: `Bank ${mine}` }).click();
  await page.getByRole('button', { name: 'Done' }).click();
  await page.getByRole('button', { name: /^Or start with: copy/ }).click();
  await expect(page.locator('.step')).toHaveCount(3);

  // A check goes in between, before the wait.
  await add(page, page.getByRole('button', { name: 'Add a step here' }).first(), 'Check something');
  const check = page.locator('[data-step="check-1"]');
  await expect(check.getByRole('button', { expanded: true })).toBeFocused();
  await check.getByRole('combobox', { name: 'Look at' }).selectOption('The path of its folder');
  await check.getByRole('button', { name: 'Choose…' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Invoices' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Choose this folder' }).click();
  await expect(check.getByRole('textbox', { name: /^Folder/ })).toHaveValue('Invoices');
  await check.getByRole('combobox', { name: 'It is' }).selectOption('in a folder that looks like');
  await check.getByRole('textbox', { name: /^Folder/ }).fill('Invoices/{year}/{month}');
  await shot(page, 'flow-check');

  const copy = page.locator('[data-step="copy-1"]');
  await copy.getByRole('button', { expanded: false }).click();
  await copy.getByRole('combobox', { name: 'Space' }).selectOption(`Books ${mine}`);
  await copy.getByRole('button', { name: 'Choose…' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Accounting' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Choose this folder' }).click();
  await copy.getByRole('button', { name: '{year}' }).click();
  await copy.getByRole('button', { name: '{month}' }).click();
  await expect(copy.getByRole('textbox', { name: /^Folders below it/ })).toHaveValue('{year}/{month}');
  await copy.getByRole('button', { name: 'Done' }).click();
  await expect(copy).toContainText(`Copy to Books ${mine} › Accounting/{year}/{month}`);

  const there = page.getByRole('region', { name: 'Documents there now' });
  await expect(there.getByRole('status')).toHaveText('2 of 3 would be acted on.');
  await expect(there.getByRole('listitem').filter({ hasText: 'Ink.pdf' })).toContainText(`→ Books ${mine} › Accounting/2026/12`);
  await expect(copy.locator('.step-count')).toContainText('2');
  await there.getByRole('checkbox', { name: /Act on these too/ }).check();
  await shot(page, 'flow-whole');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  const ran = page.waitForResponse((r) => /\/api\/flows\/[^/]+\/run$/.test(r.url()));
  await save.click();
  expect((await ran).status()).toBe(202);
  await expect(page).toHaveURL(/\/flows$/);
  await expect(page.getByRole('status').filter({ hasText: 'Invoices to the books is saved, and is looking at the documents already there.' })).toBeVisible();
  const [made] = await flows(page);
  expect(made).toMatchObject({ name: 'Invoices to the books', enabled: true });
  expect(made!.graph.nodes).toMatchObject([
    { type: 'trigger', on: 'arrived', spaces: [bank] },
    { type: 'approval' },
    { type: 'copy', space: books, subfolder: '{year}/{month}' },
    { type: 'check', condition: { field: 'folder', op: 'matches', path: 'Invoices/{year}/{month}' } },
  ]);
});

const simple = (space: string, value = 'new') => ({
  name: 'Mark what comes',
  enabled: true,
  graph: {
    nodes: [
      { id: 'trigger', type: 'trigger', on: 'arrived', spaces: [space] },
      { id: 'check-1', type: 'check', condition: { field: 'extension', values: ['pdf'] } },
      { id: 'label-1', type: 'label', value },
      { id: 'label-2', type: 'label', value: 'other' },
    ],
    edges: [
      { from: 'trigger', to: 'check-1', branch: 'next' },
      { from: 'check-1', to: 'label-1', branch: 'yes' },
      { from: 'check-1', to: 'label-2', branch: 'no' },
    ],
    versions: 'first',
  },
});

test('a flow is changed, left unsaved, gone back to, and never written over someone else’s', async ({ page }) => {
  const slug = await makeSpace(page, 'Desk');
  const made = (await (await page.request.put('/api/flows', { data: simple(slug) })).json()) as Flow;
  await page.goto('/flows');
  await page.getByRole('link', { name: 'Edit Mark what comes' }).click();
  await expect(page.getByRole('group', { name: /^If no/ })).toContainText('Add the tag ‘other’');
  await shot(page, 'flow-branches');

  // What only a no led to goes with the check, and comes back with it.
  await step(page, 'Is it a PDF?').getByRole('button', { expanded: false }).click();
  await page.getByRole('button', { name: 'Remove step' }).click();
  await expect(page.getByRole('status').filter({ hasText: '2 steps removed' })).toBeVisible();
  await expect(page.locator('.step')).toHaveCount(2);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator('.step')).toHaveCount(4);

  await step(page, '‘new’').getByRole('button', { expanded: false }).click();
  await page.getByRole('textbox', { name: 'Tag' }).fill('unread');
  await page.getByRole('link', { name: 'All flows' }).click();
  await page.getByRole('link', { name: 'Edit (changes not saved) Mark what comes' }).click();
  await expect(page.locator('.step').filter({ hasText: '‘unread’' })).toHaveCount(1);

  const theirs = await page.request.put('/api/flows', { data: { ...simple(slug, 'theirs'), id: made.id } });
  expect(theirs.ok()).toBe(true);
  const save = page.getByRole('button', { name: 'Save', exact: true });
  await save.click();
  await expect(page.getByRole('alert')).toContainText('changed somewhere else meanwhile');
  expect((await flows(page))[0]!.graph.nodes[2]).toMatchObject({ value: 'theirs' });
  await save.click();
  await expect(page.getByRole('status').filter({ hasText: 'Mark what comes is saved.' })).toBeVisible();
  expect((await flows(page))[0]!.graph.nodes[2]).toMatchObject({ value: 'unread' });

  // A copy starts from it and is another flow; deleting one leaves the other.
  await page.getByRole('link', { name: 'Make a copy of Mark what comes' }).click();
  await expect(page.getByRole('textbox', { name: 'Name' })).toHaveValue('Mark what comes (copy)');
  await save.click();
  await expect.poll(async () => (await flows(page)).length).toBe(2);
  await page.getByRole('link', { name: 'Edit Mark what comes (copy)' }).click();
  await page.getByRole('button', { name: 'Delete flow…' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Mark what comes (copy) is deleted.' })).toBeVisible();
  expect((await flows(page)).map((f) => f.name)).toEqual(['Mark what comes']);
});

test('a check for a chosen folder says where it is now, and when it is gone', async ({ page }) => {
  const slug = await makeSpace(page, `Papers ${test.info().project.name}`);
  const bank = await folder(page, slug, 'Bank');
  await store(page, slug, 'June.pdf', await folder(page, slug, '2026', bank));
  await store(page, slug, 'Loose.pdf');
  await page.request.put('/api/flows', { data: simple(slug) });

  await page.goto('/flows');
  await page.getByRole('link', { name: 'Edit Mark what comes' }).click();
  const check = page.locator('[data-step="check-1"]');
  await check.getByRole('button', { expanded: false }).click();
  await check.getByRole('combobox', { name: 'Look at' }).selectOption('The folder it is in');
  await check.getByRole('button', { name: 'Choose…' }).click();
  // The top level is every document there: not one to choose.
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Choose this folder' })).toBeDisabled();
  await page.getByRole('dialog').getByRole('button', { name: 'Bank' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Choose this folder' }).click();
  await expect(check).toContainText('Is it in Bank, or a folder in it?');
  await expect(check.locator('.step-count')).toContainText('2');
  await expect(page.locator('[data-step="label-1"] .step-count')).toContainText('1');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Mark what comes is saved.' })).toBeVisible();
  expect((await flows(page))[0]!.graph.nodes[1]).toMatchObject({ condition: { field: 'in-folder', space: slug, folderId: bank, below: true } });

  const moved = await page.request.patch(`/api/folders/${bank}`, { data: { name: 'Statements' }, headers: at(slug) });
  expect(moved.ok(), await moved.text()).toBe(true);
  await page.reload();
  await page.getByRole('link', { name: 'Edit Mark what comes' }).click();
  await expect(check).toContainText('Is it in Statements, or a folder in it?');
  await expect(page.locator('[data-step="label-1"] .step-count')).toContainText('1');
  await check.getByRole('button', { expanded: false }).click();
  await shot(page, 'flow-folder');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  // Gone and not theirs to see are answered alike, and neither names a folder.
  // Only a connected source deletes folders, so both answers are made here.
  await page.route(`**/api/folders/${bank}/metadata`, (route) => route.fulfill({ status: 404, json: { detail: 'folder not found' } }));
  await page.route('**/api/flows', async (route) => {
    const response = await route.fetch();
    const list = (await response.json()) as { flows: { folders: { space: string; folderId: string }[] }[] };
    expect(list.flows[0]!.folders).toEqual([{ space: slug, folderId: bank, state: 'found', path: 'Statements' }]);
    await route.fulfill({ response, json: { ...list, flows: list.flows.map((f) => ({ ...f, folders: [{ space: slug, folderId: bank, state: 'missing' }] })) } });
  });
  await page.goto('/flows');
  await expect(page.getByText('A folder this flow looks for is gone, or you can’t see it.')).toBeVisible();
  await page.getByRole('link', { name: 'Edit Mark what comes' }).click();
  await expect(check).toContainText('Is it in a folder that is gone, or that you can’t see?');
  await check.getByRole('button', { expanded: false }).click();
  await expect(check.getByRole('alert')).toContainText('This folder is gone, or you can’t see it.');
  await expect(check).not.toContainText('Statements');
  await shot(page, 'flow-folder-gone');
});
