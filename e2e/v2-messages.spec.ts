import { test, expect, type Page } from '@playwright/test';
import { connects, v2Menu } from './support';

// Everything here is invented: accounts, repositories, and messages.
const INBOX = 'inbox-ada';
/** A day this many days from now, as the platform writes an instant. */
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000 - 3_600_000).toISOString();
const sources = [
  { id: 's-home', connection_id: 'cn-home', channels: 12, private_channels: 9, shown_elsewhere: 0, provider: 'canopy.github', account_label: '@ada-example', receiver_name: 'Ada Green', state: 'active', threads: 1, messages: 3, last_landed_at: '2026-12-16T09:00:00Z', erased_at: null },
  { id: 's-work', connection_id: 'cn-work', channels: 3, private_channels: 3, shown_elsewhere: 0, provider: 'canopy.github', account_label: '@ada-at-work', receiver_name: 'Ada Green', state: 'active', threads: 1, messages: 1, last_landed_at: '2026-12-16T09:00:00Z', erased_at: null },
];
const channel = (name: string, visibility: 'private' | 'public') => ({ id: 'c-' + name, name, kind: 'repo', visibility, audience: visibility + '-repo', state: 'active' });
const threads = [
  { id: 't-garden', source_id: 's-home', kind: 'issue', title: 'Watering schedule drifts', url: null, state: 'open', last_message_at: '2026-12-16T08:00:00Z', channel: channel('example-org/garden', 'private'), messages: 3, from_others: 2, latest: { sender_name: 'Sam Sample', excerpt: 'Synthetic reply about tomatoes', sent_at: '2026-12-16T08:00:00Z' } },
  { id: 't-notes', source_id: 's-work', kind: 'pull_request', title: 'Add drip irrigation', url: null, state: 'merged', last_message_at: '2026-12-15T08:00:00Z', channel: channel('example-org/notes', 'public'), messages: 1, from_others: 1, latest: { sender_name: 'Sam Sample', excerpt: 'Synthetic review', sent_at: '2026-12-15T08:00:00Z' } },
];
const thread = {
  ...threads[0],
  messages_in_order: [
    { id: 'm1', kind: 'description', sender_name: 'Sam Sample', from_receiver: 0, body: 'Synthetic description', sent_at: '2026-12-15T07:00:00Z', edited_at: null, deleted_at: null },
    { id: 'm2', kind: 'comment', sender_name: 'Ada Green', from_receiver: 1, body: 'Synthetic answer from Ada', sent_at: '2026-12-15T09:00:00Z', edited_at: '2026-12-15T10:00:00Z', deleted_at: null },
    { id: 'm3', kind: 'comment', sender_name: null, from_receiver: 0, body: null, sent_at: '2026-12-16T08:00:00Z', edited_at: null, deleted_at: '2026-12-16T09:00:00Z' },
  ],
};

type Github = { sourceId: string; owner: string | null; ownerStated: boolean; otherOwner: string | null; expiresAt: string | null; refused: boolean; failing: boolean };
const account = (sourceId: string, over: Partial<Github> = {}): Github => ({ sourceId, owner: 'example-garden', ownerStated: false, otherOwner: null, expiresAt: null, refused: false, failing: false, ...over });

