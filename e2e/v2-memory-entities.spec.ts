import { test, expect } from '@playwright/test';
test.use({ locale: 'en-GB', timezoneId: 'UTC', serviceWorkers: 'block' });

// Every name, number and file here is invented.
const org = { id: 'bright', name: 'Bright Tiles Ltd', type: 'Organization', status: 'suggested' };
const person = { id: 'marta', name: 'Marta Lind', type: 'Person', status: 'accepted' };
let n = 0;
const claim = (entity: typeof org, predicate: string, valueKind: string, value: string, file: number, over: Record<string, unknown> = {}) => ({
  id: 'c' + ++n, fileId: 'f' + file, fileName: `letter-${file}.pdf`, versionId: 'v' + file,
  subject: { kind: 'entity', entity }, predicate, object: { kind: 'value', valueKind, value, display: value },
  status: 'suggested', validTime: `2024-0${file % 9 || 1}-10`, ingestTime: '2024-10-01', quote: value, confidence: 0.95,
  extractedBy: 'model', decidedBy: null, decidedAt: null, replaces: [], reviewToken: 'a'.repeat(63) + (n % 10), canWrite: true, ...over,
});
const bright = [
  ...[1, 2, 3].map((f) => claim(org, 'telephone', 'telephone', '+34 600 111 222', f)),
  ...[1, 2].map((f) => claim(org, 'url', 'url', 'brighttiles.example', f)),
  ...[2, 3].map((f) => claim(org, 'iban', 'iban', 'ES91 2100 0418 4502 0005 1332', f)),
  ...[1, 2, 3].map((f) => claim(org, 'address', 'text', '12 Mill Lane, Lowtown', f)),
  claim(org, 'address', 'text', '4 Harbour Road, Hightown', 4),
];
const marta = [
  claim(person, 'email', 'email', 'marta@lind.example', 5),
  claim(person, 'telephone', 'telephone', '+46 70 123 45 67', 6),
  claim(person, 'address', 'text', '9 Birch Street, Oldtown', 6, { replaces: ['3 Elm Row, Oldtown'], currentValidTime: '2022-01-01' }),
];

