import type { ComponentType } from 'react';
import { GithubConnection, SlackConnection } from '../inbox/accounts';

/**
 * Where a person's own connections plug into Settings → Data sources, beside the sources of
 * their spaces. GitHub and Slack (PR #475 and its follow-ups) are the first: messages land in
 * the person's inbox scope, not in a space, so they are listed here per person.
 *
 * A connection draws its own panel: what is connected, and its connect and disconnect flow.
 * Settings gives it a heading and room, and keeps it mounted only while Settings is open.
 * Add one to `CONNECTIONS`; nothing else in Settings needs to change.
 */
export type Connection = {
  /** Stable id, also the anchor `#connection-<id>` inside Settings. */
  id: string;
  /** What the heading says: "GitHub", "Slack". */
  name: string;
  /** One line under the heading: what connecting it brings in. */
  about: string;
  /** The connection's own UI. `active` is false while Settings is hidden behind another page. */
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
];
