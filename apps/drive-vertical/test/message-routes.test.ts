/**
 * Connecting GitHub to a person's inbox, end to end on the drive side: the real drive module on a
 * SQLite host, a fake platform (`fake-platform.ts`), and a fake GitHub that only says who a token is. Every token
 * and name here is invented.
 */
import { afterEach, describe, expect, it } from 'vitest';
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
import { connectors } from '../src/connectors';
import type { Connect } from '../src/connect-routes';
import type { GithubAccountStatus } from '../src/github-accounts';
import { mountMessages, type InboxAccess, type MessageSource } from '../src/message-routes';
import { fakePlatform } from './fake-platform';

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

async function world() {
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

  const platform = fakePlatform({ host, tenantId: t, definition: (p) => connectors.definition(p), fetch: github });
  platform.setFailing((c) => !!ACCOUNTS[c.secret.token ?? '']?.refused);
  const people = { maya: { principal: maya, inbox: mayaInbox }, sam: { principal: sam, inbox: samInbox } };
  type Who = keyof typeof people;
  /** Which inbox a request reaches: `x-as` says who is asking, `x-into` lets a test aim at another's inbox. */
  const resolve = async (who: Who, into: Who): Promise<InboxAccess> => ({
    slug: `inbox-${into}`,
    scope: await host.getScope(people[who].principal, t, people[into].inbox),
    relay: platform.relay(people[into].inbox),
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
    assistants: { read: async () => 'read', write: async () => { throw new Error('unexpected choice'); } },
    now: () => Date.now(),
  });

  const as = (who: Who, into: Who = who) => {
    const headers = { 'content-type': 'application/json', 'x-as': who, 'x-into': into };
    const start = (body: unknown) => app.request('/api/messages/connects', { method: 'POST', headers, body: JSON.stringify(body) });
    const connects = async () => (await (await app.request('/api/messages/connects', { headers })).json() as { connects: Connect[] }).connects;
    const sources = async () => (await (await resolve(who, into)).scope!.invoke<{ sources: MessageSource[] }>('drive/message-sources', {})).sources;
    return {
    start, connects, sources,
    /** The whole way: ask, type it into the form, and let the platform bind it. */
    connect: async (body: Record<string, unknown>, secret: Record<string, string>) => {
      const asked = await (await start(body)).json() as Connect;
      await platform.fill(people[into].inbox, asked.id, secret);
      await connects(); await platform.drain(people[into].inbox);
      const done = (await connects()).find((c) => c.id === asked.id)!;
      return { ...done, source: (await sources()).find((s) => s.id === done.sourceId) };
    },
    remove: (id: string, keep = false) => app.request(`/api/messages/sources/${id}${keep ? '?keep=1' : ''}`, { method: 'DELETE', headers: { 'x-as': who, 'x-into': into } }),
    github: async () => (await (await app.request('/api/messages/github', { headers: { 'x-as': who, 'x-into': into } })).json() as { accounts: GithubAccountStatus[] }).accounts,
    check: (id: string) => app.request(`/api/messages/github/${id}/check`, { method: 'POST', headers: { 'x-as': who, 'x-into': into } }),
    sync: () => app.request('/api/messages/sync', { method: 'POST', headers: { 'x-as': who, 'x-into': into } }),
    };
  };
  /** Land into one of Maya's connections, as the platform does for the connector. */
  const land = async (connectionId: string, changes: unknown[]) => {
    const conn = principalId.parse(ulid());
    await host.admin.grant(staff, { principalId: conn, permission: 'drive:land-messages', node: { tenantId: t, scopeId: mayaInbox }, grantedBy: maya } as never);
    await (await host.getScope(conn, t, mayaInbox)).invoke('drive/land-message-changes', { connectionId, changes });
  };
  const drain = (who: Who = 'maya') => platform.drain(people[who].inbox);
  return { app, as, people, platform, inboxRequests, land, drain };
}

