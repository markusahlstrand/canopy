/**
 * Conversations a person copies into Canopy from GitHub and Slack, and articles from feeds they follow,
 * one store for all of them. The design is `documentation/planning/communication-sources.md`.
 *
 *   message_source → message_channel → message_thread → message
 *
 * Four kernel entities joined by declared parent edges, so a permission checked on a source reaches
 * everything under it and nothing else. A source belongs to the person who connected it (`owner`),
 * and only that person reads it: the read key is held by the `owner` role alone, and every read
 * also compares the caller with the source's owner. `visibility` and `audience` record what the
 * source says about who may read a channel. They are shown, never used to grant anything.
 */
import { z } from '@substrat-run/contracts';

const id = z.string().min(1).max(200);
const text = (max: number) => z.string().max(max);
/** An instant from the source, normalised to ISO when it parses. */
const instant = z.string().min(1).max(40).refine((s) => !Number.isNaN(Date.parse(s)), 'Expected a date and time');

export const MESSAGE_PROVIDERS = ['canopy.github', 'canopy.slack', 'canopy.feed'] as const;
export const messageProvider = z.enum(MESSAGE_PROVIDERS);
export const channelKind = z.enum(['repo', 'channel', 'group', 'dm']);
export const channelVisibility = z.enum(['public', 'private', 'direct']);
/** The source's own word for who may read a channel. */
export const channelAudience = z.enum([
  'public-repo', 'private-repo', 'internal-repo',
  'public-channel', 'private-channel', 'shared-channel', 'mpim', 'im',
]);
export const threadKind = z.enum(['issue', 'pull_request', 'discussion', 'thread']);
export const messageKind = z.enum(['description', 'comment', 'review', 'review_comment', 'message', 'reply']);
export const bodyFormat = z.enum(['markdown', 'slack', 'text']);

/** Bounds on what one source item may carry, so one oversized comment cannot fill a scope. */
export const MESSAGE_BODY_MAX = 65_536;
export const MESSAGE_CHANGES_MAX = 100;

// ── Entities ──────────────────────────────────────────────────────────────────

export const messageSourceFields = z.object({
  id: z.string(), connection_id: z.string(), provider: z.string(),
  account_ref: z.string().nullable(), account_label: z.string().nullable(),
  receiver_ref: z.string().nullable(), receiver_name: z.string().nullable(),
  owner: z.string(), state: z.string(), backfill_from: z.string().nullable(),
  connected_at: z.string(), disconnected_at: z.string().nullable(), erased_at: z.string().nullable(),
  last_landed_at: z.string().nullable(),
});
export const messageChannelFields = z.object({
  id: z.string(), source_id: z.string(), external_id: z.string(), kind: z.string(),
  name: z.string().nullable(), url: z.string().nullable(),
  visibility: z.string(), audience: z.string(), state: z.string(), updated_at: z.string(),
});
export const messageThreadFields = z.object({
  id: z.string(), channel_id: z.string(), external_id: z.string(), kind: z.string(),
  title: z.string().nullable(), url: z.string().nullable(), state: z.string().nullable(),
  last_message_at: z.string(), deleted_at: z.string().nullable(),
  /** The address of a picture of it at its source. Never copied. */
  image: z.string().nullable(),
});
export const messageFields = z.object({
  id: z.string(), thread_id: z.string(), source_id: z.string(), external_id: z.string(), kind: z.string(),
  sender_ref: z.string().nullable(), sender_name: z.string().nullable(), from_receiver: z.number().int(),
  body: z.string().nullable(), body_format: z.string(), url: z.string().nullable(),
  sent_at: z.string(), source_updated_at: z.string().nullable(), edited_at: z.string().nullable(),
  deleted_at: z.string().nullable(), landed_at: z.string(), landed_by: z.string(),
});

// ── Landing ───────────────────────────────────────────────────────────────────

/**
 * One thing a connector saw in its source. A batch lands in one transaction, in order, so a
 * connector sends a channel before its threads and a thread before its messages. Every change is
 * keyed on the source's own ids, so a change landed twice changes nothing the second time.
 */
