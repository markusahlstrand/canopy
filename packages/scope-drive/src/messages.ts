import { substratError, type HandlerInput, type HandlerOutput } from '@substrat-run/contracts';
import { assertAllowed, ulid, type OperationContext, type OperationHandler } from '@substrat-run/kernel';
import type { driveOperations } from '../spec/model.js';
import { landMessageChangesInput, type MessageChange } from '../spec/messages.js';
import { letGo } from './connects.js';
import { DRIVE_PERM } from './manifest.js';

/**
 * A person's GitHub and Slack conversations, in one store for every communication source
 * (`spec/messages.ts`; design in `documentation/planning/communication-sources.md`).
 *
 * Who reads: the person who connected a source, and nobody else. Three things say so, and each
 * alone refuses: the source lands only in its owner's inbox scope (the worker's rule), the read key
 * `drive:read-messages` is held by the `owner` role alone and checked on the source's entity tree,
 * and every read here compares the caller with the source's `owner`. What the source says about its
 * audience (`visibility`, `audience`) is recorded and shown, and never consulted to let anyone in.
 *
 * Who writes: the connection, through `drive/land-message-changes`, into a source its owner added.
 * Everything is keyed on the source's own ids, so a batch landed twice writes nothing the second
 * time, and an edit older than what landed is ignored. A delete keeps the row as a tombstone with
 * its text gone, so the thread keeps its shape and nothing searchable is left behind.
 *
 * **One repo through two connections.** A person may connect several GitHub tokens, and two may read
 * the same repo. Each source keeps its own copy, so either can go without touching the other's, and
 * the reads show one of them ({@link VISIBLE}). What one lands is landed in the other's copy too
 * ({@link siblingsOf}), so the one shown is current whichever token read it, and a source that stops
 * covering a repo first hands over what its sibling lacks ({@link handOver}). Only between sources
 * of the same person and provider: nothing here reaches anyone else's.
 */

type Ops = typeof driveOperations;
type Ref = { entityType: string; entityId: string };
const ref = (entityType: string, entityId: string): Ref => ({ entityType, entityId });

export type Source = {
  id: string; connection_id: string; provider: string; account_ref: string | null; account_label: string | null;
  receiver_ref: string | null; receiver_name: string | null; owner: string; state: string; backfill_from: string | null;
  connected_at: string; disconnected_at: string | null; erased_at: string | null; last_landed_at: string | null;
};
type Channel = { id: string; source_id: string; external_id: string; state: string };
type Thread = { id: string; channel_id: string; external_id: string; last_message_at: string; deleted_at: string | null };
type Message = { id: string; thread_id: string; source_updated_at: string | null; deleted_at: string | null };

/** Where a thread with no message yet sorts: before every real one. */
export const NO_MESSAGE_YET = '1970-01-01T00:00:00.000Z';
const EXCERPT = 200;

const iso = (value: string) => new Date(Date.parse(value)).toISOString();
const excerpt = (body: string | null) => (body === null ? null : body.replace(/\s+/g, ' ').trim().slice(0, EXCERPT));

// ── Reading: only the caller's own sources ─────────────────────────────────────

/** The sources the caller connected and may still read, by id. */
export async function ownSources(ctx: OperationContext): Promise<Map<string, Source>> {
  const rows = ctx.sql.query<Source>('SELECT * FROM drive_message_sources WHERE owner = ? ORDER BY connected_at, id', [ctx.principal]);
  const readable = new Map<string, Source>();
  for (const row of rows) {
    if ((await ctx.check(DRIVE_PERM.readMessages, ref('message_source', row.id))).allowed) readable.set(row.id, row);
  }
  return readable;
}

/**
 * One of the caller's sources, or `not_found`: a source someone else connected is answered exactly
 * as one that does not exist, so its existence is not something a caller can learn.
 */
async function ownSource(ctx: OperationContext, sourceId: string): Promise<Source> {
  const row = ctx.sql.query<Source>('SELECT * FROM drive_message_sources WHERE id = ?', [sourceId])[0];
  if (!row || row.owner !== ctx.principal || !(await ctx.check(DRIVE_PERM.readMessages, ref('message_source', row.id))).allowed) {
    throw substratError('not_found', 'No such message source.');
  }
  return row;
}

/**
 * A thread `t` in channel `c` that is shown: not one whose repo another of the person's sources also
 * holds, when that other copy comes first. An active source comes before a disconnected one, a repo
 * still read before one that was lost, then the source connected first. The order does not depend on
 * what landed last, so a thread does not move between accounts with every sync.
 *
 * A thread that holds a message the other copy lacks, and does not know to be deleted, is shown too. Connected sources are brought
 * level ({@link catchUp}), so that is only a copy not level yet, or one kept after a disconnect; what
 * only it holds must not be hidden.
 */
export const VISIBLE = `NOT (c.kind = 'repo' AND EXISTS (
  SELECT 1 FROM drive_message_sources mine
    JOIN drive_message_sources other ON other.owner = mine.owner AND other.provider = mine.provider AND other.id <> mine.id
    JOIN drive_message_channels oc ON oc.source_id = other.id AND oc.external_id = c.external_id
    JOIN drive_message_threads ot ON ot.channel_id = oc.id AND ot.external_id = t.external_id
   WHERE mine.id = c.source_id AND other.erased_at IS NULL AND oc.state = 'active' AND ot.deleted_at IS NULL
     AND (c.state = 'revoked' OR (other.state = 'active') > (mine.state = 'active')
       OR ((other.state = 'active') = (mine.state = 'active') AND (other.connected_at, other.id) < (mine.connected_at, mine.id)))
     AND NOT EXISTS (SELECT 1 FROM drive_messages only_here WHERE only_here.thread_id = t.id AND only_here.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM drive_messages theirs WHERE theirs.source_id = other.id AND theirs.external_id = only_here.external_id AND theirs.deleted_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM drive_message_deletions gone WHERE gone.source_id = other.id AND gone.kind = 'message' AND gone.channel_external_id = '' AND gone.external_id = only_here.external_id))))`;

