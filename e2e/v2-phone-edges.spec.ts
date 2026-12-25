import { test, expect, type Page } from '@playwright/test';
import { signIn } from './support';

/** What an iPhone keeps for itself, as it tells a page that asks for the whole screen. */
const insets = { top: 47, bottom: 34, left: 0, right: 0 };
const phone = async (page: Page) => (await page.context().newCDPSession(page)).send('Emulation.setSafeAreaInsetsOverride' as never, { insets } as never);
const box = async (page: Page, of: ReturnType<Page['locator']>) => (await of.boundingBox())!;

test('nothing stands under the clock, the home bar or the round corners of a phone', async ({ page }) => {
  test.skip(page.viewportSize()!.width > 940, 'A phone only');
  await signIn(page);
  await page.goto('/tasks');
  const height = page.viewportSize()!.height;
  const tabs = page.getByRole('navigation', { name: 'Daily sections' });
  const tab = tabs.getByRole('link', { name: 'Tasks' });
  await expect(page.getByRole('heading', { level: 1, name: 'Tasks' })).toBeVisible();
  await expect(page.getByPlaceholder(/Add a task/).first()).toBeVisible();
  const before = await box(page, tab);
  await phone(page);
  // Lifted by most of it: a label has some room under it already.
  await expect.poll(async () => Math.round(before.y - ((await tab.boundingBox())?.y ?? 0))).toBe(insets.bottom - 10);
  expect((await box(page, page.getByRole('button', { name: 'New', exact: true }))).y).toBeLessThan((await box(page, tab)).y - 56);
  const menu = page.getByRole('button', { name: 'Open navigation' });
  expect((await box(page, menu)).y).toBeGreaterThanOrEqual(insets.top);
  if (process.env.V2_SHOTS) await page.screenshot({ path: `${process.env.V2_SHOTS}/edges-tabs.png` });

  await menu.click();
  await expect(page.getByRole('button', { name: 'Close navigation' })).toBeVisible();
  expect((await box(page, page.getByRole('button', { name: 'Close navigation' }))).y).toBeGreaterThanOrEqual(insets.top);
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'New', exact: true }).click();
  const last = page.getByRole('dialog', { name: 'New', exact: true }).getByRole('button').last();
  await expect.poll(async () => { const b = await box(page, last); return b.y + b.height; }).toBeLessThanOrEqual(height - insets.bottom);
  if (process.env.V2_SHOTS) await page.screenshot({ path: `${process.env.V2_SHOTS}/edges-new.png` });
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: /^Search/ }).last().click();
  expect((await box(page, page.getByRole('dialog').getByRole('combobox').first())).y).toBeGreaterThanOrEqual(insets.top);
  if (process.env.V2_SHOTS) await page.screenshot({ path: `${process.env.V2_SHOTS}/edges-search.png` });
});

test('a task whose name is wider than a phone is shown whole', async ({ page }) => {
  test.skip(page.viewportSize()!.width > 940, 'A phone only');
  await signIn(page);
  const title = 'Tell the notary when the annual accounts for 2026 are signed';
  await page.goto('/tasks');
  await page.getByPlaceholder(/Add a task/).first().fill(title + ' today');
  await page.keyboard.press('Enter');
  const row = page.getByRole('button', { name: new RegExp(title) }).first();
  await expect(row).toBeVisible();
  if (process.env.V2_SHOTS) await page.screenshot({ path: `${process.env.V2_SHOTS}/edges-task.png` });
  const table = page.locator('.task-table').first();
  // The row is drawn again once the server has the task.
  await expect
    .poll(async () => {
      const [b, t] = [await row.boundingBox(), await table.boundingBox()];
      return !!b && !!t && b.x + b.width <= t.x + t.width;
    })
    .toBe(true);
  expect(await row.locator('.title').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});
