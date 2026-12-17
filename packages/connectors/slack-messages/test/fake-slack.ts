/**
 * A small in-memory Slack serving the Web API reads the message source makes. Everything in it is
 * invented: the workspace, the people, the tokens and every message.
 */
export const API = 'https://slack.com/api';
export const BOT = 'xoxb-synthetic-bot-token-for-tests';
export const MAYA_USER = 'xoxp-synthetic-maya-user-token';
export const OTHER_TEAM_USER = 'xoxp-synthetic-other-team-token';

export const TEAM = { id: 'T0SYNTH', name: 'Example Garden Club', url: 'https://example-garden.slack.com/' };
export const MAYA = { id: 'U0MAYA', name: 'Maya Example' };
export const SAM = { id: 'U0SAM', name: 'Sam Sample' };
export const BOT_USER = 'U0BOT';

interface Message { ts: string; user?: string; text: string; subtype?: string; thread_ts?: string; edited?: { ts: string }; replies: Message[] }
interface Conversation { id: string; name?: string; is_channel?: boolean; is_private?: boolean; is_im?: boolean; is_mpim?: boolean; user?: string; botIn: boolean; mayaIn: boolean; messages: Message[]; failWith?: string; archived?: boolean }

let clock = 1_765_000_000;
/** Slack timestamps, unique and increasing. */
export const tsAt = (iso: string) => { clock++; return `${Math.floor(Date.parse(iso) / 1000)}.${String(clock % 1_000_000).padStart(6, '0')}`; };

export class FakeSlack {
  conversations: Conversation[] = [];
  requests: string[] = [];
  /** After this many requests, every answer is a rate limit. */
  limitAfter = Infinity;
  /** Methods that answer a server error for now. */
  down = new Set<string>();

  channel(name: string, over: Partial<Conversation> = {}): Conversation {
    const c: Conversation = { id: `C0${name.toUpperCase().slice(0, 6)}${this.conversations.length}`, name, is_channel: true, is_private: false, botIn: true, mayaIn: true, messages: [], ...over };
    this.conversations.push(c);
    return c;
  }
  dm(with_: { id: string }): Conversation {
    const c: Conversation = { id: `D0${with_.id}`, is_im: true, user: with_.id, botIn: false, mayaIn: true, messages: [] };
    this.conversations.push(c);
    return c;
  }
  say(c: Conversation, at: string, text: string, user = SAM.id): Message {
    const m: Message = { ts: tsAt(at), user, text, replies: [] };
    c.messages.push(m);
    return m;
  }
  reply(parent: Message, at: string, text: string, user = MAYA.id): Message {
    const m: Message = { ts: tsAt(at), user, text, thread_ts: parent.ts, replies: [] };
    parent.replies.push(m);
    return m;
  }