const GITHUB = { provider: 'canopy.github' }, SLACK_ = { provider: 'canopy.slack' }, FOLLOW = { provider: 'canopy.feed' };
const token = (t: string) => ({ token: t });

describe('connecting GitHub', () => {
  it('sends the person to the platform\'s form, and never sees the token', async () => {
    const w = await world();
    const res = await w.as('maya').start({ ...GITHUB, backfillDays: 30 });
    expect(res.status).toBe(201);
    const asked = await res.json() as Connect;
    expect(asked).toMatchObject({ provider: 'canopy.github', state: 'form' });
    expect(asked.formUrl).toMatch(new RegExp(`^https://cp\\.example/connect-credential/[^/]+/${w.people.maya.inbox}/${asked.id}$`));
    await w.platform.fill(w.people.maya.inbox, asked.id, token(MAYA_TOKEN));
    expect(await w.as('maya').connects()).toMatchObject([{ id: asked.id, state: 'binding', formUrl: null }]);
    await w.drain();
    const [done] = await w.as('maya').connects();
    expect(done).toMatchObject({ state: 'done', sourceId: expect.any(String) });
    const [held] = [...w.platform.held.values()];
    expect(held!.options).toMatchObject({ account: '1001/51', accountLabel: 'GitHub @maya-example \u00b7 example-home', coverage: { login: 'example-home' } });
    expect(Date.parse(String(held!.options!.backfillFrom))).toBeLessThan(Date.now() - 29 * 86_400_000);
    // The first read starts at once.
    expect(w.platform.calls.some((c) => c.path === '/internal/connections/sync' && c.body.provider === 'canopy.github')).toBe(true);
    expect(JSON.stringify([w.platform.calls, await w.as('maya').sources(), await w.as('maya').connects()])).not.toContain(MAYA_TOKEN);
  });

  it('keeps a connection per account and owner, and refuses one that is there already', async () => {
    const w = await world();
    ACCOUNTS[GARDEN_TOKEN] = maya(['example-garden/private-beds', 'example-club/open'], { expires: '2027-01-30 10:00:00 UTC' });
    ACCOUNTS[CLUB_TOKEN] = maya(['example-club/private-notes']);
    const garden = await w.as('maya').connect(GITHUB, token(GARDEN_TOKEN)), club = await w.as('maya').connect(GITHUB, token(CLUB_TOKEN)), work = await w.as('maya').connect(GITHUB, token(MAYA_WORK_TOKEN));
    expect(new Set([garden, club, work].map((c) => c.source!.connection_id)).size).toBe(3);
    expect(await w.as('maya').github()).toEqual([
      { sourceId: garden.sourceId, owner: 'example-garden', ownerStated: false, otherOwner: null, expiresAt: '2027-01-30T10:00:00.000Z', refused: false, failing: false },
      { sourceId: club.sourceId, owner: 'example-club', ownerStated: false, otherOwner: null, expiresAt: null, refused: false, failing: false },
      expect.objectContaining({ sourceId: work.sourceId, owner: 'example-home' }),
    ]);
    expect(await w.as('maya').connect(GITHUB, token(GARDEN_TOKEN))).toMatchObject({ state: 'failed', error: expect.stringContaining('GitHub @maya-example \u00b7 example-garden is already connected') });
    expect((await w.as('maya').sources()).filter((s) => s.state === 'active')).toHaveLength(3);
  });

  it('stores nothing for a token GitHub refuses, and says so', async () => {
    const w = await world();
    expect(await w.as('maya').connect(GITHUB, token('github_pat_synthetic_unknown_000000'))).toMatchObject({ state: 'failed', error: expect.stringContaining('nothing was saved') });
    expect(await w.as('maya').sources()).toEqual([]);
    expect((await w.as('maya').start({ provider: 'canopy.nothing' })).status).toBe(400);
  });

  it('renews a token on the same connection, from where it had read to', async () => {
    const w = await world();
    ACCOUNTS[GARDEN_TOKEN] = maya(['example-garden/private-beds'], { expires: '2026-12-20 10:00:00 UTC' });
    ACCOUNTS[GARDEN_RENEWED] = maya(['example-garden/private-beds']);
    const before = await w.as('maya').connect({ ...GITHUB, backfillDays: 90 }, token(GARDEN_TOKEN));
    const held = () => w.platform.held.get(before.source!.connection_id)!;
    const from = held().options!.backfillFrom, given = held().options!.tokenAt;
    const after = await w.as('maya').connect({ ...GITHUB, sourceId: before.sourceId }, token(GARDEN_RENEWED));
    expect(after).toMatchObject({ state: 'done', sourceId: before.sourceId });
    expect(held()).toMatchObject({ secret: { token: GARDEN_RENEWED }, options: { backfillFrom: from } });
    expect(held().options!.tokenAt).not.toBe(given);
    // The old token's expiry does not stay behind.
    expect(await w.as('maya').github()).toMatchObject([{ expiresAt: null }]);
    await w.as('maya').connect({ ...GITHUB, sourceId: before.sourceId, backfillDays: 365 }, token(GARDEN_RENEWED));
    expect(String(held().options!.backfillFrom) < String(from)).toBe(true);
  });

  it('says when a renewal is another person\'s or another owner\'s token', async () => {
    const w = await world();
    ACCOUNTS[GARDEN_TOKEN] = maya(['example-garden/private-beds']);
    ACCOUNTS[CLUB_TOKEN] = maya(['example-club/private-notes']);
    const { sourceId } = await w.as('maya').connect(GITHUB, token(GARDEN_TOKEN));
    expect(await w.as('maya').connect({ ...GITHUB, sourceId }, token(MAYA_WORK_TOKEN))).toMatchObject({ state: 'failed', error: 'This token belongs to @maya-at-work, and this connection is for another GitHub account.' });
    await w.as('maya').connect({ ...GITHUB, sourceId }, token(CLUB_TOKEN));
    expect(await w.as('maya').github()).toMatchObject([{ owner: 'example-garden', otherOwner: 'example-club' }]);
  });

  it('takes the owner the person names when GitHub does not say, and learns it since', async () => {
    const w = await world();
    ACCOUNTS[GARDEN_TOKEN] = maya([]);
    expect(await w.as('maya').connect({ ...GITHUB, owner: 'no-such-owner' }, token(GARDEN_TOKEN))).toMatchObject({ state: 'failed', error: 'GitHub knows no account called no-such-owner.' });
    const { sourceId } = await w.as('maya').connect({ ...GITHUB, owner: '@example-garden' }, token(GARDEN_TOKEN));
    expect(await w.as('maya').github()).toMatchObject([{ owner: 'example-garden', ownerStated: true }]);
    ACCOUNTS[GARDEN_TOKEN] = maya(['example-garden/private-beds']);
    expect((await w.as('maya').check(sourceId!)).status).toBe(202);
    await w.drain();
    expect(await w.as('maya').github()).toMatchObject([{ owner: 'example-garden', ownerStated: false, otherOwner: null }]);
  });

  it('takes the source back when the platform will not bind it, and leaves one that was there', async () => {
    const w = await world();
    const { sourceId } = await w.as('maya').connect(GITHUB, token(MAYA_TOKEN));
    w.platform.faults.refuses = 'refused for the test';
    expect(await w.as('maya').connect(GITHUB, token(MAYA_WORK_TOKEN))).toMatchObject({ state: 'failed', error: 'refused for the test', sourceId: null });
    expect(await w.as('maya').connect({ ...GITHUB, sourceId }, token(MAYA_TOKEN))).toMatchObject({ state: 'failed' });
    expect((await w.as('maya').sources()).filter((s) => s.state === 'active').map((s) => s.id)).toEqual([sourceId]);
  });

  it('asks for an inbox again while it is not made, so a failed request can be recovered', async () => {
    const w = await world();
    const ask = () => w.app.request('/api/messages/inbox', { method: 'POST', headers: { 'x-unmade': '1' } });
    expect(await (await ask()).json()).toEqual({ inbox: { slug: 'inbox-unmade', ready: false } });
    await ask();
    expect(w.inboxRequests).toEqual(['asked', 'asked']);
    expect(await (await w.app.request('/api/messages/inbox', { method: 'POST' })).json()).toEqual({ inbox: { slug: 'inbox-maya', ready: true } });
    expect(w.inboxRequests).toHaveLength(2);
  });
});

