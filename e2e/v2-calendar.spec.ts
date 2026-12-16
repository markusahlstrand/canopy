import { test, expect } from '@playwright/test';
import { signIn } from './support';

test('calendar saves, moves and deletes an all-day event on the worker', async ({ page }, info) => {
  await signIn(page);
  await page.goto('/v2/calendar/day/2026-06-16');
  const name = info.project.name + ' Picnic';
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('New event').press('Enter');
  await expect(page.getByRole('dialog')).toContainText('Acceptance Drive');
  await page.getByRole('textbox', { name: 'Title' }).fill(name);
  await page.getByRole('checkbox', { name: 'All day' }).press('Space');
  await page.getByRole('textbox', { name: 'Location' }).fill('North lawn');
  const event = page.getByRole('button', { name: new RegExp(name) });
  await button('Save event').click();
  await expect(event).toBeEnabled();
  await page.reload();
  await event.press('Enter');
  await expect(page.getByRole('textbox', { name: 'Location' })).toHaveValue('North lawn');
  await page.getByRole('textbox', { name: 'Start date' }).fill('2026-06-17');
  await expect(page.getByRole('textbox', { name: 'End date' })).toHaveValue('2026-06-17');
  await button('Save event').click();
  await expect(page.getByText(/Saving to/)).toHaveCount(0);
  await button('Next day').click();
  await event.click();
  await button('Delete event').click();
  await button('Delete').click();
  await expect(page.getByText(/Saving to/)).toHaveCount(0);
  await page.reload();
  await expect(button('New event')).toBeEnabled();
  await expect(event).toHaveCount(0);
});

test('calendar drills into the same date, separates spaces, opens My Day and retries', async ({ page }, info) => {
  const sites = [
    { name: 'Home', slug: 'home', icon: 'home' },
    { name: 'Studio', slug: 'studio' },
  ];
  await page.clock.setFixedTime(new Date(2026, 5, 16, 9));
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: sites }));
  await page.route('**/api/flow-deliveries*', (r) => r.fulfill({ json: { deliveries: [] } }));
  let refused = false;
  let changed = false;
  let revision = 1;
  await page.route('**/api/reads', (r) => {
    const home = r.request().headers()['x-site'] === 'home';
    const event = {
      id: 'a',
      title: home ? 'Morning swim' : changed ? 'Design meeting' : 'Design review',
      allDay: false,
      start: '2026-06-16T' + (home ? '09' : '11') + ':00:00',
      end: '2026-06-16T' + (home ? '10' : '12') + ':00:00',
      location: home ? 'West pool' : 'Studio 2',
      notes: '',
      revision,
    };
    return r.fulfill({
      json: {
        answers: r
          .request()
          .postDataJSON()
          .reads.map(({ operation, id }: { operation: string; id: string }) =>
            home && refused
              ? { id, problem: { status: 403 } }
              : {
                  id,
                  result:
                    operation === 'drive/calendar'
                      ? {
                          events: [event],
                          tasks: home ? [{ title: 'Collect library books', due: '2026-06-16', id: 't' }] : [],
                          canWrite: true,
                        }
                      : { tasks: [], steps: [], settings: {}, canWrite: true },
                },
          ),
      },
    });
  });
  const keys: string[] = [];
  await page.route('**/api/events/*', (r) => {
    expect(r.request().headers()['x-site']).toBe('studio');
    expect(r.request().postDataJSON().revision).toBe(1);
    keys.push(r.request().headers()['idempotency-key']!);
    changed = keys.length > 1;
    return r.fulfill({ status: changed ? 200 : 503, json: {} });
  });
  const shot = async (name: string) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    if (process.env.V2_SHOTS)
      await page.screenshot({
        path: process.env.V2_SHOTS + '/' + info.project.name + '-calendar-' + name + '.png',
        fullPage: info.project.name === 'desktop' && name !== 'editor',
        animations: 'disabled',
        scale: 'css',
      });
  };
  await page.goto('/v2/calendar/year/2026-06-16');
  const date = page.getByRole('button', { name: /June 16, has entries/ });
  await expect(date).toBeVisible();
  await shot('year');
  await date.press('Enter');
  await expect(page).toHaveURL('/v2/calendar/day/2026-06-16');
  const swim = page.getByRole('button', { name: /Morning swim/ });
  await expect(swim).toBeVisible();
  await expect(page.locator('.due:visible')).toContainText('Collect library books');
  await shot('day');
  const toggle = page.getByRole('checkbox', { name: 'Home' });
  await toggle.press('Space');
  await expect(swim).toHaveCount(0);
  await toggle.press('Space');
  for (const mode of ['Week', 'Month']) {
    await page.getByRole('button', { name: mode, exact: true }).click();
    await expect(swim).toBeVisible();
    await shot(mode.toLowerCase());
  }
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/v2');
  await page.getByRole('button', { name: /Design review/ }).press('Enter');
  await expect(page.getByRole('dialog')).toContainText('Studio');
  const title = page.getByRole('textbox', { name: 'Title' });
  await title.fill('Design meeting');
  await shot('editor');
  revision = 2;
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'My Day' })).toBeVisible();
  const reread = page.waitForResponse(
    (r) =>
      r.url().endsWith('/api/reads') &&
      r.request().headers()['x-site'] === 'studio' &&
      r
        .request()
        .postDataJSON()
        .reads.some((read: { operation: string }) => read.operation === 'drive/calendar'),
  );
  await page.goForward();
  await reread;
  await expect(title).toHaveValue('Design meeting');
  await page.getByRole('button', { name: 'Save event' }).click();
  await expect(page.getByRole('alert')).toContainText('Save failed');
  await shot('failed');
  await page.getByText('Retry', { exact: true }).click();
  await expect(page.getByRole('button', { name: /Design meeting/ })).toBeEnabled();
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual([keys[0], keys[0]]);
  refused = true;
  await page.reload();
  await expect(page.getByText(/Access refused/)).toBeVisible();
  await expect(swim).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Design meeting/ })).toBeVisible();
});
