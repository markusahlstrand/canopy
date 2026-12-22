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
import { githubMessagesConnectorDefinition } from '@canopy/connector-github-messages';
import type { GithubAccountStatus, GithubAsk } from '../src/github-accounts';
import { mountMessages, type InboxAccess, type MessageSource } from '../src/message-routes';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const MAYA_TOKEN = 'github_pat_synthetic_maya_0000000000';
const MAYA_WORK_TOKEN = 'github_pat_synthetic_maya_work_00000';
const SAM_TOKEN = 'github_pat_synthetic_sam_00000000000';
/** `repos` are what the token lists: `owner/private…` is private, anything else public. */
const ACCOUNTS: Record<string, { id: number; login: string; repos?: string[]; expires?: string; refused?: boolean }> = {
  [MAYA_TOKEN]: { id: 1001, login: 'maya-example' },
  [MAYA_WORK_TOKEN]: { id: 1002, login: 'maya-at-work' },
  [SAM_TOKEN]: { id: 2002, login: 'sam-sample' },
};

const OWNERS: Record<string, number> = { 'example-home': 51, 'example-garden': 52, 'example-club': 53 };
const repoNamed = (full_name: string, i: number) => {
  const [login, name] = full_name.split('/') as [string, string];
  return { id: i, node_id: `R_${full_name}`, full_name, html_url: `https://github.com/${full_name}`, private: name.startsWith('private'), owner: { id: OWNERS[login], login } };
};
/** More of Maya's tokens, added by the tests that need them; `ACCOUNTS` is put back after each. */
const GARDEN_TOKEN = 'github_pat_synthetic_garden_00000000', GARDEN_RENEWED = 'github_pat_synthetic_garden_renewed_0', CLUB_TOKEN = 'github_pat_synthetic_club_0000000000', CLASSIC_TOKEN = 'ghp_synthetic_classic_000000000000';
const BEFORE = structuredClone(ACCOUNTS);
afterEach(() => { for (const key of Object.keys(ACCOUNTS)) delete ACCOUNTS[key]; Object.assign(ACCOUNTS, structuredClone(BEFORE)); });
const maya = (repos: string[], more: { expires?: string; refused?: boolean } = {}) => ({ id: 1001, login: 'maya-example', repos, ...more });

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

/** Sites to follow, by address. */
const FEED = 'https://garden.example/feed.xml';
const FEEDS: Record<string, () => Response> = {
  [FEED]: () => new Response('<rss><channel><title>Garden Weekly</title><item><title>One</title><guid>1</guid></item></channel></rss>'),
  'https://garden.example/': () => new Response('<link rel="alternate" type="application/rss+xml" href="/feed.xml">'),
  'https://plain.example/': () => new Response('<p>No feed here</p>'),
  'https://held.example/': () => new Response('{}', { status: 403, headers: { 'x-substrat-egress': 'refused' } }),
};

