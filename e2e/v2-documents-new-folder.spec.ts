/** A folder made on the spot, and a photo put in it at once. On the real worker: what the app and the server agree on is the point. */
import { expect, test, type Page } from '@playwright/test';
import { signIn } from './support';
import { openFolder } from './documents-mock';

// A one-pixel PNG.
const PHOTO = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const link = (page: Page, name: string) => page.locator('.item-name').getByRole('link', { name: new RegExp(name) });
async function pick(page: Page, name: string) {
  await page.getByRole('button', { name: 'New', exact: true }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: 'Upload files' }).click();
  await (await chooser).setFiles({ name, mimeType: 'image/png', buffer: PHOTO });
}
async function newFolder(page: Page, name: string) {
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('menuitem', { name: 'New folder' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Folder name').fill(name);
  await dialog.getByRole('button', { name: 'Create folder' }).click();
  await expect(dialog).toHaveCount(0);
}

test('a photo goes into a folder that was just made, and into one made in that', async ({ page }, info) => {
  await signIn(page);
  const [site] = (await (await page.request.get('/api/sites')).json()) as { slug: string }[];
  await page.goto(`/v2/documents?space=${site!.slug}&folder=root`);
  const outer = `Photos ${info.project.name} ${Date.now()}`;
  await newFolder(page, outer);
  await openFolder(link(page, outer));
  await expect(page.getByRole('heading', { level: 1, name: outer })).toBeVisible();
  await pick(page, 'IMG_0001.png');
  await expect(page.getByRole('region', { name: 'Uploads' })).toContainText('1 of 1 uploaded');
  await expect(link(page, 'IMG_0001.png')).toBeVisible();
  await newFolder(page, 'Inner');
  await openFolder(link(page, 'Inner'));
  await expect(page.getByRole('heading', { level: 1, name: 'Inner' })).toBeVisible();
  await pick(page, 'IMG_0002.png');
  await expect(page.getByRole('region', { name: 'Uploads' })).toContainText('1 of 1 uploaded');
  await expect(link(page, 'IMG_0002.png')).toBeVisible();
  await link(page, 'IMG_0002.png').click();
  await expect(page.getByRole('complementary', { name: 'Document' }).getByRole('heading', { level: 2 })).toHaveText('IMG_0002.png');
});
