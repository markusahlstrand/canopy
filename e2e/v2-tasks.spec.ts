import { existsSync } from 'node:fs';
import { test, expect, type Page } from '@playwright/test';
import { showSpaces, signIn, v2Menu } from './support';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const field = (page: Page, name: string) => page.getByRole('textbox', { name, exact: true });
/** The open task, beside the page or, on a phone, over it. */
const panel = (page: Page) => page.getByRole('complementary', { name: 'Task' });
async function closePanel(page: Page) {
  await panel(page).getByRole('button', { name: 'Close' }).click();
  await expect(panel(page)).toHaveCount(0);
}
async function shot(page: Page, project: string, name: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  if (process.env.V2_SHOTS)
    await page.screenshot({
      path: process.env.V2_SHOTS + '/' + project + '-tasks-' + name + '.png',
      fullPage: project === 'desktop',
      animations: 'disabled',
      scale: 'css',
    });
}
test('shopping list and store share real items', async ({ page }, info) => {
  await signIn(page);
  const name = info.project.name + ' Market';
  const list = info.project.name + ' Pantry';
  const item = info.project.name + ' bananas';
  await page.goto('/tasks/stores');
  await button(page, 'New store').press('Enter');
  await field(page, 'Name').fill(name);
  await page.getByRole('checkbox', { name: 'Groceries' }).press('Space');
  await button(page, 'Save store').click();
  await expect(page.getByRole('button', { name: new RegExp(name) })).toBeVisible();
  await button(page, 'Lists').click();
  await button(page, 'New list').click();
  await field(page, 'Name').fill(list);
  await page.getByRole('checkbox', { name: 'Shopping list' }).press('Space');
  await button(page, 'Save list').click();
  await page.getByRole('button', { name: new RegExp(list) }).click();
  await field(page, 'Shopping item').fill(item);
  await page.getByRole('combobox', { name: 'Store type' }).click();
  await page.getByRole('option', { name: 'Groceries', exact: true }).click();
  await button(page, 'Board').click();
  await expect(field(page, 'Task title')).toHaveValue('');
  await page.goBack();
  await expect(field(page, 'Shopping item')).toHaveValue(item);
  await expect(page.getByRole('combobox', { name: 'Store type' })).toHaveValue('Groceries');
  const purchase = page.waitForRequest((r) => r.url().endsWith('/api/tasks') && r.method() === 'POST');
  await button(page, 'Add item').click();
  expect((await purchase).postDataJSON().storeType).toBe('groceries');
  await expect(page.getByRole('button', { name: new RegExp(item) })).toBeVisible();
  await button(page, 'Shopping').click();
  await expect(page.getByRole('button', { name: new RegExp(item) })).toBeVisible();
  await page.getByRole('button', { name: new RegExp(item) }).click();
  await expect(field(page, 'Title')).toHaveValue(item);
  await expect(field(page, 'Comment')).toBeVisible();
  // Something to buy has no subtasks.
  await expect(field(page, 'New subtask')).toHaveCount(0);
  await closePanel(page);
  await button(page, 'Stores').click();
  await page.getByRole('button', { name: new RegExp(name) }).click();
  const check = page.getByRole('checkbox', { name: 'Complete ' + item });
  await expect(check).toBeVisible();
  await check.press('Space');
  await expect(check).toHaveCount(0);
  await expect(button(page, 'Undo')).toBeVisible();
  await v2Menu(page);
  await page.getByRole('link', { name: 'Inbox' }).click();
  await page.route('**/api/reads', (r) =>
    r
      .request()
      .postDataJSON()
      .reads.some((read: { operation: string }) => read.operation === 'drive/list-tasks')
      ? r.fulfill({ status: 503, json: {} })
      : r.continue(),
  );
  await page.goBack();
  await expect(page.getByText(/Tasks · Could not refresh/)).toBeVisible();
  await page.unroute('**/api/reads');
  await page.getByText('Refresh', { exact: true }).first().click();
  await expect(page.getByText(/Tasks · Could not refresh/)).toHaveCount(0);
  await button(page, 'Undo').click();
  await check.press('Space');
  await expect(check).toHaveCount(0);
  await page.reload();
  await expect(page.getByText('Nothing to buy here.')).toBeVisible();
});
test('a project milestone and its note survive reload', async ({ page }, info) => {
  await signIn(page);
  const name = info.project.name + ' Terrace';
  const task = info.project.name + ' Plant lavender';
  await page.goto('/tasks/projects');
  await button(page, 'New project').click();
  await field(page, 'Name').fill(name);
  await field(page, 'Start date').fill('2026-06-01');
  await field(page, 'Target date').fill('2026-06-30');
  await button(page, 'Save project').click();
  await page.getByRole('button', { name: new RegExp(name) }).click();
  await field(page, 'Task title').fill(task);
  await field(page, 'Due').fill('2026-06-16');
  await page.getByRole('checkbox', { name: 'Milestone' }).press('Space');
  await button(page, 'Board').click();
  await expect(field(page, 'Task title')).toHaveValue('');
  await page.goBack();
  await expect(field(page, 'Task title')).toHaveValue(task);
  await expect(field(page, 'Due')).toHaveValue('2026-06-16');
  await expect(page.getByRole('checkbox', { name: 'Milestone' })).toBeChecked();
  await button(page, 'Add task').click();
  const row = page.getByRole('button', { name: new RegExp(task) });
  await row.press('Enter');
  await field(page, 'Comment').fill(info.project.name + ' Check the planting depth');
  await button(page, 'Post comment').click();
  await expect(panel(page).getByText(info.project.name + ' Check the planting depth', { exact: true })).toBeVisible();
  await expect(panel(page).getByText('Saving…')).toHaveCount(0);
  await closePanel(page);
  await page.reload();
  await button(page, 'Timeline').click();
  await expect(page.getByText('◆ ' + task, { exact: true })).toBeVisible();
  await button(page, 'Log').click();
  await expect(page.getByText(info.project.name + ' Check the planting depth', { exact: true })).toBeVisible();
});
test('My Day approves only displayed proposals and retains individual refusals', async ({ page }, info) => {
  const sites = [
    { slug: 'home', name: 'Home', icon: 'home' },
    { slug: 'studio', name: 'Studio' },
  ];
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: sites }));
  await page.route('**/api/reads', (r) =>
    r.fulfill({
      json: {
        answers: r
          .request()
          .postDataJSON()
          .reads.map(({ id }: { id: string }) => ({
            id,
            result: { settings: {}, tasks: [], steps: [], events: [], canWrite: true },
          })),
      },
    }),
  );
  const deliveries = ['Garden plans.pdf', 'Library receipt.pdf', 'Workshop.pdf'].map((fileName, i) => ({
    fileName,
    space: i === 2 ? 'studio' : 'home',
    flowId: 'flow',
    fileId: String(i),
    versionId: 'v1',
    flowName: 'File documents',
    folderPath: 'Receipts',
    detail: { path: ['start', 'wait', 'file'] },
    createdAt: '2026-06-16T10:00:00Z',
    updatedAt: '2026-06-16T10:00:00Z',
  }));
  await page.route('**/api/flow-deliveries?*', (r) => r.fulfill({ json: { deliveries } }));
  await page.route('**/api/flows', (r) =>
    r.fulfill({
      json: {
        spaces: sites,
        flows: [
          {
            id: 'flow',
            spaces: sites.map((site) => ({ ...site, watch: true })),
            graph: {
              nodes: [
                { id: 'start', type: 'trigger' },
                { id: 'wait', type: 'approval' },
                { id: 'file', type: 'label', value: 'Reviewed' },
              ],
              edges: [
                { from: 'start', to: 'wait', branch: 'next' },
                { from: 'wait', to: 'file', branch: 'next' },
              ],
            },
          },
        ],
      },
    }),
  );
  await page.route('**/api/files/*/details', (r) => r.fulfill({ json: { canWrite: true, labels: [] } }));
  await page.route(/\/api\/files\/\d$/, (r) =>
    r.fulfill({
      json: {
        canWrite: true,
        file: {
          state: 'live',
          name: deliveries.find((d) => r.request().url().endsWith(d.fileId))?.fileName,
          current_version_id: 'v1',
        },
      },
    }),
  );
  const batches: string[][] = [];
  await page.route('**/api/flow-deliveries/decide', (r) => {
    const items = r.request().postDataJSON().items as { fileId: string }[];
    batches.push(items.map((i) => i.fileId));
    return r.fulfill({
      json: {
        results: items.map((i) =>
          i.fileId === '1' && batches.length === 1
            ? { ok: false, status: 403, error: 'Delivery refused' }
            : { ok: true },
        ),
      },
    });
  });
  await page.goto('/');
  await showSpaces(page, 'Personal');
  if (!existsSync('apps/drive-vertical/app/src/v2/inbox/decisions.tsx')) {
    await expect(page.getByRole('link', { name: 'Review', exact: true })).toHaveCount(2);
    return;
  }
  await expect(button(page, 'Approve all (2)')).toBeEnabled();
  await button(page, 'Approve all (2)').press('Enter');
  await expect(page.getByRole('dialog')).not.toContainText('Workshop');
  await button(page, 'Approve 2').click();
  await expect(page.getByRole('alert')).toContainText('Delivery refused');
  await shot(page, info.project.name, 'approvals');
  await button(page, 'Approve').click();
  await button(page, 'Approve 1').click();
  await expect(page.getByText('Approved 1 of 1.')).toBeVisible();
  expect(batches).toEqual([['0', '1'], ['1']]);
});

