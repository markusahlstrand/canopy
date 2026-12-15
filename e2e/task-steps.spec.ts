import { test, expect, type Locator, type Page } from '@playwright/test';
import { action, createFolder, nav, saved, signIn, upload } from './support';

const tasks = (page: Page) => page.getByRole('region', { name: 'Tasks', exact: true });
const row = (within: Locator, title: string) => within.getByRole('listitem').filter({ hasText: title });
const shot = (page: Page, name: string, project: string) =>
  page.screenshot({ path: `${process.env.TASK_STEPS_SHOTS ?? test.info().outputPath('')}/${name}-${project}.png` });

// A task done in several steps: a checklist with progress, a log of what happened, and the documents it is about.
test('a task keeps its steps, a log of what happened and the documents it is about', async ({ page }, info) => {
  const prefix = info.project.name;
  const folder = `${prefix} Car papers`;
  const doc = `${prefix}-garage-offer.txt`;
  const title = `${prefix} Fix the car`;
  const first = 'Call the garage', second = 'Book a time';
  const note = 'Ringde verkstaden, återkommer fredag';
  await signIn(page);

  // A document to link, in a folder of its own.
  await createFolder(page, folder);
  await action(page, folder, 'Open');
  await upload(page, doc, 'Offer: new brakes, 4 200 kr');

  // The task, and its steps added from inside it.
  await nav(page, 'Tasks');
  const list = tasks(page);
  await list.getByRole('combobox', { name: 'New task', exact: true }).fill(title);
  await list.getByRole('button', { name: 'Add', exact: true }).click();
  await saved(page);
  await row(list, title).getByRole('button').filter({ hasText: title }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit task' });
  const steps = dialog.getByRole('region', { name: 'Steps' });
  for (const step of [first, second]) {
    await steps.getByRole('textbox', { name: 'Add a step', exact: true }).fill(step);
    await steps.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(steps.getByRole('checkbox', { name: `Mark step as done: ${step}`, exact: true })).toBeVisible();
  }
  // The page's save status sits behind the dialog; a step can be moved once it is stored.
  await expect(steps.getByRole('button', { name: `Move “${second}” up`, exact: true })).toBeVisible();
  // Order is the person's: the second goes first.
  await steps.getByRole('button', { name: `Move “${second}” up`, exact: true }).click();
  await expect(steps.getByRole('checkbox')).toHaveCount(2);
  await expect(steps.getByRole('checkbox').first()).toHaveAccessibleName(`Mark step as done: ${second}`);
  await steps.getByRole('checkbox', { name: `Mark step as done: ${first}`, exact: true }).click();

  // A note in the log, and a document linked.
  const activity = dialog.getByRole('region', { name: 'Activity' });
  await activity.getByRole('textbox', { name: 'Add a note', exact: true }).fill(note);
  await activity.getByRole('button', { name: 'Add note', exact: true }).click();
  await expect(activity.getByText(note)).toBeVisible();
  const links = dialog.getByRole('region', { name: 'Linked documents' });
  await links.getByRole('button', { name: 'Link document', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Link a document' });
  await picker.getByRole('searchbox', { name: 'Search documents' }).fill(`${prefix}-garage`);
  await picker.getByRole('button', { name: doc }).click();
  await expect(picker).toBeHidden();
  await expect(links.getByRole('link', { name: doc })).toBeVisible();
  // What happened reads as a log: the step done and the link, each with who.
  await expect(activity.getByText(new RegExp(`ticked .*${first}`, 'i'))).toBeVisible();
  await expect(activity.getByText(new RegExp(`linked .*${doc}`, 'i'))).toBeVisible();
  await shot(page, 'task-detail', prefix);

  // Every step done: completing the task is offered, not done for the person.
  await steps.getByRole('checkbox', { name: `Mark step as done: ${second}`, exact: true }).click();
  const offer = steps.getByRole('status').filter({ hasText: 'Every step is done.' });
  await expect(offer).toBeVisible();
  await expect(activity.getByText(new RegExp(`ticked .*${second}`, 'i'))).toBeVisible();
  await shot(page, 'task-steps-done', prefix);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  // The row says how far it has come, and the steps are not rows of their own.
  await expect(row(list, title).getByLabel('2 of 2 steps done')).toBeVisible();
  await expect(row(list, first)).toHaveCount(0);
  await expect(row(list, title).getByRole('checkbox', { name: `Mark as done: ${title}`, exact: true })).not.toBeChecked();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await shot(page, 'task-row-progress', prefix);

  // Read again from the server: the steps, the note and the link were kept.
  await page.reload();
  await nav(page, 'Tasks');
  // Right after a reload the list is read again; a task opened before that read lands is closed by it.
  await expect(async () => {
    if (!await dialog.isVisible()) await row(list, title).getByRole('button').filter({ hasText: title }).click();
    await expect(steps).toBeVisible({ timeout: 1_000 });
  }).toPass();
  await expect(steps.getByRole('checkbox', { name: `Mark step as not done: ${first}`, exact: true })).toBeChecked();
  await expect(dialog.getByRole('region', { name: 'Activity' }).getByText(note)).toBeVisible();
  await expect(links.getByRole('link', { name: doc })).toBeVisible();
  // Now it is complete, from the offer.
  await steps.getByRole('button', { name: 'Complete task', exact: true }).click();
  await expect(dialog).toBeHidden();
  await saved(page);
  await expect(row(list, title)).toHaveCount(0);

  // The document knows the task it belongs to.
  await nav(page, 'My Drive');
  await action(page, folder, 'Open');
  await action(page, doc, 'Open');
  const panel = page.getByRole('complementary', { name: 'Preview' });
  await panel.getByRole('button', { name: 'Details', exact: true }).click();
  const fileTasks = panel.getByRole('region', { name: 'Tasks', exact: true });
  await expect(fileTasks.getByText(title)).toBeVisible();
  await fileTasks.scrollIntoViewIfNeeded();
  await shot(page, 'file-details-tasks', prefix);
});
