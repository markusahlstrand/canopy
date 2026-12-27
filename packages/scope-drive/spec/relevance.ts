/**
 * What of a person's conversations is worth their time (`src/relevance.ts`, design in
 * `documentation/planning/relevance.md`). Two answers, kept apart on purpose:
 *
 *   needs   somebody waits for the person: a direct message, a mention, an answer to what they wrote.
 *           Decided by rules. No weight and no thumbs down reaches it.
 *   worth   the best of the rest, by what the person asked to see more or less of.
 *
 * Whatever is in neither is `held`, with the reason, so nothing goes missing unseen.
 */
import { z } from '@substrat-run/contracts';
import { messageProvider, messageThreadSummary } from './messages.js';

/** What a weight is about: a repo, channel or feed, or a person. Keyed on the source's own ids. */
export const relevanceTarget = z.enum(['channel', 'sender']);
export const RELEVANCE_WEIGHT_MAX = 3;
/** From never (-3) through as it comes (0) to always first (3). */
export const relevanceWeight = z.number().int().min(-RELEVANCE_WEIGHT_MAX).max(RELEVANCE_WEIGHT_MAX);

export const relevanceWhy = z.enum([
  // needs
  'direct', 'mention', 'answered',
  // worth
  'more-channel', 'more-sender', 'recent',
  // held
  'less-channel', 'less-sender', 'automatic', 'outranked',
]);

export const relevantThread = messageThreadSummary.extend({
  why: relevanceWhy,
  /** Whom or what `why` names: the channel, or the person who wrote. */
  about: z.string().nullable(),
  vote: z.enum(['up', 'down']).nullable(),
});

export const relevantThreadsInput = z.object({
  /** Only what came from one kind of source: the articles of feeds. */
  provider: messageProvider.optional(),
  /** The `next` of the page before. What needs the person and what was held back are on the first page only. */
  after: z.string().max(8000).optional(),
  /** How many are worth knowing, at most. What needs the person is never cut to fit. */
  limit: z.number().int().min(1).max(20).optional(),
  /** How many of the held-back ones to answer with. They are always counted. */
  held: z.number().int().min(0).max(100).optional(),
});
export const relevantThreadsOutput = z.object({
  needs: z.array(relevantThread),
  worth: z.array(relevantThread),
  held: z.object({ total: z.number().int(), entries: z.array(relevantThread) }),
  /** The oldest activity looked at. */
  since: z.string(),
  /** For more that is worth knowing: the rest of this week, then the week before it. A page may be short, or empty, and not the last. */
  next: z.string().nullable(),
});

export const voteThreadInput = z.object({
  threadId: z.string().min(1).max(200),
  /** Null takes the vote back, and what it did to a weight with it. */
  vote: z.enum(['up', 'down']).nullable(),
  /** What to see more or less of. `thread` is just this one: it is put away and no weight moves. */
  about: z.enum(['channel', 'sender', 'thread']).optional(),
});
export const voteThreadOutput = z.object({
  vote: z.enum(['up', 'down']).nullable(),
  /** The weight the vote moved, as it is now. Null when it moved none. */
  weight: z.object({ kind: relevanceTarget, key: z.string(), weight: relevanceWeight }).nullable(),
});

export const putAwayThreadInput = z.object({
  threadId: z.string().min(1).max(200),
  /** False brings it back. A thread put away comes back by itself when something new is written in it. */
  away: z.boolean(),
});

export const relevanceWeightView = z.object({
  kind: relevanceTarget, key: z.string(),
  name: z.string().nullable(), provider: z.string(), weight: relevanceWeight,
});
export const setRelevanceWeightInput = z.object({
  kind: relevanceTarget, key: z.string().min(1).max(500), weight: relevanceWeight,
});
