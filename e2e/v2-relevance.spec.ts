import { test, expect, type Page } from '@playwright/test';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

// Everything here is invented: accounts, repositories, people and messages.
const INBOX = 'inbox-ada';
type Thread = ReturnType<typeof thread>;
const thread = (id: string, title: string | null, channel: string, sender: string, hour: number, over: Record<string, unknown> = {}) => ({
  id, source_id: 's1', kind: 'issue', title, url: null, state: 'open', last_message_at: `2026-06-16T0${hour}:00:00Z`,
  channel: { id: 'c-' + channel, name: channel, kind: 'repo', visibility: 'private', audience: 'private-repo', state: 'active' },
  messages: 2, from_others: 1, latest: { sender_name: sender, excerpt: 'Synthetic words about ' + (title ?? 'seeds'), sent_at: `2026-06-16T0${hour}:00:00Z` },
  why: 'recent', about: channel, vote: null as 'up' | 'down' | null, ...over,
});

/** The server's side, small enough to follow: a weight per repo, votes that move it, and what was put away. */
async function world(page: Page, inbox: { slug: string; ready: boolean } | null = { slug: INBOX, ready: true }) {
  const state = {
    refuse: false,
    away: new Set<string>(),
    weights: { 'example/garden': 0, 'example/shed': 0 } as Record<string, number>,
    moved: new Map<string, string>(),
    needs: [thread('n1', 'Which seeds do we order?', 'example/garden', 'Sam Sample', 7, { why: 'mention', about: 'Sam Sample' }),
      thread('n2', null, 'Robin Vale', 'Robin Vale', 6, { why: 'direct', about: 'Robin Vale' })],
    rest: [thread('w1', 'New roof for the shed', 'example/shed', 'Kim Alder', 7), thread('w2', 'Tulips are up', 'example/garden', 'Sam Sample', 6),
      thread('w3', 'Shed door sticks', 'example/shed', 'Kim Alder', 5), thread('w4', 'Bump 14 packages', 'example/garden', 'updates[bot]', 4, { why: 'automatic', about: 'updates[bot]' })],
    sent: [] as { path: string; body: Record<string, unknown> }[],
  };
  const relevant = () => {
    const rest = state.rest.filter((t) => !state.away.has(t.id));
    const w = (t: Thread) => state.weights[t.channel.name] ?? 0;
    const shown = rest.filter((t) => t.why !== 'automatic' && w(t) >= 0).sort((a, b) => w(b) - w(a));
    return {
      since: '2026-06-09T08:00:00Z', needs: state.needs.filter((t) => !state.away.has(t.id)),
      worth: shown.map((t) => ({ ...t, why: w(t) > 0 ? 'more-channel' : 'recent' })),
      held: { total: rest.length - shown.length, entries: rest.filter((t) => !shown.includes(t)).map((t) => (w(t) < 0 ? { ...t, why: 'less-channel' } : t)) },
    };
  };
  await page.clock.setFixedTime(new Date('2026-06-16T08:00:00Z'));
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'home', name: 'Home', current: true }] }));
  await page.route('**/api/flow-deliveries*', (r) => r.fulfill({ json: { deliveries: [] } }));
  await page.route('**/api/messages/inbox', (r) => r.fulfill({ json: { inbox } }));
  await page.route('**/api/messages/sync', (r) => r.fulfill({ json: { synced: [] } }));
  await page.route('**/api/reads', (r) => {
    const { reads } = r.request().postDataJSON() as { reads: { id: string; operation: string }[] };
    const answer = (operation: string) => {
      if (operation === 'drive/relevant-threads') return relevant();
      if (operation === 'drive/relevance-weights') return { weights: Object.entries(state.weights).map(([name, weight]) => ({ kind: 'channel', key: 'canopy.github|' + name, name, provider: 'canopy.github', weight })) };
      if (operation === 'drive/get-message-thread') return { ...state.needs[0], messages_in_order: [{ id: 'm1', kind: 'comment', sender_name: 'Sam Sample', from_receiver: 0, body: 'Synthetic question about seeds', sent_at: '2026-06-16T07:00:00Z', edited_at: null, deleted_at: null }] };
      if (operation === 'drive/calendar') return { events: [], tasks: [], canWrite: true, me: 'ada' };
      if (operation === 'drive/list-tasks') return { tasks: [], steps: [], lists: [], me: 'ada', settings: { showDaysBefore: 7 }, canWrite: true };
      return { entries: [], claims: [], source: null, next: null };
    };
    return r.fulfill({ json: { answers: reads.map(({ id, operation }) => ({ id, result: answer(operation) })) } });
  });
  for (const path of ['vote', 'put-away', 'weights']) {
    await page.route('**/api/messages/' + path, (r) => {
      const body = r.request().postDataJSON() as { threadId: string; vote: 'up' | 'down' | null; about?: string; away?: boolean; key: string; weight: number };
      if (state.refuse) return r.fulfill({ status: 500, json: { error: 'Synthetic failure' } });
      state.sent.push({ path, body });
      if (path === 'put-away') state.away.add(body.threadId);
      if (path === 'weights') state.weights[body.key.split('|')[1]!] = body.weight;
      if (path === 'vote') {
        const t = state.rest.find((x) => x.id === body.threadId)!;
        const undo = state.moved.get(t.id);
        if (undo) state.weights[t.channel.name]! -= undo === 'up' ? 1 : -1;
        state.moved.delete(t.id); state.away.delete(t.id);
        if (body.vote === 'down') state.away.add(t.id);
        if (body.vote && (body.about ?? 'channel') === 'channel') { state.weights[t.channel.name]! += body.vote === 'up' ? 1 : -1; state.moved.set(t.id, body.vote); }
        t.vote = body.vote;
      }
      return r.fulfill({ json: { vote: body.vote ?? null, weight: null, away: true } });
    });
  }
  return state;
}
const shot = async (page: Page, name: string, project: string) => {
  if (process.env.V2_SHOTS) await page.screenshot({ path: `${process.env.V2_SHOTS}/${name}-${project}.png`, fullPage: true, animations: 'disabled', scale: 'css' });
};
const waiting = (page: Page) => page.getByRole('region', { name: 'To answer' });
const worth = (page: Page) => page.getByRole('region', { name: 'Worth knowing' });
const titles = (page: Page) => worth(page).locator('.open strong').allInnerTexts();

