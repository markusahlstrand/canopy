/**
 * Which conversations need a person and which are worth knowing (`src/relevance.ts`). Everything
 * here is invented: no real account or message text.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { instant, platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { driveManifest, driveModule, DRIVE_PERM } from '../src/index.js';
import { ROLES } from '../src/provision.js';
import type { MessageChange } from '../spec/messages.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const NOW = '2026-12-10T12:00:00Z';
const hoursAgo = (h: number) => new Date(Date.parse(NOW) - h * 3_600_000).toISOString();

type Row = { id: string; title: string | null; why: string; about: string | null; vote: string | null; latest: { excerpt: string | null } | null };
type Relevant = { needs: Row[]; worth: Row[]; held: { total: number; entries: Row[] }; since: string };
type Weight = { kind: string; key: string; name: string | null; weight: number };
type Voted = { vote: string | null; weight: { kind: string; key: string; weight: number } | null };

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'relevance-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir, clock: () => instant.parse(NOW) }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'rel', name: 'Relevance' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  const person = async (roleKey: string) => {
    const who = principalId.parse(ulid());
    await host.admin.assignRole(staff, { principalId: who, roleKey, node: { tenantId: t, scopeId: s } });
    return host.getScope(who, t, s);
  };
  const maya = await person('owner');
  const connection = principalId.parse(ulid());
  await host.admin.grant(staff, { principalId: connection, permission: DRIVE_PERM.landMessages, node: { tenantId: t, scopeId: s }, grantedBy: staff as never });
  const lander = await host.getScope(connection, t, s);
  const land = (connectionId: string, changes: MessageChange[]) => lander.invoke('drive/land-message-changes', { connectionId, changes });
  await maya.invoke('drive/add-message-source', { connectionId: 'gh', provider: 'canopy.github' });
  await maya.invoke('drive/add-message-source', { connectionId: 'sl', provider: 'canopy.slack' });
  await land('gh', [{ change: 'source', accountRef: 'gh-1', accountLabel: '@maya-example · example-org', receiverRef: 'gh-1', receiverName: 'Maya Example' }, repo('garden'), repo('shed')]);
  await land('sl', [{ change: 'source', accountRef: 'T1', accountLabel: 'Example', receiverRef: 'U1', receiverName: 'maya' },
    { change: 'channel', externalId: 'C1', kind: 'channel', name: '#general', visibility: 'public', audience: 'public-channel' },
    { change: 'channel', externalId: 'D1', kind: 'dm', name: 'Sam Sample', visibility: 'direct', audience: 'im' }]);
  const relevant = (input: object = {}) => maya.invoke<Relevant>('drive/relevant-threads', input);
  const vote = (threadId: string, v: string | null, about?: string) => maya.invoke<Voted>('drive/vote-message-thread', { threadId, vote: v, ...(about ? { about } : {}) });
  const weights = async () => (await maya.invoke<{ weights: Weight[] }>('drive/relevance-weights', {})).weights;
  return { maya, person, land, relevant, vote, weights };
}

const repo = (name: string): MessageChange => ({ change: 'channel', externalId: name, kind: 'repo', name: 'example-org/' + name, visibility: 'private', audience: 'private-repo' });
type Say = { by?: string; name?: string; body?: string; ago?: number };
/** An issue and what is said in it, oldest first. `me` is Maya. */
const issue = (channel: string, id: string, says: Say[], state: 'open' | 'closed' = 'open'): MessageChange[] => [
  { change: 'thread', channel, externalId: id, kind: 'issue', title: `Issue ${id}`, state },
  ...says.map((s, i): MessageChange => ({
    change: 'message', channel, thread: id, externalId: `${id}-${i}`, kind: i ? 'comment' : 'description',
    senderRef: s.by === 'me' ? 'gh-1' : s.by ?? 'gh-2', senderName: s.by === 'me' ? 'Maya Example' : s.name ?? 'Sam Sample',
    body: s.body ?? 'Synthetic words', bodyFormat: 'markdown', sentAt: hoursAgo(s.ago ?? 10 - i),
  })),
];
const slack = (channel: string, id: string, body: string, ago = 5, by = 'U2'): MessageChange[] => [
  { change: 'thread', channel, externalId: id, kind: 'thread' },
  { change: 'message', channel, thread: id, externalId: `${channel}:${id}`, kind: 'message', senderRef: by, senderName: by === 'U1' ? 'maya' : 'Sam Sample', body, bodyFormat: 'slack', sentAt: hoursAgo(ago) },
];
const titles = (rows: Row[]) => rows.map((r) => r.title ?? r.latest?.excerpt);

