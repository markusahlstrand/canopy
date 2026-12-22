import type { ConnectorDefinition } from '@substrat-run/vertical-host/connectors';
import { probeGithubToken } from './probe.js';
import { parseBinding, syncGithubMessages, type GithubBinding, type GithubSyncOptions } from './sync.js';
import { ConnectorRefusal } from '@substrat-run/kernel';
import { describeGithubToken, findGithubOwner, sameCoverage } from './token.js';

/** A vertical-owned provider: the platform tells it apart from first-party connector slugs by the dot. */
export const GITHUB_MESSAGES_PROVIDER = 'canopy.github';

/** A binding's options as `bind` answers them: {@link GithubBinding}, and what GitHub said of the token just then. */
export interface GithubBindingStatus extends GithubBinding {
  /** GitHub refused the token when it was last asked here. */
  refusedAt?: string;
  /** The owner GitHub shows the token is for, when the person had named another. */
  otherOwner?: string;
}

/**
 * Hosted definition. Read-only: it lands into its owner's inbox through the binding's landing
 * (`drive/land-message-changes`), and writes nothing back to GitHub.
 *
 * The one credential is a token that acts as the person: a fine-grained personal access token with
 * read access to Issues, Pull requests, Discussions and Metadata, or a GitHub App user token. Either
 * way it reads what the person can read and no more.
 *
 * `bind` asks GitHub about the stored token and notes the answer in the options, which the platform
 * hands back to the scope, with the `account` it is for: the person and the owner. An `owner` the
 * person named is looked up here too, since nobody else holds the token. Binding again with nothing new is therefore how the app checks a token it
 * does not hold: whether GitHub still takes it, and which owner a connection from before owners were
 * noted is for. A GitHub that cannot be reached changes nothing.
 */
export function githubMessagesConnectorDefinition(config: Pick<GithubSyncOptions, 'apiBase' | 'now'> = {}): ConnectorDefinition {
  const apiBase = config.apiBase ? { apiBase: config.apiBase } : {};
  return {
    label: 'GitHub',
    description: 'Issues, pull requests, reviews and discussions from the repositories your token can read.',
    monogram: 'GH',
    fields: [
      // D-81: the token rides the `Authorization` header to the GitHub API, and nowhere else.
      { key: 'token', label: 'Fine-grained access token (read-only)', secret: true, sentTo: { hosts: ['api.github.com'] } },
    ],
    probeCandidate: (secret, io) => probeGithubToken(secret, { fetch: io.fetch, ...apiBase }),
    probe: (ctx) => probeGithubToken({ ...ctx.secret }, { fetch: ctx.fetch, ...apiBase }),
    bind: async (ctx, options) => {
      const now = config.now?.() ?? new Date();
      const binding = parseBinding(options, now);
      const answer = await describeGithubToken(ctx.secret.token ?? '', { fetch: ctx.fetch, ...apiBase });
      const noted: GithubBindingStatus = { ...binding };
      if (!answer.ok) { if (answer.refused) noted.refusedAt = now.toISOString(); return { ...noted }; }
      const { user, coverage, expiresAt } = answer.facts;
      if (noted.user && noted.user !== user.id) throw new ConnectorRefusal(`This token belongs to @${user.login}, and this connection is for another GitHub account.`);
      noted.user = user.id;
      const named = typeof options.owner === 'string' ? options.owner.trim().replace(/^@/, '') : '';
      if (named) {
        if (coverage && coverage !== 'all' && coverage.login.toLowerCase() !== named.toLowerCase()) throw new ConnectorRefusal(`This token is for ${coverage.login}, not ${named}.`);
        const owner = coverage ? null : [user, ...answer.facts.owners].find((o) => o.login.toLowerCase() === named.toLowerCase())
          ?? await findGithubOwner(ctx.secret.token ?? '', named, { fetch: ctx.fetch, ...apiBase });
        if (!coverage && !owner) throw new ConnectorRefusal(`GitHub knows no account called ${named}.`);
        if (owner) Object.assign(noted, { coverage: { id: owner.id, login: owner.login }, coverageBy: 'person' });
      }
      delete noted.expiresAt;
      if (expiresAt) noted.expiresAt = expiresAt;
      if (coverage) {
        if (!noted.coverage || sameCoverage(noted.coverage, coverage)) Object.assign(noted, { coverage, coverageBy: 'token' });
        else if (coverage !== 'all') noted.otherOwner = coverage.login;
      }
      // One made before owners were told apart keeps the account it was given.
      if (noted.coverage) noted.account ??= noted.coverage === 'all' ? `${user.id}/all` : `${user.id}/${noted.coverage.id}`;
      return { ...noted, accountLabel: `GitHub @${user.login}${noted.coverage && noted.coverage !== 'all' ? ` \u00b7 ${noted.coverage.login}` : ''}` };
    },
    sweep: async (ctx) => {
      const result = await syncGithubMessages(ctx, config);
      return { landed: result.landed, more: !result.complete };
    },
  };
}
