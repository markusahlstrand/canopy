/**
 * Connecting with a GitHub App user token instead of a pasted personal token. Not used yet:
 * Substrat has no OAuth consent or refresh for an app-defined connector (substrat#4806), so a
 * person pastes a fine-grained token today. When it lands, these are the provider half of it
 * (`communication-sources.md` §10): the platform keeps the app's client secret, sends the person
 * to {@link githubAuthorizeUrl}, and stores what {@link exchangeGithubCode} answers as the
 * connection's `token`, refreshing it with {@link refreshGithubToken} before it expires.
 *
 * A GitHub App user token (`ghu_`) acts as the person, bounded by what the app may read, so the
 * sync reads it exactly like a personal token. It expires after 8 hours unless the app turned
 * expiry off; the refresh token lasts six months.
 *
 * Tokens and secrets are only ever sent to github.com in a request body, never logged, and never
 * part of an error.
 */
import type { FetchLike } from '@substrat-run/kernel';

export const GITHUB_WEB = 'https://github.com';

const form = (params: Record<string, string>) => Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');

export interface GithubAppCredentials { clientId: string; clientSecret: string }
export interface GithubUserToken {
  token: string;
  /** When the token stops working; null when the app does not expire its tokens. */
  expiresAt: string | null;
  refreshToken: string | null;
  refreshExpiresAt: string | null;
}

/** GitHub refused the exchange; `code` is GitHub's error code (`bad_verification_code`, `bad_refresh_token`…). */
export class GithubOAuthError extends Error {
  constructor(readonly code: string, readonly status: number) { super(`GitHub refused the token exchange: ${code}`); }
}

/** Where the person is sent to approve the app. `state` ties the answer to this attempt. */
export function githubAuthorizeUrl(input: { clientId: string; redirectUri: string; state: string; login?: string; web?: string }): string {
  return `${(input.web ?? GITHUB_WEB).replace(/\/$/, '')}/login/oauth/authorize?${form({
    client_id: input.clientId, redirect_uri: input.redirectUri, state: input.state, ...(input.login ? { login: input.login } : {}),
  })}`;
}

export function exchangeGithubCode(
  app: GithubAppCredentials, input: { code: string; redirectUri?: string },
  deps: { fetch: FetchLike; now: () => Date; web?: string },
): Promise<GithubUserToken> {
  return tokenCall({ client_id: app.clientId, client_secret: app.clientSecret, code: input.code, ...(input.redirectUri ? { redirect_uri: input.redirectUri } : {}) }, deps);
}

export function refreshGithubToken(
  app: GithubAppCredentials, refreshToken: string,
  deps: { fetch: FetchLike; now: () => Date; web?: string },
): Promise<GithubUserToken> {
  return tokenCall({ client_id: app.clientId, client_secret: app.clientSecret, grant_type: 'refresh_token', refresh_token: refreshToken }, deps);
}

async function tokenCall(params: Record<string, string>, deps: { fetch: FetchLike; now: () => Date; web?: string }): Promise<GithubUserToken> {
  const body = form(params);
  const response = await deps.fetch(`${(deps.web ?? GITHUB_WEB).replace(/\/$/, '')}/login/oauth/access_token`, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'canopy-messages' },
    body,
  });
  // GitHub answers a refused exchange with 200 and an `error` field.
  const answer = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || typeof answer.error === 'string' || typeof answer.access_token !== 'string') {
    throw new GithubOAuthError(typeof answer.error === 'string' ? answer.error : 'unexpected_answer', response.status);
  }
  const at = deps.now().getTime();
  const after = (seconds: unknown) => (typeof seconds === 'number' && seconds > 0 ? new Date(at + seconds * 1000).toISOString() : null);
  return {
    token: answer.access_token,
    expiresAt: after(answer.expires_in),
    refreshToken: typeof answer.refresh_token === 'string' ? answer.refresh_token : null,
    refreshExpiresAt: after(answer.refresh_token_expires_in),
  };
}
