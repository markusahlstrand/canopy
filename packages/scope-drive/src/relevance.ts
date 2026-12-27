import { substratError, type HandlerInput, type HandlerOutput } from '@substrat-run/contracts';
import { assertAllowed, type OperationContext, type OperationHandler } from '@substrat-run/kernel';
import type { driveOperations } from '../spec/model.js';
import { RELEVANCE_WEIGHT_MAX } from '../spec/relevance.js';
import { DRIVE_PERM } from './manifest.js';
import { NO_MESSAGE_YET, ownSources, ownThread, threadSummary, THREAD_SELECT, VISIBLE, type Source, type ThreadRow } from './messages.js';

/**
 * Which of a person's conversations need them, and which of the rest are worth knowing
 * (`spec/relevance.ts`). It reads what `src/messages.ts` keeps and changes none of it.
 *
 * What **needs** the person is decided by rules on who wrote last and to whom. What is **worth
 * knowing** is ranked by their own thumbs and weights. The two never mix: a thumbs down can move
 * something down the second list, and cannot take anything off the first.
 *
 * Marks and weights are keyed on the source's own ids, never on a row's: they hold when a repo is
 * read through two connections, and when an account is disconnected and connected again. They hold
 * ids only, no text and no names.
 */

type Ops = typeof driveOperations;
type Out = HandlerOutput<Ops['drive/relevant-threads']>;
type Item = Out['needs'][number];
type Kind = 'channel' | 'sender';
type Mark = { vote: 'up' | 'down' | null; kind: Kind | null; key: string | null; delta: number; voted_on: string | null; away_at: string | null };
type Weight = { kind: Kind; key: string; weight: number };

/** How far back is looked, and how many threads at most: My Day is about now. */
const WINDOW_DAYS = 7;
const CANDIDATES = 400;
const WORTH = 5;
/** Messages read to find a mention. Older ones than these were answered or passed by. */
const RECENT_MESSAGES = 30;

const channelKey = (provider: string, channel: string) => `${provider}|${channel}`;
const senderKey = (provider: string, sender: string) => `${provider}|${sender}`;
const threadKey = (provider: string, channel: string, thread: string) => `${provider}|${channel}|${thread}`;
const clamp = (n: number) => Math.max(-RELEVANCE_WEIGHT_MAX, Math.min(RELEVANCE_WEIGHT_MAX, n));
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A bot by its own name: GitHub marks its apps so. */
const isAutomatic = (name: string | null) => !!name && /\[bot\]$/i.test(name);

/**
 * Whether a text names the person, as its own format writes a name: `<@id>` in Slack's, `@login` in
 * Markdown. The login leads the account's label where the source has one ("@login", or "@login · owner").
 */
function mentions(source: Source): (said: Said) => boolean {
  const login = /^@([A-Za-z0-9][A-Za-z0-9-]*)/.exec(source.account_label ?? '')?.[1];
  const byLogin = login && new RegExp(`(^|[^\\w@/-])@${escaped(login)}(?![\\w/-])`, 'i');
  const byId = source.receiver_ref && new RegExp(`<@${escaped(source.receiver_ref)}(\\|[^>]*)?>`);
  return ({ body, body_format }) => {
    const pattern = body_format === 'slack' ? byId : body_format === 'markdown' ? byLogin : null;
    return !!pattern && body !== null && pattern.test(body);
  };
}

type Said = { sender_ref: string | null; sender_name: string | null; from_receiver: number; body: string | null; body_format: string; sent_at: string };
type Candidate = ThreadRow & { external_id: string; channel_external_id: string };

function weightsOf(ctx: OperationContext): Map<string, number> {
  return new Map(ctx.sql.query<Weight>('SELECT kind, key, weight FROM drive_message_weights WHERE owner = ?', [ctx.principal])
    .map((w) => [w.kind + ' ' + w.key, w.weight]));
}
const weightOf = (ctx: OperationContext, kind: Kind, key: string) =>
  ctx.sql.query<{ weight: number }>('SELECT weight FROM drive_message_weights WHERE owner = ? AND kind = ? AND key = ?', [ctx.principal, kind, key])[0]?.weight ?? 0;

