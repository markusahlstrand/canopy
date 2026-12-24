import { test, expect, type Page, type Route } from '@playwright/test';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

// Invented spaces, files, people, tasks and events.
const sites = [
  { name: 'Home', slug: 'home', icon: 'home', current: true },
  { name: 'Studio', slug: 'studio', icon: 'folder', current: false },
];
const task = (id: string, title: string, due: string | null) => ({ id, title, due, status: 'needs-action', parentId: null, notes: '', revision: 1, listId: null, assignee: null });
const event = (id: string, title: string, start: string, end: string, location = '') => ({ id, title, location, start, end, allDay: false, notes: '' });
const file = (id: string, name: string) => ({ id, name, folder_id: 'root', current_version_id: 'v1', created_at: '2026-06-01T08:00:00Z', updated_at: '2026-06-12T08:00:00Z', state: 'live', deleted_at: null, suggested_name: null, suggested_version_id: null, pinned_name: null, original_name: null });
const entity = (id: string, name: string, type = 'Person', documents = 2) => ({ entity: { id, name, type, status: 'accepted' }, documents });
const world = {
  home: {
    tasks: [task('1', 'Repaint the garden shed', '2026-06-16'), task('2', 'Book train tickets', '2026-06-17'), task('3', 'Return the library books', '2026-06-15'), task('4', 'Order new tiles', '2026-06-19')],
    events: [event('e1', 'Garden club', '2026-06-16T09:00:00Z', '2026-06-16T10:30:00Z', 'Birch Hill'), event('e2', 'Dentist', '2026-06-18T13:00:00Z', '2026-06-18T14:00:00Z')],
    folders: ['Bills', 'Photos', 'Receipts'],
    files: [file('f1', 'Garden lease 2026.pdf'), file('f2', 'Seeds and bulbs.txt'), file('f3', 'Roof estimate.pdf'), file('f4', 'Packing list.txt')],
    entities: [entity('p1', 'Sam Gardener', 'Person', 3), entity('p2', 'Robin Vale'), entity('p3', 'Lee Marsh', 'Person', 1)],
  },
  studio: {
    tasks: [task('1', 'Send print proofs', '2026-06-16'), task('2', 'Photograph the garden', '2026-06-30')],
    events: [event('e3', 'Print check', '2026-06-16T14:00:00Z', '2026-06-16T15:00:00Z', 'Workshop')],
    folders: ['Orders'],
    files: [file('f1', 'Print order.pdf'), file('f2', 'Autumn colours.jpg')],
    entities: [entity('p1', 'Kim Alder', 'Person', 4), entity('p2', 'Noor Finch')],
  },
};
type Slug = keyof typeof world;
type Read = { id: string; operation: string; input?: Record<string, string> };

