import { test, expect } from '@playwright/test';
import { signIn, filePage } from './support';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

test('Memory keeps evidence and matching names in their own spaces', async ({ page }, info) => {
  const sites = [
    { name: 'Home', slug: 'home', icon: 'home' },
    { name: 'Studio', slug: 'studio', icon: 'folder' },
  ];
  await page.clock.setFixedTime(new Date(2026, 5, 16, 12));
  let denied = false;
  let inserted = false;
  let checkedInserted = false;
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: sites }));
  await page.route('**/api/reads', (r) => {
    const home = r.request().headers()['x-site'] === 'home';
    const entity = { id: 'one', name: 'Robin Vale', type: 'Person', status: 'accepted' };
    if (
      r
        .request()
        .postDataJSON()
        .reads.some((read: { input?: { entityId?: string } }) => read.input?.entityId === 'inserted')
    )
      checkedInserted = true;
    const alias = { ...entity, id: 'other', name: 'R. Pine' };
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
    const otherClaim = {
      ...claim,
      subject: { kind: 'entity', entity: alias },
      object: { ...claim.object, value: 'editor@example.org', display: 'editor@example.org' },
    };
    const dismissed = { ...claim, id: 'r', status: 'rejected', decidedAt: '2025-03-19T15:00:00Z' };
    const answers = r
      .request()
      .postDataJSON()
      .reads.map(
        ({ operation, id, input }: { operation: string; id: string; input?: { entityId: string; facts?: string } }) =>
          home && denied
            ? { id, problem: { status: 403 } }
            : {
                id,
                result:
                  operation === 'drive/graph-entities' && input?.facts
                    ? {
                        entities: [],
                        canMerge: false,
                        groups: [claim, dismissed].map((c) => ({ documents: 1, claims: [c] })),
                      }
                    : operation === 'drive/graph-entities'
                      ? {
                          entities: [
                            entity,
                            org,
                            place,
                            ...(home
                              ? inserted
                                ? [{ ...entity, id: 'inserted', name: 'Another name' }, alias]
                                : [alias]
                              : Array.from({ length: 25 }, (_, i) => ({
                                  ...entity,
                                  id: 'person' + i,
                                  name: 'Alex Vale ' + i,
                                }))),
                          ].map((entity) => ({
                            entity,
                            documents: 1,
                          })),
                          canMerge: home,
                        }
                      : operation === 'drive/graph-entity' && input?.entityId === 'other'
                        ? { entity: alias, claims: [otherClaim], connections: [] }
                        : operation === 'drive/list-subtree-files'
                          ? { entries: [{ id: 'doc' }], next: null }
                          : {
                              entity,
                              claims:
                                operation === 'drive/file-graph'
                                  ? [claim, dismissed]
                                  : operation === 'drive/graph-suggestions'
                                    ? home
                                      ? [{ ...claim, status: 'suggested' }]
                                      : []
                                    : [claim],
                              connections: home ? [] : [{ entity: org, depth: 2 }],
                              canWrite: home,
                            },
              },
      );
    return r.fulfill({ json: { answers } });
  });
  for (const mode of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: mode });
    await page.goto('/v2/memory');
    const robin = page.getByRole('link', { name: 'Robin Vale' });
    await expect(robin).toHaveCount(2);
    if (process.env.V2_SHOTS)
      await page.screenshot({
        path: process.env.V2_SHOTS + '/' + info.project.name + '-' + mode + '-directory.png',
        animations: 'disabled',
        scale: 'css',
      });
    const search = page.getByRole('searchbox', { name: 'Search Memory' });
    await search.fill('Vale');
    await robin.last().focus();
    const position = await page.evaluate(() => scrollY);
    expect(position).toBeGreaterThan(0);
    await robin.last().press('Enter');
    await expect(page.getByRole('heading', { name: 'Robin Vale', level: 1 })).toBeVisible();
    await expect(page.getByRole('button', { name: 'People', pressed: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Review 1' })).toBeVisible();
    await expect(page.getByText('editor@example.org', { exact: true })).toBeVisible();
    await expect(page.locator('.evidence').getByRole('link', { name: 'Robin Vale' })).toHaveCount(0);
    await page.getByRole('button', { name: /Back to People/ }).click();
    await expect(search).toHaveValue('Vale');
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(position);
    await expect(robin.last()).toBeFocused();
    await robin.last().press('Enter');
    await expect(page.getByText('editor@example.org', { exact: true })).toBeVisible();
    await expect(page.getByText('robin@example.org', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Print order.pdf' }).first()).toHaveAttribute(
      'href',
      /space=studio&file=doc/,
    );
    await expect(page.getByText('Similar names in other spaces')).toBeVisible();
    await page.locator('.fact-value summary').first().click();
    await expect(page.getByText(/Applied 12 Mar · Recorded 16 Mar/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    if (process.env.V2_SHOTS)
      await page.screenshot({
        path: process.env.V2_SHOTS + '/' + info.project.name + '-' + mode + '.png',
        animations: 'disabled',
        scale: 'css',
        fullPage: info.project.name === 'desktop',
      });
  }
  await page.getByRole('button', { name: 'Check 1 more' }).click();
  await expect(page.getByRole('link', { name: 'R. Pine' })).toHaveAttribute('href', /space=home&id=other/);
  await expect(page.getByText('Home · Same email')).toBeVisible();
  inserted = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.getByRole('button', { name: 'Check 1 more' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'R. Pine' })).toBeVisible();
  expect(checkedInserted).toBe(false);
  await page.getByRole('button', { name: 'Facts', exact: true }).click();
  await page.locator('.fact-value summary').filter({ hasText: 'robin@example.org' }).first().click();
  await expect(page.getByRole('link', { name: 'Garden club.pdf' })).toBeVisible();
  await page.getByText('History (1)').first().click();
  await page.locator('.fact-history .fact-value summary').first().click();
  await expect(page.getByText(/Rejected 19 Mar 2025/).first()).toBeVisible();
  await page.getByRole('searchbox', { name: 'Search Memory' }).fill('editor');
  await expect(page.getByRole('link', { name: 'Garden club.pdf' })).toHaveCount(0);
  await page.locator('.fact-value summary').filter({ hasText: 'editor@example.org' }).first().click();
  await expect(page.getByRole('link', { name: 'Print order.pdf' }).first()).toBeVisible();
  denied = true;
  await page.getByRole('button', { name: 'Organizations' }).click();
  await expect(page.getByText(/Home · Directory · Access refused/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Linden Press' })).toHaveCount(1);
  await page.getByRole('button', { name: 'Places' }).click();
  await expect(page.getByRole('link', { name: 'Willow Park' })).toBeVisible();
});

test('Review compares readable sources, retries safely and merges only within the selected space', async ({ page }) => {
  const sites = [
    { name: 'Home', slug: 'home', icon: 'home' },
    { name: 'Studio', slug: 'studio', icon: 'folder' },
  ];
  const entity = { id: 'a', type: 'Organization', name: 'Willow Books', status: 'accepted' };
  const alias = { ...entity, id: 'b', name: 'Willow Books Ltd', status: 'suggested' };
  const address = (display: string) => ({ kind: 'value', valueKind: 'text', value: display, display });
  const proposal = {
    id: 'new',
    reviewToken: 'a'.repeat(64),
    subject: { kind: 'entity', entity },
    predicate: 'address',
    object: address('7 Tree Walk'),
    fileId: 'invoice',
    fileName: 'New invoice.pdf',
    versionId: 'v4',
    quote: 'Office at 7 Tree Walk',
    confidence: 0.91,
    validTime: '2026-04-04',
    ingestTime: '2026-04-12',
    status: 'suggested',
    replaces: ['Unverified raw value'],
  };
  const current = {
    ...proposal,
    id: 'old',
    object: address('4 Pine Road'),
    fileId: 'receipt',
    fileName: 'Receipt.pdf',
    versionId: 'v1',
    quote: 'Office at 4 Pine Road',
    status: 'accepted',
    replaces: [],
  };
  const phone = {
    ...proposal,
    id: 'phone',
    reviewToken: 'b'.repeat(64),
    predicate: 'telephone',
    object: address('555-0101'),
    quote: null,
    replaces: [],
  };
  let staleDecision = true;
  const keys: string[] = [];
  const mergeKeys: string[] = [];
  let writable = false,
    capped = false;
  let accepted = false,
    rejected = false,
    merged = false,
    attempts = 0;
  const open = () => [...(accepted ? [] : [proposal]), ...(rejected ? [] : [phone])];
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: sites }));
  await page.route('**/api/reads', (r) => {
    const home = r.request().headers()['x-site'] === 'home';
    const answers = r
      .request()
      .postDataJSON()
      .reads.map(({ operation, id }: { operation: string; id: string }) => {
        const claims = home ? open() : [phone];
        if (attempts === 2 && home && operation === 'drive/graph-suggestions') return { id, problem: { status: 503 } };
        if (capped && home && operation === 'drive/graph-suggestions')
          return {
            id,
            result: {
              claims: Array.from({ length: 100 }, (_, i) => ({ ...phone, id: String(i), object: address(String(i)) })),
            },
          };
        if (operation === 'drive/graph-entities')
          return {
            id,
            result: {
              entities: (home && !merged ? [entity, alias] : [entity]).map((entity) => ({ entity, documents: 1 })),
              canMerge: home,
            },
          };
        if (operation === 'drive/graph-entity')
          return {
            id,
            result: { entity, claims: accepted ? [{ ...proposal, status: 'accepted' }] : [current], connections: [] },
          };
        return { id, result: { claims, canWrite: home } };
      });
    return r.fulfill({ json: { answers } });
  });
  await page.route('**/api/files/invoice', (r) =>
    r.fulfill({ json: { file: { current_version_id: 'v4' }, canWrite: writable } }),
  );
  for (const record of [entity, alias]) {
    await page.route('**/api/graph/entities/' + record.id + '?*', (r) => r.fulfill({ json: { entity: record } }));
  }
  await page.route('**/api/files/invoice/graph', (r) => r.fulfill({ json: { claims: open(), canWrite: writable } }));
  await page.route('**/api/files/invoice/graph/decisions', (r) => {
    expect(r.request().headers()['x-site']).toBe('home');
    const body = r.request().postDataJSON();
    if (body.decision === 'accept') {
      expect(body.claimIds).toEqual(['new']);
      expect(body.expected).toEqual([proposal.reviewToken]);
      if (staleDecision) {
        staleDecision = false;
        return r.fulfill({
          status: 409,
          json: { error: 'The document or current facts changed. Review the evidence again.' },
        });
      }
      keys.push(r.request().headers()['idempotency-key']!);
      if (keys.length === 1) return r.fulfill({ status: 503, json: { error: 'Storage is busy' } });
      accepted = true;
    } else {
      expect(body).toEqual({ claimIds: ['phone'], decision: 'reject', expected: [phone.reviewToken] });
      rejected = true;
    }
    return r.fulfill({
      json: {
        changed: 1,
        claims: [
          ...open(),
          body.decision === 'accept' ? { ...proposal, status: 'accepted' } : { ...phone, status: 'rejected' },
        ],
      },
    });
  });
  await page.route('**/api/graph/entities/a/merge', (r) => {
    expect(r.request().headers()['x-site']).toBe('home');
    expect(r.request().postDataJSON()).toEqual({ mergeIds: ['b'], strictIds: true });
    if (++attempts === 1) return r.fulfill({ status: 409, json: { error: 'Conflicting identifiers' } });
    mergeKeys.push(r.request().headers()['idempotency-key']!);
    if (attempts === 2) return r.fulfill({ status: 503, json: { error: 'Merge busy' } });
    merged = true;
    return r.fulfill({ json: { entity, merged: 1, moved: 1, superseded: 0 } });
  });
  await page.goto('/v2/memory/review');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await expect(button('Review 3')).toBeVisible();
  await expect(page.getByText('Read only')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Receipt.pdf' })).toBeVisible();
  await expect(page.getByText('Unverified raw value')).toHaveCount(0);
  await expect(button('Accept')).toHaveCount(1);
  await expect(button('Replace current')).toBeDisabled();
  await expect(button('Reject').first()).toBeEnabled();
  proposal.replaces = ['4 Pine Road'];
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(button('Replace current')).toBeEnabled();
  await button('Replace current').press('ArrowDown');
  await expect(button('Accept').last()).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(button('Replace current')).toBeFocused();
  await button('Replace current').press('Enter');
  await expect(page.getByText(/now read only/)).toBeVisible();
  expect(keys).toHaveLength(0);
  writable = true;
  await button('Discard').click();
  await button('Replace current').press('Enter');
  await expect(page.getByText(/current facts changed/)).toBeVisible();
  await expect(button('Retry')).toHaveCount(0);
  await button('Discard').click();
  await button('Replace current').press('Enter');
  await expect(page.getByText(/Storage is busy/)).toBeVisible();
  await button('Retry').press('Enter');
  await expect(button('Review 2')).toBeVisible();
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  await button('Reject').press('Enter');
  await expect(button('Review 1')).toBeVisible();
  await button('Organizations').click();
  await page.getByRole('link', { name: 'Willow Books', exact: true }).first().click();
  await page.getByText('Merge a duplicate in Home').click();
  await button('Choose').press('Enter');
  await expect(page.getByRole('dialog', { name: 'Merge in Home' })).toBeVisible();
  await expect(page.getByRole('radio').first()).toBeChecked();
  await button('Merge permanently').press('Enter');
  await expect(page.getByText(/Conflicting identifiers/)).toBeVisible();
  await button('Discard').click();
  await button('Review merge').click();
  await button('Merge permanently').click();
  await expect(page.getByText(/Home · Review count/)).toBeVisible();
  await button('Retry').click();
  await expect.poll(() => mergeKeys.length).toBe(2);
  expect(mergeKeys[0]).toBeTruthy();
  expect(mergeKeys[1]).toBe(mergeKeys[0]);
  await expect(page.getByText('Merge a duplicate in Home')).toHaveCount(0);
  expect(merged).toBe(true);
  capped = true;
  await page.goto('/v2/memory');
  await expect(button('Review 101+')).toBeVisible();
});

test('Memory reads the disposable worker graph', async ({ page }) => {
  await signIn(page);
  await page.goto('/v2/memory');
  await expect(page.getByText('No matching people in the visible spaces.')).toBeVisible();
  await page.getByRole('button', { name: 'Facts', exact: true }).click();
  await expect(page.getByText(/No matching facts in Acceptance Drive/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  await expect(page.getByText(/No matching suggestions in Acceptance Drive/)).toBeVisible();
});

test('Review restores scroll and focuses the next suggestion when the original disappears', async ({ page }) => {
  const people = Array.from({ length: 15 }, (_, i) => ({
    id: String(i),
    type: 'Person',
    name: 'Member ' + i,
    status: 'accepted',
  }));
  let decided = false;
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'home', name: 'Home', icon: 'home' }] }));
  await page.route('**/api/reads', (r) => {
    const claims = people
      .filter((p) => !decided || p.id !== '7')
      .map((entity) => ({
        id: entity.id,
        fileId: 'doc',
        fileName: 'Directory.pdf',
        versionId: 'v1',
        subject: { kind: 'entity', entity },
        predicate: 'email',
        object: { kind: 'value', valueKind: 'email', display: entity.id + '@example.org' },
        status: 'suggested',
        validTime: null,
        ingestTime: '2026-03-16',
        confidence: 0.9,
        replaces: [],
      }));
    const answers = r
      .request()
      .postDataJSON()
      .reads.map(({ operation, id }: { operation: string; id: string }) => ({
        id,
        result:
          operation === 'drive/graph-entities'
            ? { entities: [], canMerge: false }
            : operation === 'drive/graph-entity'
              ? { entity: people[7], connections: [], claims: [] }
              : { claims, canWrite: true },
      }));
    return r.fulfill({ json: { answers } });
  });
  await page.goto('/v2/memory/review');
  const original = page.getByRole('link', { name: 'Member 7' });
  await original.focus();
  const position = await page.evaluate(() => scrollY);
  expect(position).toBeGreaterThan(0);
  await original.press('Enter');
  await expect(page.getByRole('heading', { name: 'Member 7' })).toBeVisible();
  decided = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.getByRole('button', { name: 'Review 14' })).toBeVisible();
  await expect(page.locator('article')).toHaveCount(14);
  await page.getByRole('button', { name: /Back to Review/ }).click();
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(position);
  await expect(page.getByRole('link', { name: 'Member 8' })).toBeFocused();
});

