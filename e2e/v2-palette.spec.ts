import { test, expect, type Page } from '@playwright/test';
import { signIn, upload, v2Menu } from './support';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

// Invented spaces, files, people, events and messages.
const INBOX = 'inbox-ada';
const sites = [
  { name: 'Home', slug: 'home', icon: 'home', current: true },
  { name: 'Studio', slug: 'studio', icon: 'folder', current: false },
];
const task = (id: string, title: string, due: string | null = null) => ({ id, title, due, status: 'needs-action', parentId: null, notes: '', revision: 1, listId: null, assignee: null });
const file = (id: string, name: string, over = {}) => ({ id, name, folder_id: 'root', current_version_id: 'v1', created_at: '2026-06-01T08:00:00Z', updated_at: '2026-06-01T08:00:00Z', state: 'active', deleted_at: null, suggested_name: null, suggested_version_id: null, pinned_name: null, original_name: null, via: 'name', snippet: null, ...over });
const world = {
  home: {
    tasks: [task('1', 'Repaint the garden shed', '2026-06-16'), task('2', 'Book train tickets', '2026-06-17')],
    events: [{ id: 'e1', title: 'Garden party', location: 'Birch Hill', start: '2026-06-20T14:00:00', end: '2026-06-20T17:00:00', allDay: false, notes: '' }],
    files: [file('f1', 'Garden lease 2026.pdf'), file('f2', 'Seeds and bulbs.txt', { via: 'content', snippet: 'for the garden by the lake' })],
    entities: [{ entity: { id: 'p1', type: 'Person', name: 'Sam Gardener', status: 'accepted' }, documents: 3 }],
  },
  studio: {
    tasks: [task('1', 'Photograph the garden', '2026-06-30'), task('2', 'Send print proofs')],
    events: [],
    files: [file('f3', 'Garden photo brief.pdf')],
    entities: [{ entity: { id: 'o1', type: 'Organization', name: 'Garden & Co', status: 'accepted' }, documents: 1 }],
  },
};
const thread = { id: 't1', source_id: 's1', kind: 'issue', title: 'Garden path needs gravel', url: null, state: 'open', last_message_at: '2026-06-15T08:00:00Z', channel: { id: 'c1', name: 'example-org/house', kind: 'repo', visibility: 'private', audience: 'private-repo', state: 'active' }, messages: 1, from_others: 1, latest: null, messages_in_order: [{ id: 'm1', kind: 'description', sender_name: 'Sam Sample', from_receiver: 0, body: 'The garden path is all mud.', sent_at: '2026-06-15T08:00:00Z', edited_at: null, deleted_at: null }] };

