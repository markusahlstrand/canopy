/**
 * A person's Slack conversations, copied into their Canopy inbox
 * (`documentation/planning/communication-sources.md` §6).
 *
 * - **Two tokens, two reaches.** The bot token reads the channels the app has been invited to, and
 *   nothing else (`is_member`). The person's own user token, when they give one, reads their direct
 *   and group messages, and never channels: a channel the bot is not in stays out even when the
 *   person could read it.
 * - **Shape.** A conversation is a channel. Every top-level message is a thread (keyed on its `ts`)
 *   whose first message is itself; its replies are the thread's other messages.
 * - **Resumable.** Each conversation's history is walked newest first from a saved cursor, a page at
 *   a time. A call stops at {@link OUTBOUND_BUDGET} requests, at {@link CALL_MS}, or on Slack's rate
 *   limit, and the next call carries on. Everything landed is keyed on Slack's ids.
 * - **Edits and deletes.** Slack's history shows a message as it is now, so each pass reads again the
 *   last {@link REREAD_DAYS} days: an edit lands as newer text, a top-level message no longer there is
 *   deleted, and a thread whose replies were read whole is sent as a snapshot, which erases a reply
 *   that is gone. A thread that wakes up after a longer quiet is not seen until Slack can tell Canopy
 *   (no event ingress for vertical connectors yet).
 * - **Access lost.** A conversation the token can no longer read is revoked, which erases what came
 *   from it. The membership listing is what says so: a read refused for some other reason
 *   (`access_denied`) rests the conversation and asks for the listing again, and an archived
 *   conversation, still readable in Slack, is kept and no longer read. A listing that fails for now
 *   rests, and the conversations already known are read meanwhile.
 * - **Nothing is logged** but counts and Slack's error codes.
 */
import type { ScopedConnectionContext } from '@substrat-run/kernel';
import { createSlackClient, OutOfBudget, SlackError, type SlackClient, type SlackConversation, type SlackMessage } from './client.js';
import type { MessageEvent } from './events.js';

/** Requests one call makes; the platform records at most 100 outbound uses. */
export const OUTBOUND_BUDGET = 90;
/** How long one call goes on, well inside the platform's 15-minute lease on a binding. */
export const CALL_MS = 10 * 60 * 1000;
export const DEFAULT_BACKFILL_DAYS = 90;
/** How far back each pass reads again, for edits and deletes. */
export const REREAD_DAYS = 7;
/** A conversation read this recently is skipped. */
export const FRESH_MS = 2 * 60 * 1000;
/** Conversations the source takes on; past it no new one is added, and none is dropped. */
export const MAX_CONVERSATIONS = 200;
/** How long a conversation that keeps failing rests before it is tried again. */
export const FAILING_REST_MS = 60 * 60 * 1000;
/** Pages of memberships read on a relist; a listing cut short revokes nothing it did not see. */
const MAX_LIST_PAGES = 10;
/** Threads one conversation keeps re-reading for replies. */
const MAX_ACTIVE_THREADS = 50;
const MAX_USERS = 5000;
const RELIST_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH = 100;
const BODY_MAX = 65_536;
const PROGRESS_KEY = 'slack:progress';
/** Message subtypes that are someone saying something; joins, topic changes and the like are not. */
const SPOKEN = new Set([undefined, 'bot_message', 'file_share', 'me_message', 'thread_broadcast']);

export interface SlackSyncOptions { apiBase?: string; now?: () => Date; budget?: number }
export interface SlackSyncResult { landed: number; complete: boolean }
export interface SlackBinding { backfillFrom: string }

type Change = MessageEvent;
type LandAnswer = { applied: number; ignored: number; missing?: { channel: string; thread: string }[] };

interface Walk { oldest: string; cursor?: string; newest?: string; seen: string[]; started: string }
interface ConversationProgress {
  id: string; kind: 'channel' | 'group' | 'dm'; viaUser: boolean;
  /** The newest top-level message read; the next walk starts here, or {@link REREAD_DAYS} back. */
  cursor: string;
  walk: Walk | null;
  /** Top-level messages landed within the re-read window, so one no longer there can be deleted. */
  recent: string[];
  /** Threads with replies, by the time of their latest reply: these are read again for edits and deletes. */
  threads: Record<string, string>;
  /** Threads whose replies are still to be read this pass. */
  due: string[];
  syncedAt: string | null;
  revoked?: boolean;
  /** A private channel: kept only while the person is in it too. */
  private?: boolean;
  /** This conversation answered with an error that is not about the token: it rests until then. */
  failing?: { code: string; until: string };
  /** Archived in Slack: kept, still readable there, and not read again until it is unarchived. */
  archived?: boolean;
}
interface Progress {
  conversations: Record<string, ConversationProgress>;
  next: number;
  checkedAt?: string;
  /** The last relist failed for some reason other than the token; the next is not before this. */
  relistRestsUntil?: string;
  backfillFrom?: string;
  team?: { id: string; name: string; url: string | null };
  /** The person, when a user token says who they are; otherwise the app's bot user. */
  receiverRef?: string;
  users: Record<string, string>;
}