/** The person's mark on a thread (`relevance.ts` keeps them), by the source's own ids. */
const MARKED = `k.thread_key = (SELECT s.provider FROM drive_message_sources s WHERE s.id = c.source_id) || '|' || c.external_id || '|' || t.external_id`;
/** Put away by the person bound here, and nothing new written in it since. */
const AWAY = `EXISTS (SELECT 1 FROM drive_message_marks k WHERE k.owner = ? AND ${MARKED} AND k.away_at >= t.last_message_at)`;

function sourceView(ctx: OperationContext, source: Source) {
  const { owner: _owner, ...rest } = source;
  const count = (sql: string) => ctx.sql.query<{ n: number }>(sql, [source.id])[0]?.n ?? 0;
  const threads = 'FROM drive_message_threads t JOIN drive_message_channels c ON c.id = t.channel_id WHERE c.source_id = ? AND t.deleted_at IS NULL';
  return {
    ...rest,
    channels: count(`SELECT COUNT(*) AS n FROM drive_message_channels WHERE source_id = ? AND state = 'active'`),
    private_channels: count(`SELECT COUNT(*) AS n FROM drive_message_channels WHERE source_id = ? AND state = 'active' AND visibility <> 'public'`),
    threads: count(`SELECT COUNT(*) AS n ${threads} AND ${VISIBLE}`),
    shown_elsewhere: count(`SELECT COUNT(*) AS n ${threads} AND NOT (${VISIBLE})`),
    messages: count(`SELECT COALESCE(SUM((SELECT COUNT(*) FROM drive_messages m WHERE m.thread_id = t.id AND m.deleted_at IS NULL)), 0) AS n ${threads} AND ${VISIBLE}`),
  };
}

export type ThreadRow = {
  id: string; source_id: string; kind: string; title: string | null; url: string | null; state: string | null; last_message_at: string; image: string | null;
  channel_id: string; channel_name: string | null; channel_kind: string; visibility: string; audience: string; channel_state: string;
};
export const THREAD_SELECT = `SELECT t.id, c.source_id, t.kind, t.title, t.url, t.state, t.last_message_at, t.image,
       c.id AS channel_id, c.name AS channel_name, c.kind AS channel_kind, c.visibility, c.audience, c.state AS channel_state
  FROM drive_message_threads t JOIN drive_message_channels c ON c.id = t.channel_id`;

export function threadSummary(ctx: OperationContext, row: ThreadRow) {
  const counts = ctx.sql.query<{ n: number; others: number }>(
    'SELECT COUNT(*) AS n, COALESCE(SUM(from_receiver = 0), 0) AS others FROM drive_messages WHERE thread_id = ? AND deleted_at IS NULL', [row.id],
  )[0];
  const latest = ctx.sql.query<{ sender_name: string | null; body: string | null; sent_at: string }>(
    'SELECT sender_name, body, sent_at FROM drive_messages WHERE thread_id = ? AND deleted_at IS NULL ORDER BY sent_at DESC, id DESC LIMIT 1', [row.id],
  )[0];
  return {
    id: row.id, source_id: row.source_id, kind: row.kind, title: row.title, url: row.url, state: row.state, last_message_at: row.last_message_at, image: row.image,
    channel: { id: row.channel_id, name: row.channel_name, kind: row.channel_kind, visibility: row.visibility, audience: row.audience, state: row.channel_state },
    messages: counts?.n ?? 0,
    from_others: counts?.others ?? 0,
    latest: latest ? { sender_name: latest.sender_name, excerpt: excerpt(latest.body), sent_at: latest.sent_at } : null,
  };
}

/** One of the caller's threads and its source, or `not_found`, as for a source ({@link ownSource}). */
export async function ownThread(ctx: OperationContext, threadId: string): Promise<{ row: ThreadRow; source: Source }> {
  const row = ctx.sql.query<ThreadRow & { deleted_at: string | null }>(`${THREAD_SELECT.replace('t.last_message_at,', 't.last_message_at, t.deleted_at,')} WHERE t.id = ?`, [threadId])[0];
  const source = row ? ctx.sql.query<Source>('SELECT * FROM drive_message_sources WHERE id = ?', [row.source_id])[0] : undefined;
  if (!row || row.deleted_at || !source || source.owner !== ctx.principal || !(await ctx.check(DRIVE_PERM.readMessages, ref('message_thread', row.id))).allowed) {
    throw substratError('not_found', 'No such thread.');
  }
  return { row, source };
}

function boundary(after?: string): [string, string] | [] {
  if (after === undefined) return [];
  try {
    const pair: unknown = JSON.parse(after);
    if (Array.isArray(pair) && pair.length === 2 && pair.every((s) => typeof s === 'string')) return pair as [string, string];
  } catch { /* malformed cursor */ }
  throw substratError('validation_failed', 'Invalid page cursor');
}

// ── Landing ───────────────────────────────────────────────────────────────────

/** Erase what a message said, keeping that it was there. */
function tombstoneMessages(ctx: OperationContext, where: string, params: string[], at: string): number {
  return ctx.sql.exec(
    `UPDATE drive_messages SET body = NULL, sender_name = NULL, url = NULL, deleted_at = COALESCE(deleted_at, ?)
      WHERE deleted_at IS NULL AND ${where}`,
    [at, ...params] as string[],
  ).changes;
}

/**
 * Erase messages the source itself deleted, and remember them by id. Losing access blanks messages too,
 * so only a remembered one counts as deleted for another copy, or once access is given back.
 */
function deleteMessages(ctx: OperationContext, where: string, params: string[], at: string): number {
  ctx.sql.exec(
    `INSERT OR IGNORE INTO drive_message_deletions (source_id, kind, channel_external_id, external_id, deleted_at)
      SELECT source_id, 'message', '', external_id, ? FROM drive_messages WHERE deleted_at IS NULL AND ${where}`, [at, ...params]);
  return tombstoneMessages(ctx, where, params, at);
}

