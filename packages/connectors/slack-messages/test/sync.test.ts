/**
 * The Slack message source end to end: a fake Slack (invented data only) on one side, the real drive
 * module's message store on the other, and the question of who reads what in between.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { connectionId, platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid, type ScopedConnectionContext } from '@substrat-run/kernel';
import { defineConnectors } from '@substrat-run/vertical-host/connectors';
import { driveManifest, driveModule, DRIVE_PERM } from '@canopy/scope-drive';
import { ROLES } from '@canopy/scope-drive/provision';
import { slackAppManifest, slackMessagesConnectorDefinition, SLACK_MESSAGES_PROVIDER } from '../src/vertical.js';
import { FAILING_REST_MS, MAX_CONVERSATIONS, syncSlackMessages } from '../src/sync.js';
import { API, BOT, FakeSlack, MAYA, MAYA_USER, OTHER_TEAM_USER, SAM, TEAM, tsAt } from './fake-slack.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

type Summary = { id: string; kind: string; title: string | null; messages: number; channel: { name: string | null; kind: string; visibility: string; audience: string; state: string }; latest: { excerpt: string | null } | null };
type Thread = Summary & { messages_in_order: { kind: string; body: string | null; sender_name: string | null; from_receiver: number; edited_at: string | null; deleted_at: string | null }[] };
type Source = { account_label: string | null; receiver_name: string | null; threads: number; messages: number };

async function world(options: { userToken?: boolean; now?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'slack-messages-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), inbox = scopeId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'sl', name: 'Slack' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  await host.provisionScope(staff, { tenantId: t, scopeId: inbox, vertical: 'drive' });
  await host.admin.activateScope(staff, t, inbox);
  const maya = principalId.parse(ulid()), conn = principalId.parse(ulid());
  await host.admin.assignRole(staff, { principalId: maya, roleKey: 'owner', node: { tenantId: t, scopeId: inbox } });
  await host.admin.grant(staff, { principalId: conn, permission: DRIVE_PERM.landMessages, node: { tenantId: t, scopeId: inbox }, grantedBy: maya });

  const slack = new FakeSlack();
  const clock = { now: new Date(options.now ?? '2026-12-10T12:00:00Z') };
  const id = connectionId.parse(ulid());
  const mine = await host.getScope(maya, t, inbox);
  await mine.invoke('drive/add-message-source', { connectionId: id, provider: SLACK_MESSAGES_PROVIDER });
  const def = slackMessagesConnectorDefinition({ apiBase: API, now: () => clock.now });
  const state = new Map<string, unknown>();
  const ctx: ScopedConnectionContext = {
    connection: { id, tenantId: t, provider: SLACK_MESSAGES_PROVIDER, vertical: 'drive', externalAccountRef: TEAM.id, expiresAt: null },
    secret: { botToken: BOT, ...(options.userToken ? { userToken: MAYA_USER } : {}) }, fetch: slack.fetch as never,
    state: {
      get: async (key) => structuredClone(state.get(key)),
      put: async (key, value) => { if (value === null) state.delete(key); else state.set(key, structuredClone(value)); },
      list: async (prefix = '') => [...state].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
    },
    scope: { tenantId: t, scopeId: inbox, operation: 'drive/land-message-changes', options: {} },
    land: async <O>(input: unknown) => (await host.getScope(conn, t, inbox)).invoke<O>('drive/land-message-changes', input),
    invoke: async <O>(op: string, input?: unknown) => (await host.getScope(conn, t, inbox)).invoke<O>(op, input),
    attachments: { upload: async () => { throw new Error('no bytes'); }, open: async () => null },
  };
  ctx.scope.options = await def.bind!(ctx, { backfillDays: 30 });
  const threads = async () => (await mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', { limit: 100 })).entries;
  /** The thread whose first message says this. */
  const thread = async (text: string) => {
    for (const t of await threads()) {
      const read = await mine.invoke<Thread>('drive/get-message-thread', { threadId: t.id });
      if (read.messages_in_order[0]?.body?.includes(text)) return read;
    }
    throw new Error(`no thread starting with ${text}`);
  };
  const source = async () => (await mine.invoke<{ sources: Source[] }>('drive/message-sources', {})).sources[0]!;
  const sweep = () => def.sweep!(ctx) as Promise<{ landed: number; more: boolean }>;
  /** Move the clock on past the freshness skip, and past the daily relist when asked. */
  const later = (minutes: number) => { clock.now = new Date(clock.now.getTime() + minutes * 60_000); };
  return { host, t, inbox, maya, slack, clock, ctx, mine, threads, thread, source, sweep, later, def };
}

