import { test, expect, type Page } from '@playwright/test';
import { v2Menu } from './support';

// Everything here is invented: accounts, repositories, messages and the token.
const INBOX = 'inbox-ada';
const TOKEN = 'github_pat_synthetic_for_e2e_only_000';
const sources = [
  { id: 's-home', provider: 'canopy.github', account_label: '@ada-example', receiver_name: 'Ada Green', state: 'active', threads: 1, messages: 3, last_landed_at: '2026-12-16T09:00:00Z', erased_at: null },
  { id: 's-work', provider: 'canopy.github', account_label: '@ada-at-work', receiver_name: 'Ada Green', state: 'active', threads: 1, messages: 1, last_landed_at: '2026-12-16T09:00:00Z', erased_at: null },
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

async function world(page: Page, inbox: { slug: string; ready: boolean } | null, mine = sources, all = threads) {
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
              ? thread
              : {};
    return r.fulfill({ json: { answers: reads.map(({ id, operation, input }) => ({ id, result: result(operation, input) })) } });
  });
}

const block = (page: Page) => page.getByRole('region', { name: 'Messages' });
/** One provider's panel in Settings → Your connections. */
const connection = (page: Page, name: 'GitHub' | 'Slack') => page.getByRole('region', { name, exact: true });
/** Go to a section through the navigation, as a person would (the drawer on a phone). */
async function go(page: Page, name: string) {
  await v2Menu(page);
  if (name === 'Settings') {
    await page.locator('sub-user-menu').getByRole('button').first().click();
    await page.getByRole('menuitem', { name: 'Settings' }).click();
  } else await page.getByRole('link', { name }).first().click();
}

