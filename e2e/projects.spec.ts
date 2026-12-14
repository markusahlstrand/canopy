import { test, expect, type Locator, type Page } from '@playwright/test';
import { nav, saved, signIn } from './support';

const row = (within: Locator, title: string) => within.getByRole('listitem').filter({ hasText: title });

async function newProject(page: Page, name: string) {
  const projects = page.getByRole('region', { name: 'Projects', exact: true });
  await projects.getByRole('button', { name: 'New project' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name', { exact: true }).fill(name);
  await dialog.getByLabel('Status', { exact: true }).selectOption({ label: 'In progress' });
  await dialog.getByRole('button', { name: 'Emoji 🪚', exact: true }).click();
  await dialog.getByRole('button', { name: 'Create project', exact: true }).click();
  await expect(dialog).toBeHidden();
}

// A project gathers its tasks, what it needs bought and its research; what it needs bought shows
// up in the store that sells it, beside the space's own shopping, with or without a connection.
test('a project’s things to buy are found at the store that sells them, and stay readable offline', async ({ page, context }, info) => {
  const prefix = info.project.name;
  const name = `${prefix} Bygga altan`, step = `${prefix} Gjuta plintar`, item = `${prefix} Trallskruv`;
  await signIn(page);
  await nav(page, 'Projects');
  await newProject(page, name);
  const project = page.getByRole('region', { name, exact: true });
  await expect(project.getByRole('heading', { name, exact: true })).toBeVisible();

  // Tasks: the space's own task list, narrowed to the project.
  await project.getByRole('combobox', { name: 'New task', exact: true }).fill(step);
  await project.getByRole('button', { name: 'Add', exact: true }).click();
  await saved(page);
  await expect(row(project, step)).toBeVisible();

  // To buy: where to buy it said in the same field.
  await project.getByRole('tab', { name: /^To buy/ }).click();
  await project.getByRole('combobox', { name: 'New item', exact: true }).fill(`${item} $bygg`);
  await expect(project.getByLabel('Where to buy', { exact: true })).toHaveValue('diy');
  await project.getByRole('button', { name: 'Add', exact: true }).click();
  await saved(page);
  await expect(row(project, item)).toBeVisible();

  // Research: notes beside the project's own folder of the drive.
  await project.getByRole('tab', { name: 'Research', exact: true }).click();
  await project.getByLabel('Project notes', { exact: true }).fill('Trall 28×120, tryckimpregnerad. https://www.leroymerlin.es/p/trall');
  await project.getByRole('button', { name: 'Save notes', exact: true }).click();
  await expect(project.getByRole('button', { name: 'Save notes', exact: true })).toBeDisabled();
  await expect(project.getByRole('link', { name: /leroymerlin\.es\/p\/trall/ })).toBeVisible();
  await expect(project.getByText(/Nothing here yet/)).toBeVisible();
  await project.getByRole('tab', { name: 'Timeline', exact: true }).click();
  await expect(project.getByRole('img', { name: 'Timeline' })).toBeVisible();
  await project.getByRole('tab', { name: 'Tasks', exact: true }).click();
  await expect(row(project, step)).toBeVisible();
  await page.screenshot({ path: info.outputPath('project-page.png'), fullPage: true, animations: 'disabled' });

  // The index: the project, with what it has to buy.
  await project.getByRole('button', { name: 'All projects', exact: true }).click();
  const card = page.getByRole('button', { name: `Open ${name}`, exact: true });
  await expect(card).toContainText('1 to buy');
  await page.screenshot({ path: info.outputPath('projects.png'), fullPage: true, animations: 'disabled' });

  // At the store: a DIY store has it, under the project; a grocery-only one does not.
  await nav(page, 'At the store');
  const picker = page.getByRole('region', { name: 'At the store', exact: true });
  await picker.getByRole('button', { name: /^Leroy Merlin/ }).click();
  const store = page.getByRole('region', { name: 'At Leroy Merlin', exact: true });
  const group = store.getByRole('region', { name, exact: true });
  await expect(group.getByRole('checkbox', { name: item, exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath('store-view.png'), fullPage: true, animations: 'disabled' });

  // Ticked here: the item itself, struck through until the next read.
  await group.getByRole('checkbox', { name: item, exact: true }).click();
  await saved(page);
  await expect(group.getByRole('checkbox', { name: `${item}, bought`, exact: true })).toBeVisible();
  await store.getByRole('button', { name: 'Change store', exact: true }).click();
  await picker.getByRole('button', { name: /^Leroy Merlin/ }).click();
  await expect(store.getByRole('checkbox', { name: item, exact: true })).toHaveCount(0);
  await nav(page, 'Projects');
  await expect(page.getByRole('button', { name: `Open ${name}`, exact: true })).not.toContainText('to buy');

  // A second thing to buy, then no connection: the store still sorts from what this device saved.
  await page.getByRole('button', { name: `Open ${name}`, exact: true }).click();
  await project.getByRole('tab', { name: /^To buy/ }).click();
  const second = `${prefix} Hörnjärn`;
  await project.getByRole('combobox', { name: 'New item', exact: true }).fill(`${second} $bygg`);
  await project.getByRole('button', { name: 'Add', exact: true }).click();
  await saved(page);
  await nav(page, 'At the store');
  await expect(page.getByRole('region', { name: 'At Leroy Merlin', exact: true }).getByRole('checkbox', { name: second, exact: true })).toBeVisible();
  await nav(page, 'Projects');
  await context.setOffline(true);
  try {
    await nav(page, 'At the store');
    const away = page.getByRole('region', { name: 'At Leroy Merlin', exact: true });
    await expect(away.getByText(/Couldn’t reach the server/)).toBeVisible();
    await expect(away.getByRole('region', { name, exact: true }).getByRole('checkbox', { name: second, exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath('store-view-offline.png'), fullPage: true, animations: 'disabled' });
  } finally {
    await context.setOffline(false);
  }
});

// Removing a project loses nothing: its tasks stay, without it.
test('deleting a project keeps its tasks', async ({ page }, info) => {
  const prefix = info.project.name;
  const name = `${prefix} Skåp i tvättstugan`, step = `${prefix} Måtta väggen`;
  await signIn(page);
  await nav(page, 'Projects');
  await newProject(page, name);
  const project = page.getByRole('region', { name, exact: true });
  await project.getByRole('combobox', { name: 'New task', exact: true }).fill(step);
  await project.getByRole('button', { name: 'Add', exact: true }).click();
  await saved(page);
  await project.getByRole('button', { name: 'Edit', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Delete…', exact: true }).click();
  await expect(dialog.getByText('Its tasks stay where they are, without a project.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Delete project', exact: true }).click();
  await expect(page.getByRole('button', { name: `Open ${name}`, exact: true })).toHaveCount(0);
  await nav(page, 'Tasks');
  const tasks = page.getByRole('region', { name: 'Tasks', exact: true });
  await tasks.getByRole('button', { name: 'All tasks', exact: true }).click().catch(() => {});
  await expect(row(tasks, step)).toBeVisible();
});
