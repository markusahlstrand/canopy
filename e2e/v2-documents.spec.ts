import { test, expect } from '@playwright/test';

test('Document spaces, keyboard and refusal', async ({ page }, info) => {
  const sites = [
    { slug: 'home', name: 'Home' },
    { slug: 'studio', name: 'Studio' },
    ...[
      'Family records',
      'Northern Coast Landscape Architecture and Design',
      'Workshop archive',
      'Invoices',
      'Travel',
      'Household',
      'Projects',
      'Reference',
    ].map((name, i) => ({ name, slug: 'group' + i })),
  ];
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: sites }));
  let denied = false;
  const files = (home: boolean) =>
    (home
      ? ['Roof estimate.pdf', 'Garden sketch.png', 'Reading list.txt']
      : ['Workshop notes.md', 'Print schedule.csv', 'Autumn colours.jpg']
    ).map((name, i) => ({
      name,
      id: String(i),
      folder_id: 'root',
      updated_at: '2026-06-' + (16 - 2 * i - Number(home)) + 'T12:00:00Z',
      ...(!i ? (home ? { pinned_name: 'Kitchen roof' } : { suggested_name: 'June workshop' }) : {}),
    }));
  const studioFiles = files(false);
  studioFiles.splice(
    1,
    0,
    ...Array.from({ length: 49 }, (_, i) => ({
      ...studioFiles[1]!,
      id: 'report-' + i,
      name: 'Report ' + i + '.csv',
    })),
  );
  const deeperReads: number[] = [];
  let release!: () => void;
  const secondPage = new Promise<void>((resolve) => {
    release = resolve;
  });
  const scans: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/all-files')) scans.push(r.url());
  });
  await page.clock.setFixedTime(new Date(2026, 6, 16));
  await page.route('**/api/reads', async (r) => {
    const slug = r.request().headers()['x-site']!;
    const provider: Record<string, string> = {
      studio: 'canopy.a3doc',
      group2: 'canopy.s3',
      group3: 'canopy.qonto',
      group6: 'canopy.github',
    };
    const home = slug === 'home';
    for (const read of r.request().postDataJSON().reads) {
      if (read.operation === 'drive/list-folder' && read.pages > 1) {
        deeperReads.push(read.pages);
        await secondPage;
      }
      if (read.operation === 'drive/list-subtree-files') scans.push(read.operation);
      if (read.operation === 'drive/list-folders' && new URL(page.url()).search === '') {
        expect(read.input).toMatchObject({ folderId: 'root', limit: 3 });
        expect(read.pages).toBe(1);
      }
    }
    return r.fulfill({
      json: {
        answers: r
          .request()
          .postDataJSON()
          .reads.map(({ operation, id, pages }: { operation: string; id: string; pages: number }) =>
            operation === 'drive/list-shared-folders'
              ? { id, result: { folders: [] } }
              : home && denied
                ? { id, problem: { status: 403 } }
                : operation === 'drive/get-source'
                  ? { id, result: { source: provider[slug] ? { provider: provider[slug], canUpload: false } : null } }
                  : operation === 'drive/list-folder'
                    ? {
                        id,
                        result: (home ? files(true) : studioFiles).slice(0, pages * 50),
                        more: !home && pages === 1,
                      }
                    : operation === 'drive/list-folders'
                      ? {
                          id,
                          result: home ? ['Bills', 'Photos', 'Receipts'].map((name) => ({ id: name, name })) : [],
                          more: home,
                        }
                      : {
                          id,
                          result:
                            operation === 'drive/get-file'
                              ? { file: files(home)[0], version: null }
                              : { id: 'root', name: 'Root' },
                        },
          ),
      },
    });
  });
  for (const mode of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: mode });
    await page.goto('/v2/documents');
    await expect(page.locator('.places > a')).toHaveCount(10);
    await expect(page.getByText('Mirrors a3doc').first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'Bills', exact: true })).toHaveAttribute(
      'href',
      '/v2/documents?space=home&folder=Bills',
    );
    await expect(page.getByText('Recent files')).toHaveCount(0);
    expect(scans).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    if (process.env.V2_SHOTS)
      await page.screenshot({
        path: process.env.V2_SHOTS + '/' + info.project.name + '-' + mode + '.png',
        animations: 'disabled',
        scale: 'css',
      });
  }
  await page.locator('.places').getByText('Studio', { exact: false }).click();
  await expect(page.getByText('June workshop')).toBeVisible();
  await expect(page.getByRole('link', { name: /June workshop/ })).toContainText(/Jun 16|16 Jun/);
  await page.getByRole('link', { name: /June workshop/ }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/space=studio&file=0/);
  await expect(page.getByRole('heading', { name: /June workshop/ })).toBeVisible();
  await page.locator('.documents nav').getByText('Studio').click();
  const more = page.getByRole('button', { name: 'More files' });
  await more.focus();
  const top = await more.evaluate((el) => el.getBoundingClientRect().top);
  await page.keyboard.press('Enter');
  try {
    await expect(more).toHaveAttribute('aria-busy', 'true');
    await expect(page.locator('wa-button', { hasText: 'More files' })).toHaveAttribute('aria-disabled', 'true');
    await expect(more).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Report 48.csv')).toBeVisible();
    await expect(page.getByText('Print schedule.csv')).toHaveCount(0);
    expect(await more.evaluate((el) => el.getBoundingClientRect().top)).toBeCloseTo(top, 0);
  } finally {
    release();
  }
  await expect(page.getByText('Print schedule.csv')).toBeVisible();
  expect(deeperReads).toEqual([2]);
  await expect(page.getByText('June workshop')).toBeVisible();
  await page.goBack();
  denied = true;
  await page.goto('/v2/documents');
  await expect(page.getByText(/Access refused/).first()).toBeVisible();
  await expect(page.locator('.places').getByText('Studio')).toBeVisible();
  expect(scans).toEqual([]);
});

import { signIn } from './support';
test('Browse nested folders on the acceptance worker', async ({ page }, info) => {
  await signIn(page);
  const name = 'Sketches ' + info.project.name;
  const folder = await page.request.post('/api/folders/root/folders', { data: { name } });
  expect(folder.ok()).toBeTruthy();
  const { id } = await folder.json();
  await page.goto('/v2/documents');
  await page.locator('.places').getByText('Acceptance Drive').click();
  await page.getByRole('link', { name, exact: true }).click();
  await expect(page).toHaveURL(new RegExp('folder=' + id));
  await page.reload();
  await expect(page.getByRole('heading', { name })).toBeVisible();
  await expect(page.getByText('No files', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Acceptance Drive' }).click();
  await expect(page.getByRole('link', { name, exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'My Day', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'My Day' })).toBeVisible();
  await expect(page.locator('section.documents')).toBeHidden();
  await page.goBack();
  await expect(page.getByRole('link', { name, exact: true })).toBeVisible();
});