test('two spaces, refused list correction, timeline, board and shopping', async ({ page }, info) => {
  await page.clock.setFixedTime(new Date(2026, 5, 16, 9));
  const sites = [
    { slug: 'home', name: 'Home', icon: 'home' },
    { slug: 'studio', name: 'Studio' },
  ];
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: sites }));
  let added = false;
  const keys: string[] = [];
  await page.route('**/api/task-lists', (r) => {
    keys.push(r.request().headers()['idempotency-key']!);
    added = keys.length > 1;
    return r.fulfill({
      status: added ? 200 : 422,
      json: added ? { name: 'Sketches' } : { detail: 'This list name is already in use.' },
    });
  });
  await page.route('**/api/reads', (r) => {
    const home = r.request().headers()['x-site'] === 'home';
    const list = { id: 'a', kind: 'shopping', name: home ? 'Pantry' : 'Supplies', openCount: 2 };
    const tasks = (
      home
        ? ['Plan the terrace', 'Choose herbs', 'Plant rosemary']
        : ['Pick up samples', 'Review prints', 'Send final artwork']
    ).map((title, i) => ({
      id: String(i),
      title,
      notes: '',
      due: '2026-06-' + [12, 18, 24][i],
      status: ['completed', 'in-process', 'needs-action'][i],
      milestone: i === 2,
      projectId: 'p',
      listId: null,
      parentId: null,
      revision: 1,
    }));
    const items = (home ? ['Lemons', 'Olive oil'] : ['Watercolour paper', 'Pencils']).map((title, i) => ({
      ...tasks[i],
      status: 'needs-action',
      listId: 'a',
      title,
      storeType: home ? 'groceries' : 'other',
    }));
    const result = {
      canWrite: true,
      me: 'ada',
      lists: [list, ...(added && home ? [{ ...list, id: 'b', kind: 'tasks', name: 'Sketches' }] : [])],
      tasks,
      items,
      suggestions: [],
      known: [],
      stores: [],
      steps: [],
      settings: { showDaysBefore: 7 },
      projects: [
        {
          id: 'p',
          listId: 'a',
          name: home ? 'Terrace garden' : 'June exhibition',
          description: 'From first plans to opening day',
          status: 'active',
          startDate: '2026-06-01',
          targetDate: '2026-06-30',
          openTasks: 2,
          doneTasks: 1,
          toBuy: 2,
        },
      ],
    };
    return r.fulfill({
      json: {
        answers: r
          .request()
          .postDataJSON()
          .reads.map(({ id, operation, input }: { id: string; operation: string; input?: { taskId?: string } }) => ({
            id,
            result:
              operation === 'drive/get-task'
                ? { task: { ...tasks.find((t) => t.id === input?.taskId), createdAt: '2026-06-01T08:00:00Z', createdBy: 'ada' }, steps: [], links: [], activity: [], hasMoreActivity: false, activityCursor: null }
                : result,
          })),
      },
    });
  });
  await page.goto('/tasks/lists');
  await button(page, 'New list').first().click();
  await field(page, 'Name').fill('Plans');
  await button(page, 'Save list').click();
  await expect(page.getByRole('alert')).toContainText('already in use');
  await expect(button(page, 'Retry')).toHaveCount(0);
  await button(page, 'Edit').click();
  await expect(field(page, 'Name')).toHaveValue('Plans');
  await field(page, 'Name').fill('Sketches');
  await button(page, 'Save list').click();
  await expect(page.getByRole('button', { name: /Sketches/ })).toBeVisible();
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).not.toBe(keys[0]);
  await page.getByRole('button', { name: /Sketches/ }).click();
  await field(page, 'Task title').fill('Keep in list');
  await field(page, 'Due').fill('2026-06-24');
  await button(page, 'Board').click();
  await page.goBack();
  await expect(field(page, 'Task title')).toHaveValue('Keep in list');
  await expect(field(page, 'Due')).toHaveValue('2026-06-24');
  await button(page, 'Board').click();
  await expect(page.getByText('Review prints', { exact: true })).toBeVisible();
  await shot(page, info.project.name, 'board');
  const card = page.locator('sub-kanban li').filter({ hasText: 'Review prints' });
  await card.press('Enter');
  await expect(field(page, 'Title')).toHaveValue('Review prints');
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);

  await button(page, 'Shopping').click();
  await expect(page.getByRole('button', { name: /Watercolour paper/ })).toBeVisible();
  await shot(page, info.project.name, 'shopping');
  await button(page, 'Projects').click();
  await page.getByRole('button', { name: /June exhibition/ }).click();
  await button(page, 'Timeline').click();
  await expect(page.getByText('◆ Send final artwork')).toBeVisible();
  const projectView = page.getByRole('group', { name: 'Project view' });
  await expect(projectView).toHaveCSS('display', 'flex');
  await expect(projectView).toHaveCSS('margin-bottom', '15px');
  await expect(projectView.locator('wa-button[aria-pressed="true"]')).toHaveText('Timeline');
  await shot(page, info.project.name, 'timeline');
  await button(page, 'Buy').click();
  // An empty list says so once, in Canopy's words, not also in the table's.
  await expect(page.getByText('Nothing left to do.')).toBeVisible();
  await expect(page.getByText('Nothing here.')).toHaveCount(0);
  await field(page, 'Shopping item').fill('Drawing board');
  await page.getByRole('combobox', { name: 'Store type' }).click();
  await page.getByRole('option', { name: 'Groceries', exact: true }).click();
  await button(page, 'Timeline').click();
  await button(page, 'Buy').click();
  await expect(field(page, 'Shopping item')).toHaveValue('Drawing board');
  await expect(page.getByRole('combobox', { name: 'Store type' })).toHaveValue('Groceries');
});