describe('what needs the person', () => {
  it('is a direct message, a mention, or an answer to what they wrote', async () => {
    const w = await world();
    await w.land('gh', [
      ...issue('garden', '1', [{ body: 'Could @maya-example look at this?' }]),
      ...issue('garden', '2', [{ by: 'me', ago: 9 }, { ago: 3 }]),
      ...issue('garden', '3', [{ body: 'Nothing for anyone in particular' }]),
    ]);
    await w.land('sl', [...slack('D1', 'a', 'Are you there?', 2), ...slack('C1', 'b', 'Ask <@U1> about it', 4), ...slack('C1', 'c', 'Lunch?', 1)]);
    const { needs, worth } = await w.relevant();
    expect(needs.map((r) => [r.title ?? r.latest?.excerpt, r.why, r.about])).toEqual([
      ['Are you there?', 'direct', 'Sam Sample'],
      ['Issue 2', 'answered', 'Sam Sample'],
      ['Ask <@U1> about it', 'mention', 'Sam Sample'],
      ['Issue 1', 'mention', 'Sam Sample'],
    ]);
    expect(titles(worth)).toEqual(['Lunch?', 'Issue 3']);
  });

  it('is over once they answer, the issue closes, or only an app writes', async () => {
    const w = await world();
    await w.land('gh', [
      ...issue('garden', '1', [{ body: '@maya-example?' }, { by: 'me' }]),
      ...issue('garden', '2', [{ body: '@maya-example?' }], 'closed'),
      ...issue('garden', '3', [{ by: 'me' }, { by: 'gh-9', name: 'updates[bot]' }]),
    ]);
    const { needs, worth, held } = await w.relevant();
    expect(needs).toEqual([]);
    // Answered by the person: nothing to tell. Closed: worth knowing. An app's notice: held back.
    expect(titles(worth)).toEqual(['Issue 2']);
    expect(held.entries.map((r) => [r.title, r.why])).toEqual([['Issue 3', 'automatic']]);
  });

  it('does not take a longer name, a team or an address for a mention', async () => {
    const w = await world();
    await w.land('gh', [
      ...issue('garden', '1', [{ body: 'cc @maya-example-two' }]), ...issue('garden', '2', [{ body: 'mail sam@maya-example.test' }]),
      ...issue('garden', '3', [{ body: 'see @maya-example/reviewers' }]), ...issue('garden', '4', [{ body: '(@Maya-Example)' }]),
    ]);
    expect(titles((await w.relevant()).needs)).toEqual(['Issue 4']);
  });

  it('stays through every thumbs down and weight, and goes only when put away', async () => {
    const w = await world();
    await w.land('gh', issue('garden', '1', [{ body: '@maya-example?', ago: 5 }]));
    const [row] = (await w.relevant()).needs;
    await w.vote(row!.id, 'down');
    await w.vote(row!.id, 'down', 'sender');
    await w.maya.invoke('drive/set-relevance-weight', { kind: 'channel', key: 'canopy.github|garden', weight: -3 });
    expect((await w.relevant()).needs).toEqual([expect.objectContaining({ id: row!.id, why: 'mention', vote: 'down' })]);

    await w.maya.invoke('drive/put-away-message-thread', { threadId: row!.id, away: true });
    const put = await w.relevant();
    expect([put.needs, put.worth, put.held.total]).toEqual([[], [], 0]);
    // Something new is written: it is back.
    await w.land('gh', [{ change: 'message', channel: 'garden', thread: '1', externalId: '1-new', kind: 'comment', senderRef: 'gh-2', senderName: 'Sam Sample', body: 'Any news?', bodyFormat: 'markdown', sentAt: hoursAgo(1) }]);
    expect(titles((await w.relevant()).needs)).toEqual(['Issue 1']);
    await w.maya.invoke('drive/put-away-message-thread', { threadId: row!.id, away: true });
    await w.maya.invoke('drive/put-away-message-thread', { threadId: row!.id, away: false });
    expect(titles((await w.relevant()).needs)).toEqual(['Issue 1']);
  });

  it('put away, is out of the list until something new is written, and can be found among those put away', async () => {
    const w = await world();
    await w.land('gh', [...issue('garden', '1', [{ ago: 5 }]), ...issue('garden', '2', [{ ago: 4 }]), ...issue('shed', '3', [{ ago: 3 }])]);
    const list = async (away?: boolean, limit?: number, after?: string) =>
      w.maya.invoke<{ entries: { id: string; title: string }[]; next: string | null }>('drive/list-message-threads', { ...(away === undefined ? {} : { away }), ...(limit ? { limit } : {}), ...(after ? { after } : {}) });
    const all = (await list()).entries;
    expect(all).toHaveLength(3);
    const garden = all.find((t) => t.title === 'Issue 2')!;
    expect((await list(true)).entries).toEqual([]);
    await w.maya.invoke('drive/put-away-message-thread', { threadId: garden.id, away: true });
    expect((await list(true)).entries.map((t) => t.id)).toEqual([garden.id]);
    expect((await list()).entries).toHaveLength(3);
    // The others stay, and pages count what is left.
    const first = await list(false, 1);
    const second = await list(false, 1, first.next!);
    expect([...first.entries, ...second.entries].map((t) => t.id)).toEqual(all.filter((t) => t.id !== garden.id).map((t) => t.id));
    expect(second.next).toBeNull();
    expect(await w.maya.invoke('drive/get-message-thread', { threadId: garden.id })).toMatchObject({ away: true, vote: null });

    await w.land('gh', [{ change: 'message', channel: 'garden', thread: '2', externalId: '2-new', kind: 'comment', senderRef: 'gh-2', senderName: 'Sam Sample', body: 'Any news?', bodyFormat: 'markdown', sentAt: hoursAgo(1) }]);
    expect((await list(true)).entries).toEqual([]);
    expect(await w.maya.invoke('drive/get-message-thread', { threadId: garden.id })).toMatchObject({ away: false });
    // Another person's marks are not hers.
    expect((await (await w.person('owner')).invoke<{ entries: unknown[] }>('drive/list-message-threads', { away: true })).entries).toEqual([]);
  });
});