export const messageChange = z.discriminatedUnion('change', [
  /** Who the connection is, in the source: the account and the person's own identity there. */
  z.object({
    change: z.literal('source'),
    accountRef: id, accountLabel: text(200),
    receiverRef: id, receiverName: text(200),
  }),
  z.object({
    change: z.literal('channel'), externalId: id, kind: channelKind,
    name: text(200), url: z.string().url().max(2000).nullable().optional(),
    visibility: channelVisibility, audience: channelAudience,
  }),
  /** The source no longer lets this connection read the channel: what was copied from it goes too. */
  z.object({ change: z.literal('channel-revoked'), externalId: id }),
  z.object({
    change: z.literal('thread'), channel: id, externalId: id, kind: threadKind,
    title: text(500).nullable().optional(), url: z.string().url().max(2000).nullable().optional(),
    state: z.enum(['open', 'closed', 'merged']).nullable().optional(),
    image: z.string().url().max(2000).startsWith('https://').nullable().optional(),
  }),
  z.object({ change: z.literal('thread-deleted'), channel: id, externalId: id }),
  z.object({
    change: z.literal('message'), channel: id, thread: id, externalId: id, kind: messageKind,
    senderRef: id.nullable().optional(), senderName: text(200).nullable().optional(),
    fromReceiver: z.boolean().optional(),
    body: text(MESSAGE_BODY_MAX), bodyFormat: bodyFormat,
    url: z.string().url().max(2000).nullable().optional(),
    sentAt: instant,
    /** The source's own edit time. A change older than (or as old as) what landed is ignored. */
    sourceUpdatedAt: instant.nullable().optional(),
  }),
  z.object({ change: z.literal('message-deleted'), externalId: id }),
  /**
   * Every message of these kinds the thread holds in the source now. One that landed before and is
   * not in `present` was deleted there. For a source whose lists do not report deletions (GitHub).
   */
  z.object({
    change: z.literal('thread-snapshot'), channel: id, thread: id,
    kinds: z.array(messageKind).min(1), present: z.array(id).max(5000),
  }),
]);
export type MessageChange = z.infer<typeof messageChange>;

export const landMessageChangesInput = z.object({
  connectionId: id,
  changes: z.array(messageChange).min(1).max(MESSAGE_CHANGES_MAX),
});
export const landMessageChangesOutput = z.object({
  /** Changes that wrote something; a repeat or an older edit writes nothing. */
  applied: z.number().int(),
  ignored: z.number().int(),
  /**
   * Threads a message or snapshot named that have not landed. Those changes are skipped, not
   * refused, so the connector can land the thread and send them again; the rest of the batch lands.
   */
  missing: z.array(z.object({ channel: z.string(), thread: z.string() })),
});

// ── The person's side ─────────────────────────────────────────────────────────

export const addMessageSourceInput = z.object({
  connectionId: id, provider: messageProvider,
  /** How far back the first pass reads. */
  backfillFrom: instant.nullable().optional(),
});
export const removeMessageSourceInput = z.object({
  sourceId: id,
  /** Keep what was copied, read-only and marked disconnected. Without it, it is erased. */
  keep: z.boolean().optional(),
});

/** A source as its owner sees it. */
export const messageSourceView = messageSourceFields.omit({ owner: true }).extend({
  /** Channels it reads now, and how many of them are not public. */
  channels: z.number().int(), private_channels: z.number().int(),
  /** Threads and messages shown under this source. */
  threads: z.number().int(), messages: z.number().int(),
  /** Threads it holds that another of the person's sources shows, because both read that repo. */
  shown_elsewhere: z.number().int(),
});

export const listMessageThreadsInput = z.object({
  sourceId: id.optional(),
  /** Every source of one kind, together: all the feeds. */
  provider: messageProvider.optional(),
  /** Only those the person put away (`put-away-message-thread`), or only the rest. Left out: both. */
  away: z.boolean().optional(),
  after: z.string().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export const messageThreadSummary = z.object({
  id: z.string(), source_id: z.string(), kind: z.string(), title: z.string().nullable(),
  url: z.string().nullable(), state: z.string().nullable(), last_message_at: z.string(), image: z.string().nullable(),
  channel: z.object({
    id: z.string(), name: z.string().nullable(), kind: z.string(),
    visibility: z.string(), audience: z.string(), state: z.string(),
  }),
  messages: z.number().int(),
  /** Messages in it the person did not write themselves. */
  from_others: z.number().int(),
  latest: z.object({ sender_name: z.string().nullable(), excerpt: z.string().nullable(), sent_at: z.string() }).nullable(),
});
export const messageThreadPage = z.object({ entries: z.array(messageThreadSummary.extend({ vote: z.enum(['up', 'down']).nullable() })), next: z.string().nullable() });

export const getMessageThreadInput = z.object({ threadId: id });
export const messageView = messageFields.omit({ landed_by: true });
export const messageThreadView = messageThreadSummary.omit({ latest: true }).extend({
  /** Put away, and nothing new is written in it since. */
  away: z.boolean(),
  vote: z.enum(['up', 'down']).nullable(),
  messages_in_order: z.array(messageView),
});

export const MESSAGE_TERM_MAX = 200;
export const searchMessagesInput = z.object({
  term: z.string().trim().min(2).max(MESSAGE_TERM_MAX),
  limit: z.number().int().min(1).max(50).optional(),
});
export const messageSearchHit = z.object({
  message_id: z.string(), thread_id: z.string(), source_id: z.string(), thread_title: z.string().nullable(),
  sender_name: z.string().nullable(), sent_at: z.string(), excerpt: z.string().nullable(), url: z.string().nullable(),
});
