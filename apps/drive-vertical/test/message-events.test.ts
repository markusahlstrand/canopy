/**
 * The connectors declare their own source-neutral `MessageEvent` (they import nothing of Canopy's,
 * so they can move to Substrat), and the drive's message store validates its own `messageChange`.
 * This keeps the two in step: every event a connector may report is one the store accepts
 * (`documentation/planning/communication-sources.md` §10).
 */
import { describe, expect, it } from 'vitest';
import type { z } from '@substrat-run/contracts';
import { messageChange } from '@canopy/scope-drive';
import type { MessageEvent as FeedMessageEvent } from '@canopy/connector-feed';
import type { MessageEvent as GithubMessageEvent } from '@canopy/connector-github-messages';
import type { MessageEvent as SlackMessageEvent } from '@canopy/connector-slack-messages';

type StoreAccepts = z.input<typeof messageChange>;
type Assignable<A, B> = [A] extends [B] ? true : false;
const githubFits: Assignable<GithubMessageEvent, StoreAccepts> = true;
// And the other way: the store accepts nothing a connector cannot say.
const storeFits: Assignable<StoreAccepts, GithubMessageEvent> = true;
const feedFits: Assignable<FeedMessageEvent, StoreAccepts> = true;
const feedSame: Assignable<StoreAccepts, FeedMessageEvent> = true;
const slackFits: Assignable<SlackMessageEvent, StoreAccepts> = true;
const slackSame: Assignable<StoreAccepts, SlackMessageEvent> = true;

describe('the message event', () => {
  it('is the same shape the connectors report and the store lands', () => {
    expect([githubFits, storeFits, slackFits, slackSame, feedFits, feedSame]).toEqual(Array(6).fill(true));
    const event: GithubMessageEvent = { change: 'message', channel: 'R_1', thread: '#1', externalId: 'C_1', kind: 'comment', body: 'Synthetic', bodyFormat: 'markdown', sentAt: '2026-12-01T09:00:00Z' };
    expect(messageChange.safeParse(event).success).toBe(true);
  });
});