function setWeight(ctx: OperationContext, kind: Kind, key: string, weight: number): void {
  if (weight === 0) ctx.sql.exec('DELETE FROM drive_message_weights WHERE owner = ? AND kind = ? AND key = ?', [ctx.principal, kind, key]);
  else ctx.sql.exec(`INSERT INTO drive_message_weights (owner, kind, key, weight, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (owner, kind, key) DO UPDATE SET weight = excluded.weight, updated_at = excluded.updated_at`, [ctx.principal, kind, key, weight, ctx.now()]);
}

function markOf(ctx: OperationContext, key: string): Mark | undefined {
  return ctx.sql.query<Mark>('SELECT vote, kind, key, delta, voted_on, away_at FROM drive_message_marks WHERE owner = ? AND thread_key = ?', [ctx.principal, key])[0];
}
function saveMark(ctx: OperationContext, threadKeyOf: string, mark: Mark): void {
  if (!mark.vote && !mark.away_at) {
    ctx.sql.exec('DELETE FROM drive_message_marks WHERE owner = ? AND thread_key = ?', [ctx.principal, threadKeyOf]);
    return;
  }
  ctx.sql.exec(`INSERT INTO drive_message_marks (owner, thread_key, vote, kind, key, delta, voted_on, away_at, marked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (owner, thread_key) DO UPDATE SET vote = excluded.vote, kind = excluded.kind, key = excluded.key,
      delta = excluded.delta, voted_on = excluded.voted_on, away_at = excluded.away_at, marked_at = excluded.marked_at`,
  [ctx.principal, threadKeyOf, mark.vote, mark.kind, mark.key, mark.delta, mark.voted_on, mark.away_at, ctx.now()]);
}

/** The keys a thread is marked and weighed by. The sender is the last person who wrote in it, other than the reader. */
function keysOf(ctx: OperationContext, row: ThreadRow, source: Source) {
  const ids = ctx.sql.query<{ thread: string; channel: string }>(
    'SELECT t.external_id AS thread, c.external_id AS channel FROM drive_message_threads t JOIN drive_message_channels c ON c.id = t.channel_id WHERE t.id = ?', [row.id])[0]!;
  const sender = ctx.sql.query<{ sender_ref: string }>(
    `SELECT sender_ref FROM drive_messages WHERE thread_id = ? AND deleted_at IS NULL AND from_receiver = 0 AND sender_ref IS NOT NULL
      ORDER BY sent_at DESC, id DESC LIMIT 1`, [row.id])[0]?.sender_ref;
  return {
    thread: threadKey(source.provider, ids.channel, ids.thread),
    channel: channelKey(source.provider, ids.channel),
    sender: sender === undefined ? null : senderKey(source.provider, sender),
  };
}

/** Why somebody waits for the person in this thread, or null. Newest message first in `said`. */
function needOf(row: Candidate, source: Source, said: Said[]): { why: 'direct' | 'mention' | 'answered'; about: string | null } | null {
  const newest = said[0];
  if (!newest || newest.from_receiver || row.state === 'closed' || row.state === 'merged' || row.channel_state !== 'active') return null;
  const mine = said.findIndex((m) => m.from_receiver);
  // What others wrote since the person last did. An app's own notices wait for nobody.
  const since = (mine < 0 ? said : said.slice(0, mine)).filter((m) => !isAutomatic(m.sender_name));
  const first = since[0];
  if (!first) return null;
  if (row.channel_kind === 'dm') return { why: 'direct', about: first.sender_name };
  const called = since.find(mentions(source));
  if (called) return { why: 'mention', about: called.sender_name };
  return mine >= 0 ? { why: 'answered', about: first.sender_name } : null;
}

/** After every id there is. */
const LAST_ID = '~';
/**
 * Where a page goes on. The whole walk is ranked as it was when it began: by the weights of then, and
 * by age from the end of its week. A thumb pressed on the way would otherwise lift what is still to
 * come above where the person already is, and it would never be shown.
 */
