import { test, expect, type Locator, type Page } from '@playwright/test';
import { nav, saved, signIn } from './support';
import { createSpace, invite } from './spaces';
import { acceptInvitation } from './recipients';

const tasks = (page: Page) => page.getByRole('region', { name: 'Tasks', exact: true });
const row = (within: Locator, title: string) => within.getByRole('listitem').filter({ hasText: title });

async function addTask(list: Locator, title: string, choose: { space?: string; assignee?: string } = {}) {
  await list.getByRole('combobox', { name: 'New task', exact: true }).fill(title);
  if (choose.space) await list.getByLabel('Space', { exact: true }).selectOption({ label: choose.space });
  if (choose.assignee) await list.getByLabel('Assign to', { exact: true }).selectOption({ label: choose.assignee });
  await list.getByRole('button', { name: 'Add', exact: true }).click();
}

// Two real people in two real spaces: a principal is per space, so "mine" and "who can this go to"
// are only right if each space is asked as who the reader is there.
test('a task is assigned to a person of its space, and all of a login’s spaces read as one list', async ({ page, browser }, info) => {
  const prefix = info.project.name;
  const space = `${prefix} Task space`;
  const mine = `${prefix} Pay rent`, theirs = `${prefix} Ship the release`, alsoMine = `${prefix} Review the budget`;
  const editorContext = await browser.newContext({ viewport: page.viewportSize() });
  try {
    await signIn(page);
    await nav(page, 'Tasks');
    const list = tasks(page);
    await addTask(list, mine, { assignee: 'Local Owner (you)' });
    await saved(page);
    await expect(row(list, mine).getByLabel('Assigned to Local Owner')).toBeVisible();

    // A second space, with a second person in it.
    await createSpace(page, space);
    const editorUrl = await invite(page, `${prefix}-editor@canopy.test`, 'editor');
    const editor = await editorContext.newPage();
    await acceptInvitation(editor, editorUrl, `${prefix} editor`, space);

    // Every space at once: a new task asks which one, and offers the people of that one.
    await nav(page, 'Tasks');
    await list.getByRole('button', { name: 'All spaces', exact: true }).click();
    const home = list.getByRole('region', { name: 'Acceptance Drive', exact: true });
    await expect(row(home, mine)).toBeVisible();
    await expect(list.getByLabel('Space', { exact: true })).toHaveValue(/.+/);
    await addTask(list, theirs, { space, assignee: `${prefix} editor` });
    await saved(page);
    const other = list.getByRole('region', { name: space, exact: true });
    await expect(row(other, theirs).getByLabel(`Assigned to ${prefix} editor`)).toBeVisible();
    await expect(row(home, theirs)).toHaveCount(0);
    await addTask(list, alsoMine, { space, assignee: 'Local Owner (you)' });
    await saved(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // The owner is a different principal in each space, and "mine" still means theirs.
    await list.getByRole('checkbox', { name: 'Assigned to me', exact: true }).click();
    await expect(row(home, mine)).toBeVisible();
    await expect(row(other, alsoMine)).toBeVisible();
    await expect(row(list, theirs)).toHaveCount(0);
    await list.getByRole('checkbox', { name: 'Assigned to me', exact: true }).click();

    // The person it went to finds it under their own name, and does it.
    await nav(editor, 'Tasks');
    const editorList = tasks(editor);
    await editorList.getByRole('checkbox', { name: 'Assigned to me', exact: true }).click();
    await expect(row(editorList, theirs)).toBeVisible();
    await expect(row(editorList, mine)).toHaveCount(0);
    await expect(row(editorList, alsoMine)).toHaveCount(0);
    await editorList.getByRole('checkbox', { name: `Mark as done: ${theirs}`, exact: true }).click();
    await saved(editor);

    // Back to one space: the new one, where that task is no longer open and the home task never was.
    await list.getByRole('button', { name: 'This space', exact: true }).click();
    await expect(row(list, alsoMine)).toBeVisible();
    await expect(row(list, theirs)).toHaveCount(0);
    await list.getByRole('checkbox', { name: 'Show completed', exact: true }).click();
    await expect(row(list, theirs).getByLabel(`Assigned to ${prefix} editor`)).toBeVisible();
    await expect(row(list, mine)).toHaveCount(0);
  } finally { await editorContext.close(); }
});

// A shopping list is a list of its own: it stays out of the space's to-dos, ticks off what was
// bought, and offers what was bought on it before when a name is typed.
test('a shopping list keeps what to buy apart from what to do, and remembers what was bought', async ({ page }, info) => {
  const prefix = info.project.name;
  const listName = `${prefix} Groceries`, chore = `${prefix} Fix the gate`, item = `${prefix} Toilet paper`;
  await signIn(page);
  await nav(page, 'Tasks');
  const list = tasks(page);
  await addTask(list, chore);
  await saved(page);

  await list.getByRole('button', { name: 'New list', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name', { exact: true }).fill(listName);
  await dialog.getByLabel(/Shopping list/).check();
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(list.getByRole('heading', { name: listName })).toBeVisible();
  await expect(list.getByText('Nothing to buy')).toBeVisible();

  await list.getByRole('combobox', { name: 'New item', exact: true }).fill(item);
  await list.getByRole('button', { name: 'Add', exact: true }).click();
  await saved(page);
  await expect(row(list, item)).toBeVisible();
  await expect(row(list, chore)).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('shopping-list.png') });

  // Bought: ticked off, and from then on something the list knows.
  await list.getByRole('checkbox', { name: `Mark as done: ${item}`, exact: true }).click();
  await saved(page);
  // Read again from the server: the list chosen is the one that opens.
  await page.reload();
  await nav(page, 'Tasks');
  await expect(list.getByRole('heading', { name: listName })).toBeVisible();
  await expect(row(list, item)).toHaveCount(0);
  await expect(page.locator(`datalist option[value="${item}"]`)).toHaveCount(1);

  // Every to-do list, and no shopping.
  await list.getByRole('button', { name: 'All tasks', exact: true }).click();
  await expect(row(list, chore)).toBeVisible();
  await list.getByRole('checkbox', { name: 'Show completed', exact: true }).click();
  await expect(row(list, item)).toHaveCount(0);
});

// Quick add: the title says when and for whom, and what it read shows before it is added.
test('a new task reads its date and person from the title', async ({ page }, info) => {
  const title = `${info.project.name} Beställa starlink`;
  await signIn(page);
  await nav(page, 'Tasks');
  const list = tasks(page);
  await list.getByRole('combobox', { name: 'New task', exact: true }).fill(`${title} imorgon +jag`);
  const read = list.getByRole('list', { name: 'Read from the title' });
  await expect(read.getByRole('button', { name: /^Tomorrow, from “imorgon”/ })).toBeVisible();
  await expect(read.getByRole('button', { name: /^Local Owner, from “\+jag”/ })).toBeVisible();
  await page.screenshot({ path: `${process.env.QUICK_ADD_SHOT ?? info.outputPath('quick-add')}-${info.project.name}.png` });
  await list.getByRole('button', { name: 'Add', exact: true }).click();
  await saved(page);
  const added = row(list, title);
  await expect(added.getByText('Tomorrow')).toBeVisible();
  await expect(added.getByLabel('Assigned to Local Owner')).toBeVisible();
  await expect(list.getByText(`${title} imorgon`)).toHaveCount(0);
});

// The board is Substrat's `<sub-kanban>`: a card dragged to another column takes its status.
test('tasks show as a board with To do, In progress and Done', async ({ page }, info) => {
  const prefix = info.project.name;
  const start = `${prefix} Board start`, under = `${prefix} Board under way`, finish = `${prefix} Board finish`;
  await signIn(page);
  await nav(page, 'Tasks');
  const list = tasks(page);
  for (const title of [start, under, finish]) await addTask(list, title);
  await saved(page);

  await list.getByRole('button', { name: 'Board', exact: true }).click();
  const board = list.locator('sub-kanban');
  const column = (name: string) => board.getByRole('region', { name, exact: true });
  const card = (title: string) => board.getByText(title, { exact: true });
  /** The titles of the cards in a column, as the board holds them. */
  const titles = (status: string) => board.evaluate((el: HTMLElement & { board: Map<string, string[]>; cards: { key: string; task: { title: string } }[] }, at) =>
    (el.board.get(at) ?? []).map(key => el.cards.find(c => c.key === key)!.task.title), status);
  async function drag(title: string, to: string) {
    // Other tests' tasks share the space: the card may be further down its column.
    await card(title).scrollIntoViewIfNeeded();
    const from = (await card(title).boundingBox())!, target = (await column(to).boundingBox())!;
    const width = page.viewportSize()!.width;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    // On a phone the next column only shows at the edge: aim at what is on screen of it.
    await page.mouse.move(Math.min(target.x + target.width / 2, width - 12), Math.max(target.y + 40, from.y), { steps: 12 });
    await page.mouse.up();
  }
  await expect(column('To do')).toBeVisible();
  await expect.poll(() => titles('needs-action')).toContain(start);

  await drag(under, 'In progress');
  await expect.poll(() => titles('in-process')).toContain(under);
  if (!prefix.includes('mobile')) {
    await drag(finish, 'Done');
    await expect.poll(() => titles('completed')).toContain(finish);
  } else {
    // A phone's columns are a swipe apart: Done is moved to from the task itself.
    await card(finish).click();
    await page.getByRole('dialog').getByLabel('Status', { exact: true }).selectOption({ label: 'Done' });
    await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(() => titles('completed')).toContain(finish);
  }
  await saved(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (process.env.BOARD_SHOTS) await page.screenshot({ path: `${process.env.BOARD_SHOTS}/board-${prefix}.png` });

  // Read again, it is still a board and the moves were saved.
  await page.reload();
  await nav(page, 'Tasks');
  await expect.poll(() => titles('in-process')).toContain(under);
  await expect.poll(() => titles('completed')).toContain(finish);
  // A click opens the task.
  await card(start).click();
  await expect(page.getByRole('dialog').getByLabel('Title', { exact: true })).toHaveValue(start);
  await page.keyboard.press('Escape');
  // The list still says what is under way.
  await list.getByRole('button', { name: 'List', exact: true }).click();
  await expect(row(list, under).getByText('In progress', { exact: true })).toBeVisible();
});

// A to-do list reads in sections, and what is not due to be seen yet waits folded away in Later:
// next month's bill does not belong on today's list. Read in Madrid, where the household is.
test.describe('sections', () => {
  test.use({ timezoneId: 'Europe/Madrid' });

  /** A local date in Madrid, `days` from today. */
  const madrid = (days: number) => {
    const [y, m, d] = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date()).split('-').map(Number) as [number, number, number];
    const at = new Date(Date.UTC(y, m - 1, d + days));
    return { iso: at.toISOString().slice(0, 10), dm: `${at.getUTCDate()}/${at.getUTCMonth() + 1}` };
  };

  test('tasks read Today, Upcoming, Later and No date, and Later still answers a search', async ({ page }, info) => {
    const prefix = info.project.name;
    const plumber = `${prefix} Call the plumber`, bill = `${prefix} Pay the electricity bill`;
    const passport = `${prefix} Renew the passport`, gate = `${prefix} Mend the fence`, cake = `${prefix} Order the cake`;
    const invoice = `${prefix} Pay invoice`;
    await signIn(page);
    await nav(page, 'Tasks');
    const list = tasks(page);
    const section = (name: string) => list.getByRole('region', { name, exact: true });

    await addTask(list, `${cake} idag`);
    await addTask(list, `${plumber} imorgon`);
    // Due in three weeks: a week before is when it shows.
    await list.getByRole('combobox', { name: 'New task', exact: true }).fill(bill);
    await list.getByLabel('Due date', { exact: true }).fill(madrid(20).iso);
    await list.getByRole('button', { name: 'Add', exact: true }).click();
    // No date, but not before the day it is told to show.
    await list.getByRole('combobox', { name: 'New task', exact: true }).fill(`${passport} visa från ${madrid(10).dm}`);
    await expect(list.getByRole('list', { name: 'Read from the title' }).getByRole('button', { name: /^Shows .*, from “visa från/ })).toBeVisible();
    await list.getByRole('button', { name: 'Add', exact: true }).click();
    await addTask(list, gate);
    // Due in five days, but this one only three days before: it waits too.
    await addTask(list, `${invoice} ${madrid(5).dm} visa 3 dagar innan`);
    await saved(page);

    await expect(row(section('Today'), cake)).toBeVisible();
    await expect(row(section('Upcoming'), plumber).getByText('Tomorrow')).toBeVisible();
    await expect(row(section('No date'), gate)).toBeVisible();
    await expect(row(list, bill)).toHaveCount(0);
    await expect(row(list, passport)).toHaveCount(0);
    const later = section('Later').getByRole('button', { name: /^Later · \d+$/ });
    await expect(later).toHaveAttribute('aria-expanded', 'false');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (process.env.SECTION_SHOTS) await page.screenshot({ path: `${process.env.SECTION_SHOTS}/sections-${prefix}.png` });

    await later.click();
    await expect(row(section('Later'), bill).getByText(/^Shows /)).toBeVisible();
    await expect(row(section('Later'), passport)).toBeVisible();
    await expect(row(section('Later'), invoice).getByText(/^Shows on /)).toBeVisible();
    if (process.env.SECTION_SHOTS) await page.screenshot({ path: `${process.env.SECTION_SHOTS}/later-${prefix}.png` });
    await later.click();
    await expect(row(list, bill)).toHaveCount(0);

    // A search finds it where it waits.
    await list.getByRole('searchbox', { name: 'Search tasks', exact: true }).fill(`${prefix} electricity`);
    await expect(row(section('Later'), bill)).toBeVisible();
    await expect(row(list, plumber)).toHaveCount(0);
    await list.getByRole('searchbox', { name: 'Search tasks', exact: true }).fill('');

    // Its own lead time: four weeks before it is due, so it shows now; the next of a repeat would keep it.
    await list.getByRole('button', { name: /^Later · \d+$/ }).click();
    await row(section('Later'), bill).getByRole('button').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Show', { exact: true }).selectOption({ label: 'Custom…' });
    await dialog.getByLabel('Days before due', { exact: true }).fill('28');
    // Once the dialog has finished fading in.
    if (process.env.SECTION_SHOTS) { await page.waitForTimeout(400); await page.screenshot({ path: `${process.env.SECTION_SHOTS}/show-field-${prefix}.png` }); }
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await saved(page);
    await expect(row(section('Upcoming'), bill)).toBeVisible();
    // Always: never held back.
    await row(section('Later'), invoice).getByRole('button').click();
    await expect(dialog.getByLabel('Show', { exact: true })).toHaveValue('P3D');
    await dialog.getByLabel('Show', { exact: true }).selectOption({ label: 'Always' });
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await saved(page);
    await expect(row(section('Upcoming'), invoice)).toBeVisible();

    // Read again from the server: the same sections.
    await page.reload();
    await nav(page, 'Tasks');
    await expect(row(section('Upcoming'), bill)).toBeVisible();
    await expect(row(section('Upcoming'), invoice)).toBeVisible();
    await expect(row(list, passport)).toHaveCount(0);
  });
});
