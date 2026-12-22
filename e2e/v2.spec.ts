import { test, expect } from '@playwright/test';
import { signIn, openAccountMenu, v2Menu } from './support';

test('v2 shell, filters, keyboard, refusal and retry', async ({ page }, info) => {
  const sites = [
    { name: 'Home', slug: 'home', icon: 'home' },
    { name: 'Studio', slug: 'studio', icon: 'folder' },
  ];
  await page.clock.setFixedTime(new Date(2026, 5, 16, 9));
  await page.route('**/api/me', (r) =>
    r.fulfill({
      json: { principal: r.request().headers()['x-site'] === 'studio' ? viewer : 'ada', user: { name: 'Ada Green' } },
    }),
  );
  await page.route('**/api/sites', (r) => {
    const current = r.request().headers()['x-site'] ?? 'home';
    return r.fulfill({ json: sites.map((site) => ({ ...site, current: site.slug === current })) });
  });
  await page.route('**/api/flow-deliveries*', (r) =>
    r.fulfill({ json: { deliveries: [{ space: 'studio', fileName: 'Garden plans.pdf', flowName: 'Design review' }] } }),
  );
  const shot = async (name: string) => {
    if (!process.env.V2_SHOTS) return;
    await page.mouse.move(0, 0);
    await page.screenshot({
      path: process.env.V2_SHOTS + '/' + info.project.name + '-' + name + '.png',
      fullPage: info.project.name === 'desktop',
      animations: 'disabled',
      scale: 'css',
    });
  };
  let viewer = 'p2';
  let refused = false;
  let saved = false;
  let destination = '';
  const keys: string[] = [];
  await page.route('**/api/reads', (r) => {
    const home = r.request().headers()['x-site'] === 'home';
    const tasks = (
      home
        ? [
            ['Collect library books', '15'],
            ['Book train tickets', '16'],
            ['Repot basil', null],
          ]
        : [
            ['Send print proofs', '16'],
            ['Prepare workshop', '19'],
            ['Update portfolio', '30'],
          ]
    ).map(([title, date], i) => ({
      id: String(i),
      title,
      due: date ? '2026-06-' + date : null,
      status: 'needs-action',
      parentId: null,
      notes: title === 'Book train tickets' ? 'Choose seats together for the morning train.' : '',
      revision: 1,
    }));
    const start = home ? '10' : '14';
    const events = [
      {
        title: home ? 'Morning swim' : 'Studio planning',
        location: home ? 'West pool' : 'Room 3',
        start: '2026-06-16T' + start + ':00:00',
        end: '2026-06-16T' + start + ':30:00',
        allDay: false,
      },
    ];
    const answers = r
      .request()
      .postDataJSON()
      .reads.map(({ operation, id }: { operation: string; id: string }) =>
        home && refused
          ? { id, problem: { status: 403 } }
          : {
              id,
              result:
                operation === 'drive/calendar'
                  ? { events }
                  : {
                      tasks,
                      me: home ? 'p1' : viewer,
                      steps: home
                        ? ['Check departure times', 'Reserve two seats'].map((title, i) => ({
                            id: 'step' + i,
                            title,
                            parentId: '1',
                            status: i ? 'needs-action' : 'completed',
                            position: i,
                            assignee: null,
                            due: null,
                          }))
                        : [],
                      settings: { showDaysBefore: 7 },
                      canWrite: true,
                    },
            },
      );
    return r.fulfill({ json: { answers } });
  });
  await page.route('**/api/tasks', (r) => {
    keys.push(r.request().headers()['idempotency-key'] ?? '');
    destination = r.request().headers()['x-site'] ?? '';
    if (saved)
      return r.fulfill({ json: { ...r.request().postDataJSON(), id: 'new', status: 'needs-action', parentId: null } });
    saved = true;
    return r.fulfill({ status: 503, json: { error: 'Unavailable' } });
  });
  for (const mode of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: mode });
    for (const path of ['', '/tasks']) {
      await page.goto('/v2' + path);
      await expect(page.getByRole('checkbox', { name: 'Complete Book train tickets' })).toBeVisible();
      await expect(page.getByRole('checkbox', { name: 'Complete Send print proofs' })).toBeVisible();
      if (!path) await expect(page.getByText('Morning swim', { exact: false })).toBeVisible();
      // The default theme, dark only when the device asks for it.
      await expect(page.locator('html')).toHaveClass(/\bcanopy\b.*\btheme-canopy\b/);
      if (mode === 'dark') await expect(page.locator('html')).toHaveClass(/wa-dark/);
      else await expect(page.locator('html')).not.toHaveClass(/wa-dark/);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
      await shot(mode + (path ? '-tasks' : '-day'));
      if (!path && info.project.name === 'mobile') {
        await expect(page.getByRole('link', { name: 'Memory' })).toBeHidden();
        await page.getByRole('button', { name: 'Open navigation' }).click();
        await expect(page.getByRole('link', { name: 'Memory' })).toBeVisible();
        await shot(mode + '-shell');
        // The page under the veil is inert while the drawer is open.
        await page.getByRole('link', { name: 'Canopy' }).focus();
        await page.keyboard.press('Shift+Tab');
        await expect(page.getByRole('button', { name: 'Open navigation' })).not.toBeFocused();
        await expect(page.getByRole('checkbox', { name: 'Complete Book train tickets' })).not.toBeFocused();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('link', { name: 'Memory' })).toBeHidden();
        await expect(page.getByRole('button', { name: 'Open navigation' })).toBeFocused();
        // A keyboard selection in the drawer hands focus back to the menu button.
        await page.keyboard.press('Enter');
        await page.getByRole('link', { name: 'My Day' }).press('Enter');
        await expect(page.getByRole('link', { name: 'My Day' })).toBeHidden();
        await expect(page.getByRole('button', { name: 'Open navigation' })).toBeFocused();
      }
      if (path && mode === 'light' && info.project.name === 'desktop') {
        // Each section is a table that sorts by its headers.
        const today = page.getByRole('table', { name: 'Today' });
        const space = today.getByRole('button', { name: 'Space' });
        await space.click();
        await expect(today.getByRole('row').nth(1)).toContainText('Home');
        await space.click();
        await expect(today.getByRole('row').nth(1)).toContainText('Studio');
        await expect(today.getByRole('columnheader', { name: /Space/ })).toHaveAttribute('aria-sort', 'descending');
      }
      if (path) {
        const later = page.getByRole('button', { name: 'Later 1' });
        await expect(later).toHaveAttribute('aria-expanded', 'false');
        await expect(page.getByText('Update portfolio', { exact: true })).toHaveCount(0);
        await later.press('Enter');
        await expect(page.getByText(/Shows on/)).toBeVisible();
        await later.click();
        const search = page.getByRole('searchbox', { name: 'Find tasks' });
        await search.fill('portfolio');
        await expect(page.getByText(/Shows on/)).toBeVisible();
        await search.fill('');
        const train = page.getByRole('button', { name: /Book train tickets/ });
        await train.press('Enter');
        await expect(page.getByText('Reserve two seats', { exact: true })).toBeVisible();
        if (info.project.name === 'mobile') await train.evaluate((el) => el.scrollIntoView({ block: 'start' }));
        await shot(mode + '-steps');
        const title = page.getByRole('textbox', { name: 'Title' });
        await title.fill('Unsent title');
        await search.fill('portfolio');
        await expect(title).toHaveCount(0);
        await search.fill('');
        await expect(title).toHaveValue('Unsent title');
        await title.fill('Book train tickets');
        await train.click();
      }
    }
  }
  await v2Menu(page);
  await page.locator('sub-user-menu').getByRole('button').first().click();
  await page.getByRole('menuitemcheckbox', { name: 'Light', exact: true }).click();
  await expect(page.locator('html')).not.toHaveClass(/wa-dark/);
  await page.goto('/v2/tasks?site=studio');
  await v2Menu(page);
  await page.getByText(/Sort spaces · 1 not sorted/).click();
  await expect(page.getByRole('region', { name: 'Sort spaces' })).toBeFocused();
  const studio = page.getByRole('combobox', { name: 'Studio' });
  await studio.click();
  await page.getByRole('option', { name: 'Work', exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem(JSON.stringify(['canopy.v2.group', 'studio', 'p2']))))
    .toBe('Work');
  await page.goto('/v2/tasks?site=home');
  await v2Menu(page);
  await page.getByText('Work', { exact: true }).first().click();
  await expect(page.getByRole('checkbox', { name: 'Complete Send print proofs' })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Complete Book train tickets' })).toHaveCount(0);
  viewer = 'p3';
  await page.reload();
  await v2Menu(page);
  await expect(page.getByText(/Sort spaces · 1 not sorted/)).toBeVisible();
  await v2Menu(page);
  await page.getByText('Work', { exact: true }).first().click();
  await expect(page.getByText('No spaces in this view.')).toBeVisible();
  await v2Menu(page);
  await page.getByText('Personal', { exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'Complete Send print proofs' })).toHaveCount(0);
  const input = page.getByRole('textbox', { name: 'New task' });
  await input.fill('Write letter tomorrow');
  await input.press('Enter');
  await expect(page.getByRole('alert')).toContainText('Write letter');
  await shot('dark-failed');
  const dialog = page.waitForEvent('dialog');
  const leave = page.evaluate(() => {
    location.href = '/';
  });
  const prompt = await dialog;
  expect(prompt.type()).toBe('beforeunload');
  await prompt.dismiss();
  await leave;
  await page.getByText('Retry', { exact: true }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect.poll(() => keys.length).toBe(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  expect(destination).toBe('home');
  await expect(page.getByText('Leaving now will lose unsaved changes.')).toHaveCount(0);
  expect(await page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })))).toBe(true);
  refused = true;
  await page.reload();
  await expect(page.getByText(/Access refused/).first()).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Complete Book train tickets' })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: 'Complete Send print proofs' })).toBeVisible();
});

