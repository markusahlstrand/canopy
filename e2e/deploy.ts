import type { Page } from '@playwright/test';

/** What a deploy does to an open tab: code it has not fetched yet is answered with index.html. */
export async function deploy(page: Page, { published = true, healed = true } = {}) {
  const state = { gone: true, published, loads: 0 };
  page.on('request', (r) => {
    if (!r.isNavigationRequest()) return;
    state.loads++;
    // A page loaded anew asks for the new names, which are there.
    if (healed) state.gone = false;
  });
  await page.route('**/assets/**', (r) =>
    state.gone ? r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Canopy</title>' }) : r.fallback(),
  );
  // Asked for by the script, `/` is how the app sees whether a newer version is being served.
  await page.route((url) => url.pathname === '/', async (r) => {
    if (r.request().isNavigationRequest() || !state.published) return r.fallback();
    const response = await r.fetch();
    await r.fulfill({ response, body: (await response.text()).replaceAll('src="/assets/', 'src="/assets/next-') });
  });
  return state;
}
