import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ScopeId, TenantId } from '@substrat-run/contracts';
import type { FetchLike, ScopeStub } from '@substrat-run/kernel';
import { FOLDER_RECHECK_WINDOW_MS, mountSource, type DriveSource } from './source-routes';
import { TAKEN_RETRY_MS } from '@canopy/scope-drive';

const tenantId = '01JZ00000000000000000TEN01' as TenantId, scopeId = '01JZ00000000000000000SC001' as ScopeId;
const CONNECTION = '01JZ00000000000000000C0N01', OTHER = '01JZ00000000000000000C0N02';

function world(options: { manager?: boolean; prior?: DriveSource | null; backups?: Record<string, string[]>; unlisted?: string[]; signIn?: unknown; a3doc?: (method: string, body: Record<string, unknown>) => unknown; refuse?: { path: string; status: number; error: string; connectionIds?: string[] } } = {}) {
  let source: DriveSource | null = options.prior ?? null;
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  /** Each connection's backup folders, as the platform holds them on its binding. */
  const bound = new Map<string, string[]>(Object.entries(options.backups ?? {}));
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname, body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ path, body });
    if (options.refuse?.path === path && (!options.refuse.connectionIds || options.refuse.connectionIds.includes(String(body.connectionId)))) return Response.json({ error: options.refuse.error }, { status: options.refuse.status });
    const boundAt = '2026-10-31T10:00:00.000Z';
    switch (path) {
      case '/internal/connections/upsert': return Response.json({ connectionId: CONNECTION, created: true, granted: [] });
      case '/internal/connections/bind': {
        const asked = body.options as { folder?: string; backup?: string[] };
        if (asked.backup) bound.set(String(body.connectionId), asked.backup);
        return Response.json({ connectionId: body.connectionId, scopeId, options: { folder: 'Facturas/2026', containerId: 7, canUpload: true, ...(asked.backup ? { backup: asked.backup } : {}) }, boundAt });
      }
      case '/internal/connections/unbind': return Response.json({ connectionId: body.connectionId, scopeId, unbound: true });
      case '/internal/connections/sync': return Response.json({ bindings: [{ connectionId: CONNECTION, outcome: 'landed', at: boundAt, pending: false }] });
      case '/internal/connections/bindings': return Response.json({ bindings: [CONNECTION, OTHER].filter((id) => !options.unlisted?.includes(id)).map((id) => ({ connectionId: id, provider: source?.provider ?? 'canopy.a3doc', status: 'active', options: bound.has(id) ? { backup: bound.get(id) } : {}, boundAt, lastSyncedAt: boundAt, lastError: null })) });
    }
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
  const invoke = vi.fn(async (operation: string, input?: unknown) => {
    if (['drive/source-access', 'drive/source-sign-in', 'drive/record-source', 'drive/clear-source'].includes(operation) && !options.manager) throw new HTTPException(403);
    switch (operation) {
      case 'drive/get-source': return { source, ...(options.signIn ? { signIn: options.signIn } : {}) };
      case 'drive/source-access': return { principal: 'owner', source };
      case 'drive/source-sign-in': { const { attempt } = input as { attempt?: string }; return { attempt: attempt ?? 'attempt-1', valid: attempt === undefined || attempt === 'attempt-1' }; }
      case 'drive/record-source': return (source = { ...(input as DriveSource), boundAt: 'now' });
      case 'drive/recheck-copies': return { ok: true };
      case 'drive/clear-source': source = null; return { ok: true };
    }
    throw new Error(operation);
  });
  /** a3doc as the sign-in reaches it. Out of reach unless a test answers for it. */
  const a3docCalls: { method: string; body: Record<string, unknown> }[] = [];
  const a3docFetch = (async (url: string, init?: { body?: unknown }) => {
    if (!options.a3doc) throw new Error('offline');
    if (url.includes('/v1/Address/')) return Response.json({ URL: 'https://api.a3software.com/WebAPI' });
    const method = url.split('/').pop()!, body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    a3docCalls.push({ method, body });
    return Response.json(options.a3doc(method, body));
  }) as unknown as FetchLike;
  const app = new Hono();
  mountSource(app, async () => ({
    scope: { invoke } as unknown as ScopeStub,
    relay: () => ({ controlPlaneUrl: 'https://cp.example', platformSecret: 'secret', tenantId, scopeId, fetchImpl }),
  }), { a3docFetch });
  const connect = (body: unknown = { companyCode: 'ACME', user: 'ana', password: 'pw', folder: 'Facturas/2026' }) =>
    app.request('/api/source', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const putBackup = (backup: unknown) =>
    app.request('/api/source/backup', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ backup }) });
  return { app, calls, a3docCalls, invoke, connect, putBackup, source: () => source };
}

