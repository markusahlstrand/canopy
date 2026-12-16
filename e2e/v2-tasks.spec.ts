import { test, expect, type Page } from '@playwright/test';
import { signIn } from './support';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const field = (page: Page, name: string) => page.getByRole('textbox', { name, exact: true });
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
  await page.goto('/v2/tasks/stores');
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
  await button(page, 'Add item').click();
  await expect(page.getByRole('button', { name: new RegExp(item) })).toBeVisible();
  await button(page, 'Shopping').click();
  await expect(page.getByRole('button', { name: new RegExp(item) })).toBeVisible();
  await button(page, 'Stores').click();
  await page.getByRole('button', { name: new RegExp(name) }).click();
  const check = page.getByRole('checkbox', { name: 'Complete ' + item });
  await expect(check).toBeVisible();
  await check.press('Space');
  await expect(check).toHaveCount(0);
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
  await page.goto('/v2/tasks/projects');
  await button(page, 'New project').click();
  await field(page, 'Name').fill(name);
  await field(page, 'Start date').fill('2026-06-01');
  await field(page, 'Target date').fill('2026-06-30');
  await button(page, 'Save project').click();
  await page.getByRole('button', { name: new RegExp(name) }).click();
  await field(page, 'Task title').fill(task);
  await field(page, 'Due').fill('2026-06-16');
  await page.getByRole('checkbox', { name: 'Milestone' }).press('Space');
  await button(page, 'Add task').click();
  const row = page.getByRole('button', { name: new RegExp(task) });
  await row.press('Enter');
  await button(page, 'Task log and documents').click();
  await field(page, 'New note').fill(info.project.name + ' Check the planting depth');
  await button(page, 'Task log and documents').click();
  await button(page, 'Task log and documents (draft)').click();
  await expect(field(page, 'New note')).toHaveValue(info.project.name + ' Check the planting depth');
  await button(page, 'Post note').click();
  await expect(page.getByText(info.project.name + ' Check the planting depth', { exact: true })).toBeVisible();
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
  }));
  await page.route('**/api/flow-deliveries?*', (r) => r.fulfill({ json: { deliveries } }));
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
  await page.goto('/v2');
  await button(page, 'Personal').click();
  await button(page, 'Approve all (2)').press('Enter');
  await expect(page.getByRole('dialog')).not.toContainText('Workshop');
  await button(page, 'Approve all').click();
  await expect(page.getByRole('alert')).toHaveText('Delivery refused');
  await shot(page, info.project.name, 'approvals');
  await button(page, 'Approve').click();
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
      stores: [],
      steps: [],
      settings: { showDaysBefore: 7 },
      projects: [
        {
          id: 'p',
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
          .reads.map(({ id }: { id: string }) => ({ id, result })),
      },
    });
  });
  await page.goto('/v2/tasks/lists');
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
  await button(page, 'Board').click();
  await expect(page.getByText('Review prints', { exact: true })).toBeVisible();
  await shot(page, info.project.name, 'board');
  const card = page.locator('sub-kanban li').filter({ hasText: 'Review prints' });
  await card.press('Enter');
  await expect(page.getByRole('dialog')).toHaveAccessibleName('Review prints');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await button(page, 'Shopping').click();
  await expect(page.getByRole('button', { name: /Watercolour paper/ })).toBeVisible();
  await shot(page, info.project.name, 'shopping');
  await button(page, 'Projects').click();
  await page.getByRole('button', { name: /June exhibition/ }).click();
  await button(page, 'Timeline').click();
  await expect(page.getByText('◆ Send final artwork')).toBeVisible();
  await shot(page, info.project.name, 'timeline');
});

test('keyboard board moves persist and a timed quick add goes to Calendar', async ({ page }, info) => {
  await signIn(page);
  await page.clock.setFixedTime(new Date(2026, 5, 16, 9));
  await page.goto('/v2/tasks');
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
  await button(page, 'Task details').click();
  await expect(page.getByRole('dialog').locator('wa-option[value=in-process]')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await button(page, 'Close').click();
  await button(page, 'Overview').click();
  const title = info.project.name + ' Morning class';
  await input.fill(title + ' tomorrow at 09:00');
  await button(page, 'Add to calendar').click();
  await expect(page.getByText(/Saving to/)).toHaveCount(0);
  await page.goto('/v2/calendar/day/2026-06-17');
  await expect(page.getByRole('button', { name: new RegExp(title) })).toBeVisible();
});