test('Memory groups repeated evidence by attribute', async ({ page }, info) => {
  const entity = { id: 'p', name: 'LEONA BROOKS', type: 'Person', status: 'accepted' };
  const sourceNames = [
    'Library registration',
    'Volunteer form',
    'Membership renewal',
    'Workshop application',
    'Visitor pass',
    'Garden roster',
  ];
  const fact = (predicate: string, value: string, i: number, status = 'accepted') => ({
    id: predicate + i,
    fileId: 'file' + i,
    fileName: sourceNames[i] + '.pdf',
    versionId: '01SYNTHETICVERSION0000000' + i,
    subject: { kind: 'entity', entity },
    predicate,
    object: { kind: 'value', value, display: value, valueKind: predicate === 'address' ? 'text' : predicate },
    status,
    validTime: '2026-02-1' + i,
    ingestTime: '2026-03-1' + i,
    decidedAt: status === 'suggested' ? null : '2026-03-2' + i,
    quote: 'Contact details on file for the spring programme.',
    confidence: 0.91,
    replaces: [],
  });
  const email = sourceNames.map((_, i) => fact('email', 'leona@example.org', i));
  const address = [fact('address', '42 Clover Lane', 0), fact('address', '42 Clover Lane', 2)];
  const alternate = fact('address', '9 Cedar Court', 3);
  const phone = { ...fact('telephone', '+12025550129', 4), validTime: null };
  const mention = {
    ...fact('mentions', '', 0),
    subject: { kind: 'document', fileId: 'file0', name: 'Library registration.pdf' },
    object: { kind: 'entity', entity },
  };
  const suggestion = fact('email', 'events@example.org', 1, 'suggested');
  suggestion.id = 'pending';
  const previous = fact('address', '7 River Lane', 1, 'superseded');
  const claims = [...email, ...address, alternate, phone, mention, suggestion, previous];
  let includeLocalities = true;
  const venues = ['Dawn Studio', 'Fern Hall', 'Willow School'];
  const localities = ['Monteclaro', 'Mistford', 'Brightwater'];
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'editor', user: { name: 'Avery Finch' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'library', name: 'Library', icon: 'folder' }] }));
  await page.route('**/api/reads', (r) => {
    const answers = r
      .request()
      .postDataJSON()
      .reads.map(
        ({
          operation,
          id,
          input,
        }: {
          operation: string;
          id: string;
          input: { afterFacts?: string; facts?: string };
        }) => ({
          id,
          result:
            operation === 'drive/graph-entities'
              ? {
                  entities: [
                    { entity, documents: 6 },
                    ...[...venues, ...(includeLocalities ? localities : [])].map((name, i) => ({
                      entity: { id: 'place' + i, name, type: 'Place', status: 'accepted' },
                      documents: i + 1,
                    })),
                  ],
                  canMerge: false,
                  ...(input.facts === 'entity' && !input.afterFacts ? { scanLimited: true, nextFacts: 'next' } : {}),
                  groups: (input.facts === 'document'
                    ? [[mention], [{ ...mention, id: 'dismissed', status: 'rejected' }]]
                    : !input.afterFacts
                      ? [email.slice(0, 3)]
                      : [email.slice(3), address, [alternate], [phone]]
                  ).map((rows) => ({ documents: rows.length, claims: rows.slice().reverse() })),
                }
              : operation === 'drive/graph-suggestions'
                ? { claims: [suggestion] }
                : {
                    entity,
                    claims,
                    connections: [],
                    appearances: [{ ...mention, status: 'suggested', fileId: 'extra', fileName: 'Gazette.pdf' }],
                  },
        }),
      );
    return r.fulfill({ json: { answers } });
  });
  const capture = async (name: string) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    if (process.env.MEMORY_SHOTS)
      await page.screenshot({
        path: process.env.MEMORY_SHOTS + '/' + info.project.name + '-' + name + '.png',
        scale: 'css',
        animations: 'disabled',
        fullPage: name === 'profile',
      });
  };
  await page.goto('/v2/memory/facts');
  const value = page.locator('.fact-value summary').filter({ hasText: 'leona@example.org' });
  await expect(value).toHaveCount(1);
  await expect(value).toContainText('3 documents');
  await expect(page.getByText(/Partial results/)).toBeVisible();
  await page.getByRole('button', { name: 'Search more in Library' }).click();
  await expect(value).toContainText('6 documents');
  await expect(value).toContainText('15 Feb');
  await expect(page.locator('.fact-value summary').filter({ hasText: '+12025550129' })).toContainText(
    'Document date unknown',
  );
  await expect(page.getByText(/Partial results/)).toHaveCount(0);
  await expect(page.getByText('Conflicting values')).toBeVisible();
  await expect(page.getByText('Mentions', { exact: true })).toHaveCount(0);
  await capture('facts');
  await value.press('Enter');
  await expect(page.locator('.proof')).toHaveCount(6);
  await expect(page.getByText(/Version 01SYNTHETIC/).first()).toBeHidden();
  await page.getByText('Source details').first().click();
  await expect(page.getByText(/Version 01SYNTHETIC/).first()).toBeVisible();
  await value.press('Enter');
  const filter = page.getByLabel('Document facts only');
  await filter.check();
  await expect(page.getByText('Mentions', { exact: true }).first()).toBeVisible();
  await expect(value).toHaveCount(0);
  await page.getByText('History (1)').click();
  await page.locator('.fact-history .fact-value summary').click();
  await expect(page.locator('.fact-history .proof')).toBeVisible();
  await expect(page.locator('.fact-history a[data-entity]')).toHaveCount(0);
  await page.locator('.fact-value summary').first().press('Enter');
  const profile = page.getByRole('link', { name: 'Leona Brooks' });
  await expect(profile).toHaveAttribute('href', '/v2/memory/entity?space=library&id=p');
  await profile.click();
  await expect(page.getByRole('heading', { name: 'Leona Brooks' })).toBeVisible();
  await expect(page.getByText('events@example.org')).toBeVisible();
  await capture('profile');
  await page.getByText('Mentions and relationships (1)').click();
  await page.locator('.memory > section .fact-history .fact-value summary').click();
  await expect(page.locator('.memory > section .fact-history .proof')).toBeVisible();
  await expect(profile).toHaveCount(0);
  await expect(page.getByText('7 River Lane')).toBeHidden();
  await page.locator('.memory > .fact-history > summary').click();
  await expect(page.getByText('7 River Lane')).toBeVisible();
  await page.getByText('Original name').click();
  await expect(page.getByText(entity.name, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Show all 7 documents' }).click();
  await expect(page.locator('.memory > section .row a')).toHaveCount(7);
  await expect(page.getByRole('link', { name: 'Gazette.pdf' })).toBeVisible();
  await page.goto('/v2/memory/places');
  await expect(page.getByRole('link', { name: 'Monteclaro' })).toBeVisible();
  await capture('places-before');
  includeLocalities = false;
  await page.reload();
  await expect(page.getByRole('link', { name: 'Fern Hall' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Monteclaro' })).toHaveCount(0);
  await capture('places-after');
});

test('Review counts one statement and decides only its writable sources', async ({ page }) => {
  const entity = { id: 'p', type: 'Person', name: 'Jun Field', status: 'suggested' };
  const rows = ['first', 'second', 'third'].map((id) => ({
    id,
    fileId: id,
    fileName: id + '.pdf',
    versionId: 'v1',
    reviewToken: 'token-' + id,
    canWrite: id !== 'third',
    subject: { kind: 'entity', entity },
    predicate: 'email',
    object: { kind: 'value', valueKind: 'email', value: 'jun@example.org', display: 'jun@example.org' },
    status: 'suggested',
    validTime: null,
    ingestTime: '2026-03-16',
    confidence: 0.92,
    replaces: [],
  }));
  const mention = {
    ...rows[0],
    id: 'legacy',
    subject: { kind: 'document', fileId: 'first', name: 'first.pdf' },
    predicate: 'mentions',
    object: { kind: 'entity', entity },
    confidence: 1,
  };
  let saved = false;
  let inbox = true;
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'editor', user: { name: 'Editor' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'home', name: 'Home', icon: 'home' }] }));
  await page.route('**/api/reads', (r) => {
    const answers = r
      .request()
      .postDataJSON()
      .reads.map(({ operation, id }: { operation: string; id: string }) => ({
        id,
        result:
          operation === 'drive/graph-entities'
            ? { entities: [], canMerge: false }
            : operation === 'drive/graph-suggestions' || operation === 'drive/file-graph'
              ? {
                  claims: [mention, ...(saved ? [{ ...rows[2], canWrite: inbox }] : [rows[2], rows[0], rows[1]])],
                  canWrite: inbox || !saved,
                }
              : { tasks: [], me: 'editor', events: [], settings: {}, steps: [], canWrite: true },
      }));
    return r.fulfill({ json: { answers } });
  });
  await page.route('**/api/files/first/graph/decisions', (r) => {
    expect(r.request().postDataJSON()).toMatchObject({
      claimIds: ['first', 'second'],
      sourceFiles: ['first', 'second'],
      expected: ['token-first', 'token-second'],
      decision: 'accept',
    });
    saved = true;
    return r.fulfill({ json: { changed: 2, claims: rows.slice(0, 2).map((c) => ({ ...c, status: 'accepted' })) } });
  });
  await page.route('**/api/flow-deliveries*', (r) => r.fulfill({ json: { deliveries: [] } }));
  for (const path of ['/v2/inbox', '/v2']) {
    await page.goto(path);
    const decisions = page.getByRole('region', { name: 'Decisions' });
    await expect(decisions.getByRole('button', { name: 'Accept', exact: true })).toHaveCount(1);
    await expect(decisions.getByRole('link', { name: 'second.pdf' })).toBeVisible();
    await expect(decisions.getByText(/mentions/)).toHaveCount(0);
    if (inbox) {
      await decisions.getByRole('button', { name: 'Accept', exact: true }).click();
      await expect(decisions.getByRole('link', { name: 'second.pdf' })).toHaveCount(0);
      await expect(decisions.getByRole('button', { name: 'Accept', exact: true })).toBeEnabled();
      inbox = false;
      saved = false;
    }
  }
  await page.goto('/v2/memory/review');
  await expect(page.getByRole('button', { name: 'Review 1' })).toBeVisible();
  for (const row of rows) await expect(page.getByRole('link', { name: row.fileName })).toBeVisible();
  await expect(page.getByText('Applies to 2 writable documents only.')).toBeVisible();
  await page.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(page.getByRole('link', { name: 'first.pdf' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'third.pdf' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Accept', exact: true })).toHaveCount(0);
});

test('Document readings show evidence for the displayed version and stay out of Review', async ({ page }) => {
  const readings = [
    { id: 'a', versionId: 'v1', predicate: 'identifier', value: 'INV-52', quote: 'Invoice INV-52' },
    { id: 'b', versionId: 'v1', predicate: 'dateIssued', value: '2026-03-01', quote: 'Issued March 1' },
    { id: 'c', versionId: 'v1', predicate: 'totalPaymentDue', value: '25.00 EUR', quote: 'Balance EUR 25' },
    { id: 'd', versionId: 'v1', predicate: 'paymentDueDate', value: '2026-03-31', quote: null },
  ];
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'editor', user: { name: 'Editor' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'home', name: 'Home', icon: 'home' }] }));
  await page.route('**/api/reads', (r) => {
    const results: Record<string, unknown> = {
      'drive/get-folder': { id: 'root', name: 'Home', path: '' },
      'drive/get-source': { source: null },
      'drive/get-file': {
        file: { id: 'paper', folder_id: 'root', name: 'Statement.pdf', updated_at: '2026-03-16T09:00:00Z' },
        canWrite: false,
        version: { id: 'v1', mime: 'application/pdf', source: 'external' },
      },
      'drive/file-details': { labels: [], description: '', canWrite: false },
      'drive/file-tasks': { tasks: [] },
      'drive/file-graph': {
        claims: [],
        readings: [...readings, { ...readings[0], id: 'old', versionId: 'v0', value: 'OLD-42' }],
      },
      'drive/graph-suggestions': {
        claims: readings.map((item) => ({
          ...item,
          status: 'suggested',
          subject: { kind: 'document', fileId: 'paper' },
          object: { kind: 'value', value: item.value },
        })),
      },
    };
    return r.fulfill({
      json: {
        answers: r
          .request()
          .postDataJSON()
          .reads.map(({ id, operation }: { id: string; operation: string }) => ({
            id,
            result: results[operation] ?? [],
          })),
      },
    });
  });
  await page.goto('/v2/documents?space=home&file=paper');
  const section = page.getByRole('region', { name: 'Read from document' });
  await expect(section).toContainText('Not confirmed by a person');
  for (const item of readings) {
    await expect(section).toContainText(item.value);
    await expect(section).toContainText(item.quote ?? 'No quote available');
  }
  await expect(section).not.toContainText('OLD-42');
  expect(await section.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(section.getByRole('button')).toHaveCount(0);
  await page.goto('/v2/memory/review');
  await expect(page.getByText(/No matching suggestions in Home/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Review', exact: true })).toBeVisible();
});

test('An older proposal can be kept as history without replacing the current value', async ({ page }, info) => {
  await page.clock.setFixedTime(new Date('2026-09-10T12:00:00Z'));
  const entity = { id: 'elm', name: 'Elm & Reed Studio', type: 'Organization', status: 'accepted' };
  const address = (value: string) => ({ kind: 'value', valueKind: 'text', value, display: value });
  const proposal = {
    id: 'old',
    fileId: 'lease',
    fileName: 'Studio lease.pdf',
    versionId: 'v1',
    status: 'suggested',
    predicate: 'address',
    subject: { kind: 'entity', entity },
    object: address('18 Willow Lane, Bristol'),
    quote: 'Registered office: 18 Willow Lane, Bristol.',
    validTime: '2023-02-12',
    ingestTime: '2026-09-09',
    confidence: 0.97,
    reviewToken: 'a'.repeat(64),
    currentValidTime: '2025-08-20',
    currentDocuments: 3,
    replaces: ['6 Orchard Road, Bristol'],
  };
  const current = ['2024-01-01', '2025-08-20', '2025-06-02'].map((validTime, i) => ({
    ...proposal,
    fileId: 'current' + i,
    id: 'current' + i,
    fileName: ['Office move.pdf', 'Renewal.pdf', 'Receipt.pdf'][i],
    validTime,
    object: address('6 Orchard Road, Bristol'),
    quote: 'Office at 6 Orchard Road',
    status: 'accepted',
    replaces: [],
  }));
  let saved = false;
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'editor', user: { name: 'Editor' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'home', name: 'Studio', icon: 'home' }] }));
  const graph = () => ({
    claims: [{ ...proposal, ...(saved ? { status: 'superseded', decidedBy: 'earlier:editor' } : {}) }],
    canWrite: true,
  });
  await page.route('**/api/reads', (r) =>
    r.fulfill({
      json: {
        answers: r
          .request()
          .postDataJSON()
          .reads.map(({ operation, id }: { operation: string; id: string }) => ({
            id,
            result: operation === 'drive/graph-entity' ? { entity, claims: current, connections: [] } : graph(),
          })),
      },
    }),
  );
  await page.route('**/api/files/lease', (r) =>
    r.fulfill({ json: { file: { current_version_id: 'v1' }, canWrite: true } }),
  );
  await page.route('**/api/files/lease/graph', (r) => r.fulfill({ json: graph() }));
  await page.route('**/api/files/lease/graph/decisions', (r) => {
    expect(r.request().postDataJSON()).toEqual({
      claimIds: ['old'],
      expected: [proposal.reviewToken],
      decision: 'earlier',
    });
    saved = true;
    return r.fulfill({ json: { ...graph(), changed: 1 } });
  });
  await page.goto('/v2/memory/review');
  const card = page.locator('.memory article');
  const earlier = card.getByRole('button', { name: 'Was true earlier' });
  await expect(earlier).toBeEnabled();
  await expect(card.locator('wa-button[variant=brand]')).toHaveText('Was true earlier');
  await expect(card.getByRole('button', { name: 'Replace current' })).toBeEnabled();
  await expect(card.getByText('6 Orchard Road, Bristol', { exact: true })).toHaveCount(1);
  await expect(card).toContainText('20 Aug 2025');
  await expect(card).toContainText('12 Feb 2023');
  await expect(card.getByText('3 documents')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (process.env.EARLIER_SHOTS) {
    await page.evaluate(() => document.fonts.ready);
    await card.screenshot({
      path: process.env.EARLIER_SHOTS + '/' + info.project.name + '.png',
      scale: 'css',
      animations: 'disabled',
    });
  }
  await card.getByText('3 documents').click();
  for (const item of current) await expect(card.getByRole('link', { name: item.fileName! })).toBeVisible();
  await earlier.press('Enter');
  await expect(page.getByText(/No matching suggestions in Studio/)).toBeVisible();
  expect(saved).toBe(true);
});