describe('disconnecting and syncing', () => {
  it('lets the connection go and erases by default, or keeps the messages when asked', async () => {
    const w = await world();
    const home = await w.as('maya').connect(GITHUB, token(MAYA_TOKEN)), work = await w.as('maya').connect(GITHUB, token(MAYA_WORK_TOKEN));
    expect(await (await w.as('maya').remove(home.sourceId!)).json()).toMatchObject({ state: 'disconnected', erased_at: expect.any(String) });
    expect(await (await w.as('maya').remove(work.sourceId!, true)).json()).toMatchObject({ state: 'disconnected', erased_at: null });
    await w.drain();
    expect(w.platform.calls.filter((c) => c.path === 'connection-unbind').map((c) => c.body.connectionId)).toEqual([home.source!.connection_id, work.source!.connection_id]);
  });

  it('polls each connected provider, and says why GitHub was not read once it has been asked', async () => {
    const w = await world();
    ACCOUNTS[GARDEN_TOKEN] = maya(['example-garden/private-beds']);
    ACCOUNTS[GARDEN_RENEWED] = maya(['example-garden/private-beds']);
    const { sourceId } = await w.as('maya').connect(GITHUB, token(GARDEN_TOKEN));
    const sync = async () => (await (await w.as('maya').sync()).json() as { synced: { outcome: string; error?: string }[] }).synced;
    expect(await sync()).toEqual([{ sourceId, outcome: 'landed' }]);
    ACCOUNTS[GARDEN_TOKEN]!.refused = true;
    expect(await sync()).toMatchObject([{ outcome: 'failed', error: expect.stringContaining('SYNTHETIC') }]);
    await w.drain();
    expect(await sync()).toMatchObject([{ error: expect.stringContaining('Replace it in Connections') }]);
    expect(await w.as('maya').github()).toMatchObject([{ owner: 'example-garden', refused: true }]);
    // Known now: the next failed read does not ask again.
    expect(await w.platform.pending(w.people.maya.inbox)).toEqual([]);
    await w.as('maya').connect({ ...GITHUB, sourceId }, token(GARDEN_RENEWED));
    expect(await w.as('maya').github()).toMatchObject([{ refused: false, failing: false }]);
  });

  it('does not end the form someone has open when a failed read asks about the old token', async () => {
    const w = await world();
    const { sourceId } = await w.as('maya').connect(GITHUB, token(MAYA_TOKEN));
    const renewal = await (await w.as('maya').start({ ...GITHUB, sourceId })).json() as Connect;
    w.platform.faults.down = true;
    await w.as('maya').sync();
    expect((await w.as('maya').connects()).find((c) => c.id === renewal.id)).toMatchObject({ state: 'form' });
  });
});

