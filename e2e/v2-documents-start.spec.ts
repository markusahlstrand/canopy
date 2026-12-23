import { test, expect, type Page } from '@playwright/test';

/** Invented data only: two spaces, and what was changed in them seen from 16 July 2026. */
const file = (id: string, name: string, updated_at: string, more = {}) => ({
  id, name, updated_at, folder_id: 'root', state: 'live', labels: [], folder_path: '', ...more,
});
const spaces = {
  home: [
    file('roof', 'Roof estimate.pdf', '2026-07-16T07:52:00Z', { pinned_name: 'Kitchen roof' }),
    file('sketch', 'Garden sketch.png', '2026-07-15T10:00:00Z'),
    file('list', 'Reading list.txt', '2026-06-02T10:00:00Z'),
  ],
  studio: [file('budget', 'Solar budget.xlsx', '2026-07-12T10:00:00Z')],
};
type Slug = keyof typeof spaces;
async function drive(page: Page, over: { slow?: Promise<void>; gone?: string[]; refused?: Slug } = {}) {
  await page.clock.setFixedTime(new Date('2026-07-16T10:00:00Z'));
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) =>
    r.fulfill({ json: [{ slug: 'home', name: 'Home', icon: 'home' }, { slug: 'studio', name: 'Studio' }] }),
  );
  await page.route('**/api/files/*/versions/*/content**', (r) =>
    r.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 6"><rect width="8" height="6" fill="#7fae8f"/><circle cx="4" cy="3" r="2" fill="#f4dc9a"/></svg>' }),
  );
  await page.route('**/api/reads', async (r) => {
    const slug = r.request().headers()['x-site'] as Slug;
    await over.slow;
    const { reads } = r.request().postDataJSON() as { reads: { id: string; operation: string; input: { fileId?: string } }[] };
    return r.fulfill({
      json: {
        answers: reads.map(({ id, operation, input }) => {
          const files = spaces[slug];
          const one = files.find((f) => f.id === input?.fileId);
          if (operation === 'drive/list-recent') return over.refused === slug ? { id, problem: { status: 403 } } : { id, result: { entries: files, next: null } };
          if (operation === 'drive/get-file')
            return !one || over.gone?.includes(one.id)
              ? { id, problem: { status: 404 } }
              : { id, result: { file: one, canWrite: true, version: { id: 'v-' + one.id, file_id: one.id, source: 'blob', size: 10, created_at: one.updated_at, mime: one.name.endsWith('.png') ? 'image/png' : 'application/octet-stream' } } };
          const data: Record<string, unknown> = {
            'drive/get-source': { source: slug === 'studio' ? { provider: 'canopy.s3', canUpload: true } : null },
            'drive/file-details': { labels: [], description: one?.id === 'roof' ? 'An offer to lay a new roof over the kitchen, valid until August.' : '', revision: 0 },
            'drive/file-tasks': { tasks: [] },
            'drive/file-graph': { claims: [] },
            'drive/list-shared-folders': { folders: [] },
            'drive/get-folder': { id: 'root', name: 'Root' },
          };
          return { id, result: data[operation] ?? [] };
        }),
      },
    });
  });
}
const opened = (page: Page, list: [Slug, string, string][]) =>
  page.addInitScript(
    (value) => localStorage.setItem(JSON.stringify(['canopy.v2.opened', 'ada']), JSON.stringify(value)),
    list.map(([space, fileId, at]) => ({ space, fileId, at: Date.parse(at) })),
  );
const pickUp = (page: Page) => page.getByRole('region', { name: 'Pick up again' });
const recent = (page: Page) => page.getByRole('region', { name: 'Recent' });

