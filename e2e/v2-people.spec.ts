import { test, expect, type Browser, type Page } from '@playwright/test';
import { signIn } from './support';

// Real people against the real server: each browser is somebody else, and what one does the other sees.
const shot = (page: Page, name: string, info: { project: { name: string } }) =>
  process.env.V2_SHOTS ? page.screenshot({ path: `${process.env.V2_SHOTS}/${info.project.name}-${name}.png`, animations: 'disabled', scale: 'css' }) : undefined;
const people = (page: Page) => page.getByRole('region', { name: 'People' });
const row = (page: Page, name: string) => people(page).getByRole('listitem').filter({ hasText: name });

/** A space of its own for each test, made by whoever owns the install. */
async function space(page: Page, name: string) {
  const made = await page.request.post('/api/sites', { data: { name, slug: name.toLowerCase().replaceAll(' ', '-') } });
  expect(made.ok(), await made.text()).toBe(true);
  const find = async () => ((await (await page.request.get('/api/sites')).json()) as { slug: string; name: string }[]).find((s) => s.name === name)?.slug;
  await expect.poll(find, { timeout: 15_000 }).toBeTruthy();
  return (await find())!;
}
async function invite(page: Page, email: string, role?: string) {
  await people(page).getByRole('button', { name: 'Invite' }).click();
  const dialog = page.getByRole('dialog', { name: /^Invite to/ });
  if (email) await dialog.getByLabel('Email').fill(email);
  if (role) await dialog.getByRole('radio', { name: role }).check();
  await dialog.getByRole('button', { name: 'Make a link' }).click();
  const link = await dialog.getByRole('textbox', { name: 'Invitation link' }).inputValue();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toHaveCount(0);
  return link;
}
async function somebody(browser: Browser, page: Page) {
  const context = await browser.newContext({ viewport: page.viewportSize() });
  return { who: await context.newPage(), leave: () => context.close() };
}
const pickRole = async (page: Page, name: string, choice: string) => {
  await row(page, name).getByRole('button').click();
  await page.getByRole(/^Remove/.test(choice) ? 'menuitem' : 'menuitemcheckbox', { name: choice }).click();
};
const add = (who: Page, slug: string, name: string) =>
  who.request.post(`/api/folders/root/content?name=${name}`, { data: 'x', headers: { 'x-site': slug, 'content-type': 'text/plain' } }).then((r) => r.status());

test('someone is invited, comes in, is given more and less, and is removed', async ({ page, browser }, info) => {
  test.setTimeout(120_000);
  // The one who is in no other space, so that being removed leaves them in none.
  const size = info.project.name;
  await signIn(page);
  const slug = await space(page, `${size} Garden club`);
  await page.goto('/settings/spaces/' + slug);
  await expect(people(page).getByRole('listitem')).toHaveCount(1);
  await expect(people(page)).toContainText('Only you, so far.');
  const link = await invite(page, `${size}-webdav@canopy.test`);
  await expect(row(page, `${size}-webdav@canopy.test`)).toContainText('Invited, not here yet · Can view');
  expect(link).toMatch(/[?&]invite=/);

  const { who, leave } = await somebody(browser, page);
  try {
    const seen: string[] = [];
    who.on('framenavigated', (f) => f === who.mainFrame() && seen.push(f.url()));
    await who.goto(link);
    // Signs in on the way, and lands in the space. The link is spent and never written on the way there.
    await who.getByRole('link', { name: new RegExp(`${size} webdav`) }).click();
    await expect(who).toHaveURL(new RegExp(`/documents\\?space=${slug}&folder=root$`));
    await expect(who.getByRole('heading', { name: `${size} Garden club` }).first()).toBeAttached();
    const token = new URL(link).searchParams.get('invite')!;
    expect(seen.filter((url) => !url.startsWith(link) && url.includes(token))).toEqual([]);
    expect(await who.evaluate(() => sessionStorage.length + ' ' + location.search)).toBe(`0 ?space=${slug}&folder=root`);
    expect(await add(who, slug, 'early.txt')).toBe(403);
    // Theirs to read, not to run.
    await who.goto('/settings/spaces/' + slug);
    await expect(who.getByText('You can look, but only someone who manages this space can change it.')).toBeVisible();
    await expect(people(who)).toHaveCount(0);

    await page.reload();
    await expect(people(page).getByRole('listitem')).toHaveCount(2);
    await expect(row(page, `${size} webdav`)).toContainText('Can view');
    await expect(row(page, 'You').getByRole('button')).toHaveCount(0);
    await shot(page, 'people', info);
    await pickRole(page, `${size} webdav`, 'Can edit');
    await expect(row(page, `${size} webdav`).getByRole('button', { name: 'Can edit' })).toBeVisible();
    expect(await add(who, slug, 'later.txt')).toBe(201);
    await pickRole(page, `${size} webdav`, 'Can view');
    await expect(row(page, `${size} webdav`).getByRole('button', { name: 'Can view' })).toBeVisible();
    expect(await add(who, slug, 'too-late.txt')).toBe(403);

    // The link is for one person, once.
    await who.goto(link);
    await expect(who).toHaveURL(new RegExp(`/documents\\?space=${slug}&folder=root$`));

    await pickRole(page, `${size} webdav`, 'Remove from space…');
    const sure = page.getByRole('dialog', { name: `Remove ${size} webdav from ${size} Garden club?` });
    await shot(page, 'people-remove', info);
    await sure.getByRole('button', { name: 'Remove' }).click();
    await expect(people(page).getByRole('listitem')).toHaveCount(1);
    expect((await who.request.get('/api/folders/root/contents', { headers: { 'x-site': slug } })).ok()).toBe(false);
    // Signed in still, and in nothing: told so, and what to do.
    await who.goto('/');
    await expect(who.getByRole('heading', { name: 'You are not in a space yet' })).toBeVisible();
    await expect(who.getByText(`You are signed in as ${size}-webdav@canopy.test.`)).toBeVisible();
    await shot(who, 'people-none', info);
    await who.goto(link);
    await expect(who.getByRole('alert')).toContainText('The invitation did not work');
  } finally {
    await leave();
  }
});

