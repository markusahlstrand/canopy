import { test, expect } from '@playwright/test';
import { signIn, v2Menu } from './support';

test('calendar saves, moves and deletes an all-day event on the worker', async ({ page }, info) => {
  await signIn(page);
  await page.goto('/v2/calendar/day/2026-06-16');
  const name = info.project.name + ' Picnic';
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await expect(button('New event')).toBeEnabled();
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
                          events: r.request().headers()['x-site']?.startsWith('family-') ? [] : [event],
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
  let fail!: () => void;
  const response = new Promise<void>((resolve) => {
    fail = resolve;
  });
  await page.route('**/api/events/*', async (r) => {
    expect(r.request().headers()['x-site']).toBe('studio');
    expect(r.request().postDataJSON().revision).toBe(1);
    keys.push(r.request().headers()['idempotency-key']!);
    changed = keys.length > 1;
    if (!changed) await response;
    return r.fulfill({
      status: changed ? 200 : 503,
      json: changed ? { ...r.request().postDataJSON(), id: 'a', revision: 3 } : {},
    });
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
    if (mode === 'Week') {
      if (info.project.name === 'mobile') await expect(page.locator('.compact section')).toHaveCount(1);
      else {
        const offsets = (selector: string) =>
          page.locator(selector).evaluateAll((els) => els.map((e) => e.getBoundingClientRect().left));
        expect(await offsets('.week .cell')).toEqual(await offsets('.week .column'));
      }
    }
    await shot(mode.toLowerCase());
  }
  sites.push(
    ...Array.from({ length: 8 }, (_, i) => ({
      slug: 'family-' + i,
      name: 'Friends and family summer trip planning group ' + i,
    })),
  );
  await page.goto('/v2/calendar/week/2026-06-16');
  const toggles = page.locator('.calendars wa-checkbox');
  await expect(toggles).toHaveCount(10);
  expect(
    new Set(
      await toggles.evaluateAll((els) =>
        els.map((e) => getComputedStyle(e.querySelector('span')!, '::before').backgroundColor),
      ),
    ).size,
  ).toBe(10);
  expect(await page.locator('.calendars').evaluate((el) => el.clientHeight)).toBeLessThan(80);
  await page.getByRole('checkbox', { name: /planning group 7/ }).press('Space');
  await shot('spaces');
  sites.splice(2);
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
  await v2Menu(page);
  await page.getByRole('button', { name: 'Work', exact: true }).click();
  await v2Menu(page);
  await page.getByRole('button', { name: 'All', exact: true }).click();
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
  await expect(page.getByText(/Saving to/)).toBeVisible();
  await v2Menu(page);
  await page.getByRole('link', { name: 'My Day' }).click();
  await page.getByRole('button', { name: /Design review/ }).click();
  await expect(page.getByText(/Saving to/)).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  fail();
  await expect(page.getByRole('alert')).toContainText('Save failed');
  await shot('failed');
  await v2Menu(page);
  await page.getByRole('link', { name: 'My Day' }).click();
  await page.getByRole('button', { name: /Design review/ }).click();
  await expect(page.getByRole('alert')).toContainText('Save failed');
  await expect(page.getByRole('dialog')).toHaveCount(0);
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

test.describe('repeated hour', () => {
  test.use({ timezoneId: 'Europe/Madrid' });
  test('keeps instants and acknowledged revisions through a failed refresh', async ({ page }) => {
    const event = {
      id: 'fall',
      revision: 1,
      title: 'Early train',
      location: '',
      notes: '',
      allDay: false,
      start: '2026-10-25T01:30:00Z',
      end: '2026-10-25T02:30:00Z',
      timeZone: 'Europe/London',
    };
    await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
    await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'home', name: 'Home' }] }));
    const edits: (typeof event)[] = [];
    await page.route('**/api/reads', (r) =>
      edits.length
        ? r.fulfill({ status: 503, json: {} })
        : r.fulfill({
            json: {
              answers: r
                .request()
                .postDataJSON()
                .reads.map(({ id }: { id: string }) => ({
                  id,
                  result: { canWrite: true, events: [event], tasks: [] },
                })),
            },
          }),
    );
    await page.route('**/api/events/*', (r) => {
      if (r.request().method() === 'DELETE') return r.fulfill({ json: {} });
      const patch = r.request().postDataJSON();
      edits.push(patch);
      return r.fulfill({ json: { ...event, ...patch, revision: patch.revision + 1 } });
    });
    await page.goto('/v2/calendar/day/2026-10-25');
    const row = page.getByRole('button', { name: /Early train/ });
    for (const n of [1, 2]) {
      await row.click();
      await page.getByRole('textbox', { name: 'Title' }).fill('Early train ' + n);
      await page.getByRole('button', { name: 'Save event' }).click();
      await expect(row).toBeEnabled();
      await expect(row).toContainText('Early train ' + n);
      await expect(page.getByText(/Could not refresh/)).toBeVisible();
      expect(edits[n - 1]).toMatchObject({ revision: n, start: event.start, end: event.end, timeZone: event.timeZone });
    }
    await row.click();
    await page.getByRole('button', { name: 'Delete event' }).click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByText(/Saving to/)).toHaveCount(0);
    await expect(row).toHaveCount(0);
  });
});

