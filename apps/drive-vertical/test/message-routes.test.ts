/**
 * Connecting GitHub to a person's inbox, end to end on the drive side: the real drive module on a
 * SQLite host, a fake platform relay, and a fake GitHub that only says who a token is. Every token
 * and name here is invented.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId, type PrincipalId } from '@substrat-run/contracts';
import { ulid, type FetchLike } from '@substrat-run/kernel';
import { problemResponse } from '@substrat-run/vertical-host';
import { driveManifest, driveModule } from '@canopy/scope-drive';
import { ROLES } from '@canopy/scope-drive/provision';
import { mountMessages, type InboxAccess, type MessageSource } from '../src/message-routes';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const MAYA_TOKEN = 'github_pat_synthetic_maya_0000000000';
const MAYA_WORK_TOKEN = 'github_pat_synthetic_maya_work_00000';
const SAM_TOKEN = 'github_pat_synthetic_sam_00000000000';
const ACCOUNTS: Record<string, { id: number; login: string }> = {
  [MAYA_TOKEN]: { id: 1001, login: 'maya-example' },
  [MAYA_WORK_TOKEN]: { id: 1002, login: 'maya-at-work' },
  [SAM_TOKEN]: { id: 2002, login: 'sam-sample' },
};

const SLACK_BOT = 'xoxb-synthetic-bot-0000000000';
const SLACK_MAYA = 'xoxp-synthetic-maya-000000000';
const SLACK_SAM = 'xoxp-synthetic-sam-0000000000';
const SLACK_ELSEWHERE = 'xoxp-synthetic-elsewhere-0000';
const SLACK: Record<string, Record<string, string>> = {
  [SLACK_BOT]: { team_id: 'T0SYNTH', team: 'Example Garden Club', user_id: 'U0BOT', bot_id: 'B0BOT' },
  [SLACK_MAYA]: { team_id: 'T0SYNTH', team: 'Example Garden Club', user_id: 'U0MAYA' },
  [SLACK_SAM]: { team_id: 'T0SYNTH', team: 'Example Garden Club', user_id: 'U0SAM' },
  [SLACK_ELSEWHERE]: { team_id: 'T0OTHER', team: 'Another Club', user_id: 'U0ELSE' },
};

/** GitHub and Slack, as far as a connect asks them: who is this token? */
const github = (async (url: string, init?: { headers?: Record<string, string> }) => {
  if (url.startsWith('https://slack.com/api/auth.test')) {
    const who = SLACK[(init?.headers?.authorization ?? '').replace(/^Bearer /, '')];
    return Response.json(who ? { ok: true, ...who } : { ok: false, error: 'invalid_auth' });
  }
  if (!url.endsWith('/user')) return new Response('not here', { status: 404 });
  const token = (init?.headers?.authorization ?? init?.headers?.Authorization ?? '').replace(/^Bearer /, '');
  const account = ACCOUNTS[token];
  return account ? Response.json({ ...account, name: null }) : Response.json({ message: 'Bad credentials' }, { status: 401 });
}) as unknown as FetchLike;

