import { test, expect, type Page } from '@playwright/test';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

// Synthetic data only: invented people, names and texts.
const sites = [
  { name: 'Home', slug: 'home', icon: 'home' },
  { name: 'Studio', slug: 'studio', icon: 'folder' },
];
const entity = { id: 'a', type: 'Organization', name: 'Willow Books', status: 'accepted' };
const address = (display: string) => ({ kind: 'value', valueKind: 'text', value: display, display });
const proposal = {
  id: 'new',
  reviewToken: 'a'.repeat(64),
  subject: { kind: 'entity', entity },
  predicate: 'address',
  object: address('7 Tree Walk'),
  fileId: 'invoice',
  fileName: 'New invoice.txt',
  versionId: 'v4',
  quote: 'Office at 7 Tree Walk',
  confidence: 0.91,
  validTime: '2026-04-04',
  ingestTime: '2026-04-12',
  status: 'suggested',
  replaces: ['4 Pine Road'],
  canWrite: true,
  extractedBy: 'ai:synthetic',
};
const current = {
  ...proposal,
  id: 'old',
  object: address('4 Pine Road'),
  fileId: 'receipt',
  fileName: 'Receipt.txt',
  versionId: 'v1',
  quote: 'Office at 4 Pine Road',
  status: 'accepted',
  replaces: [],
};
const texts: Record<string, string> = {
  v4: 'INVOICE 114\nFrom Willow Books\nOffice at 7 Tree Walk\nPayable within 30 days.\n' + 'Line item, synthetic.\n'.repeat(40),
  v5: 'INVOICE 114 (corrected)\nFrom Willow Books\nOffice at 9 Elm Lane\nPayable within 14 days.\n',
  v1: 'RECEIPT 77\nWillow Books\nOffice at 4 Pine Road\nThank you.\n',
};
// A one-page PDF with a line of text, built by hand so that nothing real is needed.
const pdf = (() => {
  const body = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const stream = 'BT /F1 18 Tf 20 150 Td (Synthetic scan. Office at 7 Tree Walk) Tj ET';
  body[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = '%PDF-1.4\n';
  const at: number[] = [];
  body.forEach((b, i) => { at.push(out.length); out += `${i + 1} 0 obj\n${b}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 6\n0000000000 65535 f \n` + at.map((n) => String(n).padStart(10, '0') + ' 00000 n \n').join('');
  return out + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
})();
const file = (id: string, name: string, version: string) => ({
  file: { id, name, folder_id: 'root', original_name: name, updated_at: '2026-04-12T10:00:00Z' },
  version: { id: version, mime: 'text/plain', size: texts[version]!.length, source: 'blob', blob_ref: 'b', created_at: '2026-04-20T10:00:00Z' },
  canWrite: false,
});

async function mock(page: Page, opts: { secret?: boolean } = {}) {
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: sites }));
  await page.route('**/api/reads', (r) => {
    const home = r.request().headers()['x-site'] === 'home';
    const answers = r
      .request()
      .postDataJSON()
      .reads.map(({ operation, id, input }: { operation: string; id: string; input?: { fileId?: string; versionId?: string } }) => {
        if (operation === 'drive/get-file') {
          if (input?.fileId === 'receipt' && opts.secret) return { id, problem: { status: 403 } };
          if (input?.fileId === 'scan')
            return {
              id,
              result: {
                ...file('scan', 'Scanned letter.pdf', 'v1'),
                version: { id: 'scan1', mime: 'application/pdf', size: pdf.length, source: 'blob', blob_ref: 'b', created_at: '2026-04-20T10:00:00Z' },
              },
            };
          return {
            id,
            result:
              input?.fileId === 'invoice' ? file('invoice', 'New invoice.txt', 'v5') : file('receipt', 'Receipt.txt', 'v1'),
          };
        }
        // Asked for by id: the panel never lists versions, so one far back in the history is found too.
        if (operation === 'drive/get-version')
          return input?.versionId === 'v4'
            ? {
                id,
                result: {
                  file: file('invoice', 'New invoice.txt', 'v4').file,
                  version: { ...file('invoice', 'New invoice.txt', 'v4').version, created_at: '2026-04-12T10:00:00Z' },
                },
              }
            : input?.versionId === 'broken'
              ? { id, problem: { status: 503 } }
              : { id, problem: { status: 404 } };
        // The Documents page lists versions; the panel does not.
        if (operation === 'drive/file-versions') return { id, result: [] };
        if (operation === 'drive/file-details') return { id, result: { labels: [], description: '', revision: 0 } };
        if (operation === 'drive/file-tasks') return { id, result: { tasks: [] } };
        if (operation === 'drive/get-source') return { id, result: { source: null } };
        if (operation === 'drive/get-folder') return { id, result: { id: 'root', name: 'Root' } };
        if (operation === 'drive/file-graph') return { id, result: { claims: [proposal, current], canWrite: true } };
        if (operation === 'drive/graph-entities')
          return { id, result: { entities: [{ entity, documents: 1 }], canMerge: false } };
        if (operation === 'drive/graph-entity') return { id, result: { entity, claims: [current], connections: [] } };
        if (operation === 'drive/list-shared-folders') return { id, result: { folders: [] } };
        if (operation.startsWith('drive/list-')) return { id, result: [] };
        return { id, result: { claims: home ? [proposal] : [], canWrite: true } };
      });
    return r.fulfill({ json: { answers } });
  });
  await page.route('**/api/files/*/versions/*/content*', (r) => {
    const version = r.request().url().split('/versions/')[1]!.split('/')[0]!;
    if (version === 'scan1') return r.fulfill({ body: pdf, contentType: 'application/pdf' });
    return r.fulfill({ body: texts[version] ?? 'No such text', contentType: 'text/plain; charset=utf-8' });
  });
}
const panel = (page: Page) => page.getByRole('complementary', { name: 'Document' });
const shot = (page: Page, name: string, info: { project: { name: string } }) =>
  process.env.V2_SHOTS
    ? page.screenshot({ path: `${process.env.V2_SHOTS}/${info.project.name}-${name}.png`, animations: 'disabled', scale: 'css' })
    : undefined;

