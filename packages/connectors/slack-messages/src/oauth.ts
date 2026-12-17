/**
 * Installing the Canopy Slack app with OAuth instead of pasting its tokens. Not used yet: Substrat
 * has no OAuth consent for an app-defined connector (substrat#4806), and a distributed app that is
 * not in the Slack Marketplace may read only one page of history a minute, so each person creates an
 * internal app today. These are the provider half for when both change (`communication-sources.md`
 * §10): the platform keeps the app's client secret, sends the person to {@link slackAuthorizeUrl},
 * and stores what {@link exchangeSlackCode} answers as the connection's `botToken` and `userToken`.
 *
 * The app does not rotate its tokens (`token_rotation_enabled: false`), so there is no refresh.
 * Tokens and secrets are only ever sent to slack.com in a request body, never logged, and never part
 * of an error.
 */
import type { FetchLike } from '@substrat-run/kernel';
import { slackAppManifest } from './manifest.js';

export const SLACK_WEB = 'https://slack.com';

const form = (params: Record<string, string>) => Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');

export interface SlackAppCredentials { clientId: string; clientSecret: string }
export interface SlackInstall {
  team: { id: string; name: string };
  botToken: string;
  botUserId: string | null;
  /** Present when the person granted the user scopes (their own direct and group messages). */
  userToken: string | null;
  userId: string | null;
}

/** Slack refused the exchange; `code` is Slack's error code (`invalid_code`, `bad_redirect_uri`…). */
export class SlackOAuthError extends Error {
  constructor(readonly code: string) { super(`Slack refused the install: ${code}`); }
}

/** Where the person is sent to install the app, asking for the manifest's read scopes. `state` ties the answer to this attempt. */
export function slackAuthorizeUrl(input: { clientId: string; redirectUri: string; state: string; team?: string; web?: string }): string {
  const { bot, user } = slackAppManifest().oauth_config.scopes;
  return `${(input.web ?? SLACK_WEB).replace(/\/$/, '')}/oauth/v2/authorize?${form({
    client_id: input.clientId, scope: bot.join(','), user_scope: user.join(','),
    redirect_uri: input.redirectUri, state: input.state, ...(input.team ? { team: input.team } : {}),
  })}`;
}

export async function exchangeSlackCode(
  app: SlackAppCredentials, input: { code: string; redirectUri?: string },
  deps: { fetch: FetchLike; web?: string },
): Promise<SlackInstall> {
  const response = await deps.fetch(`${(deps.web ?? SLACK_WEB).replace(/\/$/, '')}/api/oauth.v2.access`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'canopy-messages' },
    body: form({ client_id: app.clientId, client_secret: app.clientSecret, code: input.code, ...(input.redirectUri ? { redirect_uri: input.redirectUri } : {}) }),
  });
  const answer = (await response.json().catch(() => ({}))) as {
    ok?: boolean; error?: string; access_token?: string; bot_user_id?: string; token_type?: string;
    team?: { id?: string; name?: string }; authed_user?: { id?: string; access_token?: string };
  };
  if (!response.ok || !answer.ok || typeof answer.access_token !== 'string' || !answer.team?.id) {
    throw new SlackOAuthError(answer.error ?? (response.ok ? 'unexpected_answer' : `http_${response.status}`));
  }
  return {
    team: { id: answer.team.id, name: answer.team.name ?? answer.team.id },
    botToken: answer.access_token,
    botUserId: answer.bot_user_id ?? null,
    userToken: answer.authed_user?.access_token ?? null,
    userId: answer.authed_user?.id ?? null,
  };
}