test('My Day keeps what waits for the person apart from what is worth knowing', async ({ page }, info) => {
  const state = await world(page);
  await page.goto('/v2/');
  await expect(waiting(page).getByRole('button', { name: /Which seeds do we order\?.*Sam Sample mentions you/ })).toBeVisible();
  await expect(waiting(page).getByRole('button', { name: /Robin Vale wrote to you/ })).toBeVisible();
  // Nothing here is ranked, so there is no thumb to press.
  await expect(waiting(page).getByRole('button', { name: /Less like this/ })).toHaveCount(0);
  await expect.poll(() => titles(page)).toEqual(['New roof for the shed', 'Tulips are up', 'Shed door sticks']);
  await shot(page, 'relevance', info.project.name);

  await waiting(page).getByRole('button', { name: /Which seeds/ }).first().click();
  await expect(page.getByRole('dialog').getByText('Synthetic question about seeds')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  await waiting(page).getByRole('button', { name: 'Done: Which seeds do we order?' }).click();
  await expect(waiting(page).getByText('Which seeds do we order?')).toHaveCount(0);
  expect(state.sent).toEqual([{ path: 'put-away', body: { threadId: 'n1', away: true } }]);
});

test('a thumbs up moves its repository first, and pressed again takes it back', async ({ page }) => {
  const state = await world(page);
  await page.goto('/v2/');
  const up = worth(page).getByRole('button', { name: 'More like this: Tulips are up' });
  await up.click();
  await expect(up).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => titles(page)).toEqual(['Tulips are up', 'New roof for the shed', 'Shed door sticks']);
  await up.click();
  await expect(up).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => titles(page)).toEqual(['New roof for the shed', 'Tulips are up', 'Shed door sticks']);
  expect(state.weights['example/garden']).toBe(0);
});

test('a thumbs down asks what to see less of, in place, and can be undone', async ({ page }, info) => {
  const state = await world(page);
  await page.goto('/v2/');
  await worth(page).getByRole('button', { name: 'Less like this: New roof for the shed' }).click();
  const ask = worth(page).getByRole('group', { name: /Less of what\?/ });
  await expect(ask).toBeVisible();
  // It counts as just this one already, and the question stands where the row was.
  expect(state.sent[0]).toEqual({ path: 'vote', body: { threadId: 'w1', vote: 'down', about: 'thread' } });
  await expect.poll(() => titles(page)).toEqual(['Tulips are up', 'Shed door sticks']);
  await expect(worth(page).locator('.panel > .row').first()).toContainText('Less of what?');
  await shot(page, 'relevance-less', info.project.name);
  await ask.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(() => titles(page)).toEqual(['New roof for the shed', 'Tulips are up', 'Shed door sticks']);

  await worth(page).getByRole('button', { name: 'Less like this: New roof for the shed' }).click();
  await ask.getByRole('button', { name: 'example/shed' }).click();
  await expect(ask).toHaveCount(0);
  await expect.poll(() => titles(page)).toEqual(['Tulips are up']);
  await expect(worth(page).getByRole('button', { name: '2 held back' })).toBeVisible();
});

test('what was held back says why, and its weight can be changed there', async ({ page }, info) => {
  const state = await world(page);
  state.weights['example/shed'] = -1;
  await page.goto('/v2/');
  await worth(page).getByRole('button', { name: '3 held back' }).click();
  const panel = page.getByRole('dialog');
  await expect(panel.getByText('You asked for less from example/shed').first()).toBeVisible();
  await expect(panel.getByText('Written by an app, updates[bot]')).toBeVisible();
  await shot(page, 'relevance-held', info.project.name);
  await panel.getByRole('button', { name: 'More from example/shed' }).click();
  await expect(panel.getByText('You asked for less from example/shed')).toHaveCount(0);
  await panel.getByRole('button', { name: 'Close' }).click();
  await expect.poll(() => titles(page)).toEqual(['New roof for the shed', 'Tulips are up', 'Shed door sticks']);
});

test('a refused change is told and leaves the list as it was', async ({ page }) => {
  const state = await world(page);
  await page.goto('/v2/');
  await expect.poll(() => titles(page)).toHaveLength(3);
  state.refuse = true;
  await worth(page).getByRole('button', { name: 'Less like this: Tulips are up' }).click();
  await expect(worth(page).getByRole('alert')).toBeVisible();
  await expect.poll(() => titles(page)).toEqual(['New roof for the shed', 'Tulips are up', 'Shed door sticks']);
});

test('someone with no inbox sees neither list', async ({ page }) => {
  await world(page, null);
  await page.goto('/v2/');
  await expect(page.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
  await expect(waiting(page)).toHaveCount(0);
  await expect(worth(page)).toHaveCount(0);
});
