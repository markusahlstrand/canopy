import { openFolder } from './documents-mock';
import { filePage, newItem, openNew, signIn, v2Menu } from './support';
import { test, expect, type Page } from '@playwright/test';

/** Beside the preview on a document's own page. */
const side = (page: Page, name: 'About' | 'History') => page.getByRole('group', { name: 'Document sections' }).getByRole('button', { name, exact: true });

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
  const searches: string[] = [];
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
      if (read.operation === 'drive/search') searches.push(read.input.term);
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
              'drive/search': { hits: home || slug === 'studio' ? [files(home)[0]] : [] },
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
  await page.goto('/v2/documents?q=%20X%20');
  await expect(page.getByText('Enter at least two characters to search.')).toBeVisible();
  await page.getByLabel('Search documents').fill(' Y ');
  await page.getByLabel('Search documents').press('Enter');
  await expect(page).toHaveURL(/q=Y$/);
  await expect(page.getByText('No matching documents')).toHaveCount(0);
  expect(searches).toEqual([]);
  await page.getByLabel('Search documents').fill('notes');
  await page.getByLabel('Search documents').press('Enter');
  await expect(page.getByRole('heading', { name: /Results for/ })).toBeVisible();
  await expect(page.locator('.documents .panel a')).toHaveCount(2);
  await expect(page.locator('.documents .panel')).toContainText('Studio');
  await expect(page.locator('.documents .panel')).toContainText('Home');
  await page.getByRole('link', { name: 'Spaces', exact: true }).click();
  await page.locator('.places').getByText('Studio', { exact: false }).click();
  await expect(page.getByText('June workshop')).toBeVisible();
  await expect(page.getByRole('row', { name: /June workshop/ })).toHaveAccessibleName(/Jun 16|16 Jun/);
  await page.getByRole('link', { name: /June workshop/ }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/space=studio&folder=root&doc=0&in=studio/);
  await expect(page.getByRole('complementary', { name: 'Document' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('complementary', { name: 'Document' })).toHaveCount(0);
  // Reaching the end reads the next page; the rows that are there stay while it is on its way.
  try {
    await expect(page.getByRole('row', { name: /Report 48/ })).toBeVisible();
    await page.getByRole('button', { name: 'Load more' }).scrollIntoViewIfNeeded();
    await expect.poll(() => deeperReads.length).toBe(1);
    await expect(page.getByRole('row', { name: /Report 48/ })).toBeVisible();
    await expect(page.getByText('Print schedule.csv')).toHaveCount(0);
  } finally {
    release();
  }
  await expect(page.getByRole('link', { name: 'Print schedule.csv' })).toBeVisible();
  expect(deeperReads).toEqual([2]);
  await expect(page.getByText('June workshop')).toBeVisible();
  const sorted = page.waitForRequest(
    (r) =>
      r.url().endsWith('/api/reads') &&
      r
        .postDataJSON()
        .reads.some(
          (read: { operation: string; input?: { sort: string; order: string } }) =>
            read.operation === 'drive/list-folder' && read.input?.sort === 'updated_at' && read.input.order === 'desc',
        ),
  );
  const modified = page.getByRole('columnheader', { name: 'Modified' });
  await expect(modified).toHaveAttribute('aria-sort', 'none');
  await modified.getByRole('button').click();
  await expect(modified).toHaveAttribute('aria-sort', 'descending');
  await sorted;
  await page.goBack();
  denied = true;
  await page.goto('/v2/documents');
  await expect(page.getByText(/Access refused/).first()).toBeVisible();
  await expect(page.locator('.places').getByText('Studio')).toBeVisible();
  expect(scans).toEqual([]);
});

