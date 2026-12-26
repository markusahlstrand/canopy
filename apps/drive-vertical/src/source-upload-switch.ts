/**
 * The platform's answers to the large-upload steps (`mountSourceUpload` in `worker.ts`), with a bare 404 on
 * an upload route made a `not_found` problem.
 *
 * Until the platform's switch for uploads straight to the storage is on, it answers those routes with a 404
 * that carries no problem code, which the mount would answer as `unavailable`: a person would read "the
 * upload failed, try again" for something no retry changes. As `not_found` the browser says that sending
 * files this large is not switched on yet (`app/src/v2/documents/large.ts`). A 404 that does carry a code is
 * the platform's own answer, and stays as it is.
 */
import { SOURCE_UPLOAD_RELAY_PREFIX } from '@substrat-run/contracts';

export function switchAwareFetch(base: typeof fetch = globalThis.fetch.bind(globalThis)): typeof fetch {
  return async (input, init) => {
    const res = await base(input, init);
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (res.status !== 404 || !new URL(url).pathname.startsWith(SOURCE_UPLOAD_RELAY_PREFIX)) return res;
    const body = (await res.clone().json().catch(() => null)) as { code?: unknown } | null;
    if (body && typeof body.code === 'string') return res;
    return new Response(JSON.stringify({ type: 'about:blank', title: 'Not Found', status: 404, code: 'not_found' }), {
      status: 404,
      headers: { 'content-type': 'application/problem+json' },
    });
  };
}
