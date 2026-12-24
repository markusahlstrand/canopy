import { test, expect, type Page } from '@playwright/test';
import { connects } from './support';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

// Everything here is invented: sites, articles and people.
const INBOX = 'inbox-ada';
const feed = (id: string, label: string, threads: number) => ({ id, connection_id: 'cn-' + id, provider: 'canopy.feed', account_label: label, receiver_name: '', state: 'active', channels: 1, private_channels: 0, shown_elsewhere: 0, threads, messages: threads, last_landed_at: '2026-06-16T07:00:00Z', erased_at: null });
const article = (id: string, title: string, site: string, hour: number, sender: string | null = null) => ({
  id, source_id: 'f1', kind: 'thread', title, url: 'https://garden.example/' + id, state: null, last_message_at: `2026-06-16T0${hour}:00:00Z`,
  channel: { id: 'c-' + site, name: site, kind: 'channel', visibility: 'public', audience: 'public-channel', state: 'active' },
  messages: 1, from_others: 1, latest: { sender_name: sender, excerpt: 'Synthetic summary of ' + title, sent_at: `2026-06-16T0${hour}:00:00Z` },
});

async function world(page: Page) {
  const state = { feeds: [feed('f1', 'Garden Weekly', 2), feed('f2', 'Type Notes', 1)] };
  const articles = [article('a1', 'Tulips came early', 'Garden Weekly', 7, 'Sam Sample'), article('a2', 'A serif for long reading', 'Type Notes', 6)];
  await page.clock.setFixedTime(new Date('2026-06-16T08:00:00Z'));
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'home', name: 'Home', current: true }] }));
  await page.route('**/api/flow-deliveries*', (r) => r.fulfill({ json: { deliveries: [] } }));
  await page.route('**/api/messages/github', (r) => r.fulfill({ json: { accounts: [] } }));
  await page.route('**/api/messages/inbox', (r) => r.fulfill({ json: { inbox: { slug: INBOX, ready: true } } }));
  await page.route('**/api/messages/sync', (r) => r.fulfill({ json: { synced: [{ sourceId: 'f2', outcome: 'failed', error: 'Synthetic failure' }] } }));
  await page.route('**/api/reads', (r) => {
    const { reads } = r.request().postDataJSON() as { reads: { id: string; operation: string; input?: { provider?: string } }[] };
    const answer = (operation: string, input?: { provider?: string }) =>
      operation === 'drive/message-sources' ? { sources: state.feeds }
        : operation === 'drive/list-message-threads' ? { entries: articles, next: null }
          : operation === 'drive/get-message-thread' ? { ...articles[1], messages_in_order: [{ id: 'm1', kind: 'message', sender_name: null, from_receiver: 0, body: 'Synthetic text of the article', sent_at: '2026-06-16T06:00:00Z', edited_at: null, deleted_at: null }] }
            : operation === 'drive/people-access' ? { canManage: true, people: [] }
              : operation === 'drive/relevant-threads' ? { needs: [], worth: [], held: { total: 0, entries: [] }, since: '' }
              : { claims: [], canWrite: true, source: null, entries: [], next: null };
    return r.fulfill({ json: { answers: reads.map(({ id, operation, input }) => ({ id, result: answer(operation, input) })) } });
  });
  return state;
}
const shot = async (page: Page, name: string, project: string) => {
  if (process.env.V2_SHOTS) await page.screenshot({ path: `${process.env.V2_SHOTS}/${name}-${project}.png`, fullPage: true, animations: 'disabled', scale: 'css' });
};

test('the Inbox shows every feed together, and opens an article', async ({ page }, info) => {
  await world(page);
  await page.goto('/inbox');
  const messages = page.getByRole('region', { name: 'Messages' });
  await expect(messages.getByText('Feeds · 2 feeds · 3 articles')).toBeVisible();
  await expect(messages.getByRole('button', { name: /Garden Weekly.*Tulips came early.*Sam Sample: / })).toBeVisible();
  // One feed failed; the articles of both stay.
  await expect(messages.getByText('Could not be read just now: Type Notes')).toBeVisible();
  await shot(page, 'feeds', info.project.name);
  await messages.getByRole('button', { name: /^Type Notes.*A serif for long reading/ }).click();
  const panel = page.getByRole('region', { name: 'Conversation' });
  await expect(panel.getByText('Synthetic text of the article')).toBeVisible();
  await expect(panel.getByRole('link', { name: 'Open the article' })).toHaveAttribute('href', 'https://garden.example/a2');
});

test('Connections follows a feed in the platform\'s form, and says why one cannot be followed', async ({ page }, info) => {
  const state = await world(page);
  const platform = await connects(page, '/messages');
  await page.goto('/settings/connections');
  const panel = page.getByRole('region', { name: 'Feeds', exact: true });
  await expect(panel.getByText('Garden Weekly')).toBeVisible();
  await panel.getByRole('button', { name: 'Follow another feed' }).click();
  await expect(panel.getByRole('link', { name: /Open the form/ })).toBeVisible();
  await shot(page, 'connections-feeds', info.project.name);
  platform.next({ state: 'failed', error: 'The feed of shed.example is at https://feeds.example/shed. Follow that address instead.' });
  await expect(panel.getByRole('alert')).toContainText('Follow that address instead.');
  await panel.getByRole('button', { name: 'Close' }).click();
  await panel.getByRole('button', { name: 'Follow another feed' }).click();
  await expect(panel.getByRole('link', { name: /Open the form/ })).toBeVisible();
  state.feeds.push(feed('f3', 'Shed News', 0));
  platform.next({ state: 'done', sourceId: 'f3' });
  await expect(panel.getByText('Shed News')).toBeVisible();
  expect(platform.started).toEqual([{ provider: 'canopy.feed' }, { provider: 'canopy.feed' }]);
});
