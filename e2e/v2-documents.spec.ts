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
          .reads.map(({ operation, id, pages }: { operation: string; id: string; pages: number }) => {
            if (operation === 'drive/list-shared-folders') return { id, result: { folders: [] } };
            if (home && denied) return { id, problem: { status: 403 } };
            if (operation === 'drive/list-folders')
              return {
                id,
                result: home ? ['Bills', 'Photos', 'Receipts'].map((name) => ({ id: name, name })) : [],
                more: home,
              };
            if (operation === 'drive/list-folder')
              return { id, result: (home ? files(true) : studioFiles).slice(0, pages * 50), more: !home && pages === 1 };
            const data: Record<string, unknown> = {
              'drive/get-source': { source: provider[slug] ? { provider: provider[slug], canUpload: false } : null },
              'drive/file-details': { labels: [], description: '', revision: 0 },
              'drive/file-tasks': { tasks: [] },
              'drive/file-graph': { claims: [] },
              'drive/get-file': { file: files(home)[0], version: null },
              'drive/get-folder': { id: 'root', name: 'Root' },
            };
            return { id, result: data[operation] ?? [] };
          }),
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

test('Preview CSV with generic MIME as a table', async ({ page }, info) => {
  await signIn(page);
  const name = 'Report-' + info.project.name + '.csv';
  const response = await page.request.post('/api/folders/root/content?name=' + name, {
    data: 'Name,Amount\nSketch,20',
    headers: { 'content-type': 'application/octet-stream' },
  });
  expect(response.ok()).toBeTruthy();
  await page.goto('/v2/documents');
  await page.locator('.places').getByText('Acceptance Drive').click();
  await page.getByRole('link', { name: new RegExp(name) }).click();
  await expect(page.locator('.preview table')).toContainText('Sketch');
});

test('Open stored text and keep refused comments editable', async ({ page }, info) => {
  await signIn(page);
  const name = 'Notebook-' + info.project.name + '.txt';
  const upload = await page.request.post('/api/folders/root/content?name=' + name, {
    data: 'Pencil and ink',
    headers: { 'content-type': 'text/plain' },
  });
  expect(upload.ok()).toBeTruthy();
  await page.goto('/v2/documents');
  await page.locator('.places').getByText('Acceptance Drive').click();
  await page.getByRole('link', { name: new RegExp(name) }).click();
  await expect(page.getByText('Pencil and ink')).toBeVisible();
  await page.getByText('Versions', { exact: true }).click();
  await expect(page.getByText(/Current ·/)).toBeVisible();
  await page.getByText('Comments', { exact: true }).click();
  const editor = page.getByLabel('New comment');
  await editor.fill('Please check the cover');
  await page.route(
    '**/api/files/*/comments',
    (r) =>
      r.request().method() === 'POST' ? r.fulfill({ status: 403, json: { detail: 'Comment refused' } }) : r.continue(),
    { times: 1 },
  );
  await page.getByText('Post comment').click();
  await expect(page.getByRole('alert')).toContainText('Comment refused');
  await expect(editor).toHaveValue('Please check the cover');
  await page.getByText('Details', { exact: true }).click();
  await page.getByText('Edit details', { exact: true }).click();
  await page.getByRole('textbox', { name: 'Description', exact: true }).fill('Draft description');
  await page.locator('.documents nav').getByText('Acceptance Drive').click();
  await page.getByRole('link', { name: new RegExp(name) }).click();
  await page.getByText('Details', { exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Description', exact: true })).toHaveValue('Draft description');
  await page.getByText('Cancel', { exact: true }).click();
  await page.getByText('Comments', { exact: true }).click();
  await expect(editor).toHaveValue('Please check the cover');
  await editor.fill('Check the title');
  await page.getByText('Post comment').click();
  await expect(editor).toHaveValue('');
  await expect(page.locator('.documents .row').filter({ hasText: 'Check the title' })).toBeVisible();
});

test('Reader comments retain the pending post and retry identity across navigation', async ({ page }) => {
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'home', name: 'Home' }] }));
  const keys: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let posted = false;
  await page.route('**/api/files/paper/comments', async (r) => {
    keys.push(r.request().headers()['idempotency-key'] ?? '');
    if (keys.length === 1) {
      await held;
      return r.fulfill({ status: 503, json: { detail: 'Try again' } });
    }
    posted = true;
    return r.fulfill({ json: {} });
  });
  await page.route('**/api/files/paper/comments/mine', (r) => {
    posted = false;
    return r.fulfill({ json: {} });
  });
  await page.route('**/api/reads', (r) =>
    r.fulfill({
      json: {
        answers: r
          .request()
          .postDataJSON()
          .reads.map(({ id, operation }: { id: string; operation: string }) => {
            const results: Record<string, unknown> = {
              'drive/get-folder': { id: 'root', canWrite: false, name: 'Home', path: '' },
              'drive/get-source': { source: null },
              'drive/get-file': {
                file: { id: 'paper', folder_id: 'root', name: 'Paper.txt' },
                canWrite: false,
                version: null,
              },
              'drive/file-details': { labels: [], description: '', canWrite: false },
              'drive/file-graph': { claims: [] },
              'drive/file-tasks': { tasks: [] },
              'drive/list-comments': [
                { id: 'other', created_at: '2026-03-16', body: 'Hello', canDelete: false },
                ...(posted ? [{ id: 'mine', created_at: '2026-03-17', body: 'Hello back', canDelete: true }] : []),
              ],
            };
            return { id, result: results[operation] ?? [] };
          }),
      },
    }),
  );
  await page.goto('/v2/documents?space=home&file=paper');
  await page.getByText('Comments', { exact: true }).click();
  await page.getByLabel('New comment').fill('Hello back');
  await page.getByText('Post comment').click();
  await expect.poll(() => keys.length).toBe(1);
  await page.locator('.documents nav').getByText('Home').click();
  await page.goBack();
  await page.getByText('Comments', { exact: true }).click();
  await expect(page.getByLabel('New comment')).toBeDisabled();
  release();
  await expect(page.getByRole('alert')).toContainText('Try again');
  await page.getByText('Post comment').click();
  await expect(page.getByLabel('New comment')).toHaveValue('');
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual([keys[0], keys[0]]);
  const remove = page.getByText('Delete', { exact: true });
  await expect(remove).toHaveCount(1);
  page.once('dialog', (d) => d.accept());
  await remove.click();
  await expect(remove).toHaveCount(0);
});
