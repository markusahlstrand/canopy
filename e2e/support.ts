import { expect, type Locator, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

export async function signIn(page: Page) {
  await page.goto('/v1');
  await page.getByRole('link', { name: 'Sign in', exact: true }).click();
  await page.getByRole('link', { name: /Local Owner/ }).click();
  await expect(page.getByRole('button', { name: 'Spaces, current: Acceptance Drive' })).toBeVisible();
}
/** The account menu sits at the foot of the rail, which a phone keeps in its navigation sheet. */
export async function openAccountMenu(page: Page) {
  if (page.viewportSize()!.width < 768) await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.locator('sub-user-menu').locator('visible=true').getByRole('button').first().click();
}
/** v2 keeps sections, filters and the account in a drawer at 940px and below. */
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
export async function nav(page: Page, name: string) {
  if (page.viewportSize()!.width < 768) {
    await page.getByRole('button', { name: 'Open navigation' }).click();
  }
  await page.getByRole('button', { name, exact: true }).click();
}
/** Changes show before they are saved; wait for the server to have them. */
export async function saved(page: Page) {
  await expect(page.getByRole('status', { name: 'Save status' })).not.toContainText('Saving');
}
export async function createFolder(page: Page, name: string) {
  if (page.viewportSize()!.width < 768) {
    await page.getByRole('button', { name: 'Open navigation' }).click();
  }
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('menuitem', { name: 'New folder' }).click();
  const dialog = page.getByRole('dialog', { name: 'New folder' });
  await dialog.getByRole('textbox').fill(name);
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(dialog).toBeHidden();
  await revealRow(page, name);
}
export async function revealRow(page: Page, name: string) {
  const row = page.getByRole('button', { name: `Actions for ${name}`, exact: true });
  // Shared acceptance runs naturally outgrow the first real listing page.
  for (let count = 0; count < 100 && !await row.isVisible(); count++) {
    const more = page.getByRole('button', { name: /^Load more (folders|files)$/ }).first();
    await expect.poll(async () => await row.isVisible() || await more.isVisible()).toBe(true);
    if (await row.isVisible()) break;
    await more.click();
    await expect.poll(async () => await row.isVisible() ||
      await page.getByRole('button', { name: /^Loading (folders|files)…$/ }).count() === 0).toBe(true);
  }
  await expect(row).toBeVisible();
}
export async function action(page: Page, name: string, action: string) {
  await revealRow(page, name);
  await page.getByRole('button', { name: `Actions for ${name}`, exact: true }).click();
  await page.getByRole('menuitem', { name: action, exact: true }).click();
}
export async function rename(page: Page, name: string, next: string, folder = false) {
  await action(page, name, 'Rename');
  const dialog = page.getByRole('dialog', { name: folder ? 'Rename folder' : 'Rename file' });
  await dialog.getByRole('textbox').fill(next);
  await dialog.getByRole('button', { name: 'Rename', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('button', { name: `Actions for ${next}`, exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: `Actions for ${name}`, exact: true })).toBeHidden();
  await saved(page);
}
export async function upload(page: Page, name: string, content: string) {
  // A replacement keeps its row, so the row alone cannot show that the bytes landed.
  const stored = page.waitForResponse(response => response.request().method() === 'POST' &&
    new URL(response.url()).pathname.endsWith('/content') && new URL(response.url()).searchParams.get('name') === name);
  await page.locator('input[type=file]').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(content) });
  expect((await stored).ok()).toBe(true);
  await revealRow(page, name);
}
export async function downloaded(page: Page, name: string, content: string) {
  const download = page.waitForEvent('download');
  await action(page, name, 'Download');
  const result = await download;
  expect(result.suggestedFilename()).toBe(name);
  expect(await readFile((await result.path())!, 'utf8')).toBe(content);
}

/** Catalog cards hide installs that exist, and both viewports share one server: start from none. */
export async function removePluginInstalls(page: Page, pluginId: string) {
  const { plugins } = await (await page.request.get('/api/plugins')).json() as { plugins: { id: string; plugin_id: string }[] };
  for (const row of plugins.filter(row => row.plugin_id === pluginId)) expect((await page.request.delete(`/api/plugins/${row.id}`)).ok()).toBe(true);
}
/** Install a catalog plugin from its card in the open Plugins dialog, through the access confirmation. */
export async function installFromCard(page: Page, name: string, button = 'Install') {
  const card = page.getByRole('dialog', { name: 'Plugins', exact: true }).getByRole('region', { name, exact: true });
  await card.getByRole('button', { name: button, exact: true }).click();
  await card.getByRole('group', { name: `Confirm ${name}` }).getByRole('button', { name: 'Confirm install', exact: true }).click();
  await expect(card.getByRole('group', { name: `Confirm ${name}` })).toBeHidden();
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
