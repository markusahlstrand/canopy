/**
 * A small in-memory GitHub serving the reads the message source makes. Everything in it is invented.
 */
export const API = 'https://api.github.com';
export const TOKEN = 'github_pat_synthetic_for_tests_only';
/** A second token of Maya's that reads only the repos in `FakeGithub.narrow`. */
export const NARROW_TOKEN = 'github_pat_synthetic_narrow_for_tests';

type User = { id: number; login: string; name: string | null };
export const MAYA: User = { id: 1001, login: 'maya-example', name: 'Maya Example' };
export const SAM: User = { id: 2002, login: 'sam-sample', name: 'Sam Sample' };

interface Repo { id: number; node_id: string; full_name: string; private: boolean; visibility: string; has_discussions: boolean; readable: boolean; archived?: boolean; pushed: number; issuesDisabled?: boolean; failWith?: number }
interface Issue { number: number; node_id: string; title: string; body: string; user: User; state: string; created_at: string; updated_at: string; pull?: { merged_at: string | null } }
interface Comment { node_id: string; number: number; body: string; user: User; created_at: string; updated_at: string; review?: boolean }
interface Review { node_id: string; number: number; body: string; user: User; state: string; submitted_at: string }
interface Discussion { id: string; number: number; title: string; body: string; author: User; createdAt: string; updatedAt: string; closed: boolean; comments: { id: string; body: string; author: User; createdAt: string; updatedAt: string; replies: { id: string; body: string; author: User; createdAt: string; updatedAt: string }[] }[] }

let seq = 0;
const node = (prefix: string) => `${prefix}_${(++seq).toString(36).padStart(6, '0')}`;

export class FakeGithub {
  repos: Repo[] = [];
  issues = new Map<string, Issue[]>();
  comments = new Map<string, Comment[]>();
  reviews = new Map<string, Review[]>();
  discussions = new Map<string, Discussion[]>();
  requests: string[] = [];
  /** After this many requests, every answer is a rate limit. */
  limitAfter = Infinity;
  /** The repos {@link NARROW_TOKEN} reads. */
  narrow = new Set<string>();
  private pushes = 0;
  /** Someone pushed to this repo: it moves to the top of `/user/repos?sort=pushed`. */
  push(repo: Repo) { repo.pushed = ++this.pushes; }

  repo(name: string, over: Partial<Repo> = {}): Repo {
    const repo: Repo = { id: this.repos.length + 1, node_id: node('R'), full_name: `example-org/${name}`, private: true, visibility: 'private', has_discussions: false, readable: true, pushed: ++this.pushes, ...over };
    this.repos.push(repo);
    this.issues.set(repo.full_name, []); this.comments.set(repo.full_name, []); this.reviews.set(repo.full_name, []); this.discussions.set(repo.full_name, []);
    return repo;
  }
  issue(repo: Repo, over: Partial<Issue> & { at: string }): Issue {
    const list = this.issues.get(repo.full_name)!;
    const issue: Issue = { number: list.length + 1, node_id: node('I'), title: `Synthetic issue ${list.length + 1}`, body: 'Synthetic description', user: SAM, state: 'open', created_at: over.at, updated_at: over.at, ...over };
    list.push(issue);
    return issue;
  }
  comment(repo: Repo, issue: Issue, over: Partial<Comment> & { at: string }): Comment {
    const comment: Comment = { node_id: node('C'), number: issue.number, body: 'Synthetic comment', user: SAM, created_at: over.at, updated_at: over.at, ...over };
    this.comments.get(repo.full_name)!.push(comment);
    if (comment.updated_at > issue.updated_at) issue.updated_at = comment.updated_at;
    return comment;
  }
  review(repo: Repo, pull: Issue, over: Partial<Review> & { at: string }): Review {
    const review: Review = { node_id: node('PRR'), number: pull.number, body: '', user: MAYA, state: 'APPROVED', submitted_at: over.at, ...over };
    this.reviews.get(repo.full_name)!.push(review);
    return review;
  }
  discussion(repo: Repo, over: Partial<Discussion> & { at: string }): Discussion {
    const list = this.discussions.get(repo.full_name)!;
    const d: Discussion = { id: node('D'), number: list.length + 1, title: `Synthetic discussion ${list.length + 1}`, body: 'Synthetic discussion body', author: SAM, createdAt: over.at, updatedAt: over.at, closed: false, comments: [], ...over };
    list.push(d);
    return d;
  }

