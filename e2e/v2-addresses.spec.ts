import { test, expect } from '@playwright/test';
import { signIn } from './support';

test('Canopy is at the root, and signing in leads back to the page that was asked for', async ({ page }) => {
  await page.goto('/documents');
  await expect(page.getByRole('link', { name: 'Sign in to Canopy' }).or(page.getByRole('button', { name: 'Sign in to Canopy' }))).toBeVisible();
  await page.getByText('Sign in to Canopy').click();
  await page.getByRole('link', { name: /Local Owner/ }).click();
  await expect(page).toHaveURL(/\/documents$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Documents' })).toBeVisible();
});

test('Addresses from before the move still open what they name', async ({ page }) => {
  await signIn(page);
  const sites = (await (await page.request.get('/api/sites')).json()) as { slug: string }[];
  const slug = sites[0]!.slug;
  const stored = await page.request.post('/api/folders/root/content?name=address-check.txt', {
    data: 'Still here',
    headers: { 'content-type': 'text/plain' },
  });
  expect(stored.ok()).toBeTruthy();
  const { id } = (await stored.json()) as { id?: string };

  await page.goto('/v2/tasks?new=1');
  await expect(page).toHaveURL(/\/tasks/);
  await expect(page).not.toHaveURL(/\/v2/);
  await page.goto('/v2');
  await expect(page).toHaveURL((url) => url.pathname === '/');
  await page.goto('/?site=' + slug);
  await expect(page).toHaveURL(new RegExp(`/documents\\?space=${slug}&folder=root$`));
  await expect(page.getByText('address-check.txt').first()).toBeVisible();
  await page.getByRole('link', { name: 'address-check.txt' }).first().click();
  await expect(page).toHaveURL(/doc=/);
  const file = id ?? new URL(page.url()).searchParams.get('doc')!;
  await page.goto(`/?site=${slug}&file=${file}`);
  await expect(page).toHaveURL(new RegExp(`/documents\\?space=${slug}&file=${file}$`));
  await expect(page.getByRole('heading', { name: 'address-check.txt' })).toBeVisible();
});

test('What pointed into the first version leads to the same place here', async ({ page }) => {
  await signIn(page);
  const [site] = (await (await page.request.get('/api/sites')).json()) as { slug: string }[];
  await page.goto('/v1');
  await expect(page).toHaveURL((url) => url.pathname === '/');
  await expect(page.getByRole('button', { name: 'New', exact: true })).toBeVisible();
  await page.goto(`/v1?site=${site!.slug}&path=Papers`);
  await expect(page).toHaveURL(new RegExp(`/documents\\?space=${site!.slug}&folder=root$`));
  await page.goto(`/v1?site=${site!.slug}&settings=source`);
  await expect(page).toHaveURL(new RegExp(`/settings/spaces/${site!.slug}$`));
});