test('with no inbox yet, the Inbox points to Settings, where it is set up', async ({ page }) => {
  await world(page, null);
  let made = false;
  await page.route('**/api/messages/inbox', (r) =>
    r.request().method() === 'POST'
      ? ((made = true), r.fulfill({ status: 202, json: { inbox: { slug: INBOX, ready: false } } }))
      : r.fulfill({ json: { inbox: made ? { slug: INBOX, ready: false } : null } }),
  );
  await page.goto('/v2/inbox');
  await expect(block(page).getByText('nobody else in Canopy can read them')).toBeVisible();
  await block(page).getByRole('link', { name: 'Connect GitHub or Slack in Settings' }).click();
  await expect(page).toHaveURL(/\/v2\/settings#connection-github$/);
  await connection(page, 'GitHub').getByRole('button', { name: 'Set up' }).click();
  await expect(connection(page, 'GitHub').getByText('Setting up your inbox')).toBeVisible();
  expect(made).toBe(true);
});

test('connecting GitHub in Settings sends the token and the window, and nothing else', async ({ page }) => {
  await world(page, { slug: INBOX, ready: true }, []);
  let sent: unknown;
  await page.route('**/api/messages/github', (r) => {
    sent = r.request().postDataJSON();
    return r.fulfill({ json: { id: 's-home' } });
  });
  await page.goto('/v2/settings');
  const github = connection(page, 'GitHub');
  await github.getByRole('button', { name: 'Connect GitHub' }).click();
  await github.getByLabel('GitHub token').fill(TOKEN);
  await github.getByRole('button', { name: 'Connect GitHub' }).click();
  await expect.poll(() => sent).toEqual({ token: TOKEN, backfillDays: 90 });
});

test('connecting Slack in Settings shows the read-only app to make, and sends both tokens and the window', async ({ page }) => {
  await world(page, { slug: INBOX, ready: true }, []);
  let sent: unknown;
  await page.route('**/api/messages/slack', (r) => {
    sent = r.request().postDataJSON();
    return r.fulfill({ json: { id: 's-slack' } });
  });
  await page.goto('/v2/settings');
  const slack = connection(page, 'Slack');
  await slack.getByRole('button', { name: 'Connect Slack' }).click();
  await expect(slack.locator('pre.manifest')).toContainText('channels:history');
  await expect(slack.locator('pre.manifest')).not.toContainText('chat:write');
  await slack.getByLabel('Bot token (xoxb-…)').fill('xoxb-synthetic-bot-for-e2e');
  await slack.getByLabel(/Your user token/).fill('xoxp-synthetic-user-for-e2e');
  // The manifest scrolls in its own box; the page does not grow sideways.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  if (process.env.V2_SHOTS)
    await slack.screenshot({ path: process.env.V2_SHOTS + '/settings-slack-' + test.info().project.name + '.png', animations: 'disabled', scale: 'css' });
  await slack.getByRole('button', { name: 'Connect Slack' }).click();
  await expect.poll(() => sent).toEqual({ botToken: 'xoxb-synthetic-bot-for-e2e', userToken: 'xoxp-synthetic-user-for-e2e', backfillDays: 90 });
});

test('Settings lists each provider\'s accounts apart, and the Inbox only links there', async ({ page }, info) => {
  await world(page, { slug: INBOX, ready: true });
  await page.goto('/v2/inbox');
  await expect(block(page).getByText('@ada-example')).toBeVisible();
  await expect(block(page).getByRole('button', { name: 'Disconnect' })).toHaveCount(0);
  await block(page).getByRole('link', { name: 'Connect or disconnect accounts in Settings' }).click();
  const github = connection(page, 'GitHub');
  await expect(github.getByText('@ada-example')).toBeVisible();
  await expect(github.getByText('@ada-at-work')).toBeVisible();
  await expect(github.getByText('reads as Ada Green').first()).toBeVisible();
  await expect(github.getByRole('button', { name: 'Disconnect' })).toHaveCount(2);
  await expect(github.getByRole('button', { name: 'Connect another GitHub account' })).toBeVisible();
  // No Slack account yet: its panel offers to connect one, and lists none of GitHub's.
  await expect(connection(page, 'Slack').getByText('@ada-example')).toHaveCount(0);
  await expect(connection(page, 'Slack').getByRole('button', { name: 'Connect Slack' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  if (process.env.V2_SHOTS)
    await page.screenshot({ path: process.env.V2_SHOTS + '/settings-connections-' + info.project.name + '.png', fullPage: true, animations: 'disabled', scale: 'css' });
});

test('each account is shown apart, a private repo carries a lock, and a thread opens beside', async ({ page }, info) => {
  await world(page, { slug: INBOX, ready: true });
  await page.goto('/v2/inbox');
  const messages = block(page);
  await expect(messages.getByText('@ada-example')).toBeVisible();
  await expect(messages.getByText('@ada-at-work')).toBeVisible();
  await expect(messages.getByText('reads as Ada Green').first()).toBeVisible();
  const garden = messages.getByRole('button', { name: /Watering schedule drifts/ });
  const notes = messages.getByRole('button', { name: /Add drip irrigation/ });
  await expect(garden.getByLabel('Private')).toBeVisible();
  await expect(notes.getByLabel('Private')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  if (process.env.V2_SHOTS)
    await page.screenshot({ path: process.env.V2_SHOTS + '/messages-' + info.project.name + '.png', fullPage: true, animations: 'disabled', scale: 'css' });
  await garden.click();
  const panel = page.getByRole('dialog');
  await expect(panel.getByText('Synthetic answer from Ada')).toBeVisible();
  await expect(panel.getByText('You', { exact: true })).toBeVisible();
  await expect(panel.getByText('This message was deleted.')).toBeVisible();
  if (process.env.V2_SHOTS)
    await page.screenshot({ path: process.env.V2_SHOTS + '/messages-thread-' + info.project.name + '.png', animations: 'disabled', scale: 'css' });
});

test('an account with many conversations shows more on request, keeping what it showed', async ({ page }) => {
  const many = Array.from({ length: 25 }, (_, i) => ({
    ...threads[0]!, id: 't-many-' + i, title: 'Synthetic issue ' + (i + 1),
    last_message_at: new Date(Date.UTC(2026, 11, 16, 8) - i * 60_000).toISOString(),
  }));
  await world(page, { slug: INBOX, ready: true }, [sources[0]!], many);
  await page.goto('/v2/inbox');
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
  await page.goto('/v2/inbox');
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
  await page.goto('/v2/inbox');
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
  await page.goto('/v2/inbox');
  const messages = block(page);
  await messages.getByLabel('Search your conversations').fill('tomatoes');
  await messages.getByLabel('Search your conversations').press('Enter');
  const hits = messages.locator('.search').getByRole('button', { name: /Synthetic reply about tomatoes/ });
  await expect(hits).toBeVisible();
  // Disconnected in Settings, while the Inbox keeps its search open.
  await go(page, 'Settings');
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
  await page.goto('/v2/inbox');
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
  await page.goto('/v2/settings');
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
      : ++looked <= 2
        ? r.fulfill({ status: 503, json: { error: 'Try again in a moment' } })
        : r.fulfill({ json: { inbox: { slug: INBOX, ready: true } } }),
  );
  await page.goto('/v2/settings');
  // The first lookups fail: both panels say so, look again, and stop saying so once one answers.
  const alerts = page.locator('.message-accounts [role=alert]');
  await expect(alerts.first()).toBeVisible();
  await expect(connection(page, 'GitHub').getByRole('button', { name: 'Connect GitHub' })).toBeVisible();
  await expect(alerts).toHaveCount(0);
});

test('a modified click on the Settings link leaves the Inbox where it is', async ({ page, context }) => {
  await world(page, { slug: INBOX, ready: true });
  await page.goto('/v2/inbox');
  const link = block(page).getByRole('link', { name: 'Connect or disconnect accounts in Settings' });
  await expect(link).toHaveAttribute('href', '/v2/settings#connection-github');
  const opened = context.waitForEvent('page');
  await link.click({ modifiers: ['ControlOrMeta'] });
  await opened;
  await expect(page).toHaveURL(/\/v2\/inbox$/);
});
