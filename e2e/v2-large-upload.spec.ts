import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page, type Route } from '@playwright/test';
import { mockDrive, sampleFiles, type Mock } from './documents-mock';

/** With `V2_SHOTS=<dir>` each state is kept as a picture, to look at. */
const shot = async (page: Page, name: string) => {
  if (process.env.V2_SHOTS) await page.screenshot({ path: join(process.env.V2_SHOTS, `${name}-${test.info().project.name}.png`) });
};
const STORAGE = 'https://files.example';
const MiB = 1024 ** 2;
const connected = { provider: 'canopy.s3', canUpload: true };
const uploads = (page: Page) => page.getByRole('region', { name: 'Uploads' });
const problem = (r: Route, status: number, body: object) => r.fulfill({ status, contentType: 'application/problem+json', json: body });

/** The platform's side of an upload, and a storage that takes its parts. Nothing of it is Canopy's. */
async function storage(page: Page, files: NonNullable<Mock['files']>) {
  const world = {
    steps: [] as string[], parts: [] as number[], got: new Set<number>(), started: 0,
    /** Answers instead of the storage: a status, or gone. */
    fail: undefined as undefined | ((part: number) => 'drop' | undefined),
    refuse: undefined as undefined | ((step: string) => { status: number; body: object } | undefined),
    hold: undefined as undefined | Promise<void>,
    file: undefined as undefined | { name: string; size: number; contentType: string },
  };
  await page.route('**/api/source/upload/*', async (r) => {
    const step = r.request().url().split('/').pop()!;
    const body = r.request().postDataJSON();
    world.steps.push(step);
    const no = world.refuse?.(step);
    if (no) return problem(r, no.status, no.body);
    const count = world.file ? Math.ceil(world.file.size / (16 * MiB)) : 0;
    if (step === 'start') {
      world.started++;
      world.file = body;
      world.got.clear();
      return r.fulfill({ json: { sessionId: 's' + world.started, plan: { kind: 'multipart', partSize: 16 * MiB, partCount: Math.ceil(body.size / (16 * MiB)) } } });
    }
    if (step === 'parts')
      return r.fulfill({ json: { links: body.parts.map(({ number }: { number: number }) => ({ number, url: `${STORAGE}/films/${number}?sig=x`, expiresAt: new Date(Date.now() + 300_000).toISOString(), headers: {} })) } });
    if (step === 'status')
      return r.fulfill({ json: { kind: 'multipart', received: [...world.got].map((number) => ({ number, size: 16 * MiB })), missing: Array.from({ length: count }, (_, i) => i + 1).filter((n) => !world.got.has(n)) } });
    if (step === 'complete') {
      files.docs!.push({ id: 'film', name: world.file!.name, updated_at: '2026-12-26T10:00:00Z', size: world.file!.size } as never);
      return r.fulfill({ json: { itemId: 'Invoices/' + world.file!.name } });
    }
    return r.fulfill({ json: {} });
  });
  await page.route(STORAGE + '/**', async (r) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'PUT', 'access-control-allow-headers': '*', 'access-control-expose-headers': 'ETag' };
    if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
    const part = Number(new URL(r.request().url()).pathname.split('/').pop());
    await world.hold;
    if (world.fail?.(part)) return r.abort('connectionreset');
    world.parts.push(part);
    world.got.add(part);
    return r.fulfill({ status: 200, headers: { ...cors, etag: `"e${part}"` } }).catch(() => {});
  });
  return world;
}
const film = (name = 'Summer film.mp4', size = 40 * MiB) => {
  const path = join(mkdtempSync(join(tmpdir(), 'film-')), name);
  writeFileSync(path, Buffer.alloc(size, 1));
  return path;
};
async function open(page: Page, source: Mock['source'] = connected) {
  const files = { docs: [...sampleFiles] } as NonNullable<Mock['files']>;
  const log = await mockDrive(page, { source, files });
  const world = await storage(page, files);
  await page.goto('/documents?space=home&folder=docs');
  await expect(page.getByText('Reading list.txt').first()).toBeVisible();
  return { log, world };
}
const choose = (page: Page, ...paths: string[]) => page.locator('.documents input[type=file]').setInputFiles(paths);

test('a large file goes straight to the storage in parts, with how far it is, and is then in the folder', async ({ page }) => {
  const { log, world } = await open(page);
  let go = () => {};
  world.hold = new Promise((resolve) => (go = resolve));
  await choose(page, film());
  await expect(uploads(page)).toContainText('of 40 MB');
  await expect(page.getByRole('progressbar', { name: 'Upload of Summer film.mp4' })).toBeVisible();
  await shot(page, 'large-upload');
  go();
  await expect(uploads(page)).toContainText('1 of 1 uploaded');
  expect([...world.parts].sort()).toEqual([1, 2, 3]);
  expect(world.steps.filter((s) => s === 'start' || s === 'complete')).toEqual(['start', 'complete']);
  // Not a byte of it went through Canopy.
  expect(log.uploads).toEqual([]);
  await expect(page.getByText('Summer film.mp4').first()).toBeVisible();
  await expect(page.getByRole('progressbar')).toHaveCount(0);
});

