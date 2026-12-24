import { readFileSync } from 'node:fs';
import { test, expect, type Page } from '@playwright/test';
test.use({ locale: 'en-GB', timezoneId: 'UTC' });

// Synthetic data only: invented people, names and texts. The PDFs in fixtures/ were made for these tests.
const pdf = (name: string) => readFileSync(new URL('fixtures/' + name, import.meta.url));
const notes = `---
title: Garden
---
# Garden plan

Written by **Ada Green** for [Willow Books](https://example.com/books), see [the shed](shed.md).

- [x] Order the bulbs
- [ ] Dig the *long* bed

| Bed | Bulbs |
| --- | ---: |
| North | 40 |

The rent is **140 euro** a
month.

![Plan of the beds](https://tracker.example/plan.png)

<script>document.title = 'taken'</script><img src=x onerror="document.title='taken'"><form action="https://tracker.example"><button>Sign in</button></form>
<a href="javascript:document.title='taken'">press</a> <p style="position:fixed;inset:0">over</p>
`;
const files: Record<string, { name: string; mime: string; body: string | Buffer; quote?: string }> = {
  lease: { name: 'Garden lease.pdf', mime: 'application/pdf', body: pdf('lease.pdf'), quote: 'The rent is 140 euro a month, paid on the first weekday' },
  // Sent without a type of its own, as some mail does.
  scan: { name: 'Scan.pdf', mime: 'application/octet-stream', body: pdf('scan.pdf') },
  locked: { name: 'Locked.pdf', mime: 'application/pdf', body: pdf('locked.pdf') },
  broken: { name: 'Broken.pdf', mime: 'application/pdf', body: 'not a pdf' },
  notes: { name: 'Garden plan.md', mime: 'text/plain', body: notes, quote: 'rent is **140 euro** a month' },
  photo: { name: 'Photo.heic', mime: 'image/heic', body: 'no browser here can draw this' },
};
const claim = (id: string) => ({
  id: 'claim-' + id,
  reviewToken: 'a'.repeat(64),
  subject: { kind: 'entity', entity: { id: 'a', type: 'Organization', name: 'Willow Books', status: 'accepted' } },
  predicate: 'address',
  object: { kind: 'value', valueKind: 'text', value: 'x', display: 'x' },
  fileId: id,
  fileName: files[id]!.name,
  versionId: 'v-' + id,
  quote: files[id]!.quote,
  confidence: 0.9,
  validTime: null,
  ingestTime: '2026-04-12',
  status: 'accepted',
  replaces: [],
  canWrite: false,
  extractedBy: 'ai:synthetic',
});

async function mock(page: Page) {
  const asked: string[] = [];
  await page.route('**/api/me', (r) => r.fulfill({ json: { principal: 'ada', user: { name: 'Ada Green' } } }));
  await page.route('**/api/sites', (r) => r.fulfill({ json: [{ name: 'Home', slug: 'home', icon: 'home' }] }));
  await page.route('**/api/reads', (r) => {
    const answers = r.request().postDataJSON().reads.map(({ operation, id, input }: { operation: string; id: string; input?: { fileId?: string } }) => {
      const file = files[input?.fileId ?? ''];
      const of = input?.fileId!;
      if (operation === 'drive/get-file' && file)
        return {
          id,
          result: {
            file: { id: of, name: file.name, folder_id: 'root', original_name: file.name, updated_at: '2026-04-12T10:00:00Z' },
            version: { id: 'v-' + of, mime: file.mime, size: file.body.length, source: 'blob', blob_ref: 'b', created_at: '2026-04-20T10:00:00Z' },
            canWrite: false,
          },
        };
      if (operation === 'drive/file-details') return { id, result: { labels: [], description: '', revision: 0 } };
      if (operation === 'drive/file-tasks') return { id, result: { tasks: [] } };
      if (operation === 'drive/get-source') return { id, result: { source: null } };
      if (operation === 'drive/get-folder') return { id, result: { id: 'root', name: 'Root' } };
      if (operation === 'drive/file-graph') return { id, result: { claims: file?.quote ? [claim(of)] : [], canWrite: false } };
      if (operation === 'drive/graph-entities') return { id, result: { entities: [], canMerge: false } };
      if (operation === 'drive/list-shared-folders') return { id, result: { folders: [] } };
      if (operation === 'drive/file-versions' || operation.startsWith('drive/list-')) return { id, result: [] };
      return { id, result: { claims: [], canWrite: false } };
    });
    return r.fulfill({ json: { answers } });
  });
  await page.route('**/api/files/*/versions/*/content*', (r) => {
    const id = r.request().url().split('/files/')[1]!.split('/')[0]!;
    asked.push(id);
    return r.fulfill({ body: files[id]!.body, contentType: files[id]!.mime });
  });
  await page.route('https://*.example/**', (r) => {
    asked.push(r.request().url());
    return r.abort();
  });
  return asked;
}
const panel = (page: Page) => page.getByRole('complementary', { name: 'Document' });
const open = (page: Page, id: string, quote = false) =>
  page.goto(`/memory/review?doc=${id}&in=home&v=v-${id}${quote ? '&claim=claim-' + id : ''}`);
