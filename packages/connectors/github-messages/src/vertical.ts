import type { ConnectorDefinition } from '@substrat-run/vertical-host/connectors';
import { probeGithubToken } from './probe.js';
import { parseBinding, syncGithubMessages, type GithubSyncOptions } from './sync.js';

/** A vertical-owned provider: the platform tells it apart from first-party connector slugs by the dot. */
export const GITHUB_MESSAGES_PROVIDER = 'canopy.github';

/**
 * Hosted definition. Read-only: it lands into its owner's inbox through the binding's landing
 * (`drive/land-message-changes`), and writes nothing back to GitHub.
 *
 * The one credential is a token that acts as the person: a fine-grained personal access token with
 * read access to Issues, Pull requests, Discussions and Metadata, or a GitHub App user token. Either
 * way it reads what the person can read and no more.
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
    bind: async (_ctx, options) => ({ ...parseBinding(options, config.now?.() ?? new Date()) }),
    sweep: async (ctx) => {
      const result = await syncGithubMessages(ctx, config);
      return { landed: result.landed, more: !result.complete };
    },
  };
}