test('keyboard board moves persist and a timed quick add goes to Calendar', async ({ page }, info) => {
  await signIn(page);
  await page.clock.setFixedTime(new Date(2026, 5, 16, 9));
  await page.goto('/tasks');
  const task = info.project.name + ' Send samples';
  const input = field(page, 'New task');
  await input.fill(task + ' tomorrow');
  await input.press('Enter');
  await expect(page.getByRole('button', { name: new RegExp(task) })).toBeEnabled();
  await button(page, 'Board').click();
  const card = page.locator('sub-kanban li').filter({ hasText: task });
  await card.press('Space');
  await card.press('ArrowRight');
  const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/api/tasks/'));
  await card.press('Enter');
  expect(await (await saved).json()).toMatchObject({ status: 'in-process' });
  await page.reload();
  await card.press('Enter');
  await expect(panel(page).locator('wa-option[value=in-process]')).toHaveAttribute('aria-selected', 'true');
  await closePanel(page);
  await button(page, 'Overview').click();
  const title = info.project.name + ' Morning class';
  await input.fill(title + ' tomorrow at 09:00');
  await button(page, 'Add to calendar').click();
  await expect(page.getByText(/Saving to/)).toHaveCount(0);
  await page.goto('/calendar/day/2026-06-17');
  await expect(page.getByRole('button', { name: new RegExp(title) })).toBeVisible();
});