const shot = (page: Page, name: string, info: { project: { name: string } }) =>
  process.env.V2_SHOTS ? page.screenshot({ path: `${process.env.V2_SHOTS}/${info.project.name}-${name}.png`, animations: 'disabled', scale: 'css' }) : undefined;
/** How much of the first page on screen is ink. */
const ink = (page: Page, n = 1) =>
  page.locator(`.pdfViewer .page[data-page-number="${n}"] canvas`).first().evaluate((c: HTMLCanvasElement) => {
    const { data } = c.getContext('2d')!.getImageData(0, 0, c.width, c.height);
    let dark = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i]! < 140 && data[i + 3]) dark++;
    return dark / (data.length / 4);
  });

test('a PDF is drawn to the width it has, page by page, and read as text', async ({ page }, info) => {
  await mock(page);
  await open(page, 'lease');
  const doc = panel(page).getByRole('region', { name: 'Garden lease.pdf' });
  await expect(doc.getByText('Between Willow Books and Ada Green.').first()).toBeAttached();
  await expect.poll(() => ink(page)).toBeGreaterThan(0.01);
  // The whole width and no more, so that nothing scrolls sideways.
  const [box, sheet] = [(await doc.boundingBox())!, (await doc.locator('.page').first().boundingBox())!];
  expect(sheet.width).toBeGreaterThan(box.width - 30);
  expect(await doc.evaluate((d) => d.scrollWidth - d.clientWidth)).toBeLessThanOrEqual(0);
  // The words lie on their drawing, or what is found would be marked beside it.
  const words = (await doc.locator('.textLayer').first().boundingBox())!;
  expect([words.y, words.height].map(Math.round)).toEqual([sheet.y, sheet.height].map(Math.round));
  await shot(page, 'pdf', info);

  const number = panel(page).getByRole('spinbutton', { name: 'Page' });
  await expect(number).toHaveValue('1');
  await expect(panel(page).getByRole('toolbar', { name: 'PDF' })).toContainText('of 12');
  await number.fill('7');
  await number.press('Enter');
  await expect(doc.getByText('Appendix 6')).toBeInViewport();
  await number.press('ArrowDown');
  await expect(number).toHaveValue('8');
  // Only the pages near the one on screen are drawn.
  await expect(doc.locator('.page[data-page-number="12"] canvas')).toHaveCount(0);

  const zoom = panel(page).getByRole('button', { name: /fit to the width/ });
  const fitted = await zoom.innerText();
  await panel(page).getByRole('button', { name: 'Zoom in' }).click();
  await expect(zoom).not.toHaveText(fitted);
  await expect(number).toHaveValue('8');
  await zoom.click();
  await expect(zoom).toHaveText(fitted);
});

test('words are found in a PDF, one after the other', async ({ page }, info) => {
  await mock(page);
  await open(page, 'lease');
  await expect(panel(page).locator('.textLayer').first()).toContainText('Between');
  await panel(page).getByRole('region', { name: 'Garden lease.pdf' }).press('ControlOrMeta+f');
  const find = panel(page).getByRole('searchbox', { name: 'Find in the document' });
  await expect(find).toBeFocused();
  await find.fill('row 7 of');
  await expect(panel(page).locator('.pdf-find [role=status]')).toHaveText('1 of 12');
  await find.press('Enter');
  await expect(panel(page).locator('.pdf-find [role=status]')).toHaveText('2 of 12');
  await expect(panel(page).locator('.highlight.selected')).toBeInViewport();
  await shot(page, 'pdf-find', info);
  await find.press('Shift+Enter');
  await expect(panel(page).locator('.pdf-find [role=status]')).toHaveText('1 of 12');
  await find.fill('no such words');
  await expect(panel(page).locator('.pdf-find [role=status]')).toHaveText('Not found');
  // Escape closes the search and not the document.
  await find.press('Escape');
  await expect(find).toHaveCount(0);
  await expect(panel(page)).toBeVisible();
});

test('a fact opens its PDF at the quote, though the page breaks the line elsewhere', async ({ page }, info) => {
  const asked = await mock(page);
  await open(page, 'lease', true);
  await expect(panel(page).locator('.doc-quote')).toContainText('The rent is 140 euro');
  const marks = panel(page).locator('.highlight.selected');
  await expect(marks.first()).toBeInViewport();
  expect((await marks.allInnerTexts()).join(' ')).toContain('The rent is 140 euro a month');
  await expect(panel(page).getByRole('spinbutton', { name: 'Page' })).toHaveValue('9');
  expect(asked.filter((a) => a === 'lease')).toHaveLength(1);
  await shot(page, 'pdf-quote', info);
});

