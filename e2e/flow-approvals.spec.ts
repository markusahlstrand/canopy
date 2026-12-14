import { expect, test, type Page } from '@playwright/test';
import { nav, signIn, upload } from './support';

/** Where a run leaves screenshots of the waiting list, when asked to (`FLOW_SHOTS=/some/dir`). */
const shots = process.env.FLOW_SHOTS;

/**
 * A flow over this space that waits for approval on every document with its own file type, then
 * labels it, and three documents of that type: three proposals waiting.
 */
async function threeWaiting(page: Page, tag: string) {
  const ext = `ap${tag}`;
  const saved = await page.request.put('/api/flows', {
    data: {
      name: `Approvals ${tag}`, enabled: true,
      graph: {
        nodes: [
          { id: 't', type: 'trigger', on: 'arrived', spaces: ['local-drive'] },
          { id: 'c', type: 'check', condition: { field: 'extension', values: [ext] } },
          { id: 'w', type: 'approval' },
          { id: 'l', type: 'label', value: `approved-${tag}` },
        ],
        edges: [{ from: 't', to: 'c', branch: 'next' }, { from: 'c', to: 'w', branch: 'yes' }, { from: 'w', to: 'l', branch: 'next' }],
        versions: 'first',
      },
    },
  });
  expect(saved.ok()).toBe(true);
  const names = [1, 2, 3].map((i) => `invoice-${i}-${tag}.${ext}`);
  for (const name of names) await upload(page, name, `Invoice ${name}`);
  return names;
}

/** The Flows dialog, once its "Waiting for you" list shows `count` documents. */
async function waitingList(page: Page, count: number) {
  await nav(page, 'Flows');
  const dialog = page.getByRole('dialog');
  const waiting = dialog.getByRole('region', { name: 'Waiting for approval' });
  // Each run reaches its wait after the upload's response; the dialog looks again every 10 s.
  await expect(waiting.getByText(`Waiting for you · ${count}`)).toBeVisible({ timeout: 60_000 });
  return { dialog, waiting };
}

/** What the list's table can scroll sideways: nothing, when every column fits. */
const overflow = (page: Page) => page.getByRole('dialog').locator('sub-entity-table').evaluate((el) => {
  const frame = el.shadowRoot!.querySelector('.scroll')!;
  return frame.scrollWidth - frame.clientWidth;
});
const shot = async (page: Page, name: string, project: string) => {
  if (!shots) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${shots}/${project}-${name}.png` });
};

test('the documents waiting for you are decided from the list header and from each row', async ({ page }, info) => {
  const tag = `${Date.now().toString(36)}${info.project.name[0]}`;
  await signIn(page);
  const [first, second, third] = await threeWaiting(page, tag);
  const { waiting } = await waitingList(page, 3);
  const decide = waiting.getByRole('group', { name: 'Decide waiting documents' });

  // The header says what it decides, and every row has its own decisions, on screen without hovering.
  await expect(decide.getByRole('button', { name: 'Approve all (3)' })).toBeVisible();
  for (const name of [first, second, third]) {
    await expect(waiting.getByRole('button', { name: `Approve ${name}` })).toBeInViewport();
    await expect(waiting.getByRole('button', { name: `Dismiss ${name}` })).toBeInViewport();
  }
  expect(await overflow(page)).toBeLessThanOrEqual(1);
  await shot(page, '1-waiting', info.project.name);

  // "All" asks first, saying how many and which flow; Cancel decides nothing.
  await decide.getByRole('button', { name: 'Approve all (3)' }).click();
  const three = waiting.getByRole('alertdialog', { name: 'Approve all 3 waiting documents?' });
  await expect(three).toContainText(`Approvals ${tag} · 3 documents`);
  await shot(page, '2-confirm-all', info.project.name);
  await three.getByRole('button', { name: 'Cancel' }).click();
  await expect(three).toHaveCount(0);
  await expect(waiting.getByText('Waiting for you · 3')).toBeVisible();

  // One from its row: icons on a phone, words on a desktop.
  await waiting.getByRole('button', { name: `Dismiss ${first}` }).click();
  await expect(waiting.getByRole('status')).toHaveText('Dismissed.');
  await expect(waiting.getByText('Waiting for you · 2')).toBeVisible();

  // Ticked, the header decides just that one; the menu has the other decisions.
  // The box itself, as a tap lands on it: its <input> sits under the drawn control.
  await waiting.locator('wa-checkbox', { hasText: `Select ${second}` }).click();
  await expect(decide.getByRole('button', { name: 'Approve selected (1)' })).toBeVisible();
  await decide.getByRole('button', { name: 'More decisions' }).click();
  await expect(page.getByRole('menuitem', { name: 'Dismiss selected (1)' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Dismiss all (2)' })).toBeVisible();
  await shot(page, '3-selected-menu', info.project.name);
  await page.keyboard.press('Escape');
  await decide.getByRole('button', { name: 'Approve selected (1)' }).click();
  const one = waiting.getByRole('alertdialog', { name: 'Approve 1 document?' });
  await expect(one).toContainText(`Approvals ${tag} · 1 document`);
  await one.getByRole('button', { name: 'Approve 1' }).click();
  await expect(waiting.getByRole('status')).toHaveText('Approved. It runs in a moment.');
  await expect(waiting.getByText('Waiting for you · 1')).toBeVisible();

  // And the rest, all at once, after saying which flow.
  await decide.getByRole('button', { name: 'Approve all (1)' }).click();
  const all = waiting.getByRole('alertdialog', { name: 'Approve all 1 waiting document?' });
  await expect(all).toContainText(`Approvals ${tag} · 1 document`);
  await all.getByRole('button', { name: 'Approve 1' }).click();
  await expect(waiting.getByRole('status')).toHaveText('Approved. It runs in a moment.');
  await expect(waiting.getByRole('button', { name: `Approve ${third}` })).toHaveCount(0);
  await shot(page, '4-done', info.project.name);
});
