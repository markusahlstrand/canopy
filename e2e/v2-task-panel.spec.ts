/** A task opens beside the page: changed in place, with its subtasks, documents and what was said about it. */
import { expect, test, type Page } from '@playwright/test';
import { signIn, upload } from './support';

const shot = async (page: Page, name: string) => {
  if (!process.env.V2_SHOTS) return;
  await page.mouse.move(0, 0);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.V2_SHOTS}/${name}-${test.info().project.name}.png`, animations: 'disabled', scale: 'css' });
};
const panel = (page: Page) => page.getByRole('complementary', { name: 'Task' });
const row = (page: Page, title: string) => page.locator('.open-task', { hasText: title });
const button = (page: Page, name: string) => panel(page).getByRole('button', { name, exact: true });
const part = (page: Page, name: string) => panel(page).getByRole('region', { name });
/** Every write of a task so far, as it was sent. */
function writes(page: Page) {
  const all: Record<string, unknown>[] = [];
  page.on('request', (r) => {
    if (r.method() === 'PATCH' && r.url().includes('/api/tasks/')) all.push(r.postDataJSON());
  });
  return all;
}
let count = 0;
async function make(page: Page, name: string, more: object = {}) {
  const title = `${name} ${test.info().project.name} ${Date.now()}${count++}`;
  const made = await page.request.post('/api/tasks', { data: { title, ...more } });
  expect(made.ok(), await made.text()).toBe(true);
  return { title, id: ((await made.json()) as { id: string }).id };
}
async function open(page: Page, title: string) {
  await page.goto('/tasks/all');
  await row(page, title).click();
  await expect(panel(page)).toBeVisible();
}
const read = async (page: Page, id: string) => (await (await page.request.get('/api/tasks/' + id)).json()) as { task: { title: string; notes: string; due: string | null; status: string }; steps: { title: string; status: string }[] };

test('is changed in place and saved by itself, and is the same after a reload', async ({ page }) => {
  await signIn(page);
  const { title, id } = await make(page, 'Create the cluster');
  await open(page, title);
  const sent = writes(page);
  await panel(page).getByRole('textbox', { name: 'Title' }).fill(title + ' again');
  await panel(page).getByRole('textbox', { name: 'Title' }).press('Enter');
  await expect(row(page, title + ' again')).toBeVisible();
  // Written on and on while the first save is on its way: nothing of it is lost.
  await panel(page).getByRole('textbox', { name: 'Notes' }).fill('export TOKEN\n./start.sh\n\nThen wait for it.');
  await panel(page).getByRole('textbox', { name: 'Due' }).fill('2026-12-30');
  await expect.poll(async () => (await read(page, id)).task).toMatchObject({ title: title + ' again', notes: 'export TOKEN\n./start.sh\n\nThen wait for it.', due: '2026-12-30' });
  expect(sent.length).toBeLessThanOrEqual(4);
  await page.reload();
  await expect(panel(page).getByRole('textbox', { name: 'Title' })).toHaveValue(title + ' again');
  await expect(panel(page).getByRole('textbox', { name: 'Notes' })).toHaveValue(/Then wait for it/);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('text that is being written is saved when the panel closes', async ({ page }) => {
  await signIn(page);
  const { title, id } = await make(page, 'Water the lemon tree');
  await open(page, title);
  await panel(page).getByRole('textbox', { name: 'Notes' }).fill('Twice a week');
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await expect.poll(async () => (await read(page, id)).task.notes).toBe('Twice a week');
  await expect(row(page, title)).toBeFocused();
});

test('Back and Close leave the page as it was, and another task takes its place', async ({ page }) => {
  await signIn(page);
  const first = await make(page, 'Paint the gate'),
    second = await make(page, 'Oil the hinges');
  await open(page, first.title);
  await expect(page).toHaveURL(new RegExp('t=' + first.id));
  if (page.viewportSize()!.width >= 1100) {
    await expect(row(page, first.title)).toHaveAttribute('aria-current', 'true');
    await row(page, second.title).click();
    await expect(panel(page).getByRole('textbox', { name: 'Title' })).toHaveValue(second.title);
  }
  await page.goBack();
  await expect(panel(page)).toHaveCount(0);
  await row(page, second.title).click();
  await panel(page).getByRole('button', { name: 'Close' }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/tasks\/all$/);
});

test('subtasks are added, ticked off, put in order and opened', async ({ page }) => {
  await signIn(page);
  const { title, id } = await make(page, 'Pack for the hike');
  await open(page, title);
  const add = panel(page).getByRole('textbox', { name: 'New subtask' });
  for (const step of ['Map', 'Compass', 'Torch']) {
    await add.fill(step);
    await add.press('Enter');
  }
  const steps = part(page, 'Subtasks');
  await expect(steps.getByRole('listitem')).toHaveCount(3);
  await expect.poll(async () => (await read(page, id)).steps.length).toBe(3);
  await steps.getByRole('checkbox', { name: 'Complete Map' }).press('Space');
  await expect(steps).toContainText('1 of 3');
  await steps.getByRole('button', { name: 'Move Torch' }).press('ArrowUp');
  await expect.poll(async () => (await read(page, id)).steps.map((s) => s.title)).toEqual(['Map', 'Torch', 'Compass']);
  // By its handle, to the top.
  const grip = steps.getByRole('button', { name: 'Move Compass' });
  await expect(steps.getByRole('listitem').last()).toContainText('Compass');
  await expect(grip).toBeEnabled();
  await grip.scrollIntoViewIfNeeded();
  const from = (await grip.boundingBox())!,
    to = (await steps.getByRole('listitem').first().boundingBox())!;
  await page.mouse.move(from.x + 5, from.y + 10);
  await page.mouse.down();
  await page.mouse.move(from.x + 5, to.y + 20, { steps: 5 });
  await page.mouse.move(from.x + 5, to.y + 4);
  await page.mouse.up();
  await expect.poll(async () => (await read(page, id)).steps.map((s) => s.title)).toEqual(['Compass', 'Map', 'Torch']);
  await steps.getByRole('button', { name: 'Torch', exact: true }).click();
  await expect(panel(page).getByRole('textbox', { name: 'Title' })).toHaveValue('Torch');
  await panel(page).getByRole('button', { name: '← ' + title }).click();
  await expect(panel(page).getByRole('textbox', { name: 'Title' })).toHaveValue(title);
});

test('a document is found, linked and opened in front of the task', async ({ page }) => {
  await signIn(page);
  const file = `Cluster plan ${test.info().project.name} ${Date.now()}.txt`;
  await upload(page, file, 'Three nodes');
  const { title } = await make(page, 'Order the servers');
  await open(page, title);
  await button(page, 'Link a document').click();
  await panel(page).getByRole('searchbox', { name: 'Find a document' }).fill(file.slice(0, 20));
  await button(page, 'Link ' + file).click();
  const linked = part(page, 'Documents').getByRole('link', { name: file });
  await expect(linked).toBeVisible();
  await linked.click();
  const doc = page.getByRole('complementary', { name: 'Document' });
  await expect(doc.getByRole('heading', { name: file })).toBeVisible();
  await doc.getByRole('button', { name: 'Close' }).click();
  await expect(panel(page).getByRole('textbox', { name: 'Title' })).toHaveValue(title);
  await button(page, 'Unlink ' + file).click();
  await expect(part(page, 'Documents')).toContainText('None linked');
});

test('comments and what happened are one timeline', async ({ page }) => {
  await signIn(page);
  const { title } = await make(page, 'Call the plumber');
  await open(page, title);
  const activity = part(page, 'Activity');
  await expect(activity.getByRole('listitem')).toContainText(['You added the task']);
  const comment = panel(page).getByRole('textbox', { name: 'Comment' });
  await comment.fill('He can come on Monday.\nBetween 9 and 11.');
  await button(page, 'Post comment').click();
  await expect(comment).toHaveValue('');
  await expect(activity).toContainText('He can come on Monday.');
  await panel(page).getByRole('textbox', { name: 'Due' }).fill('2026-12-28');
  await expect(activity.getByRole('listitem').last()).toContainText('set it due');
  await comment.fill('Booked');
  await comment.press('Control+Enter');
  await expect(activity.getByRole('listitem').last()).toContainText('Booked');
  await expect(activity).not.toContainText('Saving…');
  await activity.getByRole('button', { name: 'Remove comment' }).last().click();
  await expect(activity).not.toContainText('Booked');
});

test('a change that is refused stays, says why, and goes with the next one', async ({ page }) => {
  await signIn(page);
  const { title, id } = await make(page, 'Renew the ticket');
  await open(page, title);
  let refused = 0;
  await page.route('**/api/tasks/*', (r) => (r.request().method() === 'PATCH' && refused++ === 0 ? r.fulfill({ status: 422, json: { detail: 'Choose another title.' } }) : r.continue()));
  const field = panel(page).getByRole('textbox', { name: 'Title' });
  await field.fill(title + ' now');
  await field.press('Enter');
  await expect(panel(page).getByRole('alert')).toContainText('Not saved. Choose another title.');
  await expect(field).toHaveValue(title + ' now');
  await panel(page).getByRole('textbox', { name: 'Notes' }).fill('By train');
  await expect.poll(async () => (await read(page, id)).task).toMatchObject({ title: title + ' now', notes: 'By train' });
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
});

test('a finished task and one that is gone', async ({ page }) => {
  await signIn(page);
  const { title, id } = await make(page, 'Send the invoice');
  await open(page, title);
  await panel(page).getByRole('checkbox', { name: 'Complete ' + title }).press('Space');
  await expect(row(page, title)).toHaveCount(0);
  await expect(panel(page).getByRole('checkbox', { name: 'Complete ' + title })).toBeChecked();
  await button(page, 'Delete task').click();
  await page.getByRole('dialog', { name: 'Delete task?' }).getByRole('button', { name: 'Delete' }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect.poll(async () => (await page.request.get('/api/tasks/' + id)).status()).toBe(404);
  const slug = ((await (await page.request.get('/api/sites')).json()) as { slug: string }[])[0]!.slug;
  await page.goto(`/tasks/all?t=${id}&ts=${slug}`);
  await expect(panel(page)).toContainText('can’t be opened');
});

test('as it looks with all of it filled in', async ({ page }) => {
  await signIn(page);
  const { title, id } = await make(page, 'Create the cluster at UpCloud', { due: '2026-12-29', notes: 'cd ~/artifacts/new-cluster\nread -rs TOKEN; export TOKEN   # paste the token, it does not show\nexport OWNER_IP=…              # who may reach it\n./create.sh' });
  for (const step of ['Order the nodes', 'Open the firewall for the office', 'Move the first app over']) await page.request.post('/api/tasks', { data: { title: step, parentId: id } });
  const file = `Cluster notes ${test.info().project.name} ${Date.now()}.txt`;
  await upload(page, file, 'Three nodes');
  await open(page, title);
  await part(page, 'Subtasks').getByRole('checkbox', { name: 'Complete Order the nodes' }).press('Space');
  await button(page, 'Link a document').click();
  await panel(page).getByRole('searchbox', { name: 'Find a document' }).fill(file.slice(0, 20));
  await button(page, 'Link ' + file).click();
  await panel(page).getByRole('textbox', { name: 'Comment' }).fill('The token is in the password manager, under UpCloud.');
  await button(page, 'Post comment').click();
  await expect(part(page, 'Activity')).toContainText('linked');
  await expect(page.getByText('Saving')).toHaveCount(0);
  await panel(page).locator('.task-body').evaluate((e) => e.scrollTo(0, 0));
  await shot(page, 'task-panel');
  await panel(page).locator('.task-body').evaluate((e) => e.scrollTo(0, 9999));
  await shot(page, 'task-panel-end');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