test('waiting facts by person or company: tick, accept the ticked, one undo', async ({ page }, info) => {
  await page.clock.setFixedTime(new Date(2026, 11, 30, 12));
  let open = [...bright, ...marta];
  const decisions: { claimIds: string[]; decision: string; replaceCurrent?: boolean }[] = [];
  const undone: string[] = [];
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ name: 'Home', slug: 'home', icon: 'home' }] }));
  await page.route('**/api/reads', (r) => {
    const answers = r.request().postDataJSON().reads.map(({ id, operation }: { id: string; operation: string }) => {
      if (operation === 'drive/entity-review') {
        const of = (e: { id: string }) => open.filter((c) => c.subject.entity.id === e.id);
        return { id, result: { total: 2, entities: [org, person].map((e) => ({ id: e.id, documents: new Set(of(e).map((c) => c.fileId)).size, claims: of(e) })).filter((e) => e.claims.length) } };
      }
      if (operation === 'drive/graph-suggestions') return { id, result: { claims: open } };
      if (operation === 'drive/graph-entities') return { id, result: { entities: [], canMerge: false } };
      return { id, result: {} };
    });
    return r.fulfill({ json: { answers } });
  });
  await page.route('**/api/files/*/graph/decisions', (r) => {
    const body = r.request().postDataJSON();
    decisions.push(body);
    if (body.claimIds.includes(marta[1]!.id)) return r.fulfill({ status: 409, json: { error: 'The document or current facts changed. Review the evidence again.' } });
    open = open.filter((c) => !body.claimIds.includes(c.id));
    return r.fulfill({ json: { changed: body.claimIds.length, claims: [], undoId: 'undo-' + decisions.length } });
  });
  await page.route('**/api/files/*/graph/correct', (r) => {
    undone.push(r.request().postDataJSON().edit.groupId);
    open = [...bright, ...marta];
    return r.fulfill({ json: {} });
  });

  await page.goto('/memory/review?by=entity');
  const card = (name: string) => page.getByRole('article', { name });
  const tick = (name: string, value: string) => card(name).getByRole('listitem').filter({ hasText: value }).locator('input');
  await expect(card('Bright Tiles Ltd')).toBeVisible();
  // Most documents first.
  await expect(page.getByRole('article').first()).toHaveAccessibleName('Bright Tiles Ltd');
  await expect(tick('Bright Tiles Ltd', '+34 600 111 222')).toBeChecked();
  await expect(tick('Bright Tiles Ltd', 'brighttiles.example')).toBeChecked();
  // A bank account, a choice between two values for one field, an email and a replacement never start ticked.
  await expect(tick('Bright Tiles Ltd', 'ES91')).not.toBeChecked();
  await expect(card('Bright Tiles Ltd').getByText('A wrong bank account sends money to someone else')).toBeVisible();
  await expect(tick('Bright Tiles Ltd', '12 Mill Lane')).not.toBeChecked();
  await expect(tick('Bright Tiles Ltd', '4 Harbour Road')).not.toBeChecked();
  await expect(tick('Marta Lind', 'marta@lind.example')).not.toBeChecked();
  await expect(tick('Marta Lind', '9 Birch Street')).not.toBeChecked();
  await expect(card('Marta Lind').getByText('Replaces 3 Elm Row, Oldtown')).toBeVisible();
  // Sources on demand.
  await card('Bright Tiles Ltd').getByText('3 documents').first().click();
  await expect(card('Bright Tiles Ltd').getByRole('link', { name: 'letter-3.pdf' }).first()).toBeVisible();
  await page.screenshot({ path: info.outputPath(`cards-${info.project.name}.png`), fullPage: true });

  // One of two values for a one-value field: picking one leaves the other waiting.
  await tick('Bright Tiles Ltd', '4 Harbour Road').check();
  await tick('Bright Tiles Ltd', '12 Mill Lane').check();
  await expect(tick('Bright Tiles Ltd', '4 Harbour Road')).not.toBeChecked();
  await card('Bright Tiles Ltd').getByRole('button', { name: 'Accept 3 ticked' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Accepted 3.' })).toBeVisible();
  expect(decisions.map((d) => d.claimIds.length)).toEqual([3, 3, 2]);
  expect(decisions.every((d) => d.decision === 'accept' && !d.replaceCurrent)).toBe(true);
  await expect(card('Bright Tiles Ltd').locator('strong', { hasText: 'ES91 2100 0418 4502 0005 1332' })).toBeVisible();
  await page.screenshot({ path: info.outputPath(`accepted-${info.project.name}.png`), fullPage: true });

  // One undo for the whole step, newest first.
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(() => undone).toEqual(['undo-3', 'undo-2', 'undo-1']);
  await expect(page.getByRole('status').filter({ hasText: 'Accepted 3.' })).toHaveCount(0);

  // What fails says why, and the rest goes through.
  await tick('Marta Lind', '9 Birch Street').check();
  await card('Marta Lind').getByRole('button', { name: 'Accept 2 ticked' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Phone +46 70 123 45 67: The document or current facts changed. Review the evidence again.' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Accepted 1.' })).toBeVisible();
  expect(decisions.find((d) => d.claimIds.includes(marta[2]!.id))).toMatchObject({ decision: 'accept', replaceCurrent: true });
});

