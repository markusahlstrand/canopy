import { test, expect, type Locator, type Page } from '@playwright/test';
import { v2Menu } from './support';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

// Invented spaces and projects.
const sites = [
  { name: 'Home', slug: 'home', icon: 'home', current: true },
  { name: 'Studio', slug: 'studio', icon: 'folder' },
  { name: 'Garden club', slug: 'club', icon: 'folder' },
];
type Project = Record<string, unknown> & { id: string; name: string; revision: number };
const project = (id: string, name: string, status: string, more: object = {}): Project => ({
  id, name, status, description: '', notes: '', startDate: null, targetDate: null, emoji: null, color: null,
  folderId: null, listId: 'buy', openTasks: 0, doneTasks: 0, toBuy: 0, revision: 1, ...more,
});
const world = (): Record<string, Project[]> => ({
  // The IDs repeat on purpose: one space's project must never open another's.
  home: [
    project('p1', 'Repaint the hall', 'planned', { emoji: '🎨', openTasks: 3, toBuy: 4 }),
    project('p2', 'Vegetable beds', 'active', { emoji: '🌱', openTasks: 5, toBuy: 2, targetDate: '2026-09-12', description: 'Three raised beds behind the shed' }),
    project('p3', 'Attic insulation', 'done', { targetDate: '2026-04-30' }),
  ],
  studio: [
    project('p1', 'Autumn exhibition', 'active', { openTasks: 8, toBuy: 1, targetDate: '2026-10-02', description: 'From first prints to opening day' }),
    project('p2', 'New website', 'paused', { openTasks: 2 }),
  ],
  club: [],
});
async function mock(page: Page) {
  const state = {
    projects: world(),
    readOnly: [] as string[],
    held: (_slug: string, _operation: string) => false,
    failing: (_slug: string, _operation: string) => false,
    writes: [] as { slug: string; method: string; path: string; body: Record<string, unknown> }[],
  };
  await page.clock.setFixedTime(new Date('2026-06-16T08:00:00Z'));
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: sites }));
  await page.route('**/api/projects**', (r) => {
    const slug = r.request().headers()['x-site']!;
    const body = r.request().postDataJSON() as Record<string, unknown>;
    const path = new URL(r.request().url()).pathname;
    state.writes.push({ slug, method: r.request().method(), path, body });
    const rows = state.projects[slug]!;
    if (r.request().method() === 'POST') {
      const made = project('n' + state.writes.length, '', 'planned', body);
      rows.push(made);
      return r.fulfill({ json: made });
    }
    const row = rows.find((p) => p.id === path.split('/').pop())!;
    Object.assign(row, body, { revision: row.revision + 1 });
    return r.fulfill({ json: row });
  });
  await page.route('**/api/reads', async (r) => {
    const slug = r.request().headers()['x-site']!;
    const { reads } = r.request().postDataJSON() as { reads: { id: string; operation: string }[] };
    while (reads.some((read) => state.held(slug, read.operation))) await new Promise((done) => setTimeout(done, 25));
    if (reads.some((read) => state.failing(slug, read.operation))) return r.fulfill({ status: 500, json: {} }).catch(() => {});
    const canWrite = !state.readOnly.includes(slug);
    const answer = (operation: string) =>
      operation === 'drive/list-projects'
        ? { projects: state.projects[slug], canWrite, me: 'ada' }
        : operation === 'drive/list-tasks'
          ? { tasks: [], steps: [], lists: [{ id: 'buy', kind: 'shopping', name: 'To buy', openCount: 0 }], me: 'ada', settings: { showDaysBefore: 7 }, canWrite }
          : operation === 'drive/get-source'
            ? { source: null }
            : [];
    return r.fulfill({ json: { answers: reads.map(({ id, operation }) => ({ id, result: answer(operation) })) } }).catch(() => {});
  });
  return state;
}
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true });
const field = (page: Page, name: string) => page.getByRole('textbox', { name, exact: true });
const names = (page: Page) => page.locator('.projects .open-project .name');
const tags = (page: Page) => page.locator('.projects .space-tag').filter({ visible: true });
/** Read from top to bottom. The table's own order in the document is the one the cells came in. */
const expectInOrder = (cells: Locator, texts: string[]) =>
  expect
    .poll(() =>
      cells.evaluateAll((all) =>
        all
          .map((el) => ({ top: el.getBoundingClientRect().top, text: el.textContent!.trim() }))
          .sort((a, b) => a.top - b.top)
          .map((c) => c.text),
      ),
    )
    .toEqual(texts);