/** GitHub and Slack, as far as a connect asks them: who is this token? */
const github = (async (url: string, init?: { headers?: Record<string, string> }) => {
  if (FEEDS[url]) return FEEDS[url]!();
  if (url.startsWith('https://slack.com/api/auth.test')) {
    const who = SLACK[(init?.headers?.authorization ?? '').replace(/^Bearer /, '')];
    return Response.json(who ? { ok: true, ...who } : { ok: false, error: 'invalid_auth' });
  }
  const token = (init?.headers?.authorization ?? init?.headers?.Authorization ?? '').replace(/^Bearer /, '');
  const path = new URL(url).pathname;
  const account = ACCOUNTS[token];
  if (!account || account.refused) return Response.json({ message: 'Bad credentials' }, { status: 401 });
  const headers: Record<string, string> = account.expires ? { 'github-authentication-token-expiration': account.expires } : {};
  if (path === '/user') return Response.json({ id: account.id, login: account.login, name: null }, { headers });
  if (path === '/user/repos') return Response.json((account.repos ?? ['example-home/private']).map(repoNamed), { headers });
  const owner = /^\/users\/(.+)$/.exec(path)?.[1];
  if (owner && OWNERS[owner]) return Response.json({ id: OWNERS[owner], login: owner });
  return new Response('not here', { status: 404 });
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
  const relay: { refuses?: string; down?: boolean } = { refuses: options.relayRefuses };
  const connections = new Map<string, string>();
  /** What it holds of each: the sealed token, the binding as the connector's own `bind` answered it, its sweeps. */
  const held = new Map<string, { provider: string; secret: Record<string, string>; declared?: Record<string, unknown>; options?: Record<string, unknown>; boundAt?: string; ok?: string; failed?: string }>();
  const def = githubMessagesConnectorDefinition();
  let tick = Date.now();
  const at = () => new Date(tick += 1000).toISOString();
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname, body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ path, body });
    if (relay.refuses === path) return Response.json({ error: 'refused for the test' }, { status: 422 });
    switch (path) {
      case '/internal/connections/upsert': {
        const key = `${String(body.scopeId)}:${String(body.externalAccountRef)}`;
        if (!connections.has(key)) connections.set(key, ulid());
        held.set(connections.get(key)!, { ...held.get(connections.get(key)!), provider: String(body.provider), secret: body.secret as Record<string, string> });
        return Response.json({ connectionId: connections.get(key), created: true, granted: [] });
      }
      case '/internal/connections/bind': {
        const row = held.get(String(body.connectionId))!;
        row.declared = { ...row.declared, ...(body.options as Record<string, unknown>) };
        row.options = row.provider === 'canopy.github' ? await def.bind!({ secret: row.secret, fetch: github } as never, row.declared) : row.declared;
        Object.assign(row, { boundAt: at(), ok: undefined, failed: undefined });
        return Response.json({ connectionId: body.connectionId, scopeId: body.scopeId, options: row.options, boundAt: row.boundAt });
      }
      case '/internal/connections/bindings': return Response.json({ bindings: [...held].filter(([id, row]) => row.options && [...connections].some(([key, value]) => value === id && key.startsWith(`${String(body.scopeId)}:`))).map(([connectionId, row]) => ({
        connectionId, provider: row.provider, status: row.failed ? 'error' : 'active', options: row.options, boundAt: row.boundAt, lastSyncedAt: row.ok ?? null, lastError: row.failed ? { at: row.failed, message: 'the binding did not land (reference SYNTHETIC)' } : null,
      })) });
      case '/internal/connections/unbind': held.set(String(body.connectionId), { ...held.get(String(body.connectionId))!, declared: undefined, options: undefined }); return Response.json({ connectionId: body.connectionId, scopeId: body.scopeId, unbound: true });
      case '/internal/connections/sync': return Response.json({ bindings: [...connections.values()].map((connectionId) => {
        const row = held.get(connectionId)!, refused = ACCOUNTS[row.secret.token ?? '']?.refused || relay.down;
        if (refused) row.failed = at(); else row.ok = at();
        return { connectionId, outcome: refused ? 'failed' : 'landed', at: at(), pending: false, ...(refused ? { error: 'the binding did not land (reference SYNTHETIC)' } : {}) };
      }) });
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
    follow: (url: unknown) => app.request('/api/messages/feeds', { method: 'POST', headers: { 'content-type': 'application/json', 'x-as': who, 'x-into': into }, body: JSON.stringify({ url }) }),
    slack: (body: unknown) => app.request('/api/messages/slack', { method: 'POST', headers: { 'content-type': 'application/json', 'x-as': who, 'x-into': into }, body: JSON.stringify(body) }),
    connect: (body: unknown) => app.request('/api/messages/github', { method: 'POST', headers: { 'content-type': 'application/json', 'x-as': who, 'x-into': into }, body: JSON.stringify(body) }),
    remove: (id: string, keep = false) => app.request(`/api/messages/sources/${id}${keep ? '?keep=1' : ''}`, { method: 'DELETE', headers: { 'x-as': who, 'x-into': into } }),
    github: async () => (await (await app.request('/api/messages/github', { headers: { 'x-as': who, 'x-into': into } })).json() as { accounts: GithubAccountStatus[] }).accounts,
    check: (id: string) => app.request(`/api/messages/github/${id}/check`, { method: 'POST', headers: { 'x-as': who, 'x-into': into } }),
    sync: () => app.request('/api/messages/sync', { method: 'POST', headers: { 'x-as': who, 'x-into': into } }),
    sources: async () => (await (await resolve(who, into)).scope!.invoke<{ sources: MessageSource[] }>('drive/message-sources', {})).sources,
  });
  /** Land into one of Maya's connections, as the platform does for the connector. */
  const land = async (connectionId: string, changes: unknown[]) => {
    const conn = principalId.parse(ulid());
    await host.admin.grant(staff, { principalId: conn, permission: 'drive:land-messages', node: { tenantId: t, scopeId: mayaInbox }, grantedBy: maya } as never);
    await (await host.getScope(conn, t, mayaInbox)).invoke('drive/land-message-changes', { connectionId, changes });
  };
  /** A connection as they were before tokens were told apart by owner: keyed on the user, no notes in its options. */
  const earlier = async (token: string) => {
    const connectionId = ulid();
    connections.set(`${mayaInbox}:1001`, connectionId);
    const backfillFrom = '2026-09-01T00:00:00.000Z';
    held.set(connectionId, { provider: 'canopy.github', secret: { token }, declared: { backfillFrom }, options: { backfillFrom }, boundAt: at() });
    const source = await (await host.getScope(maya, t, mayaInbox)).invoke<MessageSource>('drive/add-message-source', { connectionId, provider: 'canopy.github', backfillFrom });
    await land(connectionId, [{ change: 'source', accountRef: '1001', accountLabel: '@maya-example', receiverRef: '1001', receiverName: 'Maya Example' }, privateRepo('example-garden/private-beds')]);
    return source;
  };
  return { app, calls, as, people, relay, inboxRequests, held, land, earlier };
}

