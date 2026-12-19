import { test, expect, type Page } from '@playwright/test';
import { v2Menu } from './support';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

const sites = [
  { name: 'Home', slug: 'home', icon: 'home' },
  { name: 'Studio', slug: 'studio', icon: 'folder' },
];
const THEMED = [
  ['canopy', 'light'], ['canopy', 'dark'], ['paper', 'light'], ['paper', 'dark'], ['crisp', 'light'], ['crisp', 'dark'],
  ['night', 'dark'], ['meadow', 'light'], ['meadow', 'dark'],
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
            ? { events, canWrite: true }
            : operation === 'drive/get-source'
              ? { source }
              : { tasks, me: home ? 'p1' : 'p2', steps: [], settings: { showDaysBefore: 7 }, canWrite: true },
      }));
    return r.fulfill({ json: { answers } });
  });
}

test('Settings keeps a theme, light or dark and density, and has Connections as a tab', async ({ page }) => {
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

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await expect(page.getByRole('region', { name: 'GitHub', exact: true })).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('link', { name: 'Connections' }).click();
  await expect(page).toHaveURL(/\/v2\/settings\/connections$/);
  await expect(page.getByRole('region', { name: 'GitHub', exact: true })).toBeVisible();
});

// Web Awesome writes its own default (appearance="accent") on a button that names none. The shared
// rule in theme.css draws those like an outlined one, so that Cancel, Close and Refresh look like buttons.
test('a neutral button looks like a button in every theme, and reads well', async ({ page }, info) => {
  test.setTimeout(120_000);
  await mock(page);
  await page.goto('/v2');
  for (const [theme, mode] of THEMED) {
    await page.evaluate((value) => {
      localStorage.setItem('canopy.v2.appearance', value);
      localStorage.setItem(JSON.stringify(['canopy.v2.appearance', 'ada']), value);
    }, JSON.stringify({ theme, mode, density: 'comfortable' }));
    await page.goto('/v2');
    await expect(page.locator('html')).toHaveClass(new RegExp('theme-' + theme));
    await page.getByRole('button', { name: /Morning swim/ }).click();
    await page.getByRole('textbox', { name: 'Title' }).fill('Evening swim');
    await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
    const dialog = page.getByRole('dialog', { name: 'Discard changes?' });
    const cancel = dialog.getByRole('button', { name: 'Cancel' });
    await expect(cancel).toBeVisible();
    if (process.env.V2_SHOTS) {
      await page.mouse.move(0, 0);
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${process.env.V2_SHOTS}/${info.project.name}-${theme}-${mode}-dialog.png`, animations: 'disabled', scale: 'css' });
    }
    // Beside it, the same button asked to be outlined, and one that can't be pressed.
    await dialog.locator('.tools').last().evaluate((tools) => {
      const add = (label: string, set: object) => {
        const button = Object.assign(document.createElement('wa-button'), { textContent: label, ...set });
        tools.append(button);
      };
      add('Outlined', { appearance: 'outlined' });
      add('Off', { disabled: true });
      add('Outlined off', { appearance: 'outlined', disabled: true });
      // Where a failed save asks what to do: a colour of its own behind the button.
      for (const variant of ['danger', 'warning']) {
        const callout = Object.assign(document.createElement('wa-callout'), { variant });
        callout.append(Object.assign(document.createElement('wa-button'), { textContent: 'In ' + variant }));
        tools.after(callout);
      }
    });
    const look = (name: string) =>
      dialog.getByRole('button', { name, exact: true }).evaluate(async (button) => {
        await Promise.all(button.getAnimations().map((a) => a.finished));
        const { color, backgroundColor, borderTopColor, borderTopStyle, borderTopWidth, boxShadow, opacity, outlineStyle, outlineColor, height } = getComputedStyle(button);
        return { color, backgroundColor, borderTopColor, borderTopStyle, borderTopWidth, boxShadow, opacity, outlineStyle, outlineColor, height };
      });
    const where = `${theme} ${mode}`;
    const rest = await look('Cancel');
    expect(rest, where).toEqual(await look('Outlined'));
    expect(rest.borderTopColor, where).not.toBe('rgba(0, 0, 0, 0)');
    expect(await look('Off'), where).toEqual(await look('Outlined off'));
    if (info.project.name === 'desktop') {
      await cancel.hover();
      const hovered = await look('Cancel');
      await dialog.getByRole('button', { name: 'Outlined', exact: true }).hover();
      expect(hovered, where).toEqual(await look('Outlined'));
      expect(hovered.backgroundColor, where).not.toBe(rest.backgroundColor);
      await page.mouse.move(0, 0);
    }
    await dialog.getByRole('button', { name: 'Close' }).focus();
    await page.keyboard.press('Tab');
    await expect(cancel).toBeFocused();
    const focused = await look('Cancel');
    expect(focused.outlineStyle, where).toBe('solid');
    const inCallout = [await look('In danger'), await look('In warning')];
    // Text 4.5:1 and the focus ring 3:1, on everything a button stands on, and text under the pointer.
    const ratios = await page.evaluate(
      ({ text, ring, inCallout }) => {
        const pen = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true })!;
        const light = (color: string) => {
          pen.fillStyle = color;
          pen.fillRect(0, 0, 1, 1);
          const [r, g, b] = [...pen.getImageData(0, 0, 1, 1).data].map((c) => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4));
          return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
        };
        const contrast = (a: string, b: string) => {
          const [x, y] = [light(a), light(b)].sort((m, n) => n - m);
          return (x! + 0.05) / (y! + 0.05);
        };
        const token = (name: string) => getComputedStyle(document.documentElement).getPropertyValue('--wa-color-' + name);
        const surfaces = ['surface-default', 'surface-raised', 'surface-lowered'].map(token);
        return { callout: Math.min(...inCallout.map((b) => (/, 0\)$/.test(b.backgroundColor) ? 0 : contrast(b.color, b.backgroundColor)))), text: Math.min(...[...surfaces, token('neutral-fill-quiet')].map((s) => contrast(text, s))), ring: Math.min(...surfaces.map((s) => contrast(ring, s))) };
      },
      { text: rest.color, ring: focused.outlineColor, inCallout },
    );
    if (process.env.V2_SHOTS) console.log(where, ratios);
    expect(ratios.text, where).toBeGreaterThanOrEqual(4.5);
    expect(ratios.callout, where).toBeGreaterThanOrEqual(4.5);
    expect(ratios.ring, where).toBeGreaterThanOrEqual(3);
  }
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
    await page.screenshot({ path: `${process.env.V2_SHOTS}/${info.project.name}-settings-${theme}.png`, fullPage: true });
  }
});
