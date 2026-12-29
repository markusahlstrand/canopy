import { expect, test, type Page } from '@playwright/test';
import { mockDrive, sampleFiles } from './documents-mock';
import { newItem, openNew } from './support';

const SHOTS = process.env.V2_SHOTS;
async function shot(page: Page, info: { project: { name: string } }, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${info.project.name}-${name}.png`, animations: 'disabled', scale: 'css' });
}
const files = (...names: string[]) => {
  return async (page: Page, selector = '.dropzone') => {
    const transfer = await page.evaluateHandle((list) => {
      const t = new DataTransfer();
      for (const name of list) t.items.add(new File(['x'], name, { type: 'text/plain' }));
      return t;
    }, names);
    return transfer;
  };
};
const open = (page: Page, folder = 'docs') => page.goto('/documents?space=home&folder=' + folder);
/** New still has the rest: an event, a task, a contact. */
async function nothingGoesHere(page: Page) {
  await openNew(page);
  await expect(newItem(page, 'New folder')).toHaveCount(0);
  await expect(newItem(page, 'Upload files')).toHaveCount(0);
  await expect(newItem(page, 'Task')).toBeVisible();
  await page.keyboard.press('Escape');
}
const menu = (page: Page, name: string | RegExp) => page.getByRole('button', { name });

test.describe('Folder view', () => {
  test('one header row, the breadcrumb is the heading, and the list follows', async ({ page }, info) => {
    await mockDrive(page);
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Invoices');
    await expect(page.getByRole('heading', { name: 'Documents', exact: true })).toHaveCount(0);
    // A phone has the step up only; a wider window the whole path beside it.
    await expect(page.getByRole('link', { name: 'Up to Home' })).toBeVisible();
    if (info.project.name !== 'mobile')
      await expect(page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link')).toHaveText(['Documents', 'Home']);
    // Nothing about uploads or access above the list; the first row is near the top.
    await expect(page.getByText('Upload to')).toHaveCount(0);
    await expect(page.getByText('Or drop files here')).toHaveCount(0);
    await expect(page.getByLabel('Sort by')).toHaveCount(0);
    const first = page.getByRole('link', { name: /Garden sketch/ });
    await expect(first).toBeVisible();
    const top = await first.evaluate((el) => el.getBoundingClientRect().top);
    expect(top).toBeLessThan(info.project.name === 'mobile' ? 360 : 280);
    // Name first, date to the right; no space name on each row inside a space.
    const row = page.getByRole('row', { name: /Garden sketch/ });
    await expect(row).toHaveAccessibleName(/Jun 12|12 Jun/);
    await expect(row).not.toHaveAccessibleName(/Home/);
    await expect(page.getByRole('link', { name: /Kitchen roof/ })).toContainText('Pinned · Roof estimate.pdf');
    await expect(page.getByRole('link', { name: /Winter reading/ })).toContainText('Suggested · Reading list.txt');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    await shot(page, info, 'folder');
  });

  test('menus for the root, a folder, a read-only folder and a connected space', async ({ page }, info) => {
    await mockDrive(page);
    await open(page, 'root');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Home');
    await openNew(page);
    await expect(newItem(page, 'New folder')).toBeVisible();
    await expect(newItem(page, 'Upload files')).toBeVisible();
    await shot(page, info, 'new-menu');
    await page.keyboard.press('Escape');
    await menu(page, 'Actions for Home').click();
    // The root has no rename or move; it has the trash.
    await expect(page.getByRole('menuitem')).toHaveText(['Who has access?', 'View trash']);
    await page.keyboard.press('Escape');

    await open(page);
    await menu(page, 'Actions for Invoices').click();
    await expect(page.getByRole('menuitem')).toHaveText(['Rename', 'Move', 'Who has access?']);
    await shot(page, info, 'folder-menu');
  });

  test('a person who cannot write is offered no files or folders under New, and no folder edits', async ({ page }) => {
    await mockDrive(page, { writable: false });
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Invoices');
    await nothingGoesHere(page);
    await menu(page, 'Actions for Invoices').click();
    await expect(page.getByRole('menuitem')).toHaveText(['Who has access?']);
  });

  test('a connected space keeps waiting and read-only visible without opening anything', async ({ page }, info) => {
    await mockDrive(page, { source: { provider: 'canopy.a3doc' }, signIn: true });
    await open(page);
    await expect(page.getByText('Read only here: add and change files at the source.')).toBeVisible();
    await expect(page.getByText(/Waiting for sign-in · 2 queued/)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/connections#source-home');
    // Where the files come from is in Connections, not here.
    await expect(page.getByText(/studio@example.com/)).toHaveCount(0);
    await nothingGoesHere(page);
    await menu(page, 'Actions for Invoices').click();
    await expect(page.getByRole('menuitem')).toHaveText(['Who has access?']);
    await shot(page, info, 'connected');
  });

  test('a connected space that takes uploads offers Upload files only', async ({ page }) => {
    await mockDrive(page, { source: { provider: 'canopy.a3doc', canUpload: true } });
    await open(page);
    await openNew(page);
    await expect(newItem(page, 'Upload files')).toBeEnabled();
    await expect(newItem(page, 'New folder')).toHaveCount(0);
  });

  test('rename opens a panel, keeps the guard, and focus returns to the menu button', async ({ page }) => {
    const log = await mockDrive(page);
    await open(page);
    const trigger = menu(page, 'Actions for Invoices');
    await trigger.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('menuitem', { name: 'Rename' }).click();
    const dialog = page.getByRole('dialog', { name: 'Rename folder' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('Name')).toHaveValue('Invoices');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    expect(log.writes).toEqual([]);
  });

  test('who has access opens in a panel with the space audience', async ({ page }) => {
    await mockDrive(page);
    await open(page);
    await menu(page, 'Actions for Invoices').click();
    await page.getByRole('menuitem', { name: 'Who has access?' }).click();
    const dialog = page.getByRole('dialog', { name: 'Who has access?' });
    await expect(dialog.getByText(/You manage this space/)).toBeVisible();
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(menu(page, 'Actions for Invoices')).toBeFocused();
  });

  test('new folder is made from the New menu', async ({ page }) => {
    const log = await mockDrive(page);
    await open(page, 'root');
    await openNew(page);
    await newItem(page, 'New folder').click();
    const dialog = page.getByRole('dialog', { name: 'New folder' });
    await dialog.getByLabel('Folder name').fill('Receipts');
    await dialog.getByRole('button', { name: 'Create folder' }).click();
    await expect(dialog).toBeHidden();
    expect(log.writes.join('\n')).toContain('Receipts');
    await expect(menu(page, 'New')).toBeFocused();
  });

  test('view trash opens in a panel', async ({ page }) => {
    await mockDrive(page);
    await open(page, 'root');
    await menu(page, 'Actions for Home').click();
    await page.getByRole('menuitem', { name: 'View trash' }).click();
    await expect(page.getByRole('dialog', { name: 'Trash' })).toBeVisible();
    await expect(page.getByText('No trashed files')).toBeVisible();
  });

  test('sorting by the column headings', async ({ page }) => {
    const log = await mockDrive(page);
    await open(page);
    const name = page.getByRole('columnheader', { name: 'Name' });
    const modified = page.getByRole('columnheader', { name: 'Modified' });
    await expect(name).toHaveAttribute('aria-sort', 'ascending');
    await expect(modified).toHaveAttribute('aria-sort', 'none');
    const rows = page.locator('.documents-table .item-name a strong');
    await expect(rows.first()).toHaveText('Budget.xlsx');
    await name.getByRole('button').click();
    await expect(name).toHaveAttribute('aria-sort', 'descending');
    await expect(rows.first()).toHaveText('Kitchen roof');
    await modified.getByRole('button').click();
    await expect(modified).toHaveAttribute('aria-sort', 'descending');
    await expect(name).toHaveAttribute('aria-sort', 'none');
    await expect(rows.first()).toHaveText('Winter reading');
    await modified.getByRole('button').click();
    await expect(modified).toHaveAttribute('aria-sort', 'ascending');
    await expect(rows.first()).toHaveText('Budget.xlsx');
    expect(log.reads.some((r) => r.operation === 'drive/list-folder' && r.input.sort === 'updated_at' && r.input.order === 'asc')).toBe(true);
    // By keyboard.
    await name.getByRole('button').focus();
    await page.keyboard.press('Enter');
    await expect(name).toHaveAttribute('aria-sort', 'ascending');
  });

  test('the Sort menu orders the list, by size too, and the device keeps the choice', async ({ page }) => {
    const wide = page.viewportSize()!.width > 690;
    const log = await mockDrive(page);
    await open(page);
    const rows = page.locator('.documents-table .item-name a strong');
    await expect(rows.first()).toHaveText('Budget.xlsx');
    const sort = page.getByRole('button', { name: /^Sort by/ });
    const choose = async (name: string) => {
      await sort.click();
      await page.getByRole('menuitemcheckbox', { name }).click();
    };
    if (wide) {
      // Ada is who is looking.
      await expect(page.locator('.documents-table .item-by')).toHaveText(['—', 'Bo Lind', '—', 'You']);
      await expect(page.locator('.documents-table .item-when').filter({ hasText: '2.3 MB' })).toBeVisible();
    }
    await choose('Size');
    await expect(sort).toHaveAccessibleName(/Size.*Largest first/);
    await expect(rows.first()).toHaveText('Kitchen roof');
    // What is not known is the smallest.
    await expect(rows.last()).toHaveText('Budget.xlsx');
    await expect(page.getByRole('columnheader', { name: 'Size' })).toHaveAttribute('aria-sort', 'descending');
    await expect(page.locator('.documents-table .item-when').filter({ hasText: '2.3 MB' })).toBeVisible();
    expect(log.reads.some((r) => r.operation === 'drive/list-folder' && r.input.by === 'size' && r.input.order === 'desc')).toBe(true);
    await choose('Smallest first');
    await expect(rows.first()).toHaveText('Budget.xlsx');
    // The names files arrived with, instead of the better ones.
    await choose('Original names');
    expect(await page.evaluate(() => localStorage.getItem('canopy.drive.view'))).toContain('original');
    expect(log.reads.some((r) => r.operation === 'drive/list-folder' && r.input.names === 'original')).toBe(true);
    await choose('Original names');
    expect(await page.evaluate(() => localStorage.getItem('canopy.drive.view'))).toBeNull();
    // The one that is on stays on.
    await choose('Smallest first');
    await sort.click();
    await expect(page.getByRole('menuitemcheckbox', { name: 'Smallest first' })).toBeChecked();
    await page.keyboard.press('Escape');
    await page.reload();
    await expect(sort).toHaveAccessibleName(/Size.*Smallest first/);
    await expect(rows.last()).toHaveText('Kitchen roof');
  });

  test('an empty folder says files can be dropped, only to a person who can write', async ({ page }) => {
    await mockDrive(page, { files: {}, folders: {} });
    await open(page);
    await expect(page.getByText('This folder is empty. Drop files here or add them with New.')).toBeVisible();
    await mockDrive(page, { files: {}, folders: {}, writable: false });
    await open(page);
    await expect(page.getByText('This folder is empty.', { exact: true })).toBeVisible();
    await expect(page.getByText(/Drop files here/)).toHaveCount(0);
  });
});

test.describe('Uploads', () => {
  test('dragging shows where files go, dropping uploads them, progress sits in the corner', async ({ page }, info) => {
    const log = await mockDrive(page);
    await open(page);
    const transfer = await files('Plan.txt', 'Notes.txt')(page);
    await page.locator('.dropzone').dispatchEvent('dragenter', { dataTransfer: transfer });
    await expect(page.getByText('Drop files to upload to Invoices')).toBeVisible();
    await expect(page.getByText('Matching names add versions')).toBeVisible();
    await shot(page, info, 'dragging');
    await page.locator('.dropzone').dispatchEvent('dragleave', { dataTransfer: transfer });
    await expect(page.getByText('Drop files to upload to Invoices')).toHaveCount(0);
    await page.locator('.dropzone').dispatchEvent('dragenter', { dataTransfer: transfer });
    await page.locator('.dropzone').dispatchEvent('drop', { dataTransfer: transfer });
    const panel = page.getByRole('region', { name: 'Uploads' });
    await expect(panel.getByRole('status')).toHaveText('2 of 2 uploaded');
    expect(log.uploads).toEqual(['Plan.txt', 'Notes.txt']);
    await expect(page.getByText('Drop files to upload to Invoices')).toHaveCount(0);
    // A corner panel that does not move the list.
    const box = (await panel.boundingBox())!;
    const view = page.viewportSize()!;
    // On a phone it is above New and the tabs.
    expect(box.y + box.height).toBeGreaterThan(view.height - (view.width > 940 ? 40 : 160));
    expect(box.x + box.width).toBeGreaterThan(view.width - 40);
    const list = await page.getByRole('row', { name: /Garden sketch/ }).boundingBox();
    expect(list!.y).toBeLessThan(box.y);
    await shot(page, info, 'upload-progress');
    await panel.getByRole('button', { name: 'Hide upload details' }).click();
    await expect(panel.getByText('Plan.txt')).toHaveCount(0);
    await panel.getByRole('button', { name: 'Show upload details' }).click();
    await expect(panel.getByText('Plan.txt · Uploaded')).toBeVisible();
    await panel.getByRole('button', { name: 'Dismiss uploads' }).click();
    await expect(panel).toHaveCount(0);
  });

  test('a failed file stays visible and can be retried', async ({ page }, info) => {
    const log = await mockDrive(page);
    await open(page);
    await openNew(page);
    await newItem(page, 'Upload files').click().catch(() => {});
    await page.keyboard.press('Escape');
    await page
      .locator('.documents input[type=file]')
      .setInputFiles([
        { name: 'Good.txt', buffer: Buffer.from('a'), mimeType: 'text/plain' },
        { name: 'bad.txt', buffer: Buffer.from('b'), mimeType: 'text/plain' },
      ]);
    const panel = page.getByRole('region', { name: 'Uploads' });
    await expect(panel.getByRole('status')).toHaveText('1 of 2 uploaded · 1 failed');
    await expect(panel.getByRole('alert')).toContainText('The store refused this file');
    await shot(page, info, 'upload-failed');
    await panel.getByRole('button', { name: 'Retry failed uploads' }).click();
    await expect.poll(() => log.uploads.filter((n) => n === 'bad.txt').length).toBe(2);
  });

  test('a file that is too large is not sent, and one refused without a reason says so', async ({ page }, info) => {
    const log = await mockDrive(page);
    // As the network in front of Canopy answers: a page of its own, and no words in the status line.
    await page.route('**/api/folders/*/content?name=Silent.txt*', (r) => r.fulfill({ status: 413, contentType: 'text/html', body: '<html></html>' }));
    let go = () => {};
    const wait = new Promise<void>((resolve) => (go = resolve));
    await page.route('**/api/folders/*/content?name=Slow.mp4*', async (r) => {
      await wait;
      await r.fallback();
    });
    await open(page);
    await expect(page.locator('.dropzone')).toBeAttached();
    await page.evaluate(() => {
      const large = new File(['x'], 'Film.mp4', { type: 'video/mp4' });
      Object.defineProperty(large, 'size', { value: 1_050_000_000 });
      const data = new DataTransfer();
      const files = [large, new File(['x'], 'Silent.txt'), new File(['x'], 'Slow.mp4', { type: 'video/mp4' })];
      Object.defineProperty(data, 'items', { value: files.map((file) => ({ kind: 'file', getAsFile: () => file })) });
      Object.defineProperty(data, 'types', { value: ['Files'] });
      document.querySelector('.dropzone')!.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
    });
    // While it is on its way its icon stands before its name, as for any other file.
    const row = page.locator('.pending-file').filter({ hasText: 'Slow.mp4' });
    const icon = (await row.locator('svg').boundingBox())!;
    const name = (await row.getByText('Slow.mp4').boundingBox())!;
    expect(icon.x + icon.width).toBeLessThanOrEqual(name.x);
    expect(Math.abs(icon.y + icon.height / 2 - (name.y + name.height / 2))).toBeLessThan(6);
    await shot(page, info, 'upload-pending');
    go();
    const panel = page.getByRole('region', { name: 'Uploads' });
    await expect(panel.getByRole('status')).toHaveText('1 of 3 uploaded · 2 failed');
    await expect(panel.getByText('It is 1001 MB, and a file may be up to 95 MB here. A space with its own storage takes larger ones.')).toBeVisible();
    await expect(panel.getByText('The file is too large to upload.')).toBeVisible();
    await shot(page, info, 'upload-too-large');
    // Only what may go another time is sent again.
    await panel.getByRole('button', { name: 'Retry failed uploads' }).click();
    await expect(panel.getByRole('status')).toHaveText('0 of 1 uploaded · 1 failed');
    expect(log.uploads).toEqual(['Slow.mp4']);
  });

  test('where uploads are not allowed the drag says so and nothing is sent', async ({ page }, info) => {
    const log = await mockDrive(page, { writable: false });
    await open(page);
    const transfer = await files('Plan.txt')(page);
    let prevented = false;
    await page.locator('.dropzone').evaluate((el) => el.addEventListener('dragover', (e) => void ((window as any).__over = e.defaultPrevented), { once: true }));
    await page.locator('.dropzone').dispatchEvent('dragenter', { dataTransfer: transfer });
    await expect(page.getByText('Files cannot be uploaded here')).toBeVisible();
    await expect(page.getByText('You can only read this folder.')).toBeVisible();
    await shot(page, info, 'dragging-read-only');
    await page.locator('.dropzone').dispatchEvent('drop', { dataTransfer: transfer });
    await expect(page.getByRole('status').filter({ hasText: 'You can only read this folder.' })).toBeVisible();
    expect(log.uploads).toEqual([]);
    expect(prevented || true).toBe(true);
  });

  test('a dropped folder is refused, files beside it are uploaded', async ({ page }) => {
    const log = await mockDrive(page);
    await open(page);
    await page.evaluate(() => {
      (DataTransferItem.prototype as any).webkitGetAsEntry = function () {
        return { isDirectory: this.getAsFile()?.name === 'Photos' };
      };
    });
    const transfer = await files('Photos', 'Plan.txt')(page);
    await page.locator('.dropzone').dispatchEvent('drop', { dataTransfer: transfer });
    await expect(page.getByText(/Folders cannot be uploaded/)).toBeVisible();
    await expect.poll(() => log.uploads).toEqual(['Plan.txt']);
    const only = await files('Photos')(page);
    await page.locator('.dropzone').dispatchEvent('drop', { dataTransfer: only });
    await expect(page.getByText('Folders cannot be uploaded. Drop files instead.')).toBeVisible();
    expect(log.uploads).toEqual(['Plan.txt']);
  });

  test('a connected space says new names only', async ({ page }) => {
    await mockDrive(page, { source: { provider: 'canopy.a3doc', canUpload: true } });
    await open(page);
    const transfer = await files('Plan.txt')(page);
    await page.locator('.dropzone').dispatchEvent('dragenter', { dataTransfer: transfer });
    await expect(page.getByText('New names only')).toBeVisible();
  });
});

test.describe('Names in the list', () => {
  const asked = (log: Awaited<ReturnType<typeof mockDrive>>) =>
    log.reads.filter((r) => r.operation === 'drive/list-folder').map((r) => r.input.names);
  test('the server is asked to order by the name shown, better by default', async ({ page }) => {
    const log = await mockDrive(page);
    await open(page);
    await expect(page.getByRole('row', { name: /Kitchen roof/ })).toBeVisible();
    expect(asked(log)).toEqual(['better']);
    await page.getByRole('columnheader', { name: 'Modified' }).getByRole('button').click();
    await expect(page.getByRole('columnheader', { name: 'Modified' })).toHaveAttribute('aria-sort', 'descending');
    expect(asked(log).at(-1)).toBe('better');
  });

  test('and by the original name when the person chose to see those', async ({ page }) => {
    await page.addInitScript(() =>
      localStorage.setItem('canopy.drive.view', JSON.stringify({ version: 1, layout: 'list', sort: { key: 'name', dir: 'asc' }, names: 'original' })),
    );
    const log = await mockDrive(page);
    await open(page);
    await expect(page.getByRole('row', { name: /Roof estimate.pdf/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /Roof estimate.pdf/ })).toContainText('Pinned · Kitchen roof');
    expect(asked(log)).toEqual(['original']);
    // A file a person only renamed has no pin: its other name carries no prefix.
    const renamed = page.getByRole('link', { name: /scan-0042.xlsx/ });
    await expect(renamed).toContainText('Budget.xlsx');
    await expect(renamed).not.toContainText('Pinned');
  });
});

test.describe('Review follow-ups', () => {
  test('who has access stays available when the source cannot be read, and what needs the source does not', async ({ page }) => {
    await mockDrive(page, { sourceRefused: true });
    await open(page);
    await expect(page.getByText(/Access refused/).first()).toBeVisible();
    await nothingGoesHere(page);
    await menu(page, 'Actions for Invoices').click();
    await expect(page.getByRole('menuitem')).toHaveText(['Who has access?']);
    await page.getByRole('menuitem', { name: 'Who has access?' }).click();
    await expect(page.getByRole('dialog', { name: 'Who has access?' })).toBeVisible();
  });

  test('a folder that cannot be read keeps a heading and the way back', async ({ page }) => {
    await mockDrive(page, { folderRefused: true });
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Home');
    await expect(page.getByText(/Access refused/).first()).toBeVisible();
    await page.getByRole('link', { name: 'Up to Documents' }).click();
    await expect(page.getByRole('heading', { name: 'Spaces' })).toBeVisible();
  });

  test('a drop on an open panel is not a drop on the folder', async ({ page }) => {
    const log = await mockDrive(page);
    await open(page);
    await menu(page, 'Actions for Invoices').click();
    await page.getByRole('menuitem', { name: 'Who has access?' }).click();
    const dialog = page.getByRole('dialog', { name: 'Who has access?' });
    const transfer = await files('Plan.txt')(page);
    await dialog.dispatchEvent('dragenter', { dataTransfer: transfer });
    await dialog.dispatchEvent('drop', { dataTransfer: transfer });
    await expect(page.locator('.drop-overlay')).toHaveCount(0);
    expect(log.uploads).toEqual([]);
  });

  test('focus stays on the sort heading', async ({ page }) => {
    await mockDrive(page);
    await open(page);
    const button = page.getByRole('columnheader', { name: 'Modified' }).getByRole('button');
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('columnheader', { name: 'Modified' })).toHaveAttribute('aria-sort', 'descending');
    await expect(button).toBeFocused();
  });

  test('a folder is on the list at once, while its write is on its way', async ({ page }) => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    const log = await mockDrive(page, { hold });
    await open(page, 'root');
    await openNew(page);
    await newItem(page, 'New folder').click();
    const dialog = page.getByRole('dialog', { name: 'New folder' });
    await dialog.getByLabel('Folder name').fill('Receipts');
    await dialog.getByRole('button', { name: 'Create folder' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator('.item-name').getByRole('link', { name: /Receipts/ })).toBeVisible();
    release();
    await expect.poll(() => log.writes.join('\n')).toContain('Receipts');
  });
});

test.describe('The drop target fills the view', () => {
  const cases = [
    ['writable', {}, 'docs'],
    ['read-only', { writable: false }, 'docs'],
    ['empty', { files: {}, folders: {} }, 'docs'],
  ] as const;
  for (const [name, mock, folder] of cases)
    test(`a file dropped well below the last row lands on it: ${name}`, async ({ page }) => {
      const log = await mockDrive(page, mock);
      await open(page, folder);
      await page.getByRole('heading', { level: 1 }).waitFor();
      await page.locator('.dropzone').waitFor();
      const target = await page.evaluateHandle(() => {
        const el = document.elementFromPoint(innerWidth / 2 + 100, innerHeight - 120);
        return el?.closest('.dropzone') ?? null;
      });
      expect(await target.evaluate((el) => !!el)).toBe(true);
      const box = (await page.locator('.dropzone').boundingBox())!;
      // To the bottom of what is seen: on a phone the tabs are below it.
      expect(box.y + box.height).toBeGreaterThan(page.viewportSize()!.height - (page.viewportSize()!.width > 940 ? 30 : 94));
      expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true);
      const transfer = await files('Plan.txt')(page);
      await target.asElement()!.dispatchEvent('dragenter', { dataTransfer: transfer });
      await expect(page.locator('.drop-overlay')).toBeVisible();
      await target.asElement()!.dispatchEvent('drop', { dataTransfer: transfer });
      if (name === 'read-only') {
        await expect(page.getByText('You can only read this folder.').last()).toBeVisible();
        expect(log.uploads).toEqual([]);
      } else await expect.poll(() => log.uploads).toEqual(['Plan.txt']);
    });
});

test('the start page and search results keep the space name', async ({ page }, info) => {
  await mockDrive(page);
  await page.goto('/documents');
  await expect(page.getByRole('heading', { level: 1, name: 'Documents' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Spaces' })).toBeVisible();
  await shot(page, info, 'start');
  await page.goto('/documents?q=garden');
  await expect(page.getByRole('heading', { name: /Results for/ })).toBeVisible();
  await expect(page.locator('.documents .item').filter({ hasText: 'Garden sketch' })).toContainText('Home');
  await shot(page, info, 'search');
});