const NAS = { provider: 'canopy.s3', bucket: 'family', accessKeyId: 'AK', secretAccessKey: 'sk', endpoint: 'https://nas.example.com:8443', folder: '/Shared/ ', backup: ['Papers', ' Photos/2026 '] };

describe('an S3 bucket', () => {
  it('connects with its key, the prefix it mirrors and its backup folders, and says which are backed up', async () => {
    const w = world({ manager: true });
    expect((await w.connect(NAS)).status).toBe(200);
    expect(w.calls[0]!.body).toMatchObject({ provider: 'canopy.s3', label: 'S3 nas.example.com:8443/family', externalAccountRef: 'nas.example.com:8443/family', secret: { bucket: 'family', accessKeyId: 'AK', secretAccessKey: 'sk', endpoint: 'https://nas.example.com:8443', region: 'us-east-1' } });
    expect(w.calls[0]!.body.secret).not.toHaveProperty('backup');
    expect(w.calls[1]!.body).toMatchObject({ options: { folder: 'Shared', backup: ['Papers', 'Photos/2026'] } });
    expect(w.calls[2]!.body).toMatchObject({ provider: 'canopy.s3' });
    expect(JSON.stringify(w.invoke.mock.calls)).not.toContain('"sk"');
    expect(await (await w.app.request('/api/source/status')).json()).toMatchObject({ source: { provider: 'canopy.s3' }, backup: ['Papers', 'Photos/2026'] });
  });

  it('backs up nothing unless asked, and refuses a key without a bucket or an endpoint that is not an address', async () => {
    const w = world({ manager: true });
    await w.connect({ ...NAS, backup: undefined, folder: undefined });
    expect(w.calls[1]!.body).toMatchObject({ options: { folder: '', backup: [] } });
    for (const bad of [{ ...NAS, bucket: '' }, { ...NAS, endpoint: 'nas.local' }]) expect((await world({ manager: true }).connect(bad)).status).toBe(400);
  });

  it('changes the backup folders by binding again on the same prefix, and starts a sync', async () => {
    const w = world({ manager: true, prior: { provider: 'canopy.s3', connectionId: CONNECTION, account: 'nas/family', folder: 'Shared', canUpload: true, boundAt: 'then' } });
    const res = await w.putBackup(['Papers', 'Photos']);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ backup: ['Papers', 'Photos'] });
    expect(w.calls.map((c) => c.path)).toEqual(['/internal/connections/bind', '/internal/connections/sync']);
    expect(w.calls[0]!.body).toMatchObject({ connectionId: CONNECTION, options: { folder: 'Shared', backup: ['Papers', 'Photos'] }, boundBy: 'owner' });
    expect((await w.putBackup('Papers')).status).toBe(400);
    expect((await world({ manager: false, prior: w.source() }).putBackup([])).status).toBe(403);
  });

  it('has backup folders only in an S3 space', async () => {
    const w = world({ manager: true, prior: { provider: 'canopy.a3doc', connectionId: CONNECTION, account: 'ACME', folder: '', canUpload: true, boundAt: 'then' } });
    expect((await w.putBackup([])).status).toBe(409);
    expect(await (await w.app.request('/api/source/status')).json()).toMatchObject({ backup: null });
  });

  it('puts a replaced bucket back with its own backup folders when the new account fails to bind', async () => {
    const prior: DriveSource = { provider: 'canopy.s3', connectionId: OTHER, account: 'nas/old', folder: 'Old', canUpload: true, boundAt: 'then' };
    const w = world({ manager: true, prior, backups: { [OTHER]: ['Keep'] }, refuse: { path: '/internal/connections/bind', status: 500, error: undefined as unknown as string, connectionIds: [CONNECTION] } });
    expect((await w.connect()).status).toBe(502);
    expect(w.calls.at(-1)).toMatchObject({ path: '/internal/connections/bind', body: { connectionId: OTHER, options: { folder: 'Old', backup: ['Keep'] } } });
  });
});

