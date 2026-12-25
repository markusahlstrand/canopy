import { test, expect, type Page } from '@playwright/test';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

// The addresses are the platform's, and there is none here: a pretend one answers. Every name is invented.
const shot = async (page: Page, name: string) => {
  if (!process.env.V2_SHOTS) return;
  await page.mouse.move(0, 0);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.V2_SHOTS}/${test.info().project.name}-${name}.png`, animations: 'disabled', scale: 'css' });
};
type Mail = { address: null | { address: string; allowlist: string[]; stats: object }; connected: boolean; messages: number; lastReceivedAt: string | null; pending: boolean; error: string | null };
const held = (address: string, allowlist: string[], rejected = 0) => ({ address, allowlist, createdAt: '2026-12-01T00:00:00Z', stats: { received: 0, delivered: 0, rejected, deadLettered: 0, pending: 0, lastReceivedAt: null, lastRejectReason: rejected ? 'the sender is not on the list' : null } });
const none: Mail = { address: null, connected: false, messages: 0, lastReceivedAt: null, pending: false, error: null };

async function world(page: Page, mail: Mail, answer?: (body: Record<string, unknown>) => { status?: number; json: object }) {
  const state = { mail };
  const sent: { site: string; body: unknown }[] = [];
  const sites = [{ slug: 'home', name: 'Birch House', current: true }, { slug: 'studio', name: 'Maple Studio' }];
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green', email: 'Ada@Example.com' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: sites }));
  await page.route('**/api/flow-deliveries*', (r) => r.fulfill({ json: { deliveries: [] } }));
  await page.route('**/api/flows', (r) => r.fulfill({ json: { flows: [], spaces: sites } }));
  await page.route('**/api/messages/inbox', (r) => r.fulfill({ json: { inbox: null } }));
  await page.route('**/api/space-settings', (r) => r.fulfill({ json: { name: 'Maple Studio', icon: 'folder', color: '#3b82f6' } }));
  await page.route('**/api/mail', (r) => {
    const q = r.request();
    if (q.method() === 'GET') return r.fulfill({ json: state.mail });
    const body = q.postDataJSON() as Record<string, unknown>;
    sent.push({ site: q.headers()['x-site'] ?? '', body });
    return r.fulfill(answer!(body));
  });
  await page.route('**/api/reads', (r) => {
    const { reads } = r.request().postDataJSON() as { reads: { id: string; operation: string }[] };
    const of = (operation: string) =>
      operation === 'drive/get-source' ? { source: null }
      : operation === 'drive/people-access' ? { canManage: true }
      : operation === 'drive/folder-by-path' ? { id: 'mail-folder', name: 'Mail', path: 'Mail', parent_id: 'root' }
      : { tasks: [], steps: [], lists: [], claims: [], entries: [], events: [], next: null, settings: { showDaysBefore: 7 }, canWrite: true };
    return r.fulfill({ json: { answers: reads.map(({ id, operation }) => ({ id, result: of(operation) })) } });
  });
  return { state, sent };
}
const part = (page: Page) => page.getByRole('region', { name: 'Email to this space' });

test('a space gets an address, only for one’s own mail unless one says otherwise', async ({ page }) => {
  let made = none;
  const w = await world(page, none, (body) => {
    // The platform takes a moment: the answer comes with a later look.
    w.state.mail = { ...none, pending: true };
    made = { ...none, address: held('mail+studio-k3x9@in.example', body.allowlist as string[]) };
    return { json: w.state.mail };
  });
  await page.goto('/settings/spaces/studio');
  await part(page).getByRole('button', { name: 'Get an address…' }).click();
  const dialog = page.getByRole('dialog');
  const senders = dialog.getByRole('textbox', { name: /^Senders/ });
  await expect(senders).toHaveValue('Ada@Example.com');
  await senders.fill('Ada@Example.com\nnot an address');
  await expect(dialog.getByRole('alert')).toContainText('are not addresses');
  await expect(dialog.getByRole('button', { name: 'Get an address' })).toBeDisabled();
  // Nobody at all is not the same as anyone.
  await senders.fill('');
  await expect(dialog.getByRole('button', { name: 'Get an address' })).toBeDisabled();
  await senders.fill('Ada@Example.com\n@maple.example');
  await shot(page, 'mail-senders');
  await dialog.getByRole('button', { name: 'Get an address' }).click();
  await expect(part(page).getByText('Setting it up…')).toBeVisible();
  w.state.mail = made;
  await expect(part(page).getByText('mail+studio-k3x9@in.example')).toBeVisible({ timeout: 10_000 });
  await expect(part(page)).toContainText('ada@example.com, @maple.example');
  expect(w.sent).toEqual([{ site: 'studio', body: { action: 'request', allowlist: ['ada@example.com', '@maple.example'] } }]);
});

test('an address shows what has come, can be opened to anyone, replaced and turned off', async ({ page }) => {
  let refuse = true;
  const w = await world(
    page,
    { ...none, address: held('mail+studio-k3x9@in.example', ['ada@example.com'], 2), messages: 3, lastReceivedAt: '2026-12-20T09:00:00Z' },
    (body) => {
      if (body.action === 'request' && refuse) {
        refuse = false;
        return { status: 502, json: { detail: 'Could not reach the platform’s mail service.' } };
      }
      const now = w.state.mail;
      w.state.mail = {
        ...now,
        address: body.action === 'revoke' ? null : held(body.action === 'rotate' ? 'mail+studio-new1@in.example' : now.address!.address, body.allowlist as string[]),
      };
      return { json: w.state.mail };
    },
  );
  // From the Inbox straight to it.
  await page.goto('/inbox?show=addresses');
  await page.getByRole('link', { name: 'Change it in Settings for Maple Studio' }).click();
  await expect(part(page).getByRole('heading', { name: 'Email to this space' })).toBeFocused();
  await expect(part(page)).toContainText('3 messages, the last on');
  await expect(part(page)).toContainText('2 messages. The last one: the sender is not on the list');
  await expect(part(page).getByRole('link', { name: 'Open Mail' })).toHaveAttribute('href', '/documents?space=studio&folder=mail-folder');
  await shot(page, 'mail-address');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await part(page).getByRole('button', { name: 'Who may send…' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('radio', { name: /^Anyone who knows/ }).check();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByRole('alert')).toContainText('Could not reach');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(part(page)).toContainText('Anyone who knows the address');

  await part(page).getByRole('button', { name: 'Get a new address…' }).click();
  await dialog.getByRole('button', { name: 'Get a new one' }).click();
  await expect(part(page).getByText('mail+studio-new1@in.example')).toBeVisible();
  await part(page).getByRole('button', { name: 'Turn off…' }).click();
  await dialog.getByRole('button', { name: 'Turn off' }).click();
  await expect(part(page).getByRole('button', { name: 'Get an address…' })).toBeVisible();
  expect(w.sent.map((s) => s.body)).toEqual([
    { action: 'request', allowlist: [] },
    { action: 'request', allowlist: [] },
    { action: 'rotate', allowlist: [] },
    { action: 'revoke' },
  ]);
  expect(w.sent.every((s) => s.site === 'studio')).toBe(true);
});