test('each card keeps its own choice, a value in many documents is decided in batches, and search says it covers one page', async ({ page }) => {
  const oak = { id: 'oak', name: 'Quiet Oak Studio', type: 'Organization', status: 'suggested' };
  const many = Array.from({ length: 130 }, (_, i) => claim(org, 'telephone', 'telephone', '+34 600 999 000', 10 + i));
  const cards = [
    ...many,
    claim(org, 'address', 'text', '12 Mill Lane, Lowtown', 1), claim(org, 'address', 'text', '4 Harbour Road, Hightown', 2),
    claim(oak, 'address', 'text', '7 Quay Street, Porttown', 3), claim(oak, 'address', 'text', '8 Dock Lane, Porttown', 4),
  ];
  const decisions: { fileId: string; claimIds: string[]; sourceFiles: string[]; expected: string[]; decision: string }[] = [];
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ name: 'Home', slug: 'home', icon: 'home' }] }));
  await page.route('**/api/reads', (r) => {
    const answers = r.request().postDataJSON().reads.map(({ id, operation }: { id: string; operation: string }) => {
      if (operation === 'drive/entity-review') {
        const of = (e: { id: string }) => cards.filter((c) => c.subject.entity.id === e.id);
        return { id, result: { total: 14, entities: [org, oak].map((e) => ({ id: e.id, documents: new Set(of(e).map((c) => c.fileId)).size, claims: of(e) })) } };
      }
      if (operation === 'drive/graph-suggestions') return { id, result: { claims: cards } };
      if (operation === 'drive/graph-entities') return { id, result: { entities: [], canMerge: false } };
      return { id, result: {} };
    });
    return r.fulfill({ json: { answers } });
  });
  await page.route('**/api/files/*/graph/decisions', (r) => {
    decisions.push({ ...r.request().postDataJSON(), fileId: new URL(r.request().url()).pathname.split('/')[3]! });
    return r.fulfill({ json: { changed: 1, claims: [], undoId: 'undo-' + decisions.length } });
  });

  await page.goto('/memory/review?by=entity');
  const card = (name: string) => page.getByRole('article', { name });
  const pick = (name: string, value: string) => card(name).getByRole('listitem').filter({ hasText: value }).locator('input');
  await pick('Bright Tiles Ltd', '12 Mill Lane').check();
  await pick('Quiet Oak Studio', '7 Quay Street').check();
  await expect(pick('Bright Tiles Ltd', '12 Mill Lane')).toBeChecked();
  await expect(pick('Quiet Oak Studio', '7 Quay Street')).toBeChecked();

  // Rejected in batches of 100, each from its own first file; accepted with one call of 100.
  await card('Bright Tiles Ltd').getByRole('listitem').filter({ hasText: '+34 600 999 000' }).getByRole('button', { name: 'Reject' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Rejected 1.' })).toBeVisible();
  expect(decisions.map((d) => [d.decision, d.claimIds.length, d.expected.length, d.sourceFiles.length, d.fileId === d.sourceFiles[0]])).toEqual([
    ['reject', 100, 100, 100, true], ['reject', 30, 30, 30, true]]);
  decisions.length = 0;
  await card('Bright Tiles Ltd').getByRole('button', { name: 'Accept 2 ticked' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Accepted 2.' })).toBeVisible();
  expect(decisions.map((d) => d.claimIds.length).sort((a, b) => a - b)).toEqual([1, 100]);

  await page.getByRole('searchbox', { name: 'Search Memory' }).fill('Nowhere Bakery');
  await expect(page.getByText('Nothing on this page of Home matches.')).toBeVisible();
  await expect(page.getByText('The search covers the 2 shown here of 14. Page on for the rest.')).toBeVisible();
});

test('a tick goes when a refresh changes why a value needs care, and a choice says what it replaces', async ({ page }) => {
  const oak = { id: 'oak', name: 'Quiet Oak Studio', type: 'Organization', status: 'accepted' };
  const address = claim(org, 'address', 'text', '12 Mill Lane, Lowtown', 1);
  const phone = claim(org, 'telephone', 'telephone', '+34 600 222 333', 2);
  const choices = [
    claim(oak, 'address', 'text', '7 Quay Street, Porttown', 3, { replaces: ['1 Old Road, Porttown'] }),
    claim(oak, 'address', 'text', '8 Dock Lane, Porttown', 4, { replaces: ['1 Old Road, Porttown'] }),
  ];
  let later = false;
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ name: 'Home', slug: 'home', icon: 'home' }] }));
  await page.route('**/api/reads', (r) => {
    // After the first decision, someone else has made another address current for Bright Tiles.
    const bright = later ? [{ ...address, replaces: ['3 Elm Row, Lowtown'], reviewToken: 'b'.repeat(64) }, phone] : [address, phone];
    const answers = r.request().postDataJSON().reads.map(({ id, operation }: { id: string; operation: string }) => {
      if (operation === 'drive/entity-review') return { id, result: { total: 2, entities: [
        { id: org.id, documents: 2, claims: bright }, { id: oak.id, documents: 2, claims: choices }] } };
      if (operation === 'drive/graph-suggestions') return { id, result: { claims: [...bright, ...choices] } };
      if (operation === 'drive/graph-entities') return { id, result: { entities: [], canMerge: false } };
      return { id, result: {} };
    });
    return r.fulfill({ json: { answers } });
  });
  await page.route('**/api/files/*/graph/decisions', (r) => {
    later = true;
    return r.fulfill({ json: { changed: 1, claims: [], undoId: 'undo-1' } });
  });

  await page.goto('/memory/review?by=entity');
  const card = (name: string) => page.getByRole('article', { name });
  const pick = (name: string, value: string) => card(name).getByRole('listitem').filter({ hasText: value }).locator('input');
  await expect(card('Quiet Oak Studio').getByText('Choose one. Replaces 1 Old Road, Porttown')).toHaveCount(2);
  await expect(pick('Bright Tiles Ltd', '12 Mill Lane')).toBeChecked();
  await card('Bright Tiles Ltd').getByRole('listitem').filter({ hasText: '+34 600 222 333' }).getByRole('button', { name: 'Reject' }).click();
  await expect(card('Bright Tiles Ltd').getByText('Replaces 3 Elm Row, Lowtown')).toBeVisible();
  await expect(pick('Bright Tiles Ltd', '12 Mill Lane')).not.toBeChecked();
  await expect(card('Bright Tiles Ltd').getByRole('button', { name: 'Accept 1 ticked' })).toBeVisible();
});

