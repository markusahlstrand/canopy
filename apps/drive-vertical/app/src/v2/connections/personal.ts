import type { ComponentType } from 'react';
import { FeedConnection, GithubConnection, SlackConnection } from '../inbox/accounts';

/**
 * The accounts a person connects for themselves, on the Connections tab of Settings. GitHub and Slack land in
 * the person's inbox scope, not in a space, so they are listed per person.
 *
 * A connection draws its own panel: what is connected, and its connect and disconnect flow.
 * Connections gives it a heading and room. To add one, add it to `CONNECTIONS`.
 */
export type Connection = {
  /** Stable id, also the anchor `#connection-<id>` inside Connections. */
  id: string;
  /** What the heading says: "GitHub", "Slack", "Feeds". */
  name: string;
  /** One line under the heading: what connecting it brings in. */
  about: string;
  /** The connection's own UI. `active` is false while Connections is hidden behind another page. */
  Panel: ComponentType<{ active: boolean }>;
};

export const CONNECTIONS: Connection[] = [
  {
    id: 'github',
    name: 'GitHub',
    about: 'Issues, pull requests, reviews and discussions from the repositories your token reads, in your own inbox.',
    Panel: GithubConnection,
  },
  {
    id: 'slack',
    name: 'Slack',
    about: 'The channels you invite the Canopy app to, and your own direct messages, in your own inbox.',
    Panel: SlackConnection,
  },
  {
    id: 'feed',
    name: 'Feeds',
    about: 'New articles from the sites you follow, by RSS or Atom. The best of them reach My Day.',
    Panel: FeedConnection,
  },
];