/** Reads that match `held` wait until it stops matching them. `failing` ones answer with an error. */
async function mock(page: Page) {
  const state = {
    held: (_slug: string, _operation: string) => false,
    failing: (_slug: string, _operation: string) => false,
    asked: [] as string[],
    world: structuredClone(world),
  };
  await page.clock.setFixedTime(new Date('2026-06-16T08:00:00Z'));
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: sites }));
  await page.route('**/api/flow-deliveries*', (r) => r.fulfill({ json: { deliveries: [] } }));
  await page.route('**/api/flows', (r) => r.fulfill({ json: { flows: [], spaces: sites } }));
  await page.route('**/api/mail', async (r) => {
    while (state.held('home', 'mail')) await new Promise((done) => setTimeout(done, 25));
    await r.fulfill({ json: { configured: false, address: null, allowlist: [] } }).catch(() => {});
  });
  await page.route('**/api/files/*/versions/*/content*', async (r) => {
    while (state.held('home', 'content')) await new Promise((done) => setTimeout(done, 25));
    await r.fulfill({ contentType: 'text/plain', body: 'Foxgloves\nTulips, red\nWild garlic\n' }).catch(() => {});
  });
  await page.route('**/api/messages/inbox', (r) => r.fulfill({ json: { inbox: null } }));
  await page.route('**/api/reads', async (r) => {
    const slug = r.request().headers()['x-site'] as Slug;
    const { reads } = r.request().postDataJSON() as { reads: Read[] };
    state.asked.push(...reads.map((read) => slug + ' ' + read.operation));
    while (reads.some((read) => state.held(slug, read.operation))) await new Promise((done) => setTimeout(done, 25));
    if (reads.some((read) => state.failing(slug, read.operation))) return r.fulfill({ status: 500, json: {} }).catch(() => {});
    const space = state.world[slug];
    const result = (operation: string, input: Record<string, string> = {}): unknown => {
      switch (operation) {
        case 'drive/list-tasks': return { tasks: space.tasks, steps: [], lists: [], me: 'ada', settings: { showDaysBefore: 7 }, canWrite: true };
        case 'drive/calendar': return { events: space.events.filter((e) => e.start.slice(0, 10) >= input.from! && e.start.slice(0, 10) < input.to!), tasks: [], canWrite: true, me: 'ada' };
        case 'drive/get-folder': return { id: 'root', name: 'Root', path: '', parent_id: null, canWrite: true, canManage: true };
        case 'drive/list-folders': return space.folders.map((name) => ({ id: name, name }));
        case 'drive/list-folder': return space.files;
        case 'drive/list-shared-folders': return { folders: [] };
        case 'drive/list-recent': return { entries: [], next: null };
        case 'drive/get-source': return { source: null };
        case 'drive/get-file': return { file: space.files.find((f) => f.id === input.fileId), version: { id: 'v1', mime: 'text/plain', size: 40, source: 'blob', blob_ref: 'b1', created_at: '2026-06-01T08:00:00Z' }, canWrite: true };
        case 'drive/file-details': return { labels: [], description: '', revision: 1, category: null, canWrite: true };
        case 'drive/file-graph': return { claims: [], readings: [] };
        case 'drive/file-tasks': return { tasks: [], canWrite: true };
        case 'drive/graph-entities': return input.facts ? { entities: [], groups: [], canMerge: false } : { entities: space.entities, canMerge: false };
        case 'drive/graph-entity': return { entity: space.entities.find((e) => e.entity.id === input.entityId)?.entity, connections: [], claims: [], appearances: [] };
        case 'drive/graph-suggestions': return { claims: [] };
        case 'drive/search': return { hits: space.files.filter((f) => f.name.toLowerCase().includes(input.term!.toLowerCase())).map((f) => ({ ...f, via: 'name', snippet: null })) };
        default: return [];
      }
    };
    // The page may be gone by the time a held read is let go.
    return r.fulfill({ json: { answers: reads.map(({ id, operation, input }) => ({ id, result: result(operation, input) })) } }).catch(() => {});
  });
  return state;
}

const loaders = (page: Page) => page.locator('.loading[data-shown]').filter({ visible: true });
const shapes = (page: Page) => page.locator('.loading[data-shown] wa-skeleton').filter({ visible: true });

/** Holds a kind of request until `letGo` is called. */
async function gate(page: Page, url: string, then: (r: Route) => Promise<void>) {
  let letGo = () => {};
  const open = new Promise<void>((done) => (letGo = done));
  await page.route(url, async (r) => {
    await open;
    await then(r).catch(() => {});
  });
  return letGo;
}

