import { expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ScopeId, TenantId } from '@substrat-run/contracts';
import type { ScopeStub } from '@substrat-run/kernel';
import { mountMail } from './mail-routes';

const tenantId = '01JZ00000000000000000TEN01' as TenantId, scopeId = '01JZ00000000000000000SC001' as ScopeId;
const CONNECTION = '01JZ00000000000000000C0N01';
const address = (allowlist: string[] = []) => ({
  address: 'mail+drive-k3x9@in.substrat.run', connectionId: CONNECTION, tenantId, scopeId, vertical: 'drive-vertical',
  operation: 'drive/receive-mail', permission: 'drive:receive-mail', allowlist, createdAt: '2026-11-08T10:00:00.000Z', createdBy: 'owner',
  stats: { received: 0, delivered: 0, rejected: 0, deadLettered: 0, pending: 0, lastReceivedAt: null, lastRejectedAt: null, lastRejectReason: null },
});

function world(options: { manager?: boolean; connected?: boolean; has?: boolean; refuse?: number; settles?: number; fails?: string } = {}) {
  let held = options.has ? address() : null, waits = 0, error: string | null = null;
  const reads: Record<string, unknown>[] = [], asked: unknown[] = [];
  const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    reads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    if (options.refuse) return Response.json({ title: 'refused', detail: 'previews cannot have an address' }, { status: options.refuse });
    return Response.json({ address: held });
  }) as unknown as typeof fetch;
  const invoke = vi.fn(async (operation: string, input?: unknown) => {
    if (!options.manager) throw new HTTPException(403);
    if (operation === 'drive/change-mail-address') {
      const { action, allowlist } = input as { action: string; allowlist?: string[] };
      asked.push(input);
      waits = options.settles ?? 1;
      if (options.fails) error = options.fails; else held = action === 'revoke' ? null : address(allowlist);
      return { id: 'request' };
    }
    if (operation !== 'drive/mail-access') throw new Error(operation);
    const pending = waits > 0; if (pending) waits--;
    return { principal: 'owner', connected: !!options.connected, pending, error: pending ? null : error, messages: 3, lastReceivedAt: '2026-11-01T09:00:00.000Z' };
  });
  const app = new Hono();
  mountMail(app, async () => ({
    scope: { invoke } as unknown as ScopeStub,
    relay: () => ({ controlPlaneUrl: 'https://cp.example', tenantId, scopeId, fetchImpl }),
  }), { waitMs: 0 });
  const post = (body: unknown) => app.request('/api/mail', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { app, reads, asked, post };
}

it('asks for an address with the allowlist, and answers it once the platform has made it', async () => {
  const w = world({ manager: true });
  const res = await w.post({ action: 'request', allowlist: ['Me@Example.com', '@supplier.example'] });
  expect(res.status).toBe(200);
  expect(w.asked).toEqual([{ action: 'request', allowlist: ['me@example.com', '@supplier.example'] }]);
  expect(w.reads).toMatchObject([{ tenantId, scopeId, action: 'get' }]);
  expect(await res.json()).toMatchObject({ pending: false, address: { address: 'mail+drive-k3x9@in.substrat.run' }, messages: 3 });
});

it('shows, rotates and revokes the address', async () => {
  const w = world({ manager: true, has: true });
  expect(await (await w.app.request('/api/mail')).json()).toMatchObject({ address: { connectionId: CONNECTION }, connected: false });
  expect((await w.post({ action: 'rotate' })).status).toBe(200);
  expect(await (await w.post({ action: 'revoke' })).json()).toMatchObject({ address: null });
  expect(w.asked).toEqual([{ action: 'rotate' }, { action: 'revoke' }]);
  // One that takes longer is still under way when the page is answered.
  expect(await (await world({ manager: true, settles: 99 }).post({ action: 'request' })).json()).toMatchObject({ pending: true });
});

it('refuses non-managers, a bad allowlist and a connected space before reaching the platform', async () => {
  expect((await world().post({ action: 'request' })).status).toBe(403);
  const w = world({ manager: true });
  expect((await w.post({ action: 'request', allowlist: ['not an address'] })).status).toBe(400);
  const connected = world({ manager: true, connected: true });
  expect((await connected.post({ action: 'request' })).status).toBe(409);
  // Revoking still works on a space that became connected after it got an address.
  expect((await connected.post({ action: 'revoke' })).status).toBe(200);
  expect(w.asked).toEqual([]);
});

it("relays the platform's refusal in its own words", async () => {
  const res = await world({ manager: true, fails: 'previews cannot have an address' }).post({ action: 'request' });
  expect(res.status).toBe(409);
  expect(await res.text()).toContain('previews cannot have an address');
});

it("answers a platform 404 as a refusal, since a 404 from this route hides the settings panel", async () => {
  const res = await world({ manager: true, refuse: 404 }).app.request('/api/mail');
  expect(res.status).toBe(409);
  expect(await res.text()).toContain('previews cannot have an address');
});

it("answers an unreachable platform or an unreadable answer as the platform's failure", async () => {
  for (const fetchImpl of [
    vi.fn(async () => { throw new TypeError('fetch failed'); }),
    vi.fn(async () => Response.json({ unexpected: true })),
  ]) {
    const app = new Hono();
    mountMail(app, async () => ({
      scope: { invoke: async () => ({ principal: 'owner', connected: false, pending: false, error: null, messages: 0, lastReceivedAt: null }) } as unknown as ScopeStub,
      relay: () => ({ controlPlaneUrl: 'https://cp.example', tenantId, scopeId, fetchImpl: fetchImpl as unknown as typeof fetch }),
    }));
    const res = await app.request('/api/mail');
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("Could not reach the platform's mail service");
  }
});

it.each([401, 429])("treats a %i from the platform as the platform's failure, not the user's refusal", async (status) => {
  const res = await world({ manager: true, refuse: status }).app.request('/api/mail');
  expect(res.status).toBe(502);
});
