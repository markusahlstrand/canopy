import { test, expect, type Page } from '@playwright/test';
import { deploy } from './deploy';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

// Invented space, file and task.
const sites = [{ name: 'Home', slug: 'home', icon: 'home', current: true }];
const file = { id: 'f1', name: 'Seeds and bulbs.txt', folder_id: 'root', current_version_id: 'v1', created_at: '2026-06-01T08:00:00Z', updated_at: '2026-06-12T08:00:00Z', state: 'live', deleted_at: null, suggested_name: null, suggested_version_id: null, pinned_name: null, original_name: null };
const task = { id: '1', title: 'Repaint the garden shed', due: '2026-06-16', status: 'needs-action', parentId: null, notes: '', revision: 1, listId: null, assignee: null };

type Read = { id: string; operation: string };
async function mock(page: Page, broken: Record<string, unknown> = {}) {
  const answers: Record<string, unknown> = {
    'drive/list-tasks': { tasks: [task], steps: [], lists: [], me: 'ada', settings: { showDaysBefore: 7 }, canWrite: true },
    'drive/calendar': { events: [], tasks: [], canWrite: true, me: 'ada' },
    'drive/get-folder': { id: 'root', name: 'Root', path: '', parent_id: null, canWrite: true, canManage: true },
    'drive/list-folders': [{ id: 'Bills', name: 'Bills' }],
    'drive/list-folder': [file],
    'drive/list-shared-folders': { folders: [] },
    'drive/get-source': { source: null },
    'drive/get-file': { file, version: { id: 'v1', mime: 'text/plain', size: 20, source: 'blob', blob_ref: 'b1', created_at: '2026-06-01T08:00:00Z' }, canWrite: true },
    'drive/file-details': { labels: [], description: '', revision: 1, category: null, canWrite: true },
    'drive/graph-entities': { entities: [], groups: [], canMerge: false },
    'drive/graph-suggestions': { claims: [] },
    'drive/search': { hits: [] },
  };
  await page.clock.setFixedTime(new Date('2026-06-16T08:00:00Z'));
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: sites }));
  await page.route('**/api/flow-deliveries*', (r) => r.fulfill({ json: { deliveries: [] } }));
  await page.route('**/api/flows', (r) => r.fulfill({ json: { flows: [], spaces: sites } }));
  await page.route('**/api/mail', (r) => r.fulfill({ json: { configured: false, address: null, allowlist: [] } }));
  await page.route('**/api/messages/inbox', (r) => r.fulfill({ json: { inbox: null } }));
  await page.route('**/api/files/*/versions/*/content*', (r) => r.fulfill({ contentType: 'text/plain', body: 'Foxgloves\n' }));
  await page.route('**/api/reads', (r) => {
    const { reads } = r.request().postDataJSON() as { reads: Read[] };
    return r.fulfill({ json: { answers: reads.map(({ id, operation }) => ({ id, result: broken[operation] ?? answers[operation] ?? [] })) } });
  });
}

async function open(page: Page, path: string, shows: string) {
  await page.goto(path);
  await expect(page.getByText(shows).filter({ visible: true }).first()).toBeVisible();
  await page.waitForLoadState('networkidle');
}
const menu = (page: Page) => page.getByRole('button', { name: 'Open navigation' });
async function go(page: Page, name: string) {
  if (await menu(page).isVisible()) await menu(page).click();
  await page.getByRole('link', { name, exact: true }).click();
}
const alert = (page: Page) => page.getByRole('alert').filter({ visible: true });
const press = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click();
const tasks = (page: Page) => open(page, '/v2/tasks', task.title);
const quickAdd = (page: Page) => page.getByRole('textbox', { name: 'New task' });

test('a new version is loaded once, at the address the person was going to', async ({ page }) => {
  await mock(page);
  await tasks(page);
  const state = await deploy(page);
  await page.evaluate(() => {
    history.pushState(null, '', '/v2/documents?space=home');
    dispatchEvent(new Event('canopy-route'));
  });
  await expect(page.getByText(file.name).filter({ visible: true }).first()).toBeVisible();
  await expect(page).toHaveURL(/\/v2\/documents\?space=home$/);
  expect(state.loads).toBe(1);
});

