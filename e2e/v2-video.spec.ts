import { readFileSync } from 'node:fs';
import { test, expect, type Locator, type Page } from '@playwright/test';
import { signIn } from './support';

// Against the real server. The clip was drawn for this test: twelve seconds, a bar that grows.
const clip = readFileSync(new URL('fixtures/clip.webm', import.meta.url));

test.beforeEach(async ({ page }) => {
  await signIn(page);
  const { plugins } = (await (await page.request.get('/api/plugins')).json()) as { plugins: { id: string }[] };
  for (const { id } of plugins) await page.request.delete('/api/plugins/' + id);
});
async function store(page: Page, name: string, data: Buffer, type: string) {
  const answer = await page.request.post('/api/folders/root/content?name=' + encodeURIComponent(name), { data, headers: { 'content-type': type } });
  expect(answer.ok()).toBe(true);
  return ((await answer.json()) as { id: string }).id;
}
const show = (page: Page, id: string) => page.goto('/documents?space=local-drive&file=' + id);
const preview = (page: Page) => page.locator('#page .preview');
/** Jumps to `at` and plays on from there. */
async function plays(video: Locator, at: number) {
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth)).toBe(160);
  await video.evaluate(async (v: HTMLVideoElement, to) => {
    v.muted = true;
    v.currentTime = to;
    await v.play();
  }, at);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(at + 0.3);
}

test('a video plays in the page and goes where one jumps to, whatever it is labelled', async ({ page }, info) => {
  const id = await store(page, `Bar ${info.project.name}.webm`, clip, 'application/octet-stream');
  const asked = page.waitForRequest((r) => r.url().includes(`/api/files/${id}/versions/`) && !!r.headers().range);
  await show(page, id);
  await asked;
  const video = preview(page).locator('video');
  await expect(video).toHaveJSProperty('playsInline', true);
  await plays(video, 8);
});

test('one the browser cannot read says so and can be downloaded', async ({ page }, info) => {
  const id = await store(page, `Odd ${info.project.name}.mp4`, Buffer.from('not a film'), 'video/mp4');
  await show(page, id);
  await expect(preview(page).getByRole('alert')).toContainText('This browser could not play the video.');
  await expect(preview(page).getByRole('link', { name: 'Download it' })).toHaveAttribute('download', `Odd ${info.project.name}.mp4`);
  await expect(preview(page).locator('video')).toHaveCount(0);
});
