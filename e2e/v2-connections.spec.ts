import { test, expect, type Page, type Route } from '@playwright/test';
import { signIn, v2Menu } from './support';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

// Every name, account and number here is invented.
const spaces = [
  { name: 'Home', slug: 'home' },
  { name: 'Maple Studio', slug: 'studio' },
  { name: 'Birch Books', slug: 'books' },
  { name: 'Photo archive', slug: 'photos' },
];
const source = (provider: string, account: string, folder: string) => ({ provider, account, folder, ...(account === 'birch-books' ? { user: 'ada@birch.example' } : {}), connectionId: 'c-' + account, canUpload: true, boundAt: '2026-05-01T08:00:00Z' });
const at = '2026-12-18T07:30:00Z';
const refused = [
  { folderId: 'f-receipts', path: 'Receipts/2026', notice: '1 item was not updated. taxi-0412.pdf: a person changed this file here.' },
];
const connected: Record<string, object> = {
  studio: { source: source('canopy.qonto', 'maple-studio-sl', '') },
  books: { source: source('canopy.a3doc', 'birch-books', 'Invoices'), signIn: { reason: 'mfa', since: '2026-12-17T16:00:00Z' }, waiting: 2 },
  photos: {
    source: source('canopy.a3doc', 'maple-archive', 'Photos'),
    refused,
    report: { connectionId: 'c', folder: '1', at, complete: true, total: 412, read: 412, skipped: 0, skippedContainers: [], files: 412 },
  },
};
const account = (id: string, provider: string, label: string, threads: number, messages: number) =>
  ({ id, provider, account_label: label, receiver_name: 'Ada Green', state: 'active', channels: provider === 'canopy.github' ? 4 : 3, private_channels: 1, shown_elsewhere: 0, threads, messages, last_landed_at: at, erased_at: null });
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
  await page.route('**/api/source', (r) => {
    if (r.request().method() !== 'GET') return r.fulfill({ status: 500, json: { detail: 'not mocked' } });
    return r.fulfill({ json: { source: null, ...sources[r.request().headers()['x-site'] ?? ''] } });
  });
  await page.route('**/api/source/status', (r) => {
    const held = sources[r.request().headers()['x-site'] ?? ''] as { source?: object; binding?: object } | undefined;
    return r.fulfill({ json: { report: null, signIn: null, ...held, source: held?.source ?? null, binding: held?.source ? { status: 'active', lastSyncedAt: at, lastError: null, ...held.binding } : null } });
  });
  return asked;
}