const privateRepo = (name: string) => ({ change: 'channel', externalId: `R_${name}`, kind: 'repo', name, visibility: 'private', audience: 'private-repo' });

describe('connecting GitHub', () => {
  it('asks GitHub whose token it is, stores it keyed on that account, records the source and binds it', async () => {
    const w = await world();
    const res = await w.as('maya').connect({ token: MAYA_TOKEN, backfillDays: 30 });
    expect(res.status).toBe(200);
    const source = await res.json() as MessageSource;
    expect(source).toMatchObject({ provider: 'canopy.github', state: 'active' });
    const upsert = w.calls.find((c) => c.path === '/internal/connections/upsert')!;
    expect(upsert.body).toMatchObject({ provider: 'canopy.github', owner: 'scope', externalAccountRef: '1001/51', label: 'GitHub @maya-example \u00b7 example-home', secret: { token: MAYA_TOKEN } });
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

describe('following a feed', () => {
  it('stores the feed a site names, as a connection keyed on the feed\'s address', async () => {
    const w = await world();
    const site = await (await w.as('maya').follow('garden.example')).json() as MessageSource;
    expect(site).toMatchObject({ provider: 'canopy.feed', state: 'active' });
    expect(w.calls.find((c) => c.path === '/internal/connections/upsert')!.body).toMatchObject({ provider: 'canopy.feed', externalAccountRef: FEED, label: 'Feed Garden Weekly', secret: { url: FEED } });
    // The feed's own address is the same feed, not a second one.
    expect((await (await w.as('maya').follow(FEED)).json() as MessageSource).id).toBe(site.id);
    expect(await w.as('maya').sources()).toHaveLength(1);
  });

  it('says why an address cannot be followed, and stores nothing', async () => {
    const w = await world();
    const refusal = async (url: unknown) => { const r = await w.as('maya').follow(url); return [r.status, await r.text()] as const; };
    for (const url of ['', 7, 'localhost', 'https://127.0.0.1/feed', 'https://nas.local/feed']) expect((await refusal(url))[0]).toBe(400);
    expect(await refusal('https://plain.example/')).toEqual([422, expect.stringContaining('There is no feed at plain.example')]);
    expect(await refusal('https://held.example/')).toEqual([422, expect.stringContaining('Canopy may not read held.example yet')]);
    expect(w.calls).toEqual([]);
    expect(await w.as('maya').sources()).toEqual([]);
  });
});

describe('one GitHub token per owner', () => {
  const upserts = (w: Awaited<ReturnType<typeof world>>) => w.calls.filter((c) => c.path === '/internal/connections/upsert').map((c) => c.body);
  const said = async (res: Response) => ((await res.json()) as { error?: string; detail?: string; title?: string });

  it('keeps a connection per owner for one GitHub user', async () => {
    const w = await world();
    ACCOUNTS[GARDEN_TOKEN] = maya(['example-garden/private-beds', 'example-club/open'], { expires: '2027-01-30 10:00:00 UTC' });
    ACCOUNTS[CLUB_TOKEN] = maya(['example-club/private-notes']);
    const garden = await (await w.as('maya').connect({ token: GARDEN_TOKEN })).json() as MessageSource;
    const club = await (await w.as('maya').connect({ token: CLUB_TOKEN })).json() as MessageSource;
    expect(club.connection_id).not.toBe(garden.connection_id);
    expect(upserts(w).map((u) => u.externalAccountRef)).toEqual(['1001/52', '1001/53']);
    expect(await w.as('maya').github()).toEqual([
      { sourceId: garden.id, owner: 'example-garden', ownerStated: false, otherOwner: null, expiresAt: '2027-01-30T10:00:00.000Z', refused: false, failing: false },
      { sourceId: club.id, owner: 'example-club', ownerStated: false, otherOwner: null, expiresAt: null, refused: false, failing: false },
    ]);
  });

  it('renews the token of the same owner on the same connection, from where it had read to', async () => {
    const w = await world();
    ACCOUNTS[GARDEN_TOKEN] = maya(['example-garden/private-beds'], { expires: '2026-12-20 10:00:00 UTC' });
    ACCOUNTS[GARDEN_RENEWED] = maya(['example-garden/private-beds']);
    const before = await (await w.as('maya').connect({ token: GARDEN_TOKEN })).json() as MessageSource;
    const from = w.held.get(before.connection_id)!.options!.backfillFrom;
    const after = await (await w.as('maya').connect({ token: GARDEN_RENEWED, backfillDays: 30 })).json() as MessageSource;
    expect(after.id).toBe(before.id);
    expect(w.held.get(before.connection_id)).toMatchObject({ secret: { token: GARDEN_RENEWED }, options: { backfillFrom: from } });
    // The old token's expiry does not stay behind.
    expect(await w.as('maya').github()).toMatchObject([{ expiresAt: null }]);
    // Asked to read further back, it does.
    await w.as('maya').connect({ token: GARDEN_RENEWED, backfillDays: 365 });
    expect(String(w.held.get(before.connection_id)!.options!.backfillFrom) < String(from)).toBe(true);
  });

  it('does not put another owner\'s, or another person\'s, token in place of one that works', async () => {
    const w = await world();
    ACCOUNTS[GARDEN_TOKEN] = maya(['example-garden/private-beds']);
    ACCOUNTS[CLUB_TOKEN] = maya(['example-club/private-notes']);
    ACCOUNTS[CLASSIC_TOKEN] = maya(['example-garden/private-beds', 'example-club/private-notes']);
    const garden = await (await w.as('maya').connect({ token: GARDEN_TOKEN })).json() as MessageSource;
    for (const [token, words] of [[CLUB_TOKEN, 'example-club'], [CLASSIC_TOKEN, 'every owner'], [MAYA_WORK_TOKEN, '@maya-at-work']] as const) {
      const res = await w.as('maya').connect({ token, replaces: garden.id, confirmed: true });
      expect(res.status).toBe(422);
      const problem = JSON.stringify(await said(res));
      expect(problem).toContain(words);
      expect(problem).not.toContain(token);
    }
    expect((await w.as('maya').connect({ token: CLUB_TOKEN, owner: 'example-garden' })).status).toBe(422);
    expect(upserts(w)).toHaveLength(1);
    expect(w.held.get(garden.connection_id)!.secret.token).toBe(GARDEN_TOKEN);
    // A classic token is a connection of its own.
    expect((await w.as('maya').connect({ token: CLASSIC_TOKEN })).status).toBe(200);
    expect(upserts(w).at(-1)!.externalAccountRef).toBe('1001/all');
  });

  it('asks which owner when GitHub shows only public repositories, or nothing yet', async () => {
    const w = await world();
    ACCOUNTS[CLUB_TOKEN] = maya(['example-club/open', 'example-garden/open']);
    ACCOUNTS[GARDEN_TOKEN] = maya([]);
    const asked = await w.as('maya').connect({ token: CLUB_TOKEN });
    expect(asked.status).toBe(202);
    expect(await asked.json()).toEqual({ ask: 'owner', login: 'maya-example', owners: ['maya-example', 'example-club', 'example-garden'], expected: null, reads: 'public' });
    expect(await (await w.as('maya').connect({ token: GARDEN_TOKEN })).json()).toMatchObject({ ask: 'owner', reads: 'nothing', owners: ['maya-example'] });
    expect(upserts(w)).toEqual([]);
    expect((await w.as('maya').connect({ token: GARDEN_TOKEN, owner: 'no-such-owner' })).status).toBe(422);
    const waiting = await (await w.as('maya').connect({ token: GARDEN_TOKEN, owner: '@example-garden' })).json() as MessageSource;
    expect(upserts(w).at(-1)!.externalAccountRef).toBe('1001/52');
    expect(await w.as('maya').github()).toMatchObject([{ owner: 'example-garden', ownerStated: true }]);
    // Approved since: GitHub shows the owner, and it is the one named.
    ACCOUNTS[GARDEN_TOKEN] = maya(['example-garden/private-beds']);
    expect(await (await w.as('maya').check(waiting.id)).json()).toMatchObject({ account: { owner: 'example-garden', ownerStated: false, otherOwner: null } });
    // Or it turns out to be for another.
    ACCOUNTS[CLUB_TOKEN] = maya(['example-club/open']);
    const wrong = await (await w.as('maya').connect({ token: CLUB_TOKEN, owner: 'example-home' })).json() as MessageSource;
    ACCOUNTS[CLUB_TOKEN] = maya(['example-club/private-notes']);
    expect(await (await w.as('maya').check(wrong.id)).json()).toMatchObject({ account: { owner: 'example-home', otherOwner: 'example-club' } });
  });

  it('asks before an unproven token replaces a connection, and never lets a waiting one erase what is read', async () => {
    const w = await world();
    ACCOUNTS[GARDEN_TOKEN] = maya(['example-garden/private-beds']);
    ACCOUNTS[GARDEN_RENEWED] = maya(['example-garden/open']);
    const garden = await (await w.as('maya').connect({ token: GARDEN_TOKEN })).json() as MessageSource;
    expect(await (await w.as('maya').connect({ token: GARDEN_RENEWED, owner: 'example-garden' })).json())
      .toEqual({ ask: 'replace', sourceId: garden.id, label: '@maya-example', owner: 'example-garden' } satisfies GithubAsk);
    await w.land(garden.connection_id, [privateRepo('example-garden/private-beds')]);
    const res = await w.as('maya').connect({ token: GARDEN_RENEWED, owner: 'example-garden', replaces: garden.id });
    expect(res.status).toBe(422);
    expect(JSON.stringify(await said(res))).toContain('once it is approved');
    expect(w.held.get(garden.connection_id)!.secret.token).toBe(GARDEN_TOKEN);
    ACCOUNTS[GARDEN_RENEWED] = maya(['example-garden/private-beds']);
    expect((await w.as('maya').connect({ token: GARDEN_RENEWED, replaces: garden.id })).status).toBe(200);
    expect(w.held.get(garden.connection_id)!.secret.token).toBe(GARDEN_RENEWED);
  });

  it('keeps a connection from before owners, learns its owner from its own token, and renews it in place', async () => {
    const w = await world();
    ACCOUNTS[GARDEN_TOKEN] = maya(['example-garden/private-beds']);
    ACCOUNTS[GARDEN_RENEWED] = maya(['example-garden/private-beds']);
    ACCOUNTS[CLUB_TOKEN] = maya(['example-club/private-notes']);
    const before = await w.earlier(GARDEN_TOKEN);
    expect(await w.as('maya').github()).toMatchObject([{ sourceId: before.id, owner: null, refused: false }]);
    // Another owner's token is a second connection, with no question: the first one's owner is known now.
    const club = await (await w.as('maya').connect({ token: CLUB_TOKEN })).json() as MessageSource;
    expect(club.id).not.toBe(before.id);
    expect(await w.as('maya').github()).toMatchObject([{ owner: 'example-garden' }, { owner: 'example-club' }]);
    const renewed = await (await w.as('maya').connect({ token: GARDEN_RENEWED })).json() as MessageSource;
    expect(renewed).toMatchObject({ id: before.id, channels: 1 });
    expect(upserts(w).at(-1)!.externalAccountRef).toBe('1001');
    expect(w.held.get(before.connection_id)!.options).toMatchObject({ backfillFrom: '2026-09-01T00:00:00.000Z', coverage: { login: 'example-garden' } });
    // It stays where it is: the next renewal finds the same one.
    expect((await (await w.as('maya').connect({ token: GARDEN_TOKEN })).json() as MessageSource).id).toBe(before.id);
  });

  it('asks whether a token is an earlier connection\'s when GitHub no longer takes the old one', async () => {
    const w = await world();
    ACCOUNTS[GARDEN_TOKEN] = maya([], { refused: true });
    ACCOUNTS[GARDEN_RENEWED] = maya(['example-garden/private-beds']);
    const before = await w.earlier(GARDEN_TOKEN);
    expect(await (await w.as('maya').connect({ token: GARDEN_RENEWED })).json()).toEqual({ ask: 'earlier', sourceId: before.id, label: '@maya-example', owner: 'example-garden' });
    expect(upserts(w)).toEqual([]);
    expect(await (await w.as('maya').connect({ token: GARDEN_RENEWED, replaces: before.id })).json()).toMatchObject({ ask: 'replace', sourceId: before.id });
    expect(await (await w.as('maya').connect({ token: GARDEN_RENEWED, replaces: before.id, confirmed: true })).json()).toMatchObject({ id: before.id });
    expect(await w.as('maya').github()).toMatchObject([{ owner: 'example-garden', refused: false }]);
  });

  it('does not make an earlier connection a second one for an owner that has one', async () => {
    const w = await world();
    ACCOUNTS[GARDEN_TOKEN] = maya([], { refused: true });
    ACCOUNTS[CLUB_TOKEN] = maya(['example-garden/private-beds']);
    ACCOUNTS[GARDEN_RENEWED] = maya(['example-garden/private-beds']);
    const before = await w.earlier(GARDEN_TOKEN);
    const added = await (await w.as('maya').connect({ token: CLUB_TOKEN, separate: true })).json() as MessageSource;
    const stored = upserts(w).length;
    const res = await w.as('maya').connect({ token: GARDEN_RENEWED, replaces: before.id, confirmed: true });
    expect(res.status).toBe(422);
    expect(JSON.stringify(await said(res))).toContain('already connected for example-garden');
    expect(upserts(w)).toHaveLength(stored);
    // On the one that has the owner, it is a renewal.
    expect(await (await w.as('maya').connect({ token: GARDEN_RENEWED, replaces: added.id })).json()).toMatchObject({ id: added.id });
  });

  it('says whose a token is when a failed read turns out to be another owner\'s token', async () => {
    const w = await world();
    ACCOUNTS[CLUB_TOKEN] = maya(['example-club/open']);
    const wrong = await (await w.as('maya').connect({ token: CLUB_TOKEN, owner: 'example-home' })).json() as MessageSource;
    ACCOUNTS[CLUB_TOKEN] = maya(['example-club/private-notes']);
    w.relay.down = true;
    expect(await (await w.as('maya').sync()).json()).toEqual({ synced: [{ sourceId: wrong.id, outcome: 'failed', error: 'GitHub shows this token is for example-club, not example-home. Replace it in Connections.' }] });
    expect(await w.as('maya').github()).toMatchObject([{ owner: 'example-home', otherOwner: 'example-club', refused: false }]);
  });

  it('adds it beside the earlier one when the person says it is another', async () => {
    const w = await world();
    ACCOUNTS[GARDEN_TOKEN] = maya([], { refused: true });
    ACCOUNTS[CLUB_TOKEN] = maya(['example-club/private-notes']);
    const before = await w.earlier(GARDEN_TOKEN);
    const added = await (await w.as('maya').connect({ token: CLUB_TOKEN, separate: true })).json() as MessageSource;
    expect(added.id).not.toBe(before.id);
    expect(await w.as('maya').sources()).toHaveLength(2);
  });

  it('says when GitHub refuses a token, tells that from an outage, and forgets it once the token is replaced', async () => {
    const w = await world();
    ACCOUNTS[GARDEN_TOKEN] = maya(['example-garden/private-beds'], { expires: '2026-12-20 10:00:00 UTC' });
    ACCOUNTS[GARDEN_RENEWED] = maya(['example-garden/private-beds']);
    const garden = await (await w.as('maya').connect({ token: GARDEN_TOKEN })).json() as MessageSource;
    w.relay.down = true;
    expect(await (await w.as('maya').sync()).json()).toEqual({ synced: [{ sourceId: garden.id, outcome: 'failed', error: 'the binding did not land (reference SYNTHETIC)' }] });
    expect(await w.as('maya').github()).toMatchObject([{ refused: false }]);
    w.relay.down = false;
    ACCOUNTS[GARDEN_TOKEN]!.refused = true;
    const binds = () => w.calls.filter((c) => c.path === '/internal/connections/bind').length;
    expect((await (await w.as('maya').sync()).json() as { synced: { error: string }[] }).synced[0]!.error).toContain('Replace it in Connections');
    expect(await w.as('maya').github()).toEqual([expect.objectContaining({ owner: 'example-garden', refused: true, expiresAt: '2026-12-20T10:00:00.000Z' })]);
    // Known now: the next failed read does not ask again.
    const asked = binds();
    await w.as('maya').sync();
    expect(binds()).toBe(asked);
    await w.as('maya').connect({ token: GARDEN_RENEWED, replaces: garden.id });
    expect(await w.as('maya').github()).toMatchObject([{ refused: false, failing: false }]);
  });

  it('shows and checks only the caller\'s own accounts, and never a token', async () => {
    const w = await world();
    const mine = await (await w.as('maya').connect({ token: MAYA_TOKEN })).json() as MessageSource;
    expect(await w.as('sam', 'maya').github()).toEqual([]);
    expect((await w.as('sam', 'maya').check(mine.id)).status).toBe(404);
    ACCOUNTS[SAM_TOKEN] = { id: 1001, login: 'maya-example', repos: ['example-home/private'] };
    expect((await w.as('sam', 'maya').connect({ token: SAM_TOKEN, replaces: mine.id })).status).toBe(404);
    expect(JSON.stringify(await w.as('maya').github())).not.toContain(MAYA_TOKEN);
  });
});
