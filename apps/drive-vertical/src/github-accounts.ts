import type { ConnectionBindingsResult } from '@substrat-run/contracts';
import type { GithubBindingStatus, GithubCoverage } from '@canopy/connector-github-messages';
import type { MessageSource } from './message-routes.js';

/**
 * What each connected GitHub token is for (`communication-sources.md` §5), as its binding says.
 *
 * A fine-grained token covers one owner, so a person has one connection per (GitHub user, owner). Whose
 * a token is, the connector finds out as it binds it, since only the connector is handed it. `account`
 * is what an older connection was keyed on at the platform; a renewal names it, so the connection that
 * is there gets the new token, and its messages and where it had read to stay.
 */
export interface GithubHeld {
  source: MessageSource;
  /** What the platform keys it on, for one made before Canopy kept that itself. */
  account: string;
  user: string | null;
  coverage: GithubCoverage;
  options: GithubBindingStatus;
}

type Binding = ConnectionBindingsResult['bindings'][number];

/** One GitHub connection as Settings shows it. Nothing here is secret. */
export interface GithubAccountStatus {
  sourceId: string;
  /** The owner it is for, `'all'`, or null when nothing says. */
  owner: string | null;
  /** The person named the owner; GitHub has not shown a private repository that proves it. */
  ownerStated: boolean;
  /** GitHub shows the token is for this owner instead of the one the person named. */
  otherOwner: string | null;
  expiresAt: string | null;
  /** GitHub refuses the token. */
  refused: boolean;
  /** The last read failed and nobody has asked GitHub yet whether the token is why. */
  failing: boolean;
}

const optionsOf = (binding: Binding | undefined) => (binding?.options ?? {}) as unknown as GithubBindingStatus;

export function heldOf(source: MessageSource, bindings: Binding[]): GithubHeld {
  const options = optionsOf(bindings.find((b) => b.connectionId === source.connection_id));
  const user = options.user ?? source.account_ref;
  return { source, options, user, account: options.account ?? user ?? '', coverage: options.coverage ?? null };
}

export function statusOf(source: MessageSource, bindings: Binding[]): GithubAccountStatus {
  const binding = bindings.find((b) => b.connectionId === source.connection_id);
  const options = optionsOf(binding);
  const synced = binding?.lastSyncedAt ?? '';
  // A read that worked since says GitHub takes the token after all.
  const refused = !!options.refusedAt && options.refusedAt > synced;
  return {
    sourceId: source.id,
    owner: !options.coverage ? null : options.coverage === 'all' ? 'all' : options.coverage.login,
    ownerStated: options.coverageBy === 'person',
    otherOwner: options.otherOwner ?? null,
    expiresAt: options.expiresAt ?? null,
    refused,
    failing: !refused && !!binding?.lastError && binding.lastError.at > synced,
  };
}