test('add a fact from a document and keep the draft after refusal', async ({ page }, info) => {
  await signIn(page);
  const name = 'Studio-note-' + info.project.name + '.txt';
  const uploaded = await page.request.post('/api/folders/root/content?create=only&name=' + name, {
    data: 'Ena Brook works at Reed Lab. 3 January 2024.',
    headers: { 'content-type': 'text/plain' },
  });
  expect(uploaded.ok()).toBeTruthy();
  const file = await uploaded.json();
  expect(file.name).toBe(name);
  try {
    await page.goto('/v2/documents');
    await page.locator('.places').getByText('Acceptance Drive').click();
    await filePage(page.getByRole('link', { name: new RegExp(name) }));
    const panel = page.getByRole('region', { name: 'Connected' });
    const more = (name: string) => panel.getByRole('button', { name: 'More about ' + name });
    await panel.getByText('Add a fact', { exact: true }).click();
    await panel.getByLabel('About').selectOption('+Person');
    await panel.getByLabel('Person name').fill('Ena Brook');
    await panel.getByLabel('Relation').selectOption('worksFor');
    await panel.getByLabel('Related to').selectOption('+Organization');
    await panel.getByLabel('Organization name').fill('Reed Lab');
    await panel.getByLabel('Document date').fill('2024-01-03');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (process.env.CORRECTION_SHOTS)
      await panel.screenshot({ path: process.env.CORRECTION_SHOTS + '/add-' + info.project.name + '.png' });
    await page.route(
      '**/api/files/*/graph/correct',
      (r) => r.fulfill({ status: 503, json: { detail: 'Storage busy' } }),
      { times: 1 },
    );
    await panel.getByText('Add fact', { exact: true }).click();
    await expect(panel.getByRole('alert')).toContainText('Storage busy');
    await expect(panel.getByLabel('Organization name')).toHaveValue('Reed Lab');
    await panel.getByText('Add fact', { exact: true }).click();
    await expect(panel.locator('.connection')).toContainText('Ena Brook works forReed LabAdded by a person');
    await page.reload();
    await expect(panel.locator('.connection')).toContainText('Ena Brook works forReed LabAdded by a person');
    if (process.env.CORRECTION_SHOTS)
      await panel.screenshot({ path: process.env.CORRECTION_SHOTS + '/document-' + info.project.name + '.png' });
    const shot = async (target: typeof panel, stage: string) => {
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (process.env.CORRECTION_SHOTS)
        await target.screenshot({
          path: process.env.CORRECTION_SHOTS + '/' + stage + '-' + info.project.name + '.png',
        });
    };
    const click = (text: string) => page.getByText(text, { exact: true }).filter({ visible: true }).click();
    await more('Reed Lab').click();
    await expect(panel.getByText(/3 Jan 2024.*Version 01/)).toBeVisible();
    await shot(panel, 'source');
    await click('Change');
    await panel.getByLabel('Relation').selectOption('email');
    await panel.getByLabel('Value').fill('ena@example.org');
    await shot(panel, 'change');
    await click('Save change');
    await expect(panel.locator('.connection').first()).toContainText('Ena Brook has emailena@example.org');
    await click('Undo');
    await expect(panel.locator('.connection').first()).toContainText('Ena Brook works forReed Lab');
    await more('Reed Lab').click();
    await click('Remove');
    await shot(panel, 'remove');
    await click('The document does not say this');
    await expect(panel.getByText(/Source removed/)).toBeVisible();
    await click('Undo');
    await expect(panel.locator('.connection').first()).toContainText('Ena Brook works forReed Lab');
    await more('Reed Lab').click();
    await expect(panel.getByText('Change', { exact: true })).toBeVisible();
    const updated = await page.request.post('/api/folders/root/content?name=' + name, {
      data: 'Ena Brook works at Reed Lab. 3 January 2024. Contact ena@example.org.',
      headers: { 'content-type': 'text/plain' },
    });
    expect(updated.ok()).toBeTruthy();
    const head = await updated.json();
    expect(head.current_version_id).not.toBe(file.current_version_id);
    await page.goto('/v2/memory');
    await page.getByRole('link', { name: 'Ena Brook' }).click();
    const memory = page.locator('.memory');
    await memory.locator('summary').filter({ hasText: 'Reed Lab' }).click();
    await expect(memory.getByText('Change', { exact: true })).toBeVisible();
    await shot(memory, 'person');
    await click('Add a fact');
    await memory.getByLabel('Relation').selectOption('email');
    await memory.getByLabel('Value').fill('ena@example.org');
    const sent = page.waitForRequest('**/api/files/*/graph/correct');
    await click('Add fact');
    expect((await sent).postDataJSON().edit.versionId).toBe(head.current_version_id);
    await expect(memory.getByText('ena@example.org', { exact: true })).toBeVisible();
    await click('Undo');
    await expect(memory.getByText('ena@example.org', { exact: true })).toHaveCount(0);
    await click('Remove');
    await click('This is not true');
    await expect(memory.getByText(/Statement rejected/)).toBeVisible();
    await click('Undo');
    await expect(memory.locator('h1')).toHaveText('Ena Brook');
    await click('Remove from Memory');
    await expect(memory.getByText(/Documents stay untouched/)).toBeVisible();
    await shot(memory, 'entity');
    await click('Remove from Memory');
    await expect(memory.getByText(/Removed from Memory/)).toBeVisible();
    await expect(memory.locator('h1')).toHaveCount(0);
    await expect(memory.getByText(/Access refused/)).toHaveCount(0);
    await shot(memory, 'undo');
    await click('Undo');
    await expect(memory.locator('h1')).toHaveText('Ena Brook');
    await page.getByRole('button', { name: 'Facts', exact: true }).click();
    await memory.locator('summary').filter({ hasText: 'Reed Lab' }).click();
    await click('Remove');
    await click('The document does not say this');
    await expect(memory.getByText(/Source removed/)).toBeVisible();
    await click('Undo');
    await expect(memory.locator('.fact-value strong').filter({ hasText: 'Reed Lab' })).toBeVisible();
  } finally {
    // Both Chromium projects share one disposable worker and expect an empty directory.
    expect((await page.request.delete('/api/files/' + encodeURIComponent(file.id))).ok()).toBeTruthy();
  }
});