test('My Day links select their event and new calendar drafts remain independent', async ({ page }) => {
  const sites = [
    { slug: 'home', name: 'Home', icon: 'home' },
    { slug: 'studio', name: 'Studio' },
  ];
  await page.clock.setFixedTime(new Date(2026, 5, 16, 9));
  await page.addInitScript(() => localStorage.setItem(JSON.stringify(['canopy.v2.group', 'studio', 'ada']), 'Work'));
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: sites }));
  await page.route('**/api/flow-deliveries*', (r) => r.fulfill({ json: { deliveries: [] } }));
  await page.route('**/api/reads', (r) => {
    const home = r.request().headers()['x-site'] === 'home';
    const event = {
      id: 'same-id',
      title: home ? 'Swim' : 'Design review',
      revision: 1,
      location: '',
      notes: '',
      allDay: true,
      start: '2026-06-16',
      end: '2026-06-16',
    };
    return r.fulfill({
      json: {
        answers: r
          .request()
          .postDataJSON()
          .reads.map(({ id }: { id: string }) => ({
            id,
            result: { events: [event], canWrite: true, tasks: [], steps: [], settings: {}, lists: [] },
          })),
      },
    });
  });
  const calendar = {
    click: async () => {
      await v2Menu(page);
      await page.getByRole('link', { name: 'Calendar', exact: true }).click();
    },
  };
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
  await page.goto('/v2');
  await calendar.click();
  await page.getByRole('button', { name: /Swim/ }).click();
  await title.fill('Pool draft');
  await page.goBack();
  await page.getByRole('button', { name: /Design review/ }).click();
  await expect(title).toHaveValue('Design review');
  await expect(page.getByRole('dialog')).toContainText('Studio');
  await click('Close');
  await page.getByRole('button', { name: /Swim/ }).click();
  await expect(title).toHaveValue('Pool draft');
  await click('Close');
  await click('Discard');
  await page.goBack();
  await v2Menu(page);
  await click('Personal');
  await calendar.click();
  await click('New event');
  await title.fill('Picnic');
  await page.goBack();
  await v2Menu(page);
  await click('Work');
  await calendar.click();
  await click('New event');
  await expect(title).toHaveValue('');
  await expect(page.getByRole('dialog')).toContainText('Studio');
  await title.fill('Workshop');
  await page.goBack();
  await v2Menu(page);
  await click('All');
  await calendar.click();
  await expect(title).toHaveValue('Workshop');
  await page.getByRole('combobox', { name: 'Save to space' }).click();
  await page.getByRole('option', { name: 'Home', exact: true }).click();
  await expect(title).toHaveValue('Workshop');
  await click('Close');
  await click('Discard');
  await page.getByRole('button', { name: /Resume draft.*Home.*Picnic/ }).click();
  await expect(title).toHaveValue('Picnic');
});

