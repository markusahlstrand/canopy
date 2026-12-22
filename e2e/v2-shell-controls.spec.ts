import { test, expect } from '@playwright/test';
import { signIn, v2Menu } from './support';

// The sidebar as a rail (Ctrl/Cmd+B), light and dark from the account menu, and the activity list.

const run = (over: Record<string, unknown>) => ({
  id: 'r', kind: 'label', state: 'running', manual: false, file: { id: 'f1', name: 'Roof estimate.pdf', folderId: 'root' },
  startedAt: new Date(Date.now() - 120_000).toISOString(), updatedAt: new Date().toISOString(), ...over,
});

test('the sidebar becomes a rail with Ctrl/Cmd+B, stays so on this device, and ignores the key while typing', async ({ page }, info) => {
  test.skip(page.viewportSize()!.width <= 940, 'A phone keeps its drawer');
  await signIn(page);
  await page.goto('/v2/tasks');
  const shell = page.locator('canopy-app-shell');
  await expect(shell).not.toHaveAttribute('collapsed', /.*/);
  // The still copy of the frame has given way to the real one.
  await expect(page.getByRole('heading', { level: 1, name: 'Tasks' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  const wide = (await shell.locator('aside').boundingBox())!.width;
  await page.keyboard.press('ControlOrMeta+b');
  await expect(shell).toHaveAttribute('collapsed', '');
  expect((await shell.locator('aside').boundingBox())!.width).toBeLessThan(wide / 2);
  // The sections are still reachable, by name.
  await expect(page.getByRole('link', { name: 'Documents', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Expand sidebar' })).toHaveAttribute('aria-pressed', 'true');
  await page.screenshot({ path: `test-results/shell-rail-${info.project.name}.png` });
  await page.reload();
  await expect(shell).toHaveAttribute('collapsed', '');
  // Typing: Ctrl+B is for bold there.
  await page.evaluate(() => {
    const box = document.createElement('input');
    box.id = 'typing';
    document.body.append(box);
    box.focus();
  });
  await page.keyboard.press('ControlOrMeta+b');
  await expect(shell).toHaveAttribute('collapsed', '');
  await page.evaluate(() => document.getElementById('typing')!.remove());
  await page.locator('body').click({ position: { x: 600, y: 300 } });
  await page.keyboard.press('ControlOrMeta+b');
  await expect(shell).not.toHaveAttribute('collapsed', /.*/);
  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  await expect(shell).toHaveAttribute('collapsed', '');
  await page.getByRole('button', { name: 'Expand sidebar' }).click();
  await expect(shell).not.toHaveAttribute('collapsed', /.*/);
});

test('a phone keeps its drawer, whatever the sidebar was set to', async ({ page }) => {
  test.skip(page.viewportSize()!.width > 940, 'A phone only');
  await signIn(page);
  await page.addInitScript(() => localStorage.setItem('canopy.v2.sidebar-collapsed', '1'));
  await page.goto('/v2/tasks');
  await v2Menu(page);
  await expect(page.getByRole('link', { name: 'Documents', exact: true })).toBeVisible();
  await expect(page.getByText('Documents', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Collapse sidebar' })).toBeHidden();
});

test('light, dark and match device are in the account menu and are kept', async ({ page }) => {
  await signIn(page);
  await page.goto('/v2/tasks');
  await expect(page.locator('sub-user-menu')).toHaveCount(1);
  const pick = async (name: string) => {
    await page.locator('sub-user-menu').locator('visible=true').getByRole('button').first().click();
    await page.getByRole('menuitemcheckbox', { name, exact: true }).click();
  };
  await pick('Dark');
  await expect(page.locator('html')).toHaveClass(/wa-dark/);
  await page.reload();
  await expect(page.locator('html')).toHaveClass(/wa-dark/);
  // The frame is the signed-in one once it has an account menu.
  await expect(page.locator('sub-user-menu')).toHaveCount(1);
  await pick('Light');
  await expect(page.locator('html')).not.toHaveClass(/wa-dark/);
  await page.emulateMedia({ colorScheme: 'dark' });
  await pick('Match device');
  await expect(page.locator('html')).toHaveClass(/wa-dark/);
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).not.toHaveClass(/wa-dark/);
});

test('the activity list shows work under way, what ended, and failures in words', async ({ page }, info) => {
  // Told as they are asked, so the failure is as new as the page.
  const runs = () => [
    run({ id: 'a', state: 'running' }),
    run({ id: 'b', kind: 'text', state: 'done', outcome: 'extracted', file: { id: 'f2', name: 'Seeds and bulbs.txt', folderId: 'root' }, endedAt: new Date(Date.now() - 600_000).toISOString() }),
    run({ id: 'c', kind: 'entities', state: 'failed', error: 'the model is unavailable', file: { id: 'f3', name: 'Packing list.txt', folderId: 'root' }, endedAt: new Date().toISOString() }),
  ];
  await signIn(page);
  // Whatever else the server holds, these runs belong to one space.
  let owner: string | undefined;
  await page.route('**/api/processing', (route) => {
    const site = route.request().headers()['x-site'] ?? '';
    owner ??= site;
    return route.fulfill({ json: site === owner ? { runs: runs(), active: 1 } : { runs: [], active: 0 } });
  });
  await page.goto('/v2/tasks');
  // On a phone the button is in the top bar, so the drawer stays shut.
  const button = page.getByRole('button', { name: /^Activity/ }).locator('visible=true');
  await expect(button).toHaveAccessibleName(/1 in progress, 1 failed/);
  await button.click();
  const panel = page.getByRole('dialog', { name: 'Activity' });
  await expect(panel.getByRole('region', { name: 'In progress' })).toContainText('Roof estimate.pdf');
  const recent = panel.getByRole('region', { name: 'Recent' });
  const rows = recent.getByRole('listitem');
  // Newest first, and the failure says why.
  await expect(rows.first()).toContainText('Packing list.txt');
  await expect(rows.first()).toContainText('Failed');
  await expect(rows.first()).toContainText('the model is unavailable');
  await expect(rows.nth(1)).toContainText('Seeds and bulbs.txt');
  await page.screenshot({ path: `test-results/activity-${info.project.name}.png` });
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
});