test('v2 quick add starts undated repeats today and respects valid show dates', async ({ page }, info) => {
  await signIn(page);
  await page.clock.setFixedTime(new Date(2026, 5, 16, 12));
  await page.goto('/v2/tasks');
  const input = page.getByRole('textbox', { name: 'New task' });
  const add = async (text: string) => {
    await input.fill(info.project.name + ' ' + text);
    const saved = page.waitForResponse((r) => r.url().endsWith('/api/tasks') && r.request().method() === 'POST');
    await input.press('Enter');
    const response = await saved;
    expect(response.ok()).toBe(true);
    return response.json();
  };
  expect(await add('Water plants every week')).toMatchObject({
    due: '2026-06-16',
    recurrence: { frequency: 'weekly' },
  });
  expect(await add('Vattna blommor varje vecka')).toMatchObject({
    due: '2026-06-16',
    recurrence: { frequency: 'weekly' },
  });
  expect(await add('Stretch daily show from tomorrow')).toMatchObject({ due: '2026-06-16', showFrom: null });
  expect(await add('Call Sam every monday show from tomorrow')).toMatchObject({
    due: '2026-06-22',
    showFrom: '2026-06-17',
  });
  expect(await add('Buy compost')).toMatchObject({ due: null });

  await page.route('**/api/tasks', (r) => r.fulfill({ status: 422, json: { detail: 'Use a different title.' } }), {
    times: 1,
  });
  const text = info.project.name + ' Byt vatten varje vecka';
  await input.fill(text);
  await input.press('Enter');
  await expect(page.getByRole('alert')).toContainText('Use a different title.');
  await expect(page.getByText('Retry', { exact: true })).toHaveCount(0);
  const correction = page.getByRole('textbox', { name: 'Correct task' });
  await expect(correction).toHaveValue(text);
  await correction.fill(text.replace('vatten', 'vattnet'));
  const corrected = page.waitForResponse((r) => r.url().endsWith('/api/tasks') && r.request().method() === 'POST');
  await page.getByText('Save correction', { exact: true }).click();
  expect(await (await corrected).json()).toMatchObject({
    title: info.project.name + ' Byt vattnet',
    due: '2026-06-16',
    recurrence: { frequency: 'weekly' },
  });
});

