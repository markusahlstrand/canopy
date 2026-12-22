import type { ConnectorDefinition } from '@substrat-run/vertical-host/connectors';
import { ConnectorRefusal } from '@substrat-run/kernel';
import { probeSlackTokens, whoIsSlack } from './probe.js';
import { parseBinding, syncSlackMessages, type SlackSyncOptions } from './sync.js';

/** A vertical-owned provider: the platform tells it apart from first-party connector slugs by the dot. */
export const SLACK_MESSAGES_PROVIDER = 'canopy.slack';

/**
 * Hosted definition. Read-only: it lands into its owner's inbox through the binding's landing
 * (`drive/land-message-changes`), and writes nothing back to Slack.
 *
 * The person makes an internal Slack app in their own workspace from {@link slackAppManifest} and
 * pastes its tokens: the bot token (channels the app is invited to) and, if they want their direct
 * messages too, their own user token. An internal app keeps Slack's ordinary rate limits; a
 * distributed one would be held to one history read a minute.
 */
export function slackMessagesConnectorDefinition(config: Pick<SlackSyncOptions, 'apiBase' | 'now'> = {}): ConnectorDefinition {
  const apiBase = config.apiBase ? { apiBase: config.apiBase } : {};
  return {
    label: 'Slack',
    description: 'Messages in the channels you invite the Canopy app to, and your own direct messages if you allow it.',
    monogram: 'SL',
    fields: [
      // D-81: both tokens ride the `Authorization` header to the Slack Web API, and nowhere else.
      { key: 'botToken', label: 'Bot token (xoxb-…)', secret: true, sentTo: { hosts: ['slack.com'] } },
      { key: 'userToken', label: 'Your user token for direct messages (xoxp-…, optional)', secret: true, optional: true, sentTo: { hosts: ['slack.com'] } },
    ],
    probeCandidate: (secret, io) => probeSlackTokens(secret, { fetch: io.fetch, ...apiBase }),
    probe: (ctx) => probeSlackTokens({ ...ctx.secret }, { fetch: ctx.fetch, ...apiBase }),
    // Which workspace the tokens are for goes back with the binding, so the same one is not connected twice.
    bind: async (ctx, options) => {
      const who = await whoIsSlack(ctx.secret, { fetch: ctx.fetch, ...apiBase });
      if ('refused' in who) throw new ConnectorRefusal(who.refused);
      if ('unreachable' in who) throw new Error(who.unreachable);
      return { ...parseBinding(options, config.now?.() ?? new Date()), account: who.team.team_id, accountLabel: `Slack ${who.team.team}`.slice(0, 200) };
    },
    sweep: async (ctx) => {
      const result = await syncSlackMessages(ctx, config);
      return { landed: result.landed, more: !result.complete };
    },
  };
}

export { slackAppManifest } from './manifest.js';