async function world(options: { relayRefuses?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'message-routes-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'msg', name: 'Messages' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  const inboxScope = async (owner: PrincipalId) => {
    const id = scopeId.parse(ulid());
    await host.provisionScope(staff, { tenantId: t, scopeId: id, vertical: 'drive' });
    await host.admin.activateScope(staff, t, id);
    await host.admin.assignRole(staff, { principalId: owner, roleKey: 'owner', node: { tenantId: t, scopeId: id } });
    return id;
  };
  const maya = principalId.parse(ulid()), sam = principalId.parse(ulid());
  const mayaInbox = await inboxScope(maya), samInbox = await inboxScope(sam);
  // Maya made Sam an owner of her inbox too: the strongest role there is, and still not hers to read.
  await host.admin.assignRole(staff, { principalId: sam, roleKey: 'owner', node: { tenantId: t, scopeId: mayaInbox } });

  /** The platform's connection relay: one connection per (scope, account), as the platform keys them. */
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const relay = { refuses: options.relayRefuses };
  const connections = new Map<string, string>();
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname, body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ path, body });
    if (relay.refuses === path) return Response.json({ error: 'refused for the test' }, { status: 422 });
    switch (path) {
      case '/internal/connections/upsert': {
        const key = `${String(body.scopeId)}:${String(body.externalAccountRef)}`;
        if (!connections.has(key)) connections.set(key, ulid());
        return Response.json({ connectionId: connections.get(key), created: true, granted: [] });
      }
      case '/internal/connections/bind': return Response.json({ connectionId: body.connectionId, scopeId: body.scopeId, options: body.options, boundAt: '2026-12-17T10:00:00.000Z' });
      case '/internal/connections/unbind': return Response.json({ connectionId: body.connectionId, scopeId: body.scopeId, unbound: true });
      case '/internal/connections/sync': return Response.json({ bindings: [...connections.values()].map((connectionId) => ({ connectionId, outcome: 'landed', at: '2026-12-17T10:00:00.000Z', pending: false })) });
    }
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;

  const people = { maya: { principal: maya, inbox: mayaInbox }, sam: { principal: sam, inbox: samInbox } };
  type Who = keyof typeof people;
  /** Which inbox a request reaches: `x-as` says who is asking, `x-into` lets a test aim at another's inbox. */
  const resolve = async (who: Who, into: Who): Promise<InboxAccess> => ({
    slug: `inbox-${into}`,
    scope: await host.getScope(people[who].principal, t, people[into].inbox),
    relay: () => ({ controlPlaneUrl: 'https://cp.example', platformSecret: 'platform-secret-for-tests', tenantId: t, scopeId: people[into].inbox, fetchImpl }),
  });
  const inboxRequests: string[] = [];
  const app = new Hono();
  // The worker answers a scope's refusal as its problem (403 for `permission_denied`), not a 500.
  app.onError((err, c) => problemResponse(c, err));
  mountMessages(app, {
    inbox: async (c) => {
      const who = (c.req.header('x-as') ?? 'maya') as Who;
      // An inbox claimed whose space the platform has not made (or failed to make).
      if (c.req.header('x-unmade')) return { slug: 'inbox-unmade', scope: null, relay: () => { throw new Error('no relay'); } };
      return resolve(who, (c.req.header('x-into') ?? who) as Who);
    },
    createInbox: async () => { inboxRequests.push('asked'); return { slug: 'inbox-unmade' }; },
    outbound: github,
    now: () => Date.now(),
  });

  const as = (who: Who, into: Who = who) => ({
    slack: (body: unknown) => app.request('/api/messages/slack', { method: 'POST', headers: { 'content-type': 'application/json', 'x-as': who, 'x-into': into }, body: JSON.stringify(body) }),
    connect: (body: unknown) => app.request('/api/messages/github', { method: 'POST', headers: { 'content-type': 'application/json', 'x-as': who, 'x-into': into }, body: JSON.stringify(body) }),
    remove: (id: string, keep = false) => app.request(`/api/messages/sources/${id}${keep ? '?keep=1' : ''}`, { method: 'DELETE', headers: { 'x-as': who, 'x-into': into } }),
    sync: () => app.request('/api/messages/sync', { method: 'POST', headers: { 'x-as': who, 'x-into': into } }),
    sources: async () => (await (await resolve(who, into)).scope!.invoke<{ sources: MessageSource[] }>('drive/message-sources', {})).sources,
  });
  return { app, calls, as, people, relay, inboxRequests };
}

