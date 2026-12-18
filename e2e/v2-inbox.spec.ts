import { test, expect } from '@playwright/test';
import { v2Menu } from './support';

test('Inbox reviews only confirmed deliveries and isolates failed decisions', async ({ page }, info) => {
  const sites = [
    { slug: 'home', name: 'Home' },
    { slug: 'studio', name: 'Maple Studio' },
  ];
  const claim = {
    id: 'c',
    fileId: 'agreement',
    fileName: 'Studio lease.pdf',
    status: 'suggested',
    quote: 'Maple Studio, Bristol',
    confidence: 0.91,
    subject: { kind: 'entity', entity: { name: 'Maple Studio' } },
    predicate: 'location',
    replaces: ['Bath'],
    object: { kind: 'value', display: 'Bristol' },
  };
  let refused = false;
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: sites }));
  await page.route('**/api/reads', (r) => {
    const home = r.request().headers()['x-site'] === 'home';
    const answers = r
      .request()
      .postDataJSON()
      .reads.map(({ id }: { id: string }) =>
        home && refused
          ? { id, problem: { status: 403 } }
          : { id, result: { claims: home ? [] : [claim], canWrite: true } },
      );
    return r.fulfill({ json: { answers } });
  });
  await page.route('**/api/source', (r) =>
    r.fulfill({
      json: {
        source: {
          provider: 'canopy.a3doc',
          canUpload: true,
          account: 'Birch Studio',
          folder: 'Invoices',
          connectionId: 'fictional',
        },
      },
    }),
  );
  await page.route('**/api/flows', (r) =>
    r.fulfill({
      json: {
        spaces: [...sites, { slug: 'books', name: 'Accounts', a3doc: true }],
        flows: [
          {
            id: 'review',
            spaces: sites.map((s) => ({ ...s, watch: true })),
            graph: {
              edges: [
                { from: 't', to: 'wait', branch: 'next' },
                { from: 'wait', to: 'send', branch: 'next' },
              ],
              nodes: [
                { id: 't', type: 'trigger' },
                { id: 'wait', type: 'approval' },
                { id: 'send', type: 'copy', space: 'books', folderId: 'f', alsoIn: [], subfolder: 'June' },
              ],
            },
          },
        ],
      },
    }),
  );
  let deliveries = sites.map(({ slug }, i) => ({
    space: slug,
    fileId: 'file-' + i,
    flowId: 'review',
    versionId: 'v1',
    fileName: i ? 'Paper order.pdf' : 'Lamp receipt.pdf',
    flowName: 'Invoice review',
    folderPath: 'Receipts',
    filedIn: ['Accounts › June'],
    createdAt: '2026-06-16T10:00:00Z',
    updatedAt: '2026-06-16T10:00:00Z',
    detail: { path: ['t', 'wait', 'send'] },
  }));
  let failed: typeof deliveries = [];
  await page.route('**/api/flow-deliveries?*', (r) =>
    r.fulfill({
      json: {
        deliveries:
          new URL(r.request().url()).searchParams.get('state') === 'failed'
            ? failed.map((d) => ({ ...d, state: 'failed', detail: { error: 'Copy refused' } }))
            : deliveries,
      },
    }),
  );
  await page.route('**/api/files/file-*/details', (r) => r.fulfill({ json: { canWrite: true, labels: [] } }));
  await page.route(/\/api\/files\/file-\d$/, (r) =>
    r.fulfill({
      json: {
        canWrite: true,
        file: {
          state: 'live',
          name: deliveries.find((d) => r.request().url().endsWith(d.fileId))?.fileName,
          current_version_id: 'v1',
        },
      },
    }),
  );
  const sent: string[] = [];
  await page.route('**/api/flow-deliveries/decide', async (r) => {
    const { items } = r.request().postDataJSON();
    sent.push(...items.map((i: { fileId: string }) => i.fileId));
    failed = deliveries.filter((d) => d.space === 'home');
    deliveries = deliveries.filter((d) => d.space !== 'home');
    await r.fulfill({
      json: {
        results: items.map((item: { space: string }) =>
          item.space === 'home' ? { ...item, ok: true } : { ...item, ok: false, status: 409, error: 'Already decided' },
        ),
      },
    });
  });
  await page.route('**/api/files/agreement/graph/decisions', (r) =>
    r.fulfill({ status: 403, json: { error: 'Review denied' } }),
  );
  const all = page.getByRole('button', { name: 'Approve all (2)' });
  for (const mode of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: mode });
    await page.goto('/v2/inbox');
    await expect(all).toBeVisible();
    await expect(page.getByText('Accept', { exact: true }).first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    if (process.env.V2_SHOTS)
      await page.screenshot({
        path: process.env.V2_SHOTS + '/' + info.project.name + '-' + mode + '.png',
        fullPage: info.project.name === 'desktop',
        animations: 'disabled',
        scale: 'css',
      });
  }
  await page.getByRole('link', { name: 'Lamp receipt.pdf' }).focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('link', { name: 'Paper order.pdf' })).toBeFocused();
  await expect(page.getByText('Accepting replaces Bath.')).toBeVisible();
  await all.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Accounts › June');
  await expect(dialog).toContainText('Birch Studio › Invoices');
  await expect(dialog).toContainText('Goes to a3doc. Can’t be undone there.');
  await expect(dialog).toContainText('Lamp receipt.pdf');
  await expect(dialog).toContainText('Paper order.pdf');
  deliveries.push({ ...deliveries[0]!, fileId: 'file-2', fileName: 'New arrival.pdf' });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByText('New arrival.pdf', { exact: true })).toBeAttached();
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toContainText('New arrival.pdf');
  deliveries.pop();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByText('New arrival.pdf', { exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  expect(sent).toEqual([]);
  await all.click();
  await dialog
    .locator('wa-button')
    .last()
    .evaluate((el) => {
      (el as HTMLElement).click();
      (el as HTMLElement).click();
    });
  await expect(page.getByText(/Already decided/)).toBeVisible();
  expect(sent).toEqual(['file-0', 'file-1']);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.inbox-decisions').getByRole('link', { name: 'Lamp receipt.pdf' })).toHaveCount(0);
  await expect(page.locator('.inbox-attention')).toContainText('Delivery failed. Copy refused');
  await expect(page.locator('.inbox-attention').getByRole('link', { name: 'Lamp receipt.pdf' })).toBeVisible();
  await page.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(page.getByText(/Review denied/)).toBeVisible();
  refused = true;
  await page.reload();
  await expect(page.getByText(/Home.*Suggestions.*Access refused/)).toBeVisible();
  await expect(page.getByText('Studio lease.pdf')).toBeVisible();
});

