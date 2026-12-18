/**
 * A person's GitHub and Slack conversations (`src/messages.ts`): landing, edits and deletes,
 * disconnecting, and above all who reads them. Every fixture here is invented: no real account,
 * token or message text.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId, type PrincipalId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { driveManifest, driveModule, DRIVE_PERM } from '../src/index.js';
import { ROLES } from '../src/provision.js';
import type { MessageChange } from '../spec/messages.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

type View = { id: string; state: string; account_label: string | null; receiver_name: string | null; channels: number; threads: number; messages: number; erased_at: string | null };
type Summary = { id: string; title: string | null; messages: number; from_others: number; channel: { name: string | null; visibility: string; audience: string; state: string }; latest: { excerpt: string | null } | null };
type Thread = Summary & { messages_in_order: { external_id: string; body: string | null; sender_name: string | null; edited_at: string | null; deleted_at: string | null; from_receiver: number }[] };
type Hit = { message_id: string; thread_id: string; excerpt: string | null };

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'messages-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'msg', name: 'Messages' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  const newScope = async () => {
    const s = scopeId.parse(ulid());
    await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
    await host.admin.activateScope(staff, t, s);
    return s;
  };
  /** Maya's inbox scope: she is its owner. */
  const inbox = await newScope();
  const maya = principalId.parse(ulid());
  await host.admin.assignRole(staff, { principalId: maya, roleKey: 'owner', node: { tenantId: t, scopeId: inbox } });
  /** The connection Maya made, as the platform grants a binding's landing: the declared key, nothing else. */
  const connection = principalId.parse(ulid());
  await host.admin.grant(staff, { principalId: connection, permission: DRIVE_PERM.landMessages, node: { tenantId: t, scopeId: inbox }, grantedBy: maya });
  const as = (who: PrincipalId, scope = inbox) => host.getScope(who, t, scope);
  const role = (who: PrincipalId, roleKey: string, scope = inbox) => host.admin.assignRole(staff, { principalId: who, roleKey, node: { tenantId: t, scopeId: scope } });
  const grantOn = (who: PrincipalId, entityType: string, entityId: string) => host.admin.grant(staff, {
    principalId: who, permission: DRIVE_PERM.readMessages, node: { tenantId: t, scopeId: inbox }, entity: { entityType, entityId }, grantedBy: maya,
  });
  const grantLand = (who: PrincipalId) => host.admin.grant(staff, { principalId: who, permission: DRIVE_PERM.landMessages, node: { tenantId: t, scopeId: inbox }, grantedBy: who });
  /** The inbox's own tables, for a test of what an earlier version left in them. */
  const database = () => (host as unknown as { scopeDbFor(t: string, s: string): DatabaseSync }).scopeDbFor(t, inbox);
  return { host, database, inbox, newScope, maya, connection, as, role, grantOn, grantLand };
}

const CONN = 'conn-github-maya';
const ghSource: MessageChange = { change: 'source', accountRef: 'gh-1001', accountLabel: '@maya-example', receiverRef: 'gh-1001', receiverName: 'Maya Example' };
const repo = (over: Partial<Extract<MessageChange, { change: 'channel' }>> = {}): MessageChange => ({
  change: 'channel', externalId: 'repo-1', kind: 'repo', name: 'example-org/garden', url: 'https://github.example/example-org/garden',
  visibility: 'private', audience: 'private-repo', ...over,
});
const issue = (over: Partial<Extract<MessageChange, { change: 'thread' }>> = {}): MessageChange => ({
  change: 'thread', channel: 'repo-1', externalId: 'issue:7', kind: 'issue', title: 'Watering schedule drifts in spring', state: 'open', ...over,
});
const comment = (externalId: string, over: Partial<Extract<MessageChange, { change: 'message' }>> = {}): MessageChange => ({
  change: 'message', channel: 'repo-1', thread: 'issue:7', externalId, kind: 'comment',
  senderRef: 'gh-2002', senderName: 'Sam Sample', body: `Synthetic comment ${externalId} about tomatoes`, bodyFormat: 'markdown',
  sentAt: '2026-12-01T10:00:00Z', sourceUpdatedAt: '2026-12-01T10:00:00Z', ...over,
});

async function connected() {
  const w = await world();
  const mine = await w.as(w.maya);
  const source = await mine.invoke<View>('drive/add-message-source', { connectionId: CONN, provider: 'canopy.github' });
  const land = async (changes: MessageChange[]) => (await w.as(w.connection)).invoke<{ applied: number; ignored: number; missing: { channel: string; thread: string }[] }>('drive/land-message-changes', { connectionId: CONN, changes });
  return { ...w, mine, source, land };
}

