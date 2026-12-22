import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ScopeId, TenantId } from '@substrat-run/contracts';
import type { ScopeStub } from '@substrat-run/kernel';
import { FOLDER_RECHECK_WINDOW_MS, mountSource, type DriveSource } from './source-routes';
import { TAKEN_RETRY_MS } from '@canopy/scope-drive';

const tenantId = '01JZ00000000000000000TEN01' as TenantId, scopeId = '01JZ00000000000000000SC001' as ScopeId;
const CONNECTION = '01JZ00000000000000000C0N01';

const SOURCE: DriveSource = { provider: 'canopy.a3doc', connectionId: CONNECTION, account: 'ACME', folder: '', canUpload: false, boundAt: 'then' };

/** The routes that read the platform. Connecting itself is in `test/connect-source.test.ts`, on the real drive. */
function world(options: { manager?: boolean; prior?: DriveSource | null; backup?: string[]; signIn?: unknown; refuse?: { path: string; status: number; error: string } } = {}) {
  let source = options.prior ?? null;
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const at = '2026-10-31T10:00:00.000Z';
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname, body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ path, body });
    if (options.refuse?.path === path) return Response.json({ error: options.refuse.error }, { status: options.refuse.status });
    if (path.endsWith('/sync')) return Response.json({ bindings: [{ connectionId: CONNECTION, outcome: 'landed', at, pending: false }] });
    if (path.endsWith('/bindings')) return Response.json({ bindings: [{ connectionId: CONNECTION, provider: source?.provider, status: 'active', options: options.backup ? { backup: options.backup } : {}, boundAt: at, lastSyncedAt: at, lastError: null }] });
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
  const invoke = vi.fn(async (operation: string, input?: unknown) => {
    if (operation === 'drive/get-source') return { source, ...(options.signIn ? { signIn: options.signIn } : {}) };
    if (!options.manager) throw new HTTPException(403);
    if (operation === 'drive/source-access') return { principal: 'owner', source };
    if (operation === 'drive/disconnect-source') { source = null; return { ok: true }; }
    if (operation === 'drive/start-connect') return { id: 'request', state: 'binding', input };
    throw new Error(operation);
  });
  const app = new Hono();
  mountSource(app, async () => ({ scope: { invoke } as unknown as ScopeStub, relay: () => ({ controlPlaneUrl: 'https://cp.example', tenantId, scopeId, fetchImpl }) }));
  const putBackup = (backup: unknown) => app.request('/api/source/backup', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ backup }) });
  const status = async () => (await app.request('/api/source/status')).json();
  return { app, calls, invoke, putBackup, status };
}

it('says what the space is connected to, how its binding goes and that it needs a person, and sends no secret to ask', async () => {
  const signIn = { reason: 'mfa', since: '2026-12-16T10:00:00.000Z' };
  const w = world({ prior: SOURCE, signIn });
  expect(await w.status()).toMatchObject({ source: { account: 'ACME' }, binding: { status: 'active', lastError: null }, signIn, backup: null });
  expect(w.calls).toEqual([{ path: '/internal/connections/bindings', body: { tenantId, scopeId } }]);
  expect(await world({ prior: null }).status()).toEqual({ source: null, binding: null, report: null, signIn: null });
});

describe('backup folders', () => {
  const S3: DriveSource = { ...SOURCE, provider: 'canopy.s3', account: 'nas/family', folder: 'Shared' };

  it('are changed by binding the stored connection again on the same prefix', async () => {
    const w = world({ manager: true, prior: S3, backup: ['Papers'] });
    expect(await w.status()).toMatchObject({ backup: ['Papers'] });
    const res = await w.putBackup(['Papers', ' Photos/2026 ']);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ backup: ['Papers', 'Photos/2026'] });
    expect(w.invoke).toHaveBeenLastCalledWith('drive/start-connect', expect.objectContaining({ provider: 'canopy.s3', credential: 'stored', options: { folder: 'Shared', backup: ['Papers', 'Photos/2026'] } }));
    expect((await w.putBackup('Papers')).status).toBe(400);
  });

  it('are for an S3 space, and for whoever manages it', async () => {
    expect((await world({ manager: true, prior: SOURCE }).putBackup([])).status).toBe(409);
    expect((await world({ prior: S3 }).putBackup([])).status).toBe(403);
  });
});

