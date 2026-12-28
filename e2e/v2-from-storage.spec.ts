import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page, type Route } from '@playwright/test';
import { mockDrive, sampleFiles, type Mock } from './documents-mock';

/** With `V2_SHOTS=<dir>` each state is kept as a picture, to look at. */
const shot = async (page: Page, name: string) => {
  if (process.env.V2_SHOTS) await page.screenshot({ path: join(process.env.V2_SHOTS, `${name}-${test.info().project.name}.png`) });
};
// Eight seconds of a test picture and a tone, made for this. The browser goes by what is in it, not by its name.
const FILM = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures/film.webm'));
const at = '2026-12-28T10:00:00Z';
const only = (id: string, name: string) => ({ id, name, updated_at: at, size: 1.1 * 1024 ** 3, noCopy: true });
const kept = [only('film', 'G 2026-03-25.mp4'), only('odd', 'Archive.zip'), only('deed', 'Deed.pdf')];

/** What the open route leads to. The worker redirects to the storage; here it answers as the storage does. */
async function storage(page: Page, answer: (r: Route, asked: URL, from: number) => unknown, source: Mock['source'] = { provider: 'canopy.s3', canUpload: true }) {
  await mockDrive(page, { source, files: { docs: [...sampleFiles, ...kept] } as Mock['files'] });
  const asked: URL[] = [];
  await page.route(/\/api\/files\/[^/]+\/open\?/, (r) => {
    const url = new URL(r.request().url());
    asked.push(url);
    return answer(r, url, Number(/bytes=(\d+)-/.exec(r.request().headers().range ?? '')?.[1] ?? 0));
  });
  await page.goto('/documents?space=home&folder=docs');
  return asked;
}
/** `to`: how much of the film one answer holds. */
const part = (r: Route, from: number, to = FILM.length) =>
  r.fulfill({
    status: 206,
    headers: { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-range': `bytes ${from}-${Math.min(to, FILM.length) - 1}/${FILM.length}` },
    body: FILM.subarray(from, to),
  });
const openFile = (page: Page, name: string) => page.getByRole('link', { name }).first().click();
const problem = (r: Route, status: number, body: object) => r.fulfill({ status, contentType: 'application/problem+json', json: body });
const seconds = (page: Page) => page.locator('video').evaluate((el: HTMLVideoElement) => el.currentTime);

test('a film kept only in the storage plays in the panel, and goes on when its link has run out', async ({ page }) => {
  const HALF = Math.floor(FILM.length / 2);
  let spent = false;
  const asked = await storage(page, (r, url, from) => {
    // The first link gives half the film and is then of no more use.
    if (url.searchParams.has('link')) return part(r, from);
    if (from >= HALF) return ((spent = true), r.fulfill({ status: 403, body: '' }));
    return part(r, from, HALF);
  });
  await openFile(page, 'G 2026-03-25.mp4');
  const video = page.locator('video');
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThan(0);
  await shot(page, 'film');
  expect(asked[0]!.searchParams.get('disposition')).toBe('inline');
  expect(asked[0]!.searchParams.get('site')).toBe('home');
  // A phone plays it where it is, not over everything.
  expect(await video.evaluate((el: HTMLVideoElement) => el.playsInline)).toBe(true);
  expect(await page.locator('#page').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

  await video.evaluate((el: HTMLVideoElement) => ((el.muted = true), (el.playbackRate = 2), el.play()));
  await expect.poll(() => spent, { timeout: 15_000 }).toBe(true);
  await expect.poll(() => seconds(page), { timeout: 15_000 }).toBeGreaterThan(6);
  expect(await video.evaluate((el: HTMLVideoElement) => el.playbackRate)).toBe(2);
  expect(asked.some((url) => url.searchParams.has('link'))).toBe(true);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('says why a film can not be played, and tries again when asked', async ({ page }) => {
  let refuse: undefined | [number, object] = [404, { code: 'not_found', detail: 'The file could not be opened.' }];
  await storage(page, (r, _, from) => (refuse ? problem(r, ...refuse) : part(r, from)));
  await openFile(page, 'G 2026-03-25.mp4');
  const alert = page.locator('.at-source').getByRole('alert');
  await expect(alert).toContainText('that is not switched on');
  // No link is to be had, so neither is a download.
  await expect(page.locator('.at-source').getByRole('link', { name: 'Download' })).toHaveCount(0);
  await shot(page, 'film-off');

  refuse = [409, { code: 'conflict', reason: 'source_presign_unsupported', detail: 'The file could not be opened.' }];
  await page.reload();
  await expect(alert).toContainText('Connect it again in the space’s settings');
  refuse = undefined;
  await alert.getByRole('button', { name: 'Try again' }).click();
  await expect(page.locator('video')).toBeVisible();
  await expect.poll(() => page.locator('video').evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThan(0);
  await expect(alert).toHaveCount(0);
});

test('a file no browser plays is offered as a download', async ({ page }) => {
  await storage(page, (r) => r.fulfill({ status: 200, contentType: 'video/mp4', body: 'no film at all' }));
  await openFile(page, 'G 2026-03-25.mp4');
  await expect(page.locator('.at-source').getByRole('alert')).toContainText('Your browser could not show this file');
  await expect(page.locator('.at-source').getByRole('link', { name: 'Download' })).toHaveAttribute('href', '/api/files/film/open?site=home');
});

test('another document kept there opens from the storage, and nothing is asked before that', async ({ page }) => {
  const asked = await storage(page, (r, _, from) => part(r, from));
  await page.goto('/documents?space=home&file=deed');
  await expect(page.getByText('Canopy holds no copy of this document')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open in a new tab' })).toHaveAttribute('href', '/api/files/deed/open?site=home&disposition=inline');
  await shot(page, 'deed');
  await page.goto('/documents?space=home&file=odd');
  await expect(page.locator('.at-source').getByRole('link', { name: 'Download' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open in a new tab' })).toHaveCount(0);
  expect(asked).toHaveLength(0);
});

test('a source that opens nothing says there is nothing to show', async ({ page }) => {
  await storage(page, (r, _, from) => part(r, from), { provider: 'canopy.a3doc', canUpload: true });
  await page.goto('/documents?space=home&file=film');
  await expect(page.getByText('No stored content available.')).toBeVisible();
  await expect(page.locator('video')).toHaveCount(0);
});