export function parseBinding(options: Record<string, unknown>, now: Date): SlackBinding {
  let backfillFrom = typeof options.backfillFrom === 'string' && !Number.isNaN(Date.parse(options.backfillFrom)) ? new Date(options.backfillFrom).toISOString() : undefined;
  if (!backfillFrom) {
    const days = typeof options.backfillDays === 'number' && options.backfillDays >= 1 && options.backfillDays <= 365 ? Math.floor(options.backfillDays) : DEFAULT_BACKFILL_DAYS;
    backfillFrom = new Date(now.getTime() - days * DAY_MS).toISOString();
  }
  return { backfillFrom };
}

/** Slack's `ts` ("1734430000.000100") as an instant, and back. */
export const tsToIso = (ts: string) => new Date(Math.floor(Number(ts) * 1000)).toISOString();
const isoToTs = (iso: string) => (Date.parse(iso) / 1000).toFixed(6);
const later = (a: string, b: string) => (Number(a) >= Number(b) ? a : b);

function conversationOf(c: SlackConversation, users: Record<string, string>): Change & { kind: ConversationProgress['kind'] } {
  if (c.is_im) {
    const other = c.user ? (users[c.user] ?? c.user) : 'Direct message';
    return { change: 'channel', externalId: c.id, kind: 'dm', name: other.slice(0, 200), visibility: 'direct', audience: 'im' };
  }
  if (c.is_mpim) return { change: 'channel', externalId: c.id, kind: 'group', name: (c.name ?? 'Group message').slice(0, 200), visibility: 'direct', audience: 'mpim' };
  const priv = !!(c.is_private || c.is_group);
  return {
    change: 'channel', externalId: c.id, kind: 'channel', name: `#${c.name ?? c.id}`.slice(0, 200),
    visibility: priv ? 'private' : 'public', audience: c.is_ext_shared ? 'shared-channel' : priv ? 'private-channel' : 'public-channel',
  };
}

