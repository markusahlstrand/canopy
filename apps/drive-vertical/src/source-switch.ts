/**
 * The platform's answers to what goes between a browser and a space's own storage (the large-upload steps and
 * the link a file is opened with, in `worker.ts`), with a bare 404 made a `not_found` problem.
 *
 * Until the platform's switch for one of them is on, it answers that route with a 404 that carries no problem
 * code, which the mount would answer as `unavailable`: a person would read "it failed, try again" for
 * something no retry changes. As `not_found` the browser says that it is not switched on yet
 * (`app/src/v2/documents/large.ts`, `at-source.tsx`). A 404 that does carry a code is the platform's own
 * answer, and stays as it is.
 */
import { SOURCE_ITEM_PRESIGN_PATH, SOURCE_UPLOAD_RELAY_PREFIX } from '@substrat-run/contracts';

const switched = (path: string) => path === SOURCE_ITEM_PRESIGN_PATH || path.startsWith(SOURCE_UPLOAD_RELAY_PREFIX);

export function switchAwareFetch(base: typeof fetch = globalThis.fetch.bind(globalThis)): typeof fetch {
  return async (input, init) => {
    const res = await base(input, init);
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (res.status !== 404 || !switched(new URL(url).pathname)) return res;
    const body = (await res.clone().json().catch(() => null)) as { code?: unknown } | null;
    if (body && typeof body.code === 'string') return res;
    return new Response(JSON.stringify({ type: 'about:blank', title: 'Not Found', status: 404, code: 'not_found' }), {
      status: 404,
      headers: { 'content-type': 'application/problem+json' },
    });
  };
}
