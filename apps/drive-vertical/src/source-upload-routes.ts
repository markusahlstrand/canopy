/**
 * Uploads from the browser straight into the space's own bucket (substrat#4315 §5.1):
 *
 *   POST /api/files/upload/{start|parts|status|complete|abort}
 *
 * `mountSourceUpload` does the whole of each request: it refuses a token, another site and anyone not
 * signed in before anything runs, runs the drive's operation for the step as the person (which checks
 * the folder and mints the proof, `@canopy/scope-drive` `source-uploads.ts`), hands the proof to the
 * platform and answers what the platform answered. The bytes go from the browser to the storage; none
 * pass through here.
 *
 * What this adds around it:
 *
 * - **Switched off reads as switched off.** Until the platform's switch is on it answers its upload
 *   routes with a 404. A bare one carries no problem code, which the mount would answer as `unavailable`;
 *   it is answered `not_found` instead, so the browser can tell "not here" from "down" and upload the
 *   ordinary way. With no platform at all (`wrangler dev`), the same.
 * - **A completed upload is landed now.** After the platform completes one, the space's bucket is polled
 *   at once (after the answer, where the runtime allows), and the sweep takes the check of the folder
 *   the completion asked for (`drive/source-upload-complete`). The browser asks for the same check when
 *   it is told; the sync's own pass is there if both are lost. Each lands by the object's key, so the
 *   file lands once, whichever comes first.
 */
import type { Context, Env, Hono } from 'hono';
import { SOURCE_UPLOAD_RELAY_PREFIX, substratError, type SourceUploadStep } from '@substrat-run/contracts';
import { mountSourceUpload, syncConnections, type ConnectionReadAccess, type SourceOpenPerson } from '@substrat-run/vertical-host';

/** The route the browser's five steps go to. */
export const SOURCE_UPLOAD_PATH = '/api/files/upload/:step';

export const SOURCE_UPLOAD_OPERATIONS: Record<SourceUploadStep, string> = {
  start: 'drive/source-upload-start',
  parts: 'drive/source-upload-parts',
  status: 'drive/source-upload-status',
  complete: 'drive/source-upload-complete',
  abort: 'drive/source-upload-abort',
};

export interface SourceUploadRouteDeps<E extends Env> {
  /** The signed-in person in the selected space, or null. */
  person: (c: Context<E>) => Promise<SourceOpenPerson | null>;
  /** The platform's origin (`CONTROL_PLANE_URL`), or undefined where there is none. */
  controlPlaneUrl: (c: Context<E>) => string | undefined;
  /** Run work after the answer where the runtime allows, or now. */
  defer: (c: Context<E>, work: Promise<unknown>) => Promise<void>;
  fetchImpl?: typeof fetch;
}

/**
 * The platform's answers, with a bare 404 on an upload route made a `not_found` problem: the switch is
 * off, and the browser falls back to the ordinary upload on exactly that.
 */
export function switchAwareFetch(base: typeof fetch = globalThis.fetch.bind(globalThis)): typeof fetch {
  return async (input, init) => {
    const res = await base(input, init);
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (res.status !== 404 || !new URL(url).pathname.startsWith(SOURCE_UPLOAD_RELAY_PREFIX)) return res;
    const body = await res.clone().json().catch(() => null) as { code?: unknown } | null;
    if (body && typeof body.code === 'string') return res;
    return new Response(JSON.stringify({ type: 'about:blank', title: 'Not Found', status: 404, code: 'not_found' }), {
      status: 404, headers: { 'content-type': 'application/problem+json' },
    });
  };
}

export function mountSourceUploadRoutes<E extends Env>(app: Hono<E>, deps: SourceUploadRouteDeps<E>): void {
  const fetchImpl = switchAwareFetch(deps.fetchImpl);
  // Before the route, so it wraps it: what the platform answered a completion decides whether to poll.
  app.use(SOURCE_UPLOAD_PATH.replace(':step', 'complete'), async (c, next) => {
    await next();
    if (c.res.status !== 200) return;
    const controlPlaneUrl = deps.controlPlaneUrl(c);
    const person = controlPlaneUrl ? await deps.person(c).catch(() => null) : null;
    if (!controlPlaneUrl || !person) return;
    // A poll that fails or is refused (the platform polls a binding at most once a minute) leaves the
    // folder's check asked for, which the next poll takes.
    const poll = async () => {
      const { source } = await person.invoke<{ source: { provider: string } | null }>('drive/get-source', {});
      if (source) await syncConnections({ controlPlaneUrl, fetchImpl, tenantId: person.tenantId, scopeId: person.scopeId, provider: source.provider });
    };
    await deps.defer(c, poll().catch(() => undefined));
  });
  mountSourceUpload(app, {
    path: SOURCE_UPLOAD_PATH,
    person: deps.person,
    operations: SOURCE_UPLOAD_OPERATIONS,
    access: (c): ConnectionReadAccess => {
      const controlPlaneUrl = deps.controlPlaneUrl(c);
      // No platform here: uploads to the storage are not offered, and the browser uploads the ordinary way.
      if (!controlPlaneUrl) throw substratError('not_found', 'Uploads straight to the storage are not offered here.');
      return { controlPlaneUrl, fetchImpl };
    },
  });
}
