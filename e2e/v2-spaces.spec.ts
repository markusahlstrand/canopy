import { test, expect, type Page } from '@playwright/test';
import { signIn, v2Menu } from './support';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

// Every name here is invented.
const shot = async (page: Page, name: string, fullPage = true) => {
  if (!process.env.V2_SHOTS) return;
  await page.mouse.move(0, 0);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.V2_SHOTS}/${name}-${test.info().project.name}.png`, fullPage, animations: 'disabled', scale: 'css' });
};
const tab = (page: Page, name: string) => page.getByRole('navigation', { name: 'Settings' }).getByRole('link', { name: new RegExp('^' + name) });
const rows = (page: Page) => page.getByRole('region', { name: 'Spaces', exact: true }).getByRole('listitem');
const nameField = (page: Page) => page.getByRole('textbox', { name: 'Name', exact: true });
const save = (page: Page) => page.getByRole('button', { name: 'Save', exact: true });
const settingsOf = (page: Page, slug: string) => page.request.get('/api/space-settings', { headers: { 'x-site': slug } }).then((r) => r.json());
const sites = (page: Page) => page.request.get('/api/sites').then((r) => r.json() as Promise<{ slug: string; name: string }[]>);

/** A space of this test's own, made and provisioned by the real worker. */
async function makeSpace(page: Page, name: string) {
  const slug = name.toLowerCase().replaceAll(' ', '-') + '-' + Date.now().toString(36);
  const made = await page.request.post('/api/sites', {
    data: {
      name,
      slug,
      settings: {
        name, icon: 'folder', color: '#3b82f6', autoLabel: true,
        categories: [{ id: 'invoice', name: 'Invoice' }],
        views: [{ id: 'by-year', name: 'By year', groupBy: ['year'] }],
        defaultView: 'by-year',
      },
    },
  });
  expect(made.ok(), await made.text()).toBeTruthy();
  await expect.poll(async () => (await sites(page)).some((s) => s.slug === slug), { timeout: 30_000 }).toBe(true);
  return slug;
}

test('turns reading on and off for a space, and reads what is already there', async ({ page }, info) => {
  await signIn(page);
  const slug = await makeSpace(page, `Reader ${info.project.name}`);
  const asked: string[] = [];
  // No model runs here: what is asked for is what is checked, and that a second page is asked for too.
  await page.route('**/api/{label,extract-entities}', async (route) => {
    const body = route.request().postDataJSON() as { folderId: string; after?: string };
    asked.push(`${new URL(route.request().url()).pathname.split('/').pop()} ${route.request().headers()['x-site']} ${body.folderId} ${body.after ?? '-'}`);
    await route.fulfill({ status: 202, json: { queued: body.after ? 5 : 200, skipped: 0, more: !body.after, ...(body.after ? {} : { next: 'f200' }) } });
  });
  await page.goto('/v2/settings/spaces/' + slug);
  const reading = page.getByRole('region', { name: 'Reading documents' });
  const summaries = reading.getByRole('switch', { name: 'Summaries' });
  const facts = reading.getByRole('switch', { name: 'Facts for Memory' });
  await expect(summaries).toBeChecked();
  await expect(facts).not.toBeChecked();
  await reading.getByText('Facts for Memory', { exact: true }).click();
  await expect(reading.getByRole('status')).toHaveText('Saved.');
  await expect(facts).toBeChecked();
  const kept = await settingsOf(page, slug);
  expect(kept).toMatchObject({ autoLabel: true, extractEntities: true, defaultView: 'by-year' });
  await shot(page, 'space-reading');
  await reading.getByRole('button', { name: 'Read documents already here' }).click();
  await expect(reading.getByRole('status')).toHaveText('Reading 205 documents. Follow it in Activity.');
  expect(asked).toEqual(['label', 'extract-entities'].flatMap((what) => [`${what} ${slug} root -`, `${what} ${slug} root f200`]));
  await reading.getByText('Summaries', { exact: true }).click();
  await expect(reading.getByRole('status')).toHaveText('Saved.');
  await reading.getByText('Facts for Memory', { exact: true }).click();
  await expect(reading.getByRole('button', { name: 'Read documents already here' })).toHaveCount(0);
  await expect.poll(async () => Object.keys(await settingsOf(page, slug))).not.toContain('autoLabel');
  await page.reload();
  await expect(summaries).not.toBeChecked();
});

test('renames a space for everyone in v2, and keeps the settings the page does not show', async ({ page }, info) => {
  await signIn(page);
  const slug = await makeSpace(page, `Maple ${info.project.name}`);
  await page.goto('/v2/settings/spaces/' + slug);
  await expect(page.getByRole('heading', { level: 2, name: `Maple ${info.project.name}` })).toBeFocused();
  await expect(save(page)).toHaveCount(0);
  await shot(page, 'space-own');

  const renamed = `Workshop ${info.project.name}`;
  await nameField(page).fill(renamed);
  await page.locator('label[title="Green"]').click();
  await page.locator('label[title="star"]').click();
  await expect(page.getByText('Leaving now will lose unsaved changes.')).toBeVisible();
  // An edit stays while another tab is looked at.
  await tab(page, 'Appearance').click();
  await tab(page, 'Spaces').click();
  await rows(page).filter({ hasText: `Maple ${info.project.name}` }).getByRole('link').click();
  await expect(nameField(page)).toHaveValue(renamed);
  await shot(page, 'space-unsaved');
  await save(page).click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: renamed })).toBeVisible();
  expect(await settingsOf(page, slug)).toEqual({
    name: renamed, icon: 'star', color: '#10b981', autoLabel: true,
    categories: [{ id: 'invoice', name: 'Invoice' }],
    views: [{ id: 'by-year', name: 'By year', groupBy: ['year'] }],
    defaultView: 'by-year',
  });
  await page.getByRole('link', { name: 'All spaces' }).click();
  await expect(rows(page).filter({ hasText: renamed })).toHaveCount(1);

  // Someone else renames it while this page holds an older name.
  await rows(page).filter({ hasText: renamed }).getByRole('link').click();
  await nameField(page).fill('Mine');
  const theirs = { ...(await settingsOf(page, slug)), name: 'Theirs' };
  await page.request.patch('/api/space-settings', { headers: { 'x-site': slug }, data: theirs });
  await save(page).click();
  await expect(page.getByRole('alert')).toContainText('it is now “Theirs”. Nothing was saved.');
  await expect(page.getByRole('heading', { level: 2, name: 'Theirs' })).toBeVisible();
  expect((await settingsOf(page, slug)).name).toBe('Theirs');
  await shot(page, 'space-conflict');

  // A save that fails takes the name back and says why.
  await page.route('**/api/space-settings', (r) =>
    r.request().method() === 'PATCH' ? r.fulfill({ status: 500, json: { detail: 'The settings could not be written.' } }) : r.fallback(),
  );
  await save(page).click();
  await expect(page.getByRole('alert')).toHaveText('Not saved. The settings could not be written.');
  await expect(page.getByRole('heading', { level: 2, name: 'Theirs' })).toBeVisible();
  await expect(nameField(page)).toHaveValue('Mine');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(nameField(page)).toHaveValue('Theirs');
});

test('deletes a space, here, in another tab and in what this browser saved of it', async ({ page, context }, info) => {
  await signIn(page);
  const name = `Birch ${info.project.name}`;
  const slug = await makeSpace(page, name);
  // v1 has it selected, and saves a copy of it.
  await page.goto('/?site=' + slug);
  await expect(page.getByRole('button', { name: `Spaces, current: ${name}` })).toBeVisible();
  await page.evaluate(
    (space) =>
      new Promise<void>((done, fail) => {
        localStorage.setItem('canopy.site', space);
        const open = indexedDB.open('canopy.scope-content');
        open.onerror = () => fail(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction('pins', 'readwrite');
          tx.objectStore('pins').put({ principal: 'invented', space, folderId: 'root', name: 'x', status: 'ready', updatedAt: 1 });
          tx.oncomplete = () => (open.result.close(), done());
        };
      }),
    slug,
  );
  const saved = () =>
    page.evaluate(
      (space) =>
        new Promise<{ pins: number; selected: string | null }>((done) => {
          const open = indexedDB.open('canopy.scope-content');
          open.onsuccess = () => {
            const all = open.result.transaction('pins').objectStore('pins').getAll();
            all.onsuccess = () => {
              open.result.close();
              done({ pins: all.result.filter((p: { space: string }) => p.space === space).length, selected: localStorage.getItem('canopy.site') });
            };
          };
        }),
      slug,
    );
  expect(await saved()).toEqual({ pins: 1, selected: slug });

  const other = await context.newPage();
  await other.goto('/v2/settings/spaces');
  await expect(rows(other).filter({ hasText: name })).toHaveCount(1);

  await page.goto('/v2/settings/spaces/' + slug);
  await page.getByRole('button', { name: 'Delete space…' }).click();
  const dialog = page.getByRole('dialog', { name: `Delete ${name}` });
  await expect(dialog).toContainText('Canopy has no way to bring it back.');
  const confirm = dialog.getByRole('button', { name: 'Delete this space' });
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('textbox').fill(name.slice(0, -1));
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('textbox').fill(name);
  await shot(page, 'delete-dialog', false);
  await confirm.click();

  await expect(page).toHaveURL(/\/v2\/settings\/spaces$/);
  await expect(rows(page).first()).toBeVisible();
  await expect(rows(page).filter({ hasText: name })).toHaveCount(0);
  await expect(rows(other).filter({ hasText: name })).toHaveCount(0);
  await expect.poll(saved).toEqual({ pins: 0, selected: null });
  expect((await sites(page)).map((s) => s.slug)).not.toContain(slug);
  await shot(page, 'spaces-after-delete');

  // Neither Documents nor search still has it.
  await v2Menu(page);
  await page.getByRole('link', { name: 'Documents' }).click();
  await expect(page.getByRole('heading', { name: 'Documents', level: 1 })).toBeVisible();
  await expect(page.locator('#page')).toContainText('Acceptance Drive');
  await expect(page.locator('#page').getByText(name)).toHaveCount(0);
  // The old address says so.
  await page.goto('/v2/settings/spaces/' + slug);
  await expect(page.getByText('This space isn’t there any more.')).toBeVisible();
  // v1 opens on the home space again.
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Spaces, current: Acceptance Drive' })).toBeVisible();
});

test('the home space says why it cannot be deleted, and offers no button', async ({ page }) => {
  await signIn(page);
  const home = (await sites(page)).find((s) => s.name === 'Acceptance Drive')!;
  await page.goto('/v2/settings/spaces/' + home.slug);
  const section = page.getByRole('region', { name: 'Delete space' });
  await expect(section).toContainText('This is the home space');
  await expect(section.getByRole('button')).toHaveCount(0);
  await shot(page, 'space-home');
});