it('connects the space to its own connection, bound to its folder, and records what the connector found', async () => {
  const w = world({ manager: true });
  const res = await w.connect();
  expect(res.status).toBe(200);
  // The first sync starts at once, after the source is recorded.
  expect(w.calls.map((c) => c.path)).toEqual(['/internal/connections/upsert', '/internal/connections/bind', '/internal/connections/sync']);
  expect(w.calls[2]!.body).toMatchObject({ tenantId, scopeId, provider: 'canopy.a3doc' });
  expect(w.calls[0]!.body).toMatchObject({ tenantId, scopeId, provider: 'canopy.a3doc', owner: 'scope', externalAccountRef: 'ACME', createdBy: 'owner', secret: { companyCode: 'ACME', user: 'ana', password: 'pw' } });
  expect(w.calls[1]!.body).toMatchObject({ connectionId: CONNECTION, options: { folder: 'Facturas/2026' }, boundBy: 'owner' });
  expect(w.source()).toMatchObject({ connectionId: CONNECTION, account: 'ACME', folder: 'Facturas/2026', canUpload: true });
  // The password goes to the relay and nowhere else.
  expect(JSON.stringify(w.invoke.mock.calls)).not.toContain('"pw"');
  expect(await (await w.app.request('/api/source/status')).json()).toMatchObject({ source: { account: 'ACME' }, binding: { status: 'active', lastError: null } });
});

it('unbinds another account before binding the new one, and disconnects', async () => {
  const w = world({ manager: true, prior: { provider: 'canopy.a3doc', connectionId: OTHER, account: 'OLD', folder: '', canUpload: false, boundAt: 'then' } });
  await w.connect();
  expect(w.calls.map((c) => [c.path, c.body.connectionId])).toEqual([
    ['/internal/connections/upsert', undefined], ['/internal/connections/unbind', OTHER], ['/internal/connections/bind', CONNECTION],
    ['/internal/connections/sync', undefined],
  ]);
  expect((await w.app.request('/api/source', { method: 'DELETE' })).status).toBe(204);
  expect(w.calls.at(-1)).toMatchObject({ path: '/internal/connections/unbind', body: { connectionId: CONNECTION, unboundBy: 'owner' } });
  expect(w.source()).toBeNull();
});

it('refuses a non-manager before reaching the platform, and passes on what a3doc refused', async () => {
  const member = world();
  expect((await member.connect()).status).toBe(403);
  expect(member.calls).toEqual([]);
  expect((await world({ manager: true }).connect({ companyCode: 'ACME' })).status).toBe(400);
  const refused = world({ manager: true, refuse: { path: '/internal/connections/bind', status: 409, error: "no a3doc folder at 'Nope'" } });
  const res = await refused.connect();
  expect(res.status).toBe(409);
  expect(await res.text()).toContain("no a3doc folder at 'Nope'");
  expect(refused.source()).toBeNull();
});

it('answers why an S3 address did not connect in the connector’s words alone', async () => {
  const words = 'Canopy may not connect to nas.example.com yet. The request was stopped before it left Canopy, so the storage was never asked.';
  const w = world({ manager: true, refuse: { path: '/internal/connections/bind', status: 422, error: `the canopy.s3 connector refused the binding: ${words}` } });
  const res = await w.connect(NAS);
  expect(res.status).toBe(422);
  expect(await res.text()).toBe(words);
  expect(w.source()).toBeNull();
});

