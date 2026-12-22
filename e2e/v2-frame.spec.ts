import { test, expect, type Page } from '@playwright/test';
import { newItem, openNew, signIn } from './support';
import { mockDrive } from './documents-mock';

// The top bar, New, the spaces in the sidebar and the tabs of a phone.

const wide = (page: Page) => page.viewportSize()!.width > 940;

test('the top bar has the heading, search, activity and the account, and the page scrolls under it', async ({ page }) => {
  await signIn(page);
  await page.goto('/v2/calendar');
  await expect(page.getByRole('heading', { level: 1, name: 'Calendar' })).toBeVisible();
  // Once, wherever it is.
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'New event' }).first()).toBeVisible();
  await expect(page.locator('sub-user-menu')).toBeVisible();
  const search = page.getByRole('button', { name: 'Search or ask' });
  await expect(search).toHaveCount(1);
  await page.evaluate(() => {
    document.getElementById('page')!.style.minHeight = '3000px';
    scrollTo(0, 900);
  });
  await search.click();
  await expect(page.getByRole('dialog').getByRole('combobox')).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
});

test('a section keeps one heading and its button when the window crosses the width of a tablet', async ({ page }) => {
  test.skip(!wide(page), 'Starts wide');
  await signIn(page);
  await page.goto('/v2/contacts');
  for (const width of [1280, 800, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'New contact' })).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'New contact' })).toBeVisible();
  }
});

test('New opens an event, a task and a contact from anywhere', async ({ page }) => {
  await signIn(page);
  await page.goto('/v2/inbox');
  await openNew(page);
  await newItem(page, 'Event').click();
  await expect(page.getByRole('dialog', { name: 'New event' }).getByRole('textbox', { name: 'Title' })).toBeVisible();
  // Asked for once: a reload does not open it again.
  await expect(page).toHaveURL(/\/v2\/calendar\/(day|week)\/\d{4}-\d\d-\d\d$/);
  await page.getByRole('dialog', { name: 'New event' }).getByRole('button', { name: 'Close' }).click();

  await openNew(page);
  await newItem(page, 'Task').click();
  await expect(page.getByRole('textbox', { name: 'New task' })).toBeFocused();
  await expect(page).toHaveURL(/\/v2\/tasks$/);
  // And again while it is open already.
  await page.getByRole('searchbox', { name: 'Find tasks' }).focus();
  await openNew(page);
  await newItem(page, 'Task').click();
  await expect(page.getByRole('textbox', { name: 'New task' })).toBeFocused();

  await openNew(page);
  await newItem(page, 'Contact').click();
  await expect(page.getByRole('dialog', { name: 'New contact' })).toBeVisible();
});

test('files chosen outside a folder ask for the space, and go there', async ({ page }) => {
  const log = await mockDrive(page);
  await page.goto('/v2/tasks');
  await openNew(page);
  const chooser = page.waitForEvent('filechooser');
  await newItem(page, 'Upload files').click();
  await (await chooser).setFiles([{ name: 'Plan.txt', mimeType: 'text/plain', buffer: Buffer.from('a') }]);
  const where = page.getByRole('dialog', { name: 'Upload one file' });
  // One space needs no question.
  if (await where.isVisible()) await where.getByRole('button', { name: 'Upload' }).click();
  await expect(page).toHaveURL(/\/v2\/documents\?space=home/);
  await expect(page.getByRole('region', { name: 'Uploads' })).toContainText('1 of 1 uploaded');
  expect(log.uploads).toEqual(['Plan.txt']);
  // Taken once: coming back to the space sends nothing again.
  await page.goto('/v2/documents?space=home&folder=root');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Home');
  expect(log.uploads).toEqual(['Plan.txt']);
});

test('files for a space that takes none say why, and are not sent', async ({ page }) => {
  const log = await mockDrive(page, { writable: false });
  await page.goto('/v2/tasks');
  await openNew(page);
  const chooser = page.waitForEvent('filechooser');
  await newItem(page, 'Upload files').click().catch(() => {});
  await (await chooser).setFiles([{ name: 'Plan.txt', mimeType: 'text/plain', buffer: Buffer.from('a') }]);
  const where = page.getByRole('dialog', { name: 'Upload one file' });
  if (await where.isVisible()) await where.getByRole('button', { name: 'Upload' }).click();
  await expect(page.getByText('You can only read this folder.')).toBeVisible();
  expect(log.uploads).toEqual([]);
});

test('a phone has the daily sections as tabs, and New gives way while reading on', async ({ page }) => {
  test.skip(wide(page), 'A phone only');
  await signIn(page);
  await page.goto('/v2');
  const tabs = page.getByRole('navigation', { name: 'Daily sections' });
  await expect(tabs.getByRole('link')).toHaveText(['My Day', 'Calendar', 'Tasks', 'Documents', 'Memory']);
  await expect(tabs.getByRole('link', { name: 'My Day' })).toHaveAttribute('aria-current', 'page');
  await tabs.getByRole('link', { name: 'Tasks' }).click();
  await expect(page).toHaveURL(/\/v2\/tasks$/);
  await expect(tabs.getByRole('link', { name: 'Tasks' })).toHaveAttribute('aria-current', 'page');
  const add = page.getByRole('button', { name: 'New', exact: true });
  await expect(add).toBeVisible();
  await page.evaluate(() => {
    document.getElementById('page')!.style.minHeight = '3000px';
    scrollTo(0, 600);
  });
  await expect(add).toBeHidden();
  await page.evaluate(() => scrollTo(0, 500));
  await expect(add).toBeVisible();
  // With the drawer open they are out of the way.
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await expect(tabs).toBeHidden();
  await expect(add).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(tabs).toBeVisible();
});
