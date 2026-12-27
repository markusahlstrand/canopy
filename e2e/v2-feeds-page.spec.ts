import { test, expect, type Page } from '@playwright/test';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

// Everything here is invented: sites, articles and people. No picture is fetched from anywhere.
const NOW = Date.parse('2026-06-16T08:00:00Z');
const SITES = ['Garden Weekly', 'Type Notes', 'Harbour Post'];
const TITLES = ['Tulips came early this year, and the bees noticed', 'A serif for long reading', 'The ferry gets a new timetable from Monday', 'What to sow before the rain', 'Why captions are set smaller'];
const PICTURE = (n: number) => `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><rect width="600" height="400" fill="hsl(${(n * 67) % 360} 35% 62%)"/><circle cx="${150 + ((n * 90) % 300)}" cy="180" r="110" fill="hsl(${(n * 67 + 40) % 360} 45% 78%)"/></svg>`;
const article = (n: number, over: Record<string, unknown> = {}) => {
  const site = SITES[n % 3]!, at = new Date(NOW - (n + 1) * 47 * 60_000).toISOString();
  return {
    id: 'a' + n, source_id: 'f' + (n % 3), kind: 'thread', title: `${TITLES[n % 5]} (${n})`, url: 'https://garden.example/' + n, state: null, last_message_at: at,
    // One in four has none, and one has a picture that is gone.
    image: n % 4 === 3 ? null : `https://pictures.example/${n === 2 ? 'gone' : n}.svg`,
    channel: { id: 'c' + (n % 3), name: site, kind: 'channel', visibility: 'public', audience: 'public-channel', state: 'active' },
    messages: 1, from_others: 1, vote: null as 'up' | 'down' | null, why: 'recent', about: site,
    latest: { sender_name: n % 2 ? 'Sam Sample' : null, excerpt: 'Synthetic summary of what the article says, long enough to run over a line or two on most screens, and then to stop.', sent_at: at }, ...over,
  };
};

