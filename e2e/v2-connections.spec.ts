import { test, expect, type Page } from '@playwright/test';
import { signIn, v2Menu } from './support';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

// Every name, account and number here is invented.
const spaces = [
  { name: 'Home', slug: 'home' },
  { name: 'Maple Studio', slug: 'studio' },
  { name: 'Birch Books', slug: 'books' },
  { name: 'Photo archive', slug: 'photos' },
];
const source = (provider: string, account: string, folder: string) => ({ provider, account, folder, connectionId: 'c-' + account, canUpload: true, boundAt: '2026-05-01T08:00:00Z' });
const at = '2026-12-18T07:30:00Z';
const connected: Record<string, object> = {
  studio: { source: source('canopy.qonto', 'Maple Studio SL', 'Main account') },
  books: { source: source('canopy.a3doc', 'birch-books', 'Invoices'), signIn: { reason: 'mfa', since: '2026-12-17T16:00:00Z' }, waiting: 2 },
  photos: {
    source: source('canopy.a3doc', 'maple-archive', 'Photos'),
    report: { connectionId: 'c', folder: '1', at, complete: true, total: 412, read: 412, skipped: 0, skippedContainers: [], files: 412 },
  },
};
const account = (id: string, provider: string, label: string, threads: number, messages: number) =>
  ({ id, provider, account_label: label, receiver_name: 'Ada Green', state: 'active', threads, messages, last_landed_at: at, erased_at: null });
const ACCOUNTS = [account('g', 'canopy.github', '@ada-example', 12, 87), account('s', 'canopy.slack', 'Maple Studio', 9, 140)];

