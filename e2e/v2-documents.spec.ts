import { test, expect } from '@playwright/test';

test('Recent documents across spaces, keyboard and refusal', async ({ page }, info) => {
  const sites = [
    { slug: 'home', name: 'Home' },
    { slug: 'studio', name: 'Studio' },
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
  await page.route('**/api/folders/root/all-files*', (r) =>
    r.fulfill({ json: { entries: files(r.request().headers()['x-site'] === 'home'), next: null } }),
  );
  await page.route('**/api/reads', (r) => {
    const home = r.request().headers()['x-site'] === 'home';
    return r.fulfill({
      json: {
        answers: r
          .request()
          .postDataJSON()
          .reads.map(({ operation, id, pages }: { operation: string; id: string; pages: number }) =>
            home && denied
              ? { id, problem: { status: 403 } }
              : operation === 'drive/file-details'
                ? { id, result: { labels: [], description: '', revision: 0 } }
                : operation === 'drive/file-tasks'
                  ? { id, result: { tasks: [] } }
                  : operation === 'drive/file-graph'
                    ? { id, result: { claims: [] } }
                    : operation === 'drive/list-comments' || operation === 'drive/file-versions'
                      ? { id, result: [] }
                      : operation === 'drive/list-folder'
                        ? { id, result: files(home).slice(0, pages), more: pages === 1 }
                        : operation === 'drive/list-folders'
                          ? { id, result: [] }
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
    await expect(page.getByText('June workshop')).toBeVisible();
    await expect(page.getByText('Kitchen roof')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    if (process.env.V2_SHOTS)
      await page.screenshot({
        path: process.env.V2_SHOTS + '/' + info.project.name + '-' + mode + '.png',
        animations: 'disabled',
        scale: 'css',
      });
  }
  await page.getByRole('link', { name: /June workshop/ }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/space=studio&file=0/);
  await expect(page.getByRole('heading', { name: /June workshop/ })).toBeVisible();
  await page.locator('.documents nav').getByText('Studio').click();
  await page.getByText('More files').click();
  await expect(page.getByText('Print schedule.csv')).toBeVisible();
  await expect(page.getByText('June workshop')).toBeVisible();
  await page.goBack();
  denied = true;
  await page.goBack();
  await expect(page.getByText(/Access refused/)).toBeVisible();
  await expect(page.getByText('June workshop')).toBeVisible();
  await expect(page.getByText('Kitchen roof')).toHaveCount(0);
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
  await editor.fill('Check the title');
  await page.getByText('Post comment').click();
  await expect(editor).toHaveValue('');
  await expect(page.locator('.documents .row').filter({ hasText: 'Check the title' })).toBeVisible();
});

test('Create, upload, rename, trash and restore in a writable space', async ({ page }, info) => {
  await signIn(page);
  await page.goto('/v2/documents');
  await page.locator('.places').getByText('Acceptance Drive').click();
  const folder = 'Paper ' + info.project.name;
  const name = 'Original-' + info.project.name + '.txt';
  const changed = 'Renamed-' + info.project.name + '.txt';
  const click = async (label: string) => page.getByText(label, { exact: true }).first().click();
  await click('New folder');
  await page.getByLabel('New folder name').fill(folder);
  await click('Create folder');
  await page.getByRole('link', { name: folder, exact: true }).click();
  await page
    .locator('.documents input[type=file]')
    .setInputFiles({ name, buffer: Buffer.from('Paper boats'), mimeType: 'text/plain' });
  await page.getByRole('link', { name: new RegExp(name) }).click();
  await click('Rename');
  await page.getByLabel('Rename name').fill(changed);
  await click('Save name');
  await expect(page.getByRole('heading', { name: new RegExp(changed) })).toBeVisible();
  await click('Trash');
  await click('Move to trash');
  await page.locator('.documents nav').getByText('Acceptance Drive').click();
  await click('View trash');
  await page.locator('.row').filter({ hasText: changed }).getByText('Restore').click();
  await expect(page.getByText(changed)).toHaveCount(0);
  await page.getByRole('link', { name: folder, exact: true }).click();
  await expect(page.getByRole('link', { name: new RegExp(changed) })).toBeVisible();
});