test('an invitation is for the address it names, and one that is withdrawn is no more', async ({ page, browser }, info) => {
  const size = info.project.name;
  await signIn(page);
  const slug = await space(page, `${size} Book club`);
  await page.goto('/settings/spaces/' + slug);
  const link = await invite(page, `${size}-editor@canopy.test`, 'Can edit');
  const other = await somebody(browser, page);
  try {
    await other.who.goto(link);
    await other.who.getByRole('link', { name: new RegExp(`${size} restricted`) }).click();
    await expect(other.who.getByRole('alert')).toContainText('sign in with the address it was sent to');
  } finally {
    await other.leave();
  }
  // Asked for twice, it says what to do about the first.
  await people(page).getByRole('button', { name: 'Invite' }).click();
  const dialog = page.getByRole('dialog', { name: /^Invite to/ });
  await dialog.getByLabel('Email').fill(`${size}-editor@canopy.test`);
  await shot(page, 'people-invite', info);
  await dialog.getByRole('button', { name: 'Make a link' }).click();
  await expect(dialog.getByRole('alert')).toContainText('is invited already');
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  await people(page).getByRole('button', { name: /^Withdraw/ }).click();
  await expect(people(page).getByRole('listitem')).toHaveCount(1);
  const late = await somebody(browser, page);
  try {
    await late.who.goto(link);
    await late.who.getByRole('link', { name: new RegExp(`${size} editor`) }).click();
    await expect(late.who.getByRole('alert')).toContainText('The invitation did not work');
  } finally {
    await late.leave();
  }
});

test('a link that gets no answer is kept for the next try', async ({ page }) => {
  await signIn(page);
  let down = true;
  await page.route('**/api/accept-invite', (r) => (down ? r.abort() : r.fulfill({ json: { ok: true, principal: 'x' } })));
  await page.goto('/?invite=abc&site=local-drive');
  await expect(page.getByText('The invitation could not be opened just now. Reload to try again.')).toBeVisible();
  await expect(page).toHaveURL((url) => url.search === '');
  down = false;
  // It moves on before it has finished loading, so the load itself is not waited for.
  await page.reload({ waitUntil: 'commit' });
  await expect(page).toHaveURL(/\/documents\?space=local-drive&folder=root$/);
});

test('the link that makes someone the owner is taken in the same way', async ({ page }) => {
  await signIn(page);
  const sent: unknown[] = [];
  await page.route('**/api/claim-owner', (r) => {
    sent.push(r.request().postDataJSON());
    return r.fulfill({ json: { principal: 'x' } });
  });
  await page.goto('/?claim=only-once');
  await expect(page.getByRole('button', { name: 'New', exact: true })).toBeEnabled();
  expect(sent).toEqual([{ token: 'only-once' }]);
  await expect(page).toHaveURL((url) => url.pathname + url.search === '/');
});