test('Browse nested folders on the acceptance worker', async ({ page }, info) => {
  await signIn(page);
  const name = 'Sketches ' + info.project.name;
  const folder = await page.request.post('/api/folders/root/folders', { data: { name } });
  expect(folder.ok()).toBeTruthy();
  const { id } = await folder.json();
  await page.goto('/v2/documents');
  await page.locator('.places').getByText('Acceptance Drive').click();
  await openFolder(page.getByRole('link', { name, exact: true }));
  await expect(page).toHaveURL(new RegExp('folder=' + id));
  await page.reload();
  await expect(page.getByRole('heading', { name })).toBeVisible();
  await expect(page.getByText('This folder is empty. Drop files here or add them with New.')).toBeVisible();
  await page.getByRole('link', { name: 'Up to Acceptance Drive' }).click();
  await expect(page.getByRole('link', { name, exact: true })).toBeVisible();
  await v2Menu(page);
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
  await openFolder(page.getByRole('link', { name: new RegExp(name) }));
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
  await filePage(page.getByRole('link', { name: new RegExp(name) }));
  await expect(page.getByText('Pencil and ink')).toBeVisible();
  await side(page, 'History').click();
  await expect(page.getByText('Current', { exact: true })).toBeVisible();
  const editor = page.getByLabel('New comment');
  await editor.fill('Please check the cover');
  await page.route(
    '**/api/files/*/comments',
    (r) =>
      r.request().method() === 'POST' ? r.fulfill({ status: 403, json: { detail: 'Comment refused' } }) : r.continue(),
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Post comment' }).click();
  await expect(page.getByRole('alert')).toContainText('Comment refused');
  await expect(editor).toHaveValue('Please check the cover');
  await side(page, 'About').click();
  await page.getByText('Add a description', { exact: true }).click();
  await page.getByRole('textbox', { name: 'Description', exact: true }).fill('Draft description');
  await page.getByRole('link', { name: 'Up to Acceptance Drive' }).click();
  await filePage(page.getByRole('link', { name: new RegExp(name) }));
  await expect(page.getByRole('textbox', { name: 'Description', exact: true })).toHaveValue('Draft description');
  await page.getByText('Cancel', { exact: true }).click();
  await side(page, 'History').click();
  await expect(editor).toHaveValue('Please check the cover');
  await editor.fill('Check the title');
  await page.getByRole('button', { name: 'Post comment' }).click();
  await expect(editor).toHaveValue('');
  await expect(page.locator('.history li').filter({ hasText: 'Check the title' })).toBeVisible();
});

test('Create, upload, rename, trash and restore in a writable space', async ({ page }, info) => {
  await signIn(page);
  await page.goto('/v2/documents');
  await page.locator('.places').getByText('Acceptance Drive').click();
  const folder = 'Paper ' + info.project.name;
  const name = 'Original-' + info.project.name + '.txt';
  const changed = 'Renamed-' + info.project.name + '.txt';
  const choose = async (button: string, item: string) => {
    await page.getByRole('button', { name: button, exact: true }).click();
    await page.getByRole('menuitem', { name: item, exact: true }).click();
  };
  await openNew(page);
  await newItem(page, 'New folder').click();
  await page.getByRole('dialog', { name: 'New folder' }).getByLabel('Folder name').fill(folder);
  await page.getByRole('button', { name: 'Create folder' }).click();
  await openFolder(page.getByRole('link', { name: folder, exact: true }));
  await page
    .locator('.documents input[type=file]')
    .setInputFiles({ name, buffer: Buffer.from('Paper boats'), mimeType: 'text/plain' });
  await expect(page.getByRole('link', { name: new RegExp(name) })).toBeVisible();
  const dataTransfer = await page.evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['Fold twice'], 'Instructions.txt', { type: 'text/plain' }));
    return transfer;
  });
  await page.locator('.dropzone').dispatchEvent('drop', { dataTransfer });
  await expect(page.getByRole('link', { name: /Instructions.txt/ })).toBeVisible();
  await filePage(page.getByRole('link', { name: new RegExp(name) }));
  await choose('Actions', 'Rename');
  await page.getByRole('dialog', { name: 'Rename file' }).getByLabel('Name').fill(changed);
  await page.getByRole('button', { name: 'Save name' }).click();
  await expect(page.getByRole('heading', { name: new RegExp(changed) })).toBeVisible();
  await choose('Actions', 'Move to trash');
  const trashed = page.waitForResponse((r) => r.request().method() === 'DELETE' && r.url().includes('/api/files/'));
  await page.getByRole('dialog', { name: 'Move to trash' }).getByRole('button', { name: 'Move to trash' }).click();
  await trashed;
  // The file was in a folder: on a phone the top is two steps up, so it is opened by its address.
  await page.goto('/v2/documents?space=local-drive&folder=root');
  await choose('Actions for Acceptance Drive', 'View trash');
  const trash = page.getByRole('dialog', { name: 'Trash' });
  await trash.locator('.row').filter({ hasText: changed }).getByText('Restore').click();
  await expect(trash.getByText(changed)).toHaveCount(0);
  await trash.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('button', { name: 'Actions for Acceptance Drive' })).toBeFocused();
  await openFolder(page.getByRole('link', { name: folder, exact: true }));
  await expect(page.getByRole('link', { name: new RegExp(changed) })).toBeVisible();
});