test('a document opens beside Review, keeps the list as it was, and closes every way', async ({ page }, info) => {
  const phone = info.project.name === 'mobile';
  await mock(page);
  await page.goto('/v2/memory/review');
  const search = page.getByRole('searchbox', { name: 'Search Memory' });
  await search.fill('Willow');
  // Room to scroll, so that a list that jumped would show.
  await page.evaluate(() => {
    document.getElementById('page')!.style.minHeight = '2600px';
    scrollTo(0, 180);
  });
  const link = page.getByRole('link', { name: 'New invoice.txt' }).first();
  await expect(link).toHaveAttribute('href', '/v2/documents?space=home&file=invoice');
  expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0);
  const pageWidth = (await page.locator('#page').boundingBox())!.width;
  await link.scrollIntoViewIfNeeded();
  const at = (await link.boundingBox())!.y;
  await link.click();

  await expect(panel(page)).toBeVisible();
  await expect(panel(page).getByRole('heading', { name: 'New invoice.txt' })).toBeFocused();
  // The address says which document, in ids. No name, no quote, no value.
  const url = new URL(page.url());
  expect(url.searchParams.get('doc')).toBe('invoice');
  expect(url.searchParams.get('in')).toBe('home');
  expect(url.search).not.toMatch(/invoice\.txt|Tree|Willow/i);
  // The fact's quote above the document, and the quote found and marked in the text.
  await expect(panel(page).locator('.doc-quote')).toContainText('Office at 7 Tree Walk');
  // The fact came from an earlier version: said, with the way to the newer one.
  await expect(panel(page)).toContainText('A newer version of this document exists');
  await expect(panel(page).locator('mark')).toHaveText('Office at 7 Tree Walk');
  // The text is not boxed in a shorter scroller of its own, or a mark far down could not be seen.
  await expect(panel(page).locator('pre')).toHaveCSS('max-height', 'none');
  await expect(panel(page).getByRole('link', { name: 'Open in Documents' })).toHaveAttribute('href', /\/v2\/documents\?space=home&file=invoice/);
  await expect(search).toHaveValue('Willow');
  // What was read is where it was, also when something above it now takes another line.
  expect(Math.abs((await link.boundingBox())!.y - at)).toBeLessThan(2);
  if (phone) {
    const box = (await panel(page).boundingBox())!;
    expect(box.x).toBe(0);
    expect(box.width).toBe(page.viewportSize()!.width);
    await expect(page.locator('#page')).toHaveJSProperty('inert', true);
    // The shell's own menu button is behind the panel, so it cannot be reached either.
    expect(await page.evaluate(() => document.querySelector('canopy-app-shell')!.shadowRoot!.querySelector('.topbar')!.hasAttribute('inert'))).toBe(true);
  } else {
    expect((await page.locator('#page').boundingBox())!.width).toBeLessThan(pageWidth);
    await expect(page.locator('#page')).toHaveJSProperty('inert', false);
    expect(await page.evaluate(() => document.querySelector('canopy-app-shell')!.shadowRoot!.querySelector('.topbar')!.hasAttribute('inert'))).toBe(false);
  }
  const background = () => panel(page).evaluate((e) => getComputedStyle(e).backgroundColor);
  let light = '';
  for (const mode of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: mode });
    await expect(panel(page)).toBeVisible();
    // The theme follows the system setting a moment later.
    if (mode === 'light') light = await background();
    else await expect.poll(background).not.toBe(light);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    if (process.env.V2_SHOTS) await shot(page, 'review-open-' + mode, info);
  }
  await page.emulateMedia({ colorScheme: 'light' });

  // The newer version is offered and shown.
  await panel(page).getByRole('button', { name: 'Show the newer version' }).click();
  await expect(panel(page)).toContainText('Office at 9 Elm Lane');
  await expect(panel(page).locator('mark')).toHaveCount(0);

  // Another document opens in the same panel, and Back still needs only one step.
  if (!phone) {
    await page.getByRole('link', { name: 'Receipt.txt' }).first().click();
    await expect(panel(page)).toContainText('Office at 4 Pine Road');
    await expect(panel(page).getByRole('heading', { name: 'Receipt.txt' })).toBeVisible();
    await expect(search).toHaveValue('Willow');
    // Buttons in the list work while it is open.
    await expect(page.getByRole('button', { name: 'Reject' }).first()).toBeEnabled();
  }

  // Escape closes and focus returns to the link that was used.
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  expect(new URL(page.url()).searchParams.has('doc')).toBe(false);
  await expect(phone ? link : page.getByRole('link', { name: 'Receipt.txt' }).first()).toBeFocused();
  await expect(search).toHaveValue('Willow');
  expect(Math.abs((await link.boundingBox())!.y - at)).toBeLessThan(2);

  // Back closes; Forward and a reload keep it.
  await link.click();
  await expect(panel(page)).toBeVisible();
  await page.goBack();
  await expect(panel(page)).toHaveCount(0);
  await page.goForward();
  await expect(panel(page)).toBeVisible();
  await page.reload();
  await expect(panel(page)).toBeVisible();
  await expect(panel(page).getByRole('heading', { name: 'New invoice.txt' })).toBeVisible();
  // The quote is found again from the fact after a reload.
  await expect(panel(page).locator('.doc-quote')).toContainText('Office at 7 Tree Walk');
  await panel(page).getByRole('button', { name: 'Close' }).click();
  await expect(panel(page)).toHaveCount(0);
});

