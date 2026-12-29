import type { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

/**
 * Empties what this browser keeps of Canopy in its HTTP cache (#514). The app asks when its copy of a
 * space held something its person may no longer see: a file's bytes the browser kept while they could
 * open it would otherwise stay on the device, though it must ask the space again before using them.
 * It empties the whole cache for this site, so the next page loads its code again; nothing else goes.
 * Only the app asks: a page elsewhere can't send the header without the browser asking first.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function mountForgetCached(app: Hono<any>) {
  app.post('/api/forget-cached', (c) => {
    if (c.req.header('x-canopy-forget') !== '1') throw new HTTPException(400, { message: 'Asked by the app only.' });
    c.header('clear-site-data', '"cache"');
    return c.body(null, 204);
  });
}
