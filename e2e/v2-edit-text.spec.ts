import { test, expect, type Page } from '@playwright/test';
import { signIn } from './support';

// Against the real server: what is saved is read back from it, and another person's save is a real one.

test.use({ locale: 'en-GB', timezoneId: 'UTC' });
test.beforeEach(async ({ page }) => {
  await signIn(page);
  const { plugins } = (await (await page.request.get('/api/plugins')).json()) as { plugins: { id: string }[] };
  for (const { id } of plugins) await page.request.delete('/api/plugins/' + id);
});

let count = 0;
async function store(page: Page, name: string, text: string | Buffer, type = 'text/plain') {
  const at = name.lastIndexOf('.');
  const unique = `${name.slice(0, at)} ${Date.now()}${count++}${name.slice(at)}`;
  const answer = await page.request.post('/api/folders/root/content?name=' + encodeURIComponent(unique), { data: text, headers: { 'content-type': type } });
  expect(answer.ok(), await answer.text()).toBe(true);
  return ((await answer.json()) as { id: string }).id;
}
const newest = async (page: Page, id: string) => ((await (await page.request.get('/api/files/' + id)).json()) as { version: { id: string } }).version.id;
const stored = async (page: Page, id: string) => (await page.request.get(`/api/files/${id}/content`)).text();
const versions = async (page: Page, id: string) => ((await (await page.request.get(`/api/files/${id}/versions`)).json()) as unknown[]).length;
const elsewhere = async (page: Page, id: string, text: string) => {
  const answer = await page.request.put(`/api/files/${id}/content?expectedVersion=${await newest(page, id)}`, { data: text, headers: { 'content-type': 'text/plain' } });
  expect(answer.ok(), await answer.text()).toBe(true);
};
const own = (page: Page, id: string) => page.goto('/documents?space=local-drive&file=' + id);
const beside = (page: Page, id: string) => page.goto('/documents?space=local-drive&folder=root&in=local-drive&doc=' + id);
const text = (page: Page) => page.getByRole('textbox', { name: /^Text of/ });
const edit = (page: Page) => page.getByRole('button', { name: 'Edit', exact: true }).click();
const shot = (page: Page, name: string, info: { project: { name: string } }) =>
  process.env.V2_SHOTS ? page.screenshot({ path: `${process.env.V2_SHOTS}/${info.project.name}-${name}.png`, animations: 'disabled', scale: 'css' }) : undefined;

test('a note is written, looked at and saved as a new version', async ({ page }, info) => {
  const id = await store(page, 'Garden.md', '# Garden\n\nBuy bulbs.\n\n- [ ] Dig\n', 'text/markdown');
  await own(page, id);
  await expect(page.getByRole('heading', { name: 'Garden', exact: true })).toBeVisible();
  await edit(page);
  await expect(text(page)).toBeFocused();
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('Water on **Friday**.');
  await expect(page.getByRole('status').filter({ hasText: 'Not saved' })).toBeVisible();
  await shot(page, 'edit-markdown', info);
  await page.getByRole('button', { name: 'Formatted' }).click();
  await expect(page.locator('.markdown strong')).toHaveText('Friday');
  await page.getByRole('button', { name: 'Write' }).click();

  // The keys save and stay.
  await text(page).click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toBeVisible();
  expect(await stored(page, id)).toBe('# Garden\n\nBuy bulbs.\n\n- [ ] Dig\nWater on **Friday**.');
  await page.keyboard.type(' And Monday.');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(text(page)).toHaveCount(0);
  await expect(page.locator('.preview .markdown')).toContainText('Water on Friday. And Monday.');
  expect(await stored(page, id)).toContain('And Monday.');
  expect(await versions(page, id)).toBe(3);
});

test('line ends stay as they were', async ({ page }) => {
  const id = await store(page, 'Windows.txt', 'one\r\ntwo\r\n');
  await own(page, id);
  await edit(page);
  await text(page).click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.type('zero');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(text(page)).toHaveCount(0);
  expect(await stored(page, id)).toBe('zero\r\none\r\ntwo\r\n');
});