test('a copied link and a modified click still go to the document page', async ({ page, context }) => {
  await mock(page);
  await page.goto('/v2/memory/review');
  const link = page.getByRole('link', { name: 'New invoice.txt' }).first();
  await expect(link).toBeVisible();
  const popup = context.waitForEvent('page');
  await link.click({ modifiers: ['ControlOrMeta'] });
  const opened = await popup;
  await expect(opened).toHaveURL(/\/v2\/documents\?space=home&file=invoice/);
  await expect(panel(page)).toHaveCount(0);
  await opened.close();
  await page.goto('/v2/documents?space=home&file=invoice');
  await expect(page.getByRole('heading', { name: 'New invoice.txt' })).toBeVisible();
});

test('a document that cannot be read says so and shows nothing of it', async ({ page }) => {
  await mock(page, { secret: true });
  await page.goto('/v2/memory/review');
  await page.getByRole('link', { name: 'Receipt.txt' }).first().click();
  await expect(panel(page)).toBeVisible();
  await expect(panel(page).getByRole('heading', { name: 'Document unavailable' })).toBeVisible();
  await expect(panel(page)).toContainText('can’t be opened');
  await expect(panel(page)).not.toContainText('Receipt');
  await expect(panel(page)).not.toContainText('Pine Road');
  await expect(panel(page).locator('pre, object, img, .doc-quote')).toHaveCount(0);
  await expect(panel(page).getByRole('link', { name: 'Open in Documents' })).toHaveCount(0);
  await panel(page).getByRole('button', { name: 'Close' }).click();
  await expect(panel(page)).toHaveCount(0);
});

test('the width is resized, remembered on the device, and covers the screen on a phone', async ({ page }, info) => {
  test.skip(info.project.name === 'mobile', 'The handle is for wide windows');
  await mock(page);
  await page.goto('/v2/memory/review?doc=invoice&in=home&v=v4');
  await expect(panel(page).getByRole('heading', { name: 'New invoice.txt' })).toBeVisible();
  const separator = panel(page).getByRole('separator', { name: 'Resize preview' });
  const first = (await panel(page).boundingBox())!.width;
  await separator.focus();
  await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => (await panel(page).boundingBox())!.width).toBeGreaterThan(first);
  const wider = (await panel(page).boundingBox())!.width;
  await page.reload();
  await expect(panel(page).getByRole('heading', { name: 'New invoice.txt' })).toBeVisible();
  expect((await panel(page).boundingBox())!.width).toBe(wider);
  // A narrow window covers the screen with the same panel, and Close is the way back.
  await page.setViewportSize({ width: 900, height: 800 });
  expect((await panel(page).boundingBox())!.width).toBe(900);
  await panel(page).getByRole('button', { name: 'Close' }).click();
  await expect(panel(page)).toHaveCount(0);
});