/** One call's worth: reads, lands, and says whether there is more to do. */
export async function syncSlackMessages(ctx: ScopedConnectionContext, options: SlackSyncOptions = {}): Promise<SlackSyncResult> {
  const now = options.now ?? (() => new Date());
  const started = now().getTime();
  const binding = parseBinding(ctx.scope.options, now());
  const botToken = ctx.secret.botToken, userToken = ctx.secret.userToken;
  if (!botToken) throw new Error('The Slack connection has no bot token.');
  const budget = { left: options.budget ?? OUTBOUND_BUDGET };
  const io = { fetch: ctx.fetch, budget, ...(options.apiBase ? { apiBase: options.apiBase } : {}) };
  const bot = createSlackClient({ token: botToken, ...io });
  const person = userToken ? createSlackClient({ token: userToken, ...io }) : null;
  const held = (await ctx.state.get(PROGRESS_KEY)) as Progress | undefined;
  const pinned = typeof ctx.scope.options.backfillFrom === 'string';
  const progress: Progress = held && (!pinned || held.backfillFrom === binding.backfillFrom)
    ? held : restart(held, binding.backfillFrom);
  const save = () => ctx.state.put(PROGRESS_KEY, progress);
  const floor = isoToTs(binding.backfillFrom);
  let landed = 0;
  const pending: Change[] = [];
  const land = async (changes: Change[]) => {
    const answer = await ctx.land<LandAnswer>({ connectionId: ctx.connection.id, changes });
    landed += answer.applied;
  };
  const flush = async () => { while (pending.length) await land(pending.splice(0, BATCH)); };
  const queue = async (changes: Change[]) => { pending.push(...changes); if (pending.length >= BATCH) await flush(); };
  const checkTime = () => { if (now().getTime() - started > CALL_MS) throw new StopForNow(); };
  const clientFor = (c: ConversationProgress): SlackClient => (c.viaUser && person ? person : bot);

  /** Names for the people in these messages, asked of Slack once each and kept. */
  async function learnNames(messages: SlackMessage[]) {
    for (const id of new Set(messages.map((m) => m.user).filter((u): u is string => !!u && !(u in progress.users)))) {
      if (Object.keys(progress.users).length >= MAX_USERS) break;
      // A name Slack will not give now is asked again later; the person shows by id meanwhile.
      const answer = await bot.user(id).catch((e) => {
        if (e instanceof SlackError && e.code === 'user_not_found') return null;
        if (e instanceof SlackError && !e.rateLimited && !e.refused) return undefined;
        throw e;
      });
      if (answer === undefined) continue;
      const u = answer?.user;
      progress.users[id] = (u?.profile?.display_name || u?.real_name || u?.profile?.real_name || u?.name || id).slice(0, 200);
    }
  }
  const link = (channel: string, ts: string, parent?: string) =>
    progress.team?.url ? `${progress.team.url.replace(/\/$/, '')}/archives/${channel}/p${ts.replace('.', '')}${parent ? `?thread_ts=${parent}&cid=${channel}` : ''}` : null;
  const messageOf = (channel: string, parent: string, m: SlackMessage, kind: 'message' | 'reply'): Change => ({
    change: 'message', channel, thread: parent, externalId: `${channel}:${m.ts}`, kind,
    senderRef: m.user ?? m.bot_id ?? null,
    senderName: m.user ? (progress.users[m.user] ?? null) : (m.username ?? (m.bot_id ? 'App' : null)),
    fromReceiver: !!m.user && m.user === progress.receiverRef,
    body: (m.text ?? '').slice(0, BODY_MAX), bodyFormat: 'slack', url: link(channel, m.ts, kind === 'reply' ? parent : undefined),
    sentAt: tsToIso(m.ts), sourceUpdatedAt: m.edited ? tsToIso(m.edited.ts) : tsToIso(m.ts),
  });

  try {
    // ── Who the tokens are, and which conversations they read, once a day ──
    const resting = !!progress.relistRestsUntil && started < Date.parse(progress.relistRestsUntil);
    if (!resting && (!progress.checkedAt || started - Date.parse(progress.checkedAt) > RELIST_MS)) try {
      const team = await bot.authTest();
      const me = person ? await person.authTest() : null;
      progress.team = { id: team.team_id, name: team.team, url: team.url ?? null };
      const receiverRef = me?.user_id ?? team.user_id;
      progress.receiverRef = receiverRef;
      if (me) await learnNames([{ ts: '0', user: me.user_id }]);
      await land([{
        change: 'source', accountRef: team.team_id, accountLabel: team.team.slice(0, 200), receiverRef,
        receiverName: me ? (progress.users[me.user_id] ?? me.user ?? me.user_id) : 'the Canopy app',
      }]);
      // Memberships, not the workspace's channel list: what the bot is in, which of the private ones
      // the person is in too, and the person's own direct and group messages.
      const memberships = async (client: SlackClient, types: string, user?: string) => {
        const found: SlackConversation[] = [];
        let cursor: string | undefined, pages = 0;
        do {
          const page = await client.memberships(types, user, cursor);
          found.push(...page.channels);
          cursor = page.response_metadata?.next_cursor || undefined;
        } while (cursor && ++pages < MAX_LIST_PAGES);
        return { found, ids: new Set(found.map((c) => c.id)), complete: !cursor };
      };
      const direct = person ? await memberships(person, 'im,mpim') : null;
      // Names first: they are kept even when this call runs out before the relist is done.
      if (direct) await learnNames(direct.found.map((c) => ({ ts: '0', ...(c.user ? { user: c.user } : {}) })));
      const botIn = await memberships(bot, 'public_channel,private_channel');
      // Only a user token says who the person is. Without one no private channel lands: being in it is the bot's, not theirs.
      const shared = me ? await memberships(bot, 'private_channel', me.user_id) : null;
      const isPrivate = (c: SlackConversation) => !!(c.is_private || c.is_group);
      const listed = [
        ...botIn.found.filter((c) => !isPrivate(c) || shared?.ids.has(c.id)).map((c) => ({ c, viaUser: false })),
        ...(direct?.found ?? []).map((c) => ({ c, viaUser: true })),
      ];
      const listedIds = new Set(listed.map(({ c }) => c.id));
      // Revoked only on a real loss, never for being past a cap: the bot left, the person left a
      // private channel or their direct messages, or there is no user token to read those any more.
      const lost = (c: ConversationProgress) => {
        if (c.viaUser) return !direct || direct.complete;
        if (!botIn.ids.has(c.id) && botIn.complete) return true;
        if (c.private) return !shared || (!shared.ids.has(c.id) && shared.complete);
        return false;
      };
      for (const c of Object.values(progress.conversations)) {
        if (!c.revoked && !listedIds.has(c.id) && lost(c)) { await queue([{ change: 'channel-revoked', externalId: c.id }]); c.revoked = true; }
      }
      let room = MAX_CONVERSATIONS - Object.values(progress.conversations).filter((c) => !c.revoked).length;
      // An archived conversation is kept when known, never taken on new.
      const reached = listed.filter(({ c }) => progress.conversations[c.id] || (!c.is_archived && room-- > 0));
      await learnNames(reached.map(({ c }) => ({ ts: '0', ...(c.user ? { user: c.user } : {}) })));
      for (const { c, viaUser } of reached) {
        const change = conversationOf(c, progress.users);
        await queue([change]);
        const known = progress.conversations[c.id];
        if (known) Object.assign(known, { revoked: false, viaUser, private: isPrivate(c), archived: !!c.is_archived });
        else progress.conversations[c.id] = { id: c.id, kind: change.kind, viaUser, private: isPrivate(c), cursor: floor, walk: null, recent: [], threads: {}, due: [], syncedAt: null };
      }
      await flush();
      progress.checkedAt = new Date(started).toISOString();
      delete progress.relistRestsUntil;
      await save();
    } catch (error) {
      // Nothing is revoked or added before every listing has answered, so a listing that fails for
      // now leaves the known conversations as they were: they are read, and the listing rests.
      if (!(error instanceof SlackError) || error.rateLimited || error.refused) throw error;
      pending.length = 0;
      progress.relistRestsUntil = new Date(started + FAILING_REST_MS).toISOString();
      await save();
    }

    const live = Object.values(progress.conversations).filter((c) => !c.revoked);
    const fresh = (c: ConversationProgress) => !!c.archived || (!!c.syncedAt && started - Date.parse(c.syncedAt) < FRESH_MS)
      || (!!c.failing && started < Date.parse(c.failing.until));
    const first = live.length ? progress.next % live.length : 0;
    for (let i = 0; i < live.length; i++) {
      const at = (first + i) % live.length;
      const c = live[at]!;
      if (fresh(c)) continue;
      // Moved on before the conversation is read, so one that never finishes cannot starve the others.
      progress.next = at + 1;
      await save();
      checkTime();
      await syncConversation(c);
      await save();
    }
    return { landed, complete: live.every((c) => c.revoked || fresh(c)) };
  } catch (error) {
    if (error instanceof OutOfBudget || error instanceof StopForNow || (error instanceof SlackError && error.rateLimited)) {
      await flush().catch(() => undefined);
      await save();
      return { landed, complete: false };
    }
    throw error;
  }

  async function syncConversation(c: ConversationProgress) {
    const client = clientFor(c);
    try {
      // ── Top-level messages: from the cursor, or the re-read window, whichever is older ──
      if (!c.walk) {
        const window = isoToTs(new Date(started - REREAD_DAYS * DAY_MS).toISOString());
        const oldest = Number(c.cursor) < Number(window) ? c.cursor : later(window, floor);
        c.walk = { oldest, seen: [], started: new Date(started).toISOString() };
      }
      const walk = c.walk;
      for (;;) {
        checkTime();
        const page = await client.history(c.id, walk.oldest, walk.cursor);
        const spoken = page.messages.filter((m) => SPOKEN.has(m.subtype) && !(m.thread_ts && m.thread_ts !== m.ts));
        await learnNames(spoken);
        const changes: Change[] = [];
        for (const m of page.messages) {
          if (!walk.newest || Number(m.ts) > Number(walk.newest)) walk.newest = m.ts;
          if (m.subtype === 'tombstone') {
            // A deleted message that had replies: the thread stays, the message goes.
            walk.seen.push(m.ts);
            changes.push({ change: 'thread', channel: c.id, externalId: m.ts, kind: 'thread', title: null, url: link(c.id, m.ts) });
            changes.push({ change: 'message-deleted', externalId: `${c.id}:${m.ts}` });
          }
        }
        for (const m of spoken) {
          walk.seen.push(m.ts);
          changes.push({ change: 'thread', channel: c.id, externalId: m.ts, kind: 'thread', title: null, url: link(c.id, m.ts) });
          changes.push(messageOf(c.id, m.ts, m, 'message'));
        }
        for (const m of page.messages) {
          if (!m.reply_count || !m.latest_reply) continue;
          if (c.threads[m.ts] !== m.latest_reply && !c.due.includes(m.ts)) c.due.push(m.ts);
          c.threads[m.ts] = m.latest_reply;
        }
        await queue(changes);
        await flush();
        const next = page.response_metadata?.next_cursor;
        if (next) { walk.cursor = next; await save(); continue; }
        break;
      }
      // The walk read the whole window: a top-level message landed in it before and not seen now is gone.
      const seen = new Set(walk.seen);
      const gone = c.recent.filter((ts) => Number(ts) > Number(walk.oldest) && !seen.has(ts));
      await queue(gone.map((ts) => ({ change: 'thread-deleted', channel: c.id, externalId: ts })));
      const window = Number(isoToTs(new Date(started - REREAD_DAYS * DAY_MS).toISOString()));
      c.recent = walk.seen.filter((ts) => Number(ts) > window).slice(-2000);
      if (walk.newest) c.cursor = later(c.cursor, walk.newest);
      c.walk = null;
      await save();

      // ── Replies: threads that moved, and those active in the window, read whole ──
      const active = Object.entries(c.threads)
        .filter(([, latest]) => Number(latest) > window)
        .sort(([, a], [, b]) => Number(b) - Number(a))
        .slice(0, MAX_ACTIVE_THREADS)
        .map(([ts]) => ts);
      for (const ts of active) if (!c.due.includes(ts)) c.due.push(ts);
      // Threads quiet for longer than the window are forgotten; they are read again if they wake up in history.
      for (const [ts, latest] of Object.entries(c.threads)) if (Number(latest) <= window && Number(ts) <= window) delete c.threads[ts];
      while (c.due.length) {
        checkTime();
        await readReplies(c, client, c.due[0]!);
        c.due.shift();
        await save();
      }
      await flush();
      c.syncedAt = new Date(now().getTime()).toISOString();
      delete c.failing;
    } catch (error) {
      if (error instanceof SlackError && error.lostAccess) {
        pending.length = 0;
        await land([{ change: 'channel-revoked', externalId: c.id }]);
        c.revoked = true;
        return;
      }
      // Anything else that is about this conversation, not the token: it rests, the others carry on.
      // A refusal that may mean lost access asks for the listing at the next call, which decides.
      if (error instanceof SlackError && !error.rateLimited && !error.refused) {
        pending.length = 0;
        c.failing = { code: error.code, until: new Date(now().getTime() + FAILING_REST_MS).toISOString() };
        if (error.refusedHere) delete progress.checkedAt;
        return;
      }
      throw error;
    }
  }

  /** Every reply a thread has now; the landing erases the ones it no longer has. */
  async function readReplies(c: ConversationProgress, client: SlackClient, parent: string) {
    const present: string[] = [];
    const changes: Change[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const answer = await client.replies(c.id, parent, cursor).catch((e) => { if (e instanceof SlackError && e.code === 'thread_not_found') return null; throw e; });
      if (!answer) return;
      const replies = answer.messages.filter((m) => m.ts !== parent && SPOKEN.has(m.subtype));
      await learnNames(replies);
      for (const m of replies) { present.push(`${c.id}:${m.ts}`); changes.push(messageOf(c.id, parent, m, 'reply')); }
      cursor = answer.response_metadata?.next_cursor || undefined;
      if (!cursor) {
        await queue([...changes, { change: 'thread-snapshot', channel: c.id, thread: parent, kinds: ['reply'], present }]);
        await flush();
        return;
      }
    }
    // More than five pages of replies: no snapshot, since a partial list would erase what it did not read.
    await queue(changes);
    await flush();
  }
}

class StopForNow extends Error {}

/**
 * Progress for a new binding. The conversations already known stay known, read again from the
 * start, so a reconnect that reads less (no user token, a bot removed from a channel) revokes
 * what it no longer reads instead of leaving it behind.
 */
function restart(held: Progress | undefined, backfillFrom: string): Progress {
  const floor = isoToTs(backfillFrom);
  const conversations: Record<string, ConversationProgress> = {};
  for (const c of Object.values(held?.conversations ?? {})) {
    conversations[c.id] = {
      id: c.id, kind: c.kind, viaUser: c.viaUser, ...(c.private ? { private: true } : {}),
      cursor: floor, walk: null, recent: [], threads: {}, due: [], syncedAt: null,
      ...(c.revoked ? { revoked: true } : {}),
    };
  }
  return { conversations, next: 0, backfillFrom, users: held?.users ?? {} };
}