describe('what is worth knowing', () => {
  it('is the newest first, until a thumb says otherwise', async () => {
    const w = await world();
    await w.land('gh', [...issue('garden', '1', [{ ago: 40 }]), ...issue('shed', '2', [{ ago: 2 }]), ...issue('shed', '3', [{ ago: 3 }])]);
    let now = await w.relevant();
    expect(now.worth.map((r) => [r.title, r.why])).toEqual([['Issue 2', 'recent'], ['Issue 3', 'recent'], ['Issue 1', 'recent']]);

    // More like the oldest one: its repo goes first.
    expect(await w.vote(now.worth[2]!.id, 'up')).toEqual({ vote: 'up', weight: { kind: 'channel', key: 'canopy.github|garden', weight: 1 } });
    now = await w.relevant();
    expect(now.worth.map((r) => [r.title, r.why, r.vote])).toEqual([['Issue 1', 'more-channel', 'up'], ['Issue 2', 'recent', null], ['Issue 3', 'recent', null]]);

    // Less of the shed: this one goes at once, the other is held back and says why.
    await w.vote(now.worth[1]!.id, 'down');
    now = await w.relevant();
    expect(titles(now.worth)).toEqual(['Issue 1']);
    expect(now.held).toMatchObject({ total: 1, entries: [{ title: 'Issue 3', why: 'less-channel', about: 'example-org/shed' }] });
  });

  it('takes back exactly what a vote did, also at the end of the scale', async () => {
    const w = await world();
    await w.land('gh', [...issue('garden', '1', [{}]), ...issue('garden', '2', [{}])]);
    const [a, b] = (await w.relevant()).worth;
    const garden = async () => (await w.weights()).find((x) => x.key === 'canopy.github|garden')!.weight;
    await w.maya.invoke('drive/set-relevance-weight', { kind: 'channel', key: 'canopy.github|garden', weight: 3 });
    // Already at the top: the vote moves nothing, so taking it back moves nothing.
    await w.vote(a!.id, 'up'); await w.vote(a!.id, null);
    expect(await garden()).toBe(3);
    await w.vote(a!.id, 'down'); await w.vote(a!.id, 'down');
    expect(await garden()).toBe(2);
    // Up instead of down, then about the person: the repo is as it was.
    await w.vote(a!.id, 'up'); expect(await garden()).toBe(3);
    await w.vote(b!.id, 'down', 'sender'); expect(await garden()).toBe(3);
    expect((await w.weights()).find((x) => x.kind === 'sender')).toMatchObject({ name: 'Sam Sample', weight: -1 });
    await w.vote(b!.id, null);
    expect((await w.weights()).filter((x) => x.kind === 'sender')).toEqual([]);
  });

  it('puts just this one away without touching a weight', async () => {
    const w = await world();
    await w.land('gh', [...issue('garden', '1', [{ ago: 2 }]), ...issue('garden', '2', [{ ago: 3 }])]);
    const [a] = (await w.relevant()).worth;
    expect(await w.vote(a!.id, 'down', 'thread')).toEqual({ vote: 'down', weight: null });
    expect(titles((await w.relevant()).worth)).toEqual(['Issue 2']);
    await w.vote(a!.id, null);
    expect(titles((await w.relevant()).worth)).toEqual(['Issue 1', 'Issue 2']);
  });

  it('counts everything it holds back, and leaves out what is old', async () => {
    const w = await world();
    await w.land('gh', [...Array.from({ length: 8 }, (_, i) => issue('garden', String(i), [{ ago: i + 1 }])).flat(), ...issue('garden', 'old', [{ ago: 24 * 8 }])]);
    const { worth, held, since } = await w.relevant({ limit: 3, held: 2 });
    expect(since).toBe('2026-12-03T12:00:00.000Z');
    expect(titles(worth)).toEqual(['Issue 0', 'Issue 1', 'Issue 2']);
    expect(held.total).toBe(5);
    expect(held.entries.map((r) => [r.title, r.why])).toEqual([['Issue 3', 'outranked'], ['Issue 4', 'outranked']]);
  });
});

