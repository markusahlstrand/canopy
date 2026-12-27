/** A feed end to end: invented feeds on one side, the real drive module's message store on the other. */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { connectionId, instant, platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { isConnectorRefusal, ulid, type FetchLike, type ScopedConnectionContext } from '@substrat-run/kernel';
import { defineConnectors } from '@substrat-run/vertical-host/connectors';
import { driveManifest, driveModule, DRIVE_PERM } from '@canopy/scope-drive';
import { ROLES } from '@canopy/scope-drive/provision';
import { feedAddress, feedConnectorDefinition, feedLinks, FEED_MESSAGES_PROVIDER, findFeed, FRESH_MS, parseFeed, plainText, readFeed, type MessageEvent } from '../src/index.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const URL_ = 'https://garden.example/feed.xml';
const RSS = (items: string, title = 'Garden Weekly') => `<?xml version="1.0"?><rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>${title}</title><link>https://garden.example/</link>${items}</channel></rss>`;
const item = (n: number, more = '') => `<item><title>Article ${n}</title><link>https://garden.example/${n}</link><guid>g${n}</guid><pubDate>Tue, 0${n} Dec 2026 08:00:00 GMT</pubDate><description>&lt;p&gt;Words &amp;amp; more ${n}&lt;/p&gt;</description>${more}</item>`;

describe('reading a feed', () => {
  it('reads RSS, with its markup as words', () => {
    expect(parseFeed(RSS(item(1, '<dc:creator><![CDATA[Sam <Sample>]]></dc:creator>')), URL_)).toEqual({
      title: 'Garden Weekly', url: 'https://garden.example/',
      items: [{ id: 'g1', title: 'Article 1', url: 'https://garden.example/1', author: 'Sam', text: 'Words & more 1', publishedAt: '2026-12-01T08:00:00.000Z', updatedAt: null, image: null }],
    });
  });

  it('finds the picture of an article wherever the feed gives it', () => {
    const image = (more: string) => parseFeed(RSS(`<item><title>T</title><link>https://garden.example/1</link>${more}</item>`), URL_)!.items[0]!.image;
    // The largest that is a picture.
    expect(image('<media:content url="https://cdn.example/s.jpg" medium="image" width="200"/><media:content url="https://cdn.example/l.jpg" medium="image" width="1200"/><media:content url="https://cdn.example/v.mp4" type="video/mp4" width="1920"/>')).toBe('https://cdn.example/l.jpg');
    expect(image('<media:group><media:content url="https://cdn.example/v.mp4" type="video/mp4"><media:thumbnail url="https://cdn.example/t.jpg"/></media:content></media:group>')).toBe('https://cdn.example/t.jpg');
    expect(image('<enclosure url="https://cdn.example/a.mp3" type="audio/mpeg"/><itunes:image href="https://cdn.example/cover.jpg"/>')).toBe('https://cdn.example/cover.jpg');
    expect(image('<enclosure url="http://cdn.example/e.png?w=1&amp;h=2" type="image/png"/>')).toBe('https://cdn.example/e.png?w=1&h=2');
    // In its text: past what counts readers, and against the feed's own address.
    expect(image('<description>&lt;img src="https://count.example/p.gif" width="1" height="1"&gt;&lt;img alt="a" src="/pics/1.jpg"&gt; Words</description>')).toBe('https://garden.example/pics/1.jpg');
    expect(image('<content:encoded><![CDATA[<figure><img src="https://cdn.example/c.webp"></figure>]]></content:encoded>')).toBe('https://cdn.example/c.webp');
    expect(image('<description><![CDATA[<img width=600 src=/photo.jpg>]]></description>')).toBe('https://garden.example/photo.jpg');
    // One too long to keep once it is over https is left out, and does not stop the feed.
    expect(image(`<enclosure url="http://cdn.example/${'a'.repeat(2000 - 'http://cdn.example/'.length)}" type="image/png"/>`)).toBeNull();
    expect(image(`<content>${'<b/>'.repeat(150_000)}<img src="/last.jpg"/></content>`)).toBe('https://garden.example/last.jpg');
    expect(image('<description>&lt;img src="data:image/gif;base64,R0"&gt;&lt;img src="javascript:x"&gt;</description>')).toBeNull();
  });

  it('reads Atom and RSS 1, with relative addresses against the feed', () => {
    const atom = parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><title type="html">Type &amp;amp; Notes</title><link rel="self" href="/atom"/><link href="/"/>
      <entry><id>tag:1</id><title>A serif</title><link rel="edit" href="/edit"/><link rel="alternate" href="/serif"/><author><name>Kim Alder</name></author>
      <published>2026-12-01T08:00:00Z</published><updated>2026-12-02T08:00:00+01:00</updated><summary>Four weights</summary></entry></feed>`, 'https://type.example/atom')!;
    expect(atom).toMatchObject({ title: 'Type & Notes', url: 'https://type.example/', items: [{ id: 'tag:1', url: 'https://type.example/serif', author: 'Kim Alder', publishedAt: '2026-12-01T08:00:00.000Z', updatedAt: '2026-12-02T07:00:00.000Z' }] });
    const rdf = parseFeed(`<rdf:RDF><channel><title>Old</title></channel><item rdf:about="https://old.example/1"><title>One</title><dc:date>2026-12-01</dc:date></item></rdf:RDF>`, 'https://old.example/')!;
    expect(rdf.items).toMatchObject([{ id: 'https://old.example/1', title: 'One' }]);
  });

  it('is not led astray by broken or hostile text', () => {
    expect(parseFeed('<html><body>Not a feed</body></html>', URL_)).toBeNull();
    expect(parseFeed('', URL_)).toBeNull();
    // Cut off, an unclosed element, a stray end tag.
    expect(parseFeed('<rss><channel><title>T</title></b><item><title>One</title><description>cut', URL_)!.items).toMatchObject([{ title: 'One', text: 'cut' }]);
    // Entities a document declares are never expanded.
    const bomb = `<!DOCTYPE x [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;&a;">]><rss><channel><title>&b;</title><item><title>&b;</title></item></channel></rss>`;
    expect(parseFeed(bomb, URL_)!.items[0]!.title).toBe('&b;');
    // Only an address a person could open.
    const link = parseFeed(RSS('<item><title>X</title><link>javascript:alert(1)</link></item>'), URL_)!.items[0]!;
    expect(link.url).toBeNull();
    expect(plainText('a<script>steal()</script>b<style>x{}</style><br>c')).toBe('a b\nc');
    const deep = '<rss><channel><title>D</title>' + '<a>'.repeat(50_000);
    expect(parseFeed(deep, URL_)!.title).toBe('D');
    // Open brackets that never close cost no more than their length.
    const started = performance.now();
    plainText('<a'.repeat(100_000));
    parseFeed(RSS(`<item><title>${'&lt;a'.repeat(200_000)}</title></item>`), URL_);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('takes only an address on the public web, over https', () => {
    expect(feedAddress('garden.example/feed')).toBe('https://garden.example/feed');
    expect(feedAddress('feed://garden.example/feed#top')).toBe('https://garden.example/feed');
    expect(feedAddress('http://garden.example/feed')).toBe('https://garden.example/feed');
    for (const bad of ['', 'localhost/feed', 'https://127.0.0.1/', 'https://2130706433/', 'https://0x7f.1/', 'https://[::1]/', 'https://nas.local/feed', 'https://a.internal/', 'https://user:pw@garden.example/', 'https://garden.example:8443/', 'file:///etc/passwd', 'ftp://garden.example/']) {
      expect(feedAddress(bad), bad).toBeNull();
    }
  });
});

type Reply = { status?: number; body?: string; headers?: Record<string, string> } | Error;
/** A web of invented addresses, which remembers what it was asked. */
function web(pages: Record<string, Reply>) {
  const asked: { url: string; headers: Record<string, string> }[] = [];
  const fetch = (async (url: string, init?: { headers?: Record<string, string> }) => {
    asked.push({ url, headers: init?.headers ?? {} });
    const page = pages[url];
    if (page instanceof Error) throw page;
    return new Response(page?.status === 304 ? null : page?.body ?? '', { status: page ? page.status ?? 200 : 404, headers: page?.headers });
  }) as unknown as FetchLike;
  return { fetch, asked, pages };
}

describe('finding and refusing', () => {
  it('follows the feed a page names, and not its comments', async () => {
    const page = `<link rel="alternate" type="application/rss+xml" title="Comments" href="/comments/feed"><link href='/feed.xml' type='application/atom+xml' rel='alternate'>`;
    expect(feedLinks(page, 'https://garden.example/')).toEqual(['https://garden.example/feed.xml', 'https://garden.example/comments/feed']);
    const w = web({ 'https://garden.example/': { body: page }, [URL_]: { body: RSS(item(1)) } });
    expect(await findFeed('https://garden.example/', w.fetch)).toMatchObject({ url: URL_, feed: { title: 'Garden Weekly' } });
    // A page cannot send Canopy to a private address.
    const inward = web({ 'https://garden.example/': { body: `<link rel="alternate" type="application/rss+xml" href="https://169.254.169.254/latest">` } });
    await expect(findFeed('https://garden.example/', inward.fetch)).rejects.toMatchObject({ problem: 'not-a-feed' });
    expect(inward.asked).toHaveLength(1);
    // Nor to another site: a connection reaches the host that was typed, and says where to go instead.
    const away = web({ 'https://garden.example/': { body: `<link rel="alternate" type="application/rss+xml" href="https://feeds.example/garden">` } });
    await expect(findFeed('https://garden.example/', away.fetch)).rejects.toMatchObject({ problem: 'elsewhere', message: expect.stringContaining('https://feeds.example/garden') });
    expect(away.asked).toHaveLength(1);
  });

  it('tells the platform\'s refusal from the feed\'s own', async () => {
    const answer = (r: Reply) => readFeed(URL_, web({ [URL_]: r }).fetch);
    await expect(answer({ status: 403, body: '{}', headers: { 'x-substrat-egress': 'refused' } })).rejects.toMatchObject({ problem: 'not-allowed', message: expect.stringContaining('garden.example was not the address you entered') });
    await expect(answer({ status: 403 })).rejects.toMatchObject({ problem: 'refused' });
    await expect(answer({ status: 410 })).rejects.toMatchObject({ problem: 'gone' });
    await expect(answer({ status: 500 })).rejects.toMatchObject({ problem: 'unreachable' });
    await expect(answer(new Error('no route'))).rejects.toMatchObject({ problem: 'unreachable' });
    await expect(answer({ body: 'x', headers: { 'content-length': '9000000' } })).rejects.toMatchObject({ problem: 'too-large' });
    await expect(answer({ body: '<p>hello</p>' })).rejects.toMatchObject({ problem: 'not-a-feed' });
  });
});

type Row = { title: string | null; image: string | null; url: string | null; last_message_at: string; channel: { name: string | null; visibility: string }; latest: { sender_name: string | null; excerpt: string | null } | null };
async function world(pages: Record<string, Reply>, typed = URL_) {
  const dir = mkdtempSync(join(tmpdir(), 'feed-')); dirs.push(dir);
  const clock = { now: new Date('2026-12-10T12:00:00Z') };
  const host = new SqliteScopeHost({ dir, clock: () => instant.parse(clock.now.toISOString()) }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), inbox = scopeId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'fd', name: 'Feeds' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  await host.provisionScope(staff, { tenantId: t, scopeId: inbox, vertical: 'drive' });
  await host.admin.activateScope(staff, t, inbox);
  const maya = principalId.parse(ulid()), conn = principalId.parse(ulid());
  await host.admin.assignRole(staff, { principalId: maya, roleKey: 'owner', node: { tenantId: t, scopeId: inbox } });
  await host.admin.grant(staff, { principalId: conn, permission: DRIVE_PERM.landMessages, node: { tenantId: t, scopeId: inbox }, grantedBy: maya });
  const id = connectionId.parse(ulid()), mine = await host.getScope(maya, t, inbox), w = web(pages);
  await mine.invoke('drive/add-message-source', { connectionId: id, provider: FEED_MESSAGES_PROVIDER });
  const def = feedConnectorDefinition({ now: () => clock.now }), state = new Map<string, unknown>();
  const landed: MessageEvent[] = [];
  const ctx = {
    connection: { id, tenantId: t, provider: FEED_MESSAGES_PROVIDER, vertical: 'drive', externalAccountRef: URL_, expiresAt: null },
    secret: { url: typed }, fetch: w.fetch,
    state: { get: async (k: string) => structuredClone(state.get(k)), put: async (k: string, v: unknown) => { state.set(k, structuredClone(v)); }, list: async () => [] },
    scope: { tenantId: t, scopeId: inbox, operation: 'drive/land-message-changes', options: {} },
    land: async (input: { changes: MessageEvent[] }) => { landed.push(...input.changes); return (await host.getScope(conn, t, inbox)).invoke('drive/land-message-changes', input); },
  } as unknown as ScopedConnectionContext;
  const bind = async () => { ctx.scope.options = await def.bind!(ctx, {}); w.asked.length = 0; return ctx.scope.options; };
  const sweep = () => def.sweep!(ctx) as Promise<{ landed: number; more: boolean }>;
  const rows = async (input: object = {}) => (await mine.invoke<{ entries: Row[] }>('drive/list-message-threads', { limit: 100, ...input })).entries;
  const later = (ms = FRESH_MS) => { clock.now = new Date(clock.now.getTime() + ms); };
  return { ...w, ctx, mine, bind, sweep, rows, later, landed };
}

describe('following a feed', () => {
  it('declares one address and no secret', () => {
    const declared = defineConnectors({ [FEED_MESSAGES_PROVIDER]: feedConnectorDefinition() }).declarations()[0];
    expect(declared).toMatchObject({ provider: 'canopy.feed', sweeps: true, binds: true, dispatches: false });
    expect(declared!.fields).toEqual([expect.objectContaining({ key: 'url', secret: false, reaches: true })]);
  });

  it('goes on with the feed the typed page names, and says which feed it is', async () => {
    const w = await world({ 'https://garden.example/': { body: `<link rel="alternate" type="application/rss+xml" href="/feed.xml">` }, [URL_]: { body: RSS(item(1)).replace('01 Dec', '09 Dec') } }, 'garden.example');
    expect(await w.bind()).toMatchObject({ feed: URL_, account: URL_, accountLabel: 'Garden Weekly' });
    await w.sweep();
    expect(w.asked.map((a) => a.url)).toEqual([URL_]);
    expect(await w.rows()).toHaveLength(1);
  });

  it('says what is wrong with an address when it is connected, and leaves an outage to be tried again', async () => {
    const refusal = async (reply: Reply) => (await world({ [URL_]: reply })).bind().then(() => null, (e: unknown) => e);
    const gone = await refusal({ status: 404 });
    expect(isConnectorRefusal(gone)).toBe(true);
    expect(String(gone)).toContain('nothing at that address');
    expect(isConnectorRefusal(await refusal({ status: 500 }))).toBe(false);
  });

  it('lands each article once, newest first, and asks only for what is new', async () => {
    const w = await world({ [URL_]: { body: RSS(item(2, '<dc:creator>Sam Sample</dc:creator>') + item(1)), headers: { etag: '"1"' } } });
    await w.sweep();
    expect(await w.rows()).toMatchObject([
      { title: 'Article 2', url: 'https://garden.example/2', channel: { name: 'Garden Weekly', visibility: 'public' }, latest: { sender_name: 'Sam Sample', excerpt: 'Words & more 2' } },
      { title: 'Article 1', latest: { sender_name: null } },
    ]);
    // Asked again too soon: not asked at all. Then with what it said last.
    expect(await w.sweep()).toEqual({ landed: 0, more: false });
    expect(w.asked).toHaveLength(1);
    w.later(); w.pages[URL_] = { status: 304 };
    await w.sweep();
    expect(w.asked[1]!.headers['if-none-match']).toBe('"1"');
    // A new article, and one gone from the feed, which stays.
    w.later(); w.landed.length = 0; w.pages[URL_] = { body: RSS(item(3) + item(2)) };
    await w.sweep();
    expect(w.landed.map((c) => c.change)).toEqual(['thread', 'message']);
    expect((await w.rows()).map((r) => r.title)).toEqual(['Article 3', 'Article 2', 'Article 1']);
  });

  it('lands the pictures, and once those of articles that came before Canopy took them', async () => {
    const picture = (n: number) => `<enclosure url="https://cdn.example/${n}.jpg" type="image/jpeg"/>`;
    const w = await world({ [URL_]: { body: RSS(item(2) + item(1)), headers: { etag: '"1"' } } });
    await w.sweep();
    const { pictures: _, ...before } = await w.ctx.state.get('feed:progress') as Record<string, unknown>;
    await w.ctx.state.put('feed:progress', before);
    w.later(); w.landed.length = 0; w.asked.length = 0; w.pages[URL_] = { body: RSS(item(3, picture(3)) + item(2, picture(2)) + item(1)), headers: { etag: '"1"' } };
    await w.sweep();
    // Read in full, though nothing may be new since; only what has a picture is told again.
    expect(w.asked[0]!.headers['if-none-match']).toBeUndefined();
    expect(w.landed.map((c) => c.change)).toEqual(['thread', 'thread', 'message']);
    expect((await w.rows()).map((r) => r.image)).toEqual(['https://cdn.example/3.jpg', 'https://cdn.example/2.jpg', null]);
    w.later(); w.landed.length = 0;
    await w.sweep();
    expect(w.landed).toEqual([]);
    expect(w.asked[1]!.headers['if-none-match']).toBe('"1"');
  });

  it('takes an edit the feed dates, and leaves out what is older than the window', async () => {
    const entry = (text: string, updated: string) => `<feed><title>T</title><entry><id>e1</id><title>One</title><published>2026-12-01T08:00:00Z</published><updated>${updated}</updated><summary>${text}</summary></entry>
      <entry><id>e0</id><title>Ancient</title><updated>2020-01-01T00:00:00Z</updated></entry></feed>`;
    const w = await world({ [URL_]: { body: entry('First', '2026-12-01T08:00:00Z') } });
    await w.sweep(); w.later();
    w.pages[URL_] = { body: entry('Corrected', '2026-12-02T08:00:00Z') };
    await w.sweep();
    expect(await w.rows()).toMatchObject([{ title: 'One', latest: { excerpt: 'Corrected' } }]);
  });

  it('is there to be weighed like anything else, and is never something to answer', async () => {
    const w = await world({ [URL_]: { body: RSS(item(1)).replace('01 Dec', '09 Dec') } });
    await w.sweep();
    const relevant = await w.mine.invoke<{ needs: unknown[]; worth: { why: string; about: string }[] }>('drive/relevant-threads', {});
    expect(relevant.needs).toEqual([]);
    expect(relevant.worth).toMatchObject([{ why: 'recent', about: 'Garden Weekly' }]);
    expect(await w.rows({ provider: 'canopy.feed' })).toHaveLength(1);
    expect(await w.rows({ provider: 'canopy.slack' })).toEqual([]);
  });

  it('keeps what it has when a reading fails, and reads again', async () => {
    const w = await world({ [URL_]: { body: RSS(item(1)) } });
    await w.sweep(); w.later(); w.pages[URL_] = { status: 500 };
    await expect(w.sweep()).rejects.toMatchObject({ problem: 'unreachable' });
    expect(await w.rows()).toHaveLength(1);
    w.pages[URL_] = { body: RSS(item(2)) };
    await w.sweep();
    expect(await w.rows()).toHaveLength(2);
  });
});