test('the frame is there before the script and during sign-in', async ({ page }) => {
  await mock(page);
  await page.addInitScript(() => localStorage.setItem('canopy.v2.appearance', JSON.stringify({ theme: 'meadow', mode: 'dark' })));
  const script = await gate(page, '**/assets/*.js', (r) => r.continue());
  const signIn = await gate(page, '**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.goto('/documents', { waitUntil: 'commit' });
  await expect(page.getByText('Canopy', { exact: true })).toBeVisible();
  await expect(page.getByRole('status')).toHaveText('Opening Canopy…');
  await expect(page.locator('.boot-bones')).toBeVisible();
  await expect(page.locator('.boot')).toHaveCSS('background-color', 'rgb(27, 21, 39)');

  script();
  await expect(page.getByRole('heading', { name: 'Documents' })).toBeVisible();
  await expect(page.locator('.boot')).toHaveCount(0);
  await expect(shapes(page).first()).toBeVisible();
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(27, 21, 39)');
  if (test.info().project.name === 'desktop') await expect(page.getByRole('link', { name: 'Calendar' })).toBeVisible();

  signIn();
  await expect(page.locator('#page').getByRole('link', { name: 'Studio' })).toBeVisible();
  await expect(loaders(page)).toHaveCount(0);
});

test('version 1 keeps its own empty page until its script runs', async ({ page }) => {
  await gate(page, '**/assets/*.js', (r) => r.continue());
  await page.goto('/v1', { waitUntil: 'commit' });
  await expect(page.locator('#root')).toBeAttached();
  await expect(page.locator('#root')).toBeEmpty();
  await expect(page.locator('html')).not.toHaveClass(/theme|wa-dark/);
});

test('an address that is no section still opens the frame', async ({ page }) => {
  await mock(page);
  await page.goto('/constructor');
  await expect(page.getByRole('heading', { name: 'Page unavailable' })).toBeVisible();
});

test('someone signed out, or with no connection, is told in the middle of the page', async ({ page }) => {
  await mock(page);
  await page.route('**/api/me', (r) => r.fulfill({ status: 401, json: {} }));
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Sign in to Canopy' })).toBeVisible();
  await expect(page.locator('canopy-app-shell')).toHaveCount(0);
  await page.route('**/api/me', (r) => r.fulfill({ status: 500, json: {} }));
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('Could not open Canopy');
});

// What each view shows once it has loaded, and what it says when it has nothing.
const VIEWS: Record<string, { href: string; says: string; has: string }> = {
  'My Day': { href: '/', says: 'Loading tasks…', has: 'Repaint the garden shed' },
  Tasks: { href: '/tasks', says: 'Loading tasks…', has: 'Repaint the garden shed' },
  Lists: { href: '/tasks/lists', says: 'Loading tasks…', has: 'No lists yet.' },
  Calendar: { href: '/calendar', says: 'Loading calendar…', has: 'Garden club' },
  Month: { href: '/calendar/month', says: 'Loading calendar…', has: 'Garden club' },
  Folder: { href: '/documents?space=home', says: 'Loading folder…', has: 'Garden lease 2026.pdf' },
  Document: { href: '/documents?space=home&file=f2', says: 'Loading document…', has: 'Foxgloves' },
  Memory: { href: '/memory', says: 'Loading Memory…', has: 'Sam Gardener' },
  Entity: { href: '/memory/entity?space=home&id=p1', says: 'Loading…', has: 'Person · Home' },
  Inbox: { href: '/inbox?show=you', says: 'Loading decisions…', has: 'No decisions to show.' },
};
for (const [name, { href, says, has }] of Object.entries(VIEWS))
  test(`${name} is drawn in shapes, then with what came`, async ({ page }) => {
    const state = await mock(page);
    state.held = () => true;
    await page.goto(href);
    await expect(shapes(page).first()).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: says })).toHaveCount(1);
    // Nothing claims to be empty yet, and no bare text stands in for what is coming.
    await expect(page.getByText(/^(No|Nothing) .+[.]$/).filter({ visible: true })).toHaveCount(0);
    await expect(page.locator('canopy-app-shell').getByText('Loading…', { exact: true }).and(page.locator(':not([role=status])'))).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    state.held = () => false;
    await expect(page.getByText(has).filter({ visible: true }).first()).toBeVisible();
    await expect(loaders(page)).toHaveCount(0);
  });