/** A workspace with a bit of everything, all inside the last month. */
function club(slack: FakeSlack) {
  const garden = slack.channel('garden');
  const plans = slack.channel('plans', { is_private: true });
  const general = slack.channel('general', { botIn: false });
  const question = slack.say(garden, '2026-12-08T09:00:00Z', 'Synthetic question about tomatoes');
  slack.reply(question, '2026-12-08T09:30:00Z', 'Synthetic answer from Maya', MAYA.id);
  slack.reply(question, '2026-12-08T10:00:00Z', 'Synthetic thanks', SAM.id);
  slack.say(plans, '2026-12-09T09:00:00Z', 'Synthetic private plan');
  slack.say(general, '2026-12-09T10:00:00Z', 'Synthetic message the bot was never invited to see');
  const dm = slack.dm(SAM);
  slack.say(dm, '2026-12-09T11:00:00Z', 'Synthetic direct message from Sam');
  slack.say(dm, '2026-12-09T11:05:00Z', 'Synthetic direct reply from Maya', MAYA.id);
  return { garden, plans, general, question, dm };
}

describe('the connector', () => {
  it('declares a read-only provider whose tokens go only to slack.com, the user token optional', () => {
    const declared = defineConnectors({ [SLACK_MESSAGES_PROVIDER]: slackMessagesConnectorDefinition() }).declarations()[0];
    expect(declared).toMatchObject({ provider: 'canopy.slack', sweeps: true, binds: true, dispatches: false });
    expect(declared?.fields).toEqual([
      expect.objectContaining({ key: 'botToken', secret: true, sentTo: { hosts: ['slack.com'] } }),
      expect.objectContaining({ key: 'userToken', secret: true, optional: true, sentTo: { hosts: ['slack.com'] } }),
    ]);
  });

  it('probes for the workspace, and refuses a bad token or a user token from another workspace', async () => {
    const slack = new FakeSlack();
    const def = slackMessagesConnectorDefinition({ apiBase: API });
    const io = { fetch: slack.fetch as never };
    expect(await def.probeCandidate({ botToken: BOT }, io)).toMatchObject({ ok: true, accountRef: TEAM.id, accountLabel: TEAM.name });
    expect(await def.probeCandidate({ botToken: BOT, userToken: MAYA_USER }, io)).toMatchObject({ ok: true, facts: expect.arrayContaining([{ label: 'Direct messages', value: 'Included' }]) });
    expect(await def.probeCandidate({ botToken: 'xoxb-synthetic-wrong' }, io)).toMatchObject({ ok: false, refused: true });
    expect(await def.probeCandidate({ botToken: MAYA_USER }, io)).toMatchObject({ ok: false, refused: true });
    expect(await def.probeCandidate({ botToken: BOT, userToken: OTHER_TEAM_USER }, io)).toMatchObject({ ok: false, refused: true });
  });

  it('offers an internal app manifest asking only to read', () => {
    const { oauth_config: { scopes } } = slackAppManifest();
    expect([...scopes.bot, ...scopes.user].every((s) => /:(read|history)$/.test(s))).toBe(true);
  });
});