test('corrections preserve Board dates and parse quick-add tokens again', async ({ page }, info) => {
  await signIn(page);
  await page.clock.setFixedTime(new Date(2026, 5, 16, 12));
  await page.goto('/tasks/lists');
  const name = info.project.name + ' Errands';
  await button(page, 'New list').click();
  await field(page, 'Name').fill(name);
  await button(page, 'Save list').click();
  await expect(page.getByRole('button', { name: new RegExp(name) })).toBeVisible();
  const writes: { title: string; due: string; listId?: string }[] = [];
  await page.route('**/api/tasks', (r) => {
    const draft = r.request().postDataJSON();
    writes.push(draft);
    return writes.length % 2 ? r.fulfill({ status: 422, json: { detail: 'Shorten the title.' } }) : r.continue();
  });
  await button(page, 'Board').click();
  await field(page, 'Task title').fill('x'.repeat(501));
  await field(page, 'Due').fill('2026-06-25');
  await button(page, 'Add task').click();
  await field(page, 'Correct task').fill('Renew ticket');
  await button(page, 'Save correction').click();
  await expect(page.getByText(/Saving to/)).toHaveCount(0);
  expect(writes[1]).toMatchObject({ title: 'Renew ticket', due: '2026-06-25' });
  await button(page, 'Overview').click();
  await field(page, 'New task').fill('Return package #' + name + ' tomorrow');
  await field(page, 'New task').press('Enter');
  await field(page, 'Correct task').fill('Return parcel #' + name + ' today');
  await button(page, 'Save correction').click();
  await expect(page.getByText(/Saving to/)).toHaveCount(0);
  expect(writes[2]?.listId).toBeTruthy();
  expect(writes[3]).toMatchObject({ title: 'Return parcel', due: '2026-06-16', listId: writes[2]?.listId });
});

