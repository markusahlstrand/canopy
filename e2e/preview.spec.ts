import { createHash } from 'node:crypto';
import { test, expect, type APIResponse, type Request } from '@playwright/test';
import { signIn, createFolder, action, removePluginInstalls, installFromCard } from './support';

function pdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>',
  ];
  let text = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, i) => { offsets.push(Buffer.byteLength(text)); text += `${i + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(text);
  text += `xref\n0 4\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Root 1 0 R /Size 4 >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text);
}

test('text saves create versions and a concurrent browser write preserves the conflicting draft', async ({ page, context }, info) => {
  const folder = `${info.project.name} Preview text`;
  const name = 'acceptance-text.txt';
  const original = 'Original preview text';
  const changed = 'Changed in another browser tab';
  const draft = 'My unsaved draft';
  await signIn(page);
  await createFolder(page, folder);
  await action(page, folder, 'Open');
  await page.locator('input[type=file]').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(original) });
  await action(page, name, 'Open');
  const panel = page.getByRole('complementary', { name: 'Preview' });
  await expect(panel.getByText(original, { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Details', exact: true }).click();
  await expect(panel.locator('section[aria-label="File information"]').getByText(name, { exact: true })).toBeVisible();
  await expect(panel.locator('section[aria-label="File information"]').getByText('text/plain', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Preview', exact: true }).click();
  await panel.getByRole('button', { name: 'Edit text', exact: true }).click();
  await panel.getByRole('textbox', { name: 'File text' }).fill(draft);
  const other = await context.newPage();
  await other.goto('/v1');
  await action(other, folder, 'Open');
  await other.locator('input[type=file]').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(changed) });
  await expect(other.getByRole('region', { name: 'Uploads' }).getByText('Uploaded', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Save text', exact: true }).click();
  await expect(panel.getByRole('alert')).toContainText('This file changed');
  await expect(panel.getByRole('textbox', { name: 'File text' })).toHaveValue(draft);
  await panel.getByRole('button', { name: 'Reload latest', exact: true }).click();
  await panel.getByRole('button', { name: 'Keep editing', exact: true }).click();
  await expect(panel.getByRole('textbox', { name: 'File text' })).toHaveValue(draft);
  await panel.getByRole('button', { name: 'Reload latest', exact: true }).click();
  await panel.getByRole('button', { name: 'Discard edits and reload', exact: true }).click();
  await expect(panel.getByText(changed, { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Edit text', exact: true }).click();
  await panel.getByRole('textbox', { name: 'File text' }).fill('Accepted browser edit');
  let releaseSave!: () => void;
  const holdSave = new Promise<void>(resolve => { releaseSave = resolve; });
  await page.route(/\/api\/files\/[^/]+\/content\?expectedVersion=/, async route => {
    await holdSave;
    await route.continue();
  }, { times: 1 });
  await panel.getByRole('button', { name: 'Save text', exact: true }).click();
  try {
    await expect(panel.getByRole('button', { name: 'Versions', exact: true })).toBeDisabled();
    await expect(panel.getByRole('button', { name: 'Close preview', exact: true })).toBeDisabled();
  } finally { releaseSave(); }
  await expect(panel.getByRole('textbox', { name: 'File text' })).toBeHidden();
  await expect(panel.getByText('Accepted browser edit', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Versions', exact: true }).click();
  await expect(panel.getByRole('link', { name: /Download version/ })).toHaveCount(3);
  await expect(panel.getByText('current', { exact: true })).toHaveCount(1);
  await other.close();
});

test('image, PDF, installed viewer and unsupported fallback stay usable within the viewport', async ({ page }, info) => {
  const folder = `${info.project.name} Preview media`;
  await signIn(page);
  await createFolder(page, folder);
  await action(page, folder, 'Open');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jG3cAAAAASUVORK5CYII=', 'base64');
  await page.locator('input[type=file]').setInputFiles([
    { name: 'acceptance.png', mimeType: 'image/png', buffer: png },
    { name: 'acceptance.pdf', mimeType: 'application/pdf', buffer: pdf() },
    { name: 'acceptance.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([1, 2, 3]) },
  ]);
  await expect(page.getByRole('region', { name: 'Uploads' }).getByText('Uploaded', { exact: true })).toHaveCount(3);
  const panel = page.getByRole('complementary', { name: 'Preview' });
  await action(page, 'acceptance.png', 'Open');
  const image = panel.getByRole('img', { name: 'acceptance.png', exact: true });
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(1);
  await panel.getByRole('button', { name: 'Close preview' }).click();
  await action(page, 'acceptance.pdf', 'Open');
  await expect(panel.locator('object[type="application/pdf"]')).toHaveAttribute('data', /\/api\/files\/.+\/content/);
  const box = (await panel.locator('object').boundingBox())!;
  expect(box.width).toBeGreaterThan(100);
  expect(box.height).toBeGreaterThan(100);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width + 1);
  await panel.getByRole('button', { name: 'Close preview' }).click();
  await action(page, 'acceptance.bin', 'Open');
  await expect(panel.getByText(/No preview for application\/octet-stream/)).toBeVisible();
  await expect(panel.getByRole('link', { name: 'Download', exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Close preview' }).click();
  await removePluginInstalls(page, 'image-viewer');
  if (page.viewportSize()!.width < 768) await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.getByRole('button', { name: 'Manage Acceptance Drive', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Space plugins', exact: true }).click();
  const plugins = page.getByRole('dialog', { name: 'Plugins', exact: true });
  await plugins.getByRole('button', { name: 'Personal installs', exact: true }).click();
  await installFromCard(page, 'Image Viewer');
  await expect(plugins.locator('section').filter({ has: page.getByRole('heading', { name: 'Image Viewer', exact: true }) }).getByRole('button', { name: 'Disable', exact: true })).toBeVisible();
  await plugins.getByRole('button', { name: 'Close', exact: true }).click();
  await action(page, 'acceptance.png', 'Open');
  await panel.getByRole('combobox', { name: 'Open with' }).selectOption({ label: 'Image Viewer' });
  const installedImage = page.frameLocator('iframe[title="Image Viewer"]').getByRole('img', { name: 'acceptance.png', exact: true });
  await expect(installedImage).toBeVisible();
  await expect.poll(() => installedImage.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('failed metadata, body and history reads each recover from the preview', async ({ page }, info) => {
  const folder = `${info.project.name} Preview retries`;
  const name = 'retry.txt';
  await signIn(page);
  await createFolder(page, folder);
  await action(page, folder, 'Open');
  await page.locator('input[type=file]').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from('Retry reads real bytes') });
  const panel = page.getByRole('complementary', { name: 'Preview' });
  for (const path of ['**/api/files/*', '**/api/files/*/versions/*/content*', '**/api/files/*/versions*']) {
    await page.route(path, route => route.abort('failed'), { times: 1 });
    await action(page, name, 'Open');
    if (path.endsWith('/versions*')) await panel.getByRole('button', { name: 'Versions', exact: true }).click();
    await panel.getByRole('button', { name: 'Retry preview', exact: true }).click();
    if (path.endsWith('/versions*')) await expect(panel.getByRole('link', { name: /Download version/ })).toHaveCount(1);
    else await expect(panel.getByText('Retry reads real bytes', { exact: true })).toBeVisible();
    await panel.getByRole('button', { name: 'Close preview' }).click();
  }
});

test('switching files during a real delayed metadata read cannot display the previous file details', async ({ page }, info) => {
  const folder = `${info.project.name} Preview identity`;
  await signIn(page);
  await createFolder(page, folder);
  await action(page, folder, 'Open');
  await page.locator('input[type=file]').setInputFiles([
    { name: 'a-first.txt', mimeType: 'text/plain', buffer: Buffer.from('First file contents') },
    { name: 'b-second.txt', mimeType: 'text/plain', buffer: Buffer.from('Second file contents') },
  ]);
  await expect(page.getByRole('region', { name: 'Uploads' }).getByText('Uploaded', { exact: true })).toHaveCount(2);
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  let started!: (request: Request) => void;
  const waiting = new Promise<Request>(resolve => { started = resolve; });
  await page.route('**/api/files/*', async route => {
    started(route.request());
    await delayed;
    await route.continue();
  }, { times: 1 });
  await action(page, 'a-first.txt', 'Open');
  const stale = await waiting;
  const panel = page.getByRole('complementary', { name: 'Preview' });
  try {
    await panel.getByRole('button', { name: 'Next file', exact: true }).click();
    await expect(panel.getByText('Second file contents', { exact: true })).toBeVisible();
  } finally { release(); }
  // Wait until the stale a-first metadata has fully arrived, so the assertions below see the race resolved.
  await (await stale.response())?.finished();
  await expect(panel.getByRole('heading', { name: 'b-second.txt', exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Details', exact: true }).click();
  await expect(panel.locator('section[aria-label="File information"]').getByText('b-second.txt', { exact: true })).toBeVisible();
  await expect(panel.locator('section[aria-label="File information"]').getByText('a-first.txt', { exact: true })).toBeHidden();
  await panel.getByRole('button', { name: 'Versions', exact: true }).click();
  await expect(panel.getByRole('link', { name: /Download version/ })).toHaveCount(1);
});

test('a seek reads only the range it asks for, from the stored file', async ({ page }, info) => {
  const folder = `${info.project.name} Preview ranges`;
  await signIn(page);
  await createFolder(page, folder);
  await action(page, folder, 'Open');
  // Larger than one stream chunk (1 MiB), so a slice past the first chunk is exercised.
  const bytes = Buffer.alloc(3 * 1024 * 1024 + 17, 0);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) & 0xff;
  await page.locator('input[type=file]').setInputFiles({ name: 'acceptance-seek.mp4', mimeType: 'video/mp4', buffer: bytes });
  await expect(page.getByRole('region', { name: 'Uploads' }).getByText('Uploaded', { exact: true })).toBeVisible();
  let listingUrl: string | undefined = '/api/folders/root/folders';
  let folderId: string | undefined;
  while (listingUrl && !folderId) {
    const response: APIResponse = await page.request.get(listingUrl);
    folderId = (await response.json() as { name: string; id: string }[]).find(row => row.name === folder)?.id;
    listingUrl = response.headers().link?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
  }
  const files: { name: string; id: string }[] = await (await page.request.get(`/api/folders/${folderId}/files`)).json();
  const url = `/api/files/${files.find(row => row.name === 'acceptance-seek.mp4')!.id}/content`;

  const whole = await page.request.get(url);
  expect(whole.status()).toBe(200);
  expect(whole.headers()['accept-ranges']).toBe('bytes');
  expect(whole.headers()['content-disposition']).toMatch(/^inline;/);
  expect(Buffer.compare(await whole.body(), bytes)).toBe(0);
  const etag = whole.headers().etag!;
  expect(etag).toBe(`"${createHash('sha256').update(bytes).digest('hex')}"`);

  const start = 2 * 1024 * 1024 + 5;
  const seek = await page.request.get(url, { headers: { Range: `bytes=${start}-${start + 999}` } });
  expect(seek.status()).toBe(206);
  expect(seek.headers()['content-range']).toBe(`bytes ${start}-${start + 999}/${bytes.length}`);
  expect(Buffer.compare(await seek.body(), bytes.subarray(start, start + 1000))).toBe(0);

  const tail = await page.request.get(url, { headers: { Range: 'bytes=-10', 'If-Range': etag } });
  expect(tail.status()).toBe(206);
  expect(Buffer.compare(await tail.body(), bytes.subarray(bytes.length - 10))).toBe(0);

  const past = await page.request.get(url, { headers: { Range: `bytes=${bytes.length}-` } });
  expect(past.status()).toBe(416);
  expect(past.headers()['content-range']).toBe(`bytes */${bytes.length}`);

  const head = await page.request.head(url);
  expect(head.status()).toBe(200);
  expect(head.headers()['content-length']).toBe(String(bytes.length));
});
