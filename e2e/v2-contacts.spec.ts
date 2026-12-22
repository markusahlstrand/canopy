import { test, expect, type Page } from '@playwright/test';
import { signIn, v2Menu } from './support';

// The real acceptance server: nothing here is mocked, so the contacts routes, the Memory entity
// they share an id with, and the generated client are tried together. Invented names only.
const box = (page: Page, name: string) => page.getByRole('textbox', { name, exact: true });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
async function shot(page: Page, project: string, name: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  if (process.env.V2_SHOTS) {
    await page.mouse.move(0, 0);
    await page.screenshot({ path: process.env.V2_SHOTS + '/' + project + '-contacts-' + name + '.png', fullPage: project === 'desktop', animations: 'disabled', scale: 'css' });
  }
}
async function add(page: Page, first: string, last: string, extra: (page: Page) => Promise<void> = async () => {}) {
  await button(page, 'New contact').click();
  const form = page.getByRole('dialog', { name: 'New contact' });
  await box(page, 'First name').fill(first);
  await box(page, 'Last name').fill(last);
  await extra(page);
  await form.getByRole('button', { name: 'Add contact', exact: true }).click();
  await expect(form).toBeHidden();
}

test('contacts: add, find, read, edit, delete with undo, and the way to and from Memory', async ({ page }, info) => {
  test.setTimeout(120_000);
  const tag = info.project.name === 'mobile' ? 'Nora' : 'Hugo';
  const name = `${tag} Lindqvist`;
  await signIn(page);
  await page.goto('/v2/contacts');
  await expect(page.getByRole('heading', { name: 'Contacts', exact: true })).toBeVisible();

  // Add, with an email, a phone and an organisation. The save must be through before the page is reloaded.
  const created = page.waitForResponse((r) => r.url().endsWith('/api/contacts') && r.request().method() === 'POST' && r.ok());
  await add(page, tag, 'Lindqvist', async (p) => {
    await box(p, 'Organisation').fill('Birch & Co');
    await box(p, 'Title').fill('Gardener');
    await button(p, 'Add email').click();
    await box(p, 'Email 1').fill(tag.toLowerCase() + '@birch.example');
    await button(p, 'Add phone number').click();
    await box(p, 'Phone 1').fill('+46 70 123 45 67');
    await box(p, 'Birthday').fill('1988-05-17');
    await shot(p, info.project.name, 'form');
  });
  await created;
  const row = page.getByRole('listitem').filter({ hasText: name });
  await expect(row).toContainText('Gardener · Birch & Co');
  // Saved on the server: a reload still has it.
  await page.reload();
  await expect(row).toBeVisible();
  await shot(page, info.project.name, 'list');

  // Search, by something that is not in the name.
  await page.getByRole('searchbox', { name: 'Search contacts' }).fill('birch.example');
  await expect(row).toBeVisible();
  await page.getByRole('searchbox', { name: 'Search contacts' }).fill('nobody-called-this');
  await expect(page.getByText('No contact matches.')).toBeVisible();
  await page.getByRole('searchbox', { name: 'Search contacts' }).fill('');

  // The card.
  await row.getByRole('link', { name }).click();
  const card = page.getByRole('article', { name });
  await expect(card.getByRole('link', { name: tag.toLowerCase() + '@birch.example' })).toHaveAttribute('href', 'mailto:' + tag.toLowerCase() + '@birch.example');
  await expect(card).toContainText('May 17, 1988');
  await expect(card).toContainText('Gardener · Birch & Co');
  await shot(page, info.project.name, 'card');

  // Edit one field; the rest stays.
  await button(page, 'Edit').click();
  await box(page, 'Title').fill('Head gardener');
  await page.getByRole('dialog', { name: 'Edit contact' }).getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('article', { name })).toContainText('Head gardener · Birch & Co');
  await expect(page.getByRole('article', { name })).toContainText('May 17, 1988');

  // Into Memory and back: the card is the entity's own.
  await page.getByRole('article', { name }).getByRole('link', { name: /Open in Memory/ }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
  await shot(page, info.project.name, 'memory');
  await page.getByRole('link', { name: 'Open contact card' }).click();
  await expect(page.getByRole('article', { name })).toBeVisible();

  // Delete is at once, and Undo puts it back.
  await button(page, 'Delete').click();
  await expect(row).toHaveCount(0);
  // A card nobody has a document for cannot be tied to its old entity: that is refused, and it is made again by name.
  const restored = page.waitForResponse((r) => r.url().endsWith('/api/contacts') && r.request().method() === 'POST' && r.ok());
  await page.getByRole('button', { name: /^Undo/ }).click();
  await expect(row).toBeVisible();
  await restored;
  await page.reload();
  await expect(row).toBeVisible();

  // Clean up what this run made.
  await row.getByRole('link', { name }).click();
  await button(page, 'Delete').click();
  await expect(row).toHaveCount(0);
});