test('a folder keeps its place, from the first bones to its rows', async ({ page }) => {
  const state = await mock(page);
  const script = await gate(page, '**/assets/*.js', (r) => r.continue());
  const signIn = await gate(page, '**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  state.held = () => true;
  /** Where the frame of the list is, whoever draws it, and the search and the first link beside it. */
  const place = async (selector: string) => {
    const list = page.locator(selector).filter({ visible: true });
    await expect(list).toHaveCount(1);
    const { x, y, width } = (await list.boundingBox())!;
    return [x, y, width];
  };
  const near = (now: number[], then: number[]) => now.forEach((n, i) => expect(Math.abs(n - then[i]!), `${now} was ${then}`).toBeLessThan(1.5));
  await page.goto('/documents?space=home&folder=root', { waitUntil: 'commit' });
  const first = await place('.boot-list .boot-bones > div + div > div');

  script();
  near(await place('.opening-folder .bones-folder'), first);
  const nav = page.locator('.links a').first();
  // A phone has a button for the search, among those at the end of the bar.
  const search = page.getByRole('button', { name: /Search/ }).filter({ visible: true }).first();
  const frame = async () => [(await nav.boundingBox())!.y, (await search.boundingBox())!.x];
  const opening = await frame();

  signIn();
  await expect(page.locator('#page').getByRole('heading', { name: 'Home' }).or(page.getByRole('heading', { name: 'Home' })).first()).toBeAttached();
  near(await place('.documents .bones-folder'), first);
  near(await frame(), opening);
  // The folder has answered, and its list has not.
  state.held = (_slug, operation) => /list-folder/.test(operation);
  await expect(page.locator('.sort-menu')).toBeVisible();
  near(await place('.documents .bones-folder'), first);
  const bones = await page.locator('.bones-folder > div').nth(1).locator('wa-skeleton').evaluateAll((all) => all.slice(0, 3).map((b) => Math.round(b.getBoundingClientRect().x)));

  state.held = () => false;
  await expect(page.getByRole('link', { name: 'Garden lease 2026.pdf' })).toBeVisible();
  near(await place('sub-entity-table'), first);
  near(await frame(), opening);
  // The box to tick, the icon and the name are where their bones were.
  const row = page.locator('.documents-table .item-name').first();
  const boxes = [page.locator('sub-entity-table tbody wa-checkbox').first(), row.locator('svg').first(), row.locator('strong')];
  for (const [i, part] of boxes.entries()) expect(Math.abs((await part.boundingBox())!.x - bones[i]!)).toBeLessThan(5);
});

test('a slow space does not hold up the others', async ({ page }) => {
  const state = await mock(page);
  state.held = (slug) => slug === 'studio';
  await page.goto('/tasks');
  await expect(page.getByRole('button', { name: 'Repaint the garden shed' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Still loading Studio' })).toHaveCount(1);
  await expect(shapes(page)).toHaveCount(0);
  state.held = () => false;
  await expect(page.getByRole('button', { name: 'Send print proofs' })).toBeVisible();
  await expect(loaders(page)).toHaveCount(0);
});

test('a refresh, and coming back to a section, keep what is on screen', async ({ page }) => {
  const state = await mock(page);
  await page.goto('/memory');
  const sam = page.getByRole('link', { name: 'Sam Gardener' });
  await expect(sam).toBeVisible();
  await page.evaluate(() => {
    history.pushState(null, '', '/settings');
    dispatchEvent(new Event('canopy-route'));
  });
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  const before = state.asked.filter((r) => r === 'home drive/graph-entities').length;
  state.held = () => true;
  await page.goBack();
  await expect.poll(() => state.asked.filter((r) => r === 'home drive/graph-entities').length).toBeGreaterThan(before);
  // Longer than the delay, so a loader would have shown by now.
  await page.waitForTimeout(400);
  await expect(sam).toBeVisible();
  await expect(loaders(page)).toHaveCount(0);
  state.failing = () => true;
  state.held = () => false;
  await expect(page.locator('wa-callout').filter({ hasText: 'Home · Directory' })).toBeVisible();
  await expect(sam).toBeVisible();
});

test('an error takes the place of the shapes', async ({ page }) => {
  const state = await mock(page);
  state.held = () => true;
  await page.goto('/tasks');
  await expect(shapes(page).first()).toBeVisible();
  state.failing = () => true;
  state.held = () => false;
  await expect(page.locator('wa-callout').filter({ hasText: 'Home · Tasks' })).toBeVisible();
  await expect(loaders(page)).toHaveCount(0);
  await expect(page.getByText('No tasks to show.')).toHaveCount(0);
});

test('nothing moves for someone who asked for less motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const state = await mock(page);
  state.held = () => true;
  await page.goto('/tasks');
  await expect(shapes(page).first()).toBeVisible();
  const moving = await page.evaluate(() =>
    document.getAnimations().filter((a) => {
      const el = (a.effect as KeyframeEffect).target;
      return !!el && !!((el.getRootNode() as ShadowRoot).host ?? el).closest?.('.loading');
    }).length,
  );
  expect(moving).toBe(0);
});

const shots = process.env.V2_SHOTS;
test.describe('screenshots', () => {
  test.skip(!shots, 'only when asked for');
  const shot = (page: Page, name: string) => page.screenshot({ path: `${shots}/${name}-${test.info().project.name}.png`, animations: 'disabled', scale: 'css' });
  const views = {
    'my-day': '/', tasks: '/tasks', calendar: '/calendar', documents: '/documents?space=home', memory: '/memory',
    entity: '/memory/entity?space=home&id=p1', document: '/documents?space=home&file=f2', settings: '/settings', inbox: '/inbox',
  };
  for (const look of ['light', 'dark'])
    test('views ' + look, async ({ page }) => {
      test.setTimeout(180_000);
      if (look === 'dark') await page.addInitScript(() => localStorage.setItem('canopy.v2.appearance', JSON.stringify({ theme: 'canopy', mode: 'dark', density: 'comfortable' })));
      for (const [name, href] of Object.entries(views)) {
        const state = await mock(page);
        state.held = () => true;
        await page.goto(href);
        await page.waitForTimeout(1000);
        await shot(page, `${name}-${look}-1-loading`);
        if (['my-day', 'tasks', 'memory'].includes(name)) {
          state.held = (slug) => slug === 'studio';
          await page.waitForTimeout(700);
          await shot(page, `${name}-${look}-2-one-slow`);
        }
        state.held = () => false;
        await page.waitForTimeout(700);
        await shot(page, `${name}-${look}-3-loaded`);
        await page.unrouteAll({ behavior: 'ignoreErrors' });
      }
    });
  test('every theme', async ({ page }) => {
    const state = await mock(page);
    state.held = () => true;
    for (const [theme, mode] of [['paper', 'light'], ['paper', 'dark'], ['crisp', 'light'], ['crisp', 'dark'], ['night', 'dark'], ['meadow', 'light'], ['meadow', 'dark']]) {
      await page.addInitScript((look) => localStorage.setItem('canopy.v2.appearance', JSON.stringify(look)), { theme, mode, density: 'comfortable' });
      await page.goto('/');
      await page.waitForTimeout(900);
      await shot(page, `theme-${theme}-${mode}`);
    }
  });
  for (const look of ['light', 'dark'])
    test('first load ' + look, async ({ page }) => {
      if (look === 'dark') await page.addInitScript(() => localStorage.setItem('canopy.v2.appearance', JSON.stringify({ theme: 'canopy', mode: 'dark', density: 'comfortable' })));
      await mock(page);
      let go = () => {};
      const script = new Promise<void>((done) => (go = done));
      let enter = () => {};
      const signedIn = new Promise<void>((done) => (enter = done));
      await page.route('**/assets/*.js', async (r) => { await script; await r.continue(); });
      await page.route('**/api/me', async (r) => { await signedIn; await r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }); });
      await page.goto('/documents', { waitUntil: 'commit' });
      await page.waitForTimeout(1500);
      await shot(page, `first-${look}-1-before-script`);
      go();
      await page.waitForTimeout(2500);
      await shot(page, `first-${look}-2-signing-in`);
      enter();
      await page.waitForTimeout(1500);
      await shot(page, `first-${look}-3-loaded`);
    });
});
