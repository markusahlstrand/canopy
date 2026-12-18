/**
 * What a GitHub token is, as far as GitHub says: whose it is, which owner's repositories it was made
 * for, and when it expires.
 *
 * A fine-grained token covers one resource owner (a person or one organization), and no GitHub
 * answer names it: not `GET /user`, and there is no "this token" endpoint. What gives it away is a
 * **private** repository: a fine-grained token reads one only where its owner is the resource owner.
 * So the owner is known when every private repository it lists belongs to one owner, and only then.
 * Public repositories say nothing, because any token reads them, and a token that lists nothing (none
 * selected, or still waiting for the organization to approve it) says nothing either. Then `owner` is
 * null, and the person is asked.
 *
 * Classic tokens and GitHub App user tokens cover every owner the person can reach (`'all'`).
 */
import type { FetchLike } from '@substrat-run/kernel';
import { createGithubClient, GithubError, type GithubRepo } from './client.js';

export interface GithubOwner { id: string; login: string }
/** One owner, every owner (`'all'`), or null: GitHub did not say. */
export type GithubCoverage = GithubOwner | 'all' | null;

export interface GithubTokenFacts {
  user: GithubOwner;
  /** When GitHub says the token expires, or null when it does not say. */
  expiresAt: string | null;
  coverage: GithubCoverage;
  /** The owners of the repositories it lists, private or not: what to offer when coverage is unknown. */
  owners: (GithubOwner & { repos: number; private: number })[];
}
export type GithubTokenAnswer = { ok: true; facts: GithubTokenFacts } | { ok: false; refused: boolean; error: string };

/** Pages of a hundred repositories read to tell the owner. */
export const LIST_PAGES = 3;
const isFineGrained = (token: string) => token.startsWith('github_pat_');

export const sameCoverage = (a: GithubCoverage, b: GithubCoverage) =>
  a !== null && b !== null && (a === 'all' || b === 'all' ? a === b : a.id === b.id);

export const ownerOf = (repo: GithubRepo): GithubOwner | null => (repo.owner ? { id: String(repo.owner.id), login: repo.owner.login } : null);

/** The one owner a fine-grained token's private repositories belong to; null when they do not say. */
export function provenOwner(repos: GithubRepo[]): GithubOwner | null {
  const owners = new Map(repos.filter((r) => r.private && !r.archived).map(ownerOf).filter((o): o is GithubOwner => !!o).map((o) => [o.id, o]));
  return owners.size === 1 ? [...owners.values()][0]! : null;
}

/** GitHub refused the token itself: a 401, or a 403 that is not a rate limit. An outage is not. */
export const refusesToken = (e: unknown) => e instanceof GithubError && (e.status === 401 || (e.status === 403 && !e.rateLimited));

export async function describeGithubToken(raw: string, options: { fetch: FetchLike; apiBase?: string }): Promise<GithubTokenAnswer> {
  const token = raw.trim();
  if (!token) return { ok: false, refused: true, error: 'Paste a GitHub token.' };
  try {
    const gh = createGithubClient({ token, ...options, budget: 1 + LIST_PAGES });
    const user = await gh.user();
    const owners = new Map<string, GithubTokenFacts['owners'][number]>();
    const listed: GithubRepo[] = [];
    for (let page = 1; page <= LIST_PAGES; page++) {
      const repos = await gh.repos(page);
      listed.push(...repos);
      for (const repo of repos) {
        const owner = ownerOf(repo);
        if (!owner || repo.archived) continue;
        const held = owners.get(owner.id) ?? { ...owner, repos: 0, private: 0 };
        held.repos++;
        if (repo.private) held.private++;
        owners.set(owner.id, held);
      }
      if (repos.length < 100) break;
    }
    return {
      ok: true,
      facts: {
        user: { id: String(user.id), login: user.login },
        expiresAt: gh.tokenExpiresAt,
        coverage: !isFineGrained(token) ? 'all' : provenOwner(listed),
        owners: [...owners.values()],
      },
    };
  } catch (e) {
    const refused = refusesToken(e);
    return { ok: false, refused, error: refused ? 'GitHub refused this token.' : (e instanceof Error ? e.message : String(e)).slice(0, 600) };
  }
}

/** The account a person named, as GitHub knows it; null when there is none by that name. */
export async function findGithubOwner(token: string, login: string, options: { fetch: FetchLike; apiBase?: string }): Promise<GithubOwner | null> {
  try {
    const found = await createGithubClient({ token: token.trim(), ...options, budget: 1 }).account(login);
    return { id: String(found.id), login: found.login };
  } catch (e) {
    if (e instanceof GithubError && e.status === 404) return null;
    throw e;
  }
}
