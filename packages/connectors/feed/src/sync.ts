/**
 * One feed a person follows, copied into their Canopy inbox (`communication-sources.md` §12).
 *
 * - **A feed is a connection.** Its address is the connection's account, so a feed that fails or is
 *   removed touches no other, and the platform can let each connection reach its own address and no
 *   other (substrat#4846).
 * - **Shape.** The feed is a public channel, each article a thread with one message in it, by its
 *   author when the feed names one.
 * - **Polite.** A feed is asked at most every {@link FRESH_MS}, with what it said last time
 *   (`ETag`, `Last-Modified`), so most reads answer "nothing new".
 * - **An article that leaves the feed stays.** Feeds list only their newest; leaving is not deleting.
 */
import type { FetchLike, ScopedConnectionContext } from '@substrat-run/kernel';
import type { MessageEvent } from './events.js';
import type { FeedItem } from './parse.js';
import { feedAddress, readFeed } from './read.js';

export const FRESH_MS = 15 * 60 * 1000;
export const DEFAULT_BACKFILL_DAYS = 30;
/** Articles taken from one reading. */
export const MAX_ITEMS = 200;
const DAY_MS = 86_400_000;
const BATCH = 100;
const REMEMBERED = 1000;
const PROGRESS_KEY = 'feed:progress';

interface Progress { readAt?: string; etag?: string | null; lastModified?: string | null; title?: string; site?: string | null; /** Read since Canopy took pictures; before that, articles landed without. */ pictures?: true; /** Article key → the edit time it landed with. */ seen: Record<string, string> }
export interface FeedSyncResult { landed: number; complete: boolean }

export interface FeedBinding {
  backfillFrom: string;
  /** The feed the typed page names, on the same host, when what was typed is not the feed itself. */
  feed?: string;
}
export function parseBinding(options: Record<string, unknown>, now: Date): FeedBinding {
  const from = typeof options.backfillFrom === 'string' ? Date.parse(options.backfillFrom) : NaN;
  return { backfillFrom: new Date(Number.isNaN(from) ? now.getTime() - DEFAULT_BACKFILL_DAYS * DAY_MS : from).toISOString(), ...(typeof options.feed === 'string' ? { feed: options.feed } : {}) };
}

/** An id of the feed's own, kept as it is when short enough and by its digest when not. */
export async function shortId(raw: string): Promise<string> {
  if (raw.length <= 190) return raw;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return 'sha256:' + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function syncFeed(ctx: ScopedConnectionContext, options: { now?: () => Date } = {}): Promise<FeedSyncResult> {
  const now = (options.now ?? (() => new Date()))();
  const typed = feedAddress(ctx.secret.url ?? '');
  if (!typed) throw new Error('This connection holds no feed address.');
  const { backfillFrom, feed: named } = parseBinding(ctx.scope.options, now);
  const address = named ?? typed;
  const held = ((await ctx.state.get(PROGRESS_KEY)) as Progress | undefined) ?? { seen: {} };
  if (held.readAt && now.getTime() - Date.parse(held.readAt) < FRESH_MS) return { landed: 0, complete: true };

  const answer = await readFeed(address, ctx.fetch as FetchLike, held.pictures ? held : {});
  if (!answer) { await ctx.state.put(PROGRESS_KEY, { ...held, readAt: now.toISOString() }); return { landed: 0, complete: true }; }
  const { feed } = answer;
  const account = await shortId(address), title = feed.title.slice(0, 200);
  let landed = 0;
  const land = async (changes: MessageEvent[]) => { landed += (await ctx.land<{ applied: number }>({ connectionId: ctx.connection.id, changes })).applied; };
  if (held.title !== title || held.site !== feed.url) {
    await land([
      { change: 'source', accountRef: account, accountLabel: title, receiverRef: 'reader', receiverName: '' },
      { change: 'channel', externalId: account, kind: 'channel', name: title, url: feed.url, visibility: 'public', audience: 'public-channel' },
    ]);
  }
  const seen = { ...held.seen };
  const threadOf = (key: string, item: FeedItem): MessageEvent =>
    ({ change: 'thread', channel: account, externalId: key, kind: 'thread', title: item.title.slice(0, 500), url: item.url, ...(item.image ? { image: item.image } : {}) });
  const late: MessageEvent[] = [];
  const fresh: { key: string; edited: string; item: FeedItem; sentAt: string }[] = [];
  for (const item of feed.items.slice(0, MAX_ITEMS)) {
    const key = await shortId(item.id), edited = item.updatedAt ?? '';
    if (seen[key] === edited) {
      if (!held.pictures && item.image) late.push(threadOf(key, item));
      continue;
    }
    // One dated in the future is as new as now, or it would stand first until its day came.
    const sentAt = item.publishedAt && item.publishedAt < now.toISOString() ? item.publishedAt : now.toISOString();
    if (sentAt < backfillFrom) continue;
    fresh.push({ key, edited, item, sentAt });
  }
  for (let i = 0; i < late.length; i += BATCH) await land(late.slice(i, i + BATCH));
  for (let i = 0; i < fresh.length; i += BATCH / 2) {
    const page = fresh.slice(i, i + BATCH / 2);
    await land(page.flatMap(({ key, edited, item, sentAt }): MessageEvent[] => [
      threadOf(key, item),
      {
        change: 'message', channel: account, thread: key, externalId: key, kind: 'message',
        senderRef: item.author ? item.author.slice(0, 190) : null, senderName: item.author ? item.author.slice(0, 200) : null,
        fromReceiver: false, body: item.text, bodyFormat: 'text', url: item.url, sentAt, sourceUpdatedAt: edited || null,
      },
    ]));
    for (const { key, edited } of page) { delete seen[key]; seen[key] = edited; }
  }
  // Saved last: a landing that fails is read again, and landing twice writes nothing.
  await ctx.state.put(PROGRESS_KEY, {
    readAt: now.toISOString(), etag: answer.etag, lastModified: answer.lastModified, title, site: feed.url, pictures: true,
    seen: Object.fromEntries(Object.entries(seen).slice(-REMEMBERED)),
  } satisfies Progress);
  return { landed, complete: true };
}