describe('connecting GitHub', () => {
  it('asks GitHub whose token it is, stores it keyed on that account, records the source and binds it', async () => {
    const w = await world();
    const res = await w.as('maya').connect({ token: MAYA_TOKEN, backfillDays: 30 });
    expect(res.status).toBe(200);
    const source = await res.json() as MessageSource;
    expect(source).toMatchObject({ provider: 'canopy.github', state: 'active' });
    const upsert = w.calls.find((c) => c.path === '/internal/connections/upsert')!;
    expect(upsert.body).toMatchObject({ provider: 'canopy.github', owner: 'scope', externalAccountRef: '1001', label: 'GitHub @maya-example', secret: { token: MAYA_TOKEN } });
    const bind = w.calls.find((c) => c.path === '/internal/connections/bind')!;
    expect(bind.body).toMatchObject({ connectionId: source.connection_id, options: { backfillFrom: expect.any(String) } });
    expect(Date.parse(String((bind.body.options as { backfillFrom: string }).backfillFrom))).toBeLessThan(Date.now() - 29 * 86_400_000);
    // The token goes to the platform's store and nowhere else: not into the scope.
    expect(JSON.stringify(await w.as('maya').sources())).not.toContain(MAYA_TOKEN);
  });

  it('keeps two GitHub accounts of one person apart, and connecting one again is the same source', async () => {
    const w = await world();
    const home = await (await w.as('maya').connect({ token: MAYA_TOKEN })).json() as MessageSource;
    const work = await (await w.as('maya').connect({ token: MAYA_WORK_TOKEN })).json() as MessageSource;
    expect(work.connection_id).not.toBe(home.connection_id);
    const again = await (await w.as('maya').connect({ token: MAYA_TOKEN })).json() as MessageSource;
    expect(again.id).toBe(home.id);
    expect(await w.as('maya').sources()).toHaveLength(2);
  });

  it('refuses a token GitHub refuses, an installation token, and nonsense, storing nothing', async () => {
    const w = await world();
    expect((await w.as('maya').connect({ token: 'github_pat_synthetic_unknown_000000' })).status).toBe(422);
    const installation = await w.as('maya').connect({ token: 'ghs_synthetic_installation_token_000' });
    expect(installation.status).toBe(400);
    expect(await installation.text()).toContain('installation token');
    expect((await w.as('maya').connect({ token: 'short' })).status).toBe(400);
    expect(w.calls).toEqual([]);
  });

  it('puts a disconnected account back as it was when connecting it again fails to bind', async () => {
    const w = await world();
    const kept = await (await w.as('maya').connect({ token: MAYA_TOKEN })).json() as MessageSource;
    const erased = await (await w.as('maya').connect({ token: MAYA_WORK_TOKEN })).json() as MessageSource;
    await w.as('maya').remove(kept.id, true);
    await w.as('maya').remove(erased.id);
    w.relay.refuses = '/internal/connections/bind';
    expect((await w.as('maya').connect({ token: MAYA_TOKEN })).status).toBe(422);
    expect((await w.as('maya').connect({ token: MAYA_WORK_TOKEN })).status).toBe(422);
    const sources = await w.as('maya').sources();
    expect(sources.find((s) => s.id === kept.id)).toMatchObject({ state: 'disconnected', erased_at: null });
    expect(sources.find((s) => s.id === erased.id)).toMatchObject({ state: 'disconnected', erased_at: expect.any(String) });
    // One already active stays active when connecting it again fails.
    w.relay.refuses = undefined;
    await w.as('maya').connect({ token: MAYA_TOKEN });
    w.relay.refuses = '/internal/connections/bind';
    expect((await w.as('maya').connect({ token: MAYA_TOKEN })).status).toBe(422);
    expect((await w.as('maya').sources()).find((s) => s.id === kept.id)).toMatchObject({ state: 'active' });
  });

  it('asks for an inbox again while it is not made, so a failed request can be recovered', async () => {
    const w = await world();
    const ask = () => w.app.request('/api/messages/inbox', { method: 'POST', headers: { 'x-unmade': '1' } });
    expect(await (await ask()).json()).toEqual({ inbox: { slug: 'inbox-unmade', ready: false } });
    await ask();
    expect(w.inboxRequests).toEqual(['asked', 'asked']);
    // A made inbox is not asked for again.
    expect(await (await w.app.request('/api/messages/inbox', { method: 'POST' })).json()).toEqual({ inbox: { slug: 'inbox-maya', ready: true } });
    expect(w.inboxRequests).toHaveLength(2);
  });

  it('takes the source back when the platform will not bind it', async () => {
    const w = await world({ relayRefuses: '/internal/connections/bind' });
    expect((await w.as('maya').connect({ token: MAYA_TOKEN })).status).toBe(422);
    expect(await w.as('maya').sources()).toMatchObject([{ state: 'disconnected', erased_at: expect.any(String) }]);
  });
});

describe('disconnecting and syncing', () => {
  it('unbinds and erases by default, or keeps the messages when asked', async () => {
    const w = await world();
    const home = await (await w.as('maya').connect({ token: MAYA_TOKEN })).json() as MessageSource;
    const work = await (await w.as('maya').connect({ token: MAYA_WORK_TOKEN })).json() as MessageSource;
    expect(await (await w.as('maya').remove(home.id)).json()).toMatchObject({ state: 'disconnected', erased_at: expect.any(String) });
    expect(await (await w.as('maya').remove(work.id, true)).json()).toMatchObject({ state: 'disconnected', erased_at: null });
    expect(w.calls.filter((c) => c.path === '/internal/connections/unbind').map((c) => c.body.connectionId)).toEqual([home.connection_id, work.connection_id]);
  });

  it('polls each connected provider once, and says when the platform polled it within the minute', async () => {
    const w = await world();
    const source = await (await w.as('maya').connect({ token: MAYA_TOKEN })).json() as MessageSource;
    expect(await (await w.as('maya').sync()).json()).toEqual({ synced: [{ sourceId: source.id, outcome: 'landed' }] });
    expect(w.calls.filter((c) => c.path === '/internal/connections/sync').at(-1)!.body).toMatchObject({ provider: 'canopy.github' });
  });
});

