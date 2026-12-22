import { connectionProbe } from '@substrat-run/contracts';
import { ConnectorRefusal, type FetchLike } from '@substrat-run/kernel';
import type { ConnectorDefinition } from '@substrat-run/vertical-host/connectors';
import { feedAddress, FeedError, findFeed } from './read.js';
import { parseBinding, shortId, syncFeed } from './sync.js';

export const FEED_MESSAGES_PROVIDER = 'canopy.feed';

/**
 * Hosted definition. Read-only, and it holds no credential: the one field is the feed's address, which
 * a call for that connection may reach (`reaches`, substrat D-98). The platform takes it only when it
 * is typed into the platform's own form, over https, without a query.
 *
 * What is wrong with a feed is said by `bind`, not by the check before it is stored: the platform's
 * form shows no connector's words, and Canopy does.
 */
export function feedConnectorDefinition(config: { now?: () => Date } = {}): ConnectorDefinition {
  const probe = async (raw: Readonly<Record<string, string>>, fetch: FetchLike) => {
    const of = (p: object) => connectionProbe.parse({ refused: false, accountRef: null, accountLabel: null, facts: [], error: null, ...p });
    const url = feedAddress(raw.url ?? '');
    if (!url) return of({ ok: false, refused: true, error: 'That is not the address of a public feed.' });
    try {
      const { feed } = await findFeed(url, fetch);
      return of({ ok: true, accountRef: await shortId(url), accountLabel: feed.title.slice(0, 200), facts: [{ label: 'Articles', value: String(feed.items.length) }] });
    } catch (e) {
      return of({ ok: false, error: e instanceof FeedError ? e.message : 'The feed could not be read.' });
    }
  };
  return {
    label: 'Feed',
    description: 'The articles of a site you follow, from its RSS or Atom feed.',
    monogram: 'RSS',
    fields: [{ key: 'url', label: 'Address of the site or its feed', secret: false, placeholder: 'https://example.com/feed.xml', reaches: true }],
    probeCandidate: (secret, io) => probe(secret, io.fetch),
    probe: (ctx) => probe(ctx.secret, ctx.fetch),
    bind: async (ctx, options) => {
      const typed = feedAddress(ctx.secret.url ?? '');
      if (!typed) throw new ConnectorRefusal('That is not the address of a public site or feed.');
      try {
        const found = await findFeed(typed, ctx.fetch as FetchLike);
        return {
          backfillFrom: parseBinding(options, config.now?.() ?? new Date()).backfillFrom, ...(found.url === typed ? {} : { feed: found.url }),
          account: await shortId(found.url), accountLabel: found.feed.title.slice(0, 200),
        };
      } catch (e) {
        // One that does not answer just now is asked again by the platform; the rest is the person's to correct.
        if (e instanceof FeedError && e.problem !== 'unreachable') throw new ConnectorRefusal(e.message);
        throw e;
      }
    },
    sweep: async (ctx) => {
      const result = await syncFeed(ctx, config);
      return { landed: result.landed, more: !result.complete };
    },
  };
}
