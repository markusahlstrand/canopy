import type { ConnectionBindingsResult } from '@substrat-run/contracts';
import { findGithubOwner, sameCoverage, type GithubBindingStatus, type GithubCoverage, type GithubOwner, type GithubTokenFacts } from '@canopy/connector-github-messages';
import type { FetchLike } from '@substrat-run/kernel';
import type { MessageSource } from './message-routes.js';

/**
 * Which connection a pasted GitHub token belongs to (`communication-sources.md` §5).
 *
 * A fine-grained token covers one owner, so a person has one connection per (GitHub user, owner). The
 * platform keys a connection on an account ref we choose: `<user id>/<owner id>`, or `<user id>/all`
 * for a token that covers every owner. One made before this holds the user id alone, and keeps it: a
 * renewal rotates the connection that is there, so its messages and where it had read to stay.
 */
export interface GithubHeld {
  source: MessageSource;
  /** What the platform keys it on. */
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

/** A question only the person can answer before the token is stored. Nothing has changed yet. */
export type GithubAsk =
  /** GitHub does not show which owner the token is for. `reads` says what it does show. */
  | { ask: 'owner'; login: string; owners: string[]; expected: string | null; reads: 'nothing' | 'public' }
  /** The token would replace this connection's, and that it is for the same owner is not proven. */
  | { ask: 'replace'; sourceId: string; label: string; owner: string }
  /** An earlier connection of the same person does not say its owner: is this its new token? */
  | { ask: 'earlier'; sourceId: string; label: string; owner: string };

export interface GithubAnswer {
  /** The owner the person says the token is for, by name. */
  owner?: string;
  /** The connection whose token this replaces. */
  replaces?: string;
  /** The person has said yes to replacing it. */
  confirmed?: boolean;
  /** The person has said it is not the earlier connection's. */
  separate?: boolean;
}

export type GithubPlan =
  | { refuse: string; status: 404 | 422 }
  | GithubAsk
  | { account: string; coverage: GithubOwner | 'all'; by: 'token' | 'person'; renews: GithubHeld | null };

const nameOf = (coverage: GithubOwner | 'all') => (coverage === 'all' ? 'every owner you can reach' : coverage.login);

/**
 * What to do with a token GitHub has just described, given the connections there are. A working token
 * is replaced only by one for the same user and owner; whatever GitHub does not prove is asked.
 */
export async function planGithubConnect(
  facts: GithubTokenFacts, answer: GithubAnswer, held: GithubHeld[], token: string, fetch: FetchLike,
): Promise<GithubPlan> {
  const { user } = facts;
  const replaced = answer.replaces ? held.find((h) => h.source.id === answer.replaces) : undefined;
  if (answer.replaces && !replaced) return { refuse: 'No such connected account.', status: 404 };
  if (replaced?.user && replaced.user !== user.id) {
    return { refuse: `This token belongs to @${user.login}, and this connection is for another GitHub account. Nothing was changed.`, status: 422 };
  }

  // ── Which owner ──
  let coverage = facts.coverage;
  let by: 'token' | 'person' = 'token';
  if (coverage && coverage !== 'all' && answer.owner && coverage.login.toLowerCase() !== answer.owner.toLowerCase()) {
    return { refuse: `This token is for ${coverage.login}, not ${answer.owner}. Nothing was changed.`, status: 422 };
  }
  if (!coverage) {
    if (!answer.owner) {
      const expected = replaced?.coverage && replaced.coverage !== 'all' ? replaced.coverage.login : null;
      const offered = [expected, user.login, ...facts.owners.map((o) => o.login)].filter((o): o is string => !!o);
      return { ask: 'owner', login: user.login, owners: [...new Set(offered)], expected, reads: facts.owners.length ? 'public' : 'nothing' };
    }
    const asked = answer.owner.toLowerCase();
    const known = [user, ...facts.owners].find((o) => o.login.toLowerCase() === asked) ?? await findGithubOwner(token, answer.owner, { fetch });
    if (!known) return { refuse: `GitHub knows no account called ${answer.owner}.`, status: 422 };
    coverage = { id: known.id, login: known.login };
    by = 'person';
  }

  // ── Which connection ──
  const mine = held.filter((h) => h.user === user.id);
  const label = (h: GithubHeld) => h.source.account_label ?? `@${user.login}`;
  let renews = replaced ?? mine.find((h) => sameCoverage(h.coverage, coverage)) ?? null;
  if (replaced?.coverage && !sameCoverage(replaced.coverage, coverage)) {
    return { refuse: `This token is for ${nameOf(coverage)}, and this connection is for ${nameOf(replaced.coverage)}. Nothing was changed. Connect it as a new token instead.`, status: 422 };
  }
  // A connection that does not say its owner must not become a second one for an owner that has one.
  const taken = replaced && !replaced.coverage ? mine.find((h) => h !== replaced && sameCoverage(h.coverage, coverage)) : undefined;
  if (taken) {
    return { refuse: `${label(taken)} is already connected for ${nameOf(coverage)}. Nothing was changed. Replace the token there, and disconnect this connection if you no longer need it.`, status: 422 };
  }
  // Choosing Replace on a connection and naming its owner says yes to both; anything less is asked.
  const unproven = !!renews && (renews.coverage === null || (by === 'person' && !replaced));
  if (renews && unproven && !answer.confirmed) return { ask: 'replace', sourceId: renews.source.id, label: label(renews), owner: nameOf(coverage) };
  if (!renews && !answer.separate) {
    const earlier = mine.find((h) => h.coverage === null);
    if (earlier) return { ask: 'earlier', sourceId: earlier.source.id, label: label(earlier), owner: nameOf(coverage) };
  }
  // A token still waiting for approval reads nothing private. Put in place of one that does, it would
  // look like lost access, and what those repositories brought would be erased.
  const readsPrivate = facts.owners.some((o) => o.private > 0 && (coverage === 'all' || o.id === coverage.id));
  if (renews && renews.source.private_channels > 0 && !readsPrivate) {
    return {
      refuse: `This token reads none of the private repositories the current one does, so nothing was changed. If ${nameOf(coverage)} has to approve it, replace the token once it is approved.`,
      status: 422,
    };
  }
  return { account: renews ? renews.account || user.id : coverage === 'all' ? `${user.id}/all` : `${user.id}/${coverage.id}`, coverage, by, renews };
}
