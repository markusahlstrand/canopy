/**
 * The platform's side of connecting, for the tests: the form a credential is typed into (`fill`), the
 * drain that binds and unbinds what was asked for (`drain`), and what the worker reads back. The
 * connectors are the app's own, so what they check and answer is real.
 */
import type { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import type { PlatformRequest, ScopeId, TenantId } from '@substrat-run/contracts';
import { isConnectorRefusal, ulid, type FetchLike, type ScopedConnectionContext } from '@substrat-run/kernel';
import type { ConnectorDefinition } from '@substrat-run/vertical-host/connectors';

export interface HeldConnection {
  id: string; key: string; scopeId: string; provider: string; secret: Record<string, string>; state: Map<string, unknown>;
  options?: Record<string, unknown>; boundAt?: string; ok?: string; failed?: string;
}
type Asked = PlatformRequest & { payload: { provider: string; externalAccountRef: string; label: string; connectionId: string; options?: Record<string, unknown> } };

export function fakePlatform({ host, tenantId, definition, fetch }: { host: SqliteScopeHost; tenantId: TenantId; definition: (provider: string) => ConnectorDefinition | undefined; fetch: FetchLike }) {
  const held = new Map<string, HeldConnection>();
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  /** `down`: reads fail for no reason a person could mend. `refuses`: what every bind is refused with. */
  const faults: { down?: boolean; refuses?: string } = {};
  /** Whether reading with this credential fails, as far as a sync can tell. */
  let failing: (c: HeldConnection) => boolean = () => false;
  let tick = Date.now();
  const at = () => new Date(tick += 1000).toISOString();
  const pending = async (scopeId: ScopeId) => (await host.listPlatformRequests(tenantId, scopeId)) as Asked[];
  const settle = (scopeId: ScopeId, id: string, outcome: object) => host.settlePlatformRequest(tenantId, scopeId, id as never, outcome as never);

  /** Someone typed this into the form and sent it. */
  async function fill(scopeId: ScopeId, id: string, secret: Record<string, string>) {
    const asked = (await pending(scopeId)).find((r) => r.id === id && r.kind === 'connect-credential');
    if (!asked) throw new Error('the form is not open');
    const { provider, externalAccountRef } = asked.payload;
    const probe = await definition(provider)!.probeCandidate(secret, { fetch });
    if (!probe.ok && probe.refused) return void await settle(scopeId, id, { status: 'failed', lastError: 'not stored: the check of the credential typed into the form failed' });
    const key = `${scopeId}:${provider}:${externalAccountRef}`;
    let c = [...held.values()].find((h) => h.key === key);
    const created = !c;
    if (!c) held.set((c = { id: ulid(), key, scopeId, provider, secret, state: new Map() }).id, c);
    c.secret = secret;
    await settle(scopeId, id, { status: 'done', result: { connectionId: c.id, created, storedAt: at() } });
  }

  const contextOf = (c: HeldConnection) => ({
    connection: { id: c.id, tenantId, provider: c.provider, vertical: 'drive', externalAccountRef: c.key.split(':').slice(2).join(':'), expiresAt: null },
    secret: c.secret, fetch, scope: { tenantId, scopeId: c.scopeId, options: c.options ?? {} }, invoke: async () => ({ value: null }),
    state: {
      get: async (k: string) => structuredClone(c.state.get(k)),
      put: async (k: string, v: unknown) => { if (v === null) c.state.delete(k); else c.state.set(k, structuredClone(v)); },
      list: async () => [],
    },
  }) as unknown as ScopedConnectionContext;

  /** What the platform does a moment after a request is written, oldest first. */
  async function drain(scopeId: ScopeId) {
    for (const asked of await pending(scopeId)) {
      if (asked.kind !== 'connection-bind' && asked.kind !== 'connection-unbind') continue;
      calls.push({ path: asked.kind, body: asked.payload });
      const c = held.get(asked.payload.connectionId);
      if (asked.kind === 'connection-unbind') { if (c) delete c.options; await settle(scopeId, asked.id, { status: 'done', result: {} }); continue; }
      try {
        if (faults.refuses) throw Object.assign(new Error(faults.refuses), { refused: true });
        // A rebind keeps the options it does not name.
        const options = await definition(c!.provider)!.bind!(contextOf(c!), { ...c!.options, ...asked.payload.options });
        Object.assign(c!, { options, boundAt: at(), ok: undefined, failed: undefined });
        await settle(scopeId, asked.id, { status: 'done', result: { connectionId: c!.id, scopeId, options, boundAt: c!.boundAt } });
      } catch (e) {
        const final = isConnectorRefusal(e) || (e as { refused?: boolean }).refused;
        await settle(scopeId, asked.id, { status: final ? 'failed' : 'pending', lastError: `the ${c?.provider} connector refused the binding: ${(e as Error).message}` });
      }
    }
  }

  const NO_REASON = 'the binding did not land (reference SYNTHETIC)';
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname, body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ path, body });
    const mine = [...held.values()].filter((c) => c.options && c.scopeId === body.scopeId && (!body.provider || c.provider === body.provider));
    if (path.endsWith('/bindings')) return Response.json({ bindings: mine.map((c) => ({
      connectionId: c.id, provider: c.provider, status: c.failed ? 'error' : 'active', options: c.options, boundAt: c.boundAt, lastSyncedAt: c.ok ?? null, lastError: c.failed ? { at: c.failed, message: NO_REASON } : null })) });
    if (path.endsWith('/sync')) return Response.json({ bindings: mine.map((c) => {
      const bad = faults.down || failing(c);
      if (bad) c.failed = at(); else c.ok = at();
      return { connectionId: c.id, outcome: bad ? 'failed' : 'landed', at: at(), pending: false, ...(bad ? { error: NO_REASON } : {}) };
    }) });
    return new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
  return { held, calls, faults, fill, drain, pending, fetchImpl, setFailing: (f: typeof failing) => { failing = f; }, relay: (scopeId: ScopeId) => () => ({ controlPlaneUrl: 'https://cp.example', tenantId, scopeId, fetchImpl }) };
}
