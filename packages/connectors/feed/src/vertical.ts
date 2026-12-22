import { connectionProbe } from '@substrat-run/contracts';
import type { FetchLike } from '@substrat-run/kernel';
import type { ConnectorDefinition } from '@substrat-run/vertical-host/connectors';
import { feedAddress, FeedError, findFeed } from './read.js';
import { parseBinding, shortId, syncFeed } from './sync.js';

export const FEED_MESSAGES_PROVIDER = 'canopy.feed';

/** Hosted definition. Read-only, and it holds no credential: the one field is the feed's address. */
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
    fields: [{ key: 'url', label: 'Address', secret: false, placeholder: 'https://example.com/feed.xml' }],
    probeCandidate: (secret, io) => probe(secret, io.fetch),
    probe: (ctx) => probe(ctx.secret, ctx.fetch),
    bind: async (_ctx, options) => ({ ...parseBinding(options, config.now?.() ?? new Date()) }),
    sweep: async (ctx) => {
      const result = await syncFeed(ctx, config);
      return { landed: result.landed, more: !result.complete };
    },
  };
}
