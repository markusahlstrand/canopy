/**
 * The GitHub message source end to end: a fake GitHub (invented data only) on one side, the real
 * drive module's message store on the other, and the question of who reads what in between.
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
import { githubMessagesConnectorDefinition, GITHUB_MESSAGES_PROVIDER } from '../src/vertical.js';
import { FAILING_REST_MS, MAX_REPOS, syncGithubMessages } from '../src/sync.js';
import { API, FakeGithub, MAYA, NARROW_TOKEN, SAM, TOKEN, nodeId } from './fake-github.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

type Summary = { id: string; kind: string; title: string | null; state: string | null; messages: number; from_others: number; channel: { name: string | null; visibility: string; audience: string; state: string } };
type Thread = Summary & { messages_in_order: { external_id: string; kind: string; body: string | null; sender_name: string | null; from_receiver: number; edited_at: string | null; deleted_at: string | null }[] };

async function world(options: { backfillDays?: number; repos?: string[]; now?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gh-messages-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), inbox = scopeId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'gh', name: 'GitHub' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  await host.provisionScope(staff, { tenantId: t, scopeId: inbox, vertical: 'drive' });
  await host.admin.activateScope(staff, t, inbox);
  const maya = principalId.parse(ulid()), conn = principalId.parse(ulid());
  await host.admin.assignRole(staff, { principalId: maya, roleKey: 'owner', node: { tenantId: t, scopeId: inbox } });
  await host.admin.grant(staff, { principalId: conn, permission: DRIVE_PERM.landMessages, node: { tenantId: t, scopeId: inbox }, grantedBy: maya });

  const gh = new FakeGithub();
  const clock = { now: new Date(options.now ?? '2026-12-10T12:00:00Z') };
  const id = connectionId.parse(ulid());
  const mine = await host.getScope(maya, t, inbox);
  await mine.invoke('drive/add-message-source', { connectionId: id, provider: GITHUB_MESSAGES_PROVIDER });
  const def = githubMessagesConnectorDefinition({ apiBase: API, now: () => clock.now });
  const state = new Map<string, unknown>();
  const bound = await def.bind!({} as ScopedConnectionContext, { ...(options.repos ? { repos: options.repos } : {}), backfillDays: options.backfillDays ?? 30 });
  const ctx: ScopedConnectionContext = {
    connection: { id, tenantId: t, provider: GITHUB_MESSAGES_PROVIDER, vertical: 'drive', externalAccountRef: String(MAYA.id), expiresAt: null },
    secret: { token: TOKEN }, fetch: gh.fetch as never,
    state: {
      get: async (key) => structuredClone(state.get(key)),
      put: async (key, value) => { if (value === null) state.delete(key); else state.set(key, structuredClone(value)); },
      list: async (prefix = '') => [...state].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
    },
    scope: { tenantId: t, scopeId: inbox, operation: 'drive/land-message-changes', options: bound },
    land: async <O>(input: unknown) => (await host.getScope(conn, t, inbox)).invoke<O>('drive/land-message-changes', input),
    invoke: async <O>(op: string, input?: unknown) => (await host.getScope(conn, t, inbox)).invoke<O>(op, input),
    attachments: { upload: async () => { throw new Error('no bytes'); }, open: async () => null },
  };
  const threads = async () => (await mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', { limit: 100 })).entries;
  const thread = async (title: string) => {
    const found = (await threads()).find((e) => e.title === title);
    if (!found) throw new Error(`no thread ${title}`);
    return mine.invoke<Thread>('drive/get-message-thread', { threadId: found.id });
  };
  const sweep = () => def.sweep!(ctx) as Promise<{ landed: number; more: boolean }>;
  return { host, staff, t, inbox, maya, gh, clock, ctx, state, mine, threads, thread, sweep, def };
}

/** A repo with a bit of everything, all inside the last month. */
function garden(gh: FakeGithub) {
  const repo = gh.repo('garden');
  const issue = gh.issue(repo, { at: '2026-12-01T09:00:00Z', title: 'Watering schedule drifts' });
  gh.comment(repo, issue, { at: '2026-12-01T10:00:00Z', body: 'Synthetic reply about tomatoes' });
  gh.comment(repo, issue, { at: '2026-12-02T10:00:00Z', body: 'Synthetic answer from Maya', user: MAYA });
  const pull = gh.issue(repo, { at: '2026-12-03T09:00:00Z', title: 'Add drip irrigation', pull: { merged_at: '2026-12-04T09:00:00Z' }, state: 'closed' });
  gh.comment(repo, pull, { at: '2026-12-03T11:00:00Z', body: 'Synthetic line note', review: true });
  gh.review(repo, pull, { at: '2026-12-03T12:00:00Z' });
  const notes = gh.repo('notes', { private: false, visibility: 'public', has_discussions: true });
  const discussion = gh.discussion(notes, { at: '2026-12-05T09:00:00Z', title: 'Seed swap ideas' });
  discussion.comments.push({ id: nodeId('DC'), body: 'Synthetic discussion comment', author: SAM, createdAt: '2026-12-05T10:00:00Z', updatedAt: '2026-12-05T10:00:00Z',
    replies: [{ id: nodeId('DR'), body: 'Synthetic reply in discussion', author: MAYA, createdAt: '2026-12-05T11:00:00Z', updatedAt: '2026-12-05T11:00:00Z' }] });
  return { repo, issue, pull, notes, discussion };
}