test('v2 keeps edits through invalid dates and a refused save', async ({ page }, info) => {
  await signIn(page);
  await page.clock.setFixedTime(new Date(2026, 5, 16, 12));
  await page.goto('/v2/tasks');
  const name = info.project.name + ' Check seedlings';
  const input = page.getByRole('textbox', { name: 'New task' });
  await input.fill(name + ' every monday show from today');
  await input.press('Enter');
  await page.getByRole('button', { name: new RegExp(name) }).click();
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  const notes = page.getByRole('textbox', { name: 'Notes', exact: true });
  const due = page.getByRole('textbox', { name: 'Due', exact: true });
  const save = page.getByRole('button', { name: 'Save changes', exact: true });
  const newTitle = name + ' outside';
  const newNotes = 'Bring the watering can.\nRemember the balcony.';
  const requests: string[] = [];
  await page.route('**/api/tasks/*', (r) => {
    requests.push(r.request().headers()['idempotency-key']!);
    if (requests.length === 1)
      return r.fulfill({ status: 400, json: { title: 'Validation failed', detail: 'Choose another title.' } });
    return r.continue();
  });
  await title.fill(newTitle);
  await notes.fill(newNotes);
  await due.fill('');
  await expect(page.getByRole('alert')).toHaveText('A repeating task needs a due date.');
  await expect(save).toBeDisabled();
  await due.fill('2026-06-15');
  await expect(page.getByRole('alert')).toHaveText('Show it from a day on or before it’s due.');
  await expect(save).toBeDisabled();
  expect(requests).toHaveLength(0);
  await due.fill('2026-06-23');
  await save.click();
  await expect(page.getByRole('alert')).toContainText('Choose another title.');
  await expect(page.getByText('Retry', { exact: true })).toHaveCount(0);
  await page.getByText('Edit', { exact: true }).click();
  await expect(title).toHaveValue(newTitle);
  await expect(notes).toHaveValue(newNotes);
  await expect(due).toHaveValue('2026-06-23');
  await expect(save).toBeDisabled();
  await title.fill(newTitle + ' again');
  const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/api/tasks/'));
  await save.click();
  expect(await (await saved).json()).toMatchObject({ title: newTitle + ' again', notes: newNotes, due: '2026-06-23' });
  expect(requests[1]).not.toBe(requests[0]);
});

