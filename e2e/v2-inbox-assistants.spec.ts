import { test, expect, type Page } from '@playwright/test';
import { assistant, signIn } from './support';

// Against the real server: the choice is made on the page, and an assistant with a token of its own meets it.
const section = (page: Page) => page.getByRole('region', { name: 'Assistants and your Inbox' });
const choice = (page: Page, name: string) => section(page).getByRole('radio', { name, exact: true });
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const shot = async (page: Page, name: string) => {
  if (!process.env.V2_SHOTS) return;
  await section(page).scrollIntoViewIfNeeded();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.V2_SHOTS}/${test.info().project.name}-${name}.png`, animations: 'disabled', scale: 'css' });
};

test('the person chooses how assistants reach their inbox, and that is what an assistant meets', async ({ page }) => {
  test.slow();
  await signIn(page);
  // Both sizes of screen share one server, and with it one person's choice.
  expect((await page.request.put('/api/messages/assistants', { data: { access: 'read' } })).ok()).toBe(true);
  await page.request.post('/api/messages/inbox', { headers: { 'x-site': 'local-drive' } });
  let slug = '';
  await expect
    .poll(async () => {
      const { inbox } = (await (await page.request.get('/api/messages/inbox')).json()) as { inbox: { slug: string; ready: boolean } | null };
      slug = inbox?.slug ?? '';
      return inbox?.ready;
    }, { timeout: 40_000 })
    .toBe(true);

  const { tool, api } = await assistant(page);
  const read = () => tool('drive_list-message-threads', { space: slug });
  const act = () => tool('drive_put-away-message-thread', { space: slug, threadId: 'none', away: true });
  const inbox = async () => (JSON.parse((await tool('drive_list-spaces', {})).text) as { inbox?: object }).inbox;

  await page.goto('/settings/connections');
  await expect(choice(page, 'Read')).toBeChecked();
  await expect(section(page)).toContainText('can be fooled by what it reads here');
  expect(await fits(page)).toBe(true);
  await shot(page, 'inbox-assistants');
  expect(await inbox()).toEqual({ space: slug, access: 'read' });
  expect((await read()).refused).toBe(false);
  expect((await act()).text).toContain('may read the inbox but not change');

  await choice(page, 'Off').check();
  await expect(section(page).getByRole('status')).toHaveText('Saved.');
  await shot(page, 'inbox-assistants-off');
  expect(await inbox()).toEqual({ access: 'off' });
  for (const asked of [await read(), await act()]) {
    expect(asked.refused).toBe(true);
    expect(asked.text).toContain('closed to assistants');
    expect(asked.text).toContain('Settings → Connections');
  }
  // It cannot open it itself, nor go round by the routes of the app, which work as before for the person.
  expect((await api.put('/api/messages/assistants', { data: { access: 'act' } })).status()).toBe(403);
  expect((await api.get('/api/messages/threads', { headers: { 'x-site': slug } })).status()).toBe(403);
  expect((await page.request.get('/api/messages/threads', { headers: { 'x-site': slug } })).status()).toBe(200);
  await page.reload();
  await expect(choice(page, 'Off')).toBeChecked();

  await choice(page, 'Read and act').check();
  await expect(section(page).getByRole('status')).toHaveText('Saved.');
  // Let through now: it is the inbox that answers there is no such conversation.
  expect((await act()).text).not.toContain('Assistants may');
  expect((await act()).text).not.toContain('closed to assistants');
  expect((await tool('drive_remove-message-source', { space: slug, sourceId: 'any' })).text).toContain('done by the person');
  expect((await tool('drive_list-tasks', { space: slug })).text).toContain('does not work in an inbox');
});

test('a choice that is not saved is not shown as made', async ({ page }) => {
  await signIn(page);
  await page.route('**/api/messages/assistants', (r) => (r.request().method() === 'PUT' ? r.fulfill({ status: 503, json: { detail: 'Not now. Try again.' } }) : r.fulfill({ json: { access: 'read' } })));
  await page.goto('/settings/connections');
  await choice(page, 'Off').click();
  await expect(section(page).getByRole('alert')).toHaveText('Not now. Try again.');
  await expect(choice(page, 'Read')).toBeChecked();
});

test('a lookup begun while a choice is being saved does not put the old one back', async ({ page }) => {
  await signIn(page);
  let lookups = 0;
  const hold = () => {
    let open = () => {};
    return { until: new Promise<void>((done) => (open = done)), open: () => open() };
  };
  const save = hold();
  const late = hold();
  await page.route('**/api/messages/assistants', async (r) => {
    if (r.request().method() === 'PUT') {
      await save.until;
      return r.fulfill({ json: { access: 'act' } });
    }
    if (++lookups > 1) await late.until;
    return r.fulfill({ json: { access: 'off' } });
  });
  await page.goto('/settings/connections');
  await expect(choice(page, 'Off')).toBeChecked();
  const before = lookups;
  await choice(page, 'Read and act').click();
  const tabs = page.getByRole('navigation', { name: 'Settings' });
  await tabs.getByRole('link', { name: 'Appearance' }).click();
  await tabs.getByRole('link', { name: 'Connections' }).click();
  await expect.poll(() => lookups).toBeGreaterThan(before);
  save.open();
  await expect(section(page).getByRole('status')).toHaveText('Saved.');
  const answered = page.waitForResponse((r) => r.url().endsWith('/api/messages/assistants') && r.request().method() === 'GET');
  late.open();
  await (await answered).finished();
  await page.waitForTimeout(200);
  await expect(choice(page, 'Read and act')).toBeChecked();
});