async function world(page: Page, inbox: { slug: string; ready: boolean } | null, mine = sources, all = threads, github: Github[] = [], says: (operation: string, input?: { away?: boolean; threadId?: string }) => unknown = () => undefined) {
  await page.route('**/api/messages/github', (r) => r.fulfill({ json: { accounts: github } }));
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'home', name: 'Home', current: true }] }));
  await page.route('**/api/messages/inbox', (r) => r.fulfill({ json: { inbox } }));
  await page.route('**/api/messages/sync', (r) => r.fulfill({ json: { synced: [] } }));
  await page.route('**/api/messages/search?*', (r) => {
    const term = (new URL(r.request().url()).searchParams.get('term') ?? '').toLowerCase();
    const hits = all.filter((t) => mine.some((s) => s.id === t.source_id) && t.latest.excerpt.toLowerCase().includes(term))
      .map((t) => ({ message_id: 'm-' + t.id, thread_id: t.id, source_id: t.source_id, thread_title: t.title, sender_name: t.latest.sender_name, sent_at: t.latest.sent_at, excerpt: t.latest.excerpt, url: null }));
    return r.fulfill({ json: { hits } });
  });
  await page.route('**/api/reads', (r) => {
    const inInbox = r.request().headers()['x-site'] === INBOX || r.request().url().includes('site=' + INBOX);
    const reads = r.request().postDataJSON().reads as { id: string; operation: string; input?: { sourceId?: string; after?: string; limit?: number } }[];
    // One account's threads a page at a time; the cursor is the index to start from.
    const page = (input: { sourceId?: string; after?: string; limit?: number } = {}) => {
      const theirs = all.filter((t) => mine.some((s) => s.id === t.source_id) && (!input.sourceId || t.source_id === input.sourceId));
      const from = Number(input.after ?? 0), to = from + (input.limit ?? 50);
      return { entries: theirs.slice(from, to), next: to < theirs.length ? String(to) : null };
    };
    const result = (operation: string, input?: { sourceId?: string; after?: string; limit?: number }) =>
      !inInbox
        ? { claims: [], canWrite: true, source: null, entries: [], next: null }
        : operation === 'drive/message-sources'
          ? { sources: mine }
          : operation === 'drive/list-message-threads'
            ? page(input)
            : operation === 'drive/get-message-thread'
              ? { ...thread, away: false, vote: null }
              : operation === 'drive/relevant-threads'
                ? { needs: [], worth: [], held: { total: 0, entries: [] }, since: '' }
                : {};
    return r.fulfill({ json: { answers: reads.map(({ id, operation, input }) => ({ id, result: (inInbox && says(operation, input as object)) || result(operation, input) })) } });
  });
}

const block = (page: Page) => page.getByRole('region', { name: 'Messages' });
/** One provider's panel in Connections. */
const connection = (page: Page, name: 'GitHub' | 'Slack') => page.getByRole('region', { name, exact: true });
/** Go to a section through the navigation, as a person would (the drawer on a phone). */
async function go(page: Page, name: string) {
  await v2Menu(page);
  // Connections is a tab of Settings.
  if (name !== 'Connections') return page.getByRole('link', { name }).first().click();
  // Under Settings, which is in the account menu.
  await page.keyboard.press('Escape');
  await page.locator('sub-user-menu').getByRole('button').first().click();
  await page.getByRole('menuitem', { name: /^Settings/ }).click();
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('link', { name }).click();
}