test('what someone else saved is never written over unasked', async ({ page }, info) => {
  const id = await store(page, 'Shared.txt', 'first\n');
  await beside(page, id);
  await edit(page);
  await text(page).click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('mine');
  await elsewhere(page, id, 'theirs\n');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const notice = page.getByRole('alert').filter({ hasText: 'A newer version was saved' });
  await expect(notice).toBeVisible();
  expect(await stored(page, id)).toBe('theirs\n');
  await page.getByRole('button', { name: 'Newer version' }).click();
  await expect(page.locator('.text-edit pre')).toHaveText('theirs\n');
  await shot(page, 'edit-conflict', info);
  await notice.getByRole('button', { name: 'Save mine as the newest' }).click();
  await expect(text(page)).toHaveCount(0);
  await expect(page.locator('.preview pre')).toHaveText('first\nmine');
  expect(await stored(page, id)).toBe('first\nmine');
  expect(await versions(page, id)).toBe(3);

  // Or given up: theirs is what is there.
  await edit(page);
  await text(page).click();
  await page.keyboard.type('x');
  await elsewhere(page, id, 'theirs again\n');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await notice.getByRole('button', { name: 'Discard mine' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Discard' }).click();
  await expect(page.locator('.preview pre')).toHaveText('theirs again\n');
  expect(await stored(page, id)).toBe('theirs again\n');
});

test('a save whose answer was lost is not made twice', async ({ page }) => {
  const id = await store(page, 'Lost.txt', 'a\n');
  await own(page, id);
  await edit(page);
  await text(page).click();
  await page.keyboard.type('b');
  let dropped = false;
  await page.route('**/api/files/*/content?expectedVersion=*', async (route) => {
    if (dropped) return route.continue();
    dropped = true;
    await route.fetch();
    return route.abort();
  });
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.edit-trouble').first()).toContainText('Your text is still here');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(text(page)).toHaveCount(0);
  expect(await versions(page, id)).toBe(2);
});

test('what is not saved is kept while other documents are looked at, and asked about before it goes', async ({ page }) => {
  const id = await store(page, 'Kept.txt', 'old\n');
  await beside(page, id);
  await edit(page);
  await text(page).click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.type('new ');
  // Escape is the text's: the document stays open.
  await page.keyboard.press('Escape');
  await expect(text(page)).toBeVisible();
  await page.getByRole('complementary', { name: 'Document' }).getByRole('button', { name: 'Close', exact: true }).first().click();
  await expect(text(page)).toHaveCount(0);
  await page.evaluate((to) => { history.pushState(null, '', to); dispatchEvent(new PopStateEvent('popstate')); }, '/documents?space=local-drive&file=' + id);
  await expect(text(page)).toContainText('new old');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(text(page)).toContainText('new old');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Discard' }).click();
  await expect(page.locator('.preview pre')).toHaveText('old\n');
  expect(await stored(page, id)).toBe('old\n');
});

test('code has colours, and only text can be edited', async ({ page }, info) => {
  const id = await store(page, 'plan.json', '{\n  "bulbs": 40,\n  "beds": ["north", true]\n}\n', 'application/json');
  await own(page, id);
  await edit(page);
  await expect(page.locator('.cm-lineNumbers')).toBeVisible();
  await expect(page.locator('.tok-string').first()).toBeVisible();
  await text(page).click();
  await page.keyboard.press('ControlOrMeta+f');
  await expect(page.locator('.cm-search')).toBeVisible();
  await shot(page, 'edit-code', info);
  await own(page, await store(page, 'Photo.png', 'x', 'image/png'));
  await expect(page.getByRole('link', { name: 'Download', exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);
  await own(page, await store(page, 'Latin.txt', Buffer.from([0x62, 0xe5, 0x74])));
  await edit(page);
  await expect(page.getByText('not UTF-8')).toBeVisible();
});

const WRITER = `export default ({ container, file, emit }) => {
  const area = document.createElement('textarea'), save = document.createElement('button'), says = document.createElement('p');
  area.value = new TextDecoder().decode(file.bytes); save.textContent = 'Keep'; says.textContent = file.writable ? 'may save' : 'may only show';
  save.onclick = () => emit('save', { content: area.value });
  addEventListener('message', (e) => { if (e.data?.type === 'canopy:save-result') says.textContent = e.data.ok ? 'kept' : 'refused: ' + e.data.error; });
  container.append(area, save, says);
};`;
test('a viewer of one’s own saves only when it was let', async ({ page }, info) => {
  const manifest = { id: 'writer', name: 'Writer', version: '1', capabilities: [{ kind: 'item:read' }, { kind: 'item:write' }], contributes: { viewers: [{ id: 'view', match: ['.shed'] }] } };
  const id = await store(page, 'Plan.shed', 'one\n');
  const answer = await page.request.put('/api/viewers', { data: { manifest, source: WRITER, acceptCapabilities: [{ kind: 'item:read' }] } });
  expect(answer.ok(), await answer.text()).toBe(true);
  const viewer = ((await answer.json()) as { id: string }).id;
  await page.request.put(`/api/plugins/${viewer}/kinds`, { data: { kinds: ['.shed'] } });
  const inside = page.locator('#page .preview').frameLocator('iframe');
  await own(page, id);
  await expect(inside.getByText('may only show')).toBeVisible();
  await inside.getByRole('textbox').fill('two\n');
  await inside.getByRole('button', { name: 'Keep' }).click();
  await expect(inside.getByText('refused')).toBeVisible();
  expect(await stored(page, id)).toBe('one\n');

  await page.goto('/settings/viewers');
  await page.getByRole('checkbox', { name: 'May save the text files you open with it' }).check();
  await expect(page.getByRole('checkbox', { name: 'May save the text files you open with it' })).toBeEnabled();
  await shot(page, 'viewer-may-save', info);
  await own(page, id);
  await expect(inside.getByText('may save')).toBeVisible();
  await inside.getByRole('textbox').fill('two\n');
  await inside.getByRole('button', { name: 'Keep' }).click();
  await expect(inside.getByText('kept')).toBeVisible();
  expect(await stored(page, id)).toBe('two\n');
  // Its own save does not start it over, and the next is made on top of it.
  await inside.getByRole('textbox').fill('three\n');
  await inside.getByRole('button', { name: 'Keep' }).click();
  await expect.poll(() => stored(page, id)).toBe('three\n');
  await expect(inside.getByText('kept')).toBeVisible();

  await inside.getByRole('textbox').fill('mine\n');
  await elsewhere(page, id, 'theirs\n');
  await inside.getByRole('button', { name: 'Keep' }).click();
  const notice = page.getByRole('alert').filter({ hasText: 'A newer version was saved' });
  await expect(notice).toBeVisible();
  await expect(inside.getByText('refused')).toBeVisible();
  expect(await stored(page, id)).toBe('theirs\n');
  await notice.getByRole('button', { name: 'Discard mine' }).click();
  await expect(inside.getByRole('textbox')).toHaveValue('theirs\n');
});