test('removing and ordering subtasks wait for the real id', async ({ page }, info) => {
  await signIn(page);
  await page.goto('/tasks');
  const name = info.project.name + ' Pack for the hike';
  const input = field(page, 'New task');
  await input.fill(name);
  await input.press('Enter');
  await page.getByRole('button', { name: new RegExp(name) }).click();
  const step = field(page, 'New subtask');
  const ids: string[] = [];
  async function add(title: string) {
    const response = page.waitForResponse((r) => r.url().endsWith('/api/tasks') && r.request().method() === 'POST');
    await step.fill(title);
    await step.press('Enter');
    ids.push((await (await response).json()).id);
    await expect(page.getByText(/Saving to/)).toHaveCount(0);
  }
  await add('Map');
  await add('Compass');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/tasks', async (route) => {
    await gate;
    await route.continue();
  });
  const third = add('Torch');
  const move = (title: string) => button(page, 'Move ' + title);
  const actions = async (title: string) => button(page, 'Actions for ' + title).click();
  const item = (name: string) => page.getByRole('menuitem', { name, exact: true });
  try {
    await expect(move('Torch')).toBeDisabled();
    await expect(move('Map')).toBeDisabled();
    await actions('Torch');
    await expect(item('Remove')).toHaveAttribute('aria-disabled', 'true');
    await expect(item('Move up')).toHaveAttribute('aria-disabled', 'true');
    await page.keyboard.press('Escape');
    await expect(item('Remove')).toHaveCount(0);
  } finally {
    release();
    await third;
  }
  await expect(move('Torch')).toBeEnabled();
  const reordered = page.waitForRequest((r) => r.method() === 'PUT' && r.url().endsWith('/steps'));
  await actions('Torch');
  await item('Move up').click();
  expect((await reordered).postDataJSON().order).toEqual([ids[0], ids[2], ids[1]]);
  await expect(page.getByText(/Saving to/)).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

for (const lookup of ['stores', 'projects']) {
  test('shopping waits for ' + lookup + ' and recovers after a lookup failure', async ({ page }) => {
    await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
    await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'home', name: 'Home' }] }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let failed = true;
    const result = {
      canWrite: true,
      settings: {},
      lists: [{ kind: 'shopping', name: 'Supplies', id: 'list' }],
      tasks: [],
      steps: [],
      suggestions: [],
      known: [],
      stores: [{ id: 'd', name: 'Depot' }],
      projects: [{ id: 't', name: 'Terrace' }],
    };
    await page.route('**/api/reads', async (route) => {
      const reads = route.request().postDataJSON().reads as { operation: string; id: string }[];
      const op = 'drive/list-' + lookup;
      if (reads.some((r) => r.operation === op)) await gate;
      await route.fulfill({
        json: {
          answers: reads.map(({ operation, id }) =>
            operation === op && failed ? { id, problem: { status: 503 } } : { id, result },
          ),
        },
      });
    });
    const writes: unknown[] = [];
    await page.route('**/api/tasks', (r) => {
      const draft = r.request().postDataJSON();
      writes.push(draft);
      return r.fulfill({ json: { ...draft, id: 'item', revision: 1, status: 'needs-action' } });
    });
    await page.goto('/tasks/lists?space=home&id=list');
    const input = field(page, 'Shopping item');
    const add = button(page, 'Add item');
    await input.fill('1/2 litre paint');
    await expect(add).toBeEnabled();
    const text = 'Paint $Depot /Terrace';
    await input.fill(text);
    await expect(add).toBeDisabled();
    await input.press('Enter');
    await expect(input).toHaveValue(text);
    release();
    await expect(page.getByText(new RegExp(lookup + ' · Could not refresh', 'i'))).toBeVisible();
    await expect(add).toBeDisabled();
    await input.press('Enter');
    await expect(input).toHaveValue(text);
    expect(writes).toEqual([]);
    failed = false;
    await button(page, 'Refresh').click();
    await expect(add).toBeEnabled();
    if (lookup === 'stores') await input.press('Enter');
    else await add.click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject({ title: 'Paint', listId: 'list', projectId: 't', storeId: 'd' });
  });
}