describe('a second person', () => {
  it('cannot see, renew, check, remove or sync Maya\'s account, even as an owner of her inbox', async () => {
    const w = await world();
    const { sourceId } = await w.as('maya').connect(GITHUB, token(MAYA_TOKEN));
    const sam = w.as('sam', 'maya');
    expect(await sam.sources()).toEqual([]);
    expect(await sam.connects()).toEqual([]);
    expect(await sam.github()).toEqual([]);
    expect((await sam.check(sourceId!)).status).toBe(404);
    expect((await sam.start({ ...GITHUB, sourceId })).status).toBe(404);
    expect((await sam.remove(sourceId!)).status).toBe(404);
    expect(await (await sam.sync()).json()).toEqual({ synced: [] });
    expect(await w.as('maya').sources()).toMatchObject([{ id: sourceId, state: 'active' }]);
  });

  it('connects their own account as theirs alone, which Maya then cannot see', async () => {
    const w = await world();
    await w.as('maya').connect(GITHUB, token(MAYA_TOKEN));
    const sams = await w.as('sam').connect(GITHUB, token(SAM_TOKEN));
    expect(await w.as('sam').sources()).toMatchObject([{ id: sams.sourceId }]);
    // Maya holds no role in Sam's inbox at all.
    expect((await w.as('maya', 'sam').remove(sams.sourceId!)).status).toBe(404);
    expect((await w.as('maya', 'sam').start(GITHUB)).status).toBe(403);
  });
});