test('Review folder grants, remove direct access and retry only a failed a3doc send', async ({ page }) => {
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'studio', name: 'Studio' }] }));
  const person = { principal: 'alex', name: 'Alex Lane', email: null };
  let manageOnly = false,
    refuseWrite = false;
  let shared = false,
    state = 'waiting';
  let canUpload = false;
  const writes: string[] = [];
  await page.route('**/api/folders/docs/shares*', (r) => {
    writes.push(r.request().method());
    if (manageOnly) {
      if (r.request().method() === 'POST') {
        expect(r.request().postDataJSON().permission).toBe('drive:write');
        if (refuseWrite) return r.fulfill({ status: 403, json: { detail: 'Write grant refused' } });
        shared = true;
      } else {
        expect(new URL(r.request().url()).searchParams.get('permission')).toBe('drive:manage');
        manageOnly = false;
      }
    } else shared = r.request().method() === 'POST';
    return r.fulfill({ json: {} });
  });
  await page.route('**/api/files/ink/retry-send', (r) => {
    writes.push('retry');
    state = 'sending';
    return r.fulfill({ json: {} });
  });
  await page.route('**/api/reads', (r) =>
    r.fulfill({
      json: {
        answers: r
          .request()
          .postDataJSON()
          .reads.map(({ id, operation, input }: { id: string; operation: string; input?: { folderId: string } }) => {
            const parent = input?.folderId === 'team';
            const data: Record<string, unknown> = {
              'drive/get-folder': {
                id: input?.folderId,
                name: parent ? 'Team' : 'Invoices',
                path: parent ? 'Team' : 'Team/Invoices',
                parent_id: parent ? 'root' : 'team',
                canManage: true,
                canWrite: true,
              },
              'drive/list-folder-shares': {
                shares: parent
                  ? [{ principal: 'merle', name: 'Merle', permission: 'drive:write' }]
                  : manageOnly
                    ? [{ ...person, permission: 'drive:manage' }]
                    : shared
                      ? [{ ...person, permission: 'drive:write' }]
                      : [],
              },
              'drive/list-people': { people: [person] },
              'drive/people-access': { canManage: true },
              'drive/get-source': {
                source: { provider: 'canopy.a3doc', connectionId: 'first', folder: 'original', canUpload },
                ...(state === 'waiting' ? { signIn: {}, waiting: 1 } : {}),
              },
              'drive/get-file': {
                file: { id: 'ink', name: 'Ink.pdf', folder_id: 'docs', updated_at: '2026-03-16T09:00:00Z' },
                canWrite: true,
                version: null,
              },
              'drive/file-details': { send: { state, error: 'Timeout', attempts: 1 }, canWrite: true, labels: [] },
              'drive/file-graph': { claims: [] },
              'drive/file-tasks': { tasks: [] },
            };
            return { id, result: data[operation] ?? [] };
          }),
      },
    }),
  );
  await page.goto('/v2/documents?space=studio&folder=docs');
  await expect(page.getByText('Upload files')).toHaveCount(0);
  const access = async () => {
    await page.getByRole('button', { name: 'Actions for Invoices' }).click();
    await page.getByRole('menuitem', { name: 'Who has access?' }).click();
  };
  await access();
  await expect(page.getByText(/You manage this space/)).toBeVisible();
  await expect(page.getByText('Inherited from Team')).toBeVisible();
  await expect(page.getByText(/Merle/)).toBeVisible();
  await page.getByLabel('Share folder with').selectOption('alex');
  await expect(page.getByText(/Studio \/ Team\/Invoices and its contents/)).toBeVisible();
  expect(writes).toEqual([]);
  await page.getByText('Save access').click();
  await page.getByText('Remove', { exact: true }).click();
  await page.getByText('Confirm removal').click();
  await expect(page.getByText('No direct grants')).toBeVisible();
  manageOnly = true;
  refuseWrite = true;
  await page.reload();
  await access();
  await expect(page.getByText('Alex Lane · Share only')).toBeVisible();
  await page.getByLabel('Share folder with').selectOption('alex');
  await page.getByText('Save access').click();
  await expect(page.getByText(/Write grant refused/)).toBeVisible();
  expect(writes).toEqual(['POST', 'DELETE', 'DELETE', 'POST']);
  refuseWrite = false;
  await page.getByText('Save access').click();
  await expect(page.getByText('Alex Lane · Edit', { exact: true })).toBeVisible();
  canUpload = true;
  await page.route('**/api/folders/docs/metadata', (r) =>
    r.fulfill({ json: { canWrite: true, path: 'Team/Invoices' } }),
  );
  await page.route('**/api/source', (r) =>
    r.fulfill({
      json: { source: { provider: 'canopy.a3doc', connectionId: 'first', folder: 'replacement', canUpload: true } },
    }),
  );
  await page.route('**/api/folders/docs/content*', (r) => {
    writes.push('unexpected upload');
    return r.abort();
  });
  await page.reload();
  await page
    .locator('.documents input[type=file]')
    .setInputFiles({ name: 'Ink.pdf', buffer: Buffer.from('No transfer'), mimeType: 'application/pdf' });
  await expect(page.getByText(/Destination changed/)).toBeVisible();
  await expect(page.getByText('Retry failed uploads')).toHaveCount(0);
  await page.goto('/v2/documents?space=studio&file=ink');
  await expect(page.getByText(/Waiting for sign-in/)).toBeVisible();
  await expect(page.getByText('Retry')).toHaveCount(0);
  state = 'failed';
  await page.reload();
  await page.getByText('Retry', { exact: true }).click();
  await expect.poll(() => writes.at(-1)).toBe('retry');
  expect(writes).toEqual(['POST', 'DELETE', 'DELETE', 'POST', 'POST', 'DELETE', 'retry']);
});