describe('landing', () => {
  it('lands a source, a channel, a thread and its messages, once', async () => {
    const w = await connected();
    const batch = [ghSource, repo(), issue(), comment('c1'), comment('c2', { senderRef: 'gh-1001', senderName: 'Maya Example', sentAt: '2026-12-02T09:00:00Z', sourceUpdatedAt: '2026-12-02T09:00:00Z' })];
    expect(await w.land(batch)).toEqual({ applied: 5, ignored: 0, missing: [] });
    // Redelivery writes nothing.
    expect(await w.land(batch)).toEqual({ applied: 0, ignored: 5, missing: [] });

    const { sources } = await w.mine.invoke<{ sources: View[] }>('drive/message-sources', {});
    expect(sources).toEqual([expect.objectContaining({ id: w.source.id, account_label: '@maya-example', receiver_name: 'Maya Example', channels: 1, threads: 1, messages: 2 })]);
    expect(sources[0]).not.toHaveProperty('owner');

    const page = await w.mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', {});
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]).toMatchObject({
      title: 'Watering schedule drifts in spring', messages: 2, from_others: 1,
      channel: { name: 'example-org/garden', visibility: 'private', audience: 'private-repo', state: 'active' },
      latest: { excerpt: 'Synthetic comment c2 about tomatoes' },
    });
    const thread = await w.mine.invoke<Thread>('drive/get-message-thread', { threadId: page.entries[0]!.id });
    expect(thread.messages_in_order.map((m) => [m.external_id, m.from_receiver])).toEqual([['c1', 0], ['c2', 1]]);
    expect(thread.messages_in_order[0]).not.toHaveProperty('landed_by');

    const { hits } = await w.mine.invoke<{ hits: Hit[] }>('drive/search-messages', { term: 'tomatoes' });
    expect(hits).toHaveLength(2);
    // A thread found by its title answers with its first message.
    expect((await w.mine.invoke<{ hits: Hit[] }>('drive/search-messages', { term: 'watering' })).hits.map((h) => h.excerpt)).toEqual(['Synthetic comment c1 about tomatoes']);
  });

  it('orders threads by their newest message and pages without skipping', async () => {
    const w = await connected();
    const threads = Array.from({ length: 5 }, (_, i) => [
      issue({ externalId: `issue:${i}`, title: `Thread ${i}` }),
      comment(`m${i}`, { thread: `issue:${i}`, sentAt: `2026-12-0${i + 1}T10:00:00Z` }),
    ]).flat();
    await w.land([ghSource, repo(), ...threads]);
    const first = await w.mine.invoke<{ entries: Summary[]; next: string | null }>('drive/list-message-threads', { limit: 2 });
    const second = await w.mine.invoke<{ entries: Summary[]; next: string | null }>('drive/list-message-threads', { limit: 2, after: first.next! });
    const third = await w.mine.invoke<{ entries: Summary[]; next: string | null }>('drive/list-message-threads', { limit: 2, after: second.next! });
    expect([...first.entries, ...second.entries, ...third.entries].map((e) => e.title)).toEqual(['Thread 4', 'Thread 3', 'Thread 2', 'Thread 1', 'Thread 0']);
    expect(third.next).toBeNull();
  });

  it('replaces the text only for a newer edit from the source', async () => {
    const w = await connected();
    await w.land([ghSource, repo(), issue(), comment('c1')]);
    // Older or as old as what landed: a page read out of order, or a redelivery.
    expect(await w.land([comment('c1', { body: 'stale', sourceUpdatedAt: '2026-11-30T00:00:00Z' })])).toEqual({ applied: 0, ignored: 1, missing: [] });
    expect(await w.land([comment('c1', { body: 'same time', sourceUpdatedAt: '2026-12-01T10:00:00Z' })])).toEqual({ applied: 0, ignored: 1, missing: [] });
    // Newer but saying the same thing: not an edit.
    expect(await w.land([comment('c1', { sourceUpdatedAt: '2026-12-02T08:00:00Z' })])).toEqual({ applied: 0, ignored: 1, missing: [] });
    expect(await w.land([comment('c1', { body: 'Corrected synthetic text', sourceUpdatedAt: '2026-12-03T08:00:00Z' })])).toEqual({ applied: 1, ignored: 0, missing: [] });
    const [thread] = (await w.mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries;
    const read = await w.mine.invoke<Thread>('drive/get-message-thread', { threadId: thread!.id });
    expect(read.messages_in_order[0]).toMatchObject({ body: 'Corrected synthetic text', edited_at: '2026-12-03T08:00:00.000Z' });
    // The old words are gone from search too.
    expect((await w.mine.invoke<{ hits: Hit[] }>('drive/search-messages', { term: 'tomatoes' })).hits).toEqual([]);
  });

  it('keeps a deleted message as a tombstone with its text gone, for good', async () => {
    const w = await connected();
    await w.land([ghSource, repo(), issue(), comment('c1'), comment('c2')]);
    expect(await w.land([{ change: 'message-deleted', externalId: 'c1' }])).toEqual({ applied: 1, ignored: 0, missing: [] });
    // A late copy of it does not bring the text back.
    expect(await w.land([comment('c1', { sourceUpdatedAt: '2026-12-09T00:00:00Z' })])).toEqual({ applied: 0, ignored: 1, missing: [] });
    const [thread] = (await w.mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries;
    expect(thread!.messages).toBe(1);
    const read = await w.mine.invoke<Thread>('drive/get-message-thread', { threadId: thread!.id });
    expect(read.messages_in_order[0]).toMatchObject({ external_id: 'c1', body: null, sender_name: null, deleted_at: expect.any(String) });
    expect((await w.mine.invoke<{ hits: Hit[] }>('drive/search-messages', { term: 'tomatoes' })).hits.map((h) => h.excerpt)).toEqual(['Synthetic comment c2 about tomatoes']);
  });

  it('remembers a delete that arrives before what it deletes, so a late landing does not bring it back', async () => {
    const w = await connected();
    await w.land([ghSource, repo()]);
    // A comment whose thread has not landed is skipped and reported, then deleted in the source.
    expect(await w.land([comment('c1')])).toMatchObject({ applied: 0, missing: [{ channel: 'repo-1', thread: 'issue:7' }] });
    expect(await w.land([{ change: 'message-deleted', externalId: 'c1' }])).toEqual({ applied: 1, ignored: 0, missing: [] });
    // The retry the protocol allows: the thread, then the comment again. The comment stays gone.
    expect(await w.land([issue(), comment('c1'), comment('c2')])).toEqual({ applied: 2, ignored: 1, missing: [] });
    expect((await w.mine.invoke<{ hits: Hit[] }>('drive/search-messages', { term: 'tomatoes' })).hits.map((h) => h.excerpt)).toEqual(['Synthetic comment c2 about tomatoes']);
    // A thread deleted before it landed does not land late, nor does anything said in it.
    expect(await w.land([{ change: 'thread-deleted', channel: 'repo-1', externalId: 'issue:8' }])).toEqual({ applied: 1, ignored: 0, missing: [] });
    expect(await w.land([issue({ externalId: 'issue:8', title: 'Deleted before it landed' }), comment('c8', { thread: 'issue:8' })])).toEqual({ applied: 0, ignored: 2, missing: [] });
    expect((await w.mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries.map((e) => e.title)).toEqual(['Watering schedule drifts in spring']);
  });

  it('removes a deleted thread and everything said in it', async () => {
    const w = await connected();
    await w.land([ghSource, repo(), issue(), comment('c1')]);
    const [thread] = (await w.mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries;
    await w.land([{ change: 'thread-deleted', channel: 'repo-1', externalId: 'issue:7' }]);
    expect((await w.mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries).toEqual([]);
    await expect(w.mine.invoke('drive/get-message-thread', { threadId: thread!.id })).rejects.toMatchObject({ code: 'not_found' });
    expect((await w.mine.invoke<{ hits: Hit[] }>('drive/search-messages', { term: 'watering' })).hits).toEqual([]);
    expect(await w.land([comment('c9')])).toEqual({ applied: 0, ignored: 1, missing: [] });
  });

  it('erases a channel the source no longer lets the person read', async () => {
    const w = await connected();
    await w.land([ghSource, repo(), issue(), comment('c1')]);
    await w.land([{ change: 'channel-revoked', externalId: 'repo-1' }]);
    const [thread] = (await w.mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries;
    expect(thread).toMatchObject({ title: null, messages: 0, channel: { state: 'revoked' } });
    expect((await w.mine.invoke<{ hits: Hit[] }>('drive/search-messages', { term: 'tomatoes' })).hits).toEqual([]);
    // Nothing lands while it is revoked; access given back starts the repo over: nothing erased shows,
    // and the connector lands the thread again when it next reads it.
    expect(await w.land([comment('c2')])).toEqual({ applied: 0, ignored: 1, missing: [] });
    expect(await w.land([repo()])).toEqual({ applied: 1, ignored: 0, missing: [] });
    expect((await w.mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries).toEqual([]);
    expect(await w.land([comment('c2')])).toMatchObject({ applied: 0, missing: [{ channel: 'repo-1', thread: 'issue:7' }] });
    expect(await w.land([issue(), comment('c2')])).toEqual({ applied: 2, ignored: 0, missing: [] });
    const [back] = (await w.mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries;
    const read = await w.mine.invoke<Thread>('drive/get-message-thread', { threadId: back!.id });
    expect(read.messages_in_order.map((m) => [m.external_id, m.body === null])).toEqual([['c2', false]]);
  });

  it('refuses a message whose channel has not landed, without landing the batch', async () => {
    const w = await connected();
    await expect(w.land([ghSource, comment('c1')])).rejects.toMatchObject({ code: 'validation_failed' });
    expect((await w.mine.invoke<{ sources: View[] }>('drive/message-sources', {})).sources[0]).toMatchObject({ channels: 0, account_label: null });
  });

  it('skips a message whose thread has not landed and says which, landing the rest', async () => {
    const w = await connected();
    expect(await w.land([ghSource, repo(), comment('c1'), comment('c2', { thread: 'issue:8' }), comment('c3', { thread: 'issue:8' })]))
      .toEqual({ applied: 2, ignored: 0, missing: [{ channel: 'repo-1', thread: 'issue:7' }, { channel: 'repo-1', thread: 'issue:8' }] });
    // The connector lands the thread and sends the message again.
    expect(await w.land([issue(), comment('c1')])).toEqual({ applied: 2, ignored: 0, missing: [] });
  });

  it('tombstones what a thread snapshot no longer lists, of those kinds only', async () => {
    const w = await connected();
    await w.land([ghSource, repo(), issue(), comment('c1'), comment('c2'), comment('d1', { kind: 'description' })]);
    expect(await w.land([{ change: 'thread-snapshot', channel: 'repo-1', thread: 'issue:7', kinds: ['comment'], present: ['c2'] }]))
      .toEqual({ applied: 1, ignored: 0, missing: [] });
    // Nothing more is missing the second time.
    expect(await w.land([{ change: 'thread-snapshot', channel: 'repo-1', thread: 'issue:7', kinds: ['comment'], present: ['c2'] }]))
      .toEqual({ applied: 0, ignored: 1, missing: [] });
    const [thread] = (await w.mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries;
    const read = await w.mine.invoke<Thread>('drive/get-message-thread', { threadId: thread!.id });
    expect(read.messages_in_order.map((m) => [m.external_id, m.body === null])).toEqual([['c1', true], ['c2', false], ['d1', false]]);
  });

  it('refuses a connection that now reaches another account', async () => {
    const w = await connected();
    await w.land([ghSource]);
    await expect(w.land([{ ...ghSource, accountRef: 'gh-9999' } as MessageChange])).rejects.toMatchObject({ code: 'conflict' });
  });

  it('lands only into a source a person added, and only as the connection', async () => {
    const w = await connected();
    const other = async (changes: MessageChange[], connectionId: string) => (await w.as(w.connection)).invoke('drive/land-message-changes', { connectionId, changes });
    await expect(other([ghSource], 'conn-nobody-added')).rejects.toMatchObject({ code: 'conflict' });
    // The owner reads; she does not land. Only the connection holds the landing key.
    await expect(w.mine.invoke('drive/land-message-changes', { connectionId: CONN, changes: [ghSource] })).rejects.toMatchObject({ code: 'permission_denied' });
  });
});

describe('disconnecting', () => {
  it('erases what was copied by default, and refuses to land until the account is connected again', async () => {
    const w = await connected();
    await w.land([ghSource, repo(), issue(), comment('c1')]);
    const view = await w.mine.invoke<View>('drive/remove-message-source', { sourceId: w.source.id });
    expect(view).toMatchObject({ state: 'disconnected', erased_at: expect.any(String), messages: 0, account_label: null, receiver_name: null });
    expect((await w.mine.invoke<{ sources: View[] }>('drive/message-sources', {})).sources[0]).toMatchObject({ account_label: null, receiver_name: null });
    const [thread] = (await w.mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries;
    expect(thread).toMatchObject({ title: null, channel: { name: null } });
    expect((await w.mine.invoke<{ hits: Hit[] }>('drive/search-messages', { term: 'tomatoes' })).hits).toEqual([]);
    await expect(w.land([comment('c2')])).rejects.toMatchObject({ code: 'conflict' });
  });

  it('starts over when an erased account is connected again: the same connection, nothing of what was erased', async () => {
    const w = await connected();
    await w.land([ghSource, repo(), issue(), comment('c1')]);
    await w.mine.invoke('drive/remove-message-source', { sourceId: w.source.id });
    const again = await w.mine.invoke<View>('drive/add-message-source', { connectionId: CONN, provider: 'canopy.github' });
    expect(again).toMatchObject({ id: w.source.id, state: 'active', erased_at: null, account_label: null, channels: 0, threads: 0, messages: 0 });
    expect((await w.mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries).toEqual([]);
    expect(await w.land([ghSource, repo(), issue(), comment('c2')])).toMatchObject({ missing: [] });
    expect((await w.mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries).toHaveLength(1);
  });

  it('keeps what was copied when asked, read-only until the person reconnects', async () => {
    const w = await connected();
    await w.land([ghSource, repo(), issue(), comment('c1')]);
    expect(await w.mine.invoke<View>('drive/remove-message-source', { sourceId: w.source.id, keep: true })).toMatchObject({ state: 'disconnected', erased_at: null, messages: 1 });
    await expect(w.land([comment('c2')])).rejects.toMatchObject({ code: 'conflict' });
    expect((await w.mine.invoke<{ hits: Hit[] }>('drive/search-messages', { term: 'tomatoes' })).hits).toHaveLength(1);
    expect(await w.mine.invoke<View>('drive/add-message-source', { connectionId: CONN, provider: 'canopy.github' })).toMatchObject({ id: w.source.id, state: 'active', messages: 1 });
    expect(await w.land([comment('c2')])).toEqual({ applied: 1, ignored: 0, missing: [] });
  });
});

describe('who reads a person\'s messages', () => {
  it('gives the read key to the owner role alone', () => {
    for (const role of ROLES) expect(role.permissions.includes(DRIVE_PERM.readMessages)).toBe(role.key === 'owner');
    for (const role of ROLES) expect(role.permissions.includes(DRIVE_PERM.landMessages)).toBe(false);
  });

  it('refuses a second person with no role in the inbox, and one in their own scope sees none of it', async () => {
    const w = await connected();
    await w.land([ghSource, repo(), issue(), comment('c1')]);
    const [thread] = (await w.mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries;
    const sam = principalId.parse(ulid());
    const stranger = await w.as(sam);
    for (const [operation, input] of [
      ['drive/message-sources', {}], ['drive/list-message-threads', {}], ['drive/search-messages', { term: 'tomatoes' }],
    ] as const) await expect(stranger.invoke(operation, input)).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(stranger.invoke('drive/get-message-thread', { threadId: thread!.id })).rejects.toMatchObject({ code: expect.stringMatching(/^(permission_denied|not_found)$/) });

    // Sam's own inbox is another scope: Maya's threads do not exist there.
    const samsInbox = await w.newScope();
    await w.role(sam, 'owner', samsInbox);
    const own = await w.as(sam, samsInbox);
    expect((await own.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries).toEqual([]);
    await expect(own.invoke('drive/get-message-thread', { threadId: thread!.id })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('refuses a viewer, editor or member of the inbox scope', async () => {
    const w = await connected();
    await w.land([ghSource, repo(), issue(), comment('c1')]);
    for (const roleKey of ['viewer', 'editor', 'member']) {
      const sam = principalId.parse(ulid());
      await w.role(sam, roleKey);
      const scope = await w.as(sam);
      await expect(scope.invoke('drive/list-message-threads', {})).rejects.toMatchObject({ code: 'permission_denied' });
      await expect(scope.invoke('drive/search-messages', { term: 'tomatoes' })).rejects.toMatchObject({ code: 'permission_denied' });
    }
  });

  it('shows a second person holding the same role nothing from a source they did not connect', async () => {
    const w = await connected();
    await w.land([ghSource, repo(), issue(), comment('c1')]);
    const [thread] = (await w.mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries;
    const sam = principalId.parse(ulid());
    await w.role(sam, 'owner');
    const scope = await w.as(sam);
    expect((await scope.invoke<{ sources: View[] }>('drive/message-sources', {})).sources).toEqual([]);
    expect((await scope.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries).toEqual([]);
    expect((await scope.invoke<{ hits: Hit[] }>('drive/search-messages', { term: 'tomatoes' })).hits).toEqual([]);
    // Answered as if it did not exist, so its existence is not something Sam can learn.
    await expect(scope.invoke('drive/get-message-thread', { threadId: thread!.id })).rejects.toMatchObject({ code: 'not_found' });
    await expect(scope.invoke('drive/list-message-threads', { sourceId: w.source.id })).rejects.toMatchObject({ code: 'not_found' });
    await expect(scope.invoke('drive/remove-message-source', { sourceId: w.source.id })).rejects.toMatchObject({ code: 'not_found' });
    await expect(scope.invoke('drive/add-message-source', { connectionId: CONN, provider: 'canopy.github' })).rejects.toMatchObject({ code: 'conflict' });
    // Maya's source is untouched by any of it.
    expect((await w.mine.invoke<{ sources: View[] }>('drive/message-sources', {})).sources[0]).toMatchObject({ state: 'active', messages: 1 });

    // Sam's own source in the same scope is Sam's alone.
    await scope.invoke('drive/add-message-source', { connectionId: 'conn-slack-sam', provider: 'canopy.slack' });
    const samsConnection = principalId.parse(ulid());
    await w.grantLand(samsConnection);
    await (await w.as(samsConnection)).invoke('drive/land-message-changes', { connectionId: 'conn-slack-sam', changes: [
      { change: 'channel', externalId: 'C1', kind: 'channel', name: 'garden-club', visibility: 'public', audience: 'public-channel' },
      { change: 'thread', channel: 'C1', externalId: '1700000000.000100', kind: 'thread' },
      { change: 'message', channel: 'C1', thread: '1700000000.000100', externalId: 'C1/1700000000.000100', kind: 'message', body: 'Synthetic tomatoes in Slack', bodyFormat: 'slack', sentAt: '2026-12-05T10:00:00Z' },
    ] });
    expect((await scope.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries.map((e) => e.channel.name)).toEqual(['garden-club']);
    expect((await w.mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries.map((e) => e.channel.name)).toEqual(['example-org/garden']);
    expect((await w.mine.invoke<{ hits: Hit[] }>('drive/search-messages', { term: 'tomatoes' })).hits.map((h) => h.excerpt)).toEqual(['Synthetic comment c1 about tomatoes']);
  });

  it('does not let a grant on a private channel stand in for having connected the source', async () => {
    const w = await connected();
    await w.land([ghSource, repo(), issue(), comment('c1')]);
    const [thread] = (await w.mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries;
    const sam = principalId.parse(ulid());
    await w.role(sam, 'member');
    // Even granted the read key on the channel and the thread themselves, Sam did not connect them.
    const { channel } = await w.mine.invoke<Thread & { channel: { id: string } }>('drive/get-message-thread', { threadId: thread!.id });
    await w.grantOn(sam, 'message_channel', channel.id);
    await w.grantOn(sam, 'message_thread', thread!.id);
    const scope = await w.as(sam);
    await expect(scope.invoke('drive/get-message-thread', { threadId: thread!.id })).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('one repo through two of a person\'s connections', () => {
  type Full = View & { private_channels: number; shown_elsewhere: number };
  const second = 'conn-github-maya-two';
  async function both() {
    const w = await connected();
    const other = await w.mine.invoke<Full>('drive/add-message-source', { connectionId: second, provider: 'canopy.github' });
    const landTwo = async (changes: MessageChange[]) => (await w.as(w.connection)).invoke<{ applied: number; missing: unknown[] }>('drive/land-message-changes', { connectionId: second, changes });
    const threads = async (sourceId?: string) => (await w.mine.invoke<{ entries: Summary[] }>('drive/list-message-threads', sourceId ? { sourceId } : {})).entries;
    const bodies = async () => { const [only] = await threads(); return (await w.mine.invoke<Thread>('drive/get-message-thread', { threadId: only!.id })).messages_in_order.map((m) => m.body); };
    const find = async (term: string) => (await w.mine.invoke<{ hits: Hit[] }>('drive/search-messages', { term })).hits;
    const sources = async () => (await w.mine.invoke<{ sources: Full[] }>('drive/message-sources', {})).sources;
    return { ...w, other, landTwo, threads, bodies, find, sources };
  }
  const said = (id: string) => `Synthetic comment ${id} about tomatoes`;
  const later = (id: string, day: number) => comment(id, { sentAt: `2026-12-0${day}T10:00:00Z`, sourceUpdatedAt: `2026-12-0${day}T10:00:00Z` });

  it('shows its threads once, in lists, counts and search, with what either one read', async () => {
    const w = await both();
    await w.land([ghSource, repo(), issue(), later('c1', 1)]);
    await w.landTwo([ghSource, repo(), issue(), later('c1', 1), later('c2', 2)]);
    expect(await w.threads()).toHaveLength(1);
    expect(await w.threads(w.source.id)).toHaveLength(1);
    expect(await w.threads(w.other.id)).toEqual([]);
    expect(await w.bodies()).toEqual([said('c1'), said('c2')]);
    expect((await w.find('tomatoes')).map((h) => h.excerpt).sort()).toEqual([said('c1'), said('c2')]);
    expect(await w.sources()).toMatchObject([{ channels: 1, private_channels: 1, threads: 1, messages: 2, shown_elsewhere: 0 }, { channels: 1, threads: 0, messages: 0, shown_elsewhere: 1 }]);
    // Deleted in the source, as the second one sees it: gone from the copy shown too.
    await w.landTwo([{ change: 'thread-snapshot', channel: 'repo-1', thread: 'issue:7', kinds: ['comment'], present: ['c2'] }]);
    expect(await w.bodies()).toEqual([null, said('c2')]);
    expect(await w.find('c1')).toEqual([]);
  });

  it('keeps every conversation the other still covers when one is disconnected, and erases both with the last', async () => {
    const w = await both();
    // The first read further back; the second never saw c1, nor issue 8.
    await w.land([ghSource, repo(), issue(), later('c1', 1), issue({ externalId: 'issue:8', title: 'Older synthetic question' })]);
    await w.land([repo({ externalId: 'repo-2', name: 'example-org/shed' }), issue({ channel: 'repo-2', title: 'Only in the first' })]);
    await w.landTwo([ghSource, repo(), issue(), later('c2', 2)]);
    await w.mine.invoke('drive/remove-message-source', { sourceId: w.source.id });
    expect((await w.threads(w.other.id)).map((t) => t.title)).toEqual(['Watering schedule drifts in spring', 'Older synthetic question']);
    expect((await w.find('tomatoes')).map((h) => h.excerpt).sort()).toEqual([said('c1'), said('c2')]);
    expect((await w.threads()).map((t) => t.title)).not.toContain('Only in the first');
    await w.mine.invoke('drive/remove-message-source', { sourceId: w.other.id });
    expect(await w.find('tomatoes')).toEqual([]);
  });

  it('keeps them when one loses the repo, until the other does too', async () => {
    const w = await both();
    await w.land([ghSource, repo(), issue(), later('c1', 1)]);
    await w.landTwo([ghSource, repo()]);
    await w.land([{ change: 'channel-revoked', externalId: 'repo-1' }]);
    expect(await w.threads()).toHaveLength(1);
    expect(await w.bodies()).toEqual([said('c1')]);
    await w.landTwo([{ change: 'channel-revoked', externalId: 'repo-1' }]);
    expect(await w.find('tomatoes')).toEqual([]);
  });

  const lost: MessageChange = { change: 'channel-revoked', externalId: 'repo-1' };

  it('gives a repo lost and read again its conversations back, so disconnecting the other loses nothing', async () => {
    const w = await both();
    const gone: MessageChange = { change: 'message-deleted', externalId: 'c0' };
    await w.land([ghSource, repo(), issue(), later('c0', 1), later('c1', 1), issue({ externalId: 'issue:8', title: 'Deleted while away' })]);
    await w.landTwo([ghSource, repo(), issue(), later('c1', 1), later('c2', 2)]);
    // c0 is deleted in the source in the same batch that loses the repo: a delete, not lost access.
    await w.land([gone, lost]);
    await w.landTwo([{ change: 'thread-deleted', channel: 'repo-1', externalId: 'issue:8' }, later('c3', 3)]);
    await w.land([repo()]);
    expect((await w.threads()).map((t) => t.title)).toEqual(['Watering schedule drifts in spring']);
    expect(await w.threads(w.source.id)).toHaveLength(1);
    expect(await w.bodies()).toEqual([said('c1'), said('c2'), said('c3')]);
    expect(await w.find('tomatoes')).toHaveLength(3);
    // What the source deleted stays deleted, however late it is sent again.
    expect(await w.land([later('c0', 1)])).toMatchObject({ applied: 0 });
    await w.mine.invoke('drive/remove-message-source', { sourceId: w.other.id });
    expect(await w.bodies()).toEqual([said('c1'), said('c2'), said('c3')]);
  });

  it('shows a repo the first gains after the second read it whole, not only from then on', async () => {
    const w = await both();
    await w.land([ghSource]);
    await w.landTwo([ghSource, repo(), issue(), later('c1', 1), later('c2', 2)]);
    await w.land([repo(), issue(), later('c3', 3)]);
    expect(await w.threads(w.source.id)).toHaveLength(1);
    expect(await w.bodies()).toEqual([said('c1'), said('c2'), said('c3')]);
    await w.mine.invoke('drive/remove-message-source', { sourceId: w.other.id });
    expect(await w.bodies()).toEqual([said('c1'), said('c2'), said('c3')]);
  });

  it('takes in what a later connection reads of a repo that was lost and read again before it', async () => {
    const w = await both();
    await w.land([ghSource, repo(), issue(), later('c1', 1), lost, repo()]);
    await w.landTwo([ghSource, repo(), issue(), later('c1', 1), later('c2', 2)]);
    expect(await w.bodies()).toEqual([said('c1'), said('c2')]);
    await w.mine.invoke('drive/remove-message-source', { sourceId: w.other.id });
    expect(await w.bodies()).toEqual([said('c1'), said('c2')]);
  });

  it('brings level copies that differ from before they were, and hides no message until then', async () => {
    const w = await both();
    await w.land([ghSource, repo(), issue(), later('c1', 1), later('c2', 2)]);
    await w.landTwo([ghSource, repo(), issue(), later('c1', 1), later('c2', 2), later('c3', 3)]);
    // As two accounts left them before one was landed in the other: the first never had c2, c1 is old there.
    w.database().prepare(`DELETE FROM drive_messages WHERE source_id = ? AND external_id IN ('c2', 'c3')`).run(w.source.id);
    w.database().prepare(`UPDATE drive_messages SET body = 'Older synthetic wording', source_updated_at = '2026-11-30T00:00:00.000Z' WHERE source_id = ? AND external_id = 'c1'`).run(w.source.id);
    expect((await w.find('tomatoes')).map((h) => h.excerpt)).toEqual(expect.arrayContaining([said('c2'), said('c3')]));
    expect(await w.threads()).toHaveLength(2);
    // The next time the repo is listed, though nothing about it changed.
    expect(await w.land([repo()])).toMatchObject({ applied: 0 });
    expect(await w.threads()).toHaveLength(1);
    expect(await w.threads(w.source.id)).toHaveLength(1);
    expect(await w.bodies()).toEqual([said('c1'), said('c2'), said('c3')]);
  });

  it('does not take a blank left by access lost under an earlier version for a delete', async () => {
    const w = await both();
    await w.land([ghSource, repo(), issue(), later('c1', 1)]);
    await w.landTwo([ghSource, repo(), issue(), later('c1', 1)]);
    // Then, a repo lost and read again kept its blanks, with nothing to say why they are blank.
    w.database().prepare('UPDATE drive_messages SET body = NULL, sender_name = NULL, deleted_at = ? WHERE source_id = ?').run('2026-12-03T00:00:00.000Z', w.source.id);
    w.database().prepare('UPDATE drive_message_threads SET title = NULL, url = NULL WHERE channel_id IN (SELECT id FROM drive_message_channels WHERE source_id = ?)').run(w.source.id);
    // The whole copy is shown, not hidden behind the blank one.
    expect((await w.find('tomatoes')).map((h) => h.excerpt)).toEqual([said('c1')]);
    expect((await w.threads(w.other.id)).map((t) => t.messages)).toEqual([1]);
    await w.landTwo([repo()]);
    await w.land([repo()]);
    expect(await w.threads()).toMatchObject([{ title: 'Watering schedule drifts in spring', messages: 1 }]);
    expect(await w.bodies()).toEqual([said('c1')]);
    expect(await w.find('tomatoes')).toHaveLength(1);
    const { body } = w.database().prepare('SELECT body FROM drive_messages WHERE source_id = ?').get(w.other.id) as { body: string | null };
    expect(body).toBe(said('c1'));
  });

  it('takes a delete from under an earlier version for one where an older message is still there', async () => {
    const w = await both();
    await w.land([ghSource, repo(), issue(), later('c1', 1), later('c2', 2)]);
    await w.landTwo([ghSource, repo(), issue(), later('c1', 1), later('c2', 2)]);
    await w.mine.invoke('drive/remove-message-source', { sourceId: w.source.id, keep: true });
    // Then, a delete left a blank and no word of its own. Losing the repo would have blanked c1 as well.
    w.database().prepare(`UPDATE drive_messages SET body = NULL, sender_name = NULL, deleted_at = ? WHERE source_id = ? AND external_id = 'c2'`).run(new Date(Date.now() + 1000).toISOString(), w.other.id);
    await w.mine.invoke('drive/add-message-source', { connectionId: CONN, provider: 'canopy.github' });
    expect(await w.threads()).toHaveLength(1);
    expect(await w.bodies()).toEqual([said('c1'), null]);
    expect(await w.find('c2')).toEqual([]);
  });

  it('takes a delete that names only the message out of every copy, and only where the source reads the repo', async () => {
    const w = await both();
    await w.land([ghSource, repo(), issue(), later('c1', 1), later('c2', 2)]);
    await w.landTwo([ghSource, repo(), issue(), later('c1', 1)]);
    await w.landTwo([{ change: 'message-deleted', externalId: 'c1' }]);
    expect(await w.bodies()).toEqual([null, said('c2')]);
    expect(await w.find('c1')).toEqual([]);
    // The second does not read the shed: its word on a message there counts for nothing.
    await w.land([repo({ externalId: 'repo-2', name: 'example-org/shed' }), issue({ channel: 'repo-2' }), later('s1', 3)].map((c) => c.change === 'message' ? { ...c, channel: 'repo-2' } : c));
    await w.landTwo([{ change: 'message-deleted', externalId: 's1' }]);
    expect(await w.find('s1')).toHaveLength(1);
  });

  it('takes over edits, deletes and what became of a thread while it was disconnected, keeping what only it has', async () => {
    const w = await both();
    const away = issue({ externalId: 'issue:8', title: 'Deleted while away' });
    await w.land([ghSource, repo(), issue(), away, later('c0', 1), later('c1', 1), later('c2', 2)]);
    await w.landTwo([ghSource, repo(), issue(), away, later('c1', 1), later('c2', 2)]);
    await w.mine.invoke('drive/remove-message-source', { sourceId: w.source.id, keep: true });
    w.database().prepare(`DELETE FROM drive_messages WHERE source_id = ? AND external_id = 'c0'`).run(w.other.id);
    await w.landTwo([
      issue({ title: 'Watering is fixed', state: 'closed' }), { change: 'thread-deleted', channel: 'repo-1', externalId: 'issue:8' },
      comment('c1', { body: 'Corrected synthetic wording', sentAt: '2026-12-01T10:00:00Z', sourceUpdatedAt: '2026-12-05T10:00:00Z' }),
      { change: 'message-deleted', externalId: 'c2' },
    ]);
    await w.mine.invoke('drive/add-message-source', { connectionId: CONN, provider: 'canopy.github' });
    expect(await w.threads()).toMatchObject([{ title: 'Watering is fixed', state: 'closed' }]);
    expect(await w.threads(w.source.id)).toHaveLength(1);
    expect((await w.bodies()).sort()).toEqual(['Corrected synthetic wording', said('c0'), null].sort());
    expect(await w.find('c2')).toEqual([]);
  });

  it('keeps a kept copy apart from the live one, and catches it up when it is connected again', async () => {
    const w = await both();
    await w.land([ghSource, repo(), issue(), later('c1', 1)]);
    await w.landTwo([ghSource, repo(), issue(), later('c1', 1)]);
    await w.mine.invoke('drive/remove-message-source', { sourceId: w.source.id, keep: true });
    await w.landTwo([later('c2', 2)]);
    expect(await w.threads()).toHaveLength(1);
    expect(await w.threads(w.source.id)).toEqual([]);
    await w.mine.invoke('drive/add-message-source', { connectionId: CONN, provider: 'canopy.github' });
    expect(await w.threads(w.source.id)).toHaveLength(1);
    expect(await w.bodies()).toEqual([said('c1'), said('c2')]);
  });

  it('reaches no one else\'s copy: a second person\'s source of the same repo is neither read, written nor hidden', async () => {
    const w = await both();
    const sam = principalId.parse(ulid());
    await w.role(sam, 'owner');
    const sams = await w.as(sam);
    const theirs = await sams.invoke<View>('drive/add-message-source', { connectionId: 'conn-github-sam', provider: 'canopy.github' });
    await w.grantLand(w.connection);
    await (await w.as(w.connection)).invoke('drive/land-message-changes', { connectionId: 'conn-github-sam', changes: [ghSource, repo(), issue()] });
    await w.land([ghSource, repo(), issue(), later('c1', 1)]);
    expect(await sams.invoke<{ sources: Full[] }>('drive/message-sources', {})).toMatchObject({ sources: [{ id: theirs.id, threads: 1, messages: 0, shown_elsewhere: 0 }] });
    await w.mine.invoke('drive/remove-message-source', { sourceId: w.source.id });
    expect(await sams.invoke('drive/search-messages', { term: 'tomatoes' })).toEqual({ hits: [] });
    expect((await sams.invoke<{ entries: Summary[] }>('drive/list-message-threads', {})).entries).toMatchObject([{ title: 'Watering schedule drifts in spring', messages: 0 }]);
  });
});