async function world(page: Page, { feeds = true } = {}) {
  const state = {
    ranked: Array.from({ length: 45 }, (_, n) => article(n)), asked: [] as string[], fail: '', sent: [] as { path: string; body: Record<string, unknown> }[], referrers: [] as (string | undefined)[],
    weights: Object.fromEntries(SITES.map((s) => [s, 0])) as Record<string, number>,
  };
  await page.clock.setFixedTime(new Date(NOW));
  await page.route('https://pictures.example/**', (r) => {
    state.referrers.push(r.request().headers().referer);
    const n = parseInt(new URL(r.request().url()).pathname.slice(1), 10);
    return Number.isNaN(n) ? r.fulfill({ status: 404 }) : r.fulfill({ contentType: 'image/svg+xml', body: PICTURE(n) });
  });
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'home', name: 'Home', current: true }] }));
  await page.route('**/api/flow-deliveries*', (r) => r.fulfill({ json: { deliveries: [] } }));
  await page.route('**/api/messages/github', (r) => r.fulfill({ json: { accounts: [] } }));
  await page.route('**/api/messages/inbox', (r) => r.fulfill({ json: { inbox: { slug: 'inbox-ada', ready: true } } }));
  await page.route('**/api/messages/sync', (r) => r.fulfill({ json: { synced: [] } }));
  const list = (show: string) => async (r: Parameters<Parameters<Page['route']>[1]>[0]) => {
    const q = new URL(r.request().url()).searchParams;
    expect(q.get('provider')).toBe('canopy.feed');
    const from = Number(q.get('after') ?? 0), next = from + 20 < state.ranked.length ? String(from + 20) : null;
    state.asked.push(show + ':' + from);
    if (state.fail === show + ':' + from) return r.fulfill({ status: 500, json: { error: 'Synthetic failure' } });
    const entries = state.ranked.slice(from, from + 20);
    return r.fulfill({ json: show === 'you' ? { needs: [], worth: entries, held: { total: 0, entries: [] }, since: '', next } : { entries, next } });
  };
  await page.route('**/api/messages/relevant?*', list('you'));
  await page.route('**/api/messages/threads?*', list('newest'));
  await page.route('**/api/messages/weights', (r) => {
    const body = r.request().postDataJSON() as { key: string; weight: number };
    state.weights[body.key.split('|')[1]!] = body.weight;
    state.ranked = [...state.ranked].sort((a, b) => state.weights[b.channel.name]! - state.weights[a.channel.name]!);
    return r.fulfill({ json: {} });
  });
  await page.route('**/api/messages/vote', (r) => {
    const body = r.request().postDataJSON() as Record<string, unknown>;
    state.sent.push({ path: 'vote', body });
    return r.fulfill({ json: { vote: body.vote, weight: null } });
  });
  await page.route('**/api/reads', (r) => {
    const { reads } = r.request().postDataJSON() as { reads: { id: string; operation: string }[] };
    const answer = (operation: string) => {
      if (operation === 'drive/message-sources') return { sources: feeds ? SITES.map((s, i) => ({ id: 'f' + i, connection_id: 'cn' + i, provider: 'canopy.feed', account_label: s, receiver_name: '', state: 'active', channels: 1, private_channels: 0, shown_elsewhere: 0, threads: 15, messages: 15, last_landed_at: '2026-06-16T07:00:00Z', erased_at: null })) : [] };
      if (operation === 'drive/relevant-threads') return { needs: [], worth: state.ranked.slice(0, 5), held: { total: 0, entries: [] }, since: '', next: null };
      if (operation === 'drive/relevance-weights') return { weights: [...SITES.map((name) => ({ kind: 'channel', key: 'canopy.feed|' + name, name, provider: 'canopy.feed', weight: state.weights[name] })), { kind: 'channel', key: 'canopy.github|example/shed', name: 'example/shed', provider: 'canopy.github', weight: 1 }] };
      if (operation === 'drive/get-message-thread') return { ...state.ranked[0], messages_in_order: [{ id: 'm1', kind: 'message', sender_name: null, from_receiver: 0, body: 'Synthetic text of the article', sent_at: '2026-06-16T06:00:00Z', edited_at: null, deleted_at: null }] };
      if (operation === 'drive/calendar') return { events: [], tasks: [], canWrite: true, me: 'ada' };
      if (operation === 'drive/list-tasks') return { tasks: [], steps: [], lists: [], me: 'ada', settings: { showDaysBefore: 7 }, canWrite: true };
      if (operation === 'drive/people-access') return { canManage: true, people: [] };
      return { entries: [], claims: [], source: null, next: null };
    };
    return r.fulfill({ json: { answers: reads.map(({ id, operation }) => ({ id, result: answer(operation) })) } });
  });
  return state;
}
const shot = async (page: Page, name: string, project: string) => {
  if (process.env.V2_SHOTS) await page.screenshot({ path: `${process.env.V2_SHOTS}/${name}-${project}.png`, animations: 'disabled', scale: 'css' });
};
const articles = (page: Page) => page.getByRole('region', { name: 'Articles' }).getByRole('article');

