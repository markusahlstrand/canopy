import { test, expect } from '@playwright/test';
test.use({ locale: 'en-GB', timezoneId: 'UTC', serviceWorkers: 'block' });

// Accepting facts documents agree on: going on never turns the rule on or off again. Invented data.
const preview = (enabled: boolean, waiting: number, acceptedNow: number) => ({
  enabled, canChange: true, acceptedNow, examples: [], nearMissExamples: [],
  wouldAccept: { total: waiting, dated: waiting, many: 0, byPredicate: [{ predicate: 'telephone', dated: waiting, many: 0 }] },
  nearMisses: { total: 0, byReason: [] },
});

for (const [name, state, button, asked] of [
  ['the rest still waiting, after a failed batch', preview(true, 2, 3), 'Accept the 2 facts still waiting', { enabled: true }],
  ['making them suggestions again while off', preview(false, 0, 3), 'Make them all suggestions again', { enabled: false, revert: true }],
] as const) {
  test(`going on with ${name} stops if someone changed the setting meanwhile`, async ({ page }) => {
    const sent: Record<string, unknown>[] = [];
    await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
    await page.route('**/api/sites', (r) => r.fulfill({ json: [{ name: 'Home', slug: 'home', icon: 'home', role: 'owner' }] }));
    await page.route('**/api/reads', (r) => {
      const answers = r.request().postDataJSON().reads.map(({ id, operation }: { id: string; operation: string }) =>
        ({ id, result: operation === 'drive/agreement-preview' ? state : operation === 'drive/people-access' ? { canManage: true, people: [] } : {} }));
      return r.fulfill({ json: { answers } });
    });
    await page.route('**/api/graph/agreement', (r) => {
      if (r.request().method() !== 'POST') return r.fulfill({ json: state });
      sent.push(r.request().postDataJSON());
      return r.fulfill({ json: { enabled: !asked.enabled, applied: 0, withdrawn: 0, more: false, stopped: true } });
    });
    await page.goto('/settings/spaces/home');
    await page.getByRole('button', { name: button }).click();
    await expect(page.getByText('someone changed the setting meanwhile')).toBeVisible();
    expect(sent).toEqual([{ ...asked, continue: true }]);
  });
}