type World = { sources?: Record<string, object>; inbox?: boolean; accounts?: object[]; manages?: (slug: string) => boolean };
async function world(page: Page, { sources = {}, inbox = false, accounts = [], manages = () => true }: World = {}) {
  const asked: { site: string; operations: string[] }[] = [];
  await page.clock.setFixedTime(new Date('2026-12-18T09:00:00Z'));
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: spaces.map((s) => ({ ...s, current: s.slug === 'home' })) }));
  await page.route('**/api/flow-deliveries*', (r) => r.fulfill({ json: { deliveries: [] } }));
  await page.route('**/api/flows', (r) => r.fulfill({ json: { flows: [], spaces } }));
  await page.route('**/api/messages/inbox', (r) => r.fulfill({ json: { inbox: inbox ? { slug: 'inbox-ada', ready: true } : null } }));
  await page.route('**/api/reads', (r) => {
    const site = r.request().headers()['x-site'] ?? '';
    const reads = r.request().postDataJSON().reads as { id: string; operation: string }[];
    asked.push({ site, operations: reads.map((x) => x.operation) });
    const answer = (operation: string) =>
      operation === 'drive/get-source' ? { source: null, ...sources[site] }
      : operation === 'drive/people-access' ? { canManage: manages(site) }
      : operation === 'drive/message-sources' ? { sources: accounts }
      : operation === 'drive/calendar' ? { events: [] }
      : { tasks: [], steps: [], lists: [], claims: [], entries: [], next: null, settings: { showDaysBefore: 7 }, canWrite: true };
    return r.fulfill({ json: { answers: reads.map(({ id, operation }) => ({ id, result: answer(operation) })) } });
  });
  return asked;
}
const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const shot = async (page: Page, name: string, fullPage = true) => {
  if (!process.env.V2_SHOTS) return;
  await page.mouse.move(0, 0);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.V2_SHOTS}/${name}-${test.info().project.name}.png`, fullPage, animations: 'disabled', scale: 'css' });
};

test('the sidebar leads to Connections, and with nothing connected it says what connecting gives', async ({ page }) => {
  await world(page);
  await page.goto('/v2');
  await v2Menu(page);
  // After the daily sections.
  const links = page.locator('canopy-app-shell .links a');
  await expect(links).toHaveText(['My Day', 'Inbox', 'Calendar', 'Tasks', 'Documents', 'Memory', 'Connections']);
  await links.last().click();
  await expect(page).toHaveURL(/\/v2\/connections$/);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  const mine = region(page, 'Your accounts');
  await expect(mine).toContainText('Only you can see these');
  await expect(mine).toContainText('show up in your Inbox and in search');
  await expect(region(page, 'GitHub').getByRole('button', { name: 'Set up' })).toBeVisible();
  await expect(region(page, 'Slack').getByRole('button', { name: 'Set up' })).toBeVisible();
  const shared = region(page, 'Your spaces');
  await expect(shared).toContainText('Shared with everyone in the space');
  await expect(region(page, 'Home')).toContainText('Files are kept in Canopy');
  await expect(region(page, 'Home').getByRole('link', { name: /Connect in v1 \(Home, opens a new tab\)/ })).toHaveAttribute('href', /\/\?site=home&settings=source$/);
  expect(await fits(page)).toBeTruthy();
  await shot(page, 'connections-empty');
});

test('what needs a new sign-in stands first, in the page and in the sidebar', async ({ page }, info) => {
  const asked = await world(page, { sources: connected, inbox: true, accounts: ACCOUNTS });
  await page.goto('/v2');
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
  await v2Menu(page);
  // My Day asks for it together with the day: no request of its own.
  const link = page.getByRole('link', { name: /^Connections\s*, 1 needs a new sign-in$/ });
  await expect(link).toBeVisible();
  const forSources = asked.filter((a) => a.operations.includes('drive/get-source'));
  expect(forSources.map((a) => a.site).sort()).toEqual(['books', 'home', 'photos', 'studio']);
  expect(forSources.every((a) => a.operations.includes('drive/calendar'))).toBe(true);
  await shot(page, 'sidebar', false);
  await link.click();

  const callout = page.locator('.connections-page > wa-callout');
  await expect(callout).toContainText('Birch Books needs a new sign-in to a3doc.');
  const rows = page.locator('.source');
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0)).toContainText('Birch Books');
  await expect(rows.nth(0)).toContainText('a3doc now asks for a code when this user signs in.');
  await expect(rows.nth(0)).toContainText('2 files wait to be sent');
  await expect(rows.nth(0).getByRole('link', { name: /Sign in again in v1 \(Birch Books/ })).toHaveAttribute('href', /\/\?site=books&settings=source$/);
  await expect(region(page, 'Maple Studio')).toContainText('Qonto · Maple Studio SL · Main account');
  await expect(region(page, 'Maple Studio')).toContainText('Connected since 1 May 2026.');
  await expect(region(page, 'Photo archive')).toContainText('all 412 documents read, one file here for each');
  await expect(rows.last()).toContainText('Home');
  await expect(region(page, 'GitHub')).toContainText('@ada-example');
  await expect(region(page, 'Slack')).toContainText('9 conversations');
  expect(await fits(page)).toBeTruthy();
  await shot(page, 'connections-connected');

  // By keyboard from the notice to the space it is about.
  await callout.getByRole('link', { name: 'See what happened in Birch Books' }).focus();
  await page.keyboard.press('Enter');
  await expect(region(page, 'Birch Books')).toBeFocused();
  await expect(region(page, 'Birch Books')).toBeInViewport();
  if (info.project.name === 'desktop') {
    await page.keyboard.press('Tab');
    await expect(rows.nth(0).getByRole('link', { name: /Sign in again/ })).toBeFocused();
  }
});

test('the sign goes once the sign-in is done, also while My Day still holds the older answer', async ({ page }) => {
  const now = { ...connected };
  const asked = await world(page, { sources: now, inbox: true });
  await page.goto('/v2');
  await v2Menu(page);
  const sign = page.locator('canopy-app-shell .links .attention');
  await expect(sign).toBeVisible();
  now.books = { source: source('canopy.a3doc', 'birch-books', 'Invoices') };
  await page.getByRole('link', { name: /^Connections/ }).click();
  await expect(region(page, 'Birch Books')).toContainText('Connected since');
  await expect(page.locator('.connections-page > wa-callout')).toHaveCount(0);
  await v2Menu(page);
  await expect(sign).toHaveCount(0);
  // It settles: nothing keeps asking or redrawing.
  const before = asked.length;
  await page.waitForTimeout(500);
  expect(asked.length).toBe(before);
  await expect(sign).toHaveCount(0);
});

test('someone who may not connect is told why, and is offered nothing that fails', async ({ page }) => {
  await world(page, { sources: connected, manages: (slug) => slug === 'studio' });
  await page.goto('/v2/connections');
  await expect(page.getByText('That is Home, which you don’t manage.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Set up' })).toHaveCount(0);
  await expect(region(page, 'Birch Books')).toContainText('Only someone who manages this space can change this.');
  await expect(region(page, 'Birch Books').getByRole('link')).toHaveAttribute('href', /\/\?site=books$/);
  await expect(region(page, 'Maple Studio').getByRole('link', { name: /Change in v1/ })).toHaveAttribute('href', /settings=source$/);
  await shot(page, 'connections-refused');
});

test('once there is an inbox, anyone may connect to it', async ({ page }) => {
  await world(page, { inbox: true, manages: () => false });
  await page.goto('/v2/connections');
  await expect(region(page, 'GitHub').getByRole('button', { name: 'Connect GitHub' })).toBeVisible();
  await expect(region(page, 'Slack').getByRole('button', { name: 'Connect Slack' })).toBeVisible();
});

test('the old links into Settings lead to the same connection', async ({ page }) => {
  await world(page, { inbox: true, accounts: ACCOUNTS });
  await page.goto('/v2/settings#connection-github');
  await expect(page).toHaveURL(/\/v2\/connections#connection-github$/);
  await expect(region(page, 'GitHub')).toBeFocused();
  // One of them followed while Settings itself is open.
  await page.goto('/v2/settings');
  await expect(page.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();
  await page.evaluate(() => (location.hash = '#connection-slack'));
  await expect(page).toHaveURL(/\/v2\/connections#connection-slack$/);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  await expect(region(page, 'Slack')).toBeFocused();
  await expect(region(page, 'Slack')).toBeInViewport();
  // Back to Settings works, and the sidebar's own link stays at the top.
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();
});

test('a space’s source link opens its settings in v1 at the source, once', async ({ page }) => {
  await signIn(page);
  await page.goto('/?settings=source');
  const section = page.getByRole('dialog').getByRole('region', { name: 'Source' });
  await expect(section).toBeVisible();
  await expect(section).toBeFocused();
  await expect(section).toBeInViewport();
  await expect(page).not.toHaveURL(/settings=/);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Spaces, current: Acceptance Drive' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

// Pictures of the page in every theme, only when asked for.
test('Connections in every theme', async ({ page }, info) => {
  test.skip(!process.env.V2_SHOTS, 'Screenshots only');
  await world(page, { sources: connected, inbox: true, accounts: ACCOUNTS });
  await page.goto('/v2/connections');
  for (const [theme, modes] of Object.entries({ canopy: ['dark'], paper: ['light', 'dark'], crisp: ['light', 'dark'], night: ['dark'], meadow: ['light', 'dark'] }))
    for (const mode of modes) {
      await page.evaluate((value) => {
        localStorage.setItem('canopy.v2.appearance', value);
        localStorage.setItem(JSON.stringify(['canopy.v2.appearance', 'ada']), value);
      }, JSON.stringify({ theme, mode, density: 'comfortable' }));
      await page.goto('/v2/connections');
      await expect(page.locator('html')).toHaveClass(new RegExp('theme-' + theme));
      await expect(page.locator('.source')).toHaveCount(4);
      await shot(page, `theme-${theme}-${mode}`, info.project.name === 'mobile');
    }
});
