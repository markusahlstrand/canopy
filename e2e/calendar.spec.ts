import { test, expect, type Page } from '@playwright/test';
import { nav, saved, signIn } from './support';

const calendar = (page: Page) => page.getByRole('region', { name: 'Calendar', exact: true });

// "Däckverkstan idag kl 9": an appointment typed as a task lands in the calendar's hours.
test('a time typed in the task field becomes an event in the hours of the week', async ({ page }, info) => {
  const title = `${info.project.name} Däckverkstan`;
  await signIn(page);
  await nav(page, 'Tasks');
  const list = page.getByRole('region', { name: 'Tasks', exact: true });
  await list.getByRole('combobox', { name: 'New task', exact: true }).fill(`${title} idag kl 9`);
  await expect(list.getByText(/An appointment: it goes to the calendar, Today 09:00/)).toBeVisible();
  if (process.env.CANOPY_SHOTS) await page.screenshot({ path: `${process.env.CANOPY_SHOTS}/${info.project.name}-quick-add.png` });
  await list.getByRole('button', { name: 'Add to calendar', exact: true }).click();
  await saved(page);
  await expect(list.getByRole('status').filter({ hasText: `Added “${title}” to the calendar` })).toBeVisible();

  await nav(page, 'Calendar');
  const cal = calendar(page);
  const week = info.project.name === 'mobile' ? 'Day' : 'Week';
  await expect(cal.getByRole('button', { name: week, exact: true })).toHaveAttribute('aria-pressed', 'true');
  const block = cal.getByRole('listitem').filter({ hasText: title });
  await expect(block).toBeVisible();
  await expect(block).toContainText('09:00–10:00');
  if (process.env.CANOPY_SHOTS) await page.screenshot({ path: `${process.env.CANOPY_SHOTS}/${info.project.name}-week.png` });

  // A click in the hours starts an event there.
  await cal.getByRole('button', { name: /New event on .* at 14:00/ }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Start time')).toHaveValue('14:00');
  await dialog.getByLabel('Title').fill(`${info.project.name} Lunch walk`);
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await saved(page);
  await expect(cal.getByRole('listitem').filter({ hasText: `${info.project.name} Lunch walk` })).toContainText('14:00');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (process.env.CANOPY_SHOTS) await page.screenshot({ path: `${process.env.CANOPY_SHOTS}/${info.project.name}-after.png` });
});
