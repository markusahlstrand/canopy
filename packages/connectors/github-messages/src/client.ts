import type { FetchLike } from '@substrat-run/kernel';

export const GITHUB_API = 'https://api.github.com';

/** A GitHub answer that was not a success. `rateLimited` says the token is out of requests for now. */
export class GithubError extends Error {
  constructor(message: string, readonly status: number, readonly rateLimited = false) { super(message); }
}

/** The call ran out of what it may spend; what landed stays, and the next call carries on. */
export class OutOfBudget extends Error {}

export interface GithubClientOptions {
  token: string;
  fetch: FetchLike;
  apiBase?: string;
  /** Requests this client may make before it stops. */
  budget?: number;
}

export interface GithubUser { id: number; login: string; name?: string | null; type?: string }
export interface GithubRepo {
  id: number; node_id: string; full_name: string; html_url: string; private: boolean; visibility?: string;
  has_discussions?: boolean; archived?: boolean;
}
export interface GithubIssue {
  id: number; node_id: string; number: number; title: string; body: string | null; html_url: string; state: string;
  user: GithubUser | null; created_at: string; updated_at: string;
  pull_request?: { merged_at?: string | null } | null;
}
export interface GithubComment {
  id: number; node_id: string; body: string | null; html_url: string; user: GithubUser | null;
  created_at: string; updated_at: string; issue_url?: string; pull_request_url?: string;
}
export interface GithubReview {
  id: number; node_id: string; body: string | null; html_url: string; user: GithubUser | null; state: string; submitted_at?: string | null;
}

/**
 * The few GitHub reads the message source needs, each one counted against the call's budget. Only
 * `api.github.com` is ever addressed, and the token travels only in the `Authorization` header, which
 * is what the connector's `sentTo` declares.
 */
export function createGithubClient(options: GithubClientOptions) {
  const base = (options.apiBase ?? GITHUB_API).replace(/\/$/, '');
  let left = options.budget ?? Infinity;
  const headers = {
    authorization: `Bearer ${options.token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'canopy-messages',
  };

  async function call<T>(path: string, init: { method?: string; body?: string } = {}): Promise<T> {
    if (left <= 0) throw new OutOfBudget('This call has used its GitHub requests.');
    left--;
    const response = await options.fetch(`${base}${path}`, {
      method: init.method ?? 'GET',
      headers: init.body ? { ...headers, 'content-type': 'application/json' } : headers,
      ...(init.body ? { body: init.body } : {}),
    });
    if (!response.ok) {
      // The connector's response carries no headers, so a rate limit is told by its status, or by
      // GitHub's own error message on a 403. The message is read for that only and never passed on.
      const headers = (response as { headers?: { get(name: string): string | null } }).headers;
      const limited = response.status === 429
        || (response.status === 403 && (headers?.get('x-ratelimit-remaining') === '0'
          || /rate limit/i.test(await response.text().catch(() => ''))));
      throw new GithubError(`GitHub answered ${response.status} for ${path.split('?')[0]}`, response.status, limited);
    }
    return await response.json() as T;
  }

  const query = (params: Record<string, string | number | undefined>) =>
    Object.entries(params).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
  const repoPath = (fullName: string) => `/repos/${fullName.split('/').map(encodeURIComponent).join('/')}`;

  return {
    get remaining() { return left; },
    user: () => call<GithubUser>('/user'),
    /** Repos the token can read, most recently pushed first. */
    repos: (page: number) => call<GithubRepo[]>(`/user/repos?${query({ per_page: 100, page, sort: 'pushed' })}`),
    repo: (fullName: string) => call<GithubRepo>(repoPath(fullName)),
    issues: (fullName: string, since: string, page: number, perPage = 50) =>
      call<GithubIssue[]>(`${repoPath(fullName)}/issues?${query({ state: 'all', sort: 'updated', direction: 'asc', since, page, per_page: perPage })}`),
    issue: (fullName: string, number: number) => call<GithubIssue>(`${repoPath(fullName)}/issues/${number}`),
    issueComments: (fullName: string, since: string, page: number) =>
      call<GithubComment[]>(`${repoPath(fullName)}/issues/comments?${query({ sort: 'updated', direction: 'asc', since, page, per_page: 100 })}`),
    commentsOf: (fullName: string, number: number, page: number) =>
      call<GithubComment[]>(`${repoPath(fullName)}/issues/${number}/comments?${query({ page, per_page: 100 })}`),
    reviewComments: (fullName: string, since: string, page: number) =>
      call<GithubComment[]>(`${repoPath(fullName)}/pulls/comments?${query({ sort: 'updated', direction: 'asc', since, page, per_page: 100 })}`),
    reviews: (fullName: string, number: number) => call<GithubReview[]>(`${repoPath(fullName)}/pulls/${number}/reviews?per_page=100`),
    graphql: <T>(query: string, variables: Record<string, unknown>) =>
      call<{ data?: T; errors?: { message: string; type?: string }[] }>('/graphql', { method: 'POST', body: JSON.stringify({ query, variables }) }),
  };
}

export type GithubClient = ReturnType<typeof createGithubClient>;
