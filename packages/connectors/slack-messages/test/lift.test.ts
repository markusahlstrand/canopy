/**
 * The pieces that move to Substrat with the connector (`communication-sources.md` §10): request
 * signatures and the app install. Secrets and tokens here are invented.
 */
import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { exchangeSlackCode, SlackOAuthError, slackAuthorizeUrl, verifySlackSignature } from '../src/index.js';

const SECRET = 'synthetic-signing-secret';
const BODY = 'token=synthetic&type=event_callback';
const NOW = new Date('2026-12-10T12:00:00Z');
const TS = String(NOW.getTime() / 1000);
const signed = (ts: string, body: string, secret = SECRET) => `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`;

describe('request signatures', () => {
  it('accepts a request signed with the signing secret within five minutes', async () => {
    expect(await verifySlackSignature({ signingSecret: SECRET, body: BODY, timestamp: TS, signature: signed(TS, BODY), now: () => NOW })).toBe(true);
    const later = new Date(NOW.getTime() + 4 * 60_000);
    expect(await verifySlackSignature({ signingSecret: SECRET, body: new TextEncoder().encode(BODY), timestamp: TS, signature: signed(TS, BODY), now: () => later })).toBe(true);
  });

  it('refuses a replay, a changed body, another secret, or a missing header', async () => {
    const late = new Date(NOW.getTime() + 6 * 60_000);
    expect(await verifySlackSignature({ signingSecret: SECRET, body: BODY, timestamp: TS, signature: signed(TS, BODY), now: () => late })).toBe(false);
    expect(await verifySlackSignature({ signingSecret: SECRET, body: `${BODY}&x=1`, timestamp: TS, signature: signed(TS, BODY), now: () => NOW })).toBe(false);
    expect(await verifySlackSignature({ signingSecret: SECRET, body: BODY, timestamp: TS, signature: signed(TS, BODY, 'another-synthetic-secret'), now: () => NOW })).toBe(false);
    expect(await verifySlackSignature({ signingSecret: SECRET, body: BODY, timestamp: null, signature: signed(TS, BODY), now: () => NOW })).toBe(false);
    expect(await verifySlackSignature({ signingSecret: SECRET, body: BODY, timestamp: TS, signature: undefined, now: () => NOW })).toBe(false);
  });
});

describe('installing the app with OAuth', () => {
  const app = { clientId: '0000.synthetic', clientSecret: 'synthetic-client-secret' };

  it('asks for the manifest\'s read scopes only', () => {
    const url = new URL(slackAuthorizeUrl({ clientId: app.clientId, redirectUri: 'https://canopy.example/cb', state: 'st4te' }));
    expect(url.origin + url.pathname).toBe('https://slack.com/oauth/v2/authorize');
    expect(url.searchParams.get('scope')!.split(',').every((s) => s.endsWith(':read') || s.endsWith(':history'))).toBe(true);
    expect(url.searchParams.get('user_scope')).toBe('im:read,im:history,mpim:read,mpim:history,users:read');
  });

  it('exchanges a code for the bot and user tokens, only with slack.com', async () => {
    const calls: string[] = [];
    const fetch = async (url: string) => {
      calls.push(url);
      return { ok: true, status: 200, json: async () => ({ ok: true, access_token: 'xoxb-synthetic', bot_user_id: 'U0BOT', team: { id: 'T0SYNTH', name: 'Example Garden Club' }, authed_user: { id: 'U0MAYA', access_token: 'xoxp-synthetic' } }), text: async () => '' };
    };
    expect(await exchangeSlackCode(app, { code: 'synthetic-code' }, { fetch: fetch as never })).toEqual({
      team: { id: 'T0SYNTH', name: 'Example Garden Club' }, botToken: 'xoxb-synthetic', botUserId: 'U0BOT', userToken: 'xoxp-synthetic', userId: 'U0MAYA',
    });
    expect(calls).toEqual(['https://slack.com/api/oauth.v2.access']);
  });

  it('reports Slack\'s refusal by its code, without the secret', async () => {
    const fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: false, error: 'invalid_code' }), text: async () => '' });
    const refused = await exchangeSlackCode(app, { code: 'expired' }, { fetch: fetch as never }).catch((e) => e);
    expect(refused).toBeInstanceOf(SlackOAuthError);
    expect(refused).toMatchObject({ code: 'invalid_code' });
    expect(String(refused.message)).not.toContain(app.clientSecret);
  });
});