describe('whose it is', () => {
  it('answers another owner of the same inbox with nothing of it', async () => {
    const w = await world();
    await w.land('gh', issue('garden', '1', [{ body: '@maya-example?' }]));
    const [row] = (await w.relevant()).needs;
    const other = await w.person('owner');
    expect(await other.invoke('drive/relevant-threads', {})).toMatchObject({ needs: [], worth: [], held: { total: 0 } });
    expect(await other.invoke('drive/relevance-weights', {})).toEqual({ weights: [] });
    await expect(other.invoke('drive/vote-message-thread', { threadId: row!.id, vote: 'up' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(other.invoke('drive/put-away-message-thread', { threadId: row!.id, away: true })).rejects.toMatchObject({ code: 'not_found' });
    await expect(other.invoke('drive/set-relevance-weight', { kind: 'channel', key: 'canopy.github|garden', weight: 1 })).rejects.toMatchObject({ code: 'not_found' });
    const editor = await w.person('editor');
    await expect(editor.invoke('drive/relevant-threads', {})).rejects.toMatchObject({ code: 'permission_denied' });
  });

  it('keeps what was chosen when the account is disconnected and connected again', async () => {
    const w = await world();
    await w.land('gh', issue('garden', '1', [{}]));
    await w.maya.invoke('drive/set-relevance-weight', { kind: 'channel', key: 'canopy.github|garden', weight: 2 });
    const { sources } = await w.maya.invoke<{ sources: { id: string; provider: string }[] }>('drive/message-sources', {});
    await w.maya.invoke('drive/remove-message-source', { sourceId: sources.find((s) => s.provider === 'canopy.github')!.id });
    expect((await w.weights()).some((x) => x.key.startsWith('canopy.github'))).toBe(false);
    await w.maya.invoke('drive/add-message-source', { connectionId: 'gh', provider: 'canopy.github' });
    await w.land('gh', [repo('garden'), ...issue('garden', '1', [{}])]);
    expect((await w.weights()).find((x) => x.key === 'canopy.github|garden')).toMatchObject({ name: 'example-org/garden', weight: 2 });
    expect((await w.relevant()).worth[0]).toMatchObject({ why: 'more-channel' });
  });
});

describe('reading on', () => {
  const article = (n: number, ago: number, image?: string | null): MessageChange[] => [
    { change: 'thread', channel: 'news', externalId: 'a' + n, kind: 'thread', title: 'Article ' + n, url: 'https://garden.example/' + n, ...(image === undefined ? {} : { image }) },
    { change: 'message', channel: 'news', thread: 'a' + n, externalId: 'a' + n, kind: 'message', senderRef: null, senderName: null, body: 'Words', bodyFormat: 'text', sentAt: hoursAgo(ago) },
  ];
  async function feed() {
    const w = await world();
    await w.maya.invoke('drive/add-message-source', { connectionId: 'fd', provider: 'canopy.feed' });
    await w.land('fd', [{ change: 'source', accountRef: 'news', accountLabel: 'Garden Weekly', receiverRef: 'reader', receiverName: '' },
      { change: 'channel', externalId: 'news', kind: 'channel', name: 'Garden Weekly', visibility: 'public', audience: 'public-channel' }]);
    return w;
  }
  type Page = Relevant & { next: string | null };

  it('goes through this week by rank and then every week before it, each article once', async () => {
    const w = await feed();
    const ago = [1, 5, 5, 30, 100, 200, 210, 24 * 200, 24 * 201];
    await w.land('fd', ago.flatMap((h, i) => article(i, h)));
    await w.land('gh', issue('garden', '1', [{ ago: 2 }]));
    const seen: string[] = [];
    let after: string | null = null, pages = 0;
    do {
      const page: Page = await w.maya.invoke<Page>('drive/relevant-threads', { provider: 'canopy.feed', limit: 2, ...(after ? { after } : {}) });
      seen.push(...page.worth.map((t) => t.title!));
      after = page.next; pages++;
    } while (after && pages < 20);
    // Nothing from GitHub, and the half year with nothing in it is stepped over.
    expect([...seen].sort()).toEqual(ago.map((_, i) => 'Article ' + i));
    expect(seen.slice(-2)).toEqual(['Article 7', 'Article 8']);
    expect(pages).toBeLessThan(8);
    await expect(w.maya.invoke('drive/relevant-threads', { after: 'nonsense' })).rejects.toThrow('Invalid page cursor');
  });

  it('goes on as it was ranked when it began, whatever is weighed on the way', async () => {
    const w = await feed();
    await w.land('fd', Array.from({ length: 21 }, (_, i) => article(i, i + 1)).flat());
    const first = await w.maya.invoke<Page>('drive/relevant-threads', { provider: 'canopy.feed', limit: 20 });
    await w.vote(first.worth[0]!.id, 'up');
    const second = await w.maya.invoke<Page>('drive/relevant-threads', { provider: 'canopy.feed', limit: 20, after: first.next! });
    expect(second.worth.map((t) => t.title)).toEqual(['Article 20']);
    // Begun again, it is ranked anew.
    expect((await w.maya.invoke<Page>('drive/relevant-threads', { provider: 'canopy.feed', limit: 1 })).worth[0]!.why).toBe('more-channel');
  });

  it('finishes a week with more than it takes up at once before it goes to the one before', async () => {
    const w = await feed();
    await w.land('fd', [{ change: 'channel', externalId: 'loud', kind: 'channel', name: 'Loud', visibility: 'public', audience: 'public-channel' }]);
    const many = Array.from({ length: 400 }, (_, i) => article(i, 48 + i / 1000)).flat();
    for (let i = 0; i < many.length; i += 100) await w.land('fd', many.slice(i, i + 100));
    await w.land('fd', [...article(400, 72), ...article(401, 8 * 24).map((c) => ({ ...c, channel: 'loud' }) as MessageChange)]);
    await w.maya.invoke('drive/set-relevance-weight', { kind: 'channel', key: 'canopy.feed|loud', weight: 3 });
    const seen: string[] = [];
    let after: string | null = null;
    do {
      const page: Page = await w.maya.invoke<Page>('drive/relevant-threads', { provider: 'canopy.feed', limit: 20, ...(after ? { after } : {}) });
      seen.push(...page.worth.map((t) => t.title!));
      after = page.next;
    } while (after && seen.length < 500);
    expect(new Set(seen).size).toBe(402);
    expect(seen.slice(-2)).toEqual(['Article 400', 'Article 401']);
  });

  it('forgets the picture with the rest when the source is erased', async () => {
    const w = await feed();
    await w.land('fd', article(1, 1, 'https://cdn.example/1.jpg'));
    const { sources } = await w.maya.invoke<{ sources: { id: string; provider: string }[] }>('drive/message-sources', {});
    const [held] = (await w.maya.invoke<{ entries: { id: string }[] }>('drive/list-message-threads', { provider: 'canopy.feed' })).entries;
    await w.maya.invoke('drive/remove-message-source', { sourceId: sources.find((s) => s.provider === 'canopy.feed')!.id });
    expect(await w.maya.invoke('drive/get-message-thread', { threadId: held!.id })).toMatchObject({ title: null, image: null });
  });

  it('keeps the address of a picture, changes it with the article, and takes only one over https', async () => {
    const w = await feed();
    const picture = async () => (await w.maya.invoke<{ entries: { image: string | null; vote: string | null; id: string }[] }>('drive/list-message-threads', { provider: 'canopy.feed' })).entries[0]!;
    await w.land('fd', article(1, 1));
    expect((await picture()).image).toBeNull();
    await w.land('fd', article(1, 1, 'https://cdn.example/1.jpg'));
    expect(await picture()).toMatchObject({ image: 'https://cdn.example/1.jpg', vote: null });
    await w.vote((await picture()).id, 'up');
    expect((await picture()).vote).toBe('up');
    await expect(w.land('fd', article(1, 1, 'http://cdn.example/1.jpg'))).rejects.toThrow();
    await expect(w.land('fd', article(1, 1, 'data:image/png;base64,AA'))).rejects.toThrow();
  });
});
