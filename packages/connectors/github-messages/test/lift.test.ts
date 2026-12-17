/**
 * The pieces that move to Substrat with the connector (`communication-sources.md` §10): webhook
 * signatures and the GitHub App token exchange. Secrets and tokens here are invented.
 */
import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { exchangeGithubCode, githubAuthorizeUrl, GithubOAuthError, refreshGithubToken, verifyGithubSignature } from '../src/index.js';

const SECRET = 'synthetic-webhook-secret';
const BODY = '{"action":"opened","synthetic":true}';
const signed = (body: string, secret = SECRET) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

describe('webhook signatures', () => {
  it('accepts a delivery signed with the secret, as text or bytes', async () => {
    expect(await verifyGithubSignature({ secret: SECRET, body: BODY, signature: signed(BODY) })).toBe(true);
    expect(await verifyGithubSignature({ secret: SECRET, body: new TextEncoder().encode(BODY), signature: signed(BODY) })).toBe(true);
  });

  it('refuses a changed body, another secret, a missing or malformed header', async () => {
    expect(await verifyGithubSignature({ secret: SECRET, body: `${BODY} `, signature: signed(BODY) })).toBe(false);
    expect(await verifyGithubSignature({ secret: SECRET, body: BODY, signature: signed(BODY, 'another-synthetic-secret') })).toBe(false);
    expect(await verifyGithubSignature({ secret: SECRET, body: BODY, signature: null })).toBe(false);
    expect(await verifyGithubSignature({ secret: SECRET, body: BODY, signature: signed(BODY).replace('sha256=', 'sha1=') })).toBe(false);
    expect(await verifyGithubSignature({ secret: '', body: BODY, signature: signed(BODY, '') })).toBe(false);
  });
});

describe('GitHub App user tokens', () => {
  const app = { clientId: 'Iv1.synthetic', clientSecret: 'synthetic-client-secret' };
  const now = () => new Date('2026-12-10T12:00:00Z');

  it('sends the person to approve the app with the attempt\'s state', () => {
    const url = new URL(githubAuthorizeUrl({ clientId: app.clientId, redirectUri: 'https://canopy.example/cb', state: 'st4te' }));
    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: 'Iv1.synthetic', redirect_uri: 'https://canopy.example/cb', state: 'st4te' });
  });

  it('exchanges a code and refreshes, only with github.com', async () => {
    const calls: { url: string; body: URLSearchParams }[] = [];
    const fetch = async (url: string, init?: { body?: unknown }) => {
      calls.push({ url, body: new URLSearchParams(String(init?.body)) });
      return { ok: true, status: 200, json: async () => ({ access_token: 'ghu_synthetic', expires_in: 28800, refresh_token: 'ghr_synthetic', refresh_token_expires_in: 15811200, token_type: 'bearer' }), text: async () => '' };
    };
    const token = await exchangeGithubCode(app, { code: 'synthetic-code' }, { fetch: fetch as never, now });
    expect(token).toEqual({ token: 'ghu_synthetic', expiresAt: '2026-12-10T20:00:00.000Z', refreshToken: 'ghr_synthetic', refreshExpiresAt: '2027-06-11T12:00:00.000Z' });
    await refreshGithubToken(app, 'ghr_synthetic', { fetch: fetch as never, now });
    expect(calls.map((c) => c.url)).toEqual(['https://github.com/login/oauth/access_token', 'https://github.com/login/oauth/access_token']);
    expect(Object.fromEntries(calls[1]!.body)).toEqual({ client_id: 'Iv1.synthetic', client_secret: 'synthetic-client-secret', grant_type: 'refresh_token', refresh_token: 'ghr_synthetic' });
  });

  it('reports GitHub\'s refusal by its code, without the secret', async () => {
    const fetch = async () => ({ ok: true, status: 200, json: async () => ({ error: 'bad_verification_code', error_description: 'synthetic' }), text: async () => '' });
    const refused = await exchangeGithubCode(app, { code: 'expired' }, { fetch: fetch as never, now }).catch((e) => e);
    expect(refused).toBeInstanceOf(GithubOAuthError);
    expect(refused).toMatchObject({ code: 'bad_verification_code' });
    expect(String(refused.message)).not.toContain(app.clientSecret);
  });
});