  fetch = async (url: string, init?: { headers?: Record<string, string> }): Promise<Response> => {
    const u = new URL(url);
    const method = u.pathname.replace(/^\/api\//, '');
    this.requests.push(method);
    if (this.requests.length > this.limitAfter) return Response.json({ ok: false, error: 'ratelimited' }, { status: 429 });
    const token = (init?.headers?.authorization ?? '').replace(/^Bearer /, '');
    const asBot = token === BOT, asMaya = token === MAYA_USER;
    if (token === OTHER_TEAM_USER && method === 'auth.test') return ok({ team_id: 'T0OTHER', team: 'Another Club', user_id: 'U0ELSE', user: 'someone' });
    if (!asBot && !asMaya) return ok({ ok: false, error: 'invalid_auth' });
    if (this.down.has(method)) return new Response('Service Unavailable', { status: 503 });
    const p = Object.fromEntries(u.searchParams);
    const reaches = (c: Conversation) => (asBot ? c.botIn && !c.is_im && !c.is_mpim : c.mayaIn);
    switch (method) {
      case 'auth.test':
        return ok(asBot
          ? { team_id: TEAM.id, team: TEAM.name, url: TEAM.url, user_id: BOT_USER, user: 'canopy', bot_id: 'B0BOT' }
          : { team_id: TEAM.id, team: TEAM.name, url: TEAM.url, user_id: MAYA.id, user: 'maya' });
      case 'users.info': {
        const user = [MAYA, SAM].find((x) => x.id === p.user);
        return user ? ok({ user: { id: user.id, name: user.name.toLowerCase(), real_name: user.name } }) : ok({ ok: false, error: 'user_not_found' });
      }
      case 'users.conversations': {
        const types = (p.types ?? '').split(',');
        const member = (c: Conversation) => (p.user ? (p.user === MAYA.id ? c.mayaIn : p.user === BOT_USER ? c.botIn : false) : asBot ? c.botIn : c.mayaIn);
        const listed = this.conversations.filter((c) =>
          ((types.includes('im') && c.is_im) || (types.includes('mpim') && c.is_mpim)
            || (types.includes('public_channel') && c.is_channel && !c.is_private) || (types.includes('private_channel') && c.is_channel && c.is_private))
          // The token's own memberships; for a private channel asked about someone else, the token must be in it too.
          && member(c) && (!c.is_private || (asBot ? c.botIn : c.mayaIn)) && (asBot ? !c.is_im && !c.is_mpim : true)
          && (p.exclude_archived !== 'true' || !c.archived));
        const from = p.cursor ? Number(p.cursor) : 0, limit = Number(p.limit ?? 100);
        const next = from + limit < listed.length ? String(from + limit) : '';
        return ok({ channels: listed.slice(from, from + limit).map(({ id, name, is_channel, is_private, is_im, is_mpim, user, archived }) => ({ id, name, is_channel, is_private, is_im, is_mpim, user, is_archived: !!archived })), response_metadata: { next_cursor: next } });
      }
      case 'conversations.list': {
        const types = (p.types ?? '').split(',');
        const listed = this.conversations.filter((c) =>
          (types.includes('im') && c.is_im) || (types.includes('mpim') && c.is_mpim)
          || (types.includes('public_channel') && c.is_channel && !c.is_private) || (types.includes('private_channel') && c.is_channel && c.is_private));
        // The bot lists every public channel, member or not, and only private ones it is in.
        const visible = listed.filter((c) => (asBot ? (c.is_channel && !c.is_private) || c.botIn : c.mayaIn));
        return ok({ channels: visible.map(({ id, name, is_channel, is_private, is_im, is_mpim, user, botIn, mayaIn }) => ({ id, name, is_channel, is_private, is_im, is_mpim, user, is_member: asBot ? botIn : mayaIn })) });
      }
      case 'conversations.history': {
        const c = this.conversations.find((x) => x.id === p.channel);
        if (!c) return ok({ ok: false, error: 'channel_not_found' });
        if (!reaches(c)) return ok({ ok: false, error: 'not_in_channel' });
        if (c.failWith) return ok({ ok: false, error: c.failWith });
        const after = c.messages.filter((m) => Number(m.ts) > Number(p.oldest ?? 0)).sort((a, b) => Number(b.ts) - Number(a.ts));
        return ok(page(after.map(top), p.cursor, Number(p.limit ?? 100)));
      }
      case 'conversations.replies': {
        const c = this.conversations.find((x) => x.id === p.channel);
        if (!c || !reaches(c)) return ok({ ok: false, error: 'not_in_channel' });
        const parent = c.messages.find((m) => m.ts === p.ts);
        if (!parent) return ok({ ok: false, error: 'thread_not_found' });
        return ok(page([top(parent), ...parent.replies.map(plain)], p.cursor, Number(p.limit ?? 100)));
      }
    }
    return Response.json({ ok: false, error: 'unknown_method' }, { status: 404 });
  };
}

const plain = (m: Message) => ({ ts: m.ts, type: 'message', user: m.user, text: m.text, ...(m.subtype ? { subtype: m.subtype } : {}), ...(m.thread_ts ? { thread_ts: m.thread_ts } : {}), ...(m.edited ? { edited: m.edited } : {}) });
const top = (m: Message) => ({ ...plain(m), ...(m.replies.length ? { thread_ts: m.ts, reply_count: m.replies.length, latest_reply: m.replies.at(-1)!.ts } : {}) });
function page<T>(items: T[], cursor: string | undefined, limit: number) {
  const from = cursor ? Number(cursor) : 0;
  const slice = items.slice(from, from + limit);
  const next = from + limit < items.length ? String(from + limit) : '';
  return { messages: slice, has_more: !!next, response_metadata: { next_cursor: next } };
}
function ok(body: Record<string, unknown>) {
  return Response.json({ ok: true, ...body });
}
