import type { Context, Env, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { connectCredentialUrl, z, type ScopeId, type TenantId } from '@substrat-run/contracts';
import type { ScopeStub } from '@substrat-run/kernel';
import { ConnectionRequestError, syncConnections, type ConnectionReadAccess } from '@substrat-run/vertical-host';
import type { ConnectView, startConnectInput } from '@canopy/scope-drive/spec/model';

/** Where the platform is, and which scope asks it. The platform knows this worker by its own dispatch: no secret is sent. */
export type SourceRelay = ConnectionReadAccess & { tenantId: TenantId; scopeId: ScopeId };
export type StartConnect = z.input<typeof startConnectInput>;

/** A connection under way as the page follows it; `formUrl` is the platform's own form, while that is where it goes on. */
export interface Connect extends ConnectView { formUrl: string | null }

/**
 * Connecting a space or an inbox to somewhere else, over the drive's own requests to the platform
 * (`drive/start-connect` and what follows it).
 *
 * Canopy never sees a credential. The person opens the platform's form in a tab of its own, types it
 * there, and comes back to this page, which has been asking how it goes. The form cannot send them
 * back by itself: it returns only to an address bound to the very scope that asked, and Canopy
 * answers for every space on one.
 */
export function mountConnects<E extends Env>(
  app: Hono<E>, prefix: string,
  resolve: (c: Context<E>) => Promise<{ scope: ScopeStub; relay: () => SourceRelay }>,
  deps: {
    /** What the page asked for, as the drive takes it. Refuses what cannot be right before anything is asked. */
    prepare: (c: Context<E>, body: unknown, access: { scope: ScopeStub; relay: () => SourceRelay }) => Promise<StartConnect>;
    /** The id in the address the provider's page ended on. Throws, in words for the person, when there is none. */
    completionOf: (provider: string, address: string) => string;
  },
) {
  const shown = (view: ConnectView, relay: SourceRelay): Connect =>
    ({ ...view, formUrl: view.state === 'form' ? connectCredentialUrl(relay.controlPlaneUrl, { tenantId: relay.tenantId, scopeId: relay.scopeId, requestId: view.id as never }) : null });

  app.post(`${prefix}/connects`, async (c) => {
    const access = await resolve(c), relay = access.relay();
    const input = await deps.prepare(c, await c.req.json().catch(() => null), access);
    return c.json(shown(await access.scope.invoke<ConnectView>('drive/start-connect', input), relay), 201);
  });

  /** How each one goes. What was just connected starts its first sync here, rather than at the platform's next pass. */
  app.get(`${prefix}/connects`, async (c) => {
    const { scope, relay } = await resolve(c), access = relay();
    const { connects, connected } = await scope.invoke<{ connects: ConnectView[]; connected: string[] }>('drive/advance-connects');
    for (const provider of connected) background(c, syncConnections({ ...access, provider }).catch(() => {}));
    return c.json({ connects: connects.map((view) => shown(view, access)) });
  });

  app.post(`${prefix}/connects/:id/code`, async (c) => {
    const { scope, relay } = await resolve(c), access = relay(), id = c.req.param('id');
    const input = z.object({ provider: z.string().max(80), address: z.string().min(1).max(4000) }).safeParse(await c.req.json().catch(() => null));
    if (!input.success) throw new HTTPException(400, { message: 'Paste the whole address.' });
    // Only the id in the address goes on: not the address, to the drive, a log or an error.
    let completion: string;
    try { completion = deps.completionOf(input.data.provider, input.data.address); }
    catch (error) { throw new HTTPException(422, { message: error instanceof Error ? error.message : 'That address cannot be read.' }); }
    return c.json(shown(await scope.invoke<ConnectView>('drive/answer-connect-code', { id, completion }), access));
  });

  app.delete(`${prefix}/connects/:id`, async (c) => {
    const { scope } = await resolve(c);
    await scope.invoke('drive/cancel-connect', { id: c.req.param('id') });
    return c.body(null, 204);
  });
}

/** Keep work running after the answer where the runtime allows it; elsewhere it simply runs on. */
export function background(c: Context, work: Promise<unknown>) {
  try { c.executionCtx.waitUntil(work); } catch { /* No execution context (Node, tests): it still runs. */ }
}

/** The platform's refusal in its own words when it is the person's to fix; anything else is a 502 that says which. */
export async function relayed<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!(error instanceof ConnectionRequestError)) throw error;
    if (error.status === 409 || error.status === 422) throw new HTTPException(error.status, { message: error.message.replace(/^.*?\(\d+\): /, '') });
    throw new HTTPException(502, { message: `Could not reach the platform: ${error.message}` });
  }
}