test('a small file goes through Canopy as before, and does not wait for the large one', async ({ page }) => {
  const { log, world } = await open(page);
  const small = join(mkdtempSync(join(tmpdir(), 'note-')), 'Note.txt');
  writeFileSync(small, 'synthetic');
  await choose(page, film(), small);
  await expect(uploads(page)).toContainText('2 of 2 uploaded');
  expect(log.uploads).toEqual(['Note.txt']);
  await expect(uploads(page).locator('.upload-row').first()).toContainText('Note.txt');
  expect(world.started).toBe(1);
});

test('one that lost its connection goes on where it was, also after the page was loaded again', async ({ page }) => {
  test.setTimeout(90_000);
  const { world } = await open(page);
  const path = film();
  world.fail = (part) => (part === 3 ? 'drop' : undefined);
  await choose(page, path);
  await expect(uploads(page).getByRole('alert')).toContainText('What has arrived is kept', { timeout: 45_000 });
  await shot(page, 'large-upload-lost');
  await page.reload();
  await expect(page.getByText('Reading list.txt').first()).toBeVisible();
  world.fail = undefined;
  world.parts.length = 0;
  await choose(page, path);
  await expect(uploads(page)).toContainText('1 of 1 uploaded');
  expect(world.started).toBe(1);
  expect(world.parts).toEqual([3]);
});

test('one that ended meanwhile is started again', async ({ page }) => {
  test.setTimeout(90_000);
  const { world } = await open(page);
  world.fail = () => 'drop';
  await choose(page, film());
  await expect(uploads(page).getByRole('alert')).toBeVisible({ timeout: 45_000 });
  world.fail = undefined;
  let told = false;
  world.refuse = (step) => (step === 'status' && !told ? ((told = true), { status: 404, body: { code: 'not_found', reason: 'source_upload_expired' } }) : undefined);
  await page.getByRole('button', { name: 'Retry failed uploads' }).click();
  await expect(uploads(page)).toContainText('1 of 1 uploaded');
  expect(world.started).toBe(2);
});

test('it can be called off on its way', async ({ page }) => {
  const { world } = await open(page);
  world.hold = new Promise(() => {});
  await choose(page, film());
  await page.getByRole('button', { name: 'Cancel the upload of Summer film.mp4' }).click();
  await expect(uploads(page)).toContainText('Cancelled');
  await expect(uploads(page).getByRole('alert')).toHaveCount(0);
  expect(world.steps).toContain('abort');
  expect(world.steps).not.toContain('complete');
});

for (const [name, status, body, says] of [
  ['the platform has it switched off', 404, { code: 'not_found' }, 'not switched on yet'],
  ['the folder may only be read', 403, { code: 'forbidden', reason: 'source_write_refused' }, 'Allow uploads to the folder'],
  ['there is no key for it', 409, { code: 'conflict', reason: 'source_credential_refused' }, 'key for large uploads'],
  ['the name is taken', 409, { code: 'conflict', detail: "This folder already has a file called 'Summer film.mp4'. Give this one another name." }, 'already has a file called'],
] as const)
  test(`says so when ${name}`, async ({ page }) => {
    const { world } = await open(page);
    world.refuse = (step) => (step === 'start' ? { status, body } : undefined);
    await choose(page, film());
    await expect(uploads(page).getByRole('alert')).toContainText(says);
    await expect(page.getByRole('button', { name: 'Retry failed uploads' })).toHaveCount(0);
    expect(world.parts).toEqual([]);
    if (status === 404) await shot(page, 'large-upload-off');
  });

test('a space that keeps its files in Canopy takes a large file itself, and says how large one may be', async ({ page }) => {
  const { world } = await open(page, null);
  const sent: URL[] = [];
  await page.route('**/api/folders/*/content?*', (r) => {
    sent.push(new URL(r.request().url()));
    return r.fulfill({ status: 201, json: { id: 'film', folder_id: 'docs', name: 'Summer film.mp4', updated_at: '2026-12-29T10:00:00Z' } });
  });
  await choose(page, film(), film('Long film.mp4', 96 * MiB));
  await expect(uploads(page).getByRole('alert')).toContainText('up to 95 MB here. A space with its own storage takes larger ones.');
  await expect(uploads(page).getByRole('status')).toHaveText('1 of 2 uploaded · 1 failed');
  // Its size goes with it, so that it can be stored as it arrives.
  expect(sent.map((url) => [url.searchParams.get('name'), url.searchParams.get('size')])).toEqual([['Summer film.mp4', String(40 * MiB)]]);
  expect(world.steps).toEqual([]);
  await shot(page, 'large-upload-canopy');
});