const row = (page: Page, name: string) => page.getByRole('button', { name: new RegExp(name) });
const ORDER = ['Autumn exhibition', '🌱 Vegetable beds', '🎨 Repaint the hall', 'New website', 'Attic insulation'];
async function show(page: Page, group: string) {
  await v2Menu(page);
  await button(page, group).click();
  if (page.viewportSize()!.width <= 940) await page.keyboard.press('Escape');
}

const shots = process.env.PROJECTS_SHOTS;
for (const mode of ['light', 'dark'])
  test(`screenshots, ${mode}`, async ({ page }, info) => {
    test.skip(!shots, 'Set PROJECTS_SHOTS to a folder to take them.');
    await page.addInitScript((mode) => localStorage.setItem('canopy.v2.appearance', JSON.stringify({ theme: 'canopy', mode })), mode);
    await mock(page);
    const shot = (name: string) =>
      page.screenshot({ path: `${shots}/${name}-${info.project.name}-${mode}.png`, animations: 'disabled', scale: 'css' });
    await page.goto('/v2/tasks/projects');
    await expect(page.getByText(/Autumn exhibition/)).toBeVisible();
    await shot('list');
    await page.getByRole('button', { name: 'New project' }).first().click();
    await expect(field(page, 'Name')).toBeVisible();
    await shot('new');
  });

