import { expect, type Page } from '@playwright/test';

export async function acceptInvitation(page: Page, url: string, persona: string, space: string) {
  await page.goto(url);
  const picker = page.getByRole('link', { name: new RegExp(persona) });
  const current = page.getByRole('button', { name: `Spaces, current: ${space}`, exact: true });
  // Whoever is let in lands in the new Canopy, in the space. These specs are about version 1, a step away.
  const landed = () => /\/documents\?space=/.test(page.url());
  await expect.poll(async () => (await picker.isVisible()) || landed()).toBe(true);
  if (await picker.isVisible()) await picker.click();
  await page.waitForURL(/\/documents\?space=/);
  const slug = new URL(page.url()).searchParams.get('space')!;
  await page.goto('/v1?site=' + encodeURIComponent(slug));
  await expect(current).toBeVisible();
}
