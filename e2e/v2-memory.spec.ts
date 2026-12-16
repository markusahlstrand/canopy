import { test, expect } from '@playwright/test';

test('Memory keeps evidence and matching names in their own spaces', async ({ page }, info) => {
  const sites = [
    { name: 'Home', slug: 'home', icon: 'home' },
    { name: 'Studio', slug: 'studio', icon: 'folder' },
  ];
  let denied = false;
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: sites }));
  await page.route('**/api/reads', (r) => {
    const home = r.request().headers()['x-site'] === 'home';
    const entity = { id: 'one', name: 'Robin Vale', type: 'Person', status: 'accepted' };
    const org = { id: 'two', name: 'Linden Press', type: 'Organization', status: 'accepted' };
    const place = { id: 'three', name: 'Willow Park', type: 'Place', status: 'accepted' };
    const fileName = home ? 'Garden club.pdf' : 'Print order.pdf';
    const email = home ? 'robin@example.org' : 'editor@example.org';
    const claim = {
      id: 'a',
      fileId: 'doc',
      fileName,
      versionId: 'v2',
      subject: { kind: 'entity', entity },
      predicate: 'email',
      object: { kind: 'value', value: email, display: email, valueKind: 'email' },
      status: 'accepted',
      validTime: '2026-03-12',
      ingestTime: '2026-03-16',
      quote: 'Contact Robin at ' + email,
      confidence: 0.97,
      replaces: [],
    };
    const answers = r
      .request()
      .postDataJSON()
      .reads.map(({ operation, id }: { operation: string; id: string }) =>
        home && denied
          ? { id, problem: { status: 403 } }
          : {
              id,
              result:
                operation === 'drive/graph-entities'
                  ? { entities: [entity, org, place].map((entity) => ({ entity, documents: 1 })), canMerge: home }
                  : operation === 'drive/list-subtree-files'
                    ? { entries: [{ id: 'doc' }], next: null }
                    : { entity, claims: [claim], connections: home ? [] : [{ entity: org, depth: 2 }], canWrite: home },
            },
      );
    return r.fulfill({ json: { answers } });
  });
  for (const mode of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: mode });
    await page.goto('/v2/memory');
    const robin = page.getByRole('link', { name: 'Robin Vale' });
    await expect(robin).toHaveCount(2);
    await robin.last().press('Enter');
    await expect(page.getByText('editor@example.org', { exact: true })).toBeVisible();
    await expect(page.getByText('robin@example.org', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Print order.pdf' })).toHaveAttribute('href', /site=studio&file=doc/);
    await expect(page.getByText('Similar names in other spaces')).toBeVisible();
    await expect(page.getByText(/Applied 2026-03-12 · Recorded 2026-03-16/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    if (process.env.V2_SHOTS)
      await page.screenshot({
        path: process.env.V2_SHOTS + '/' + info.project.name + '-' + mode + '.png',
        animations: 'disabled',
        scale: 'css',
        fullPage: info.project.name === 'desktop',
      });
  }
  await page.getByRole('button', { name: 'Facts', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Garden club.pdf' })).toBeVisible();
  await page.getByRole('searchbox', { name: 'Search Memory' }).fill('editor');
  await expect(page.getByRole('link', { name: 'Garden club.pdf' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Print order.pdf' })).toBeVisible();
  denied = true;
  await page.getByRole('button', { name: 'Organizations' }).click();
  await expect(page.getByText(/Home · Directory · Access refused/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Linden Press' })).toHaveCount(1);
  await page.getByRole('button', { name: 'Places' }).click();
  await expect(page.getByRole('link', { name: 'Willow Park' })).toBeVisible();
});