test('a page left while the version is looked up does not reload the one gone to', async ({ page }) => {
  await mock(page);
  await tasks(page);
  const state = await deploy(page);
  let answer = () => {};
  const held = new Promise<void>((done) => (answer = done));
  await page.route(
    (url) => url.pathname === '/',
    async (r) => {
      if (!r.request().isNavigationRequest()) await held;
      await r.fallback();
    },
  );
  const asked = page.waitForRequest((r) => new URL(r.url()).pathname === '/' && !r.isNavigationRequest());
  await go(page, 'Calendar');
  await asked;
  await go(page, 'Tasks');
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === '/');
  answer();
  await answered;
  await page.waitForTimeout(500);
  expect(state.loads).toBe(0);
  // Back on the page that could not load, it is worth reloading.
  await go(page, 'Calendar');
  await expect(page.getByRole('heading', { name: 'Calendar' })).toBeVisible();
  await expect.poll(() => state.loads).toBe(1);
});

// After the reload the page is up to date, unless the answer came from a server still behind.
for (const [published, says] of [[false, 'This page could not be loaded.'], [true, 'Canopy has been updated.']] as const)
  test(`code still missing after the reload is said, not reloaded again: ${says}`, async ({ page }) => {
    await mock(page);
    await tasks(page);
    const state = await deploy(page);
    page.on('request', (r) => {
      if (r.isNavigationRequest()) state.published = published;
    });
    await page.route(/\/assets\/calendar-[\w-]{8}\.js$/, (r) =>
      r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html>' }),
    );
    await go(page, 'Calendar');
    await expect(alert(page)).toContainText(says);
    await expect.poll(() => state.loads).toBe(1);
    await page.waitForTimeout(1000);
    expect(state.loads).toBe(1);
    await expect(alert(page)).toContainText(says);
    await go(page, 'Tasks');
    await expect(page.getByText(task.title).filter({ visible: true }).first()).toBeVisible();
  });

test('the same newer version is reloaded for once, however long after', async ({ page }) => {
  await mock(page);
  await tasks(page);
  const state = await deploy(page);
  await page.route(/\/assets\/(calendar|memory)-[\w-]{8}\.js$/, (r) =>
    r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html>' }),
  );
  await go(page, 'Calendar');
  await expect.poll(() => state.loads).toBe(1);
  await expect(alert(page)).toContainText('Canopy has been updated.');
  await page.clock.setFixedTime(new Date('2026-06-16T09:00:00Z'));
  await go(page, 'Memory');
  await expect(alert(page)).toContainText('Canopy has been updated.');
  await page.waitForTimeout(1000);
  expect(state.loads).toBe(1);
});

test('a question put to Ask is not reloaded away by a page still being looked up', async ({ page }) => {
  await mock(page);
  await tasks(page);
  const state = await deploy(page);
  let answer = () => {};
  const held = new Promise<void>((done) => (answer = done));
  await page.route(
    (url) => url.pathname === '/',
    async (r) => {
      if (!r.request().isNavigationRequest()) await held;
      await r.fallback();
    },
  );
  await go(page, 'Calendar');
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox', { name: 'Search, or type a question' }).fill('when is the shed');
  await page.getByRole('option', { name: /Ask Canopy/ }).click();
  answer();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Canopy has been updated.');
  await expect(page.locator('#page').getByRole('alert')).toContainText('Canopy has been updated.');
  expect(state.loads).toBe(0);
});

test('the same version that will not load says so, and the sidebar stays', async ({ page }) => {
  await mock(page);
  await tasks(page);
  const state = await deploy(page, { published: false });
  await go(page, 'Calendar');
  await expect(alert(page)).toContainText('This page could not be loaded.');
  expect(state.loads).toBe(0);
  await go(page, 'Tasks');
  await expect(page.getByText(task.title).filter({ visible: true }).first()).toBeVisible();
  await go(page, 'Calendar');
  await press(page, 'Reload');
  await expect(page.getByRole('heading', { name: 'Calendar' })).toBeVisible();
  await expect(alert(page)).toHaveCount(0);
});