describe('landing a person\'s Slack', () => {
  it('lands only public channels the bot was invited to, and no private channel or direct message without the person\'s token', async () => {
    const w = await world();
    club(w.slack);
    expect(await w.sweep()).toMatchObject({ more: false });
    const all = await w.threads();
    expect(all.map((t) => t.channel.name).sort()).toEqual(['#garden']);
    expect(all.find((t) => t.channel.name === '#garden')?.channel).toMatchObject({ visibility: 'public', audience: 'public-channel' });
    expect(await w.source()).toMatchObject({ account_label: TEAM.name, receiver_name: 'the Canopy app' });
    const q = await w.thread('tomatoes');
    expect(q.messages_in_order.map((m) => [m.kind, m.sender_name])).toEqual([['message', SAM.name], ['reply', MAYA.name], ['reply', SAM.name]]);
  });

  it('lands the person\'s own direct messages with their user token, and knows which are theirs', async () => {
    const w = await world({ userToken: true });
    club(w.slack);
    await w.sweep();
    expect(await w.source()).toMatchObject({ receiver_name: MAYA.name });
    const dms = (await w.threads()).filter((t) => t.channel.kind === 'dm');
    expect(dms).toHaveLength(2);
    expect(dms[0]!.channel).toMatchObject({ name: SAM.name, visibility: 'direct', audience: 'im' });
    // A private channel the bot and Maya are both in lands, with its audience.
    expect((await w.threads()).find((t) => t.channel.name === '#plans')?.channel).toMatchObject({ visibility: 'private', audience: 'private-channel' });
    const mayaSaid = await w.thread('direct reply from Maya');
    expect(mayaSaid.messages_in_order[0]).toMatchObject({ from_receiver: 1 });
    // Channels still come only through the bot: #general stays out though Maya is in it.
    expect((await w.threads()).some((t) => t.channel.name === '#general')).toBe(false);
  });

  it('reads nothing a second time, and nothing older than the window it was bound with', async () => {
    const w = await world();
    const { garden } = club(w.slack);
    w.slack.say(garden, '2026-10-01T09:00:00Z', 'Synthetic message from before the window');
    await w.sweep();
    expect((await w.threads()).some((t) => t.latest?.excerpt?.includes('before the window'))).toBe(false);
    w.later(5);
    expect(await w.sweep()).toMatchObject({ landed: 0, more: false });
  });

  it('follows an edit, and erases a deleted reply and a deleted message', async () => {
    const w = await world();
    const { garden, question } = club(w.slack);
    const gone = w.slack.say(garden, '2026-12-09T08:00:00Z', 'Synthetic message soon deleted');
    await w.sweep();
    question.replies[0]!.text = 'Synthetic answer from Maya, corrected';
    question.replies[0]!.edited = { ts: tsAt('2026-12-10T11:00:00Z') };
    question.replies.splice(1, 1);
    garden.messages.splice(garden.messages.indexOf(gone), 1);
    w.later(5);
    await w.sweep();
    const q = await w.thread('tomatoes');
    expect(q.messages_in_order.map((m) => [m.body, !!m.edited_at, !!m.deleted_at])).toEqual([
      ['Synthetic question about tomatoes', false, false],
      ['Synthetic answer from Maya, corrected', true, false],
      [null, false, true],
    ]);
    await expect(w.thread('soon deleted')).rejects.toThrow(/no thread/);
  });

  it('erases a channel the bot was removed from', async () => {
    const w = await world({ userToken: true });
    const { plans } = club(w.slack);
    await w.sweep();
    plans.botIn = false;
    w.later(24 * 60 + 5); // past the daily relist
    await w.sweep();
    const plan = (await w.threads()).find((t) => t.channel.audience === 'private-channel');
    expect(plan).toMatchObject({ channel: { state: 'revoked' }, messages: 0 });
    expect((await w.mine.invoke<{ hits: unknown[] }>('drive/search-messages', { term: 'private plan' })).hits).toEqual([]);
  });

  it('keeps a private channel the bot is in out unless the person is in it too, and erases it when they leave', async () => {
    const w = await world({ userToken: true });
    const { plans } = club(w.slack);
    const board = w.slack.channel('board', { is_private: true, mayaIn: false });
    w.slack.say(board, '2026-12-09T09:30:00Z', 'Synthetic board minutes');
    await w.sweep();
    const names = (await w.threads()).map((t) => t.channel.name);
    expect(names).toContain('#plans');
    expect(names).not.toContain('#board');
    expect((await w.mine.invoke<{ hits: unknown[] }>('drive/search-messages', { term: 'minutes' })).hits).toEqual([]);
    plans.mayaIn = false;
    w.later(24 * 60 + 5); // past the daily relist
    await w.sweep();
    expect((await w.threads()).find((t) => t.channel.audience === 'private-channel')).toMatchObject({ channel: { state: 'revoked' }, messages: 0 });
  });

  it('erases the direct messages and private channels when the account is connected again without the user token', async () => {
    const w = await world({ userToken: true });
    club(w.slack);
    await w.sweep();
    expect((await w.threads()).filter((t) => t.channel.kind === 'dm')).toHaveLength(2);
    (w.ctx as { secret: Record<string, string> }).secret = { botToken: BOT };
    w.later(5);
    w.ctx.scope.options = await w.def.bind!(w.ctx, { backfillDays: 30 });
    expect(w.ctx.scope.options).toMatchObject({ account: TEAM.id, accountLabel: expect.stringMatching(/^Slack /) });
    expect(await w.sweep()).toMatchObject({ more: false });
    const all = await w.threads();
    expect(all.filter((t) => t.channel.kind === 'dm' || t.channel.audience === 'private-channel').every((t) => t.channel.state === 'revoked' && t.messages === 0)).toBe(true);
    expect(all.find((t) => t.channel.name === '#garden')?.channel.state).toBe('active');
    expect((await w.mine.invoke<{ hits: unknown[] }>('drive/search-messages', { term: 'direct' })).hits).toEqual([]);
  });

  it('keeps reading a conversation listed past the cap', async () => {
    const w = await world();
    const { garden } = club(w.slack);
    await w.sweep();
    // Many more channels, listed before #garden.
    const more = Array.from({ length: MAX_CONVERSATIONS }, (_, i) => w.slack.channel(`plot${i}`));
    w.slack.conversations = [...more, ...w.slack.conversations.filter((c) => !more.includes(c))];
    w.slack.say(garden, '2026-12-11T09:00:00Z', 'Synthetic later news from the garden');
    w.later(24 * 60 + 5);
    for (let i = 0; i < 20 && (await w.sweep()).more; i++);
    const news = (await w.threads()).find((t) => t.latest?.excerpt?.includes('later news'));
    expect(news?.channel).toMatchObject({ name: '#garden', state: 'active' });
    expect((await w.threads()).some((t) => t.channel.state === 'revoked')).toBe(false);
  });

  it('reads past a conversation that keeps failing, and tries it again later', async () => {
    const w = await world();
    club(w.slack);
    const broken = w.slack.channel('broken', { failWith: 'internal_error' });
    w.slack.say(broken, '2026-12-09T12:00:00Z', 'Synthetic message behind an error');
    w.slack.conversations = [broken, ...w.slack.conversations.filter((c) => c !== broken)];
    expect(await w.sweep()).toMatchObject({ more: false });
    expect((await w.threads()).some((t) => t.channel.name === '#garden')).toBe(true);
    expect((await w.threads()).some((t) => t.channel.name === '#broken')).toBe(false);
    broken.failWith = undefined;
    w.clock.now = new Date(w.clock.now.getTime() + FAILING_REST_MS + 60_000);
    expect(await w.sweep()).toMatchObject({ more: false });
    expect((await w.threads()).find((t) => t.channel.name === '#broken')?.latest?.excerpt).toContain('behind an error');
  });

  it('keeps an archived channel, still readable in Slack, and stops reading it', async () => {
    const w = await world();
    const { garden } = club(w.slack);
    await w.sweep();
    garden.archived = true;
    w.later(25 * 60); // past the daily relist
    await w.sweep();
    const listed = await w.threads();
    expect(listed.filter((e) => e.channel.name === '#garden').every((e) => e.channel.state === 'active')).toBe(true);
    expect((await w.thread('Synthetic question about tomatoes')).messages_in_order[0]).toMatchObject({ deleted_at: null });
    // It is no longer read: a read now would answer as lost, and it stays as it was.
    garden.failWith = 'not_in_channel';
    w.later(10);
    await w.sweep();
    expect((await w.threads()).filter((e) => e.channel.name === '#garden').every((e) => e.channel.state === 'active')).toBe(true);
    // A new archived channel is not taken on.
    w.slack.channel('old-news', { archived: true });
    w.later(25 * 60);
    await w.sweep();
    expect((await w.threads()).some((e) => e.channel.name === '#old-news')).toBe(false);
  });

  it('lets the membership listing decide whether a refused read means the channel is lost', async () => {
    const w = await world();
    const { garden } = club(w.slack);
    await w.sweep();
    w.slack.say(garden, '2026-12-10T11:00:00Z', 'Synthetic note after the policy');
    garden.failWith = 'access_denied';
    w.later(10);
    await w.sweep();
    // Refused, and still a member: kept, and asked again once it has rested.
    w.later(5);
    await w.sweep();
    expect((await w.threads()).filter((e) => e.channel.name === '#garden').every((e) => e.channel.state === 'active')).toBe(true);
    // The bot is removed: once the channel has rested, its read answers that, and it is lost.
    garden.botIn = false;
    w.later(FAILING_REST_MS / 60_000 + 1);
    await w.sweep();
    expect((await w.threads()).find((e) => e.channel.name === null || e.channel.name === '#garden')?.channel.state).toBe('revoked');
  });

  it('reads what it knows when the listing fails for now, and lists again once that rests', async () => {
    const w = await world();
    const { garden } = club(w.slack);
    await w.sweep();
    w.slack.say(garden, '2026-12-11T09:00:00Z', 'Synthetic news while Slack lists nothing');
    w.slack.down.add('users.conversations');
    w.later(25 * 60);
    expect(await w.sweep()).toMatchObject({ more: false });
    expect((await w.threads()).some((e) => e.latest?.excerpt?.includes('while Slack lists nothing'))).toBe(true);
    w.slack.down.delete('users.conversations');
    const fresh = w.slack.channel('fresh');
    w.slack.say(fresh, '2026-12-11T10:00:00Z', 'Synthetic hello from a new channel');
    w.later(FAILING_REST_MS / 60_000 + 1);
    await w.sweep();
    expect((await w.threads()).some((e) => e.channel.name === '#fresh')).toBe(true);
  });

  it('stops at its request budget and carries on without landing anything twice', async () => {
    const w = await world({ userToken: true });
    club(w.slack);
    const passes: boolean[] = [];
    for (let i = 0; i < 30; i++) {
      // Five requests: less than the daily relist and the names it learns, which carry over between calls.
      const result = await syncSlackMessages(w.ctx, { apiBase: API, now: () => w.clock.now, budget: 5 });
      passes.push(result.complete);
      if (result.complete) break;
    }
    expect(passes.at(-1)).toBe(true);
    expect(passes.length).toBeGreaterThan(2);
    // #garden (a question and two replies), #plans, and two direct messages; never #general.
    expect(await w.source()).toMatchObject({ threads: 4, messages: 6 });
  });

  it('stops cleanly on Slack\'s rate limit, and fails on a token Slack refuses', async () => {
    const w = await world();
    club(w.slack);
    w.slack.limitAfter = 3;
    expect(await w.sweep()).toMatchObject({ more: true });
    w.slack.limitAfter = Infinity;
    expect(await w.sweep()).toMatchObject({ more: false });
    (w.ctx as { secret: Record<string, string> }).secret = { botToken: 'xoxb-synthetic-revoked' };
    w.later(24 * 60 + 5);
    await expect(w.sweep()).rejects.toThrow(/invalid_auth/);
  });
});

describe('who reads what the Slack source landed', () => {
  it('shows a second person nothing, as an owner of the same inbox or in their own', async () => {
    const w = await world({ userToken: true });
    club(w.slack);
    await w.sweep();
    const staff = platformActorId.parse(ulid()), sam = principalId.parse(ulid());
    await w.host.admin.assignRole(staff, { principalId: sam, roleKey: 'owner', node: { tenantId: w.t, scopeId: w.inbox } });
    const asSam = await w.host.getScope(sam, w.t, w.inbox);
    expect((await asSam.invoke<{ entries: unknown[] }>('drive/list-message-threads', {})).entries).toEqual([]);
    expect((await asSam.invoke<{ hits: unknown[] }>('drive/search-messages', { term: 'tomatoes' })).hits).toEqual([]);
    const any = (await w.threads())[0]!;
    await expect(asSam.invoke('drive/get-message-thread', { threadId: any.id })).rejects.toMatchObject({ code: 'not_found' });
  });
});
