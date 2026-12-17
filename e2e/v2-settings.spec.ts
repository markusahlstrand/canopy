import { test, expect, type Page } from '@playwright/test';
import { v2Menu } from './support';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

const sites = [
  { name: 'Home', slug: 'home', icon: 'home' },
  { name: 'Studio', slug: 'studio', icon: 'folder' },
];
// Invented people, tasks and events.
async function mock(page: Page) {
  await page.clock.setFixedTime(new Date(2026, 5, 16, 9));
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: sites.map((s) => ({ ...s, current: s.slug === 'home' })) }));
  await page.route('**/api/flow-deliveries*', (r) => r.fulfill({ json: { deliveries: [] } }));
  await page.route('**/api/reads', (r) => {
    const home = r.request().headers()['x-site'] === 'home';
    const tasks = (
      home
        ? [['Collect library books', '15'], ['Book train tickets', '16'], ['Repot basil', null]]
        : [['Send print proofs', '16'], ['Prepare workshop', '19'], ['Update portfolio', '30']]
    ).map(([title, due], i) => ({
      id: String(i),
      title,
      due: due ? '2026-06-' + due : null,
      status: 'needs-action',
      parentId: null,
      notes: '',
      revision: 1,
    }));
    const events = (
      home
        ? [['Morning swim', 'West pool', '07', '08'], ['Pick up from school', 'Birch Hill', '15', '16']]
        : [['Studio planning', 'Room 3', '10', '11'], ['Client review', 'Video call', '13', '14']]
    ).map(([title, location, a, b], i) => ({
      id: 'e' + i,
      title,
      location,
      start: '2026-06-16T' + a + ':00:00',
      end: '2026-06-16T' + b + ':00:00',
      allDay: false,
    }));
    const source = home
      ? null
      : { provider: 'canopy.s3', connectionId: 'c1', account: 'studio-nas', folder: 'Prints', canUpload: true, boundAt: '2026-05-01' };
    const answers = r
      .request()
      .postDataJSON()
      .reads.map(({ operation, id }: { operation: string; id: string }) => ({
        id,
        result:
          operation === 'drive/calendar'
            ? { events }
            : operation === 'drive/get-source'
              ? { source }
              : { tasks, me: home ? 'p1' : 'p2', steps: [], settings: { showDaysBefore: 7 }, canWrite: true },
      }));
    return r.fulfill({ json: { answers } });
  });
}

test('Settings keeps a theme, light or dark and density, and lists data sources', async ({ page }) => {
  await mock(page);
  await page.goto('/v2');
  await v2Menu(page);
  await page.locator('sub-user-menu').getByRole('button').first().click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await expect(page).toHaveURL(/\/v2\/settings$/);
  await expect(page.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();

  const html = page.locator('html');
  await expect(html).toHaveClass(/theme-canopy/);
  await expect(page.getByRole('radio', { name: /^Canopy/ })).toBeChecked();
  await page.getByText('Paper', { exact: true }).click();
  await expect(html).toHaveClass(/theme-paper/);
  await page.getByText('Dark', { exact: true }).click();
  await expect(html).toHaveClass(/wa-dark/);
  await page.getByText('Compact', { exact: true }).click();
  await expect(html).toHaveClass(/density-compact/);

  await page.reload();
  await expect(html).toHaveClass(/theme-paper/);
  await expect(html).toHaveClass(/wa-dark/);
  await expect(html).toHaveClass(/density-compact/);
  await expect(page.getByRole('radio', { name: /^Paper/ })).toBeChecked();
  await expect(page.getByRole('radio', { name: 'Dark', exact: true })).toBeChecked();

  // Night is always dark: light or dark is not a choice while it is picked.
  await page.getByText('Light', { exact: true }).click();
  await expect(html).not.toHaveClass(/wa-dark/);
  await page.getByText('Night', { exact: true }).click();
  await expect(html).toHaveClass(/theme-night/);
  await expect(html).toHaveClass(/wa-dark/);
  for (const mode of ['Match device', 'Light', 'Dark'])
    await expect(page.getByRole('group', { name: 'Light or dark' }).getByRole('radio', { name: mode, exact: true })).toBeDisabled();
  await expect(page.getByText('Night is always dark.')).toBeVisible();

  const home = page.locator('.row').filter({ hasText: 'Home' }).filter({ hasText: 'Stored in Canopy' });
  await expect(home).toBeVisible();
  await expect(page.getByText('S3 storage · studio-nas · Prints')).toBeVisible();
  await expect(page.getByRole('link', { name: /Manage in v1 \(Studio/ })).toHaveAttribute('href', /site=studio/);
  // A person's own connections: GitHub and Slack, each with its own panel.
  await expect(page.getByRole('region', { name: 'GitHub', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Slack', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
});

// Screenshots of every theme for the PR, only when asked for.
test('every theme on My Day, Tasks and Calendar', async ({ page }, info) => {
  test.skip(!process.env.V2_SHOTS, 'Screenshots only');
  test.setTimeout(240_000);
  await mock(page);
  const modes = { canopy: ['light', 'dark'], paper: ['light', 'dark'], crisp: ['light', 'dark'], night: ['dark'], meadow: ['light', 'dark'] };
  const pages = info.project.name === 'desktop' ? ['', '/tasks', '/calendar/week/2026-06-16'] : ['', '/tasks'];
  await page.goto('/v2');
  for (const [theme, kinds] of Object.entries(modes))
    for (const mode of kinds) {
      const appearance = JSON.stringify({ theme, mode, density: 'comfortable' });
      await page.evaluate((value) => {
        localStorage.setItem('canopy.v2.appearance', value);
        localStorage.setItem(JSON.stringify(['canopy.v2.appearance', 'ada']), value);
      }, appearance);
      for (const path of pages) {
        await page.goto('/v2' + path);
        await expect(page.locator('html')).toHaveClass(new RegExp('theme-' + theme));
        await page.waitForTimeout(600);
        await page.mouse.move(0, 0);
        const name = path.split('/')[1] || 'my-day';
        await page.screenshot({
          path: `${process.env.V2_SHOTS}/${info.project.name}-${theme}-${mode}-${name}.png`,
          animations: 'disabled',
        });
      }
    }
  for (const theme of ['canopy', 'night']) {
    await page.evaluate((value) => {
      localStorage.setItem('canopy.v2.appearance', value);
      localStorage.setItem(JSON.stringify(['canopy.v2.appearance', 'ada']), value);
    }, JSON.stringify({ theme, mode: 'light', density: 'comfortable' }));
    await page.goto('/v2/settings');
    await expect(page.getByRole('heading', { name: 'Appearance' })).toBeVisible();
    await expect(page.getByText('S3 storage · studio-nas · Prints')).toBeVisible();
    await page.screenshot({ path: `${process.env.V2_SHOTS}/${info.project.name}-settings-${theme}.png`, fullPage: true });
  }
});