type Page = {
  /** The end of the week looked at. */
  now: string;
  /** Only what is older: past the threads an earlier page of the same week took up. */
  upto: [at: string, id: string];
  /** The last one shown of those, when there are more. */
  from?: [score: number, id: string];
  weights: Weighed;
};
/** Weights by a digest of their key, so a cursor stays short. None is 0. */
type Weighed = Record<string, number>;
const digest = (key: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
};
/** More than anyone weighs by hand; a cursor has to fit in an address. */
const WEIGHTS_CARRIED = 300;
const cursorOf = ({ now, upto, from, weights }: Page) => JSON.stringify([now, ...upto, from ?? null, weights]);
function pageOf(after: string | undefined): Page | null {
  if (after === undefined) return null;
  try {
    const [now, at, id, from, weights] = JSON.parse(after) as unknown[];
    const dated = [now, at].every((d) => typeof d === 'string' && !Number.isNaN(Date.parse(d)));
    const ranked = from === null || (Array.isArray(from) && typeof from[0] === 'number' && typeof from[1] === 'string');
    const weighed = !!weights && typeof weights === 'object' && Object.values(weights).every((w) => typeof w === 'number');
    if (dated && typeof id === 'string' && ranked && weighed) {
      return { now: now as string, upto: [at as string, id], ...(from ? { from: from as [number, string] } : {}), weights: weights as Weighed };
    }
  } catch { /* malformed cursor */ }
  throw substratError('validation_failed', 'Invalid page cursor');
}