test('Address spellings keep selected evidence and a typed label', async ({ page }, info) => {
  const entity = { id: 'p', type: 'Person', name: 'Alba Fern', status: 'accepted' };
  const values = ['Calle del Álbar 18, 12345 Monteclaro', 'CL Albar 18 12345 Monteclaro', 'C/ Albar 18'];
  const preferred = 'Calle Álbar 18, 12345 Monteclaro';
  let saved = false;
  let split = false;
  let extra = false;
  const claims = () =>
    (extra ? [...values.slice(0, 1), 'Birch Row 18 12345', 'Beech Row 18 12345'] : values).map((value, i) => {
      const linked = saved && !split && (extra ? i === 0 : i < 2);
      return {
        id: 'row' + i,
        fileId: 'file' + i,
        fileName: ['Library card.pdf', 'Garden club.pdf', 'Workshop.pdf'][i],
        versionId: 'v1',
        subject: { kind: 'entity', entity },
        predicate: 'address',
        object: { kind: 'value', valueKind: 'text', value, display: value },
        status: extra || (saved && i < 2) ? 'accepted' : 'suggested',
        validTime: '2025-02-1' + i,
        ingestTime: '2026-03-1' + i,
        addressGroup: {
          preferred: linked ? preferred : value,
          spellings: linked ? values.slice(0, 2) : [value],
          revision: linked ? 'linked' : 'r' + i,
          canManage: true,
        },
        canWrite: true,
        reviewToken: 'review' + i,
        editToken: 'edit' + i,
        replaces: !extra && saved && i === 2 ? values.slice(0, 2) : [],
        quote: 'Address on file: ' + value,
      };
    });
  const capture = async (name: string) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    if (process.env.MEMORY_SHOTS)
      await page.screenshot({
        path: process.env.MEMORY_SHOTS + '/' + info.project.name + '-' + name + '.png',
        scale: 'css',
        animations: 'disabled',
        fullPage: true,
      });
  };
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'editor', user: { name: 'Avery Finch' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'library', name: 'Library', icon: 'folder' }] }));
  await page.route('**/api/reads', (r) =>
    r.fulfill({
      json: {
        answers: r
          .request()
          .postDataJSON()
          .reads.map(({ operation, input, id }: { operation: string; input: { fileId: string }; id: string }) => ({
            id,
            result:
              operation === 'drive/graph-entities'
                ? { entities: [{ entity, documents: 3 }], canMerge: true,
                    groups: saved && !split ? [{ claims: claims().slice(0, 2), documents: 2 }] : [] }
                : operation === 'drive/graph-entity'
                  ? { entity, claims: claims(), appearances: [], connections: [] }
                  : {
                      canWrite: true,
                      claims: claims().filter((c) =>
                        operation === 'drive/graph-suggestions' ? c.status === 'suggested' : c.fileId === input.fileId,
                      ),
                    },
          })),
      },
    }),
  );
  await page.route('**/api/graph/addresses', (r) => {
    const { edit } = r.request().postDataJSON();
    if (edit.action === 'unlink') {
      expect(edit.revision).toBe('linked');
      split = true;
      return r.fulfill({ json: { revision: 'split', changeId: 'unlink' } });
    }
    expect(edit.action).toBe('link');
    expect(edit.preferred).toBe(preferred);
    expect(edit.sources.map((s: { id: string }) => s.id).sort()).toEqual(['row0', 'row1']);
    if (split) {
      expect(edit.sources).toContainEqual({ id: 'row1', expected: 'review1', revision: 'r1' });
      split = false;
    }
    saved = true;
    return r.fulfill({ json: { revision: 'linked', changeId: 'group' } });
  });
  await page.goto('/v2/memory/review');
  await page.getByRole('button', { name: 'Review spellings' }).click();
  await page.getByRole('checkbox', { name: values[2] }).uncheck();
  await page.getByLabel('Preferred spelling').fill(preferred);
  await page.getByLabel('Preferred spelling').blur();
  await page.evaluate(() => window.scrollTo(0, 0));
  await capture('question');
  await page.getByRole('button', { name: 'Confirm same address' }).click();
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeVisible();
  await page.goto('/v2/memory/entity?space=library&id=p');
  const current = page.locator('.fact-value summary').filter({ hasText: preferred });
  await expect(current).toContainText('2 documents');
  await current.click();
  await expect(page.getByText('As written · ' + values[1])).toBeVisible();
  await capture('accepted');
  await page.getByRole('button', { name: 'Manage spellings' }).click();
  await expect(page.getByRole('button', { name: 'Unlink' })).toHaveCount(2);
  await capture('spellings');
  await page.getByRole('button', { name: 'Unlink', exact: true }).last().click();
  await page.getByRole('button', { name: 'Dismiss' }).click();
  await expect(page.getByText('Conflicting values')).toBeVisible();
  await page.goto('/v2/memory/review');
  await expect(page.getByRole('button', { name: 'Replace current' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Same address', exact: true })).toHaveCount(0);
  await page.goto('/v2/memory/entity?space=library&id=p');
  await page.getByRole('button', { name: 'Link spellings' }).click();
  await page.getByLabel('Preferred spelling').fill(preferred);
  await page.getByLabel('Preferred spelling').blur();
  await page.evaluate(() => window.scrollTo(0, 0));
  await capture('relink');
  await page.getByRole('button', { name: 'Confirm same address' }).click();
  await expect(current).toContainText('2 documents');
  await current.click();
  await page.locator('.proof').filter({ hasText: 'Garden club.pdf' }).getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(page.getByText('Reject only “' + values[1] + '”', { exact: false })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(page.getByText(/Other accepted spellings keep/)).toBeVisible();
  await capture('reject-spelling');
  await page.goto('/v2/memory/facts');
  await page.getByRole('searchbox', { name: 'Search Memory' }).fill(preferred);
  await expect(current).toContainText('2 documents');
  await page.goto('/v2/memory/review');
  await expect(page.getByRole('button', { name: 'Same address', exact: true })).toBeVisible();

  // Only one of the linked spellings belongs to this person. Leave that group out.
  extra = true;
  await page.goto('/v2/memory/entity?space=library&id=p');
  await current.click();
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(page.getByText(/Reject only/)).toBeVisible();
  await expect(page.getByText(/Other accepted spellings keep/)).toHaveCount(0);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Link spellings' }).click();
  const field = page.getByLabel('Preferred spelling');
  const confirm = page.getByRole('button', { name: 'Confirm same address' });
  const a = page.getByRole('checkbox', { name: values[0] });
  const b = page.getByRole('checkbox', { name: /Birch Row/ });
  const c = page.getByRole('checkbox', { name: /Beech Row/ });
  await expect(field).toHaveValue('');
  await expect(confirm).toBeDisabled();
  await a.check();
  await expect(field).toHaveValue(preferred);
  await a.uncheck();
  await b.check();
  await expect(field).toHaveValue('Birch Row 18 12345');
  await c.check();
  await expect(confirm).toBeEnabled();
  for (const label of [preferred, values[1]!]) {
    await field.fill(label);
    await expect(confirm).toBeDisabled();
    await a.check();
    await expect(confirm).toBeEnabled();
    await a.uncheck();
    await expect(field).toHaveValue(label);
    await expect(confirm).toBeDisabled();
  }
  await field.fill('Beech Lane 18 12345');
  await expect(confirm).toBeEnabled();
});

test('Review compares a proposed title only with titles at the same employer', async ({ page }) => {
  const entity = { id: 'p', type: 'Person', name: 'Alba Fern', status: 'accepted' };
  const employer = { id: 'o', type: 'Organization', name: 'Fern Studio', status: 'accepted' };
  const title = (value: string) => ({
    id: value,
    fileId: value,
    fileName: value + '.pdf',
    versionId: 'v1',
    subject: { kind: 'entity', entity },
    predicate: 'jobTitle',
    object: { kind: 'value', valueKind: 'text', value, display: value },
    status: 'accepted',
    validTime: '2025-01-01',
    ingestTime: '2026-03-01',
    replaces: [],
  });
  const proposed = {
    ...title('Director'),
    status: 'suggested',
    validTime: '2026-01-01',
    currentValidTime: '2025-01-01',
    currentDocuments: 1,
    replaces: ['Designer'],
    canWrite: true,
    reviewToken: 'a'.repeat(64),
  };
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'editor', user: { name: 'Avery Finch' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'home', name: 'Studio', icon: 'folder' }] }));
  await page.route('**/api/reads', (r) =>
    r.fulfill({
      json: {
        answers: r
          .request()
          .postDataJSON()
          .reads.map(({ operation, id }: { operation: string; id: string }) => ({
            id,
            result:
              operation === 'drive/graph-entity'
                ? { entity, claims: [title('Designer'), { ...title('Curator'), employer }], connections: [] }
                : { canWrite: true, claims: [proposed] },
          })),
      },
    }),
  );
  await page.goto('/v2/memory/review');
  const card = page.locator('.memory article');
  await expect(card.getByRole('button', { name: 'Replace current' })).toBeEnabled();
  await expect(card.getByRole('button', { name: 'Was true earlier' })).toBeEnabled();
  await expect(card).toContainText('Designer');
  await expect(card).not.toContainText('Curator');
});