test('a suggestion with several sources steps between them in Inbox', async ({ page }, info) => {
  const second = { ...proposal, id: 'second', fileId: 'receipt', fileName: 'Receipt.txt', versionId: 'v1', quote: 'Office at 7 Tree Walk' };
  await mock(page);
  await page.route('**/api/reads', (r) => {
    const body = r.request().postDataJSON();
    if (!body.reads.some((x: { operation: string }) => x.operation === 'drive/graph-suggestions')) return r.fallback();
    return r.fulfill({
      json: {
        answers: body.reads.map(({ operation, id }: { operation: string; id: string }) => ({
          id,
          result:
            operation === 'drive/graph-suggestions'
              ? { claims: r.request().headers()['x-site'] === 'home' ? [proposal, second] : [], canWrite: true }
              : operation === 'drive/file-graph'
                ? { claims: [proposal, second], canWrite: true }
                : { claims: [], canWrite: true },
        })),
      },
    });
  });
  await page.route('**/api/flows', (r) => r.fulfill({ json: { spaces: sites, flows: [] } }));
  await page.route('**/api/flow-deliveries?*', (r) => r.fulfill({ json: { deliveries: [] } }));
  await page.route('**/api/source', (r) => r.fulfill({ json: { source: null } }));
  await page.goto('/v2/inbox');
  const link = page.getByRole('link', { name: 'New invoice.txt' });
  await link.click();
  await expect(panel(page)).toBeVisible();
  await expect(panel(page).getByText('1 of 2')).toBeVisible();
  await expect(panel(page).locator('.doc-quote')).toContainText('Office at 7 Tree Walk');
  await panel(page).getByRole('button', { name: 'Next source' }).click();
  await expect(panel(page).getByRole('heading', { name: 'Receipt.txt' })).toBeVisible();
  await expect(panel(page).getByText('2 of 2')).toBeVisible();
  expect(new URL(page.url()).searchParams.get('doc')).toBe('receipt');
  await panel(page).getByRole('button', { name: 'Previous source' }).click();
  await expect(panel(page).getByRole('heading', { name: 'New invoice.txt' })).toBeVisible();
  // The suggestion can be decided while the document is open.
  await expect(page.getByRole('button', { name: 'Reject' }).first()).toBeEnabled();
  if (process.env.V2_SHOTS) await shot(page, 'inbox-open', info);
  await page.goBack();
  await expect(panel(page)).toHaveCount(0);
  await expect(link).toBeFocused();
});

test('a scanned PDF is shown in the panel, with the way to open it on its own', async ({ page }, info) => {
  await mock(page);
  await page.goto('/v2/memory/review?doc=scan&in=home&v=scan1');
  const pane = panel(page);
  await expect(pane.getByRole('heading', { name: 'Scanned letter.pdf' })).toBeVisible();
  const viewer = pane.locator('object[type="application/pdf"]');
  await expect(viewer).toHaveAttribute('data', /\/api\/files\/scan\/versions\/scan1\/content/);
  const box = (await viewer.boundingBox())!;
  expect(box.width).toBeGreaterThan(250);
  expect(box.height).toBeGreaterThan(300);
  // The browser may have no PDF viewer of its own: then the way out is a link, not an empty box.
  await expect(pane.getByRole('link', { name: 'Download', exact: true })).toBeVisible();
  await page.waitForTimeout(500);
  if (process.env.V2_SHOTS) await shot(page, 'pdf', info);
});

test('a version that is gone says so and shows the newest', async ({ page }) => {
  await mock(page);
  await page.goto('/v2/memory/review?doc=invoice&in=home&v=gone');
  await expect(panel(page)).toContainText('The version this came from isn’t available');
  await expect(panel(page)).toContainText('Office at 9 Elm Lane');
});

test('a failed read of the version says so instead of showing another one', async ({ page }) => {
  await mock(page);
  await page.goto('/v2/memory/review?doc=invoice&in=home&v=broken');
  await expect(panel(page)).toContainText('Could not load the version this came from');
  await expect(panel(page)).not.toContainText('Office at 9 Elm Lane');
  await expect(panel(page).getByRole('button', { name: 'Try again' })).toBeVisible();
});
