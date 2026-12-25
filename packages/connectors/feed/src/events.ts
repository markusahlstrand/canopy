/**
 * The source-neutral message event: what a message connector reports about its source, with no
 * word of where it lands. It is declared here, in the connector, so the package depends on the
 * Substrat connector contract and nothing of Canopy's (`communication-sources.md` §10).
 *
 * Canopy's message store validates the same shape (`@canopy/scope-drive` `messageChange`), and a
 * compile-time test in drive-vertical keeps the two in step until this becomes a Substrat-level
 * schema. The GitHub and Slack connectors declare the identical type.
 *
 * Every event is keyed on the source's own ids, so one reported twice changes nothing the second
 * time. A batch is ordered: a channel before its threads, a thread before its messages.
 */
export type ChannelKind = 'repo' | 'channel' | 'group' | 'dm';
export type ChannelVisibility = 'public' | 'private' | 'direct';
/** The source's own word for who may read a channel. Shown, never used to grant anything. */
export type ChannelAudience =
  | 'public-repo' | 'private-repo' | 'internal-repo'
  | 'public-channel' | 'private-channel' | 'shared-channel' | 'mpim' | 'im';
export type ThreadKind = 'issue' | 'pull_request' | 'discussion' | 'thread';
export type MessageKind = 'description' | 'comment' | 'review' | 'review_comment' | 'message' | 'reply';
export type BodyFormat = 'markdown' | 'slack' | 'text';

export type MessageEvent =
  /** Who the connection is in the source: the account, and the person's own identity there. */
  | { change: 'source'; accountRef: string; accountLabel: string; receiverRef: string; receiverName: string }
  | { change: 'channel'; externalId: string; kind: ChannelKind; name: string; url?: string | null; visibility: ChannelVisibility; audience: ChannelAudience }
  /** The connection can no longer read the channel in the source: what came from it goes too. */
  | { change: 'channel-revoked'; externalId: string }
  | { change: 'thread'; channel: string; externalId: string; kind: ThreadKind; title?: string | null; url?: string | null; state?: 'open' | 'closed' | 'merged' | null; /** A picture of it, where the source has one. */ image?: string | null }
  | { change: 'thread-deleted'; channel: string; externalId: string }
  | {
    change: 'message'; channel: string; thread: string; externalId: string; kind: MessageKind;
    senderRef?: string | null; senderName?: string | null; fromReceiver?: boolean;
    body: string; bodyFormat: BodyFormat; url?: string | null;
    sentAt: string;
    /** The source's own edit time; an event older than (or as old as) what landed is ignored. */
    sourceUpdatedAt?: string | null;
  }
  | { change: 'message-deleted'; externalId: string }
  /** Every message of these kinds the thread holds now; one reported before and missing here was deleted. */
  | { change: 'thread-snapshot'; channel: string; thread: string; kinds: MessageKind[]; present: string[] };