test('offline is said, and the tab is not traded for the browser’s error page', async ({ page, context }) => {
  await mock(page);
  await tasks(page);
  const state = await deploy(page);
  await context.setOffline(true);
  await go(page, 'Calendar');
  await expect(alert(page)).toContainText('Could not reach Canopy');
  await press(page, 'Try again');
  await page.waitForTimeout(500);
  expect(state.loads).toBe(0);
  await expect(alert(page)).toContainText('Could not reach Canopy');
  await context.setOffline(false);
  await press(page, 'Try again');
  await expect(page.getByRole('heading', { name: 'Calendar' })).toBeVisible();
  await expect.poll(() => state.loads).toBe(1);
});

test('typed text is never reloaded away', async ({ page }) => {
  await mock(page);
  await tasks(page);
  await quickAdd(page).fill('Water the tomatoes');
  const state = await deploy(page);
  await go(page, 'Calendar');
  await expect(alert(page)).toContainText('Canopy has been updated.');
  expect(state.loads).toBe(0);
  await go(page, 'Tasks');
  await expect(quickAdd(page)).toHaveValue('Water the tomatoes');
  await go(page, 'Calendar');
  // The browser asks before it goes, as it always does with text unsaved.
  page.once('dialog', (dialog) => void dialog.accept());
  await press(page, 'Reload');
  await expect(page.getByRole('heading', { name: 'Calendar' })).toBeVisible();
  await expect(alert(page)).toHaveCount(0);
});

test('a write still on its way holds the reload back', async ({ page }) => {
  await mock(page);
  let answer = () => {};
  const held = new Promise<void>((done) => (answer = done));
  await page.route('**/api/tasks', async (r) => {
    await held;
    await r.fulfill({ json: task }).catch(() => {});
  });
  await tasks(page);
  await quickAdd(page).fill('Water the tomatoes');
  const sent = page.waitForRequest((r) => r.url().endsWith('/api/tasks') && r.method() === 'POST');
  await quickAdd(page).press('Enter');
  await sent;
  const state = await deploy(page);
  await go(page, 'Calendar');
  await expect(alert(page)).toContainText('Canopy has been updated.');
  expect(state.loads).toBe(0);
  answer();
});

test('a document panel that cannot load leaves the list, and can be closed', async ({ page }) => {
  await mock(page);
  await open(page, '/v2/documents?space=home', file.name);
  await deploy(page, { published: false });
  await page.getByRole('link', { name: file.name }).filter({ visible: true }).first().click();
  await expect(alert(page)).toContainText('This document could not be loaded.');
  await press(page, 'Close');
  await expect(alert(page)).toHaveCount(0);
  await expect(page.getByRole('link', { name: file.name }).filter({ visible: true }).first()).toBeVisible();
});

test('a new version met by the document panel reopens the same document', async ({ page }) => {
  await mock(page);
  await open(page, '/v2/documents?space=home', file.name);
  const state = await deploy(page);
  await page.getByRole('link', { name: file.name }).filter({ visible: true }).first().click();
  await expect(page.getByRole('complementary', { name: 'Document' }).getByText('Foxgloves')).toBeVisible();
  expect(state.loads).toBe(1);
});

test('an assistant that cannot load keeps the page, and reloads only when asked', async ({ page }) => {
  await mock(page);
  await tasks(page);
  const state = await deploy(page);
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox', { name: 'Search, or type a question' }).fill('when is the shed');
  await page.getByRole('option', { name: /Ask Canopy/ }).click();
  await expect(alert(page)).toContainText('Canopy has been updated.');
  expect(state.loads).toBe(0);
  await press(page, 'Close');
  await expect(page.getByText(task.title).filter({ visible: true }).first()).toBeVisible();
});

test('a page that fails while drawing says so and leaves the rest', async ({ page }) => {
  await mock(page, { 'drive/graph-entities': { entities: [null], groups: [], canMerge: false } });
  await tasks(page);
  await go(page, 'Memory');
  await expect(alert(page)).toContainText('Something went wrong in this page.');
  await go(page, 'Tasks');
  await expect(page.getByText(task.title).filter({ visible: true }).first()).toBeVisible();
});

test('an app whose own code is missing is not a blank screen', async ({ page }) => {
  await mock(page);
  // index.html's own script comes, and the v2 app it asks for does not.
  await page.route('**/assets/main-*.js', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html>' }));
  await page.goto('/v2/tasks');
  await expect(alert(page)).toContainText('Canopy could not be loaded.');
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
});