test('contacts: an organisation, by kind', async ({ page }, info) => {
  test.setTimeout(120_000);
  const org = info.project.name + ' Birch Nursery';
  await signIn(page);
  await page.goto('/v2/contacts');
  await button(page, 'New contact').click();
  const form = page.getByRole('dialog', { name: 'New contact' });
  await form.getByRole('radio', { name: 'Organisation' }).check();
  await box(page, 'Name').fill(org);
  await form.getByRole('button', { name: 'Add contact', exact: true }).click();
  const region = page.getByRole('region', { name: 'Contacts' });
  const row = page.getByRole('listitem').filter({ hasText: org });
  await expect(row).toBeVisible();
  await region.getByRole('button', { name: 'Organisations' }).click();
  await expect(row).toBeVisible();
  await region.getByRole('button', { name: 'People', exact: true }).click();
  await expect(row).toHaveCount(0);
  await region.getByRole('button', { name: 'All', exact: true }).click();
  await row.getByRole('link', { name: org }).click();
  await expect(page.getByRole('article', { name: org })).toContainText('Organisation');
  await button(page, 'Delete').click();
  await expect(row).toHaveCount(0);
});

test('contacts: a person Memory knows from a document is made a contact from Memory, and back', async ({ page }, info) => {
  test.setTimeout(120_000);
  const person = info.project.name === 'mobile' ? 'Ines Marsh' : 'Otto Marsh';
  const file = 'Contacts-seed-' + info.project.name + '.txt';
  await signIn(page);
  // A person Memory has evidence for: a document with a fact a person added.
  const uploaded = await page.request.post('/api/folders/root/content?create=only&name=' + file, {
    data: person + ' keeps the garden.',
    headers: { 'content-type': 'text/plain' },
  });
  expect(uploaded.ok()).toBeTruthy();
  const made = await uploaded.json();
  try {
    const fact = await page.request.post('/api/files/' + encodeURIComponent(made.id) + '/graph/correct', {
      data: {
        edit: {
          action: 'add',
          versionId: made.current_version_id,
          fact: { subject: { kind: 'new', type: 'Person', name: person }, predicate: 'email', object: { kind: 'value', value: person.split(' ')[0]!.toLowerCase() + '@marsh.example' }, validTime: null },
        },
      },
    });
    expect(fact.ok()).toBeTruthy();
    await page.goto('/v2/memory/people');
    await page.getByRole('link', { name: person }).click();
    await expect(page.getByRole('heading', { name: person })).toBeVisible();
    await shot(page, info.project.name, 'memory-make');
    const make = page.waitForResponse((r) => r.url().endsWith('/api/contacts') && r.request().method() === 'POST');
    await button(page, 'Make a contact').click();
    expect((await make).ok()).toBeTruthy();
    await page.getByRole('link', { name: 'Open contact card' }).click();
    const card = page.getByRole('article', { name: person });
    await expect(card).toBeVisible();
    // The card is the entity's own: Memory shows it, and the contact page shows how many documents name them.
    await expect(card.getByRole('link', { name: /Open in Memory · 1 document names them/ })).toBeVisible();
    await button(page, 'Delete').click();
    await page.goto('/v2/memory/people');
    await page.getByRole('link', { name: person }).click();
    await expect(button(page, 'Make a contact')).toBeVisible();
  } finally {
    // Remove the contact if the run stopped before that, then the document.
    const list = await page.request.get('/api/contacts');
    if (list.ok()) for (const c of (await list.json()).contacts ?? []) if (c.name === person) await page.request.delete('/api/contacts/' + encodeURIComponent(c.id));
    await page.request.delete('/api/files/' + encodeURIComponent(made.id));
  }
});

test('contacts: the section is in the sidebar', async ({ page }) => {
  await signIn(page);
  await page.goto('/v2/memory');
  await v2Menu(page);
  await page.getByRole('link', { name: 'Contacts', exact: true }).click();
  await expect(page).toHaveURL(/\/v2\/contacts$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Contacts', exact: true }).locator('visible=true')).toHaveAttribute('aria-current', 'page');
});