async function mock(page: Page, down: string[] = []) {
  await page.clock.setFixedTime(new Date(2026, 5, 16, 9));
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: sites }));
  await page.route('**/api/flow-deliveries*', (r) => r.fulfill({ json: { deliveries: [] } }));
  await page.route('**/api/messages/inbox', (r) => r.fulfill({ json: { inbox: { slug: INBOX, ready: true } } }));
  await page.route('**/api/messages/sync', (r) => r.fulfill({ json: { synced: [] } }));
  await page.route('**/api/reads', (r) => {
    const slug = r.request().headers()['x-site'] ?? '';
    const space = world[slug as keyof typeof world];
    const { reads } = r.request().postDataJSON() as { reads: { id: string; operation: string; input?: Record<string, string> }[] };
    if (reads.some((read) => down.includes(read.operation))) return r.fulfill({ status: 500, json: {} });
    // What the real handlers refuse. The palette should not be sending it.
    const refused = ({ operation, input }: (typeof reads)[number]) =>
      ['drive/search', 'drive/search-messages'].includes(operation) &&
      (!/[\p{L}\p{N}_]{2}/u.test(input!.term!) || (operation === 'drive/search-messages' && input!.term!.length > 200));
    if (reads.some(refused)) return r.fulfill({ status: 400, json: {} });
    const result = (operation: string, input: Record<string, string> = {}): unknown => {
      const term = (input.term ?? '').toLowerCase();
      if (slug === INBOX)
        return operation === 'drive/search-messages'
          ? { hits: 'the garden path is all mud'.includes(term) ? [{ message_id: 'm1', thread_id: 't1', source_id: 's1', thread_title: thread.title, sender_name: 'Sam Sample', sent_at: thread.last_message_at, excerpt: 'The garden path is all mud.', url: null }] : [] }
          : operation === 'drive/get-message-thread' ? thread : { sources: [] };
      switch (operation) {
        case 'drive/search': return { hits: space.files.filter((f) => (f.name + ' ' + (f.snippet ?? '')).toLowerCase().includes(term)) };
        case 'drive/calendar': return { events: space.events.filter((e) => e.start >= input.from! && e.start < input.to!), tasks: [], canWrite: true, me: 'ada' };
        case 'drive/graph-entities': return { entities: space.entities, canMerge: false };
        case 'drive/graph-entity': return { ...space.entities[0]!, connections: [], claims: [] };
        case 'drive/get-file': return { file: space.files.find((f) => f.id === input.fileId), version: null, canWrite: false };
        case 'drive/get-folder': return { id: 'root', name: 'Root' };
        case 'drive/file-details': return { labels: [], description: '', canWrite: false };
        case 'drive/file-graph': return { claims: [] };
        case 'drive/file-tasks': return { tasks: [] };
        case 'drive/list-tasks': return { tasks: space.tasks, steps: [], lists: [], me: 'ada', settings: { showDaysBefore: 7 }, canWrite: true };
        case 'drive/get-source': return { source: null };
        case 'drive/graph-suggestions': return { claims: [] };
        default: return [];
      }
    };
    return r.fulfill({ json: { answers: reads.map(({ id, operation, input }) => ({ id, result: result(operation, input) })) } });
  });
}
const stream = (...events: object[]) => ({
  headers: { 'content-type': 'text/event-stream' },
  body: events.map((event, i) => `data: ${JSON.stringify({ ...event, id: i + 1 })}\n\n`).join(''),
});
const answer = (text: string, sources: object[] = []) =>
  stream(
    { t: 'turn-start', v: 1 }, { t: 'tool-input', callId: 'c1', tool: 'search_documents', input: {} }, { t: 'tool-output', callId: 'c1', tool: 'search_documents' },
    ...sources, { t: 'text-delta', pid: 'answer', delta: text }, { t: 'turn-finish', reason: 'done' },
  );
const lease = { t: 'source', sid: 's1', ref: 'home/f1', title: 'Garden lease 2026.pdf', kind: 'pdf', detail: 'Home' };

const opener = (page: Page) => page.getByRole('button', { name: 'Search or ask' }).locator('visible=true');
const dialog = (page: Page) => page.getByRole('dialog', { name: 'Search or ask' });
const asking = (page: Page) => page.getByRole('dialog', { name: 'Ask Canopy' });
const box = (page: Page) => page.getByRole('combobox', { name: 'Search, or type a question' });
/** Cmd+K or Ctrl+K, whichever this browser says it is. */
const keys = async (page: Page) => (await opener(page).getAttribute('aria-keyshortcuts'))!.replace('K', 'k');
const shot = async (page: Page, name: string) => {
  if (process.env.V2_SHOTS) await page.screenshot({ path: `${process.env.V2_SHOTS}/palette-${name}-${test.info().project.name}.png`, animations: 'disabled', scale: 'css' });
};
const chosen = (page: Page) => page.getByRole('option', { selected: true });