describe('connecting Slack', () => {
  it('connects a workspace once, and renews both its tokens in place', async () => {
    const w = await world();
    const club = await w.as('maya').connect({ ...SLACK_, backfillDays: 30 }, { botToken: SLACK_BOT, userToken: SLACK_MAYA });
    expect(club).toMatchObject({ state: 'done', source: { provider: 'canopy.slack', state: 'active' } });
    expect(await w.as('maya').connect(SLACK_, { botToken: SLACK_BOT })).toMatchObject({ state: 'failed', error: expect.stringMatching(/^Slack Example Garden Club is already connected/) });
    expect(await w.as('maya').connect({ ...SLACK_, sourceId: club.sourceId }, { botToken: SLACK_BOT })).toMatchObject({ state: 'done', sourceId: club.sourceId });
    expect(w.platform.held.get(club.source!.connection_id)!.secret).toEqual({ botToken: SLACK_BOT });
  });

  it('stores nothing for a user token from another workspace, or one that is no bot token', async () => {
    const w = await world();
    for (const secret of [{ botToken: SLACK_BOT, userToken: SLACK_ELSEWHERE }, { botToken: SLACK_MAYA }, { botToken: 'xoxb-synthetic-unknown-0000' }]) {
      expect(await w.as('maya').connect(SLACK_, secret as Record<string, string>)).toMatchObject({ state: 'failed', error: expect.stringContaining('nothing was saved') });
    }
    expect(w.platform.held.size).toBe(0);
  });

  it('gives two people in one workspace two connections, each reading only their own', async () => {
    const w = await world();
    const mayas = await w.as('maya').connect(SLACK_, { botToken: SLACK_BOT, userToken: SLACK_MAYA });
    const sams = await w.as('sam').connect(SLACK_, { botToken: SLACK_BOT, userToken: SLACK_SAM });
    expect(sams.source!.connection_id).not.toBe(mayas.source!.connection_id);
    expect(await w.as('sam', 'maya').sources()).toEqual([]);
  });
});

describe('following a feed', () => {
  it('follows the feed a site names, and the same feed only once', async () => {
    const w = await world();
    const site = await w.as('maya').connect(FOLLOW, { url: 'https://garden.example' });
    expect(site).toMatchObject({ state: 'done', source: { provider: 'canopy.feed', state: 'active' } });
    expect(w.platform.held.get(site.source!.connection_id)!.options).toMatchObject({ feed: FEED, account: FEED });
    expect(await w.as('maya').connect(FOLLOW, { url: FEED })).toMatchObject({ state: 'failed', error: expect.stringMatching(/^Garden Weekly is already connected/) });
  });

  it('says why a site cannot be followed, and keeps no source of it', async () => {
    const w = await world();
    expect(await w.as('maya').connect(FOLLOW, { url: 'https://plain.example/' })).toMatchObject({ state: 'failed', error: expect.stringContaining('There is no feed at plain.example') });
    expect((await w.as('maya').sources()).filter((s) => s.state === 'active')).toEqual([]);
  });
});
