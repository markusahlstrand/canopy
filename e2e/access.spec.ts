import { test, expect, type APIRequestContext } from '@playwright/test';
import { signIn, upload } from './support';

test('someone in one space can neither find nor open what is in another', async ({ page, browser }, info) => {
  const word = `secret${info.project.name}${Date.now().toString(36)}`;
  await signIn(page);
  const name = `${info.project.name} Closed ${Date.now().toString(36)}`;
  const slug = name.toLowerCase().replaceAll(' ', '-');
  expect((await page.request.post('/api/sites', { data: { name, slug } })).ok()).toBe(true);
  const sites = async () => ((await (await page.request.get('/api/sites')).json()) as { slug: string }[]).map((s) => s.slug);
  await expect.poll(sites, { timeout: 15_000 }).toContain(slug);
  const kept = await page.request.post(`/api/folders/root/content?name=${word}.txt`, { data: word, headers: { 'x-site': slug, 'content-type': 'text/plain' } });
  const { id } = (await kept.json()) as { id: string };

  // Someone who is let into the first space only.
  await page.goto('/settings/spaces/' + (await sites()).find((s) => s !== slug && s.startsWith('local-drive')));
  const people = page.getByRole('region', { name: 'People' });
  await people.getByRole('button', { name: 'Invite' }).click();
  const dialog = page.getByRole('dialog', { name: /^Invite to/ });
  await dialog.getByLabel('Email').fill(`${info.project.name}-restricted@canopy.test`);
  await dialog.getByRole('button', { name: 'Make a link' }).click();
  const link = await dialog.getByRole('textbox', { name: 'Invitation link' }).inputValue();
  const context = await browser.newContext();
  try {
    const who = await context.newPage();
    await who.goto(link);
    await who.getByRole('link', { name: new RegExp(`${info.project.name} restricted`) }).click();
    await expect(who).toHaveURL(/\/documents\?space=/);
    const theirs = (await (await who.request.get('/api/sites')).json()) as { slug: string }[];
    expect(theirs.map((s) => s.slug)).not.toContain(slug);
    // They are signed in and may search their own space, so what follows is a refusal and not a missing session.
    expect((await who.request.get(`/api/search?term=${word}`)).status()).toBe(200);
    expect((await who.request.get(`/api/search?term=${word}`, { headers: { 'x-site': slug } })).status()).toBe(401);
    expect((await who.request.get(`/api/files/${id}/content?site=${slug}`)).status()).toBe(401);
    await who.goto(`/documents?space=${slug}&file=${id}`);
    await expect(who.locator('#page')).not.toContainText(word);
  } finally {
    await context.close();
  }
});

/** A WebDAV client: a name and a password, no session. */
const dav = (request: APIRequestContext, secret: string) => (path: string, method: string, data?: string) =>
  request.fetch(path, { method, data, headers: { authorization: `Basic ${Buffer.from('client:' + secret).toString('base64')}`, Depth: '1' } });

test('WebDAV takes an app password until it is revoked, and nothing else', async ({ page, playwright, baseURL }, info) => {
  await signIn(page);
  const name = `${info.project.name}-${Date.now().toString(36)}`;
  await upload(page, `${name}-page.txt`, 'Written on the page');
  const made = (await (await page.request.post('/api/app-passwords', { data: { name } })).json()) as { id: string; password: string };
  // Without the page's cookies.
  const outside = await playwright.request.newContext({ baseURL });
  try {
    expect((await dav(outside, 'canopy_wrong')('/dav/', 'PROPFIND')).status()).toBe(401);
    const client = dav(outside, made.password);
    const root = '/dav/' + encodeURIComponent('Acceptance Drive') + '/';
    expect(decodeURIComponent(await (await client('/dav/', 'PROPFIND')).text())).toContain('/dav/Acceptance Drive/');
    expect(await (await client(`${root}${name}-page.txt`, 'GET')).text()).toBe('Written on the page');
    expect((await client(`${root}${name}-dav.txt`, 'PUT', 'Written by a client')).status()).toBe(201);
    const files = (await (await page.request.get('/api/folders/root/files?limit=200')).json()) as { name: string }[];
    expect(files.map((f) => f.name)).toContain(`${name}-dav.txt`);
    expect((await page.request.delete('/api/app-passwords/' + made.id)).ok()).toBe(true);
    expect((await client('/dav/', 'PROPFIND')).status()).toBe(401);
  } finally {
    await outside.dispose();
  }
});
