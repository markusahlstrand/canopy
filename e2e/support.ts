import { expect, type Locator, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

export async function signIn(page: Page) {
  await page.goto('/');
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