test('with no inbox yet, the Inbox points to Connections, where it is set up', async ({ page }) => {
  await world(page, null);
  let made = false;
  await page.route('**/api/messages/inbox', (r) =>
    r.request().method() === 'POST'
      ? ((made = true), r.fulfill({ status: 202, json: { inbox: { slug: INBOX, ready: false } } }))
      : r.fulfill({ json: { inbox: made ? { slug: INBOX, ready: false } : null } }),
  );
  await page.goto('/inbox');
  await expect(block(page).getByText('nobody else in Canopy can read them')).toBeVisible();
  await block(page).getByRole('link', { name: 'Connect GitHub or Slack in Connections' }).click();
  await expect(page).toHaveURL(/\/settings\/connections#connection-github$/);
  await connection(page, 'GitHub').getByRole('button', { name: 'Set up' }).click();
  await expect(connection(page, 'GitHub').getByText('Setting up your inbox')).toBeVisible();
  expect(made).toBe(true);
});

test('connecting GitHub in Connections says what token to make, and asks for it in the platform\'s form', async ({ page }) => {
  const mine: typeof sources = [];
  await world(page, { slug: INBOX, ready: true }, mine);
  const platform = await connects(page, '/messages');
  await page.goto('/settings/connections');
  const github = connection(page, 'GitHub');
  await github.getByRole('button', { name: 'Connect GitHub' }).click();
  await expect(github.locator('wa-input[type="password"]')).toHaveCount(0);
  await github.getByRole('textbox', { name: /Resource owner/ }).fill('example-garden');
  await github.getByRole('button', { name: 'Continue' }).click();
  await expect(github.getByRole('link', { name: /Open the form/ })).toHaveAttribute('href', 'https://platform.example/connect-credential/r1');
  expect(platform.started).toEqual([{ provider: 'canopy.github', backfillDays: 90, owner: 'example-garden' }]);
  if (process.env.V2_SHOTS)
    await github.screenshot({ path: process.env.V2_SHOTS + '/connections-github-form-' + test.info().project.name + '.png', animations: 'disabled', scale: 'css' });
  // The other accounts are not in the way of it.
  await expect(connection(page, 'Slack').getByRole('button', { name: 'Connect Slack' })).toBeVisible();
  mine.push(sources[0]!);
  platform.next({ state: 'done', sourceId: 's-home' });
  await expect(github.getByText('@ada-example')).toBeVisible();
  await expect(github.getByRole('button', { name: 'Connect another GitHub token' })).toBeVisible();
});

test('connecting Slack in Connections shows the read-only app to make, and says why it did not connect', async ({ page }) => {
  await world(page, { slug: INBOX, ready: true }, []);
  const platform = await connects(page, '/messages');
  await page.goto('/settings/connections');
  const slack = connection(page, 'Slack');
  await slack.getByRole('button', { name: 'Connect Slack' }).click();
  await expect(slack.locator('pre.manifest')).toContainText('channels:history');
  await expect(slack.locator('pre.manifest')).not.toContainText('chat:write');
  // The manifest scrolls in its own box; the page does not grow sideways.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  if (process.env.V2_SHOTS)
    await slack.screenshot({ path: process.env.V2_SHOTS + '/connections-slack-' + test.info().project.name + '.png', animations: 'disabled', scale: 'css' });
  await slack.getByRole('button', { name: 'Continue' }).click();
  await expect(slack.getByRole('link', { name: /Open the form/ })).toBeVisible();
  expect(platform.started).toEqual([{ provider: 'canopy.slack', backfillDays: 90 }]);
  platform.next({ state: 'failed', error: 'Slack Example is already connected.' });
  await expect(slack.getByRole('alert')).toHaveText('Slack Example is already connected.');
  await slack.getByRole('button', { name: 'Close' }).click();
  await expect(slack.getByRole('button', { name: 'Connect Slack' })).toBeVisible();
});

test('Connections lists each provider\'s accounts apart, and the Inbox only links there', async ({ page }, info) => {
  await world(page, { slug: INBOX, ready: true });
  await page.goto('/inbox');
  await expect(block(page).getByText('@ada-example')).toBeVisible();
  await expect(block(page).getByRole('button', { name: 'Disconnect' })).toHaveCount(0);
  await block(page).getByRole('link', { name: 'Connect or disconnect accounts in Connections' }).click();
  const github = connection(page, 'GitHub');
  await expect(github.getByText('@ada-example')).toBeVisible();
  await expect(github.getByText('@ada-at-work')).toBeVisible();
  await expect(github.getByText('reads as Ada Green').first()).toBeVisible();
  await expect(github.getByRole('button', { name: 'Disconnect' })).toHaveCount(2);
  await expect(github.getByRole('button', { name: 'Connect another GitHub token' })).toBeVisible();
  // No Slack account yet: its panel offers to connect one, and lists none of GitHub's.
  await expect(connection(page, 'Slack').getByText('@ada-example')).toHaveCount(0);
  await expect(connection(page, 'Slack').getByRole('button', { name: 'Connect Slack' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  if (process.env.V2_SHOTS)
    await page.screenshot({ path: process.env.V2_SHOTS + '/connections-accounts-' + info.project.name + '.png', fullPage: true, animations: 'disabled', scale: 'css' });
});

test('each account is shown apart, a private repo carries a lock, and a thread opens beside', async ({ page }, info) => {
  await world(page, { slug: INBOX, ready: true });
  await page.goto('/inbox');
  const messages = block(page);
  await expect(messages.getByText('@ada-example')).toBeVisible();
  await expect(messages.getByText('@ada-at-work')).toBeVisible();
  await expect(messages.getByText('reads as Ada Green').first()).toBeVisible();
  const garden = messages.locator('.thread').filter({ hasText: 'Watering schedule drifts' });
  const notes = messages.locator('.thread').filter({ hasText: 'Add drip irrigation' });
  await expect(garden.getByLabel('Private')).toBeVisible();
  await expect(notes.getByLabel('Private')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  if (process.env.V2_SHOTS)
    await page.screenshot({ path: process.env.V2_SHOTS + '/messages-' + info.project.name + '.png', fullPage: true, animations: 'disabled', scale: 'css' });
  await garden.click();
  const panel = page.getByRole('region', { name: 'Conversation' });
  await expect(panel.getByText('Synthetic answer from Ada')).toBeVisible();
  await expect(panel.getByText('You', { exact: true })).toBeVisible();
  await expect(panel.getByText('This message was deleted.')).toBeVisible();
  if (process.env.V2_SHOTS)
    await page.screenshot({ path: process.env.V2_SHOTS + '/messages-thread-' + info.project.name + '.png', animations: 'disabled', scale: 'css' });
});

test('done, a conversation leaves the list, and is found and brought back', async ({ page }, info) => {
  const away = new Set<string>();
  await world(page, { slug: INBOX, ready: true }, sources, threads, [], (operation, input) =>
    operation === 'drive/get-message-thread'
      ? { ...thread, ...threads.find((t) => t.id === input?.threadId), away: away.has(input!.threadId!), vote: null }
      : operation === 'drive/relevant-threads'
        ? { needs: away.has('t-garden') ? [] : [{ ...threads[0], why: 'mention', about: 'Sam Sample', vote: null }], worth: [], held: { total: 0, entries: [] }, since: '' }
        : operation === 'drive/list-message-threads'
          ? { entries: threads.filter((t) => away.has(t.id) === !!input?.away), next: null }
          : undefined);
  await page.route('**/api/messages/put-away', (r) => {
    const { threadId, away: on } = r.request().postDataJSON() as { threadId: string; away: boolean };
    if (on) away.add(threadId);
    else away.delete(threadId);
    return r.fulfill({ json: { away: on } });
  });
  await page.goto('/inbox');
  const list = block(page);
  const row = (title: string) => list.locator('.thread').filter({ hasText: title });
  // Who waits for an answer stands first, and only there.
  await expect(list.getByRole('heading')).toHaveText(['Needs an answer', 'The rest']);
  await expect(row('Watering schedule drifts')).toHaveCount(1);
  if (process.env.V2_SHOTS) await page.screenshot({ path: `${process.env.V2_SHOTS}/${info.project.name}-inbox-list.png`, animations: 'disabled', scale: 'css' });
  await row('Watering schedule drifts').click();
  await expect(page).toHaveURL(/thread=t-garden/);
  const reading = page.getByRole('region', { name: 'Conversation' });
  await expect(reading.getByRole('heading', { name: 'Watering schedule drifts' })).toBeVisible();
  if (process.env.V2_SHOTS) await page.screenshot({ path: `${process.env.V2_SHOTS}/${info.project.name}-inbox-open.png`, animations: 'disabled', scale: 'css' });
  await reading.getByRole('button', { name: 'Done', exact: true }).click();
  if (info.project.name === 'desktop') await expect(reading.getByRole('heading', { name: 'Add drip irrigation' })).toBeVisible();
  else await expect(reading).toHaveCount(0);
  await expect(row('Watering schedule drifts')).toHaveCount(0);
  await expect(list.getByRole('heading')).toHaveCount(0);
  if (info.project.name === 'desktop') await page.goBack();
  await expect(page).toHaveURL(/\/inbox$/);
  await list.getByRole('button', { name: 'Done', exact: true }).click();
  await row('Watering schedule drifts').click();
  await reading.getByRole('button', { name: 'Bring back' }).click();
  await expect(reading.getByRole('button', { name: 'Done', exact: true })).toBeVisible();
  expect([...away]).toEqual([]);
});

test('an account with many conversations shows more on request, keeping what it showed', async ({ page }) => {
  const many = Array.from({ length: 25 }, (_, i) => ({
    ...threads[0]!, id: 't-many-' + i, title: 'Synthetic issue ' + (i + 1),
    last_message_at: new Date(Date.UTC(2026, 11, 16, 8) - i * 60_000).toISOString(),
  }));
  await world(page, { slug: INBOX, ready: true }, [sources[0]!], many);
  await page.goto('/inbox');
  const messages = block(page);
  await expect(messages.getByText('Synthetic issue 20', { exact: true })).toBeVisible();
  await expect(messages.getByText('Synthetic issue 21', { exact: true })).toHaveCount(0);
  await messages.getByRole('button', { name: 'Show more' }).click();
  await expect(messages.getByText('Synthetic issue 25', { exact: true })).toBeVisible();
  await expect(messages.getByText('Synthetic issue 1', { exact: true })).toBeVisible();
  await expect(messages.getByRole('button', { name: 'Show more' })).toHaveCount(0);
});

test('a read that failed says so on its account, and trying again asks again', async ({ page }) => {
  await world(page, { slug: INBOX, ready: true });
  const answers = [
    { status: 502, json: { error: 'Could not reach the platform' } },
    { status: 200, json: { synced: [{ sourceId: 's-home', outcome: 'failed', error: 'GitHub answered 502' }, { sourceId: 's-work', outcome: 'landed' }] } },
    { status: 200, json: { synced: [{ sourceId: 's-home', outcome: 'landed' }, { sourceId: 's-work', outcome: 'landed' }] } },
  ];
  let asked = 0;
  await page.route('**/api/messages/sync', (r) => r.fulfill(answers[Math.min(asked++, answers.length - 1)]!));
  await page.goto('/inbox');
  const messages = block(page);
  await expect(messages.getByText('Could not ask for what is new')).toBeVisible();
  await messages.getByRole('button', { name: 'Try again' }).click();
  await expect(messages.getByText('Could not ask for what is new')).toHaveCount(0);
  await expect(messages.getByText('The last read failed: GitHub answered 502')).toBeVisible();
  await messages.getByRole('button', { name: 'Try again' }).click();
  await expect(messages.getByText('The last read failed')).toHaveCount(0);
  expect(asked).toBe(3);
});

test('coming back to the Inbox asks for what is new again', async ({ page }) => {
  await world(page, { slug: INBOX, ready: true });
  let asked = 0;
  await page.route('**/api/messages/sync', (r) => (asked++, r.fulfill({ json: { synced: [] } })));
  await page.goto('/inbox');
  await expect(block(page).getByText('@ada-example')).toBeVisible();
  await expect.poll(() => asked).toBe(1);
  await go(page, 'My Day');
  await go(page, 'Inbox');
  await expect.poll(() => asked).toBe(2);
});

test('an account erased on disconnect leaves no search hits behind', async ({ page }) => {
  const mine = [...sources];
  await world(page, { slug: INBOX, ready: true }, mine);
  await page.route('**/api/messages/sources/s-home', (r) => {
    mine.splice(mine.findIndex((s) => s.id === 's-home'), 1);
    return r.fulfill({ json: { ...sources[0], state: 'disconnected', erased_at: '2026-12-17T10:00:00Z' } });
  });
  await page.goto('/inbox');
  const messages = block(page);
  await messages.getByLabel('Search your conversations').fill('tomatoes');
  await messages.getByLabel('Search your conversations').press('Enter');
  const hits = messages.locator('.search').getByRole('button', { name: /Synthetic reply about tomatoes/ });
  await expect(hits).toBeVisible();
  // Escape on the way would empty the field.
  await messages.getByLabel('Search your conversations').blur();
  // Disconnected in Connections, while the Inbox keeps its search open.
  await go(page, 'Connections');
  await connection(page, 'GitHub').getByRole('button', { name: 'Disconnect' }).first().click();
  await page.getByRole('button', { name: 'Disconnect and erase' }).click();
  await go(page, 'Inbox');
  await expect(messages.getByText('No conversation mentions that.')).toBeVisible();
  await expect(hits).toHaveCount(0);
});

test('an inbox still not made is asked for again, once', async ({ page }) => {
  await world(page, { slug: INBOX, ready: false });
  let posted = 0;
  await page.route('**/api/messages/inbox', (r) =>
    r.request().method() === 'POST'
      ? (posted++, r.fulfill({ status: 202, json: { inbox: { slug: INBOX, ready: false } } }))
      : r.fulfill({ json: { inbox: { slug: INBOX, ready: false } } }),
  );
  await page.goto('/inbox');
  await expect(block(page).getByText('Setting up your inbox')).toBeVisible();
  await expect.poll(() => posted).toBe(1);
  await page.waitForTimeout(3500);
  expect(posted).toBe(1);
});

test('setting up from one connection readies the other, with no second request', async ({ page }) => {
  await world(page, null, []);
  let posted = 0;
  let made = false;
  await page.route('**/api/messages/inbox', (r) =>
    r.request().method() === 'POST'
      ? ((posted++, made = true), r.fulfill({ status: 202, json: { inbox: { slug: INBOX, ready: false } } }))
      : r.fulfill({ json: { inbox: made ? { slug: INBOX, ready: true } : null } }),
  );
  await page.goto('/settings/connections');
  await expect(connection(page, 'Slack').getByRole('button', { name: 'Set up' })).toBeVisible();
  await connection(page, 'GitHub').getByRole('button', { name: 'Set up' }).click();
  await expect(connection(page, 'Slack').getByRole('button', { name: 'Connect Slack' })).toBeVisible();
  await expect(connection(page, 'GitHub').getByRole('button', { name: 'Connect GitHub' })).toBeVisible();
  expect(posted).toBe(1);
});

test('a lookup that failed stops saying so once the next one answers', async ({ page }) => {
  await world(page, null, []);
  let looked = 0;
  await page.route('**/api/messages/inbox', (r) =>
    r.request().method() === 'POST'
      ? r.fulfill({ status: 202, json: { inbox: { slug: INBOX, ready: false } } })
      : ++looked <= 3
        ? r.fulfill({ status: 503, json: { error: 'Try again in a moment' } })
        : r.fulfill({ json: { inbox: { slug: INBOX, ready: true } } }),
  );
  await page.goto('/settings/connections');
  // The first lookups fail: every panel says so, looks again, and stops saying so once one answers.
  const alerts = page.locator('.message-accounts [role=alert]');
  await expect(alerts.first()).toBeVisible();
  await expect(connection(page, 'GitHub').getByRole('button', { name: 'Connect GitHub' })).toBeVisible();
  await expect(alerts).toHaveCount(0);
});

test('a modified click on the Connections link leaves the Inbox where it is', async ({ page, context }) => {
  await world(page, { slug: INBOX, ready: true });
  await page.goto('/inbox');
  const link = block(page).getByRole('link', { name: 'Connect or disconnect accounts in Connections' });
  await expect(link).toHaveAttribute('href', '/settings/connections#connection-github');
  const opened = context.waitForEvent('page');
  await link.click({ modifiers: ['ControlOrMeta'] });
  await opened;
  await expect(page).toHaveURL(/\/inbox$/);
});

/** Two tokens of one GitHub user: her own repositories', and a club's. */
const owned = [
  { ...sources[0]!, account_label: '@ada-example · ada-example' },
  { ...sources[1]!, account_label: '@ada-example · example-garden' },
];
const shot = async (page: Page, name: string) => {
  if (!process.env.V2_SHOTS) return;
  // Tall enough to need no scrolling, so the sticky header covers nothing.
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: size.width, height: 2600 });
  await connection(page, 'GitHub').screenshot({ path: process.env.V2_SHOTS + '/github-' + name + '-' + test.info().project.name + '.png', animations: 'disabled', scale: 'css' });
  await page.setViewportSize(size);
};
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

test('each GitHub token says its owner, how many repositories it reads and when it expires', async ({ page }) => {
  await world(page, { slug: INBOX, ready: true }, owned, threads, [
    account('s-home', { owner: 'ada-example', expiresAt: inDays(200) }), account('s-work', { expiresAt: inDays(90) }),
  ]);
  await page.goto('/settings/connections');
  const github = connection(page, 'GitHub');
  await expect(github.getByText(/Owner ada-example · reads 12 repositories · token expires/)).toBeVisible();
  await expect(github.getByText(/Owner example-garden · reads 3 repositories · token expires/)).toBeVisible();
  await expect(github.getByRole('button', { name: 'Replace token' })).toHaveCount(2);
  await expect(github.locator('wa-callout')).toHaveCount(0);
  expect(await fits(page)).toBeTruthy();
  await shot(page, 'two-owners');
});

test('the form says one token per owner and the exact settings, and that a classic one can write', async ({ page }) => {
  await world(page, { slug: INBOX, ready: true }, owned, threads, [account('s-home', { owner: 'ada-example' }), account('s-work')]);
  await page.goto('/settings/connections');
  const github = connection(page, 'GitHub');
  await github.getByRole('button', { name: 'Connect another GitHub token' }).click();
  const form = github.getByRole('form', { name: 'Connect GitHub' });
  for (const words of ['A token covers one owner only', 'Resource owner:', 'Only select repositories', 'Issues, Pull requests and Discussions, each Read-only', 'GitHub adds Metadata', 'it grants write access too', 'have to approve the token first'])
    await expect(form.getByText(words)).toBeVisible();
  expect(await fits(page)).toBeTruthy();
  await shot(page, 'form');
});

test('a token close to its end is warned about, and replaced on its own row', async ({ page }) => {
  const github = [account('s-home', { owner: 'ada-example', expiresAt: inDays(200) }), account('s-work', { expiresAt: inDays(5) })];
  await world(page, { slug: INBOX, ready: true }, owned, threads, github);
  const platform = await connects(page, '/messages');
  await page.goto('/settings/connections');
  const panel = connection(page, 'GitHub');
  await expect(panel.locator('wa-callout')).toHaveCount(1);
  await expect(panel.getByText(/This token expires in 5 days/)).toBeVisible();
  await shot(page, 'expiring');
  const row = panel.locator('.account').filter({ hasText: 'example-garden' });
  await row.getByRole('button', { name: 'Replace token' }).click();
  const form = panel.getByRole('form', { name: 'Replace token' });
  await expect(form.getByText('for example-garden')).toBeVisible();
  await expect(form.getByText('reading goes on from where it stopped')).toBeVisible();
  expect(await fits(page)).toBeTruthy();
  await form.getByRole('button', { name: 'Continue' }).click();
  await expect(panel.getByRole('link', { name: /Open the form/ })).toBeVisible();
  expect(platform.started).toEqual([{ provider: 'canopy.github', sourceId: 's-work' }]);
  github[1] = account('s-work', { expiresAt: inDays(90) });
  platform.next({ state: 'done', sourceId: 's-work' });
  await expect(panel.locator('wa-callout')).toHaveCount(0);
  await expect(form).toHaveCount(0);
});

test('a token GitHub refuses is found out once, said on its row and replaceable there', async ({ page }) => {
  // The platform only knows that the last read failed; asking GitHub says why.
  const github = [account('s-home', { owner: 'ada-example', expiresAt: inDays(200) }), account('s-work', { failing: true })];
  await world(page, { slug: INBOX, ready: true }, owned, threads, github);
  let checked = 0;
  await page.route('**/api/messages/github/s-work/check', (r) => {
    checked++;
    github[1] = account('s-work', { refused: true });
    return r.fulfill({ json: { account: github[1] } });
  });
  await page.goto('/settings/connections');
  const panel = connection(page, 'GitHub');
  await expect(panel.getByRole('alert').getByText('GitHub refuses this token')).toBeVisible();
  await expect(panel.getByText('What was copied stays')).toBeVisible();
  await expect(panel.getByRole('alert')).toHaveCount(1);
  expect(checked).toBe(1);
  expect(await fits(page)).toBeTruthy();
  await shot(page, 'refused');
});

test('a token that reads nothing yet, one for another owner, and one at the limit each say so', async ({ page }) => {
  const mine = [{ ...owned[0]!, channels: 50 }, { ...owned[1]!, channels: 0, threads: 0, messages: 0 }];
  const github = [account('s-home', { owner: 'ada-example' }), account('s-work', { ownerStated: true })];
  await world(page, { slug: INBOX, ready: true }, mine, threads, github);
  await page.route('**/api/messages/github/s-work/check', (r) => {
    github[1] = account('s-work', { ownerStated: true, otherOwner: 'example-club' });
    return r.fulfill({ json: { account: github[1] } });
  });
  await page.goto('/settings/connections');
  const panel = connection(page, 'GitHub');
  await expect(panel.getByText('Canopy reads up to 50 repositories per token')).toBeVisible();
  await expect(panel.getByText('If example-garden has to approve it')).toBeVisible();
  await panel.getByRole('button', { name: 'Check again' }).click();
  await expect(panel.getByText('GitHub shows this token is for example-club, not example-garden')).toBeVisible();
});

test('an account whose repositories another one shows says where its conversations are', async ({ page }) => {
  const mine = [owned[0]!, { ...owned[1]!, threads: 0, messages: 0, shown_elsewhere: 1 }];
  await world(page, { slug: INBOX, ready: true }, mine, [threads[0]!], [account('s-home'), account('s-work')]);
  await page.goto('/inbox');
  await expect(block(page).getByText('1 more shown under another connection')).toBeVisible();
  await expect(block(page).locator('.thread').filter({ hasText: 'Watering schedule drifts' })).toHaveCount(1);
  await go(page, 'Connections');
  await expect(connection(page, 'GitHub').getByText('1 more shown under another connection')).toBeVisible();
});

test('disconnecting an account while its token is being replaced closes that form', async ({ page }) => {
  const mine = structuredClone(owned);
  await world(page, { slug: INBOX, ready: true }, mine, threads, [account('s-home', { owner: 'ada-example' }), account('s-work')]);
  await page.route('**/api/messages/sources/s-work*', (r) => {
    mine[1]!.state = 'disconnected';
    return r.fulfill({ json: mine[1] });
  });
  await page.goto('/settings/connections');
  const panel = connection(page, 'GitHub');
  const row = panel.locator('.account').filter({ hasText: 'example-garden' });
  await row.getByRole('button', { name: 'Replace token' }).click();
  await expect(panel.getByRole('form', { name: 'Replace token' })).toBeVisible();
  await row.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await page.getByRole('button', { name: 'Disconnect but keep what was copied' }).click();
  await expect(row.getByText('Disconnected')).toBeVisible();
  await expect(panel.getByRole('form', { name: 'Replace token' })).toHaveCount(0);
});

test('a token found refused while the Inbox was open is said on coming back to Connections', async ({ page }) => {
  const github = [account('s-home', { owner: 'ada-example' }), account('s-work')];
  await world(page, { slug: INBOX, ready: true }, owned, threads, github);
  await page.goto('/settings/connections');
  const panel = connection(page, 'GitHub');
  await expect(panel.getByText(/Owner example-garden/)).toBeVisible();
  await expect(panel.getByRole('alert')).toHaveCount(0);
  await go(page, 'Inbox');
  await expect(block(page)).toBeVisible();
  github[1] = account('s-work', { refused: true });
  await go(page, 'Connections');
  await expect(panel.getByRole('alert').getByText('GitHub refuses this token')).toBeVisible();
});
