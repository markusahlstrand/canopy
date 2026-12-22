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
import { DISCUSSION_MORE, FAILING_REST_MS, MAX_REPOS, syncGithubMessages } from '../src/sync.js';
import { API, FakeGithub, MAYA, NARROW_TOKEN, ownerId, SAM, TOKEN, nodeId } from './fake-github.js';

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
  const mine = await host.getScope(maya, t, inbox);
  const def = githubMessagesConnectorDefinition({ apiBase: API, now: () => clock.now });
  /** One connection of Maya's, as the platform holds it: its token, its binding's options and its state. */
  const connect = async (token: string, raw: Record<string, unknown>) => {
    const id = connectionId.parse(ulid());
    const { id: sourceId } = await mine.invoke<{ id: string }>('drive/add-message-source', { connectionId: id, provider: GITHUB_MESSAGES_PROVIDER });
    const state = new Map<string, unknown>();
    const ctx: ScopedConnectionContext = {
      connection: { id, tenantId: t, provider: GITHUB_MESSAGES_PROVIDER, vertical: 'drive', externalAccountRef: String(MAYA.id), expiresAt: null },
      secret: { token }, fetch: gh.fetch as never,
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
    /** Bind as the platform does: what was declared before stays unless it is named again. */
    let declared = raw;
    const bind = async (more: Record<string, unknown> = {}, secret = ctx.secret) => {
      declared = { ...declared, ...more };
      Object.assign(ctx, { secret });
      return ctx.scope.options = await def.bind!(ctx, declared);
    };
    await bind();
    return { id, sourceId, ctx, state, bind, sweep: () => def.sweep!(ctx) as Promise<{ landed: number; more: boolean }> };
  };
  const { ctx, state, sweep } = await connect(TOKEN, { ...(options.repos ? { repos: options.repos } : {}), backfillDays: options.backfillDays ?? 30 });
  const threads = async () => (await mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', { limit: 100 })).entries;
  const thread = async (title: string) => {
    const found = (await threads()).find((e) => e.title === title);
    if (!found) throw new Error(`no thread ${title}`);
    return mine.invoke<Thread>('drive/get-message-thread', { threadId: found.id });
  };
  return { host, staff, t, inbox, maya, gh, clock, ctx, state, mine, threads, thread, sweep, def, connect };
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
    const w = await world();
    const { def } = w;
    await expect(def.bind!(w.ctx, { repos: ['not a repo'] })).rejects.toThrow(/owner\/name/);
    expect(await def.bind!(w.ctx, { repos: ['a/b', 'a/b'], backfillFrom: '2026-01-01T00:00:00Z' })).toEqual({ repos: ['a/b'], backfillFrom: '2026-01-01T00:00:00.000Z', user: '1001', accountLabel: 'GitHub @maya-example' });
  });

  it('says whose the token is and for which owner, and takes the owner the person names only when GitHub agrees', async () => {
    const { def, ctx } = await world();
    const named = await def.bind!(ctx, { owner: '@maya-example' });
    expect(named).toMatchObject({ user: '1001', coverage: { id: '1001', login: 'maya-example' }, coverageBy: 'person', account: '1001/1001', accountLabel: 'GitHub @maya-example \u00b7 maya-example' });
    expect(named).not.toHaveProperty('owner');
    await expect(def.bind!(ctx, { owner: 'nobody-by-that-name' })).rejects.toThrow('GitHub knows no account called nobody-by-that-name');
    // A new token for another person's account never takes over this one.
    await expect(def.bind!(ctx, { user: '9999' })).rejects.toThrow('this connection is for another GitHub account');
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

  it('reads a repo from the start of the window again once the token reads it again', async () => {
    const w = await world();
    const { repo } = garden(w.gh);
    await w.sweep();
    const before = (await w.thread('Watering schedule drifts')).messages_in_order.map((m) => m.body);
    repo.readable = false;
    w.clock.now = new Date('2026-12-12T12:00:00Z'); // past the daily relist
    await w.sweep();
    expect((await w.threads()).find((e) => e.kind === 'issue')).toMatchObject({ title: null, messages: 0 });
    // One comment was deleted meanwhile: the source is the truth, so it does not come back.
    const comments = w.gh.comments.get(repo.full_name)!;
    comments.splice(comments.findIndex((c) => c.body === before.at(-1)), 1);
    repo.readable = true;
    w.clock.now = new Date('2026-12-13T12:30:00Z');
    await w.sweep();
    expect((await w.thread('Watering schedule drifts')).messages_in_order.map((m) => m.body)).toEqual(before.slice(0, -1));
    expect((await w.threads()).filter((e) => e.title === null || e.channel.state === 'revoked')).toEqual([]);
  });

  it('revokes what a narrower token no longer reads when the account is connected again', async () => {
    const w = await world();
    garden(w.gh);
    await w.sweep();
    // Connected again with a token that reads only the public repo.
    w.gh.narrow.add('example-org/notes');
    (w.ctx as { secret: Record<string, string> }).secret = { token: NARROW_TOKEN };
    w.clock.now = new Date('2026-12-10T12:05:00Z');
    w.ctx.scope.options = await w.def.bind!(w.ctx, { backfillDays: 30 });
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
    w.ctx.scope.options = await w.def.bind!(w.ctx, { backfillDays: 30 });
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

describe('reading GitHub without losing or wrongly erasing anything', () => {
  const drain = async (w: Awaited<ReturnType<typeof world>>, budget?: number, calls = 30) => {
    for (let i = 0; i < calls; i++) {
      const result = await syncGithubMessages(w.ctx, { apiBase: API, now: () => w.clock.now, ...(budget ? { budget } : {}) });
      if (result.complete) return i + 1;
    }
    throw new Error('never caught up');
  };
  const messagesOf = async (w: Awaited<ReturnType<typeof world>>) =>
    (await w.mine.invoke<{ sources: { messages: number }[] }>('drive/message-sources', {})).sources[0]!.messages;

  it('keeps a readable repo whose pull requests the token may not read, and asks for them only once a day', async () => {
    const w = await world();
    const { repo } = garden(w.gh);
    repo.deny = ['/pulls'];
    expect(await w.sweep()).toMatchObject({ more: false });
    const issue = await w.thread('Watering schedule drifts');
    expect(issue.messages_in_order).toHaveLength(3);
    expect((await w.threads()).find((e) => e.title === 'Add drip irrigation')?.channel.state).toBe('active');
    const asked = () => w.gh.requests.filter((r) => r.endsWith('/repos/example-org/garden/pulls/comments')).length;
    expect(asked()).toBe(1);
    w.clock.now = new Date('2026-12-10T12:10:00Z');
    await w.sweep();
    expect(asked()).toBe(1);
  });

  it('does not take comments that shifted between two pages for deleted', async () => {
    const w = await world();
    const repo = w.gh.repo('garden');
    const issue = w.gh.issue(repo, { at: '2026-12-01T09:00:00Z', title: 'Busy thread' });
    for (let i = 0; i < 101; i++) w.gh.comment(repo, issue, { at: `2026-12-02T${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00Z`, body: `Synthetic comment ${i}` });
    await w.sweep();
    expect((await w.thread('Busy thread')).messages_in_order).toHaveLength(102);
    // The issue changes; while its comments are read again, the first is deleted between two pages.
    issue.updated_at = '2026-12-10T09:00:00Z';
    w.gh.afterAnswer = (request, url) => {
      if (request.endsWith(`/issues/${issue.number}/comments`) && url.searchParams.get('page') === '1') {
        w.gh.comments.get(repo.full_name)!.shift();
        w.gh.afterAnswer = () => {};
      }
    };
    w.clock.now = new Date('2026-12-10T12:10:00Z');
    await w.sweep();
    const last = (await w.thread('Busy thread')).messages_in_order.find((m) => m.body === 'Synthetic comment 100');
    expect(last).toMatchObject({ deleted_at: null });
  });

  it('does not skip an issue that moved onto a page already read', async () => {
    const w = await world();
    const repo = w.gh.repo('garden');
    for (let i = 0; i < 51; i++) w.gh.issue(repo, { at: `2026-12-01T09:${String(i).padStart(2, '0')}:00Z` });
    // The first call reads one page of issues, then runs out.
    await syncGithubMessages(w.ctx, { apiBase: API, now: () => w.clock.now, budget: 3 });
    expect((await w.threads()).length).toBe(50);
    // The first issue is edited: it moves to the end, and the 51st moves up onto the first page.
    w.gh.issues.get(repo.full_name)![0]!.updated_at = '2026-12-09T09:00:00Z';
    await drain(w);
    expect((await w.threads()).map((e) => e.title)).toContain('Synthetic issue 51');
  });

  it('reads a repo that left the listing by its id, not under a name another repo has taken', async () => {
    const w = await world();
    for (let i = 0; i < MAX_REPOS; i++) w.gh.issue(w.gh.repo(`plot-${i}`), { at: '2026-12-01T09:00:00Z', title: `Plot ${i}` });
    await drain(w);
    // plot-0 is renamed and drops out of the listing; a new repo takes its old name.
    const moved = w.gh.repos[0]!;
    moved.full_name = 'example-org/plot-0-moved';
    w.gh.issues.set(moved.full_name, w.gh.issues.get('example-org/plot-0')!);
    w.gh.comments.set(moved.full_name, w.gh.comments.get('example-org/plot-0')!);
    w.gh.reviews.set(moved.full_name, w.gh.reviews.get('example-org/plot-0')!);
    w.gh.discussions.set(moved.full_name, w.gh.discussions.get('example-org/plot-0')!);
    for (let i = 0; i < 4; i++) w.gh.repo(`bed-${i}`);
    w.gh.issue(w.gh.repo('plot-0'), { at: '2026-12-11T09:00:00Z', title: 'Not Plot 0' });
    w.clock.now = new Date('2026-12-12T12:00:00Z');
    await drain(w);
    const listed = await w.threads();
    expect(listed.filter((e) => e.title === 'Not Plot 0')).toHaveLength(1);
    expect(listed.find((e) => e.title === 'Not Plot 0')?.channel.name).toBe('example-org/plot-0');
    expect(listed.find((e) => e.title === 'Plot 0')?.channel).toMatchObject({ name: 'example-org/plot-0-moved', state: 'active' });
  });

  it('reads every page of a pull request\'s reviews', async () => {
    const w = await world();
    const repo = w.gh.repo('garden');
    const pull = w.gh.issue(repo, { at: '2026-12-01T09:00:00Z', title: 'Much reviewed', pull: { merged_at: null } });
    for (let i = 0; i < 101; i++) w.gh.review(repo, pull, { at: '2026-12-02T09:00:00Z', body: `Synthetic review ${i}`, state: 'COMMENTED' });
    await w.sweep();
    expect((await w.thread('Much reviewed')).messages_in_order.filter((m) => m.kind === 'review')).toHaveLength(101);
  });

  it('takes a GraphQL rate limit for a pause, not for discussions turned off', async () => {
    const w = await world();
    const { notes } = garden(w.gh);
    w.gh.repos = [notes];
    w.gh.graphqlLimited = true;
    expect(await w.sweep()).toMatchObject({ more: true });
    w.gh.graphqlLimited = false;
    expect(await w.sweep()).toMatchObject({ more: false });
    expect((await w.threads()).map((e) => e.title)).toContain('Seed swap ideas');
  });

  it('reads every comment and reply of a long discussion before it erases anything', async () => {
    const w = await world();
    const notes = w.gh.repo('notes', { private: false, visibility: 'public', has_discussions: true });
    const d = w.gh.discussion(notes, { at: '2026-12-05T09:00:00Z', title: 'Long talk' });
    for (let i = 0; i < 60; i++) {
      d.comments.push({ id: nodeId('DC'), body: `Synthetic comment ${i}`, author: SAM, createdAt: '2026-12-05T10:00:00Z', updatedAt: '2026-12-05T10:00:00Z', replies: [] });
    }
    for (let i = 0; i < 35; i++) d.comments[59]!.replies.push({ id: nodeId('DR'), body: `Synthetic reply ${i}`, author: MAYA, createdAt: '2026-12-05T11:00:00Z', updatedAt: '2026-12-05T11:00:00Z' });
    await w.sweep();
    expect((await w.thread('Long talk')).messages_in_order).toHaveLength(1 + 60 + 35);
    // One that needs more reads than allowed lands what it read and erases nothing.
    for (let i = 0; i < 60; i++) for (let j = 0; j < 31; j++) d.comments[i]!.replies.push({ id: nodeId('DR'), body: `More ${i}.${j}`, author: SAM, createdAt: '2026-12-05T12:00:00Z', updatedAt: '2026-12-05T12:00:00Z' });
    d.updatedAt = '2026-12-10T09:00:00Z';
    w.clock.now = new Date('2026-12-10T12:10:00Z');
    await w.sweep();
    const read = await w.thread('Long talk');
    expect(read.messages_in_order.filter((m) => m.deleted_at)).toEqual([]);
    expect(DISCUSSION_MORE).toBeGreaterThan(0);
  });

  it('keeps every thread it repaired when a call runs out mid-repair', async () => {
    const w = await world({ backfillDays: 3 });
    const repo = w.gh.repo('garden');
    for (let i = 0; i < 6; i++) {
      const old = w.gh.issue(repo, { at: '2026-11-01T09:00:00Z', title: `Old ${i}` });
      const c = w.gh.comment(repo, old, { at: '2026-11-01T10:00:00Z', body: `Old comment ${i}` });
      c.updated_at = `2026-12-09T10:0${i}:00Z`;
      old.updated_at = '2026-11-01T10:00:00Z';
    }
    // Three requests a call: never enough to repair all six threads in one.
    await drain(w, 3);
    expect((await w.threads()).length).toBe(6);
  });

  it('repairs a thread with ninety-nine new comments without sending more than a batch', async () => {
    const w = await world({ backfillDays: 3 });
    const repo = w.gh.repo('garden');
    const old = w.gh.issue(repo, { at: '2026-11-01T09:00:00Z', title: 'Old and busy' });
    for (let i = 0; i < 99; i++) {
      const c = w.gh.comment(repo, old, { at: '2026-11-01T10:00:00Z', body: `Comment ${i}` });
      c.updated_at = `2026-12-09T10:${String(i % 60).padStart(2, '0')}:${String(Math.floor(i / 60)).padStart(2, '0')}Z`;
    }
    old.updated_at = '2026-11-01T10:00:00Z';
    expect(await w.sweep()).toMatchObject({ more: false });
    expect((await w.thread('Old and busy')).messages_in_order).toHaveLength(100);
  });

  it('reads past a named repo that fails for now, tries it again later, and does not revoke it', async () => {
    const w = await world({ repos: ['example-org/broken', 'example-org/garden'] });
    const broken = w.gh.repo('broken', { failLookup: 502 });
    w.gh.issue(broken, { at: '2026-12-03T09:00:00Z', title: 'Behind a 502' });
    garden(w.gh);
    expect(await w.sweep()).toMatchObject({ more: false });
    expect((await w.threads()).map((e) => e.title)).toContain('Watering schedule drifts');
    broken.failLookup = undefined;
    w.clock.now = new Date(w.clock.now.getTime() + FAILING_REST_MS + 60_000);
    await w.sweep();
    expect((await w.threads()).find((e) => e.title === 'Behind a 502')?.channel.state).toBe('active');
    // Known now, it fails its lookup at the next daily relist: it is kept, not revoked.
    broken.failLookup = 503;
    w.clock.now = new Date('2026-12-12T12:00:00Z');
    await w.sweep();
    expect((await w.threads()).find((e) => e.title === 'Behind a 502')?.channel.state).toBe('active');
  });

  it('starts reading discussions a repo turned on after its first read', async () => {
    const w = await world();
    const notes = w.gh.repo('notes', { has_discussions: false });
    await w.sweep();
    notes.has_discussions = true;
    w.gh.discussion(notes, { at: '2026-12-11T09:00:00Z', title: 'Now with discussions' });
    w.clock.now = new Date('2026-12-12T12:00:00Z');
    await w.sweep();
    expect((await w.threads()).map((e) => e.title)).toContain('Now with discussions');
  });

  it('carries on reading changed issues again where the last call stopped', async () => {
    const w = await world();
    const repo = w.gh.repo('garden');
    const issues = [0, 1, 2, 3].map((i) => w.gh.issue(repo, { at: `2026-12-01T0${i}:00:00Z`, title: `Bed ${i}` }));
    for (const issue of issues) for (let j = 0; j < 2; j++) w.gh.comment(repo, issue, { at: `2026-12-02T0${issue.number}:0${j}:00Z`, body: `On ${issue.number}: ${j}` });
    await w.sweep();
    const before = await messagesOf(w);
    // Every issue loses a comment; reading them all again takes more than one call can do.
    for (const issue of issues) {
      const list = w.gh.comments.get(repo.full_name)!;
      list.splice(list.findIndex((c) => c.number === issue.number), 1);
      issue.updated_at = '2026-12-10T09:00:00Z';
    }
    w.clock.now = new Date('2026-12-10T12:10:00Z');
    await drain(w, 3);
    const erased = (await Promise.all(issues.map((i) => w.thread(i.title)))).flatMap((t) => t.messages_in_order.filter((m) => m.deleted_at));
    expect(erased).toHaveLength(4);
    expect(before).toBe(12);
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

describe('one token per owner', () => {
  const GARDEN = 'github_pat_synthetic_garden_token_0', CLUB = 'github_pat_synthetic_club_token_000', RENEWED = 'github_pat_synthetic_renewed_0000';
  const at = '2026-12-01T09:00:00Z';
  const owner = (login: string) => ({ coverage: { id: String(ownerId(login)), login }, coverageBy: 'token' });
  type View = { id: string; state: string; account_label: string; channels: number; private_channels: number; threads: number; messages: number; shown_elsewhere: number };
  /** Two owners, each with a private repo, and a public one of the club's that every token reads. */
  async function owners() {
    const w = await world();
    const beds = w.gh.repo('beds', { full_name: 'example-garden/beds' });
    const notes = w.gh.repo('notes', { full_name: 'example-club/notes' });
    const open = w.gh.repo('open', { full_name: 'example-club/open', private: false, visibility: 'public' });
    const issues = { beds: w.gh.issue(beds, { at, title: 'Beds need compost' }), notes: w.gh.issue(notes, { at, title: 'Minutes of the meeting' }), open: w.gh.issue(open, { at, title: 'Open question' }) };
    w.gh.tokens.set(GARDEN, { owner: 'example-garden', expires: '2026-12-30 10:00:00 UTC' });
    w.gh.tokens.set(CLUB, { owner: 'example-club' });
    const source = async (id: string) => (await w.mine.invoke<{ sources: View[] }>('drive/message-sources', {})).sources.find((s) => s.id === id)!;
    const titles = async (sourceId?: string) => (await w.mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', { limit: 100, ...(sourceId ? { sourceId } : {}) })).entries.map((e) => e.title).sort();
    return { ...w, repos: { beds, notes, open }, issues, source, titles };
  }

  it('reads each owner\'s repositories through its own token, and not the public ones of others', async () => {
    const w = await owners();
    const garden = await w.connect(GARDEN, { backfillDays: 30, ...owner('example-garden') });
    const club = await w.connect(CLUB, { backfillDays: 30, ...owner('example-club') });
    await garden.sweep(); await club.sweep();
    expect(await w.titles(garden.sourceId)).toEqual(['Beds need compost']);
    expect(await w.titles(club.sourceId)).toEqual(['Minutes of the meeting', 'Open question']);
    expect(await w.source(garden.sourceId)).toMatchObject({ account_label: '@maya-example · example-garden', channels: 1, private_channels: 1 });
    expect(await w.source(club.sourceId)).toMatchObject({ account_label: '@maya-example · example-club', channels: 2, private_channels: 1 });
  });

  it('notes on bind which owner an earlier connection is for, and keeps what it had read', async () => {
    const w = await owners();
    w.gh.tokens.set(GARDEN, { owner: 'example-garden', expires: '2026-12-30 10:00:00 UTC' });
    // As before this change: bound with a window and nothing about the token, reading all it lists.
    const before = await w.connect(GARDEN, { backfillDays: 30 });
    const bound = before.ctx.scope.options;
    before.ctx.scope.options = { backfillFrom: bound.backfillFrom };
    await before.sweep();
    expect(await w.titles(before.sourceId)).toEqual(['Beds need compost', 'Open question']);
    const progress = structuredClone(before.state.get('github:progress')) as { backfillFrom: string };
    const noted = await before.bind({ backfillFrom: bound.backfillFrom });
    expect(noted).toMatchObject({ backfillFrom: progress.backfillFrom, user: '1001', ...owner('example-garden'), expiresAt: '2026-12-30T10:00:00.000Z' });
    w.clock.now = new Date('2026-12-12T12:00:00Z');
    await before.sweep();
    // The public repo it had read is still readable, so nothing of it is erased.
    expect(await w.titles(before.sourceId)).toEqual(['Beds need compost', 'Open question']);
  });

  it('notes a refused token and another owner than the person named, and changes nothing when GitHub is down', async () => {
    const w = await owners();
    const garden = await w.connect(GARDEN, { backfillDays: 30, coverage: { id: '5', login: 'somebody-else' }, coverageBy: 'person' });
    expect(garden.ctx.scope.options).toMatchObject({ coverage: { login: 'somebody-else' }, coverageBy: 'person', otherOwner: 'example-garden' });
    // Named wrongly, it lands nothing rather than another owner's conversations.
    await garden.sweep();
    expect(await w.titles(garden.sourceId)).toEqual([]);
    w.gh.tokens.set(GARDEN, { refused: true });
    expect(await garden.bind(owner('example-garden'))).toMatchObject({ ...owner('example-garden'), refusedAt: w.clock.now.toISOString() });
    const { fetch } = garden.ctx;
    Object.assign(garden.ctx, { fetch: async () => { throw new Error('network'); } });
    const down = await garden.bind();
    expect(down).toMatchObject(owner('example-garden'));
    expect(down).not.toHaveProperty('refusedAt');
    Object.assign(garden.ctx, { fetch });
  });

  it('reads nothing with a token GitHub shows is another owner\'s, not even a public repo of the owner named', async () => {
    const w = await owners();
    const wrong = await w.connect(GARDEN, { backfillDays: 30, ...owner('example-club'), coverageBy: 'person' });
    expect(wrong.ctx.scope.options).toMatchObject({ otherOwner: 'example-garden' });
    await expect(wrong.sweep()).resolves.toMatchObject({ more: false });
    expect(await w.source(wrong.sourceId)).toMatchObject({ channels: 0, threads: 0 });
    expect((await w.source(wrong.sourceId)).account_label).toContain('@maya-example');
    // The right token in its place is read.
    await wrong.bind({ tokenAt: '2026-12-10T12:30:00Z' }, { token: CLUB });
    await wrong.sweep();
    expect(await w.titles(wrong.sourceId)).toEqual(['Minutes of the meeting', 'Open question']);
  });

  it('stops reading when an approval shows the token is another owner\'s, and binding again says whose', async () => {
    const w = await owners();
    w.gh.tokens.set(GARDEN, { owner: 'example-garden', pending: true });
    const wrong = await w.connect(GARDEN, { backfillDays: 30, ...owner('example-club'), coverageBy: 'person' });
    expect(wrong.ctx.scope.options).not.toHaveProperty('otherOwner');
    await wrong.sweep();
    const before = await w.titles(wrong.sourceId);
    w.gh.tokens.set(GARDEN, { owner: 'example-garden' });
    w.gh.issue(w.repos.open, { at: '2026-12-12T09:00:00Z', title: 'Asked after the approval' });
    w.clock.now = new Date('2026-12-12T12:00:00Z'); // past the daily relist
    await expect(wrong.sweep()).rejects.toThrow('another owner');
    await expect(wrong.sweep()).rejects.toThrow('another owner');
    expect(await w.titles(wrong.sourceId)).toEqual(before);
    expect(await wrong.bind()).toMatchObject({ coverage: { login: 'example-club' }, otherOwner: 'example-garden' });
    await expect(wrong.sweep()).resolves.toMatchObject({ landed: 0, more: false });
    // One the person named rightly goes on as before.
    const right = await w.connect(CLUB, { backfillDays: 30, ...owner('example-club'), coverageBy: 'person' });
    await right.sweep();
    expect(await w.titles(right.sourceId)).toContain('Minutes of the meeting');
  });

  it('asks a renewed token at once what it reads, without reading anything from the start', async () => {
    const w = await owners();
    const club = await w.connect(CLUB, { backfillFrom: '2026-11-10T12:00:00Z', ...owner('example-club'), tokenAt: '2026-12-10T12:00:00Z' });
    await club.sweep();
    const later = w.gh.repo('rota', { full_name: 'example-club/rota' });
    w.gh.issue(later, { at, title: 'Rota for spring' });
    w.clock.now = new Date('2026-12-10T13:00:00Z');
    await club.sweep();
    expect(await w.titles(club.sourceId)).not.toContain('Rota for spring');
    w.gh.tokens.set(RENEWED, { owner: 'example-club' });
    await club.bind({ tokenAt: '2026-12-10T13:30:00Z' }, { token: RENEWED });
    const requests: string[] = [];
    w.gh.afterAnswer = (request, url) => { if (url.pathname.endsWith('/example-club/notes/issues')) requests.push(url.searchParams.get('since')!); };
    w.clock.now = new Date('2026-12-10T14:00:00Z');
    await club.sweep();
    expect(await w.titles(club.sourceId)).toEqual(['Minutes of the meeting', 'Open question', 'Rota for spring']);
    expect(requests).toEqual([w.issues.notes.updated_at]);
  });

  it('keeps asking a token that reads nothing yet, so an approval is noticed the same hour', async () => {
    const w = await owners();
    w.gh.tokens.set(CLUB, { owner: 'example-club', pending: true });
    const club = await w.connect(CLUB, { backfillDays: 30, ...owner('example-club'), coverageBy: 'person' });
    await club.sweep();
    expect(await w.source(club.sourceId)).toMatchObject({ channels: 0, threads: 0 });
    w.gh.tokens.set(CLUB, { owner: 'example-club' });
    w.clock.now = new Date('2026-12-10T12:11:00Z');
    await club.sweep();
    expect(await w.titles(club.sourceId)).toEqual(['Minutes of the meeting', 'Open question']);
  });

  it('shows a repo two tokens read once, and keeps it when one of them goes', async () => {
    const w = await owners();
    w.gh.comment(w.repos.notes, w.issues.notes, { at: '2026-11-20T10:00:00Z', body: 'Synthetic early comment' });
    w.gh.tokens.set('ghp_synthetic_classic_00000000000', {});
    // The classic token reads a month back; the club's own only the last week.
    const all = await w.connect('ghp_synthetic_classic_00000000000', { backfillDays: 30 });
    w.issues.notes.updated_at = '2026-12-08T09:00:00Z';
    await all.sweep();
    const club = await w.connect(CLUB, { backfillDays: 7, ...owner('example-club') });
    await club.sweep();
    expect(await w.titles()).toEqual(['Beds need compost', 'Minutes of the meeting', 'Open question']);
    expect(await w.source(all.sourceId)).toMatchObject({ channels: 3, threads: 3, shown_elsewhere: 0 });
    // It holds what the other had read further back too, from the moment it reads the repos.
    expect(await w.source(club.sourceId)).toMatchObject({ channels: 2, threads: 0, messages: 0, shown_elsewhere: 2 });
    // A reply the club's token reads first is in the one shown, though the other has not read since.
    w.gh.comment(w.repos.notes, w.issues.notes, { at: '2026-12-10T12:30:00Z', body: 'Synthetic late reply' });
    w.clock.now = new Date('2026-12-10T13:00:00Z');
    await club.sweep();
    expect((await w.thread('Minutes of the meeting')).messages_in_order.map((m) => m.body)).toContain('Synthetic late reply');

    await w.mine.invoke('drive/remove-message-source', { sourceId: all.sourceId });
    // What only the gone one covered is erased; what the club's token still covers is whole.
    expect((await w.titles()).filter(Boolean)).toEqual(['Minutes of the meeting', 'Open question']);
    expect((await w.thread('Minutes of the meeting')).messages_in_order.map((m) => m.body)).toEqual(['Synthetic early comment', 'Synthetic description', 'Synthetic late reply']);
    expect(JSON.stringify(await w.mine.invoke('drive/search-messages', { term: 'compost' }))).not.toContain('Beds');
  });
});