test('Worth knowing on My Day leads to Feeds, which reads on as it is scrolled', async ({ page }, info) => {
  const state = await world(page);
  await page.goto('/');
  const worth = page.getByRole('region', { name: 'Worth knowing' });
  await expect(worth.locator('.picture img').first()).toBeVisible();
  await worth.scrollIntoViewIfNeeded();
  await shot(page, 'feeds-my-day', info.project.name);
  await worth.getByRole('link', { name: 'Worth knowing' }).click();
  await expect(page).toHaveURL(/\/feeds$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Feeds' })).toBeVisible();
  await expect(articles(page)).toHaveCount(20);
  // The one whose picture is gone, and the one without, take no room for it.
  await expect(articles(page).nth(2).locator('.picture')).toHaveCount(0);
  await expect(articles(page).nth(3).locator('.picture')).toHaveCount(0);
  await shot(page, 'feeds-page', info.project.name);
  await articles(page).last().scrollIntoViewIfNeeded();
  await expect(articles(page)).toHaveCount(40);
  await articles(page).last().scrollIntoViewIfNeeded();
  await expect(articles(page)).toHaveCount(45);
  await expect(page.getByText('That is everything from your feeds.')).toBeVisible();
  expect(state.asked.filter((a) => a !== 'you:0')).toEqual(['you:20', 'you:40']);
  // The site a picture comes from is not told where it is shown.
  expect(state.referrers.length).toBeGreaterThan(0);
  expect(state.referrers.every((r) => r === undefined)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('a page that fails is tried again from where it was, and Newest is by time', async ({ page }) => {
  const state = await world(page);
  state.fail = 'newest:20';
  await page.goto('/feeds');
  await page.getByRole('button', { name: 'Newest' }).click();
  await expect(page).toHaveURL(/\/feeds\?show=newest$/);
  await expect(articles(page)).toHaveCount(20);
  await articles(page).last().scrollIntoViewIfNeeded();
  await expect(page.getByRole('alert')).toContainText('Could not read more articles');
  await expect(articles(page)).toHaveCount(20);
  state.fail = '';
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(articles(page)).toHaveCount(40);
});

test('an article opens with its picture, and a thumb says more or less without moving the rest', async ({ page }, info) => {
  const state = await world(page);
  await page.goto('/feeds');
  const first = articles(page).first();
  await expect(first.getByRole('link', { name: /^Open the article/ })).toHaveAttribute('href', 'https://garden.example/0');
  await first.getByRole('button', { name: /^Tulips came early/ }).click();
  const panel = page.getByRole('dialog');
  await expect(panel.getByText('Synthetic text of the article')).toBeVisible();
  await expect(panel.locator('.picture img')).toBeVisible();
  await shot(page, 'feeds-article', info.project.name);
  await panel.getByRole('button', { name: 'Close' }).click();
  const up = first.getByRole('button', { name: /^More like this/ });
  await up.click();
  await expect(up).toHaveAttribute('aria-pressed', 'true');
  await articles(page).nth(1).getByRole('button', { name: /^Less like this/ }).click();
  const less = page.getByRole('group', { name: /^Less of what/ });
  await shot(page, 'feeds-less', info.project.name);
  await less.getByRole('button', { name: 'Type Notes' }).click();
  await expect(less).toHaveCount(0);
  await expect(articles(page).nth(1)).toContainText('(2)');
  expect(state.sent.map((s) => s.body)).toEqual([{ threadId: 'a0', vote: 'up' }, { threadId: 'a1', vote: 'down', about: 'thread' }, { threadId: 'a1', vote: 'down', about: 'channel' }]);
});

test('what is seen more of holds the feeds only, and the list changes when asked', async ({ page }, info) => {
  const state = await world(page);
  await page.goto('/feeds');
  await expect(articles(page)).toHaveCount(20);
  const tune = page.getByRole('button', { name: 'What you see more of' });
  const inPanel = await tune.isVisible();
  if (inPanel) await tune.click();
  const weights = inPanel ? page.getByRole('dialog') : page.getByRole('complementary', { name: 'What you see more of' });
  await expect(weights.getByText('Harbour Post')).toBeVisible();
  await expect(weights.getByText('example/shed')).toHaveCount(0);
  await weights.getByRole('button', { name: 'More from Harbour Post' }).click();
  await shot(page, 'feeds-weights', info.project.name);
  if (inPanel) await weights.getByRole('button', { name: 'Close' }).click();
  await expect(articles(page).first()).toContainText('Garden Weekly');
  // Begun again and failed: what is tried again is that, not the rest of the old list.
  state.fail = 'you:0';
  await page.getByRole('button', { name: 'Show with your changes' }).click();
  await expect(page.getByRole('alert')).toContainText('Synthetic failure');
  state.fail = '';
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(articles(page).first()).toContainText('Harbour Post');
  await expect(page.getByRole('button', { name: 'Show with your changes' })).toHaveCount(0);
});

test('someone who follows nothing is told how to begin', async ({ page }) => {
  await world(page, { feeds: false });
  await page.goto('/feeds');
  await expect(page.getByText('You follow no feeds yet.')).toBeVisible();
  await page.getByRole('link', { name: 'Add one' }).click();
  await expect(page).toHaveURL(/\/settings\/connections#connection-feed$/);
});
