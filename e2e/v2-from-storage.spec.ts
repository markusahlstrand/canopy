import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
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
async function storage(page: Page, answer: (r: Route, asked: URL, from: number) => unknown, source: Mock['source'] = { provider: 'canopy.s3', canUpload: true }, plugins: object[] = []) {
  await mockDrive(page, { source, plugins, files: { docs: [...sampleFiles, ...kept] } as Mock['files'] });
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

// A minute of a test picture, stored in a piece for every two seconds and no index, as a camera does.
const MINUTE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures/pieces.mp4'));
/** Twenty times over, each a minute later than the last, so that it is not all fetched at once. */
const PIECES = (() => {
  const start = MINUTE.indexOf('moof') - 4;
  const ticks = MINUTE.readBigUInt64BE(MINUTE.indexOf('tfdt', MINUTE.indexOf('tfdt') + 4) + 8);
  return Buffer.concat([MINUTE.subarray(0, start), ...Array.from({ length: 20 }, (_, minute) => {
    const pieces = Buffer.from(MINUTE.subarray(start));
    for (let at = 0; (at = pieces.indexOf('tfdt', at) + 4) > 3; ) pieces.writeBigUInt64BE(pieces.readBigUInt64BE(at + 4) + (BigInt(minute) * 30n * ticks), at + 4);
    return pieces;
  })]);
})();
/** A storage of its own, on another address, that keeps to its links: each is good for `good` milliseconds. */
type Other = {
  film?: Buffer;
  /** A page may read what it gives. */
  readable?: boolean;
  refuses?: (link: number, from: number) => boolean;
  plugins?: object[];
};
async function realStorage(page: Page, good: number, parts = true, { film = PIECES, readable = true, refuses, plugins }: Other = {}) {
  const seen = { links: 0, refused: 0, ranges: [] as [number, number][], down: false };
  const until = new Map<string, number>();
  const server = createServer((req, res) => {
    const link = new URL(req.url!, 'http://x').searchParams.get('link')!;
    if (readable) res.setHeader('access-control-allow-origin', '*');
    if (seen.down || Date.now() > (until.get(link) ?? 0)) return ((seen.refused += 1), void res.writeHead(403).end());
    const range = parts && /bytes=(\d+)-(\d+)?/.exec(req.headers.range ?? '');
    const from = Number((range && range[1]) || 0);
    if (refuses?.(Number(link), from)) return ((seen.refused += 1), void res.writeHead(403).end());
    const to = Math.min(film.length, Number((range && range[2]) || film.length) + 1);
    if (range) seen.ranges.push([from, to]);
    res.writeHead(range ? 206 : 200, {
      'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': to - from,
      ...(range && { 'content-range': `bytes ${from}-${to - 1}/${film.length}` }),
    });
    res.end(film.subarray(from, to));
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const { port } = server.address() as AddressInfo;
  await storage(page, (r) => {
    const link = String(++seen.links);
    until.set(link, Date.now() + good);
    return r.fulfill({ status: 302, headers: { location: `http://127.0.0.1:${port}/film?link=${link}` } });
  }, undefined, plugins);
  return { ...seen, get links() { return seen.links; }, get refused() { return seen.refused; }, ranges: seen.ranges, fail: (down = true) => (seen.down = down), close: () => server.close() };
}

test('a film stored in pieces starts at once, goes to any moment, and plays on past its links', async ({ page }) => {
  const from = await realStorage(page, 2500);
  await openFile(page, 'G 2026-03-25.mp4');
  const video = page.locator('video');
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThan(1);
  expect(await video.evaluate((el: HTMLVideoElement) => Math.round(el.duration))).toBe(1200);
  await shot(page, 'pieces');
  await video.evaluate((el: HTMLVideoElement) => ((el.muted = true), el.play()));
  await expect.poll(() => seconds(page), { timeout: 15_000 }).toBeGreaterThan(3.5);
  // Far ahead, once the first link is of no more use.
  await video.evaluate((el: HTMLVideoElement) => (el.currentTime = 841));
  await expect.poll(() => seconds(page), { timeout: 15_000 }).toBeGreaterThan(842);
  await shot(page, 'pieces-far');
  // Two at once, the second to what is still held when the first is asked for.
  await video.evaluate(async (el: HTMLVideoElement) => {
    const held = el.currentTime;
    el.currentTime = 300;
    await new Promise((r) => setTimeout(r, 40));
    el.currentTime = held;
  });
  await expect.poll(() => seconds(page), { timeout: 15_000 }).toBeGreaterThan(845);
  // And back to what was let go of.
  await video.evaluate((el: HTMLVideoElement) => (el.currentTime = 12));
  await expect.poll(() => seconds(page), { timeout: 15_000 }).toBeGreaterThan(13);
  expect(await seconds(page)).toBeLessThan(40);
  expect(from.links).toBeGreaterThan(1);
  expect(from.refused).toBeGreaterThan(0);
  // Not by way of every piece, of which there are six hundred.
  expect(from.ranges.length).toBeLessThan(60);
  // To its very end, and from the start again.
  await video.evaluate((el: HTMLVideoElement) => (el.currentTime = 1198.5));
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.ended), { timeout: 15_000 }).toBe(true);
  await video.evaluate((el: HTMLVideoElement) => ((el.currentTime = 0), el.play()));
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => !el.ended && el.currentTime > 0.5 && el.currentTime < 20), { timeout: 15_000 }).toBe(true);
  await expect(page.getByRole('alert')).toHaveCount(0);
  from.close();
});