test.describe('independent endpoints in the repeated hour', () => {
  test.use({ timezoneId: 'Europe/Madrid' });
  for (const endpoint of ['Start', 'End'] as const) {
    test('changing only ' + endpoint + ' preserves the other instant', async ({ page }) => {
      const start = endpoint === 'Start';
      const repeated = '2026-10-25T01:30:00Z';
      const event = {
        id: 'rail',
        title: 'Train',
        revision: 1,
        notes: '',
        location: '',
        allDay: false,
        start: start ? '2026-10-24T23:30:00Z' : repeated,
        end: start ? repeated : '2026-10-25T02:30:00Z',
        timeZone: 'Europe/Madrid',
      };
      await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
      await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'home', name: 'Home' }] }));
      await page.route('**/api/reads', (r) =>
        r.fulfill({
          json: {
            answers: r
              .request()
              .postDataJSON()
              .reads.map(({ id }: { id: string }) => ({ id, result: { events: [event], canWrite: true, tasks: [] } })),
          },
        }),
      );
      await page.route('**/api/events/*', (r) =>
        r.fulfill({ json: { ...event, ...r.request().postDataJSON(), revision: 2 } }),
      );
      await page.goto('/v2/calendar/day/2026-10-25?space=home&event=rail');
      const time = page.getByRole('textbox', { name: endpoint + ' time' });
      const save = page.getByRole('button', { name: 'Save event' });
      if (!start) {
        await time.fill('02:45');
        await expect(save).toBeDisabled();
        await expect(page.getByRole('alert')).toContainText('end after it starts');
      }
      await time.fill(start ? '02:40' : '04:00');
      const request = page.waitForRequest((r) => r.method() === 'PATCH' && r.url().endsWith('/api/events/rail'));
      await save.click();
      expect((await request).postDataJSON()).toMatchObject({
        start: start ? '2026-10-25T00:40:00.000Z' : repeated,
        end: start ? repeated : '2026-10-25T03:00:00.000Z',
      });
    });
  }
});

test('a linked edit remains copyable after another tab deletes the event', async ({ page }, info) => {
  await signIn(page);
  const title = info.project.name + ' Garden walk';
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await page.goto('/v2/calendar');
  await button('New event').click();
  await page.getByRole('textbox', { name: 'Title' }).fill(title);
  await page.getByRole('checkbox', { name: 'All day' }).press('Space');
  await button('Save event').click();
  await expect(page.getByRole('button', { name: new RegExp(title) })).toBeEnabled();
  await v2Menu(page);
  await page.getByRole('link', { name: 'My Day' }).click();
  await page.getByRole('button', { name: new RegExp(title) }).click();
  await expect(page).toHaveURL(/event=/);
  const notes = page.getByRole('textbox', { name: 'Notes' });
  const text = 'Meet on the south path.\nBring a map.';
  await notes.fill(text);
  const other = await page.context().newPage();
  await other.goto(page.url());
  await other.getByRole('button', { name: 'Delete event' }).click();
  await other.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(other.getByText(/Saving to/)).toHaveCount(0);
  await expect(other.getByRole('button', { name: new RegExp(title) })).toHaveCount(0);
  await other.close();
  await page.bringToFront();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByRole('alert')).toContainText('copy your changes');
  await expect(notes).toHaveValue(text);
  await expect(notes).toHaveJSProperty('readOnly', true);
  await notes.selectText();
  await expect(button('Save event')).toHaveCount(0);
  await expect(button('Delete event')).toHaveCount(0);
  const warns = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  expect(await warns()).toBe(true);
  await button('Discard draft').click();
  await button('Discard').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(warns).toBe(false);
});

test('typing the start year preserves the chosen calendar span', async ({ page }, info) => {
  await signIn(page);
  await page.goto('/v2/calendar/day/2026-06-16');
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  await page.getByRole('textbox', { name: 'Title' }).fill(info.project.name + ' Summer festival');
  await page.getByRole('checkbox', { name: 'All day' }).press('Space');
  const start = page.getByRole('textbox', { name: 'Start date' });
  const end = page.getByRole('textbox', { name: 'End date' });
  await end.fill('2026-06-18');
  // Exercise Chromium's native year segment, which emits an input for each digit.
  if (info.project.name === 'desktop') {
    await start.focus();
    // Chromium uses the platform's date order. Probe the focused segment and restore it.
    for (let i = 0; i < 2; i++) {
      await page.keyboard.press('ArrowUp');
      const year = (await start.inputValue()).startsWith('2027-');
      await page.keyboard.press('ArrowDown');
      if (year) break;
      await page.keyboard.press('ArrowRight');
    }
    await page.keyboard.type('2027');
  } else {
    // Mobile Chromium uses a picker instead of keyboard-editable segments.
    for (const year of ['0002', '0020', '0202', '2027']) await start.fill(year + '-06-16');
  }
  await expect(start).toHaveValue('2027-06-16');
  await expect(end).toHaveValue('2027-06-18');
  const saved = page.waitForResponse((r) => r.url().endsWith('/api/events') && r.request().method() === 'POST');
  await page.getByRole('button', { name: 'Save event' }).click();
  expect(await (await saved).json()).toMatchObject({ start: '2027-06-16', end: '2027-06-18' });
});