test('an undo that fails for one value keeps it, so Undo can be tried again for that one only', async ({ page }) => {
  const rows = [claim(org, 'telephone', 'telephone', '+34 600 444 555', 1), claim(org, 'url', 'url', 'brighttiles.example', 2)];
  let decided = 0, refuse = true;
  const undone: string[] = [];
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ name: 'Home', slug: 'home', icon: 'home' }] }));
  await page.route('**/api/reads', (r) => {
    const answers = r.request().postDataJSON().reads.map(({ id, operation }: { id: string; operation: string }) => {
      if (operation === 'drive/entity-review') return { id, result: { total: 1, entities: [{ id: org.id, documents: 2, claims: rows }] } };
      if (operation === 'drive/graph-suggestions') return { id, result: { claims: rows } };
      if (operation === 'drive/graph-entities') return { id, result: { entities: [], canMerge: false } };
      return { id, result: {} };
    });
    return r.fulfill({ json: { answers } });
  });
  await page.route('**/api/files/*/graph/decisions', (r) => r.fulfill({ json: { changed: 1, claims: [], undoId: 'undo-' + ++decided } }));
  await page.route('**/api/files/*/graph/correct', (r) => {
    const group = r.request().postDataJSON().edit.groupId;
    undone.push(group);
    if (group === 'undo-1' && refuse) {
      refuse = false;
      return r.fulfill({ status: 409, json: { error: 'The source or facts changed. Refresh and review the evidence again.' } });
    }
    return r.fulfill({ json: {} });
  });

  await page.goto('/memory/review?by=entity');
  await page.getByRole('article', { name: 'Bright Tiles Ltd' }).getByRole('button', { name: 'Accept 2 ticked' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Accepted 2.' })).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Undo: The source or facts changed' })).toBeVisible();
  expect(undone).toEqual(['undo-2', 'undo-1']);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByRole('button', { name: 'Undo' })).toHaveCount(0);
  expect(undone).toEqual(['undo-2', 'undo-1', 'undo-1']);
});
