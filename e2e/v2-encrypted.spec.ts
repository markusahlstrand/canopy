import { readFile } from 'node:fs/promises';
import { test, expect, type Page } from '@playwright/test';
import { signIn } from './support';

/** A file encrypted with age before it was uploaded, against the real server. */
const AGE = Buffer.from('age-encryption.org/v1\n-> X25519 c3ludGhldGlj\nsynthetic\n--- bWFj\nzyxciphertext');
const shot = (page: Page, name: string, info: { project: { name: string } }) =>
  process.env.V2_SHOTS ? page.screenshot({ path: `${process.env.V2_SHOTS}/${info.project.name}-${name}.png`, animations: 'disabled', scale: 'css' }) : undefined;
const send = (page: Page, name: string, data: Buffer) =>
  page.request.post('/api/folders/root/content?name=' + encodeURIComponent(name), { data, headers: { 'content-type': 'application/pdf' } });

test.beforeEach(({ page }) => signIn(page));

test('an encrypted file says so, and is downloaded as it is', async ({ page }, info) => {
  const answer = await send(page, `Budget ${info.project.name}.pdf.age`, AGE);
  expect(answer.ok(), await answer.text()).toBe(true);
  const { id } = (await answer.json()) as { id: string };
  await page.goto('/documents?space=local-drive&file=' + id);
  const preview = page.locator('#page .preview');
  await expect(preview).toContainText('This file is encrypted.');
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);
  await shot(page, 'encrypted', info);
  const [download] = await Promise.all([page.waitForEvent('download'), preview.getByRole('link', { name: 'Download it' }).click()]);
  expect(download.suggestedFilename()).toBe(`Budget ${info.project.name}.pdf.age`);
  expect((await readFile(await download.path())).equals(AGE)).toBe(true);

  // Its name and its next version have to go on being encrypted.
  const rename = await page.request.patch('/api/files/' + id, { data: { name: 'Budget.pdf' } });
  expect(rename.status()).toBe(400);
  expect(await rename.text()).toContain('has to keep that ending');
  const plain = await send(page, `Budget ${info.project.name}.pdf.age`, Buffer.from('%PDF-1.7 plain'));
  expect(plain.status()).toBe(400);
  expect(await plain.text()).toContain('is not encrypted');
});

test('a file that only calls itself .age is refused in the list of uploads', async ({ page }, info) => {
  await page.goto('/documents?space=local-drive');
  await page.locator('.documents input[type=file]').first().setInputFiles({ name: `Garden ${info.project.name}.age`, mimeType: 'text/plain', buffer: Buffer.from('What the garden needs') });
  await expect(page.getByText('is not encrypted: a file whose name ends in .age')).toBeVisible();
  await shot(page, 'not-encrypted', info);
});

test('a folder shows an encrypted file as one, whatever it is called', async ({ page }, info) => {
  const name = `Lease ${info.project.name}.pdf`, plain = `Plain lease ${info.project.name}.pdf`;
  expect((await send(page, name, AGE)).ok()).toBe(true);
  expect((await send(page, plain, Buffer.from('%PDF-1.7 plain'))).ok()).toBe(true);
  await page.goto('/documents?space=local-drive');
  const icon = (file: string) => page.locator('.item-name').filter({ has: page.getByText(file, { exact: true }) }).locator('.item-icon svg');
  await expect(icon(name)).toHaveClass(/file-lock/);
  await expect(icon(plain)).toBeVisible();
  await expect(icon(plain)).not.toHaveClass(/file-lock/);
  // In what a search finds, and in Recent, too. Said in words as well, for who does not see the icon.
  await page.goto('/documents?q=' + encodeURIComponent(name));
  await expect(page.getByRole('heading', { name: 'Results for' })).toBeVisible();
  await expect(icon(name)).toHaveClass(/file-lock/);
  await expect(page.getByRole('link', { name: 'Encrypted: ' + name })).toBeVisible();
  await page.goto('/documents');
  const recent = page.locator('.recent').getByRole('link', { name: 'Encrypted: ' + name });
  await expect(recent.locator('.item-icon svg')).toHaveClass(/file-lock/);
  await expect(page.locator('.recent').getByRole('link', { name: plain })).not.toHaveAccessibleName(/Encrypted/);
});