function channelOf(ctx: OperationContext, source: Source, externalId: string): Channel {
  const channel = ctx.sql.query<Channel>('SELECT id, source_id, external_id, state FROM drive_message_channels WHERE source_id = ? AND external_id = ?', [source.id, externalId])[0];
  if (!channel) throw substratError('validation_failed', 'A message change names a channel that has not landed.');
  return channel;
}

function threadOf(ctx: OperationContext, channel: Channel, externalId: string): Thread | undefined {
  return ctx.sql.query<Thread>('SELECT id, channel_id, external_id, last_message_at, deleted_at FROM drive_message_threads WHERE channel_id = ? AND external_id = ?', [channel.id, externalId])[0];
}

type Outcome = boolean | 'missing';

/**
 * Deletes that arrived before what they delete. A message is keyed on the source alone (its id is
 * unique there), a thread on its channel, as the tables are.
 */
function deletedEarly(ctx: OperationContext, source: Source, kind: 'message' | 'thread', externalId: string, channel = ''): boolean {
  return ctx.sql.query<{ n: number }>(
    'SELECT COUNT(*) AS n FROM drive_message_deletions WHERE source_id = ? AND kind = ? AND channel_external_id = ? AND external_id = ?',
    [source.id, kind, channel, externalId],
  )[0]!.n > 0;
}
function rememberDeleted(ctx: OperationContext, source: Source, kind: 'message' | 'thread', externalId: string, channel = ''): boolean {
  return ctx.sql.exec(
    'INSERT OR IGNORE INTO drive_message_deletions (source_id, kind, channel_external_id, external_id, deleted_at) VALUES (?, ?, ?, ?, ?)',
    [source.id, kind, channel, externalId, ctx.now()],
  ).changes > 0;
}

/** The person's other connected sources that read this repo now, the one shown first, first. */
function siblingsOf(ctx: OperationContext, source: Source, repoId: string): Source[] {
  return ctx.sql.query<Source>(
    `SELECT s.* FROM drive_message_sources s JOIN drive_message_channels c ON c.source_id = s.id
      WHERE c.external_id = ? AND c.kind = 'repo' AND c.state = 'active' AND s.state = 'active'
        AND s.owner = ? AND s.provider = ? AND s.id <> ? ORDER BY s.connected_at, s.id`,
    [repoId, source.owner, source.provider, source.id],
  );
}

/** Erase a thread the source deleted, keeping that it was there. */
function tombstoneThread(ctx: OperationContext, threadId: string, at: string): void {
  ctx.sql.exec('UPDATE drive_message_threads SET title = NULL, url = NULL, image = NULL, deleted_at = ? WHERE id = ?', [at, threadId]);
  tombstoneMessages(ctx, 'thread_id = ?', [threadId], at);
}

/**
 * Remembers the deletes that landed before deletes were remembered, where the rows prove them. Losing a
 * repo blanks every message it has at once, so a blank younger than a message still there is a delete.
 * Any other blank may be lost access, and is not taken for one.
 */
function rememberProvenDeletes(ctx: OperationContext, channelId: string): void {
  ctx.sql.exec(
    `INSERT OR IGNORE INTO drive_message_deletions (source_id, kind, channel_external_id, external_id, deleted_at)
      SELECT m.source_id, 'message', '', m.external_id, m.deleted_at FROM drive_messages m JOIN drive_message_threads t ON t.id = m.thread_id
       WHERE t.channel_id = ? AND m.deleted_at > (SELECT MIN(live.landed_at) FROM drive_messages live
         JOIN drive_message_threads lt ON lt.id = live.thread_id WHERE lt.channel_id = ? AND live.deleted_at IS NULL)`, [channelId, channelId]);
}

/**
 * Brings `to` level with what `from` holds of one repo: the threads and messages it lacks, the newer
 * text of those both hold, what losing the repo once blanked, and the deletes it has not seen. Nothing `to` alone holds is touched, and
 * what either saw deleted in the source stays deleted. Only what differs is written.
 *
 * `away` says `to` was not reading meanwhile, so a thread's title and state are `from`'s; a thread
 * carries no time of its own to tell the newer by.
 */