describe('the connector', () => {
  it('declares a read-only provider whose token goes only to api.github.com', () => {
    const declared = defineConnectors({ [GITHUB_MESSAGES_PROVIDER]: githubMessagesConnectorDefinition() }).declarations()[0];
    expect(declared).toMatchObject({ provider: 'canopy.github', sweeps: true, binds: true, dispatches: false });
    expect(declared?.fields).toEqual([expect.objectContaining({ key: 'token', secret: true, sentTo: { hosts: ['api.github.com'] } })]);
  });

  it('probes a token for the account it acts as, and refuses a bad one', async () => {
    const gh = new FakeGithub();
    const def = githubMessagesConnectorDefinition({ apiBase: API });
    expect(await def.probeCandidate({ token: TOKEN }, { fetch: gh.fetch as never })).toMatchObject({ ok: true, accountRef: '1001', accountLabel: '@maya-example' });
    expect(await def.probeCandidate({ token: 'github_pat_wrong' }, { fetch: gh.fetch as never })).toMatchObject({ ok: false, refused: true });
    expect(await def.probeCandidate({}, { fetch: gh.fetch as never })).toMatchObject({ ok: false, refused: true });
  });

  it('refuses binding options it cannot read', async () => {
    const def = githubMessagesConnectorDefinition();
    await expect(def.bind!({} as ScopedConnectionContext, { repos: ['not a repo'] })).rejects.toThrow(/owner\/name/);
    expect(await def.bind!({} as ScopedConnectionContext, { repos: ['a/b', 'a/b'], backfillFrom: '2026-01-01T00:00:00Z' })).toEqual({ repos: ['a/b'], backfillFrom: '2026-01-01T00:00:00.000Z' });
  });
});