  fetch = async (input: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
    const url = new URL(input);
    this.requests.push(`${init.method ?? 'GET'} ${url.host}${url.pathname}`);
    if (this.requests.length > this.limitAfter) return answer(403, { message: 'API rate limit exceeded for user.' });
    if (url.host !== 'api.github.com') return answer(599, { message: 'unexpected host' });
    const narrow = init.headers?.authorization === `Bearer ${NARROW_TOKEN}`;
    if (init.headers?.authorization !== `Bearer ${TOKEN}` && !narrow) return answer(401, { message: 'Bad credentials' });
    const reads = (r: Repo) => r.readable && (!narrow || this.narrow.has(r.full_name));
    const q = url.searchParams;
    const page = Number(q.get('page') ?? 1), perPage = Number(q.get('per_page') ?? 30);
    const paged = <T>(items: T[]) => items.slice((page - 1) * perPage, page * perPage);
    const since = q.get('since') ?? '';
    const path = url.pathname;
    let m: RegExpExecArray | null;

    if (path === '/user') return answer(200, MAYA);
    if (path === '/user/repos') return answer(200, paged([...this.repos].filter(reads).sort((a, b) => b.pushed - a.pushed).map(repoJson)));
    if (path === '/graphql') return answer(200, this.graphql(JSON.parse(String(init.body)), reads));
    if ((m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path))) {
      const repo = this.repos.find((r) => r.full_name === decodeURIComponent(m![1]!));
      if (!repo || !reads(repo)) return answer(404, { message: 'Not Found' });
      const rest = m[2] ?? '';
      if (repo.failWith && rest !== '') return answer(repo.failWith, { message: 'Server Error' });
      if (repo.issuesDisabled && rest.startsWith('/issues')) return answer(410, { message: 'Issues are disabled for this repo' });
      const name = repo.full_name;
      const byUpdated = <T extends { updated_at: string }>(items: T[]) => items.filter((i) => i.updated_at >= since).sort((a, b) => a.updated_at.localeCompare(b.updated_at));
      if (rest === '') return answer(200, repoJson(repo));
      if (rest === '/issues') return answer(200, paged(byUpdated(this.issues.get(name)!)).map((i) => issueJson(repo, i)));
      if ((m = /^\/issues\/(\d+)$/.exec(rest))) {
        const issue = this.issues.get(name)!.find((i) => i.number === Number(m![1]));
        return issue ? answer(200, issueJson(repo, issue)) : answer(410, { message: 'Gone' });
      }
      if (rest === '/issues/comments') return answer(200, paged(byUpdated(this.comments.get(name)!.filter((c) => !c.review))).map((c) => commentJson(repo, c)));
      if ((m = /^\/issues\/(\d+)\/comments$/.exec(rest))) return answer(200, paged(this.comments.get(name)!.filter((c) => !c.review && c.number === Number(m![1]))).map((c) => commentJson(repo, c)));
      if (rest === '/pulls/comments') return answer(200, paged(byUpdated(this.comments.get(name)!.filter((c) => c.review))).map((c) => commentJson(repo, c)));
      if ((m = /^\/pulls\/(\d+)\/reviews$/.exec(rest))) return answer(200, this.reviews.get(name)!.filter((r) => r.number === Number(m![1])).map((r) => ({ id: 1, node_id: r.node_id, body: r.body, html_url: `https://github.com/${name}/pull/${r.number}#review`, user: r.user, state: r.state, submitted_at: r.submitted_at })));
    }
    return answer(404, { message: 'Not Found' });
  };

  private graphql(body: { variables: { owner: string; name: string; after: string | null } }, reads: (r: Repo) => boolean) {
    const repo = this.repos.find((r) => r.full_name === `${body.variables.owner}/${body.variables.name}`);
    if (!repo || !reads(repo)) return { data: { repository: null } };
    const all = [...this.discussions.get(repo.full_name)!].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const start = body.variables.after ? Number(body.variables.after) : 0;
    const nodes = all.slice(start, start + 10);
    const author = (u: User) => ({ login: u.login, databaseId: u.id });
    return {
      data: {
        repository: {
          hasDiscussionsEnabled: repo.has_discussions,
          discussions: {
            pageInfo: { hasNextPage: start + 10 < all.length, endCursor: String(start + 10) },
            nodes: nodes.map((d) => ({
              id: d.id, number: d.number, title: d.title, url: `https://github.com/${repo.full_name}/discussions/${d.number}`, body: d.body,
              createdAt: d.createdAt, updatedAt: d.updatedAt, closed: d.closed, author: author(d.author),
              comments: { totalCount: d.comments.length, nodes: d.comments.map((c) => ({
                id: c.id, body: c.body, url: `https://github.com/${repo.full_name}/discussions/${d.number}#${c.id}`, createdAt: c.createdAt, updatedAt: c.updatedAt, author: author(c.author),
                replies: { totalCount: c.replies.length, nodes: c.replies.map((r) => ({ id: r.id, body: r.body, url: `https://github.com/${repo.full_name}/discussions/${d.number}#${r.id}`, createdAt: r.createdAt, updatedAt: r.updatedAt, author: author(r.author) })) },
              })) },
            })),
          },
        },
      },
    };
  }
}

export const nodeId = node;

function repoJson(r: Repo) {
  return { id: r.id, node_id: r.node_id, full_name: r.full_name, html_url: `https://github.com/${r.full_name}`, private: r.private, visibility: r.visibility, has_discussions: r.has_discussions, archived: r.archived ?? false };
}
function issueJson(repo: Repo, i: Issue) {
  return {
    id: i.number, node_id: i.node_id, number: i.number, title: i.title, body: i.body, html_url: `https://github.com/${repo.full_name}/issues/${i.number}`,
    state: i.state, user: i.user, created_at: i.created_at, updated_at: i.updated_at, ...(i.pull ? { pull_request: i.pull } : {}),
  };
}
function commentJson(repo: Repo, c: Comment) {
  const base = `https://api.github.com/repos/${repo.full_name}`;
  return {
    id: 1, node_id: c.node_id, body: c.body, html_url: `https://github.com/${repo.full_name}/issues/${c.number}#${c.node_id}`, user: c.user,
    created_at: c.created_at, updated_at: c.updated_at,
    ...(c.review ? { pull_request_url: `${base}/pulls/${c.number}` } : { issue_url: `${base}/issues/${c.number}` }),
  };
}
function answer(status: number, body: unknown) {
  const text = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text), text: async () => text, arrayBuffer: async () => new ArrayBuffer(0), body: null };
}