it('names the relay call and its status when the platform answers something other than a refusal', async () => {
  const crashed = world({ manager: true, refuse: { path: '/internal/connections/bind', status: 500, error: undefined as unknown as string } });
  const res = await crashed.connect();
  expect(res.status).toBe(502);
  expect(await res.text()).toContain(`the platform refused to bind connection ${CONNECTION} (500): unknown error`);
  expect(crashed.source()).toBeNull();
});

it('puts the previous account back when binding its replacement fails', async () => {
  const prior: DriveSource = { provider: 'canopy.a3doc', connectionId: OTHER, account: 'OLD', folder: 'Viejo', canUpload: false, boundAt: 'then' };
  const w = world({ manager: true, prior, refuse: { path: '/internal/connections/bind', status: 500, error: undefined as unknown as string, connectionIds: [CONNECTION] } });
  expect((await w.connect()).status).toBe(502);
  expect(w.calls.map((c) => [c.path, c.body.connectionId])).toEqual([
    ['/internal/connections/upsert', undefined], ['/internal/connections/unbind', OTHER],
    ['/internal/connections/bind', CONNECTION], ['/internal/connections/bind', OTHER],
  ]);
  expect(w.calls.at(-1)!.body).toMatchObject({ options: { folder: 'Viejo' } });
  expect(w.source()).toEqual(prior);
});

it('records no source when neither the replacement nor the previous account binds', async () => {
  const prior: DriveSource = { provider: 'canopy.a3doc', connectionId: OTHER, account: 'OLD', folder: '', canUpload: false, boundAt: 'then' };
  const w = world({ manager: true, prior, refuse: { path: '/internal/connections/bind', status: 500, error: undefined as unknown as string } });
  const res = await w.connect();
  expect(res.status).toBe(502);
  expect(await res.text()).toContain(`bind connection ${CONNECTION} (500)`);
  expect(w.source()).toBeNull();
  expect(await (await w.app.request('/api/source/status')).json()).toEqual({ source: null, binding: null, report: null, signIn: null });
});

it('connects even when the first sync cannot be started', async () => {
  const w = world({ manager: true, refuse: { path: '/internal/connections/sync', status: 503, error: 'busy' } });
  expect((await w.connect()).status).toBe(200);
  expect(w.source()).toMatchObject({ connectionId: CONNECTION });
});

it('syncs now: answers what the poll of this space did, and says when it is too soon', async () => {
  const sync = (w: ReturnType<typeof world>) => w.app.request('/api/source/sync', { method: 'POST' });
  const member = world();
  expect((await sync(member)).status).toBe(403);
  expect(member.calls).toEqual([]);
  expect((await sync(world({ manager: true }))).status).toBe(409);

  const prior: DriveSource = { provider: 'canopy.a3doc', connectionId: CONNECTION, account: 'ACME', folder: '', canUpload: false, boundAt: 'then' };
  const w = world({ manager: true, prior });
  const res = await sync(w);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ outcome: 'landed', at: '2026-10-31T10:00:00.000Z', pending: false });
  expect(w.calls.at(-1)).toMatchObject({ path: '/internal/connections/sync', body: { provider: 'canopy.a3doc' } });

  const soon = world({ manager: true, prior, refuse: { path: '/internal/connections/sync', status: 429, error: 'polled in the last minute' } });
  const refused = await sync(soon);
  expect(refused.status).toBe(429);
  expect(await refused.text()).toContain('less than a minute ago');
});