describe('landing a person\'s GitHub', () => {
  it('lands issues, pull requests, comments, reviews and discussions with their repo\'s audience, once', async () => {
    const w = await world();
    garden(w.gh);
    expect(await w.sweep()).toMatchObject({ more: false });

    const listed = await w.threads();
    expect(listed.map((e) => [e.title, e.kind, e.state, e.channel.audience])).toEqual([
      ['Seed swap ideas', 'discussion', 'open', 'public-repo'],
      ['Add drip irrigation', 'pull_request', 'merged', 'private-repo'],
      ['Watering schedule drifts', 'issue', 'open', 'private-repo'],
    ]);
    expect(listed.find((e) => e.kind === 'issue')?.channel).toMatchObject({ name: 'example-org/garden', visibility: 'private' });

    const issue = await w.thread('Watering schedule drifts');
    expect(issue.messages_in_order.map((m) => [m.kind, m.body, m.from_receiver])).toEqual([
      ['description', 'Synthetic description', 0],
      ['comment', 'Synthetic reply about tomatoes', 0],
      ['comment', 'Synthetic answer from Maya', 1],
    ]);
    const pull = await w.thread('Add drip irrigation');
    expect(pull.messages_in_order.map((m) => [m.kind, m.body])).toEqual([
      ['description', 'Synthetic description'], ['review_comment', 'Synthetic line note'], ['review', '(approved)'],
    ]);
    const discussion = await w.thread('Seed swap ideas');
    expect(discussion.messages_in_order.map((m) => [m.kind, m.sender_name])).toEqual([['description', 'sam-sample'], ['comment', 'sam-sample'], ['reply', 'maya-example']]);

    const { sources } = await w.mine.invoke<{ sources: { account_label: string; receiver_name: string; messages: number }[] }>('drive/message-sources', {});
    expect(sources).toEqual([expect.objectContaining({ account_label: '@maya-example', receiver_name: 'Maya Example', messages: 9 })]);

    // Every request went to the GitHub API, nowhere else.
    expect(w.gh.requests.every((r) => r.split(' ')[1]!.startsWith('api.github.com/'))).toBe(true);
    // A second pass with nothing new lands nothing.
    expect(await w.sweep()).toEqual({ landed: 0, more: false });
  });

  it('reads nothing older than the window it was bound with', async () => {
    const w = await world({ backfillDays: 3 });
    const repo = w.gh.repo('garden');
    w.gh.issue(repo, { at: '2026-11-01T09:00:00Z', title: 'Old and quiet' });
    w.gh.issue(repo, { at: '2026-12-09T09:00:00Z', title: 'Recent' });
    await w.sweep();
    expect((await w.threads()).map((e) => e.title)).toEqual(['Recent']);
  });

  it('lands a new comment on an old issue by fetching the issue first', async () => {
    const w = await world({ backfillDays: 3 });
    const repo = w.gh.repo('garden');
    const old = w.gh.issue(repo, { at: '2026-11-01T09:00:00Z', title: 'Old issue' });
    const c = w.gh.comment(repo, old, { at: '2026-11-01T10:00:00Z', body: 'Old comment' });
    // Edited now: the comment shows up in the stream, its issue does not.
    c.updated_at = '2026-12-09T10:00:00Z'; c.body = 'Edited synthetic comment';
    old.updated_at = '2026-11-01T10:00:00Z';
    await w.sweep();
    expect((await w.thread('Old issue')).messages_in_order.map((m) => m.body)).toEqual(['Synthetic description', 'Edited synthetic comment']);
  });

  it('follows an edit and erases a deleted comment once the repo has caught up', async () => {
    const w = await world();
    const { repo, issue } = garden(w.gh);
    await w.sweep();
    const comments = w.gh.comments.get(repo.full_name)!;
    const edited = comments.find((c) => c.body === 'Synthetic reply about tomatoes')!;
    Object.assign(edited, { body: 'Corrected synthetic reply', updated_at: '2026-12-10T09:00:00Z' });
    // Deleting the other one changes the issue, which is what sends it round again.
    comments.splice(comments.findIndex((c) => c.body === 'Synthetic answer from Maya'), 1);
    issue.updated_at = '2026-12-10T09:30:00Z';
    w.clock.now = new Date('2026-12-10T12:10:00Z'); // past the moment the repo counts as fresh
    await w.sweep();
    const read = await w.thread('Watering schedule drifts');
    expect(read.messages_in_order.map((m) => [m.body, !!m.edited_at, !!m.deleted_at])).toEqual([
      ['Synthetic description', false, false], ['Corrected synthetic reply', true, false], [null, false, true],
    ]);
    expect((await w.mine.invoke<{ hits: unknown[] }>('drive/search-messages', { term: 'Maya' })).hits).toEqual([]);
  });

  it('erases what came from a repo the token can no longer read', async () => {
    const w = await world();
    const { repo } = garden(w.gh);
    await w.sweep();
    repo.readable = false;
    w.clock.now = new Date('2026-12-12T12:00:00Z'); // past the daily relist
    await w.sweep();
    const issue = (await w.threads()).find((e) => e.kind === 'issue');
    expect(issue).toMatchObject({ title: null, messages: 0, channel: { state: 'revoked' } });
    expect((await w.mine.invoke<{ hits: unknown[] }>('drive/search-messages', { term: 'tomatoes' })).hits).toEqual([]);
  });

  it('keeps reading a repo that drops out of the most recently pushed list', async () => {
    const w = await world();
    for (let i = 0; i < MAX_REPOS; i++) w.gh.issue(w.gh.repo(`plot-${i}`), { at: '2026-12-01T09:00:00Z', title: `Plot ${i}` });
    const drain = async () => { for (let i = 0; i < 20; i++) if (!(await w.sweep()).more) return; throw new Error('never caught up'); };
    await drain();
    // Five more repos are pushed to, so the five oldest fall out of the capped listing.
    for (let i = 0; i < 5; i++) w.gh.issue(w.gh.repo(`bed-${i}`), { at: '2026-12-11T09:00:00Z', title: `Bed ${i}` });
    w.gh.issue(w.gh.repos[0]!, { at: '2026-12-11T10:00:00Z', title: 'Plot 0 again' });
    w.clock.now = new Date('2026-12-12T12:00:00Z'); // past the daily relist
    await drain();
    const listed = await w.threads();
    expect(listed.filter((e) => e.channel.state === 'revoked')).toEqual([]);
    expect(listed.length).toBe(MAX_REPOS + 5 + 1);
    expect(listed.find((e) => e.title === 'Plot 0 again')?.channel.name).toBe('example-org/plot-0');
  });

  it('reads past a fork with issues turned off and a repo that keeps failing', async () => {
    const w = await world();
    const { repo } = garden(w.gh);
    const fork = w.gh.repo('fork', { issuesDisabled: true });
    const pull = w.gh.issue(fork, { at: '2026-12-02T09:00:00Z', title: 'Fork pull', pull: { merged_at: null } });
    w.gh.comment(fork, pull, { at: '2026-12-02T10:00:00Z', body: 'Synthetic note on a fork', review: true });
    const broken = w.gh.repo('broken', { failWith: 502 });
    w.gh.issue(broken, { at: '2026-12-03T09:00:00Z', title: 'Behind a 502' });
    w.gh.push(repo); // garden is read last, after both of them
    expect(await w.sweep()).toMatchObject({ more: false });
    expect((await w.threads()).map((e) => e.title)).toEqual(expect.arrayContaining(['Watering schedule drifts', 'Add drip irrigation', 'Seed swap ideas']));
    expect((await w.threads()).some((e) => e.title === 'Behind a 502')).toBe(false);
    // GitHub answers 410 for the issues of a repo that turned them off: the fork is read, not stuck.
    expect(w.gh.requests.some((r) => r.endsWith('/repos/example-org/fork/pulls/comments'))).toBe(true);
    // The broken repo rests, then is tried again once it answers.
    broken.failWith = undefined;
    w.clock.now = new Date(w.clock.now.getTime() + FAILING_REST_MS / 2);
    expect(await w.sweep()).toEqual({ landed: 0, more: false });
    w.clock.now = new Date(w.clock.now.getTime() + FAILING_REST_MS);
    expect(await w.sweep()).toMatchObject({ more: false });
    expect((await w.threads()).some((e) => e.title === 'Behind a 502')).toBe(true);
  });

  it('revokes what a narrower token no longer reads when the account is connected again', async () => {
    const w = await world();
    garden(w.gh);
    await w.sweep();
    // Connected again with a token that reads only the public repo.
    w.gh.narrow.add('example-org/notes');
    (w.ctx as { secret: Record<string, string> }).secret = { token: NARROW_TOKEN };
    w.clock.now = new Date('2026-12-10T12:05:00Z');
    w.ctx.scope.options = await w.def.bind!({} as ScopedConnectionContext, { backfillDays: 30 });
    expect(await w.sweep()).toMatchObject({ more: false });
    const listed = await w.threads();
    expect(listed.find((e) => e.kind === 'issue')).toMatchObject({ title: null, messages: 0, channel: { state: 'revoked' } });
    expect(listed.find((e) => e.kind === 'discussion')).toMatchObject({ title: 'Seed swap ideas', channel: { state: 'active' } });
    expect((await w.mine.invoke<{ hits: unknown[] }>('drive/search-messages', { term: 'tomatoes' })).hits).toEqual([]);
  });

  it('reads everything again when an erased account is connected again', async () => {
    const w = await world();
    garden(w.gh);
    await w.sweep();
    const [source] = (await w.mine.invoke<{ sources: { id: string }[] }>('drive/message-sources', {})).sources;
    await w.mine.invoke('drive/remove-message-source', { sourceId: source!.id });
    // A connect adds the source again and binds again, with a window that starts from now.
    await w.mine.invoke('drive/add-message-source', { connectionId: w.ctx.connection.id, provider: GITHUB_MESSAGES_PROVIDER });
    w.clock.now = new Date('2026-12-10T12:05:00Z');
    w.ctx.scope.options = await w.def.bind!({} as ScopedConnectionContext, { backfillDays: 30 });
    expect(await w.sweep()).toMatchObject({ more: false });
    const { sources } = await w.mine.invoke<{ sources: { messages: number; threads: number; erased_at: string | null }[] }>('drive/message-sources', {});
    expect(sources[0]).toMatchObject({ threads: 3, messages: 9, erased_at: null });
  });

  it('stops at its request budget and carries on in the next call without landing anything twice', async () => {
    const w = await world();
    garden(w.gh);
    for (let i = 0; i < 6; i++) w.gh.issue(w.gh.repos[0]!, { at: `2026-12-0${i + 1}T15:00:00Z`, title: `Extra ${i}` });
    const passes: { landed: number; more: boolean }[] = [];
    for (let i = 0; i < 40; i++) {
      const result = await syncGithubMessages(w.ctx, { apiBase: API, now: () => w.clock.now, budget: 3 });
      passes.push({ landed: result.landed, more: !result.complete });
      if (result.complete) break;
    }
    expect(passes.at(-1)?.more).toBe(false);
    expect(passes.length).toBeGreaterThan(2);
    const { sources } = await w.mine.invoke<{ sources: { messages: number; threads: number }[] }>('drive/message-sources', {});
    expect(sources[0]).toMatchObject({ threads: 9, messages: 15 });
  });

  it('stops cleanly when GitHub says the token is out of requests', async () => {
    const w = await world();
    garden(w.gh);
    w.gh.limitAfter = 4;
    expect(await w.sweep()).toMatchObject({ more: true });
    w.gh.limitAfter = Infinity;
    expect(await w.sweep()).toMatchObject({ more: false });
    expect((await w.threads()).length).toBe(3);
  });

  it('fails a call whose token GitHub refuses, so the platform shows the connection as broken', async () => {
    const w = await world();
    garden(w.gh);
    (w.ctx as { secret: Record<string, string> }).secret = { token: 'github_pat_revoked' };
    await expect(w.sweep()).rejects.toThrow(/401/);
  });
});

describe('who reads what the GitHub source landed', () => {
  it('shows a second person nothing, in the same inbox or their own', async () => {
    const w = await world();
    garden(w.gh);
    await w.sweep();
    const [first] = await w.threads();
    const sam = principalId.parse(ulid());
    await w.host.admin.assignRole(w.staff, { principalId: sam, roleKey: 'owner', node: { tenantId: w.t, scopeId: w.inbox } });
    const asSam = await w.host.getScope(sam, w.t, w.inbox);
    expect((await asSam.invoke<{ entries: unknown[] }>('drive/list-message-threads', {})).entries).toEqual([]);
    expect((await asSam.invoke<{ hits: unknown[] }>('drive/search-messages', { term: 'tomatoes' })).hits).toEqual([]);
    await expect(asSam.invoke('drive/get-message-thread', { threadId: first!.id })).rejects.toMatchObject({ code: 'not_found' });

    const member = principalId.parse(ulid());
    await w.host.admin.assignRole(w.staff, { principalId: member, roleKey: 'member', node: { tenantId: w.t, scopeId: w.inbox } });
    await expect((await w.host.getScope(member, w.t, w.inbox)).invoke('drive/list-message-threads', {})).rejects.toMatchObject({ code: 'permission_denied' });
  });
});