test('a link in a PDF leads to its page, or out in a window of its own', async ({ page }) => {
  await mock(page);
  await open(page, 'lease');
  const doc = panel(page).getByRole('region', { name: 'Garden lease.pdf' });
  const out = doc.locator('.annotationLayer a[href="https://example.com/lease"]');
  await expect(out).toHaveAttribute('target', '_blank');
  await expect(out).toHaveAttribute('rel', /noopener/);
  const before = page.url();
  await doc.locator('.annotationLayer a:not([target])').first().dispatchEvent('click');
  await expect(doc.getByText('Appendix 4', { exact: true })).toBeInViewport();
  expect(page.url()).toBe(before);
});

test('a scan and a font the file only names are both drawn', async ({ page }, info) => {
  const asked = await mock(page);
  const wanted: string[] = [];
  page.on('response', (r) => r.url().includes('/pdfjs/') && wanted.push(`${r.status()} ${r.headers()['content-type']} ${r.url().split('/').slice(-2).join('/')}`));
  await open(page, 'scan');
  await expect.poll(() => ink(page)).toBeGreaterThan(0.1);
  await shot(page, 'pdf-scan', info);
  await expect.poll(async () => (await page.locator('.page[data-page-number="2"] canvas').count()) && ink(page, 2)).toBeGreaterThan(0.001);
  await expect(panel(page).getByText('日本語の手紙')).toBeAttached();
  expect(wanted.join('\n')).toMatch(/200 \S*javascript\S*.* 6\.\S+\/pdf\.worker\.min\.js/);
  expect(wanted.join('\n')).toMatch(/wasm\/openjpeg\.wasm/);
  expect(wanted.join('\n')).toMatch(/cmaps\//);
  expect(asked).toContain('scan');
});

test('a locked PDF asks for its password, and a damaged one says so', async ({ page }, info) => {
  await mock(page);
  await open(page, 'locked');
  const field = panel(page).getByLabel('This PDF is locked with a password');
  await field.fill('oakley');
  await field.press('Enter');
  await expect(panel(page).getByText('That password did not open it.')).toBeVisible();
  await shot(page, 'pdf-locked', info);
  await field.fill('willow');
  await panel(page).getByRole('button', { name: 'Open', exact: true }).click();
  await expect.poll(() => ink(page)).toBeGreaterThan(0.01);
  await expect(field).toHaveCount(0);

  await open(page, 'broken');
  await expect(panel(page).getByRole('alert')).toContainText('This file is damaged, or is not a PDF.');
  await expect(panel(page).getByRole('button', { name: 'Try again' })).toBeVisible();
});

test('the page keeps its place in a PDF when the document is made wider and its tabs are changed', async ({ page }, info) => {
  await mock(page);
  await open(page, 'lease');
  const number = panel(page).getByRole('spinbutton', { name: 'Page' });
  await number.fill('6');
  await number.press('Enter');
  await expect(number).toHaveValue('6');
  await panel(page).getByRole('button', { name: 'About', exact: true }).click();
  await panel(page).getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(number).toHaveValue('6');
  if (info.project.name === 'mobile') return;
  const narrow = (await panel(page).locator('.page').first().boundingBox())!.width;
  await panel(page).getByRole('button', { name: 'Open full screen' }).click();
  await expect.poll(async () => (await panel(page).locator('.page').first().boundingBox())!.width).toBeGreaterThan(narrow + 50);
  await expect(number).toHaveValue('6');
  await shot(page, 'pdf-full', info);
});

test('Markdown is shown as it is meant, and nothing in it runs or calls out', async ({ page }, info) => {
  const asked = await mock(page);
  await open(page, 'notes', true);
  const text = panel(page).locator('.markdown');
  await expect(text.getByRole('heading', { name: 'Garden plan', level: 1 })).toBeVisible();
  await expect(text.getByRole('table')).toContainText('North');
  await expect(text.getByRole('checkbox')).toHaveCount(2);
  await expect(text.getByRole('checkbox').first()).toBeDisabled();
  await expect(text.getByRole('link', { name: 'Willow Books' })).toHaveAttribute('target', '_blank');
  // A link to a file beside it leads nowhere here, so it is not one.
  await expect(text.getByRole('link', { name: 'the shed' })).toHaveCount(0);
  // The quote was taken from the source, with its signs.
  await expect(text.locator('mark').first()).toBeInViewport();
  expect((await text.locator('mark').allInnerTexts()).join('').replace(/\s+/g, ' ')).toBe('rent is 140 euro a month');
  await expect(text.locator('img, script, form, button, [style], [onerror]')).toHaveCount(0);
  await expect(text.getByRole('link', { name: 'press' })).toHaveCount(0);
  await shot(page, 'markdown', info);

  await panel(page).getByRole('button', { name: 'Source' }).click();
  await expect(panel(page).locator('pre')).toContainText('# Garden plan');
  await expect(panel(page).locator('pre mark')).toContainText('140 euro');
  expect(await page.title()).not.toBe('taken');
  expect(asked.filter((a) => a.startsWith('http'))).toEqual([]);
});

test('a picture this browser cannot draw says so', async ({ page }) => {
  await mock(page);
  await open(page, 'photo');
  await expect(panel(page).getByRole('alert')).toContainText('This browser could not show the picture');
  await expect(panel(page).getByRole('alert').getByRole('link')).toHaveAttribute('download', 'Photo.heic');
});