it('disconnects in the drive’s own operation', async () => {
  const w = world({ manager: true, prior: SOURCE });
  expect((await w.app.request('/api/source', { method: 'DELETE' })).status).toBe(204);
  expect(w.invoke).toHaveBeenCalledWith('drive/disconnect-source');
  expect(await w.status()).toMatchObject({ source: null });
  expect((await world({ prior: SOURCE }).app.request('/api/source', { method: 'DELETE' })).status).toBe(403);
});

it('syncs now: answers what the poll of this space did, and says when it is too soon', async () => {
  const sync = (w: ReturnType<typeof world>) => w.app.request('/api/source/sync', { method: 'POST' });
  const member = world();
  expect((await sync(member)).status).toBe(403);
  expect(member.calls).toEqual([]);
  expect((await sync(world({ manager: true }))).status).toBe(409);
  for (const provider of ['canopy.a3doc', 'canopy.qonto']) {
    const w = world({ manager: true, prior: { ...SOURCE, provider } });
    const res = await sync(w);
    expect(await res.json()).toEqual({ outcome: 'landed', at: '2026-10-31T10:00:00.000Z', pending: false });
    expect(w.calls.at(-1)).toMatchObject({ path: '/internal/connections/sync', body: { provider } });
  }
  const refused = await sync(world({ manager: true, prior: SOURCE, refuse: { path: '/internal/connections/sync', status: 429, error: 'polled in the last minute' } }));
  expect(refused.status).toBe(429);
  expect(await refused.text()).toContain('less than a minute ago');
});