test('Assigning a promotion requires explicit replacement of the reviewed title', async ({ page }, info) => {
  const entity = { id: 'p', type: 'Person', name: 'Alba Fern', status: 'accepted' };
  const employer = { id: 'o', type: 'Organization', name: 'Fern Studio', status: 'accepted' };
  const title = (value: string, date: string) => ({
    id: value,
    fileId: value,
    fileName: value + '.pdf',
    versionId: 'v1',
    subject: { kind: 'entity', entity },
    predicate: 'jobTitle',
    object: { kind: 'value', valueKind: 'text', value, display: value },
    status: 'accepted',
    validTime: date,
    ingestTime: '2026-03-01',
    editToken: value + '-token',
    replaces: [],
  });
  const old = { ...title('Curator', '2023-01-01'), employer };
  const next = title('Director', '2025-01-01');
  const job = { ...next, id: 'link', predicate: 'worksFor', object: { kind: 'entity', entity: employer } };
  let saved = false;
  let unavailable = true;
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'editor', user: { name: 'Avery Finch' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'home', name: 'Studio', icon: 'home' }] }));
  await page.route('**/api/reads', (r) =>
    r.fulfill({
      json: {
        answers: r
          .request()
          .postDataJSON()
          .reads.map(({ operation, id }: { operation: string; id: string }) => ({
            id,
            result:
              operation === 'drive/graph-entities'
                ? { entities: [{ entity, documents: 2 }], groups: [next,old].map(c => ({ claims: [c], documents: 1 })) }
                : operation === 'drive/graph-entity'
                  ? {
                      entity,
                      claims: saved ? [{ ...next, employer }, { ...old, status: 'superseded' }, job] : unavailable ? [next, job] : [old, next, job],
                      connections: [],
                      appearances: [],
                    }
                  : { canWrite: true, claims: operation === 'drive/file-graph' ? [job, next] : [] },
          })),
      },
    }),
  );
  await page.route('**/api/files/Director/graph/correct', (r) => {
    if (unavailable) {
      return r.fulfill({ status: 409, json: {
        detail: 'A competing title has evidence you cannot read or that is no longer available. This assignment cannot be saved.',
      } });
    }
    if (r.request().postDataJSON().edit.action === 'undo') {
      expect(r.request().postDataJSON().edit.groupId).toBe('promotion');
      saved = false;
      return r.fulfill({ json: {} });
    }
    expect(r.request().postDataJSON().edit).toMatchObject({
      action: 'employer',
      claimId: 'Director',
      evidence: 'link',
      replaceTitles: [{ id: 'Curator', expected: 'Curator-token' }],
    });
    saved = true;
    return r.fulfill({ json: { undoId: 'promotion' } });
  });
  await page.goto('/v2/memory/entity?space=home&id=p');
  await page.locator('.fact-value summary').filter({ hasText: 'Director' }).click();
  await page.getByLabel('Employer').selectOption('link');
  await page.getByRole('button', { name: 'Save employer' }).click();
  await expect(page.getByRole('alert')).toContainText('A competing title has evidence you cannot read');
  await expect(page.getByText(/Curator/)).toHaveCount(0);
  if (process.env.MEMORY_SHOTS)
    await page.screenshot({
      path: process.env.MEMORY_SHOTS + '/' + info.project.name + '-unavailable.png',
      scale: 'css', animations: 'disabled', fullPage: true,
    });
  unavailable = false;
  // A partial Facts page must still check the complete profile before replacing a title.
  await page.goto('/v2/memory/facts');
  const search = page.getByRole('searchbox', {name:'Search Memory'});
  await search.fill('Fern Studio');
  await expect(page.getByText('Curator · Fern Studio')).toBeVisible();
  await expect(page.getByText('Director', {exact:true})).toHaveCount(0);
  await search.fill('Director');
  await page.locator('.fact-value summary').filter({ hasText: 'Director' }).click();
  await page.getByLabel('Employer').selectOption('link');
  await expect(page.getByRole('button', { name: 'Replace current title' })).toBeEnabled();
  await page.goto('/v2/memory/entity?space=home&id=p');
  await page.locator('.fact-value summary').filter({ hasText: 'Director' }).click();
  await page.getByLabel('Employer').selectOption('link');
  await expect(page.getByText('Replacing the current title', { exact: false })).toBeVisible();
  expect(saved).toBe(false);
  await expect(page.locator('.proof').getByRole('link', { name: 'Curator.pdf' })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  if (process.env.MEMORY_SHOTS)
    await page.screenshot({
      path: process.env.MEMORY_SHOTS + '/' + info.project.name + '-promotion.png',
      scale: 'css',
      animations: 'disabled',
      fullPage: true,
    });
  await page.getByRole('button', { name: 'Replace current title' }).click();
  await expect(page.getByText('Director · Fern Studio')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Verified facts' })).toHaveCount(1);
  if (process.env.MEMORY_SHOTS)
    await page.screenshot({
      path: process.env.MEMORY_SHOTS + '/' + info.project.name + '-assigned.png',
      scale: 'css',
      animations: 'disabled',
      fullPage: true,
    });
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Verified facts' })).toHaveCount(1);
  await expect(page.getByText('Curator · Fern Studio')).toBeVisible();
  await expect(page.getByText('Director · Fern Studio')).toHaveCount(0);
  const proof = page.locator('.proof').filter({ hasText: 'Director.pdf' });
  await proof.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(proof).toContainText('Reject only unassigned copies of this title');
  await page.locator('.fact-value summary').filter({ hasText: 'Curator' }).click();
  const prior = page.locator('.proof').filter({ hasText: 'Curator.pdf' });
  await prior.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(prior).toContainText('Reject this title only at Fern Studio');
});