test('one list over every space, in one order, each row with its space', async ({ page }, info) => {
  await mock(page);
  await page.goto('/v2/tasks/projects');
  await expectInOrder(names(page), ORDER);
  // A space is a tag on its rows, not a heading, and one without projects takes no room.
  await expect(page.getByRole('heading', { name: 'Home' })).toHaveCount(0);
  await expect(page.locator('.projects')).not.toContainText('Garden club');
  await expectInOrder(tags(page), ['Studio', 'Home', 'Home', 'Studio', 'Home']);
  const colours = await tags(page).evaluateAll((all) => all.map((t) => t.textContent + ' ' + getComputedStyle(t).backgroundColor));
  // One colour per space, and not the same one.
  expect(new Set(colours).size).toBe(2);
  expect(new Set(colours.map((c) => c.split(' rgb').pop())).size).toBe(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (info.project.name === 'mobile') {
    await expect(row(page, 'Vegetable beds')).toContainText('In progress · 5 open · 2 to buy · 12 Sept');
    return;
  }
  const beds = page.locator('.projects').getByRole('row', { name: /Vegetable beds/ });
  await expect(beds.getByRole('cell')).toHaveText(['', 'In progress', '5', '2', '12 Sept', '']);
});

test('opens the right project when two spaces use the same ID, and goes back to the whole list', async ({ page }) => {
  await mock(page);
  await page.goto('/v2/tasks/projects');
  await row(page, 'Autumn exhibition').click();
  await expect(page).toHaveURL(/projects\?space=studio&id=p1$/);
  await expect(page.getByText('From first prints to opening day')).toBeVisible();
  await expect(button(page, 'Timeline')).toBeVisible();
  await expect(button(page, 'Edit project')).toHaveCount(1);
  await button(page, '← All projects').click();
  await expectInOrder(names(page), ORDER);
  await row(page, 'Repaint the hall').press('Enter');
  await expect(page).toHaveURL(/projects\?space=home&id=p1$/);
});

test('the sidebar and ?space= narrow the list, and an empty result says why', async ({ page }) => {
  const state = await mock(page);
  await page.goto('/v2/tasks/projects');
  await expect(names(page)).toHaveCount(5);
  await show(page, 'Personal');
  await expectInOrder(names(page), ['🌱 Vegetable beds', '🎨 Repaint the hall', 'Attic insulation']);
  state.projects.home = [];
  await page.goto('/v2/tasks/projects');
  await expect(names(page)).toHaveCount(2);
  await show(page, 'Personal');
  await expect(page.getByText('No projects in your Personal spaces. Choose All in the sidebar to see every space.')).toBeVisible();
  await page.goto('/v2/tasks/projects?space=studio');
  await expectInOrder(names(page), ['Autumn exhibition', 'New website']);
  await page.goto('/v2/tasks/projects?space=club');
  await expect(page.getByText('No projects in Garden club yet.')).toBeVisible();
  state.projects.studio = [];
  await page.goto('/v2/tasks/projects');
  await expect(page.getByText('No projects yet.')).toBeVisible();
});

test('a slow or failing space keeps the others on screen and is named', async ({ page }) => {
  const state = await mock(page);
  state.projects.studio = [];
  state.held = (slug, operation) => slug === 'home' && operation === 'drive/list-projects';
  await page.goto('/v2/tasks/projects');
  await expect(page.locator('.projects .loading[data-shown] wa-skeleton').first()).toBeVisible();
  // Two spaces have answered with nothing; the third may still have some.
  await expect(page.getByText(/^No projects/)).toHaveCount(0);
  state.held = () => false;
  await expect(names(page)).toHaveCount(3);

  state.projects = world();
  state.held = (slug, operation) => slug === 'home' && operation === 'drive/list-projects';
  await page.goto('/v2/tasks/projects');
  await expectInOrder(names(page), ['Autumn exhibition', 'New website']);
  await expect(page.locator('.projects .loading')).toContainText('Still loading Home');
  state.held = () => false;
  await expectInOrder(names(page), ORDER);

  state.failing = (slug, operation) => slug === 'studio' && operation === 'drive/list-projects';
  await page.goto('/v2/tasks/projects');
  await expectInOrder(names(page), ['🌱 Vegetable beds', '🎨 Repaint the hall', 'Attic insulation']);
  await expect(page.getByText(/Studio · Projects · Could not refresh/)).toBeVisible();
  state.failing = () => false;
  await button(page, 'Refresh').first().click();
  await expectInOrder(names(page), ORDER);

  // A failed space may hold projects, so an otherwise empty list does not claim there are none.
  state.projects = { home: [], studio: [], club: [] };
  state.failing = (slug, operation) => slug === 'studio' && operation === 'drive/list-projects';
  await page.goto('/v2/tasks/projects');
  await expect(page.getByText(/Studio · Projects · Could not refresh/)).toBeVisible();
  await expect(page.getByText(/^No projects/)).toHaveCount(0);
});

test('a new project asks for a space the person may write in, and remembers it', async ({ page }) => {
  const state = await mock(page);
  state.readOnly = ['club'];
  await page.goto('/v2/tasks/projects');
  await expect(names(page)).toHaveCount(5);
  await expect(button(page, 'New project')).toHaveCount(1);
  await button(page, 'New project').click();
  await field(page, 'Name').fill('Print fair');
  // No space is guessed the first time.
  await expect(button(page, 'Save project')).toBeDisabled();
  const space = page.getByRole('combobox', { name: 'Space' });
  await space.click();
  await expect(page.getByRole('option')).toHaveText(['Home', 'Studio']);
  await page.getByRole('option', { name: 'Studio' }).click();
  await button(page, 'Save project').click();
  await expect(row(page, 'Print fair')).toBeVisible();
  expect(state.writes).toMatchObject([{ slug: 'studio', method: 'POST', body: { name: 'Print fair', status: 'planned' } }]);

  await page.reload();
  await button(page, 'New project').click();
  await expect(page.getByRole('combobox', { name: 'Space' })).toHaveValue('Studio');
  await field(page, 'Name').fill('Frame shop visit');
  await button(page, 'Save project').click();
  await expect(row(page, 'Frame shop visit')).toBeVisible();
  expect(state.writes[1]!.slug).toBe('studio');
});

test('nobody is offered a new project where they may only read', async ({ page }) => {
  const state = await mock(page);
  state.readOnly = ['home', 'studio', 'club'];
  await page.goto('/v2/tasks/projects');
  await expectInOrder(names(page), ORDER);
  await expect(button(page, 'New project')).toHaveCount(0);
});

test('a column header sorts across spaces', async ({ page }, info) => {
  test.skip(info.project.name === 'mobile', 'A phone has one column, without sorting.');
  await mock(page);
  await page.goto('/v2/tasks/projects');
  await expectInOrder(names(page), ORDER);
  const table = page.locator('.projects sub-entity-table');
  await table.getByRole('button', { name: 'Target' }).click();
  // Those without a date come last.
  await expectInOrder(names(page), ['Attic insulation', '🌱 Vegetable beds', 'Autumn exhibition', '🎨 Repaint the hall', 'New website']);
});