it('connects a Qonto account with its API key, mirroring the whole account', async () => {
  const w = world({ manager: true });
  const res = await w.connect({ provider: 'canopy.qonto', login: 'acme-1234', secretKey: 'the-key' });
  expect(res.status).toBe(200);
  expect(w.calls[0]!.body).toMatchObject({ provider: 'canopy.qonto', label: 'Qonto acme-1234', externalAccountRef: 'acme-1234', secret: { login: 'acme-1234', secretKey: 'the-key' } });
  expect(w.calls[1]!.body).toMatchObject({ options: { folder: '' } });
  expect(w.calls[2]!.body).toMatchObject({ provider: 'canopy.qonto' });
  expect(w.source()).toMatchObject({ provider: 'canopy.qonto', account: 'acme-1234' });
  // The key goes to the relay and nowhere else.
  expect(JSON.stringify(w.invoke.mock.calls)).not.toContain('the-key');
});

it('asks for both Qonto fields, and syncs the provider the space is on', async () => {
  const w = world({ manager: true });
  const res = await w.connect({ provider: 'canopy.qonto', login: 'acme-1234' });
  expect(res.status).toBe(400);
  expect(await res.text()).toContain('Qonto login and secret key');
  const on = world({ manager: true, prior: { provider: 'canopy.qonto', connectionId: CONNECTION, account: 'acme-1234', folder: '', canUpload: false, boundAt: 'then' } });
  expect((await on.app.request('/api/source/sync', { method: 'POST' })).status).toBe(200);
  expect(on.calls.at(-1)).toMatchObject({ path: '/internal/connections/sync', body: { provider: 'canopy.qonto' } });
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
      relay: () => ({ controlPlaneUrl: 'https://cp.example', platformSecret: 'secret', tenantId, scopeId, fetchImpl }),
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

describe('replacing an S3 bucket', () => {
  const prior: DriveSource = { provider: 'canopy.s3', connectionId: OTHER, account: 'nas/old', folder: 'Old', canUpload: true, boundAt: 'then' };

  it('stops before unbinding when the platform cannot say which folders the old bucket backs up', async () => {
    const w = world({ manager: true, prior, refuse: { path: '/internal/connections/bindings', status: 500, error: 'down' } });
    expect((await w.connect()).status).toBe(502);
    expect(w.calls.map((c) => c.path)).toEqual(['/internal/connections/upsert', '/internal/connections/bindings']);
    expect(w.source()).toEqual(prior);
  });

  it('puts an old bucket the platform no longer lists back copying nothing, never everything', async () => {
    const w = world({ manager: true, prior, unlisted: [OTHER], refuse: { path: '/internal/connections/bind', status: 500, error: undefined as unknown as string, connectionIds: [CONNECTION] } });
    expect((await w.connect()).status).toBe(502);
    expect(w.calls.at(-1)).toMatchObject({ path: '/internal/connections/bind', body: { connectionId: OTHER, options: { folder: 'Old', backup: [] } } });
  });
});

describe('signing in to a3doc', () => {
  const LOGIN = { companyCode: 'ACME', user: 'ana', password: 'long-password', folder: 'Facturas/2026' };
  const ADDRESS = 'https://a3doc.wolterskluwer.es/mfa/success?mfaCompletionId=done-123456';
  const wantsCode = (method: string, body: Record<string, unknown>) =>
    method === 'LoginMfaBegin' ? { errorCode: 0, mfaStatus: 2, MfaUiUrl: 'https://mfa.wolterskluwer.es/challenge/1' }
    : body.mfaCompletionId === 'done-123456' ? { errorCode: 0, token: 'the-session-token' } : { errorCode: 98, errorMessage: 'C\u00f3digo' };

  it('hands over a3doc\'s page when it wants a code, and stores nothing yet', async () => {
    const w = world({ manager: true, a3doc: wantsCode });
    const res = await w.connect(LOGIN);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ mfa: { url: 'https://mfa.wolterskluwer.es/challenge/1', attempt: 'attempt-1' } });
    expect(w.calls).toEqual([]);
    expect(w.source()).toBeNull();
  });

  it('finishes with the address the person pasted, and stores the session only with the platform', async () => {
    const w = world({ manager: true, a3doc: wantsCode });
    const res = await w.connect({ ...LOGIN, mfaAddress: ADDRESS, attempt: 'attempt-1' });
    expect(res.status).toBe(200);
    expect(w.a3docCalls).toMatchObject([{ method: 'LoginMfaComplete', body: { mfaCompletionId: 'done-123456', mfaStatus: 2 } }]);
    const { secret } = w.calls[0]!.body as { secret: Record<string, string> };
    expect(secret).toEqual({ companyCode: 'ACME', user: 'ana', password: 'long-password', sessionToken: 'the-session-token', sessionKey: expect.any(String) });
    expect(w.calls.map((c) => c.path)).toEqual(['/internal/connections/upsert', '/internal/connections/bind', '/internal/connections/sync']);
    const elsewhere = JSON.stringify([w.calls.slice(1), w.invoke.mock.calls, await res.json()]);
    for (const value of ['the-session-token', 'long-password', 'done-123456', secret.sessionKey!]) expect(elsewhere).not.toContain(value);
  });

  it('says in plain words what went wrong, without storing anything', async () => {
    const cases: [unknown, (method: string, body: Record<string, unknown>) => unknown, string][] = [
      [{ ...LOGIN, mfaAddress: 'https://a3doc.wolterskluwer.es/mfa/error' }, wantsCode, 'could not confirm the code'],
      [{ ...LOGIN, mfaAddress: 'https://a3doc.wolterskluwer.es/' }, wantsCode, 'not the address of a3doc\u2019s last page'],
      [{ ...LOGIN, mfaAddress: '' }, wantsCode, 'not the address of a3doc\u2019s last page'],
      [{ ...LOGIN, mfaAddress: 'done-123456', attempt: 'attempt-1' }, wantsCode, 'not the address of a3doc\u2019s last page'],
      [{ ...LOGIN, mfaAddress: ADDRESS }, wantsCode, 'Start again'],
      [{ ...LOGIN, mfaAddress: ADDRESS.replace('done', 'old'), attempt: 'attempt-1' }, wantsCode, 'did not confirm the code'],
      [LOGIN, () => ({ errorCode: 4, errorMessage: 'Login incorrecto.' }), 'refused this user or password'],
    ];
    for (const [body, a3doc, message] of cases) {
      const w = world({ manager: true, a3doc });
      const res = await w.connect(body);
      expect(res.status).toBe(422);
      expect(await res.text()).toContain(message);
      expect(w.calls).toEqual([]);
    }
  });

  it('connects a login without MFA as before, and leaves one it cannot check to the platform', async () => {
    for (const a3doc of [() => ({ errorCode: 0, mfaStatus: 0 }), undefined]) {
      const w = world({ manager: true, ...(a3doc ? { a3doc } : {}) });
      expect((await w.connect(LOGIN)).status).toBe(200);
      expect(w.calls[0]!.body.secret).toEqual({ companyCode: 'ACME', user: 'ana', password: 'long-password', sessionKey: expect.any(String) });
    }
    const cut = world({ manager: true });
    expect((await cut.connect({ ...LOGIN, mfaAddress: ADDRESS, attempt: 'attempt-1' })).status).toBe(502);
    expect(cut.calls).toEqual([]);
  });

  it('never takes a session from the request, nor signs in for someone who may not manage the space', async () => {
    const w = world({ manager: true, a3doc: () => ({ errorCode: 0, mfaStatus: 0 }) });
    await w.connect({ ...LOGIN, sessionToken: 'planted', sessionKey: 'planted' });
    expect(JSON.stringify(w.calls)).not.toContain('planted');
    const member = world({ a3doc: wantsCode });
    expect((await member.connect(LOGIN)).status).toBe(403);
    expect(member.a3docCalls).toEqual([]);
  });

  it('tells the settings that the source needs a person', async () => {
    const signIn = { reason: 'mfa', since: '2026-12-16T10:00:00.000Z' };
    const w = world({ signIn, prior: { provider: 'canopy.a3doc', connectionId: CONNECTION, account: 'ACME', folder: '', canUpload: false, boundAt: 'then' } });
    expect(await (await w.app.request('/api/source/status')).json()).toMatchObject({ signIn });
  });
});