test('Identifier moves list editable evidence and undo the whole selection', async ({ page }, info) => {
  const entity = { id: 'p', type: 'Person', name: 'Remy Finch', status: 'accepted' };
  const holder = { ...entity, id: 'q', name: 'Wren Finch' };
  let moved = false;
  let masked = false;
  const claims = () =>
    ['Club roster', 'Library form', 'Studio application', 'Workshop registration']
      .map((fileName, i) => ({
        id: 'claim' + i,
        fileId: 'file' + i,
        fileName,
        versionId: 'draft',
        subject: { kind: 'entity', entity },
        predicate: 'se:personnummer',
        object: { kind: 'value', valueKind: 'se:personnummer', value: 'synthetic', display: '••••••-••••' },
        status: 'suggested',
        validTime: '2025-02-10',
        ingestTime: '2026-03-10',
        identifier: { state: 'check', holders: masked ? [] : [holder], canReopen: false },
        canWrite: i > 0,
        reviewToken: 'review' + i,
        editToken: i ? 'edit' + i : undefined,
        replaces: [],
        confidence: null,
        quote: 'Private quote',
      }))
      .filter((c) => !moved || !c.canWrite);
  const capture = async (name: string) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    if (process.env.MEMORY_SHOTS)
      await page.screenshot({
        path: process.env.MEMORY_SHOTS + '/' + info.project.name + '-' + name + '.png',
        scale: 'css',
        animations: 'disabled',
        fullPage: true,
      });
  };
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'editor', user: { name: 'Avery Finch' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ slug: 'library', name: 'Library', icon: 'folder' }] }));
  await page.route('**/api/reads', (r) =>
    r.fulfill({
      json: {
        answers: r
          .request()
          .postDataJSON()
          .reads.map(
            ({
              operation,
              input,
              id,
            }: {
              operation: string;
              input: { fileId: string; cursor?: string };
              id: string;
            }) => ({
              id,
              result:
                operation === 'drive/graph-entities'
                  ? {
                      entities: input.cursor
                        ? [holder, { ...entity, id: 'later', name: 'Lark Stone' }].map((entity) => ({
                            entity,
                            documents: 4,
                          }))
                        : [],
                      canMerge: true,
                      nextCursor: input.cursor ? undefined : 'next',
                    }
                  : operation === 'drive/graph-entity'
                    ? { entity, claims: claims(), appearances: [], connections: [] }
                    : {
                        canWrite: true,
                        claims: claims().filter((c) =>
                          operation === 'drive/graph-suggestions'
                            ? c.status === 'suggested'
                            : c.fileId === input.fileId,
                        ),
                      },
            }),
          ),
      },
    }),
  );
  await page.route('**/api/files/*/graph/correct', (r) => {
    const { edit } = r.request().postDataJSON();
    if (edit.action === 'undo') {
      expect(edit.groupId).toBe('movement');
      moved = false;
      return r.fulfill({ json: {} });
    }
    expect(edit).toEqual({
      action: 'moveIdentifier',
      destination: 'q',
      sources: [1, 2, 3].map((i) => ({ fileId: 'file' + i, claims: [{ id: 'claim' + i, expected: 'edit' + i }] })),
    });
    moved = true;
    return r.fulfill({ json: { undoId: 'movement' } });
  });
  await page.goto('/v2/memory/review');
  const move = page.getByRole('button', { name: 'Belongs to someone else' });
  await expect(move).toBeVisible();
  await expect(page.getByText('Private quote')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Accept', exact: true })).toBeDisabled();
  await capture('check');
  await expect(page.getByText('Merge a duplicate in Library')).toBeVisible();
  await move.click();
  const select = page.getByLabel('New holder');
  await expect(select.locator('option[value="q"]')).toHaveCount(1);
  await page.getByRole('button', { name: 'Next profiles' }).click();
  await expect(select.locator('option[value="later"]')).toHaveCount(1);
  await expect(select.locator('option[value="q"]')).toHaveCount(1);
  await page.getByRole('button', { name: 'Previous profiles' }).click();
  await expect(select.locator('option[value="later"]')).toHaveCount(0);
  await page.getByLabel('New holder').selectOption('q');
  await expect(page.getByText(/Move evidence from 3 editable documents/)).toBeVisible();
  await expect(page.getByText('Club roster · Read only')).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  await capture('move');
  await page.getByRole('button', { name: 'Move identifier', exact: true }).click();
  await expect(move).toHaveCount(0);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(move).toBeVisible();
  masked = true;
  await page.reload();
  await expect(page.getByText('Needs checking', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reject', exact: true })).toBeEnabled();
  await expect(move).toHaveCount(0);
  await expect(page.getByText('Wren Finch')).toHaveCount(0);
});

test('Earlier without a current value in Inbox, My Day, Review and profile history', async ({ page }, info) => {
  await page.clock.setFixedTime(new Date('2026-09-10T12:00:00Z'));
  const sites = [{ slug: 'home', name: 'Studio', icon: 'home' }];
  const entity = { id: 'elm', name: 'Fern & Quill Studio', type: 'Organization', status: 'accepted' };
  const value = '14 Willow Yard, Brindleford';
  let saved = false;
  let count = 1;
  const claims = () =>
    ['lease', 'notice'].slice(0, count).map((id, i) => ({
      id,
      fileId: id,
      fileName: i ? 'Office notice.pdf' : 'Studio lease.pdf',
      versionId: 'v1',
      status: saved ? 'superseded' : 'suggested',
      predicate: 'address',
      subject: { kind: 'entity', entity },
      object: { kind: 'value', valueKind: 'text', value, display: value },
      quote: 'Registered office: ' + value + '.',
      validTime: i ? '2022-05-01' : '2023-02-12',
      ingestTime: '2026-09-09',
      confidence: 0.97,
      canWrite: true,
      reviewToken: id[0]!.repeat(64),
      replaces: [],
      ...(saved ? { decidedBy: 'earlier:editor', decidedAt: '2026-09-10', editToken: 'e'.repeat(64) } : {}),
    }));
  const graph = (fileId: string) => ({ claims: claims().filter((c) => c.fileId === fileId), canWrite: true });
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'editor', user: { name: 'Ash Lake' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: sites }));
  await page.route('**/api/flows', (r) => r.fulfill({ json: { flows: [], spaces: sites } }));
  await page.route('**/api/mail', (r) => r.fulfill({ json: { connected: false } }));
  await page.route('**/api/messages/inbox', (r) => r.fulfill({ json: { inbox: null } }));
  await page.route('**/api/flow-deliveries?*', (r) => r.fulfill({ json: { deliveries: [] } }));
  await page.route('**/api/reads', (r) => {
    const answers = r
      .request()
      .postDataJSON()
      .reads.map(({ operation, id, input }: { operation: string; id: string; input: { fileId: string } }) => {
        switch (operation) {
          case 'drive/list-tasks':
            return { id, result: { tasks: [], steps: [], lists: [], me: 'editor', settings: { showDaysBefore: 7 } } };
          case 'drive/graph-entities':
            return { id, result: { entities: [{ entity, documents: count }], canMerge: false } };
          case 'drive/graph-entity':
            return { id, result: { entity, claims: claims(), connections: [], appearances: [] } };
          case 'drive/file-graph':
            return { id, result: graph(input.fileId) };
          case 'drive/graph-suggestions':
            return { id, result: { claims: saved ? [] : claims() } };
          default:
            return { id, result: { events: [], tasks: [], entries: [], sources: [], items: [] } };
        }
      });
    return r.fulfill({ json: { answers } });
  });
  await page.route('**/api/files/*', (r) =>
    r.fulfill({ json: { file: { current_version_id: 'v1' }, canWrite: true } }),
  );
  await page.route('**/api/files/*/graph', (r) => r.fulfill({ json: graph(r.request().url().split('/').at(-2)!) }));
  await page.route('**/api/files/*/graph/decisions', (r) => {
    const body = r.request().postDataJSON();
    expect(body.decision).toBe('earlier');
    expect(body.claimIds).toHaveLength(count);
    expect(body.expected).toEqual(body.claimIds.map((id: string) => claims().find((c) => c.id === id)!.reviewToken));
    if (count > 1) expect(body.sourceFiles).toEqual(body.claimIds);
    saved = true;
    return r.fulfill({ json: { claims: claims(), changed: count } });
  });
  for (const mode of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: mode });
    count = mode === 'light' ? 1 : 2;
    const capture = async (name: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (process.env.HISTORY_SHOTS) {
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({
          path: process.env.HISTORY_SHOTS + '/' + info.project.name + '-' + mode + '-' + name + '.png',
          scale: 'css',
          animations: 'disabled',
          fullPage: true,
        });
      }
    };
    for (const [name, path] of [
      ['inbox', '/v2/inbox'],
      ['day', '/v2'],
      ['review', '/v2/memory/review'],
    ] as const) {
      saved = false;
      await page.goto(path);
      const earlier = page.getByRole('button', { name: 'Was true earlier' });
      await expect(earlier).toBeEnabled();
      await expect(page.locator('wa-button[variant=neutral]').filter({ hasText: 'Was true earlier' })).toBeVisible();
      await expect(page.locator('wa-button[variant=brand]').filter({ hasText: 'Accept' })).toBeVisible();
      await expect(page.getByText(/without setting a current value/)).toBeVisible();
      if (name !== 'day') await capture(name);
      await earlier.click();
      await expect(earlier).toHaveCount(0);
      expect(saved).toBe(true);
    }
    await page.goto('/v2/memory/entity?space=home&id=elm');
    await expect(page.getByText('No verified facts yet.')).toBeVisible();
    await page.locator('.fact-history > summary').filter({ hasText: 'History' }).click();
    await expect(page.getByRole('heading', { name: 'Was true earlier' })).toBeVisible();
    await page.locator('.fact-history .fact-value summary').filter({ hasText: value }).click();
    await expect(page.getByRole('button', { name: /Undo.*earlier/ }).first()).toBeVisible();
    await capture('profile');
  }
});
