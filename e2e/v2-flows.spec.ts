import { test, expect } from '@playwright/test';
import { v2Menu } from './support';

// Invented spaces, flows and documents; the API answers from here.
const sites = [
  { slug: 'home', name: 'Home' },
  { slug: 'studio', name: 'Maple Studio' },
];
const graph = (space: string, label: string) => ({
  nodes: [
    { id: 't', type: 'trigger', on: 'arrived', spaces: [space], position: { x: 0, y: 0 } },
    { id: 'wait', type: 'approval', position: { x: 0, y: 0 } },
    { id: 'l', type: 'label', value: label, position: { x: 0, y: 0 } },
  ],
  edges: [
    { from: 't', to: 'wait', branch: 'next' },
    { from: 'wait', to: 'l', branch: 'next' },
  ],
  versions: 'first',
});
const stamp = '2026-06-16T10:00:00Z';
const delivery = (flowId: string, space: string, file: string, state: string, detail: Record<string, unknown> = {}) => ({
  space,
  flowId,
  flowName: flowId === 'receipts' ? 'File receipts' : 'Print orders',
  fileId: 'file-' + file,
  versionId: 'v1',
  fileName: file + '.pdf',
  folderPath: 'Inbox',
  state,
  detail: { path: ['t', 'wait', 'l'], ...detail },
  attempts: 1,
  createdAt: stamp,
  updatedAt: stamp,
});

test('Flows lists flows, switches and runs them, and leads to their approvals in Inbox', async ({ page }, info) => {
  const flows = [
    {
      id: 'receipts',
      name: 'File receipts',
      enabled: true,
      graph: graph('home', 'receipt'),
      author: 'Ada Green',
      createdAt: stamp,
      updatedAt: stamp,
      failures: 0,
      pausedReason: null,
      spaces: [{ slug: 'home', name: 'Home', watch: true, write: false }],
    },
    {
      id: 'orders',
      name: 'Print orders',
      enabled: false,
      graph: graph('studio', 'order'),
      author: 'Ada Green',
      createdAt: stamp,
      updatedAt: stamp,
      failures: 2,
      pausedReason: null,
      spaces: [
        { slug: 'studio', name: 'Maple Studio', watch: true, write: false },
        { slug: 'home', name: 'Home', watch: false, write: true },
      ],
    },
  ];
  const deliveries = [
    delivery('receipts', 'home', 'Lamp receipt', 'proposed'),
    delivery('receipts', 'home', 'Boiler invoice', 'done'),
    delivery('receipts', 'home', 'Tax letter', 'failed', { error: 'Copy refused' }),
    delivery('orders', 'studio', 'Paper order', 'proposed'),
  ];
  const saved: unknown[] = [];
  const ran: string[] = [];
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: sites }));
  await page.route('**/api/reads', (r) =>
    r.fulfill({
      json: { answers: r.request().postDataJSON().reads.map(({ id }: { id: string }) => ({ id, result: { claims: [], canWrite: true, entries: [] } })) },
    }),
  );
  await page.route('**/api/flows', async (r) => {
    if (r.request().method() === 'PUT') {
      const body = r.request().postDataJSON();
      saved.push(body);
      Object.assign(flows.find((f) => f.id === body.id)!, { enabled: body.enabled });
      return r.fulfill({ json: flows.find((f) => f.id === body.id) });
    }
    return r.fulfill({ json: { flows, spaces: sites.map((s) => ({ ...s, a3doc: false })) } });
  });
  await page.route('**/api/flows/*/run', (r) => {
    ran.push(r.request().url().split('/').at(-2)!);
    return r.fulfill({ json: { started: true } });
  });
  await page.route('**/api/flow-deliveries?*', (r) => {
    const query = new URL(r.request().url()).searchParams;
    const state = query.get('state');
    return r.fulfill({ json: { deliveries: state ? deliveries.filter((d) => d.state === state) : deliveries } });
  });
  await page.route('**/api/files/file-*/details', (r) => r.fulfill({ json: { canWrite: true, labels: [] } }));
  await page.route(/\/api\/files\/file-[^/]+$/, (r) =>
    r.fulfill({ json: { canWrite: true, file: { state: 'live', name: 'x.pdf', current_version_id: 'v1' } } }),
  );

  // From the sidebar, in the drawer on a phone.
  await page.goto('/v2');
  await v2Menu(page);
  await page.getByRole('link', { name: 'Flows', exact: true }).click();
  await expect(page).toHaveURL(/\/v2\/flows$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Flows' })).toBeVisible();

  const receipts = page.locator('[data-flow="receipts"]');
  const orders = page.locator('[data-flow="orders"]');
  await expect(receipts.getByRole('heading', { name: 'File receipts' })).toBeVisible();
  await expect(receipts).toContainText('When a document arrives in Home');
  await expect(orders.getByRole('list', { name: 'Spaces Print orders uses' })).toContainText('Home · copies in');
  await expect(orders.getByRole('list', { name: 'Spaces Print orders uses' })).toContainText('Maple Studio · watches');
  await expect(orders).toContainText('Failed 2 times lately.');
  await expect(receipts.locator('.runs li').filter({ hasText: 'Tax letter' })).toContainText('Failed');
  await expect(receipts.locator('.runs li').filter({ hasText: 'Tax letter' })).toContainText('Copy refused');
  await expect(receipts.locator('.runs li').filter({ hasText: 'Boiler invoice' })).toContainText('Done');
  await expect(receipts.getByRole('button', { name: 'Run now' })).toBeEnabled();
  await expect(orders.getByRole('button', { name: 'Run now' })).toBeDisabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  if (process.env.V2_SHOTS) {
    for (const mode of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: mode });
      await page.screenshot({
        path: process.env.V2_SHOTS + '/flows-' + info.project.name + '-' + mode + '.png',
        fullPage: info.project.name === 'desktop',
        animations: 'disabled',
        scale: 'css',
      });
    }
    await page.emulateMedia({ colorScheme: 'light' });
  }

  // Off, then on, saves the whole flow again.
  await orders.locator('wa-switch').click();
  await expect(page.getByRole('status').filter({ hasText: 'Print orders is on.' })).toBeVisible();
  expect(saved).toEqual([{ id: 'orders', name: 'Print orders', enabled: true, graph: graph('studio', 'order') }]);
  await expect(orders.getByRole('button', { name: 'Run now' })).toBeEnabled();

  await receipts.getByRole('button', { name: 'Run now' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'File receipts is looking at the documents already there.' })).toBeVisible();
  expect(ran).toEqual(['receipts']);

  // A flow's approvals, and only those, in Inbox.
  await receipts.getByRole('link', { name: '1 approval waiting for you' }).click();
  await expect(page).toHaveURL(/\/v2\/inbox\?flow=receipts$/);
  await expect(page.getByRole('link', { name: 'Lamp receipt.pdf' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Paper order.pdf' })).toHaveCount(0);
  await expect(page.getByText(/Showing what “File receipts” waits on/)).toBeVisible();
  await page.getByRole('link', { name: 'Show everything' }).click();
  await expect(page.getByRole('link', { name: 'Paper order.pdf' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Lamp receipt.pdf' })).toBeVisible();
});