test('v2 retries an expired session edit with the same notes and key after reads recover', async ({ page }, info) => {
  await signIn(page);
  await page.goto('/v2/tasks');
  const name = info.project.name + ' Repot plants';
  const input = page.getByRole('textbox', { name: 'New task' });
  await input.fill(name);
  await input.press('Enter');
  const row = page.getByRole('button', { name: new RegExp(name) });
  await row.click();
  const notes = 'Use the blue pot.\nKeep indoors.';
  await page.getByRole('textbox', { name: 'Notes', exact: true }).fill(notes);

  let expired = false;
  const keys: string[] = [];
  await page.route('**/api/reads', (r) => (expired ? r.fulfill({ status: 401, json: {} }) : r.continue()));
  await page.route('**/api/tasks/*', (r) => {
    keys.push(r.request().headers()['idempotency-key']!);
    expired = keys.length === 1;
    return expired ? r.fulfill({ status: 401, json: {} }) : r.continue();
  });
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByText(/Tasks · Sign in again in another tab/)).toBeVisible();
  await expect(row).toHaveCount(0);

  expired = false;
  await page.getByText('Refresh', { exact: true }).first().click();
  await expect(page.getByRole('alert')).toContainText('Sign in again, then retry.');
  const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/api/tasks/'));
  await page.getByText('Retry', { exact: true }).click();
  expect(await (await saved).json()).toMatchObject({ notes });
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual([keys[0], keys[0]]);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('v2 saves tasks and steps on the worker', async ({ page }, info) => {
  await signIn(page);
  const styles = () => page.evaluate(() => Array.from(document.styleSheets, (s) => s.href).filter(Boolean));
  expect(await styles()).not.toContainEqual(expect.stringMatching(/assets\/main-.*css/));
  await openAccountMenu(page);
  await page.getByRole('menuitem', { name: 'Try Canopy v2' }).click();
  await expect(page.getByRole('heading', { name: 'My Day' })).toBeVisible();
  expect(await styles()).not.toContainEqual(expect.stringMatching(/assets\/v1-.*css/));
  await v2Menu(page);
  await page.getByRole('link', { name: 'Tasks', exact: true }).click();
  const title = 'Pack suitcase ' + info.project.name;
  const input = page.getByRole('textbox', { name: 'New task' });
  await input.fill(title + ' tomorrow');
  await input.press('Enter');
  // The task's table: its cells and, once open, its editor.
  const row = page.locator('sub-entity-table').filter({ hasText: title });
  await row.getByRole('button', { name: new RegExp(title) }).click();
  const step = row.getByRole('textbox', { name: 'New step' });
  await step.fill('Find passport');
  await step.press('Enter');
  await expect(row.getByText('Find passport', { exact: true })).toBeVisible();
  await expect(page.getByText(/Saving to/)).toHaveCount(0);
  await row.getByRole('textbox', { name: 'Title' }).fill(title + ' again');
  await row.getByText('Save changes').click();
  await expect(row).toContainText(title + ' again');
  await expect(page.getByText(/Saving to/)).toHaveCount(0);
  await page.reload();
  await expect(row).toContainText(title + ' again');
  await row.getByRole('button', { name: new RegExp(title) }).click();
  await row.getByRole('checkbox', { name: 'Complete Find passport' }).press('Space');
  await expect(row.getByRole('checkbox', { name: 'Complete Find passport' })).toBeChecked();
  await expect(page.getByText(/Saving to/)).toHaveCount(0);
  await row.getByRole('checkbox', { name: 'Complete ' + title + ' again' }).press('Space');
  await expect(page.getByRole('button', { name: new RegExp(title) })).toHaveCount(0);
  await expect(page.getByText(/Saving to/)).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('v2 nested history restores the route, filter and draft without background agenda reads', async ({ page }) => {
  await signIn(page);
  const operations: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/api/reads'))
      for (const read of request.postDataJSON().reads) operations.push(read.operation);
    if (request.url().includes('/api/flow-deliveries')) operations.push('approvals');
  });
  const path = '/v2/tasks/open/list?date=2026-06-15&title=A%20B';
  await page.goto(path);
  const input = page.getByRole('textbox', { name: 'New task' });
  await expect(input).toBeVisible();
  await page.reload();
  await expect(input).toBeVisible();
  expect(new Set(operations)).toEqual(new Set(['drive/list-tasks']));
  await input.fill('Remember this draft');
  await v2Menu(page);
  await page.getByText('Work', { exact: true }).first().click();
  await v2Menu(page);
  await page.getByRole('link', { name: 'Inbox' }).press('Enter');
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(path);
  await expect(page.locator('.scopebar button[aria-pressed=true]')).toHaveText('Work');
  await page.goForward();
  await expect(page).toHaveURL('/v2/inbox');
  await v2Menu(page);
  await page.getByRole('link', { name: 'Tasks' }).click();
  await expect(page).toHaveURL(path);
  await v2Menu(page);
  await page.getByText('All', { exact: true }).first().click();
  await expect(input).toHaveValue('Remember this draft');
});

test('task draft survives navigation and a transient first read', async ({ page }, info) => {
  await signIn(page);
  await page.goto('/v2/tasks');
  const input = page.getByRole('textbox', { name: 'New task' });
  const name = info.project.name + ' Transplant';
  await input.fill(name);
  await input.press('Enter');
  await page.getByRole('button', { name: new RegExp(name) }).click();
  const notes = page.getByRole('textbox', { name: 'Notes', exact: true });
  await notes.fill('Keep this draft');
  await v2Menu(page);
  await page.getByRole('link', { name: 'Inbox' }).click();
  await page.route('**/api/reads', (r) => r.fulfill({ status: 503, json: {} }));
  await page.goBack();
  await expect(page.getByText(/Tasks · Could not refresh/)).toBeVisible();
  await expect(notes).toHaveValue('Keep this draft');
  await page.unroute('**/api/reads');
  await page.getByText('Refresh', { exact: true }).first().click();
  await expect(page.getByText(/Tasks · Could not refresh/)).toHaveCount(0);
  await expect(notes).toHaveValue('Keep this draft');
});