test('a film in pieces says so when the storage is gone', async ({ page }) => {
  const from = await realStorage(page, 60_000);
  await openFile(page, 'G 2026-03-25.mp4');
  await expect.poll(() => page.locator('video').evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThan(1);
  from.fail();
  await page.locator('video').evaluate((el: HTMLVideoElement) => (el.currentTime = 645));
  await expect(page.locator('.at-source').getByRole('alert')).toContainText('Your storage could not be reached', { timeout: 20_000 });
  // Tried again, it goes on from there.
  from.fail(false);
  await page.locator('.at-source').getByRole('button', { name: 'Try again' }).click();
  await expect.poll(() => page.locator('video').evaluate((el: HTMLVideoElement) => (el.readyState > 1 ? Math.round(el.currentTime) : 0))).toBe(645);
  from.close();
});

test('a film in pieces is left to the browser where the storage gives no parts of a file', async ({ page }) => {
  const from = await realStorage(page, 60_000, false);
  await openFile(page, 'G 2026-03-25.mp4');
  const video = page.locator('video');
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState), { timeout: 15_000 }).toBeGreaterThan(1);
  expect(await video.evaluate((el: HTMLVideoElement) => el.currentSrc)).toContain('/film?link=');
  from.close();
});

const example = (name: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../examples/plugins/video-player', name), 'utf8');
/** The example player, added by the person and used for `kinds`. */
async function ownPlayer(page: Page, kinds: string[]) {
  const manifest = example('canopy.json');
  await page.route('**/api/plugins/own/code/**', (r) => r.fulfill({ contentType: 'text/javascript', body: example('index.js') }));
  return [{ id: 'own', plugin_id: 'video-player', principal: 'ada', enabled: 1, manifest_json: manifest, granted_capabilities: JSON.stringify(JSON.parse(manifest).capabilities), used_for_json: JSON.stringify(kinds), source_sha256: 'a', updated_at: at }];
}

test('a player of one’s own plays a film kept only in the storage, and goes on when its link has run out', async ({ page }) => {
  const said: string[] = [];
  page.on('console', (m) => said.push(m.text()));
  // Only its start by the first link.
  const from = await realStorage(page, 60_000, true, { film: FILM, plugins: await ownPlayer(page, ['.mp4']), refuses: (link, start) => link === 1 && start > 0 });
  await openFile(page, 'G 2026-03-25.mp4');
  const inside = page.locator('.at-source').frameLocator('iframe');
  const video = inside.locator('video');
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThan(0);
  await shot(page, 'own-player');
  // A link that is spent, in the middle of it.
  await video.evaluate((el: HTMLVideoElement) => ((el.muted = true), (el.currentTime = 3), el.play()));
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime), { timeout: 15_000 }).toBeGreaterThan(3.5);
  await video.evaluate((el: HTMLVideoElement) => {
    el.src = el.src.replace(/link=.*/, 'link=0');
  });
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime), { timeout: 15_000 }).toBeGreaterThan(5);
  expect(from.links).toBeGreaterThan(1);
  expect(from.refused).toBeGreaterThan(0);
  // From this one file: nothing beside it, and nothing by any other way.
  const tried = await video.evaluate(async (el: HTMLVideoElement) => {
    const stopped = (what: () => unknown) =>
      new Promise((done) => {
        document.addEventListener('securitypolicyviolation', (e) => done(e.effectiveDirective), { once: true });
        setTimeout(() => done('not stopped'), 5000);
        what();
      });
    return [
      await stopped(() => (document.createElement('video').src = el.src.replace('/film?', '/other?'))),
      await stopped(() => fetch(el.src).catch(() => {})),
    ];
  });
  expect(tried).toEqual(['media-src', 'connect-src']);
  // The link is shown nowhere.
  expect(await page.locator('.at-source iframe').getAttribute('srcdoc')).not.toContain('link=');
  expect(said.filter((line) => !line.includes('Content Security Policy') && line.includes('link='))).toEqual([]);
  from.close();
});

test('it is chosen under “Open with”, and what it cannot play stays with Canopy’s own', async ({ page }) => {
  const own = await ownPlayer(page, []);
  const from = await realStorage(page, 60_000, true, { plugins: own });
  await openFile(page, 'G 2026-03-25.mp4');
  await expect.poll(() => page.locator('.at-source video').evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThan(1);
  await page.getByRole('button', { name: /^(Actions|More)/ }).last().click();
  await page.getByRole('menuitem', { name: 'Open with…' }).click();
  await page.getByRole('radio', { name: /Video Player/ }).check();
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  // In pieces.
  await expect(page.locator('.at-source p[role=status]')).toContainText('stored in many small pieces, which Video Player cannot play');
  await expect(page.locator('.at-source iframe')).toHaveCount(0);
  await expect.poll(() => page.locator('.at-source video').evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThan(1);
  expect(await page.locator('.at-source video').evaluate((el: HTMLVideoElement) => Math.round(el.duration))).toBe(1200);
  await shot(page, 'own-player-pieces');
  from.close();
});

test('where the storage lets no page read a file, Canopy’s own player shows it', async ({ page }) => {
  const from = await realStorage(page, 60_000, true, { film: FILM, readable: false, plugins: await ownPlayer(page, ['.mp4']) });
  await openFile(page, 'G 2026-03-25.mp4');
  await expect(page.locator('.at-source p[role=status]')).toContainText('no link that Video Player can use');
  await expect.poll(() => page.locator('.at-source video').evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThan(0);
  from.close();
});

test('a player of one’s own is given nothing where Canopy refuses', async ({ page }) => {
  await storage(page, (r) => problem(r, 409, { code: 'conflict', reason: 'source_credential_refused', detail: 'x' }), undefined, await ownPlayer(page, ['.mp4']));
  await openFile(page, 'G 2026-03-25.mp4');
  await expect(page.locator('.at-source').getByRole('alert')).toContainText('refused the connection’s key');
  await expect(page.locator('.at-source iframe')).toHaveCount(0);
});
