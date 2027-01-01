import { expect, request, type Locator, type Page } from '@playwright/test';
import { issuerPort, workerOrigin } from '../scripts/acceptance-ports.mjs';

export async function signIn(page: Page) {
  await page.goto('/');
  await page.getByText('Sign in to Canopy').click();
  await page.getByRole('link', { name: /Local Owner/ }).click();
  await expect(page.getByRole('button', { name: 'New', exact: true })).toBeVisible();
}
/** Straight to the server, in the space its address leads to. */
export async function createFolder(page: Page, name: string) {
  const made = await page.request.post('/api/folders/root/folders', { data: { name } });
  expect(made.ok(), await made.text()).toBe(true);
}
export async function upload(page: Page, name: string, content: string) {
  const stored = await page.request.post('/api/folders/root/content?name=' + encodeURIComponent(name), { data: content, headers: { 'content-type': 'text/plain' } });
  expect(stored.ok(), await stored.text()).toBe(true);
}
/** Canopy keeps sections, filters and the account in a drawer at 940px and below. */
export async function v2Menu(page: Page) {
  if (page.viewportSize()!.width > 940) return;
  const menu = page.getByRole('button', { name: 'Open navigation' });
  if ((await menu.getAttribute('aria-expanded')) !== 'true') await menu.click();
}
/** New is in the sidebar, and on a phone a sheet above the tabs. */
export async function openNew(page: Page) {
  await page.getByRole('button', { name: 'New', exact: true }).click();
}
/** What an open New offers. */
export const newItems = (page: Page) =>
  page.viewportSize()!.width > 940 ? page.getByRole('menuitem') : page.getByRole('dialog', { name: 'New', exact: true }).getByRole('listitem').getByRole('button');
export const newItem = (page: Page, name: string) => newItems(page).filter({ hasText: new RegExp(`^\\s*${name}\\s*$`) });
/** Which spaces the pages show: All, Personal or Work. */
export async function showSpaces(page: Page, group: string) {
  await v2Menu(page);
  await page.getByRole('button', { name: /^Show spaces:/ }).click();
  await page.getByRole('menuitemcheckbox', { name: group, exact: true }).click();
}

/** A click in the v2 list opens beside it. This goes on to the file's whole page, without a reload. */
export async function filePage(link: Locator) {
  await link.evaluate((a: HTMLAnchorElement) => {
    history.pushState(null, '', a.href);
    dispatchEvent(new PopStateEvent('popstate'));
  });
}

/**
 * A pretend server for connecting: the platform's form is another site, so a test says when it was
 * sent (`next`), and the page finds out by asking, as it does for real.
 */
export async function connects(page: Page, prefix: '/source' | '/messages') {
  type One = { id: string; kind: string; provider: string; label: string; state: string; form: boolean; formUrl: string | null; codeUrl: string | null; error: string | null; sourceId: string | null; createdAt: string };
  const all: One[] = [];
  const started: Record<string, unknown>[] = [], codes: Record<string, unknown>[] = [], sites: string[] = [];
  const answer = { code: null as null | { status: number; detail: string }, start: null as null | { status: number; detail: string } };
  await page.route(`**/api${prefix}/connects`, (r) => {
    if (r.request().method() !== 'POST') return r.fulfill({ json: { connects: all } });
    if (answer.start) return r.fulfill({ status: answer.start.status, json: { detail: answer.start.detail } });
    const body = r.request().postDataJSON() as { provider: string; stored?: boolean };
    started.push(body);
    sites.push(r.request().headers()['x-site'] ?? '');
    const id = 'r' + started.length;
    all.unshift({ id, kind: prefix === '/source' ? 'files' : 'messages', provider: body.provider, label: 'x', state: body.stored ? 'binding' : 'form', form: !body.stored,
      formUrl: body.stored ? null : 'https://platform.example/connect-credential/' + id, codeUrl: null, error: null, sourceId: null, createdAt: '2026-12-18T09:00:00Z' });
    return r.fulfill({ status: 201, json: all[0] });
  });
  await page.route(`**/api${prefix}/connects/*`, (r) => {
    const i = all.findIndex((c) => r.request().url().endsWith(c.id));
    if (i >= 0) all.splice(i, 1);
    return r.fulfill({ status: 204 });
  });
  await page.route(`**/api${prefix}/connects/*/code`, (r) => {
    codes.push(r.request().postDataJSON());
    if (answer.code) return r.fulfill({ status: answer.code.status, json: { detail: answer.code.detail } });
    Object.assign(all[0]!, { state: 'binding', codeUrl: null });
    return r.fulfill({ json: all[0] });
  });
  /** What the platform did since, with the newest one. */
  const next = (change: Partial<One>) => void Object.assign(all[0]!, { formUrl: null, ...change });
  return { all, started, codes, sites, answer, next };
}

/** An assistant signed in as the owner, as one is: a token of the sign-in, and `/api/mcp` for its tools. */
export async function assistant(page: Page) {
  const { issuer, resource } = { issuer: `http://127.0.0.1:${issuerPort}`, resource: `${workerOrigin}/api/mcp` };
  const minted = await page.request.post(`${issuer}/dev/token`, { data: { sub: 'dev|owner', audience: resource } });
  expect(minted.ok(), await minted.text()).toBe(true);
  const headers = { authorization: `Bearer ${((await minted.json()) as { access_token: string }).access_token}`, 'content-type': 'application/json' };
  // Of its own, so that the session of the page is not sent along.
  const apart = await request.newContext({ baseURL: workerOrigin, extraHTTPHeaders: headers });
  return {
    api: apart,
    tool: async (name: string, args: object) => {
      const answer = await apart.post('/api/mcp', { data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
      const { result } = (await answer.json()) as { result: { isError?: boolean; content: { text: string }[] } };
      return { refused: result.isError === true, text: result.content[0]!.text };
    },
  };
}