test('a local flow decided in Inbox clears in My Day', async ({ page }) => {
  const { signIn, upload } = await import('./support');
  await signIn(page);
  const ext = 'review' + Date.now().toString(36);
  const name = 'Workshop.' + ext;
  const saved = await page.request.put('/api/flows', {
    data: {
      name: 'Workshop review',
      enabled: true,
      graph: {
        nodes: [
          { id: 'a', type: 'trigger', on: 'arrived', spaces: ['local-drive'] },
          { id: 'b', type: 'check', condition: { field: 'extension', values: [ext] } },
          { id: 'c', type: 'approval' },
          { id: 'd', type: 'label', value: 'reviewed' },
        ],
        edges: [
          { from: 'a', to: 'b', branch: 'next' },
          { from: 'b', to: 'c', branch: 'yes' },
          { from: 'c', to: 'd', branch: 'next' },
        ],
        versions: 'first',
      },
    },
  });
  expect(saved.ok()).toBe(true);
  await upload(page, name, 'Workshop notes');
  const waiting = async () =>
    (await (await page.request.get('/api/flow-deliveries?state=proposed')).json()).deliveries.some(
      (d: { fileName: string }) => d.fileName === name,
    );
  await expect.poll(waiting, { timeout: 20000 }).toBe(true);
  await page.goto('/v2');
  await expect(page.locator('.my-day').getByText(name, { exact: false })).toBeVisible();
  await v2Menu(page);
  await page.getByRole('link', { name: 'Inbox', exact: true }).click();
  const row = page.locator('.inbox .row').filter({ has: page.getByRole('link', { name }) });
  await row.locator('wa-checkbox').click();
  await page.getByRole('button', { name: 'Approve selected (1)' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Add label “reviewed”');
  await dialog.getByRole('button', { name: 'Approve 1' }).click();
  await expect(page.getByText('Approved 1 of 1.')).toBeVisible();
  await expect.poll(waiting).toBe(false);
  await v2Menu(page);
  await page.getByRole('link', { name: 'My Day', exact: true }).click();
  await expect(page.locator('.my-day')).toBeVisible();
  await expect(page.locator('.my-day').getByText(name, { exact: false })).toHaveCount(0);
});

test('Inbox isolates source problems, failed flows and manager addresses', async ({ page }) => {
  await page.clock.install();
  let connected = false;
  let failed = false;
  const sites = [
    { slug: 'home', name: 'Home' },
    { slug: 'studio', name: 'Maple Studio' },
  ];
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: sites }));
  await page.route('**/api/reads', (r) =>
    r.fulfill({
      json: {
        answers: r
          .request()
          .postDataJSON()
          .reads.map(({ id }: { id: string }) => ({
            id,
            result: {
              claims: [],
              source: r.request().headers()['x-site'] === 'home' ? { account: 'Birch Books' } : null,
              signIn: { reason: 'expired' },
              waiting: 2,
            },
          })),
      },
    }),
  );
  await page.route('**/api/flows', (r) => r.fulfill({ json: { flows: [], spaces: sites } }));
  await page.route('**/api/flow-deliveries?*', (r) =>
    r.fulfill({
      json: {
        deliveries:
          new URL(r.request().url()).searchParams.get('state') === 'failed' && failed
            ? [
                {
                  state: 'failed',
                  space: 'studio',
                  fileName: 'Letter.pdf',
                  fileId: 'letter',
                  flowId: 'copy',
                  versionId: 'v2',
                  flowName: 'Archive',
                  detail: { error: 'Folder removed' },
                },
              ]
            : [],
      },
    }),
  );
  await page.route('**/api/mail', (r) =>
    r.request().headers()['x-site'] === 'studio'
      ? r.fulfill({ json: { connected, address: { address: 'letters@example.com', allowlist: ['@maple.example'] } } })
      : r.fulfill({ status: 403, json: { error: 'No settings access' } }),
  );
  await page.goto('/v2/inbox');
  await expect(page.getByText(/Birch Books needs a new sign-in.*2 sends waiting/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'See it in Connections' })).toHaveAttribute('href', '/v2/connections#source-home');
  await expect(page.locator('.inbox-addresses')).toContainText('Forward mail to');
  failed = true;
  await page.clock.fastForward(61000);
  await expect(page.getByText(/Delivery failed.*Folder removed/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Letter.pdf' })).toHaveAttribute('href', '/v2/documents?space=studio&file=letter');
  const addresses = page.locator('.inbox-addresses');
  await expect(addresses).toContainText('letters@example.com');
  await expect(addresses).toContainText('@maple.example');
  await expect(addresses).not.toContainText('Home');
  await expect(addresses.getByRole('link')).toHaveAttribute('href', /\?site=studio$/);
  connected = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(addresses).toContainText("can't be filed until it is disconnected");
  await expect(addresses).toContainText('letters@example.com');
  await expect(addresses).not.toContainText('Forward mail to');
  await expect(addresses).not.toContainText('@maple.example');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
});