describe('a second person', () => {
  it('cannot see, remove or sync Maya\'s account, even as an owner of her inbox', async () => {
    const w = await world();
    const mine = await (await w.as('maya').connect({ token: MAYA_TOKEN })).json() as MessageSource;
    const before = w.calls.length;
    expect(await w.as('sam', 'maya').sources()).toEqual([]);
    expect((await w.as('sam', 'maya').remove(mine.id)).status).toBe(404);
    expect(await (await w.as('sam', 'maya').sync()).json()).toEqual({ synced: [] });
    expect(w.calls.length).toBe(before);
    expect(await w.as('maya').sources()).toMatchObject([{ id: mine.id, state: 'active' }]);
  });

  it('connects their own account as theirs alone, which Maya then cannot see', async () => {
    const w = await world();
    await w.as('maya').connect({ token: MAYA_TOKEN });
    const sams = await (await w.as('sam').connect({ token: SAM_TOKEN })).json() as MessageSource;
    expect(await w.as('sam').sources()).toMatchObject([{ id: sams.id }]);
    expect((await w.as('maya').sources()).map((s) => s.id)).not.toContain(sams.id);
    // Maya holds no role in Sam's inbox at all: the scope refuses her before any source is looked at.
    expect((await w.as('maya', 'sam').remove(sams.id)).status).toBe(403);
    expect(await w.as('sam').sources()).toMatchObject([{ id: sams.id, state: 'active' }]);
  });
});

describe('connecting Slack', () => {
  it('keys the connection on the workspace, keeps both tokens, and binds it', async () => {
    const w = await world();
    const res = await w.as('maya').slack({ botToken: SLACK_BOT, userToken: SLACK_MAYA, backfillDays: 30 });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ provider: 'canopy.slack', state: 'active' });
    expect(w.calls.find((c) => c.path === '/internal/connections/upsert')!.body).toMatchObject({
      provider: 'canopy.slack', owner: 'scope', externalAccountRef: 'T0SYNTH', label: 'Slack Example Garden Club',
      secret: { botToken: SLACK_BOT, userToken: SLACK_MAYA },
    });
    // Pasting again for the same workspace, without the user token, replaces the tokens on the same source.
    const again = await (await w.as('maya').slack({ botToken: SLACK_BOT })).json() as MessageSource;
    expect(w.calls.filter((c) => c.path === '/internal/connections/upsert').at(-1)!.body.secret).toEqual({ botToken: SLACK_BOT });
    expect(await w.as('maya').sources()).toEqual([expect.objectContaining({ id: again.id })]);
  });

  it('refuses a user token from another workspace, a user token as the bot token, and a refused token', async () => {
    const w = await world();
    expect((await w.as('maya').slack({ botToken: SLACK_BOT, userToken: SLACK_ELSEWHERE })).status).toBe(422);
    expect((await w.as('maya').slack({ botToken: SLACK_MAYA })).status).toBe(400);
    expect((await w.as('maya').slack({ botToken: 'xoxb-synthetic-unknown-0000' })).status).toBe(422);
    expect(w.calls).toEqual([]);
  });

  it('gives two people in one workspace two connections, each reading only their own', async () => {
    const w = await world();
    const mayas = await (await w.as('maya').slack({ botToken: SLACK_BOT, userToken: SLACK_MAYA })).json() as MessageSource;
    const sams = await (await w.as('sam').slack({ botToken: SLACK_BOT, userToken: SLACK_SAM })).json() as MessageSource;
    expect(sams.connection_id).not.toBe(mayas.connection_id);
    expect((await w.as('maya').sources()).map((s) => s.id)).toEqual([mayas.id]);
    expect(await w.as('sam', 'maya').sources()).toEqual([]);
  });
});
