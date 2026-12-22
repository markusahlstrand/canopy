import type { FetchLike } from '@substrat-run/kernel';
import { feedLinks, parseFeed, type Feed } from './parse.js';

/** A feed larger than this is not read. */
export const FEED_MAX_BYTES = 5_000_000;
/** The platform's mark on a request it stopped; it strips the header from any other answer. */
const EGRESS_HEADER = 'x-substrat-egress';

/**
 * Why an address could not be read as a feed. `not-allowed` is the platform stopping a request to
 * another host than the one the person typed, and says nothing about the feed. `elsewhere` is a page
 * whose feed is on another host: a connection reaches the typed one only (substrat D-98).
 */
export type FeedProblem = 'not-allowed' | 'gone' | 'refused' | 'unreachable' | 'too-large' | 'not-a-feed' | 'elsewhere';
export class FeedError extends Error {
  constructor(readonly problem: FeedProblem, readonly host: string, message: string) { super(message); this.name = 'FeedError'; }
}

/**
 * An address as it is stored and compared, or null when it is not one to read: https on a public
 * name, with no sign-in in it. An address typed without a scheme, or with http, is asked over https.
 */
export function feedAddress(raw: string): string | null {
  const typed = raw.trim().replace(/^feed:(\/\/)?/i, '');
  let url: URL;
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed.replace(/^http:/i, 'https:') : `https://${typed}`); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  // A public name ends in letters: no IP address in any notation, and nothing on a local network.
  if (!/^([a-z0-9-]+\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(host) || /\.(localhost|local|internal|intranet|lan|home|corp|test|invalid|onion|arpa)$/.test(host)) return null;
  url.hash = '';
  return url.href.length <= 2000 ? url.href : null;
}

export interface FeedAnswer { feed: Feed; etag: string | null; lastModified: string | null }
type Known = { etag?: string | null; lastModified?: string | null };

/** Read a feed; null when it says nothing changed since `known`. Throws a {@link FeedError}. */
export async function readFeed(url: string, fetch: FetchLike, known: Known = {}): Promise<FeedAnswer | null> {
  const got = await get(url, fetch, known);
  if (!got) return null;
  const feed = parseFeed(got.text, url);
  if (!feed) throw new FeedError('not-a-feed', got.host, `What ${got.host} answers is not a feed.`);
  return { feed, etag: got.etag, lastModified: got.lastModified };
}

/** The feed at an address, or the one the page there names on the same host. One further request at most. */
export async function findFeed(url: string, fetch: FetchLike): Promise<{ url: string; feed: Feed }> {
  const got = (await get(url, fetch, {}))!;
  const feed = parseFeed(got.text, url);
  if (feed) return { url, feed };
  const named = feedLinks(got.text, url).map(feedAddress).find((u) => u !== null);
  if (!named) throw new FeedError('not-a-feed', got.host, `There is no feed at ${got.host}, and the page names none.`);
  if (new URL(named).hostname !== got.host) throw new FeedError('elsewhere', got.host, `The feed of ${got.host} is at ${named}. Follow that address instead.`);
  return { url: named, feed: (await readFeed(named, fetch))!.feed };
}

async function get(url: string, fetch: FetchLike, known: Known) {
  const host = new URL(url).hostname;
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetch(url, { method: 'GET', headers: {
      accept: 'application/atom+xml, application/rss+xml, application/xml;q=0.9, text/xml;q=0.9, text/html;q=0.5',
      ...(known.etag ? { 'if-none-match': known.etag } : {}), ...(known.lastModified ? { 'if-modified-since': known.lastModified } : {}),
    } });
  } catch { throw new FeedError('unreachable', host, `${host} does not answer.`); }
  const header = (name: string) => res.headers?.get(name) ?? null;
  if (header(EGRESS_HEADER) === 'refused') {
    throw new FeedError('not-allowed', host, `${host} was not the address you entered, so Canopy may not read it. If the site has moved, follow its new address.`);
  }
  if (res.status === 304) return null;
  if (res.status === 404 || res.status === 410) throw new FeedError('gone', host, `There is nothing at that address any more (${host} answers ${res.status}).`);
  if (res.status === 401 || res.status === 403) throw new FeedError('refused', host, `${host} does not let Canopy read this (${res.status}).`);
  if (!res.ok) throw new FeedError('unreachable', host, `${host} answers ${res.status}. Try again later.`);
  const tooLarge = () => new FeedError('too-large', host, `The feed at ${host} is too large to read.`);
  if (Number(header('content-length') ?? 0) > FEED_MAX_BYTES) throw tooLarge();
  const text = await res.text();
  if (text.length > FEED_MAX_BYTES) throw tooLarge();
  return { host, text, etag: header('etag'), lastModified: header('last-modified') };
}