function handOver(ctx: OperationContext, from: Source, to: Source, repoId: string, away = false): void {
  const held = channelOf(ctx, from, repoId), target = channelOf(ctx, to, repoId);
  if (held.state !== 'active' || target.state !== 'active') return;
  const now = ctx.now();
  rememberProvenDeletes(ctx, held.id);
  rememberProvenDeletes(ctx, target.id);

  type Row = { external_id: string; kind: string; title: string | null; url: string | null; state: string | null; last_message_at: string; deleted_at: string | null; there: string | null };
  const threads = ctx.sql.query<Row>(
    `SELECT f.external_id, f.kind, f.title, f.url, f.state, f.last_message_at, f.deleted_at, o.id AS there
       FROM drive_message_threads f LEFT JOIN drive_message_threads o ON o.channel_id = ? AND o.external_id = f.external_id
      WHERE f.channel_id = ? AND o.deleted_at IS NULL AND CASE WHEN o.id IS NULL THEN f.deleted_at IS NULL
        ELSE f.deleted_at IS NOT NULL OR ((? = 1 OR (o.title IS NULL AND f.title IS NOT NULL)) AND (f.title IS NOT o.title OR f.url IS NOT o.url OR f.state IS NOT o.state)) END`,
    [target.id, held.id, away ? 1 : 0]);
  for (const t of threads) {
    if (t.there && t.deleted_at) tombstoneThread(ctx, t.there, now);
    else if (t.there) ctx.sql.exec('UPDATE drive_message_threads SET title = ?, url = ?, state = ? WHERE id = ?', [t.title, t.url, t.state, t.there]);
    else if (!deletedEarly(ctx, to, 'thread', t.external_id, repoId)) {
      const id = ulid();
      ctx.sql.exec(`INSERT INTO drive_message_threads (id, channel_id, external_id, kind, title, url, state, last_message_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [id, target.id, t.external_id, t.kind, t.title, t.url, t.state, t.last_message_at]);
      ctx.link(ref('message_thread', id), ref('message_channel', target.id));
    }
  }
  // Deletes by id, never by a blank row alone: a blank may be what losing the repo once left.
  for (const { id } of ctx.sql.query<{ id: string }>(
    `SELECT o.id FROM drive_message_threads o JOIN drive_message_deletions d ON d.source_id = ? AND d.kind = 'thread' AND d.channel_external_id = ? AND d.external_id = o.external_id
      WHERE o.channel_id = ? AND o.deleted_at IS NULL`, [from.id, repoId, target.id])) tombstoneThread(ctx, id, now);
  deleteMessages(ctx, `thread_id IN (SELECT id FROM drive_message_threads WHERE channel_id = ?)
    AND external_id IN (SELECT external_id FROM drive_message_deletions WHERE source_id = ? AND kind = 'message' AND channel_external_id = '')`, [target.id, from.id], now);

  const messages = ctx.sql.query<{ id: string; external_id: string; sent_at: string; thread_id: string; there: string | null }>(
    `SELECT m.id, m.external_id, m.sent_at, t.id AS thread_id, o.id AS there
       FROM drive_message_threads f
       JOIN drive_message_threads t ON t.channel_id = ? AND t.external_id = f.external_id AND t.deleted_at IS NULL
       JOIN drive_messages m ON m.thread_id = f.id AND m.deleted_at IS NULL
       LEFT JOIN drive_messages o ON o.source_id = ? AND o.external_id = m.external_id
      WHERE f.channel_id = ? AND f.deleted_at IS NULL
        AND (o.id IS NULL OR o.deleted_at IS NOT NULL OR m.source_updated_at > COALESCE(o.source_updated_at, ''))`,
    [target.id, to.id, held.id]);
  for (const m of messages) {
    if (deletedEarly(ctx, to, 'message', m.external_id)) continue;
    if (m.there) {
      // `landed_at` is when the text came to this copy: a blank filled again is new here.
      ctx.sql.exec(`UPDATE drive_messages SET (body, body_format, sender_name, url, source_updated_at, edited_at) =
        (SELECT body, body_format, sender_name, url, source_updated_at, edited_at FROM drive_messages WHERE id = ?),
        landed_at = CASE WHEN deleted_at IS NULL THEN landed_at ELSE ? END, deleted_at = NULL WHERE id = ?`, [m.id, now, m.there]);
    } else {
      const id = ulid();
      ctx.sql.exec(`INSERT INTO drive_messages (id, thread_id, source_id, external_id, kind, sender_ref, sender_name, from_receiver,
          body, body_format, url, sent_at, source_updated_at, edited_at, deleted_at, landed_at, landed_by)
        SELECT ?, ?, ?, external_id, kind, sender_ref, sender_name, COALESCE(sender_ref = ?, 0),
          body, body_format, url, sent_at, source_updated_at, edited_at, NULL, ?, landed_by FROM drive_messages WHERE id = ?`,
      [id, m.thread_id, to.id, to.receiver_ref, now, m.id]);
      ctx.link(ref('message', id), ref('message_thread', m.thread_id));
      ctx.sql.exec('UPDATE drive_message_threads SET last_message_at = ? WHERE id = ? AND last_message_at < ?', [m.sent_at, m.thread_id, m.sent_at]);
    }
  }
}

/**
 * A repo this source lost and reads again starts over: the blanks that losing it left are dropped, so
 * its conversations can land again. What was deleted in the source stays deleted: a thread keeps its
 * tombstone, a message is remembered by id.
 */
function startOver(ctx: OperationContext, source: Source, channelId: string, revokedAt: string): void {
  // Deletes are remembered as they land; those from before they were are the ones older than the loss.
  ctx.sql.exec(
    `INSERT OR IGNORE INTO drive_message_deletions (source_id, kind, channel_external_id, external_id, deleted_at)
      SELECT m.source_id, 'message', '', m.external_id, m.deleted_at FROM drive_messages m JOIN drive_message_threads t ON t.id = m.thread_id
       WHERE m.source_id = ? AND t.channel_id = ? AND m.deleted_at < ?`, [source.id, channelId, revokedAt]);
  ctx.sql.exec('DELETE FROM drive_messages WHERE thread_id IN (SELECT id FROM drive_message_threads WHERE channel_id = ? AND deleted_at IS NULL)', [channelId]);
  ctx.sql.exec('DELETE FROM drive_message_threads WHERE channel_id = ? AND deleted_at IS NULL', [channelId]);
}

/**
 * Brings a source level with the person's other connected ones that read this repo. Done whenever the
 * connector lists a repo, not only a new one: copies made before they were kept level differ.
 */
function catchUp(ctx: OperationContext, source: Source, repoId: string, away = false): void {
  for (const sibling of siblingsOf(ctx, source, repoId)) handOver(ctx, sibling, source, repoId, away);
}

/** Every repo `source` reads, handed to the sibling that goes on reading it. */
function handOverAll(ctx: OperationContext, source: Source): void {
  for (const repoId of activeRepos(ctx, source)) {
    const sibling = siblingsOf(ctx, source, repoId)[0];
    if (sibling) handOver(ctx, source, sibling, repoId);
  }
}
const activeRepos = (ctx: OperationContext, source: Source): string[] =>
  ctx.sql.query<{ external_id: string }>(`SELECT external_id FROM drive_message_channels WHERE source_id = ? AND kind = 'repo' AND state = 'active'`, [source.id]).map((c) => c.external_id);

/**
 * The repo a message is in, for a delete that names only the message: from whichever of the person's
 * copies holds it, and only a repo `source` reads itself.
 */
function repoOf(ctx: OperationContext, source: Source, messageId: string): string | undefined {
  return ctx.sql.query<{ external_id: string }>(
    `SELECT c.external_id FROM drive_message_sources s
       JOIN drive_messages m ON m.source_id = s.id AND m.external_id = ?
       JOIN drive_message_threads t ON t.id = m.thread_id
       JOIN drive_message_channels c ON c.id = t.channel_id AND c.kind = 'repo' AND c.state = 'active'
       JOIN drive_message_channels mine ON mine.source_id = ? AND mine.external_id = c.external_id AND mine.state = 'active'
      WHERE s.owner = ? AND s.provider = ? LIMIT 1`, [messageId, source.id, source.owner, source.provider])[0]?.external_id;
}

/**
 * What `source` landed about a repo, landed in the copies of the person's other sources that read it
 * too. A sibling that cannot take it (a thread it has not read yet) reads it itself in time.
 */
function landInSiblings(ctx: OperationContext, source: Source, change: MessageChange, siblings: (repoId: string) => Source[]): void {
  let repoId: string | undefined;
  if (change.change === 'message-deleted') repoId = repoOf(ctx, source, change.externalId);
  else if (change.change === 'thread' || change.change === 'thread-deleted' || change.change === 'message' || change.change === 'thread-snapshot') repoId = change.channel;
  if (repoId === undefined) return;
  for (const sibling of siblings(repoId)) {
    try { applyChange(ctx, sibling, change); } catch { /* Refused before anything was written: the sibling's own read settles it. */ }
  }
}

/** Applies one change; answers whether it wrote anything, or that it names a thread not landed yet. */
function applyChange(ctx: OperationContext, source: Source, change: MessageChange): Outcome {
  const now = ctx.now();
  switch (change.change) {
    case 'source': {
      // A connection keeps reaching one account. A token for another account is another connection.
      if (source.account_ref !== null && source.account_ref !== change.accountRef) {
        throw substratError('conflict', 'This connection now reaches a different account.');
      }
      if (source.account_ref === change.accountRef && source.account_label === change.accountLabel
        && source.receiver_ref === change.receiverRef && source.receiver_name === change.receiverName) return false;
      ctx.sql.exec('UPDATE drive_message_sources SET account_ref = ?, account_label = ?, receiver_ref = ?, receiver_name = ? WHERE id = ?',
        [change.accountRef, change.accountLabel, change.receiverRef, change.receiverName, source.id]);
      Object.assign(source, { account_ref: change.accountRef, account_label: change.accountLabel, receiver_ref: change.receiverRef, receiver_name: change.receiverName });
      return true;
    }
    case 'channel': {
      const held = ctx.sql.query<Channel & { name: string | null; url: string | null; kind: string; visibility: string; audience: string; updated_at: string }>(
        'SELECT * FROM drive_message_channels WHERE source_id = ? AND external_id = ?', [source.id, change.externalId],
      )[0];
      const url = change.url ?? null;
      if (!held) {
        const id = ulid();
        ctx.sql.exec(`INSERT INTO drive_message_channels (id, source_id, external_id, kind, name, url, visibility, audience, state, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`, [id, source.id, change.externalId, change.kind, change.name, url, change.visibility, change.audience, now]);
        ctx.link(ref('message_channel', id), ref('message_source', source.id));
        if (change.kind === 'repo') catchUp(ctx, source, change.externalId);
        return true;
      }
      if (held.kind !== change.kind) throw substratError('conflict', 'A channel changed kind.');
      if (held.name === change.name && held.url === url && held.visibility === change.visibility && held.audience === change.audience && held.state === 'active') {
        if (held.kind === 'repo') catchUp(ctx, source, change.externalId);
        return false;
      }
      // A channel the source let this connection read again comes back. A repo starts over, with what
      // another of the person's connections holds of it; elsewhere, what was erased stays erased.
      const regained = held.kind === 'repo' && held.state === 'revoked';
      if (regained) startOver(ctx, source, held.id, held.updated_at);
      ctx.sql.exec(`UPDATE drive_message_channels SET name = ?, url = ?, visibility = ?, audience = ?, state = 'active', updated_at = ? WHERE id = ?`,
        [change.name, url, change.visibility, change.audience, now, held.id]);
      if (held.kind === 'repo') catchUp(ctx, source, change.externalId);
      return true;
    }
    case 'channel-revoked': {
      const held = ctx.sql.query<Channel>('SELECT id, source_id, external_id, state FROM drive_message_channels WHERE source_id = ? AND external_id = ?', [source.id, change.externalId])[0];
      if (!held || held.state === 'revoked') return false;
      // Another of the person's connections may still read this repo: it keeps the conversations.
      const sibling = siblingsOf(ctx, source, change.externalId)[0];
      if (sibling) handOver(ctx, source, sibling, change.externalId);
      ctx.sql.exec(`UPDATE drive_message_channels SET state = 'revoked', url = NULL, updated_at = ? WHERE id = ?`, [now, held.id]);
      ctx.sql.exec('UPDATE drive_message_threads SET title = NULL, url = NULL, image = NULL WHERE channel_id = ?', [held.id]);
      tombstoneMessages(ctx, 'thread_id IN (SELECT id FROM drive_message_threads WHERE channel_id = ?)', [held.id], now);
      return true;
    }
    case 'thread': {
      const channel = channelOf(ctx, source, change.channel);
      if (channel.state === 'revoked') return false;
      const held = threadOf(ctx, channel, change.externalId);
      const title = change.title ?? null, url = change.url ?? null, state = change.state ?? null, image = change.image ?? null;
      // Deleted in the source before it landed here: it does not land late.
      if (!held && deletedEarly(ctx, source, 'thread', change.externalId, change.channel)) return false;
      if (!held) {
        const id = ulid();
        ctx.sql.exec(`INSERT INTO drive_message_threads (id, channel_id, external_id, kind, title, url, state, image, last_message_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, channel.id, change.externalId, change.kind, title, url, state, image, NO_MESSAGE_YET]);
        ctx.link(ref('message_thread', id), ref('message_channel', channel.id));
        return true;
      }
      // Deleted in the source is final: a late change does not bring the text back.
      if (held.deleted_at) return false;
      const row = ctx.sql.query<{ kind: string; title: string | null; url: string | null; state: string | null; image: string | null }>('SELECT kind, title, url, state, image FROM drive_message_threads WHERE id = ?', [held.id])[0]!;
      if (row.kind !== change.kind) throw substratError('conflict', 'A thread changed kind.');
      if (row.title === title && row.url === url && row.state === state && row.image === image) return false;
      ctx.sql.exec('UPDATE drive_message_threads SET title = ?, url = ?, state = ?, image = ? WHERE id = ?', [title, url, state, image, held.id]);
      return true;
    }
    case 'thread-deleted': {
      const channel = channelOf(ctx, source, change.channel);
      const held = threadOf(ctx, channel, change.externalId);
      if (!held) return rememberDeleted(ctx, source, 'thread', change.externalId, change.channel);
      if (held.deleted_at) return false;
      tombstoneThread(ctx, held.id, now);
      return true;
    }
    case 'message': {
      const channel = channelOf(ctx, source, change.channel);
      if (channel.state === 'revoked') return false;
      const thread = threadOf(ctx, channel, change.thread);
      if (!thread) return deletedEarly(ctx, source, 'thread', change.thread, change.channel) ? false : 'missing';
      if (thread.deleted_at) return false;
      const held = ctx.sql.query<Message>('SELECT id, thread_id, source_updated_at, deleted_at FROM drive_messages WHERE source_id = ? AND external_id = ?', [source.id, change.externalId])[0];
      if (!held && deletedEarly(ctx, source, 'message', change.externalId)) return false;
      const sentAt = iso(change.sentAt);
      const updatedAt = change.sourceUpdatedAt ? iso(change.sourceUpdatedAt) : null;
      const fromReceiver = change.fromReceiver ?? (!!change.senderRef && change.senderRef === source.receiver_ref);
      if (!held) {
        const id = ulid();
        ctx.sql.exec(`INSERT INTO drive_messages (id, thread_id, source_id, external_id, kind, sender_ref, sender_name, from_receiver,
            body, body_format, url, sent_at, source_updated_at, edited_at, deleted_at, landed_at, landed_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
        [id, thread.id, source.id, change.externalId, change.kind, change.senderRef ?? null, change.senderName ?? null, fromReceiver ? 1 : 0,
          change.body, change.bodyFormat, change.url ?? null, sentAt, updatedAt, now, ctx.principal]);
        ctx.link(ref('message', id), ref('message_thread', thread.id));
        if (sentAt > thread.last_message_at) ctx.sql.exec('UPDATE drive_message_threads SET last_message_at = ? WHERE id = ?', [sentAt, thread.id]);
        return true;
      }
      if (held.thread_id !== thread.id) throw substratError('conflict', 'A message moved to another thread.');
      if (held.deleted_at) return false;
      // Only a newer edit replaces the text: a redelivery, or a page read out of order, changes nothing.
      if (!updatedAt || (held.source_updated_at !== null && updatedAt <= held.source_updated_at)) return false;
      // Newer but saying the same: the source touched something else (a GitHub issue's time moves with
      // every comment). Remembered, so it is not compared again, and not shown as an edit.
      const said = ctx.sql.query<{ body: string | null; sender_name: string | null; url: string | null }>('SELECT body, sender_name, url FROM drive_messages WHERE id = ?', [held.id])[0]!;
      if (said.body === change.body && said.sender_name === (change.senderName ?? null) && said.url === (change.url ?? null)) {
        ctx.sql.exec('UPDATE drive_messages SET source_updated_at = ? WHERE id = ?', [updatedAt, held.id]);
        return false;
      }
      ctx.sql.exec(`UPDATE drive_messages SET body = ?, body_format = ?, sender_name = ?, url = ?, source_updated_at = ?, edited_at = ? WHERE id = ?`,
        [change.body, change.bodyFormat, change.senderName ?? null, change.url ?? null, updatedAt, updatedAt, held.id]);
      return true;
    }
    case 'message-deleted': {
      const held = ctx.sql.query<Message>('SELECT id, thread_id, source_updated_at, deleted_at FROM drive_messages WHERE source_id = ? AND external_id = ?', [source.id, change.externalId])[0];
      if (!held) return rememberDeleted(ctx, source, 'message', change.externalId);
      if (held.deleted_at) return false;
      deleteMessages(ctx, 'id = ?', [held.id], now);
      return true;
    }
    case 'thread-snapshot': {
      const channel = channelOf(ctx, source, change.channel);
      if (channel.state === 'revoked') return false;
      const thread = threadOf(ctx, channel, change.thread);
      if (!thread) return deletedEarly(ctx, source, 'thread', change.thread, change.channel) ? false : 'missing';
      if (thread.deleted_at) return false;
      return deleteMessages(ctx,
        'thread_id = ? AND kind IN (SELECT value FROM json_each(?)) AND external_id NOT IN (SELECT value FROM json_each(?))',
        [thread.id, JSON.stringify(change.kinds), JSON.stringify(change.present)], now) > 0;
    }
  }
}

export const messageHandlers = {
  'drive/land-message-changes': async (ctx, input) => {
    assertAllowed(await ctx.check(DRIVE_PERM.landMessages));
    const { connectionId, changes } = landMessageChangesInput.parse(input);
    const source = ctx.sql.query<Source>('SELECT * FROM drive_message_sources WHERE connection_id = ?', [connectionId])[0];
    // Only into a source its owner added: a connection cannot start one of its own accord.
    if (!source) throw substratError('conflict', 'No one has added this connection as a message source here.');
    if (source.state !== 'active') throw substratError('conflict', 'This message source is disconnected.');
    let applied = 0, ignored = 0;
    const missing = new Map<string, { channel: string; thread: string }>();
    // Asked once a repo: a batch changes which repos its own source reads, never a sibling's.
    const known = new Map<string, Source[]>();
    const siblings = (repoId: string) => {
      let found = known.get(repoId);
      if (!found) known.set(repoId, found = channelOf(ctx, source, repoId).state === 'active' ? siblingsOf(ctx, source, repoId) : []);
      return found;
    };
    for (const change of changes) {
      const outcome = applyChange(ctx, source, change);
      if (change.change === 'channel' || change.change === 'channel-revoked') known.delete(change.externalId);
      landInSiblings(ctx, source, change, siblings);
      if (outcome === 'missing' && (change.change === 'message' || change.change === 'thread-snapshot')) {
        missing.set(JSON.stringify([change.channel, change.thread]), { channel: change.channel, thread: change.thread });
      } else if (outcome) applied++;
      else ignored++;
    }
    if (applied) ctx.sql.exec('UPDATE drive_message_sources SET last_landed_at = ? WHERE id = ?', [ctx.now(), source.id]);
    return { applied, ignored, missing: [...missing.values()] };
  },

  'drive/add-message-source': async (ctx, input) => {
    assertAllowed(await ctx.check(DRIVE_PERM.readMessages));
    const held = ctx.sql.query<Source>('SELECT * FROM drive_message_sources WHERE connection_id = ?', [input.connectionId])[0];
    if (held) {
      // Someone else's connection is not the caller's to add, and is answered as a conflict that names no one.
      if (held.owner !== ctx.principal) throw substratError('conflict', 'This connection is already a message source.');
      if (held.provider !== input.provider) throw substratError('conflict', 'This connection is a different kind of source.');
      if (held.state === 'active') return sourceView(ctx, held);
      if (held.erased_at) {
        // The platform keys a connection on its account, so connecting an erased account again comes
        // back with the same connection. It starts over: what was erased is dropped, never revived.
        ctx.sql.exec('DELETE FROM drive_messages WHERE source_id = ?', [held.id]);
        ctx.sql.exec('DELETE FROM drive_message_threads WHERE channel_id IN (SELECT id FROM drive_message_channels WHERE source_id = ?)', [held.id]);
        ctx.sql.exec('DELETE FROM drive_message_channels WHERE source_id = ?', [held.id]);
        ctx.sql.exec('DELETE FROM drive_message_deletions WHERE source_id = ?', [held.id]);
        const fresh: Source = {
          ...held, account_ref: null, account_label: null, receiver_ref: null, receiver_name: null, state: 'active',
          backfill_from: input.backfillFrom ? iso(input.backfillFrom) : null,
          connected_at: ctx.now(), disconnected_at: null, erased_at: null, last_landed_at: null,
        };
        ctx.sql.exec(`UPDATE drive_message_sources SET account_ref = NULL, account_label = NULL, receiver_ref = NULL, receiver_name = NULL,
          state = 'active', backfill_from = ?, connected_at = ?, disconnected_at = NULL, erased_at = NULL, last_landed_at = NULL WHERE id = ?`,
        [fresh.backfill_from, fresh.connected_at, held.id]);
        return sourceView(ctx, fresh);
      }
      ctx.sql.exec(`UPDATE drive_message_sources SET state = 'active', disconnected_at = NULL WHERE id = ?`, [held.id]);
      // While it was away, another connection may have read the same repos: it catches up from there.
      for (const repoId of activeRepos(ctx, held)) catchUp(ctx, held, repoId, true);
      return sourceView(ctx, { ...held, state: 'active', disconnected_at: null });
    }
    const id = ulid();
    const source: Source = {
      id, connection_id: input.connectionId, provider: input.provider, account_ref: null, account_label: null,
      receiver_ref: null, receiver_name: null, owner: ctx.principal, state: 'active',
      backfill_from: input.backfillFrom ? iso(input.backfillFrom) : null,
      connected_at: ctx.now(), disconnected_at: null, erased_at: null, last_landed_at: null,
    };
    ctx.sql.exec(`INSERT INTO drive_message_sources (id, connection_id, provider, owner, state, backfill_from, connected_at)
      VALUES (?, ?, ?, ?, 'active', ?, ?)`, [id, source.connection_id, source.provider, source.owner, source.backfill_from, source.connected_at]);
    return sourceView(ctx, source);
  },

  'drive/remove-message-source': async (ctx, input) => {
    const source = await ownSource(ctx, input.sourceId);
    const now = ctx.now();
    if (source.state === 'active') {
      letGo(ctx, source.connection_id);
      // What another of the person's connections still covers stays readable through that one.
      handOverAll(ctx, source);
      ctx.sql.exec(`UPDATE drive_message_sources SET state = 'disconnected', disconnected_at = ? WHERE id = ?`, [now, source.id]);
      Object.assign(source, { state: 'disconnected', disconnected_at: now });
    }
    if (!input.keep && !source.erased_at) {
      tombstoneMessages(ctx, 'source_id = ?', [source.id], now);
      ctx.sql.exec('UPDATE drive_message_threads SET title = NULL, url = NULL, image = NULL WHERE channel_id IN (SELECT id FROM drive_message_channels WHERE source_id = ?)', [source.id]);
      ctx.sql.exec('UPDATE drive_message_channels SET name = NULL, url = NULL, updated_at = ? WHERE source_id = ?', [now, source.id]);
      // The account's name and the person's name there go too; the ids stay, so a reconnect can be matched.
      ctx.sql.exec('UPDATE drive_message_sources SET erased_at = ?, account_label = NULL, receiver_name = NULL WHERE id = ?', [now, source.id]);
      Object.assign(source, { erased_at: now, account_label: null, receiver_name: null });
    }
    return sourceView(ctx, source);
  },

  'drive/message-sources': async (ctx) => {
    assertAllowed(await ctx.check(DRIVE_PERM.readMessages));
    return { sources: [...(await ownSources(ctx)).values()].map((s) => sourceView(ctx, s)) };
  },

  'drive/list-message-threads': async (ctx, { sourceId, provider, away, after, limit = 50 }) => {
    assertAllowed(await ctx.check(DRIVE_PERM.readMessages));
    const ids = (sourceId ? [await ownSource(ctx, sourceId)] : [...(await ownSources(ctx)).values()]).filter((s) => !provider || s.provider === provider).map((s) => s.id);
    if (!ids.length) return { entries: [], next: null };
    const cursor = boundary(after);
    const rows = ctx.sql.query<ThreadRow & { vote: 'up' | 'down' | null }>(
      `${THREAD_SELECT.replace('SELECT ', `SELECT (SELECT k.vote FROM drive_message_marks k WHERE k.owner = ? AND ${MARKED}) AS vote, `)}
        WHERE c.source_id IN (SELECT value FROM json_each(?)) AND t.deleted_at IS NULL AND ${VISIBLE}
          ${away === undefined ? '' : `AND ${away ? '' : 'NOT '}${AWAY}`}
          ${cursor.length ? 'AND (t.last_message_at, t.id) < (?, ?)' : ''}
        ORDER BY t.last_message_at DESC, t.id DESC LIMIT ?`,
      [ctx.principal, JSON.stringify(ids), ...(away === undefined ? [] : [ctx.principal]), ...cursor, limit + 1],
    );
    const entries = rows.slice(0, limit).map((row) => ({ ...threadSummary(ctx, row), vote: row.vote }));
    const last = entries.at(-1);
    return { entries, next: last && rows.length > limit ? JSON.stringify([last.last_message_at, last.id]) : null };
  },

  'drive/get-message-thread': async (ctx, { threadId }) => {
    const { row } = await ownThread(ctx, threadId);
    const messages = ctx.sql.query<{ landed_by: string } & Record<string, unknown>>(
      'SELECT * FROM drive_messages WHERE thread_id = ? ORDER BY sent_at, id', [row.id],
    ).map(({ landed_by: _by, ...m }) => m);
    const { latest: _latest, ...summary } = threadSummary(ctx, row);
    const mark = ctx.sql.query<{ vote: 'up' | 'down' | null; away: number }>(
      `SELECT (SELECT k.vote FROM drive_message_marks k WHERE k.owner = ? AND ${MARKED}) AS vote, ${AWAY} AS away
        FROM drive_message_threads t JOIN drive_message_channels c ON c.id = t.channel_id WHERE t.id = ?`, [ctx.principal, ctx.principal, row.id])[0];
    return { ...summary, vote: mark?.vote ?? null, away: !!mark?.away, messages_in_order: messages as HandlerOutput<Ops['drive/get-message-thread']>['messages_in_order'] };
  },

  'drive/search-messages': async (ctx, { term, limit = 20 }) => {
    assertAllowed(await ctx.check(DRIVE_PERM.readMessages));
    const sources = await ownSources(ctx);
    if (!sources.size) return { hits: [] };
    // Over-fetch, since hits from sources the caller did not connect are dropped below.
    const reach = Math.min(limit * 3, 100);
    const byBody = ctx.search('message', term, { limit: reach });
    const byTitle = ctx.search('message_thread', term, { limit: reach });
    type Hit = { message_id: string; thread_id: string; source_id: string; thread_title: string | null; sender_name: string | null; sent_at: string; body: string | null; url: string | null };
    const select = `SELECT m.id AS message_id, m.thread_id, m.source_id, t.title AS thread_title, m.sender_name, m.sent_at, m.body, m.url
      FROM drive_messages m JOIN drive_message_threads t ON t.id = m.thread_id JOIN drive_message_channels c ON c.id = t.channel_id
      WHERE m.deleted_at IS NULL AND t.deleted_at IS NULL AND ${VISIBLE} AND m.source_id IN (SELECT value FROM json_each(?))`;
    const owned = JSON.stringify([...sources.keys()]);
    const found = new Map<string, Hit>();
    for (const row of ctx.sql.query<Hit>(`${select} AND m.id IN (SELECT value FROM json_each(?))`, [owned, JSON.stringify(byBody.map((h) => h.id))])) found.set(row.message_id, row);
    // A thread found by its title answers with its first message.
    for (const row of ctx.sql.query<Hit>(
      `${select} AND m.thread_id IN (SELECT value FROM json_each(?))
         AND m.id = (SELECT id FROM drive_messages WHERE thread_id = m.thread_id AND deleted_at IS NULL ORDER BY sent_at, id LIMIT 1)`,
      [owned, JSON.stringify(byTitle.map((h) => h.id))],
    )) if (!found.has(row.message_id)) found.set(row.message_id, row);
    const rank = new Map<string, number>([...byTitle.map((h) => [h.id, h.rank] as const), ...byBody.map((h) => [h.id, h.rank] as const)]);
    const order = (hit: Hit) => Math.min(rank.get(hit.message_id) ?? Infinity, rank.get(hit.thread_id) ?? Infinity);
    const hits = [...found.values()].sort((a, b) => order(a) - order(b)).slice(0, limit)
      .map(({ body, ...hit }) => ({ ...hit, excerpt: excerpt(body) }));
    return { hits };
  },
} satisfies {
  [K in 'drive/land-message-changes' | 'drive/add-message-source' | 'drive/remove-message-source' | 'drive/message-sources'
    | 'drive/list-message-threads' | 'drive/get-message-thread' | 'drive/search-messages']: OperationHandler<HandlerInput<Ops[K]>, HandlerOutput<Ops[K]>>;
};