type Answer = { status?: number; json?: object };
/** A pretend server for one space's source: what each change was sent, and what it answers in turn. */
async function server(page: Page, sources: Record<string, object>, answers: (Answer | (() => Answer))[]) {
  const sent: { method: string; path: string; site: string; body: Record<string, string> | null }[] = [];
  const take = async (r: Route) => {
    const q = r.request();
    if (q.method() === 'GET') return r.fallback();
    sent.push({ method: q.method(), path: new URL(q.url()).pathname, site: q.headers()['x-site'] ?? '', body: q.postDataJSON() });
    const next = answers.shift() ?? { status: 500, json: { detail: 'Nothing left to answer.' } };
    const { status = 200, json } = typeof next === 'function' ? next() : next;
    return r.fulfill(json ? { status, json } : { status });
  };
  await page.route('**/api/source', take);
  await page.route('**/api/source/sync', take);
  return sent;
}
const button = (page: Page, space: string, name: string) => files(page).getByRole('button', { name: `${name} (${space})`, exact: true });
/** The part of a space's page about where its files are. */
const files = (page: Page) => region(page, 'Files');
const open = (page: Page, slug: string) => page.goto('/v2/settings/spaces/' + slug);
const tab = (page: Page, name: string) => page.getByRole('navigation', { name: 'Settings' }).getByRole('link', { name: new RegExp('^' + name) });
const mfa = (n: number): Answer => ({ status: 202, json: { mfa: { url: `https://mfa.example/${n}`, attempt: `attempt-${n}` } } });
const LAST_PAGE = 'https://a3doc.wolterskluwer.es/mfa/success?mfaCompletionId=invented-1';
const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const shot = async (page: Page, name: string, fullPage = true) => {
  if (!process.env.V2_SHOTS) return;
  await page.mouse.move(0, 0);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.V2_SHOTS}/${name}-${test.info().project.name}.png`, fullPage, animations: 'disabled', scale: 'css' });
};

test('the sidebar leads to Settings, with accounts and spaces on tabs of their own', async ({ page }) => {
  await world(page);
  await page.goto('/v2');
  await v2Menu(page);
  // After the daily sections.
  const links = page.locator('canopy-app-shell .links a');
  await expect(links).toHaveText(['My Day', 'Inbox', 'Calendar', 'Tasks', 'Documents', 'Memory', 'Settings']);
  await links.last().click();
  await expect(page).toHaveURL(/\/v2\/settings$/);
  await expect(page.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();
  await expect(region(page, 'Appearance')).toBeVisible();
  await expect(region(page, 'Account')).toContainText('Ada Green');
  await shot(page, 'appearance');

  await tab(page, 'Connections').click();
  await expect(page).toHaveURL(/\/v2\/settings\/connections$/);
  await expect(region(page, 'Your accounts')).toContainText('Only you can see these');
  await expect(region(page, 'GitHub').getByRole('button', { name: 'Set up' })).toBeVisible();
  await expect(region(page, 'Slack').getByRole('button', { name: 'Set up' })).toBeVisible();
  await expect(page.getByText('Maple Studio')).toHaveCount(0);
  expect(await fits(page)).toBeTruthy();
  await shot(page, 'connections-empty');

  await tab(page, 'Spaces').click();
  await expect(page).toHaveURL(/\/v2\/settings\/spaces$/);
  const rows = region(page, 'Spaces').getByRole('listitem');
  await expect(rows).toHaveCount(4);
  await expect(rows.first()).toHaveText(/HomeFiles are kept in Canopy/);
  await expect(page.getByRole('region', { name: 'GitHub', exact: true })).toHaveCount(0);
  expect(await fits(page)).toBeTruthy();
  await shot(page, 'spaces-empty');
  // Each tab has an address: a reload and back come to the same place.
  await page.reload();
  await expect(tab(page, 'Spaces')).toHaveAttribute('aria-current', 'page');
  await page.goBack();
  await expect(page).toHaveURL(/\/v2\/settings\/connections$/);
  await expect(tab(page, 'Connections')).toHaveAttribute('aria-current', 'page');
});

test('what needs a new sign-in stands first, and its row opens the space', async ({ page }) => {
  const asked = await world(page, { sources: connected, inbox: true, accounts: ACCOUNTS });
  await page.goto('/v2');
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
  await v2Menu(page);
  // My Day asks for it together with the day: no request of its own.
  const link = page.getByRole('link', { name: /^Settings\s*, 1 needs a new sign-in$/ });
  await expect(link).toBeVisible();
  const forSources = asked.filter((a) => a.operations.includes('drive/get-source'));
  expect(forSources.map((a) => a.site).sort()).toEqual(['books', 'home', 'photos', 'studio']);
  expect(forSources.every((a) => a.operations.includes('drive/calendar'))).toBe(true);
  await shot(page, 'sidebar', false);
  await link.click();
  await expect(tab(page, 'Spaces')).toHaveAccessibleName(/needs a new sign-in/);
  await tab(page, 'Spaces').click();

  const rows = region(page, 'Spaces').getByRole('listitem');
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0)).toContainText('Birch Books');
  await expect(rows.nth(0)).toContainText('Needs a new sign-in');
  await expect(rows.nth(1)).toContainText('Some files were not updated');
  // The rest as the sidebar has them.
  await expect(rows.nth(2)).toContainText('Home');
  await expect(rows.nth(3)).toContainText('Maple Studio');
  await expect(rows.nth(3)).toContainText('Qonto');
  expect(await fits(page)).toBeTruthy();
  await shot(page, 'spaces');

  // By keyboard into the space.
  await rows.nth(0).getByRole('link').focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/v2\/settings\/spaces\/books$/);
  await expect(page.getByRole('heading', { name: 'Birch Books', level: 2 })).toBeFocused();
  await expect(files(page)).toContainText('a3doc now asks for a code when this user signs in.');
  await expect(files(page)).toContainText('2 files wait to be sent');
  await expect(button(page, 'Birch Books', 'Sign in again')).toBeVisible();
  // Nothing syncs until then, so there is nothing to ask for.
  await expect(button(page, 'Birch Books', 'Sync now')).toHaveCount(0);
  await shot(page, 'space-sign-in');
  await page.goBack();
  await expect(rows).toHaveCount(4);

  await rows.nth(1).getByRole('link').click();
  await expect(files(page)).toContainText('all 412 documents read, one file here for each');
  await files(page).getByText('Files not updated in 1 folder').click();
  await expect(files(page)).toContainText('taxi-0412.pdf: a person changed this file here.');
  await expect(files(page).getByRole('link', { name: 'Receipts/2026' })).toHaveAttribute('href', '/v2/documents?space=photos&folder=f-receipts');
  await expect(page.getByRole('link', { name: 'Open Photo archive in v1' })).toHaveAttribute('href', /\/\?site=photos$/);
  await expect(region(page, 'Still only in Canopy v1')).toContainText('Categories, views, flows and email');
  expect(await fits(page)).toBeTruthy();
  await shot(page, 'space-connected');
  await page.getByRole('link', { name: 'All spaces' }).click();
  await expect(rows).toHaveCount(4);

  await tab(page, 'Connections').click();
  await expect(region(page, 'GitHub')).toContainText('@ada-example');
  await expect(region(page, 'Slack')).toContainText('9 conversations');
  await shot(page, 'connections');
});

test('the sign goes once the sign-in is done, also while My Day still holds the older answer', async ({ page }) => {
  const now = { ...connected };
  const asked = await world(page, { sources: now, inbox: true });
  await page.goto('/v2');
  await v2Menu(page);
  const sign = page.locator('canopy-app-shell .links .attention');
  await expect(sign).toBeVisible();
  now.books = { source: source('canopy.a3doc', 'birch-books', 'Invoices') };
  await page.getByRole('link', { name: /^Settings/ }).click();
  await tab(page, 'Spaces').click();
  await expect(region(page, 'Spaces').getByRole('listitem')).toHaveCount(4);
  await expect(region(page, 'Spaces')).not.toContainText('Needs a new sign-in');
  await v2Menu(page);
  await expect(sign).toHaveCount(0);
  // It settles: nothing keeps asking or redrawing.
  const before = asked.length;
  await page.waitForTimeout(500);
  expect(asked.length).toBe(before);
  await expect(sign).toHaveCount(0);
});

test('someone who does not manage a space sees it read-only, and is told why', async ({ page }) => {
  await world(page, { sources: connected, manages: (slug) => slug === 'studio' });
  await page.goto('/v2/settings/connections');
  await expect(page.getByText('That is Home, which you don’t manage.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Set up' })).toHaveCount(0);
  await open(page, 'books');
  await expect(page.getByText('only someone who manages this space can change it')).toBeVisible();
  await expect(files(page)).toContainText('a3doc · birch-books · Invoices');
  await expect(files(page).getByRole('button')).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Name' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Delete space/ })).toHaveCount(0);
  await expect(region(page, 'Still only in Canopy v1')).toHaveCount(0);
  await shot(page, 'space-read-only');
  await open(page, 'studio');
  await expect(button(page, 'Maple Studio', 'Sync now')).toBeVisible();
  await open(page, 'nowhere');
  await expect(page.getByText('This space isn’t there any more.')).toBeVisible();
});

test('connects a space to a3doc through its code page, and forgets what was typed', async ({ page }) => {
  const now: Record<string, object> = {};
  await world(page, { sources: now, inbox: true });
  const sent = await server(page, now, [
    mfa(1),
    { status: 422, json: { detail: 'That is not the address of a3doc’s last page.' } },
    { status: 422, json: { detail: 'This sign-in is over: it was finished, replaced, or open for more than 15 minutes. Start again.' } },
    mfa(2),
    () => {
      now.books = { source: source('canopy.a3doc', 'birch-books', 'Invoices'), binding: { lastSyncedAt: null } };
      return { json: source('canopy.a3doc', 'birch-books', 'Invoices') };
    },
  ]);
  await open(page, 'books');
  await button(page, 'Birch Books', 'Connect a source').click();
  const row = files(page);
  await expect(row.getByRole('heading', { name: 'Where do the files in Birch Books come from?' })).toBeFocused();
  await expect(row.getByRole('link', { name: /Connect in v1/ })).toHaveAttribute('href', /\/\?site=books&settings=source$/);
  await shot(page, 'setup-choose');
  await row.getByRole('button', { name: 'Connect a3doc' }).click();
  await expect(row.getByRole('heading', { name: 'Connect Birch Books to a3doc' })).toBeFocused();
  const connect = row.getByRole('button', { name: 'Connect a3doc' });
  await expect(connect).toBeDisabled();
  await row.getByLabel('Company code').fill('birch-books');
  await row.getByLabel('User').fill('ada@birch.example');
  await row.getByLabel('Password').fill('not-a-real-password');
  await row.getByRole('textbox', { name: 'a3doc folder' }).fill('Invoices');
  await expect(row.getByLabel('Password')).toHaveAttribute('type', 'password');
  expect(await fits(page)).toBeTruthy();
  await shot(page, 'setup-a3doc');
  await row.getByRole('textbox', { name: 'a3doc folder' }).press('Enter');

  // a3doc wants a code. Its page is opened without a way back to this one, or it would close before its address can be copied.
  await expect(row.getByRole('heading', { name: 'Confirm the sign-in to a3doc for Birch Books' })).toBeFocused();
  const theirs = row.getByRole('link', { name: /Open a3doc’s page/ });
  await expect(theirs).toHaveAttribute('href', 'https://mfa.example/1');
  await expect(theirs).toHaveAttribute('target', '_blank');
  await expect(theirs).toHaveAttribute('rel', /noopener/);
  const finish = row.getByRole('button', { name: 'Finish signing in' });
  await expect(finish).toBeDisabled();
  const address = row.getByLabel('Address of a3doc’s last page');
  await shot(page, 'setup-code');
  // A wrong paste can be corrected.
  await address.fill('https://example.com/');
  await finish.click();
  await expect(row.getByRole('alert')).toHaveText('That is not the address of a3doc’s last page.');
  await expect(row.getByRole('alert')).toBeFocused();
  await address.fill(LAST_PAGE);
  await finish.click();
  await expect(row.getByRole('alert')).toContainText('open for more than 15 minutes. Start again.');
  await shot(page, 'setup-code-expired');
  await row.getByRole('button', { name: 'Start again with a new code' }).click();
  await expect(theirs).toHaveAttribute('href', 'https://mfa.example/2');
  await expect(address).toHaveValue('');
  await address.fill(LAST_PAGE);
  await finish.click();

  await expect(row.locator('p[role=status]')).toHaveText('Connected. The first files arrive in a moment.');
  await expect(row).toBeFocused();
  await expect(row).toContainText('a3doc · birch-books · Invoices');
  await expect(row).toContainText('The first sync is under way.');
  const login = { companyCode: 'birch-books', user: 'ada@birch.example', password: 'not-a-real-password', folder: 'Invoices' };
  expect(sent.map((s) => s.body)).toEqual([
    login,
    { ...login, mfaAddress: 'https://example.com/', attempt: 'attempt-1' },
    { ...login, mfaAddress: LAST_PAGE, attempt: 'attempt-1' },
    login,
    { ...login, mfaAddress: LAST_PAGE, attempt: 'attempt-2' },
  ]);
  expect(sent.every((s) => s.site === 'books' && s.method === 'PUT')).toBe(true);
  // Nothing typed stays in the page, its address or the browser's storage.
  const kept = await page.evaluate(() => location.href + JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + document.body.innerHTML);
  for (const secret of ['not-a-real-password', 'invented-1', 'attempt-']) expect(kept).not.toContain(secret);
  await button(page, 'Birch Books', 'Sign in again').click();
  await expect(row.getByLabel('Password')).toHaveValue('');
});

test('signs in again to the same place without a warning, and the sign goes', async ({ page }) => {
  const now = { ...connected };
  await world(page, { sources: now, inbox: true });
  const sent = await server(page, now, [
    { status: 422, json: { detail: 'a3doc refused this user or password.' } },
    () => {
      now.books = { source: source('canopy.a3doc', 'birch-books', 'Invoices') };
      return { json: {} };
    },
  ]);
  await open(page, 'books');
  await button(page, 'Birch Books', 'Sign in again').click();
  const row = files(page);
  // Where it signs in to is said, not asked, so that nothing is replaced by accident.
  await expect(row).toContainText('Company birch-books, folder Invoices.');
  await expect(row.getByLabel('Company code')).toHaveCount(0);
  await expect(row.getByLabel('User')).toHaveValue('ada@birch.example');
  await expect(row).toContainText('Files waiting to be sent stop if it differs.');
  await row.getByLabel('Password').fill('wrong');
  await row.getByLabel('Password').press('Enter');
  await expect(row.getByRole('alert')).toHaveText('a3doc refused this user or password.');
  await expect(row.getByLabel('Password')).toHaveValue('wrong');
  await shot(page, 'sign-in-again');
  await row.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(row.locator('p[role=status]')).toContainText('Signed in.');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(files(page)).not.toContainText('Needs a new sign-in');
  expect(sent).toHaveLength(2);
});

test('another folder or account is warned about first, also when someone else just changed it', async ({ page }) => {
  const now = { ...connected };
  await world(page, { sources: now, inbox: true });
  const sent = await server(page, now, [{ status: 409, json: { detail: "no a3doc folder at 'Tax'" } }, { json: {} }]);
  await open(page, 'photos');
  await button(page, 'Photo archive', 'Change folder or account').click();
  const row = files(page);
  await expect(row.getByLabel('Company code')).toHaveValue('maple-archive');
  // Connected before the user was kept, so that is asked for too.
  await expect(row.getByLabel('User')).toHaveValue('');
  await row.getByLabel('User').fill('ada@maple.example');
  await row.getByRole('textbox', { name: 'a3doc folder' }).fill('Tax');
  await row.getByLabel('Password').fill('invented');
  await row.getByRole('button', { name: 'Save' }).click();
  const dialog = page.getByRole('dialog', { name: 'Change the a3doc folder of Photo archive' });
  await expect(dialog).toContainText('reads the folder “Tax” instead of the folder “Photos”');
  await expect(dialog).toContainText('Every file already here stays.');
  await shot(page, 'warn-folder', false);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(sent).toHaveLength(0);
  // What was typed is still there.
  await row.getByRole('button', { name: 'Save' }).click();
  await dialog.getByRole('button', { name: 'Change folder' }).click();
  await expect(row.getByRole('alert')).toHaveText("no a3doc folder at 'Tax'");
  expect(sent).toHaveLength(1);

  // Agreed once, so trying again doesn't ask again. But the space has moved on meanwhile, so it does.
  now.photos = { source: source('canopy.a3doc', 'someone-else', 'Photos') };
  await row.getByRole('button', { name: 'Save' }).click();
  const replace = page.getByRole('dialog', { name: 'Replace where Photo archive gets its files' });
  await expect(replace).toContainText('reads a3doc · maple-archive instead of a3doc · someone-else');
  await shot(page, 'warn-replace', false);
  await replace.getByRole('button', { name: 'Replace' }).click();
  await expect(row.locator('p[role=status]')).toContainText('Connected.');
  expect(sent).toHaveLength(2);
});

test('connects Qonto with its key, and gives it a new one', async ({ page }) => {
  const now: Record<string, object> = {};
  await world(page, { sources: now, inbox: true });
  const connect = () => {
    now.studio = { source: { ...source('canopy.qonto', 'maple-studio-sl', ''), canUpload: false } };
    return { json: {} };
  };
  const sent = await server(page, now, [connect, connect]);
  await open(page, 'studio');
  await button(page, 'Maple Studio', 'Connect a source').click();
  const row = files(page);
  await row.getByRole('button', { name: 'Connect Qonto' }).click();
  await row.getByLabel('Login').fill('maple-studio-sl');
  await row.getByLabel('Secret key').fill('invented-key');
  await expect(row.getByLabel('Secret key')).toHaveAttribute('type', 'password');
  await shot(page, 'setup-qonto');
  await row.getByRole('button', { name: 'Connect Qonto' }).click();
  await expect(row).toContainText('Qonto · maple-studio-sl');
  await button(page, 'Maple Studio', 'Enter a new key').click();
  await expect(row.getByLabel('Login')).toHaveCount(0);
  await row.getByLabel('Secret key').fill('invented-key-2');
  await row.getByRole('button', { name: 'Save' }).click();
  await expect(row.locator('p[role=status]')).toContainText('Signed in.');
  expect(sent.map((s) => s.body)).toEqual([
    { provider: 'canopy.qonto', login: 'maple-studio-sl', secretKey: 'invented-key' },
    { provider: 'canopy.qonto', login: 'maple-studio-sl', secretKey: 'invented-key-2' },
  ]);
});

test('syncs on request, and disconnects only after saying what stays', async ({ page }) => {
  const now = { ...connected };
  await world(page, { sources: now, inbox: true });
  const sent = await server(page, now, [
    { json: { outcome: 'landed', at, pending: false } },
    { status: 429, json: { detail: 'A sync started less than a minute ago. Try again in a minute.' } },
    { status: 502, json: { detail: 'Could not reach the source through the platform.' } },
    () => {
      delete now.photos;
      return { status: 204 };
    },
  ]);
  await open(page, 'photos');
  const row = files(page);
  await button(page, 'Photo archive', 'Sync now').click();
  await expect(row.locator('p[role=status]')).toHaveText('Synced: new or changed documents arrived.');
  await button(page, 'Photo archive', 'Sync now').click();
  await expect(row.getByRole('alert')).toHaveText('A sync started less than a minute ago. Try again in a minute.');
  await button(page, 'Photo archive', 'Disconnect').click();
  const dialog = page.getByRole('dialog', { name: 'Disconnect Photo archive from a3doc' });
  await expect(dialog).toContainText('Every file and folder stays in Photo archive.');
  await expect(dialog).toContainText('Nothing changes in a3doc.');
  await shot(page, 'warn-disconnect', false);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(sent.filter((s) => s.method === 'DELETE')).toHaveLength(0);
  await button(page, 'Photo archive', 'Disconnect').click();
  await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(row.getByRole('alert')).toHaveText('Could not reach the source through the platform.');
  await button(page, 'Photo archive', 'Disconnect').click();
  await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(row.locator('p[role=status]')).toHaveText('Disconnected from a3doc. Every file stays here.');
  await expect(row).toContainText('Files are kept in Canopy');
  expect(sent.map((s) => s.method + ' ' + s.path + ' ' + s.site)).toEqual(['POST /api/source/sync photos', 'POST /api/source/sync photos', 'DELETE /api/source photos', 'DELETE /api/source photos']);
});

test('a Canopy session that ended is said as such, and what was typed survives signing in again', async ({ page }) => {
  const now = { ...connected };
  await world(page, { sources: now, inbox: true });
  const sent = await server(page, now, [
    { json: {} },
    () => {
      delete now.photos;
      return { status: 204 };
    },
  ]);
  // Refuses the read that comes before each change, which the generated client makes.
  let refusal = 401;
  await page.route('**/api/source', (r) => (refusal && r.request().method() === 'GET' ? r.fulfill({ status: refusal, json: { detail: 'refused' } }) : r.fallback()));
  const ended = 'You are signed out of Canopy. Sign in again in another tab, then try again here.';
  await open(page, 'books');
  const books = files(page);
  await button(page, 'Birch Books', 'Sign in again').click();
  await books.getByLabel('Password').fill('invented');
  const signInNow = books.getByRole('button', { name: 'Sign in', exact: true });
  await signInNow.click();
  await expect(books.getByRole('alert')).toHaveText(ended);
  refusal = 403;
  await signInNow.click();
  await expect(books.getByRole('alert')).toHaveText('Only someone who manages this space can change where its files come from.');
  expect(sent).toHaveLength(0);
  refusal = 0;
  await signInNow.click();
  await expect(books.locator('p[role=status]')).toContainText('Signed in.');

  // By the tabs and the list, as a person would: the page is not loaded again.
  await tab(page, 'Spaces').click();
  await region(page, 'Spaces').getByRole('link', { name: /Photo archive/ }).click();
  const photos = files(page);
  const disconnect = async () => {
    await button(page, 'Photo archive', 'Disconnect').click();
    await page.getByRole('dialog').getByRole('button', { name: 'Disconnect', exact: true }).click();
  };
  refusal = 401;
  await disconnect();
  await expect(photos.getByRole('alert')).toHaveText(ended);
  expect(sent).toHaveLength(1);
  refusal = 0;
  await disconnect();
  await expect(photos.locator('p[role=status]')).toHaveText('Disconnected from a3doc. Every file stays here.');
});

test('a failed sync says why, and a source set up in v1 leads there', async ({ page }) => {
  const s3 = { source: source('canopy.s3', 'nas.example/photos', 'Photos'), binding: { status: 'error', lastSyncedAt: '2026-12-17T07:30:00Z', lastError: { at, message: 'Canopy may not connect to nas.example yet.' } } };
  const failed = { source: source('canopy.a3doc', 'birch-books', 'Invoices'), binding: { lastSyncedAt: '2026-12-17T07:30:00Z', lastError: { at, message: 'a3doc did not answer.' } } };
  await world(page, { sources: { photos: s3, books: failed }, inbox: true });
  await open(page, 'books');
  await expect(files(page)).toContainText('Last synced 17/12/2026, 07:30:00.');
  await expect(files(page)).toContainText('Last sync failed 18/12/2026, 07:30:00: a3doc did not answer.');
  await open(page, 'photos');
  await expect(files(page)).toContainText('Canopy may not connect to nas.example yet.');
  await expect(files(page)).not.toContainText('login');
  await expect(files(page).getByRole('link', { name: /Change in v1/ })).toHaveAttribute('href', /\/\?site=photos&settings=source$/);
  await expect(files(page).getByRole('button')).toHaveCount(0);
});

test('once there is an inbox, anyone may connect to it', async ({ page }) => {
  await world(page, { inbox: true, manages: () => false });
  await page.goto('/v2/settings/connections');
  await expect(region(page, 'GitHub').getByRole('button', { name: 'Connect GitHub' })).toBeVisible();
  await expect(region(page, 'Slack').getByRole('button', { name: 'Connect Slack' })).toBeVisible();
});

test('old addresses lead to the same connection or space, with the keyboard there', async ({ page }) => {
  await world(page, { sources: connected, inbox: true, accounts: ACCOUNTS });
  for (const from of ['/v2/settings#connection-github', '/v2/connections#connection-github']) {
    await page.goto(from);
    await expect(page).toHaveURL(/\/v2\/settings\/connections#connection-github$/);
    await expect(region(page, 'GitHub')).toBeFocused();
  }
  await page.goto('/v2/connections');
  await expect(page).toHaveURL(/\/v2\/settings\/connections$/);
  await page.goto('/v2/connections#source-books');
  await expect(page).toHaveURL(/\/v2\/settings\/spaces\/books$/);
  await expect(page.getByRole('heading', { name: 'Birch Books', level: 2 })).toBeFocused();
  // One of them followed while Settings itself is open.
  await page.goto('/v2/settings');
  await expect(region(page, 'Appearance')).toBeVisible();
  await page.evaluate(() => (location.hash = '#connection-slack'));
  await expect(page).toHaveURL(/\/v2\/settings\/connections#connection-slack$/);
  await expect(region(page, 'Slack')).toBeFocused();
  await expect(region(page, 'Slack')).toBeInViewport();
  await page.goBack();
  await expect(region(page, 'Appearance')).toBeVisible();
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

// Pictures of the tabs and a space in every theme, only when asked for.
test('Settings in every theme', async ({ page }, info) => {
  test.skip(!process.env.V2_SHOTS, 'Screenshots only');
  await world(page, { sources: connected, inbox: true, accounts: ACCOUNTS });
  await page.goto('/v2/settings');
  for (const [theme, modes] of Object.entries({ canopy: ['dark'], paper: ['light', 'dark'], night: ['dark'], meadow: ['light'] }))
    for (const mode of modes) {
      await page.evaluate((value) => {
        localStorage.setItem('canopy.v2.appearance', value);
        localStorage.setItem(JSON.stringify(['canopy.v2.appearance', 'ada']), value);
      }, JSON.stringify({ theme, mode, density: 'comfortable' }));
      await page.goto('/v2/settings/spaces');
      await expect(page.locator('html')).toHaveClass(new RegExp('theme-' + theme));
      await expect(page.locator('.space-list li')).toHaveCount(4);
      await shot(page, `theme-${theme}-${mode}-spaces`, info.project.name === 'mobile');
      await open(page, 'photos');
      await expect(files(page)).toContainText('a3doc');
      await shot(page, `theme-${theme}-${mode}-space`);
    }
});

test('a sign-in half done in a space is still there after looking at other tabs, the list and another space', async ({ page }) => {
  const now: Record<string, object> = {};
  await world(page, { sources: now, inbox: true });
  const sent = await server(page, now, [mfa(1), () => {
    now.books = { source: source('canopy.a3doc', 'birch-books', 'Invoices'), binding: { lastSyncedAt: null } };
    return { json: source('canopy.a3doc', 'birch-books', 'Invoices') };
  }]);
  await open(page, 'books');
  await button(page, 'Birch Books', 'Connect a source').click();
  const row = files(page);
  await row.getByRole('button', { name: 'Connect a3doc' }).click();
  await row.getByLabel('Company code').fill('birch-books');
  await row.getByLabel('User').fill('ada@birch.example');
  await row.getByLabel('Password').fill('not-a-real-password');
  await row.getByRole('textbox', { name: 'a3doc folder' }).fill('Invoices');
  await row.getByRole('textbox', { name: 'a3doc folder' }).press('Enter');
  const address = row.getByLabel('Address of a3doc’s last page');
  await expect(address).toBeVisible();
  await address.fill(LAST_PAGE);

  // Another tab, the list, another space, then back by the list.
  await tab(page, 'Appearance').click();
  await expect(files(page)).toHaveCount(0);
  await tab(page, 'Connections').click();
  await tab(page, 'Spaces').click();
  await expect(page).toHaveURL(/\/v2\/settings\/spaces$/);
  await page.getByRole('link', { name: /Maple Studio/ }).first().click();
  await expect(page).toHaveURL(/\/v2\/settings\/spaces\/studio$/);
  await tab(page, 'Spaces').click();
  await page.getByRole('link', { name: /Birch Books/ }).first().click();
  await expect(page).toHaveURL(/\/v2\/settings\/spaces\/books$/);
  await expect(address).toHaveValue(LAST_PAGE);
  await row.getByRole('button', { name: 'Finish signing in' }).click();
  await expect(row).toContainText('a3doc · birch-books · Invoices');
  expect(sent.map((s) => s.body?.attempt)).toEqual([undefined, 'attempt-1']);
});

test('a delete answered "not found" keeps the space and what this browser saved of it', async ({ page }) => {
  await world(page);
  let asked = 0;
  await page.route('**/api/sites/books', (r) => (r.request().method() === 'DELETE' ? (asked++, r.fulfill({ status: 404, json: { detail: 'Space not found.' } })) : r.fallback()));
  await open(page, 'books');
  await page.getByRole('button', { name: 'Delete space…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete Birch Books' });
  await dialog.getByRole('textbox').fill('Birch Books');
  await dialog.getByRole('button', { name: 'Delete this space' }).click();
  await expect(page.getByRole('alert')).toContainText('Could not confirm that it was deleted');
  expect(asked).toBe(1);
  await expect(page).toHaveURL(/\/v2\/settings\/spaces\/books$/);
  await tab(page, 'Spaces').click();
  await expect(region(page, 'Spaces').getByRole('listitem').filter({ hasText: 'Birch Books' })).toHaveCount(1);
});

test('a space address with a broken percent sign says it is not available, rather than failing', async ({ page }) => {
  await world(page);
  await page.goto('/v2/settings/spaces');
  // The browser tidies an address typed into it, so it is set the way a stray link or script would.
  for (const path of ['/v2/settings/spaces/%E0%A4%A', '/v2/settings/spaces/%E0%A4%A/extra', '/v2/settings/spaces/%/extra']) {
    await page.evaluate((to) => {
      history.pushState({}, '', to);
      dispatchEvent(new PopStateEvent('popstate'));
    }, path);
    expect(await page.evaluate(() => location.pathname)).not.toContain('%25');
    await expect(page.getByText('This section isn’t available in v2 yet.')).toBeVisible();
    await expect(page.locator('.space-page')).toHaveCount(0);
  }
  // A real percent sign in a slug is still a space address.
  await page.goto('/v2/settings/spaces/%25');
  await expect(page.getByText('This space isn’t there any more.')).toBeVisible();
});
