import { test, expect, type Locator, type Page } from '@playwright/test';
import { signIn, v2Menu } from './support';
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
    project('p1', 'Repaint the hall', 'planned', { emoji: '🎨', openTasks: 3, toBuy: 4, labels: ['house', 'paint'] }),
    project('p2', 'Vegetable beds', 'active', { emoji: '🌱', openTasks: 5, toBuy: 2, targetDate: '2026-09-12', labels: ['garden', 'house'], description: 'Three raised beds behind the shed' }),
    project('p3', 'Attic insulation', 'done', { targetDate: '2026-04-30', labels: ['House'] }),
  ],
  studio: [
    project('p1', 'Autumn exhibition', 'active', { openTasks: 8, toBuy: 1, targetDate: '2026-10-02', labels: ['print', 'garden'], description: 'From first prints to opening day' }),
    // As an older copy has it, from before projects had labels.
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
    await page.keyboard.press('Escape');
    await page.goto('/v2/tasks/projects?label=garden');
    await expect(names(page)).toHaveCount(2);
    await shot('filtered');
    await row(page, 'Vegetable beds').click();
    await expect(button(page, 'Edit project')).toBeVisible();
    await shot('project');
    await button(page, 'Edit project').click();
    await field(page, 'Labels').fill('p');
    await expect(button(page, 'Add label paint')).toBeVisible();
    await shot('edit');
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

const filter = (page: Page) => page.getByRole('group', { name: 'Filter by label' });
test('a label gathers projects across spaces, whatever its case, and stays in the address', async ({ page }) => {
  await mock(page);
  await page.goto('/v2/tasks/projects');
  await expectInOrder(names(page), ORDER);
  await expect(filter(page).getByRole('button')).toHaveText(['house 3', 'garden 2', 'paint 1', 'print 1']);
  await filter(page).getByRole('button', { name: /^garden/ }).click();
  await expect(page).toHaveURL(/projects\?label=garden$/);
  await expectInOrder(names(page), ['Autumn exhibition', '🌱 Vegetable beds']);
  await page.reload();
  await expectInOrder(names(page), ['Autumn exhibition', '🌱 Vegetable beds']);
  await expect(filter(page).getByRole('button', { name: /^garden/ })).toHaveAttribute('aria-pressed', 'true');

  // A label on a row filters too, and does not open the project.
  await button(page, 'Show all projects').click();
  await expect(page).toHaveURL(/projects$/);
  await button(page, 'Projects labelled House').click();
  await expect(page).toHaveURL(/projects\?label=House$/);
  await expectInOrder(names(page), ['🌱 Vegetable beds', '🎨 Repaint the hall', 'Attic insulation']);

  // Into a project and back finds the same list, by the button and by the browser.
  await row(page, 'Repaint the hall').click();
  await expect(page).toHaveURL(/space=home&id=p1&label=House$/);
  await page.goBack();
  await expectInOrder(names(page), ['🌱 Vegetable beds', '🎨 Repaint the hall', 'Attic insulation']);
  await row(page, 'Repaint the hall').click();
  await button(page, '← All projects').click();
  await expect(page).toHaveURL(/projects\?label=House$/);

  // The same label again lets go of it.
  await filter(page).getByRole('button', { name: /^house/ }).click();
  await expect(names(page)).toHaveCount(5);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('a label with the sidebar or ?space= that leaves nothing says so and shows the way back', async ({ page }) => {
  await mock(page);
  await page.goto('/v2/tasks/projects?label=print');
  await expect(names(page)).toHaveCount(1);
  await show(page, 'Personal');
  await expect(page.getByText('No project here has the label “print”.')).toBeVisible();
  await button(page, 'Show all projects').click();
  await expect(names(page)).toHaveCount(3);
  await page.goto('/v2/tasks/projects?space=studio&label=garden');
  await expectInOrder(names(page), ['Autumn exhibition']);
  await button(page, 'Show all projects').click();
  await expect(page).toHaveURL(/projects\?space=studio$/);
  await expect(names(page)).toHaveCount(2);
});

test('labels are typed or picked from those of every space, and saved with the project', async ({ page }) => {
  const state = await mock(page);
  // Suggestions come from spaces the sidebar hides as well.
  await page.goto('/v2/tasks/projects');
  await show(page, 'Personal');
  await row(page, 'Attic insulation').click();
  await button(page, 'Edit project').click();
  const offered = page.getByRole('group', { name: 'Labels in use' }).getByRole('button');
  await expect(offered).toHaveText(['+ garden', '+ paint', '+ print']);
  await field(page, 'Labels').fill('pri');
  await expect(offered).toHaveText(['+ print']);
  await offered.click();
  await field(page, 'Labels').fill('HOUSE');
  await field(page, 'Labels').press('Enter');
  await button(page, 'Remove label print').click();
  // What is still in the field is saved too, and a comma separates.
  await field(page, 'Labels').fill('warm, before winter');
  await button(page, 'Save project').click();
  await expect(page.getByRole('button', { name: 'Projects labelled warm' })).toBeVisible();
  expect(state.writes).toMatchObject([{ slug: 'home', method: 'PATCH', path: '/api/projects/p3', body: { revision: 1, labels: ['House', 'warm', 'before winter'] } }]);

  await button(page, 'Edit project').click();
  await field(page, 'Labels').fill(Array.from({ length: 18 }, (_, i) => 'l' + i).join(','));
  await expect(page.getByText('Use at most 20 labels, each at most 100 characters.')).toBeVisible();
  await expect(button(page, 'Save project')).toBeDisabled();
});

test('labels on a real space survive a reload and an edit that does not name them', async ({ page }, info) => {
  await signIn(page);
  const name = info.project.name + ' Summer house';
  const label = info.project.name + ' cabin';
  await page.goto('/v2/tasks/projects');
  await button(page, 'New project').click();
  await field(page, 'Name').fill(name);
  await field(page, 'Labels').fill(label);
  await field(page, 'Labels').press('Enter');
  await button(page, 'Save project').click();
  await page.goto('/v2/tasks/projects?label=' + encodeURIComponent(label.toUpperCase()));
  await expectInOrder(names(page), [name]);

  const { projects } = (await (await page.request.get('/api/projects')).json()) as { projects: Project[] };
  const made = projects.find((p) => p.name === name)!;
  expect(made).toMatchObject({ labels: [label], revision: 1 });
  // What v1 sends: the field that changed, and the revision it read.
  const patch = (data: object) => page.request.patch('/api/projects/' + made.id, { data });
  expect(await (await patch({ revision: 1, description: 'By the lake' })).json()).toMatchObject({ labels: [label], revision: 2 });
  expect((await patch({ revision: 1, labels: [] })).status()).toBe(409);
  await page.reload();
  await row(page, name).click();
  await expect(page.getByText('By the lake')).toBeVisible();
  await expect(button(page, 'Projects labelled ' + label)).toBeVisible();
});