test('The start page: what was open last, the spaces, and what is new in all of them', async ({ page }, info) => {
  await opened(page, [
    ['home', 'sketch', '2026-07-16T09:10:00Z'],
    ['home', 'roof', '2026-07-16T08:00:00Z'],
    ['studio', 'budget', '2026-07-10T08:00:00Z'],
    ['home', 'list', '2026-07-09T08:00:00Z'],
  ]);
  await drive(page);
  await page.goto('/v2/documents');
  const cards = pickUp(page).getByRole('listitem');
  await expect(cards).toHaveCount(4);
  await expect(cards.nth(0)).toContainText('Garden sketch.png');
  await expect(cards.nth(0).locator('img')).toBeVisible();
  await expect(cards.nth(1)).toContainText('Kitchen roof');
  await expect(cards.nth(1)).toContainText('valid until August');
  await expect(cards.nth(2)).toContainText('Studio · opened');

  const places = page.getByRole('navigation', { name: 'Document spaces' });
  await expect(places.getByRole('link')).toHaveCount(2);
  await expect(places.getByRole('link', { name: /Studio/ })).toContainText('NAS / S3');
  await expect(places.getByRole('link', { name: /Home/ })).toContainText('Kitchen roof');

  // Newest first across the spaces, under what the day is called.
  await expect(recent(page).getByRole('heading', { level: 3 })).toHaveText(['Today', 'Yesterday', 'Past week', 'Earlier']);
  await expect(recent(page).getByRole('link')).toHaveText(['Kitchen roof', 'Garden sketch.png', 'Solar budget.xlsx', 'Reading list.txt']);
  await expect(page.getByRole('textbox', { name: 'Search documents' })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  if (process.env.V2_SHOTS) {
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${process.env.V2_SHOTS}/start-${info.project.name}.png`, scale: 'css' });
  }
});

test('Opening one steps through the list in every space, and is there to pick up again', async ({ page }) => {
  await drive(page);
  await page.goto('/v2/documents');
  await expect(recent(page).getByRole('link')).toHaveCount(4);
  // Nothing was opened yet, so nothing is said about it.
  await expect(pickUp(page)).toHaveCount(0);
  await recent(page).getByRole('link', { name: 'Garden sketch.png' }).click();
  const panel = page.getByRole('complementary', { name: 'Document' });
  await expect(panel.getByRole('heading', { name: 'Garden sketch.png' })).toBeVisible();
  await panel.getByRole('button', { name: /next/i }).click();
  await expect(panel.getByRole('heading', { name: 'Solar budget.xlsx' })).toBeVisible();
  await expect(page).toHaveURL(/doc=budget&in=studio/);
  await page.reload();
  await page.keyboard.press('Escape');
  await expect(pickUp(page).getByRole('listitem')).toHaveCount(2);
  await expect(pickUp(page).getByRole('listitem').first()).toContainText('Solar budget.xlsx');
});

test('What can no longer be read is not offered, and a space that refuses says so', async ({ page }) => {
  await opened(page, [['home', 'roof', '2026-07-16T08:00:00Z'], ['home', 'sketch', '2026-07-15T08:00:00Z']]);
  await drive(page, { gone: ['roof'], refused: 'studio' });
  await page.goto('/v2/documents');
  await expect(pickUp(page).getByRole('listitem')).toHaveCount(1);
  await expect(pickUp(page)).toContainText('Garden sketch.png');
  await expect(recent(page)).toContainText('Studio · Recent documents · Access refused');
  await expect(recent(page).getByRole('link')).toHaveCount(3);
});

test('While the spaces answer, the page keeps the shape of what is coming', async ({ page }, info) => {
  let answer!: () => void;
  await opened(page, [['home', 'sketch', '2026-07-16T09:10:00Z'], ['home', 'roof', '2026-07-16T08:00:00Z']]);
  await drive(page, { slow: new Promise<void>((done) => (answer = done)) });
  await page.goto('/v2/documents');
  await expect(page.locator('.pick-up .card')).toHaveCount(2);
  await expect(page.locator('.recent .loading[data-shown]')).toBeVisible();
  const at = () => recent(page).boundingBox();
  const before = await at();
  if (process.env.V2_SHOTS) await page.screenshot({ path: `${process.env.V2_SHOTS}/start-loading-${info.project.name}.png`, scale: 'css' });
  answer();
  await expect(recent(page).getByRole('link')).toHaveCount(4);
  expect(Math.abs((await at())!.y - before!.y)).toBeLessThan(2);
  await expect(page.locator('.docs-start .loading')).toHaveCount(0);
});