test('the shortcut opens it from inside a field in every section, and Escape gives the focus back', async ({ page }) => {
  await mock(page);
  await page.goto('/v2');
  const combo = await keys(page);
  for (const section of ['', '/inbox', '/calendar', '/tasks', '/documents', '/memory', '/settings/connections', '/settings']) {
    await page.goto('/v2' + section);
    await expect(opener(page)).toBeVisible();
    await page.keyboard.press(combo);
    await expect(box(page)).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toBeHidden();
  }
  await page.goto('/v2/tasks');
  const field = page.getByRole('textbox', { name: 'New task' });
  await field.fill('Water the basil');
  await page.keyboard.press(combo);
  await expect(box(page)).toBeFocused();
  await page.keyboard.press(combo);
  await expect(dialog(page)).toBeHidden();
  await page.keyboard.press(combo);
  await page.keyboard.press('Escape');
  await expect(field).toBeFocused();
  // What was being written is still there, and typing goes on.
  await page.keyboard.type(' now');
  await expect(field).toHaveValue('Water the basil now');
});

test('Connections is found by its name and by what can be connected', async ({ page }) => {
  await mock(page);
  await page.goto('/v2');
  await opener(page).click();
  for (const [name, words] of [['Spaces', ['a3doc', 'qonto', 's3', 'spaces']], ['Connections', ['conn', 'github', 'slack']]] as const)
    for (const word of words) {
      await box(page).fill(word);
      await expect(page.getByRole('group', { name: 'Go to' }).getByRole('option', { name })).toBeVisible();
    }
  await page.getByRole('option', { name: 'Connections' }).click();
  await expect(page).toHaveURL(/\/v2\/settings\/connections$/);
});

test('a visible button opens it, and it takes a phone screen whole', async ({ page }, info) => {
  await mock(page);
  await page.goto('/v2/calendar');
  await opener(page).click();
  await expect(box(page)).toBeFocused();
  await expect(page.getByRole('option').first()).toHaveText('My Day');
  await shot(page, 'empty');
  const view = page.viewportSize()!;
  const size = async () => (await dialog(page).boundingBox())!;
  if (info.project.name === 'mobile') await expect.poll(size).toMatchObject({ x: 0, y: 0, width: view.width, height: view.height });
  else await expect.poll(async () => (await size()).width).toBe(760);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog(page)).toBeHidden();
  await expect(opener(page)).toBeFocused();
});

