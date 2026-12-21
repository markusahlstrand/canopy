import { test, expect, type Page } from '@playwright/test';
import { signIn } from './support';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

// Every name here is invented.
const shot = async (page: Page, name: string, fullPage = false) => {
  if (!process.env.V2_SHOTS) return;
  await page.mouse.move(0, 0);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.V2_SHOTS}/${name}-${test.info().project.name}.png`, fullPage, animations: 'disabled', scale: 'css' });
};
const rows = (page: Page) => page.getByRole('region', { name: 'Spaces', exact: true }).getByRole('listitem');

test('creates a space from Settings → Spaces, lists it, and opens it', async ({ page }, info) => {
  await signIn(page);
  await page.goto('/v2/settings/spaces');
  await shot(page, 'create-space-before');
  await page.getByRole('button', { name: 'Create space' }).click();
  const dialog = page.getByRole('dialog', { name: 'Create a space' });
  await expect(dialog).toBeVisible();

  // Every place the files can live is offered, and a person who picks one is asked for what it needs.
  const storage = dialog.getByRole('group', { name: 'Storage' });
  await expect(storage.getByRole('radio')).toHaveCount(4);
  await storage.getByText('S3 bucket').click();
  await expect(dialog.getByRole('group', { name: 'S3 bucket' })).toBeVisible();
  await shot(page, 'create-space-storage');
  await storage.getByText('Canopy storage').click();
  await expect(dialog.getByRole('group', { name: 'S3 bucket' })).toHaveCount(0);

  const name = `Birch ${info.project.name} ${Date.now().toString(36)}`;
  await dialog.getByLabel('Space name').fill(name);
  await dialog.locator('label[title="Green"]').click();
  await dialog.locator('label[title="star"]').click();
  await shot(page, 'create-space-filled');
  await dialog.getByRole('button', { name: 'Create space' }).click();

  // The platform makes it; nothing is claimed before it has.
  const ready = page.getByRole('status').filter({ hasText: `${name} is ready.` });
  await expect(ready).toBeVisible({ timeout: 60_000 });
  await expect(dialog).toHaveCount(0);
  await expect(rows(page).filter({ hasText: name })).toHaveCount(1);
  await shot(page, 'create-space-after');

  // It is a space of its own, with the look that was chosen.
  const made = (await page.request.get('/api/sites').then((r) => r.json())) as { slug: string; name: string; icon?: string; color?: string }[];
  const mine = made.find((s) => s.name === name)!;
  expect(mine).toMatchObject({ icon: 'star', color: '#10b981' });
  await ready.getByRole('link', { name: `Open ${name}` }).click();
  await expect(page).toHaveURL(new RegExp('/v2/documents\\?space=' + mine.slug));
});

test('closes the dialog without making anything', async ({ page }) => {
  await signIn(page);
  await page.goto('/v2/settings/spaces');
  await expect(rows(page).first()).toBeVisible();
  await page.getByRole('button', { name: 'Create space' }).click();
  const dialog = page.getByRole('dialog', { name: 'Create a space' });
  await dialog.getByLabel('Space name').fill('Never made');
  await dialog.getByRole('button', { name: 'Close' }).last().click();
  await expect(dialog).toHaveCount(0);
  await expect(rows(page).filter({ hasText: 'Never made' })).toHaveCount(0);
});