describe('checking a folder when it is opened', () => {
  type Decision = 'start' | 'joined' | 'fresh' | 'unsupported';
  const refresh = (state: string, extra: Record<string, unknown> = {}) => ({ folderId: 'f1', path: 'Recibidas', state, checkedAt: null, error: null, changes: 0, ...extra });
  function folderWorld(decision: Decision, sync: { status?: number; bindings?: unknown[] } = {}, checksFolders = false) {
    const decisions: Decision[] = [decision, 'joined'];
    const paths: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      paths.push(new URL(String(url)).pathname);
      if (sync.status) return Response.json({ error: 'refused' }, { status: sync.status });
      return Response.json({ bindings: sync.bindings ?? [{ connectionId: CONNECTION, outcome: 'landed', at: '2026-11-21T10:00:00.000Z', pending: true }] });
    }) as unknown as typeof fetch;
    const invoke = vi.fn(async (operation: string, input?: unknown) => {
      if (operation === 'drive/request-folder-refresh') {
        const decision = decisions.length > 1 ? decisions.shift()! : decisions[0]!;
        return { decision, provider: decision === 'unsupported' ? null : 'canopy.a3doc', refresh: decision === 'unsupported' ? null : refresh(decision === 'fresh' ? 'checked' : 'checking') };
      }
      if (operation === 'drive/settle-folder-refresh') {
        const { outcome, error } = input as { outcome: string; error?: string };
        return { folderId: 'f1', refresh: refresh(outcome, { error: error ?? null, checkedAt: '2026-11-21T10:00:01.000Z' }) };
      }
      throw new Error(operation);
    });
    const app = new Hono();
    mountSource(app, async () => ({
      scope: { invoke } as unknown as ScopeStub,
      relay: () => ({ controlPlaneUrl: 'https://cp.example', tenantId, scopeId, fetchImpl }),
    }), { folderRefreshMs: () => 120_000, checksFolders: provider => checksFolders && provider === 'canopy.a3doc' });
    const open = async (body: unknown = {}) => {
      const res = await app.request('/api/source/folders/f1/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    };
    return { open, invoke, paths };
  }

  it('polls the source on a new request and records that the folder was checked', async () => {
    const w = folderWorld('start');
    expect(await w.open({ force: true })).toEqual({ status: 200, body: { refresh: refresh('checked', { checkedAt: '2026-11-21T10:00:01.000Z' }) } });
    expect(w.invoke).toHaveBeenCalledWith('drive/request-folder-refresh', { folderId: 'f1', force: true, throttleMs: 120_000 });
    expect(w.paths).toEqual(['/internal/connections/sync']);
    expect(w.invoke).toHaveBeenLastCalledWith('drive/settle-folder-refresh', { folderId: 'f1', outcome: 'checked' });
  });

  it('keeps a page asking for longer than the drive keeps a check under way', () => {
    expect(FOLDER_RECHECK_WINDOW_MS).toBeGreaterThan(TAKEN_RETRY_MS);
  });

  it('never records a folder as checked for a connector that checks folders itself, when its sweep did not take it', async () => {
    const w = folderWorld('start', {}, true);
    // The poll went well, but this connector answers folders itself: the drive's record says the
    // request still waits (a sweep takes only a few), so the page keeps asking.
    expect((await w.open()).body).toEqual({ refresh: refresh('checking'), retryAfterMs: 5_000, recheckWindowMs: FOLDER_RECHECK_WINDOW_MS });
    expect(w.paths).toEqual(['/internal/connections/sync']);
    expect(w.invoke.mock.calls.map(([op]) => op)).toEqual(['drive/request-folder-refresh', 'drive/request-folder-refresh']);
    expect(w.invoke).toHaveBeenLastCalledWith('drive/request-folder-refresh', { folderId: 'f1', throttleMs: 120_000 });
  });

  it('asks nothing of the source for a fresh folder, and asks the page to look again while one is checking', async () => {
    const fresh = folderWorld('fresh');
    expect((await fresh.open()).body).toEqual({ refresh: refresh('checked') });
    const joined = folderWorld('joined');
    expect((await joined.open()).body).toEqual({ refresh: refresh('checking'), retryAfterMs: 5_000, recheckWindowMs: FOLDER_RECHECK_WINDOW_MS });
    const none = folderWorld('unsupported');
    expect((await none.open()).body).toEqual({ refresh: null });
    expect([...fresh.paths, ...joined.paths, ...none.paths]).toEqual([]);
  });

  it('leaves the request waiting when the platform polled a minute ago or a pass is under way', async () => {
    const throttled = folderWorld('start', { status: 429 });
    expect((await throttled.open()).body).toMatchObject({ refresh: { state: 'checking' }, retryAfterMs: 5_000, recheckWindowMs: FOLDER_RECHECK_WINDOW_MS });
    const busy = folderWorld('start', { bindings: [{ connectionId: CONNECTION, outcome: 'in-progress', at: '2026-11-21T10:00:00.000Z', pending: true }] });
    expect((await busy.open()).body).toMatchObject({ refresh: { state: 'checking' } });
    expect([...throttled.invoke.mock.calls, ...busy.invoke.mock.calls].some(([op]) => op === 'drive/settle-folder-refresh')).toBe(false);
  });

  it('answers a failure as the folder\'s state, never as an error', async () => {
    const failed = folderWorld('start', { bindings: [{ connectionId: CONNECTION, outcome: 'failed', at: '2026-11-21T10:00:00.000Z', pending: false, error: 'a3doc wants MFA' }] });
    expect(await failed.open()).toMatchObject({ status: 200, body: { refresh: { state: 'failed', error: 'a3doc wants MFA' } } });
    const unsupported = folderWorld('start', { status: 501 });
    expect((await unsupported.open()).body).toMatchObject({ refresh: { state: 'failed', error: expect.stringContaining('checked on request') } });
    const down = folderWorld('start', { status: 500 });
    expect(await down.open()).toMatchObject({ status: 200, body: { refresh: { state: 'failed' } } });
  });
});