for (const lookup of ['people', 'projects']) {
  test('quick add and rejected corrections guard failed ' + lookup + ' references', async ({ page }) => {
    await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
    await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'home', name: 'Home' }] }));
    let failed = true;
    const result = {
      canWrite: true,
      settings: {},
      lists: [],
      tasks: [],
      steps: [],
      people: [{ principal: 'sam', name: 'Sam' }],
      projects: [{ id: 'p', name: 'Terrace' }],
    };
    await page.route('**/api/reads', (r) => {
      const reads = r.request().postDataJSON().reads as { operation: string; id: string }[];
      return r.fulfill({
        json: {
          answers: reads.map(({ operation, id }) =>
            failed && operation === 'drive/list-' + lookup ? { id, problem: { status: 503 } } : { id, result },
          ),
        },
      });
    });
    const writes: unknown[] = [];
    await page.route('**/api/tasks', (r) => {
      const draft = r.request().postDataJSON();
      writes.push(draft);
      if (writes.length === 1) {
        failed = true;
        return r.fulfill({ status: 422, json: { detail: 'Choose another title.' } });
      }
      return r.fulfill({ json: { ...draft, id: 'task', revision: 1, status: 'needs-action' } });
    });
    await page.goto('/tasks');
    const error = page.getByText(new RegExp(lookup + ' · Could not refresh', 'i'));
    const input = field(page, 'New task');
    const add = button(page, 'Add');
    const refs = ' +Sam /Terrace';
    const literal = 'Read 1/2 of the C++ guide';
    await input.fill('Paint' + refs);
    await expect(error).toBeVisible();
    await expect(add).toBeDisabled();
    await input.press('Enter');
    await expect(input).toHaveValue('Paint' + refs);
    expect(writes).toEqual([]);
    await input.fill(literal);
    await expect(error).toHaveCount(0);
    await expect(add).toBeEnabled();
    await input.fill('Paint' + refs);
    await expect(error).toBeVisible();
    failed = false;
    await button(page, 'Refresh').click();
    await expect(add).toBeEnabled();
    await input.press('Enter');
    const correction = field(page, 'Correct task');
    const save = button(page, 'Save correction');
    await expect(correction).toHaveValue('Paint' + refs);
    await correction.fill('Repaint' + refs);
    await expect(error).toBeVisible();
    await expect(save).toBeDisabled();
    expect(writes).toHaveLength(1);
    await correction.fill(literal);
    await expect(error).toHaveCount(0);
    await expect(save).toBeEnabled();
    await correction.fill('Repaint' + refs);
    await expect(error).toBeVisible();
    failed = false;
    await button(page, 'Refresh').click();
    await save.click();
    await expect(correction).toHaveCount(0);
    await expect.poll(() => writes.length).toBe(2);
    expect(writes[0]).toMatchObject({ title: 'Paint', assignee: 'sam', projectId: 'p' });
    expect(writes[1]).toMatchObject({ title: 'Repaint', assignee: 'sam', projectId: 'p' });
  });
}

test('two board moves use the saved revision before the list refresh arrives', async ({ page }, info) => {
  await signIn(page);
  await page.goto('/tasks/board');
  const title = info.project.name + ' Pack samples';
  const input = field(page, 'Task title');
  await input.fill(title);
  await input.press('Enter');
  const card = page.locator('sub-kanban li').filter({ hasText: title });
  await expect(card).toBeVisible();

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/reads', async (route) => {
    await gate;
    await route.continue();
  });
  async function moveRight() {
    await card.press('Space');
    await card.press('ArrowRight');
    const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/api/tasks/'));
    await card.press('Enter');
    const response = await saved;
    await expect(page.getByText(/Saving to/)).toHaveCount(0);
    return response;
  }
  try {
    const first = await (await moveRight()).json();
    expect(first.status).toBe('in-process');
    const second = await moveRight();
    expect(second.request().postDataJSON()).toMatchObject({ revision: first.revision, status: 'completed' });
    expect(await second.json()).toMatchObject({ status: 'completed' });
  } finally {
    release();
  }
});