test('results come from every space, by type, and open from the keyboard', async ({ page }) => {
  await mock(page);
  await page.goto('/v2');
  await opener(page).click();
  await box(page).fill('garden');
  const results = page.getByRole('listbox', { name: 'Results' });
  for (const [group, title] of [['Documents', 'Garden photo brief'], ['Tasks', 'Repaint the garden shed'], ['Calendar', 'Garden party'], ['Memory', 'Garden & Co'], ['Conversations', 'Garden path needs gravel']] as const)
    await expect(results.getByRole('group', { name: group }).getByRole('option', { name: new RegExp(title) })).toBeVisible();
  await expect(dialog(page).getByRole('status')).toHaveText('9 results');
  await shot(page, 'results');

  await expect(chosen(page)).toContainText('Garden lease 2026.pdf');
  await expect(box(page)).toHaveAttribute('aria-activedescendant', await chosen(page).getAttribute('id') as string);
  await page.keyboard.press('ArrowUp');
  await expect(chosen(page)).toContainText('Ask Canopy');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(chosen(page)).toContainText('Garden photo brief.pdf');
  await expect(box(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog(page)).toBeHidden();
  await expect(page).toHaveURL(/\/v2\/documents\?space=studio&file=f3$/);
  await expect(page.getByRole('heading', { name: 'Garden photo brief.pdf' })).toBeVisible();
});

test('a task, an event, an entity and a conversation each open where they live', async ({ page }) => {
  await mock(page);
  await page.goto('/v2');
  const combo = await keys(page);
  const open = async (term: string, name: RegExp) => {
    await opener(page).click();
    await box(page).fill(term);
    await page.getByRole('option', { name }).click();
    await expect(dialog(page)).toBeHidden();
  };
  // Due on 30 June, so it is in Later, which is folded.
  await open('photograph', /Photograph the garden/);
  const row = page.getByRole('button', { name: /Photograph the garden/ });
  await expect(row).toHaveAttribute('aria-expanded', 'true');
  await expect(row).toBeFocused();
  await expect(page.getByRole('textbox', { name: 'Title' })).toHaveValue('Photograph the garden');
  await expect(page).toHaveURL(/\/v2\/tasks$/);
  // The same one again, from the page it is already on.
  await row.click();
  await expect(row).toHaveAttribute('aria-expanded', 'false');
  await open('photograph', /Photograph the garden/);
  await expect(row).toHaveAttribute('aria-expanded', 'true');
  await expect(row).toBeFocused();
  // And while it is open: what was being written stays, and the row comes back to the eye and the keyboard.
  const title = page.getByRole('textbox', { name: 'Title' });
  await title.fill('Photograph the garden at noon');
  await open('photograph', /Photograph the garden/);
  await expect(row).toBeFocused();
  await expect(row).toBeInViewport();
  await expect(title).toHaveValue('Photograph the garden at noon');
  // Only the link brings it into view. Typing afterwards keeps its own field.
  await title.fill('Photograph the garden');
  await expect(title).toBeFocused();

  await open('party', /Garden party/);
  await expect(page).toHaveURL(/\/v2\/calendar\/day\/2026-06-20\?space=home&event=e1$/);
  // It opens over another dialog too, and what it finds takes that dialog's place.
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  await expect(editor).toBeVisible();
  await page.keyboard.press(combo);
  await box(page).fill('sam g');
  await page.getByRole('option', { name: /Sam Gardener/ }).click();
  await expect(editor).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Sam Gardener' })).toBeVisible();
  await open('mud', /Garden path needs gravel/);
  const panel = page.getByRole('dialog', { name: 'Garden path needs gravel' });
  await expect(panel.getByText('The garden path is all mud.')).toBeVisible();
  await panel.getByRole('button', { name: 'Close' }).click();
  await expect(panel).toBeHidden();
  await expect(page).toHaveURL(/\/v2\/inbox$/);
});

test('a result opened over the drawer closes it and takes the focus to the page', async ({ page }, info) => {
  test.skip(info.project.name !== 'mobile', 'the sidebar is a drawer only on a narrow screen');
  await mock(page);
  await page.goto('/v2/inbox');
  const combo = await keys(page);
  for (const [term, name, target] of [
    ['garden lease', /Garden lease 2026/, page.locator('#page')],
    ['photograph', /Photograph the garden/, page.getByRole('button', { name: /Photograph the garden/ })],
  ] as const) {
    await v2Menu(page);
    await page.keyboard.press(combo);
    await box(page).fill(term);
    await page.getByRole('option', { name }).click();
    await expect(dialog(page)).toBeHidden();
    await expect(page.getByRole('button', { name: 'Open navigation' })).toHaveAttribute('aria-expanded', 'false');
    await expect(target).toBeFocused();
  }
});

test('a result in a space the sidebar has filtered away shows that space again', async ({ page }) => {
  await mock(page);
  await page.goto('/v2');
  await v2Menu(page);
  await page.getByRole('button', { name: 'Work', exact: true }).click();
  await opener(page).click();
  await box(page).fill('seeds');
  await expect(chosen(page)).toContainText('Seeds and bulbs');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/file=f2$/);
  await expect(page.getByText('Space unavailable in this view')).toBeHidden();
  await v2Menu(page);
  await expect(page.getByRole('button', { name: 'All', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

test('a search that went wrong is said, beside what was found', async ({ page }) => {
  const down = ['drive/graph-entities'];
  await mock(page, down);
  await page.goto('/v2');
  await opener(page).click();
  await box(page).fill('party');
  await expect(dialog(page).getByRole('alert')).toContainText('Memory');
  down.length = 0;
  await dialog(page).getByRole('button', { name: 'Try again' }).click();
  await expect(dialog(page).getByRole('alert')).toBeHidden();
  await expect(page.getByRole('option', { name: /Garden party/ })).toBeVisible();
  await box(page).fill('nothing like this');
  await expect(dialog(page).getByRole('status')).toHaveText('Nothing found for “nothing like this”.');
  await expect(chosen(page)).toContainText('Ask Canopy');
});

test('a term a search would refuse is left out and said, not reported as a failure', async ({ page }) => {
  await mock(page);
  await page.goto('/v2');
  await opener(page).click();
  const status = dialog(page).getByRole('status');
  const alert = dialog(page).getByRole('alert');
  await box(page).fill('26');
  await expect(page.getByRole('option', { name: /Garden lease 2026/ })).toBeVisible();
  await expect(alert).toBeHidden();
  await box(page).fill('R&D');
  await expect(status).toHaveText('Nothing found for “R&D”. Documents and conversations need a word of at least 2 letters or digits.');
  await expect(alert).toBeHidden();
  const question = 'What does the garden lease say about repairs? '.repeat(6).trim();
  await box(page).fill(question);
  await expect(status).toHaveText(`Nothing found for “${question}”. This is too long to search conversations for.`);
  await expect(alert).toBeHidden();
  await expect(chosen(page)).toContainText('Ask Canopy');
});

test('asking answers in the same dialog, links what it read, and takes a follow-up', async ({ page }) => {
  await mock(page);
  const asked: { role: string; content: string }[][] = [];
  await page.route('**/api/assistant', (r) => {
    expect(r.request().headers().accept).toBe('text/event-stream');
    asked.push(r.request().postDataJSON().messages);
    return r.fulfill(asked.length === 1 ? answer('The lease ends on 30 September 2026.', [lease]) : answer('Three months, in writing.'));
  });
  await page.goto('/v2');
  await opener(page).click();
  await box(page).fill('When does the garden lease end?');
  await page.getByRole('option', { name: /Ask Canopy/ }).click();
  const ask = asking(page);
  await expect(ask.getByText('The lease ends on 30 September 2026.')).toBeVisible();
  await expect(ask.getByText('Searched your documents')).toBeVisible();
  await expect(ask.getByText('Uses documents in Home and Studio.')).toBeVisible();
  const source = ask.getByRole('link', { name: /Garden lease 2026.pdf/ });
  await expect(source).toHaveAttribute('href', /\/v2\/documents\?space=home&file=f1$/);
  const field = ask.getByRole('textbox', { name: 'Ask a question' });
  await expect(field).toBeFocused();
  await field.fill('And the notice period?');
  await page.keyboard.press('Enter');
  await expect(ask.getByText('Three months, in writing.')).toBeVisible();
  expect(asked[1]).toEqual([
    { role: 'user', content: 'When does the garden lease end?' },
    { role: 'assistant', content: 'The lease ends on 30 September 2026.' },
    { role: 'user', content: 'And the notice period?' },
  ]);
  await shot(page, 'ask');

  // Closed and opened again, the conversation is one step away.
  await page.keyboard.press('Escape');
  await expect(ask).toBeHidden();
  await opener(page).click();
  await page.getByRole('option', { name: /Back to your conversation/ }).click();
  await source.click();
  await expect(ask).toBeHidden();
  await expect(page).toHaveURL(/\/v2\/documents\?space=home&file=f1$/);
  expect(page.context().pages()).toHaveLength(1);
});

test('an answer can be stopped, and a refusal asked again', async ({ page }) => {
  await mock(page);
  let gone: (() => void) | undefined;
  const closed = new Promise<void>((resolve) => (gone = resolve));
  page.on('requestfailed', (r) => r.url().endsWith('/api/assistant') && gone!());
  let mode = 'hang';
  await page.route('**/api/assistant', (r) => {
    if (mode === 'hang') return;
    return r.fulfill(mode === 'down' ? { status: 503, json: { detail: 'The assistant is not available on this install.' } } : answer('In September.'));
  });
  await page.goto('/v2');
  await opener(page).click();
  await box(page).fill('When does the lease end?');
  // The keyboard way to ask, whatever the search has found.
  await page.keyboard.press((await keys(page)).replace('k', 'Enter'));
  const ask = asking(page);
  await ask.getByRole('button', { name: 'Stop' }).click();
  await closed;
  await expect(ask.getByRole('button', { name: 'Stop' })).toBeHidden();
  mode = 'down';
  await ask.getByRole('button', { name: 'New conversation' }).click();
  await ask.getByRole('textbox').fill('When?');
  await ask.getByRole('button', { name: 'Send' }).click();
  await expect(ask.getByText('The assistant is not available on this install.').first()).toBeVisible();
  mode = 'up';
  await ask.getByRole('button', { name: /again|Retry/ }).click();
  await expect(ask.getByText('In September.')).toBeVisible();
});

test('it keeps still for someone who asked for less motion', async ({ page }) => {
  await mock(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/v2');
  await opener(page).click();
  expect(await dialog(page).evaluate((el) => getComputedStyle(el).animationName)).toBe('none');
});

test('the real worker finds a document, a task and an event, and says when it cannot answer', async ({ page }, info) => {
  const word = 'Quince' + Date.now().toString(36) + info.project.name;
  await signIn(page);
  await upload(page, word + '-notes.txt', 'Synthetic notes');
  const post = async (path: string, data: object) =>
    expect((await page.request.post('/api' + path, { data, headers: { origin: new URL(page.url()).origin } })).ok()).toBe(true);
  await post('/tasks', { title: 'Prune the ' + word });
  const start = new Date(Date.now() + 86_400_000);
  await post('/events', { title: word + ' tasting', allDay: false, start: start.toISOString(), end: new Date(+start + 3_600_000).toISOString(), timeZone: 'UTC' });
  await page.goto('/v2');
  await opener(page).click();
  await box(page).fill(word);
  for (const name of [word + '-notes.txt', 'Prune the ' + word, word + ' tasting'])
    await expect(page.getByRole('option', { name: new RegExp('^' + name) })).toBeVisible();
  await expect(dialog(page).getByRole('alert')).toBeHidden();
  // Two letters are enough for a name, though the index of descriptions needs three.
  await box(page).fill(word.slice(0, 2));
  await expect(page.getByRole('option', { name: /^Quince/ }).first()).toBeVisible();
  await expect(page.locator('#palette-group-document')).toBeVisible();
  await expect(dialog(page).getByRole('status')).toContainText('result');
  await expect(dialog(page).getByRole('alert')).toBeHidden();
  await box(page).fill(word);
  // This install has no model. The refusal is the route's own, word for word.
  await page.getByRole('option', { name: /Ask Canopy/ }).click();
  await expect(asking(page).getByText('The assistant is not available on this install.').first()).toBeVisible();
});

const themes = process.env.V2_SHOTS ? ['canopy', 'paper', 'crisp', 'night', 'meadow'] : [];
for (const theme of themes)
  for (const mode of ['light', 'dark'])
    test(`screenshots in ${theme} ${mode}`, async ({ page }) => {
      await mock(page);
      await page.addInitScript(([theme, mode]) => {
        for (const who of ['', ':ada']) localStorage.setItem('canopy.v2.appearance' + who, JSON.stringify({ theme, mode, density: 'comfortable' }));
      }, [theme, mode]);
      await page.goto('/v2');
      await opener(page).click();
      await box(page).fill('garden');
      await expect(dialog(page).getByRole('status')).toHaveText('9 results');
      await shot(page, `${theme}-${mode}`);
    });
