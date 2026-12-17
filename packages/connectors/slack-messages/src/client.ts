import type { FetchLike } from '@substrat-run/kernel';

export const SLACK_API = 'https://slack.com/api';

/**
 * A Slack answer that was not a success: an HTTP error, or `ok: false` with Slack's error code
 * (`invalid_auth`, `not_in_channel`, `ratelimited`…). Only the code is kept, never the body.
 */
export class SlackError extends Error {
  constructor(readonly method: string, readonly code: string, readonly status = 200) { super(`Slack answered ${code} for ${method}`); }
  get rateLimited() { return this.status === 429 || this.code === 'ratelimited'; }
  /** The token itself is no good: the connection is broken until the person connects again. */
  get refused() { return ['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive', 'missing_scope', 'no_permission'].includes(this.code); }
  /** The token cannot read this conversation any more. */
  get lostAccess() { return ['not_in_channel', 'channel_not_found'].includes(this.code); }
  /**
   * A read refused that says nothing certain about membership (a workspace policy, an archived
   * conversation): the membership listing decides whether it is lost, not this answer.
   */
  get refusedHere() { return ['access_denied', 'is_archived'].includes(this.code); }
}

/** The call ran out of what it may spend; what landed stays, and the next call carries on. */
export class OutOfBudget extends Error {}

export interface SlackClientOptions { token: string; fetch: FetchLike; apiBase?: string; budget?: { left: number } }

export interface SlackAuth { team_id: string; team: string; user_id: string; user?: string; url?: string; bot_id?: string }
export interface SlackConversation {
  id: string; name?: string; is_channel?: boolean; is_group?: boolean; is_im?: boolean; is_mpim?: boolean;
  is_private?: boolean; is_ext_shared?: boolean; is_archived?: boolean; is_member?: boolean; user?: string;
}
export interface SlackMessage {
  ts: string; type?: string; subtype?: string; user?: string; bot_id?: string; username?: string; text?: string;
  thread_ts?: string; reply_count?: number; latest_reply?: string; edited?: { ts: string };
}
export interface SlackUser { id: string; name?: string; real_name?: string; deleted?: boolean; profile?: { display_name?: string; real_name?: string } }
type Page<K extends string, T> = { [key in K]: T[] } & { response_metadata?: { next_cursor?: string }; has_more?: boolean };

/**
 * The few Slack Web API reads the message source makes, each counted against the call's budget
 * (shared by the bot and user token clients of one call). Only `slack.com` is addressed, and the
 * token travels only in the `Authorization` header, which is what the connector's `sentTo` declares.
 */
export function createSlackClient(options: SlackClientOptions) {
  const base = (options.apiBase ?? SLACK_API).replace(/\/$/, '');
  const budget = options.budget ?? { left: Infinity };

  async function call<T>(method: string, params: Record<string, string | number | boolean | undefined> = {}): Promise<T> {
    if (budget.left <= 0) throw new OutOfBudget('This call has used its Slack requests.');
    budget.left--;
    const query = Object.entries(params).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
    const response = await options.fetch(`${base}/${method}${query ? `?${query}` : ''}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${options.token}`, 'user-agent': 'canopy-messages' },
    });
    if (!response.ok) throw new SlackError(method, response.status === 429 ? 'ratelimited' : `http_${response.status}`, response.status);
    const body = await response.json() as { ok: boolean; error?: string } & T;
    if (!body.ok) throw new SlackError(method, String(body.error ?? 'unknown_error'));
    return body;
  }

  return {
    authTest: () => call<SlackAuth>('auth.test'),
    /**
     * The conversations of these types the token is a member of (`users.conversations`). With
     * `user`, those that person is in, among the ones the token can see: for the bot, a private
     * channel shows only when the bot and that person are both in it. Archived ones are listed too:
     * archiving keeps a conversation readable in Slack, so it is no loss.
     */
    memberships: (types: string, user?: string, cursor?: string) =>
      call<Page<'channels', SlackConversation>>('users.conversations', { types, user, exclude_archived: false, limit: 200, cursor }),
    /** A conversation's top-level messages after `oldest`, newest first, a page at a time. */
    history: (channel: string, oldest: string, cursor?: string) =>
      call<Page<'messages', SlackMessage>>('conversations.history', { channel, oldest, limit: 200, inclusive: false, cursor }),
    /** A thread's parent and replies, oldest first. */
    replies: (channel: string, ts: string, cursor?: string) =>
      call<Page<'messages', SlackMessage>>('conversations.replies', { channel, ts, limit: 200, cursor }),
    user: (user: string) => call<{ user: SlackUser }>('users.info', { user }),
  };
}

export type SlackClient = ReturnType<typeof createSlackClient>;