export const relevanceHandlers = {
  'drive/relevant-threads': async (ctx, { limit = WORTH, held: heldLimit = 20, provider, after }) => {
    assertAllowed(await ctx.check(DRIVE_PERM.readMessages));
    const page = pageOf(after);
    const end = page?.now ?? ctx.now(), upto = page?.upto ?? [end, LAST_ID] satisfies Page['upto'];
    const now = Date.parse(end);
    const span = WINDOW_DAYS * 86_400_000;
    const since = new Date(now - span).toISOString();
    const sources = new Map([...(await ownSources(ctx))].filter(([, s]) => s.state === 'active' && (!provider || s.provider === provider)));
    const empty: Out = { needs: [], worth: [], held: { total: 0, entries: [] }, since, next: null };
    if (!sources.size) return empty;
    const rows = ctx.sql.query<Candidate>(
      `${THREAD_SELECT.replace('SELECT ', 'SELECT t.external_id, c.external_id AS channel_external_id, ')}
        WHERE c.source_id IN (SELECT value FROM json_each(?)) AND c.state = 'active' AND t.deleted_at IS NULL
          AND t.last_message_at >= ? ${page ? 'AND (t.last_message_at, t.id) < (?, ?)' : ''} AND ${VISIBLE}
        ORDER BY t.last_message_at DESC, t.id DESC LIMIT ?`,
      [JSON.stringify([...sources.keys()]), since, ...(page ? upto : []), CANDIDATES],
    );
    const weights: Weighed = page?.weights
      ?? Object.fromEntries([...weightsOf(ctx)].filter(([key]) => !provider || key.includes(` ${provider}|`)).slice(0, WEIGHTS_CARRIED).map(([key, w]) => [digest(key), w]));
    const marks = new Map(ctx.sql.query<Mark & { thread_key: string }>(
      'SELECT thread_key, vote, kind, key, delta, voted_on, away_at FROM drive_message_marks WHERE owner = ?', [ctx.principal]).map((m) => [m.thread_key, m]));

    const needs: Item[] = [];
    const ranked: { row: Candidate; score: number; why: Item['why']; about: string | null; vote: Item['vote'] }[] = [];
    const heldBack: typeof ranked = [];
    const item = (r: (typeof ranked)[number]): Item => ({ ...threadSummary(ctx, r.row), why: r.why, about: r.about, vote: r.vote });
    for (const row of rows) {
      const source = sources.get(row.source_id)!;
      const mark = marks.get(threadKey(source.provider, row.channel_external_id, row.external_id));
      // Put away until something new is written in it.
      if (mark?.away_at && mark.away_at >= row.last_message_at) continue;
      const said = ctx.sql.query<Said>(
        `SELECT sender_ref, sender_name, from_receiver, body, body_format, sent_at FROM drive_messages
          WHERE thread_id = ? AND deleted_at IS NULL ORDER BY sent_at DESC, id DESC LIMIT ?`, [row.id, RECENT_MESSAGES]);
      // The person had the last word, or nothing is left of it: there is nothing to tell them.
      if (!said[0] || said[0].from_receiver) continue;
      const vote = mark?.vote ?? null;
      const need = needOf(row, source, said);
      if (need) { if (!page) needs.push({ ...threadSummary(ctx, row), ...need, vote }); continue; }
      // A thumbs down also puts this one away, until something new is written in it. Only here, past
      // the needs: it never hides that somebody waits.
      if (vote === 'down' && mark!.voted_on! >= row.last_message_at) continue;

      const writer = said[0];
      const byChannel = weights[digest('channel ' + channelKey(source.provider, row.channel_external_id))] ?? 0;
      const bySender = writer.sender_ref ? weights[digest('sender ' + senderKey(source.provider, writer.sender_ref))] ?? 0 : 0;
      const automatic = isAutomatic(writer.sender_name);
      const never = byChannel === -RELEVANCE_WEIGHT_MAX || bySender === -RELEVANCE_WEIGHT_MAX;
      const wanted = byChannel + bySender - (automatic ? 1 : 0);
      const about = Math.abs(bySender) > Math.abs(byChannel) ? writer.sender_name : row.channel_name;
      const side = Math.abs(bySender) > Math.abs(byChannel) ? 'sender' as const : 'channel' as const;
      // A weight outranks any recency; between equals the newer one is first.
      const score = wanted + Math.max(0, 1 - (now - Date.parse(row.last_message_at)) / span) * 0.9;
      if (never || wanted < 0) {
        const why = byChannel < 0 || bySender < 0 ? `less-${side}` as const : 'automatic';
        heldBack.push({ row, score, why, about: why === 'automatic' ? writer.sender_name : about, vote });
      } else ranked.push({ row, score, why: wanted > 0 ? `more-${side}` : 'recent', about, vote });
    }
    const before = (a: { score: number; id: string }, b: { score: number; id: string }) => b.score - a.score || (a.id === b.id ? 0 : a.id < b.id ? 1 : -1);
    const keyOf = (r: (typeof ranked)[number]) => ({ score: r.score, id: r.row.id });
    ranked.sort((a, b) => before(keyOf(a), keyOf(b)));
    const from = page?.from ? { score: page.from[0], id: page.from[1] } : null;
    const rest = from ? ranked.filter((r) => before(from, keyOf(r)) < 0) : ranked;
    const last = rest.length > limit ? rest[limit - 1] : undefined;
    const oldest = rows.at(-1);
    // The newest from before this week, so a stretch with nothing in it is stepped over at once.
    const newestBefore = () => ctx.sql.query<{ at: string | null }>(
      `SELECT MAX(t.last_message_at) AS at FROM drive_message_threads t JOIN drive_message_channels c ON c.id = t.channel_id
        WHERE c.source_id IN (SELECT value FROM json_each(?)) AND c.state = 'active' AND t.deleted_at IS NULL AND t.last_message_at < ? AND t.last_message_at > ?`,
      [JSON.stringify([...sources.keys()]), since, NO_MESSAGE_YET])[0]!.at;
    const earlier = last || rows.length === CANDIDATES ? null : newestBefore();
    const next = last ? cursorOf({ now: end, upto, from: [last.score, last.row.id], weights })
      : rows.length === CANDIDATES && oldest ? cursorOf({ now: end, upto: [oldest.last_message_at, oldest.id], weights })
        : earlier ? cursorOf({ now: earlier, upto: [earlier, LAST_ID], weights }) : null;
    if (page) return { ...empty, worth: rest.slice(0, limit).map(item), next };
    const held = [...ranked.slice(limit).map((r) => ({ ...r, why: 'outranked' as const })), ...heldBack]
      .sort((a, b) => (a.row.last_message_at < b.row.last_message_at ? 1 : -1));
    return {
      needs, worth: ranked.slice(0, limit).map(item),
      held: { total: held.length, entries: held.slice(0, heldLimit).map(item) }, since, next,
    };
  },

  'drive/vote-message-thread': async (ctx, { threadId, vote, about = 'channel' }) => {
    const { row, source } = await ownThread(ctx, threadId);
    const keys = keysOf(ctx, row, source);
    const before = markOf(ctx, keys.thread);
    // A vote changed or taken back first undoes what the last one did, so no weight drifts.
    if (before?.vote && before.kind && before.key && before.delta) {
      setWeight(ctx, before.kind, before.key, clamp(weightOf(ctx, before.kind, before.key) - before.delta));
    }
    if (vote === null) {
      saveMark(ctx, keys.thread, { vote: null, kind: null, key: null, delta: 0, voted_on: null, away_at: before?.away_at ?? null });
      return { vote: null, weight: null };
    }
    const key = about === 'thread' ? null : keys[about];
    if (about !== 'thread' && key === null) throw substratError('validation_failed', 'Nobody else has written in this conversation.');
    let delta = 0, weight: HandlerOutput<Ops['drive/vote-message-thread']>['weight'] = null;
    if (about !== 'thread' && key !== null) {
      const from = weightOf(ctx, about, key), to = clamp(from + (vote === 'up' ? 1 : -1));
      setWeight(ctx, about, key, to);
      delta = to - from;
      weight = { kind: about, key, weight: to };
    }
    saveMark(ctx, keys.thread, {
      vote, kind: about === 'thread' ? null : about, key, delta,
      voted_on: row.last_message_at, away_at: before?.away_at ?? null,
    });
    return { vote, weight };
  },

  'drive/put-away-message-thread': async (ctx, { threadId, away }) => {
    const { row, source } = await ownThread(ctx, threadId);
    const { thread } = keysOf(ctx, row, source);
    const before = markOf(ctx, thread) ?? { vote: null, kind: null, key: null, delta: 0, voted_on: null, away_at: null };
    saveMark(ctx, thread, { ...before, away_at: away ? row.last_message_at : null });
    return { away };
  },

  'drive/relevance-weights': async (ctx) => {
    assertAllowed(await ctx.check(DRIVE_PERM.readMessages));
    const weights = weightsOf(ctx);
    const sources = [...(await ownSources(ctx)).values()].filter((s) => s.state === 'active');
    const seen = new Map<string, HandlerOutput<Ops['drive/relevance-weights']>['weights'][number]>();
    for (const s of sources) {
      for (const c of ctx.sql.query<{ external_id: string; name: string | null }>(
        `SELECT external_id, name FROM drive_message_channels WHERE source_id = ? AND state = 'active'`, [s.id])) {
        const key = channelKey(s.provider, c.external_id);
        seen.set('channel ' + key, { kind: 'channel', key, name: c.name, provider: s.provider, weight: weights.get('channel ' + key) ?? 0 });
      }
    }
    // People are listed once they have a weight: a channel can have hundreds.
    for (const [id, weight] of weights) {
      if (!id.startsWith('sender ')) continue;
      const key = id.slice('sender '.length), bar = key.indexOf('|');
      const provider = key.slice(0, bar), senderRef = key.slice(bar + 1);
      const mine = sources.filter((s) => s.provider === provider).map((s) => s.id);
      const name = ctx.sql.query<{ sender_name: string }>(
        `SELECT sender_name FROM drive_messages WHERE source_id IN (SELECT value FROM json_each(?)) AND sender_ref = ? AND sender_name IS NOT NULL
          ORDER BY sent_at DESC LIMIT 1`, [JSON.stringify(mine), senderRef])[0]?.sender_name;
      if (name !== undefined) seen.set(id, { kind: 'sender', key, name, provider, weight });
    }
    return { weights: [...seen.values()].sort((a, b) => b.weight - a.weight || (a.name ?? '').localeCompare(b.name ?? '')) };
  },

  'drive/set-relevance-weight': async (ctx, { kind, key, weight }) => {
    assertAllowed(await ctx.check(DRIVE_PERM.readMessages));
    const bar = key.indexOf('|'), provider = key.slice(0, bar), externalId = key.slice(bar + 1);
    const mine = JSON.stringify([...(await ownSources(ctx)).values()].filter((s) => s.provider === provider).map((s) => s.id));
    // Only something the person's own sources hold, so a key that is not theirs tells them nothing.
    const known = ctx.sql.query(kind === 'channel'
      ? 'SELECT 1 FROM drive_message_channels WHERE source_id IN (SELECT value FROM json_each(?)) AND external_id = ? LIMIT 1'
      : 'SELECT 1 FROM drive_messages WHERE source_id IN (SELECT value FROM json_each(?)) AND sender_ref = ? LIMIT 1', [mine, externalId]).length > 0;
    if (!known) throw substratError('not_found', 'Nothing of yours has that name.');
    setWeight(ctx, kind, key, weight);
    return { kind, key, weight };
  },
} satisfies {
  [K in 'drive/relevant-threads' | 'drive/vote-message-thread' | 'drive/put-away-message-thread' | 'drive/relevance-weights'
    | 'drive/set-relevance-weight']: OperationHandler<HandlerInput<Ops[K]>, HandlerOutput<Ops[K]>>;
};