test('Keep and restore a version, then move to an explicit destination', async ({ page }, info) => {
  await signIn(page);
  const folder = 'Archive ' + info.project.name,
    name = 'Versions-' + info.project.name + '.txt';
  expect((await page.request.post('/api/folders/root/folders', { data: { name: folder } })).ok()).toBeTruthy();
  for (const data of ['First draft', 'Second draft']) {
    const response = await page.request.post('/api/folders/root/content?name=' + name, {
      data,
      headers: { 'content-type': 'text/plain' },
    });
    expect(response.ok()).toBeTruthy();
  }
  await page.goto('/v2/documents');
  await page.locator('.places').getByText('Acceptance Drive').click();
  await filePage(page.getByRole('link', { name: new RegExp(name) }));
  await expect(page.getByText('Second draft')).toBeVisible();
  await side(page, 'History').click();
  await page.getByText('Keep', { exact: true }).last().click();
  await expect(page.getByText('Stop keeping')).toBeVisible();
  page.once('dialog', (d) => d.accept());
  await page.getByText('Restore', { exact: true }).click();
  await expect(page.getByText('First draft')).toBeVisible();
  await page.getByRole('button', { name: 'Actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Move', exact: true }).click();
  await page.getByRole('dialog', { name: 'Move file' }).getByText(folder, { exact: true }).click();
  await expect(page.getByText('Move ' + name + ' to Acceptance Drive / ' + folder)).toBeVisible();
  await page.getByText('Move here', { exact: true }).click();
  await page.getByRole('link', { name: 'Up to ' + folder }).click();
  await expect(page.getByRole('link', { name: new RegExp(name) })).toBeVisible();
});

test('A subfolder writer can open trash without root write access', async ({ page }) => {
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'home', name: 'Home' }] }));
  let restored = false;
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
              'drive/list-trash': restored ? [] : [{ id: 'paper', folder_id: 'shared', name: 'Paper.txt' }],
            };
            return { id, result: results[operation] ?? [] };
          }),
      },
    }),
  );
  await page.route('**/api/files/paper/restore', (r) => {
    restored = true;
    return r.fulfill({ json: {} });
  });
  await page.goto('/v2/documents?space=home&folder=root');
  await page.getByRole('button', { name: 'Actions for Home' }).click();
  await page.getByRole('menuitem', { name: 'View trash' }).click();
  await expect(page.locator('#page').getByText(/^(New folder|Upload files)$/)).toHaveCount(0);
  await page.getByText('Restore', { exact: true }).click();
  await expect(page.getByText('No trashed files')).toBeVisible();
  expect(restored).toBe(true);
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
                file: { id: 'paper', folder_id: 'root', name: 'Paper.txt', updated_at: '2026-03-16T09:00:00Z' },
                canWrite: false,
                version: null,
              },
              'drive/file-details': { labels: [], description: '', canWrite: false },
              'drive/file-graph': { claims: [] },
              'drive/file-tasks': { tasks: [] },
              'drive/list-comments': [
                { id: 'other', authorLabel: 'Bo Reed', created_at: '2026-03-16', body: 'Hello', canDelete: false },
                ...(posted ? [{ id: 'mine', authorLabel: 'Ada Green', created_at: '2026-03-17', body: 'Hello back', canDelete: true }] : []),
              ],
            };
            return { id, result: results[operation] ?? [] };
          }),
      },
    }),
  );
  await page.goto('/v2/documents?space=home&file=paper');
  await side(page, 'History').click();
  await page.getByLabel('New comment').fill('Hello back');
  await page.getByRole('button', { name: 'Post comment' }).click();
  await expect.poll(() => keys.length).toBe(1);
  await page.getByRole('link', { name: 'Up to Home' }).click();
  await page.goBack();
  await side(page, 'History').click();
  await expect(page.getByLabel('New comment')).toBeDisabled();
  release();
  await expect(page.getByRole('alert')).toContainText('Try again');
  await page.getByRole('button', { name: 'Post comment' }).click();
  await expect(page.getByLabel('New comment')).toHaveValue('');
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual([keys[0], keys[0]]);
  const remove = page.getByRole('button', { name: 'Delete comment' });
  await expect(remove).toHaveCount(1);
  page.once('dialog', (d) => d.accept());
  await remove.click();
  await expect(remove).toHaveCount(0);
});
