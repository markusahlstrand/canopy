/**
 * A person's GitHub conversations, copied into their Canopy inbox: every issue, pull request and
 * discussion in the repos their token can read, with its description, comments, reviews and review
 * comments (`documentation/planning/communication-sources.md` §5).
 *
 * - **The token is the person's**, so what lands is what they can read and nothing more. A repo's
 *   visibility becomes the channel's audience, and a repo the token can no longer read is revoked,
 *   which erases what was copied from it.
 * - **Resumable.** Every stream reads in `updated` order from a cursor kept in connector state, a page
 *   at a time. A call stops at {@link OUTBOUND_BUDGET} requests, at {@link CALL_MS}, or when GitHub
 *   says the token is out of requests, and the next call carries on where it stopped. Everything
 *   landed is keyed on GitHub's ids, so reading a page twice writes nothing twice.
 * - **Threads first.** A repo's comments are read only once its issues have caught up, so a
 *   comment's thread has landed. One that has not (an old issue whose comment was edited) is
 *   reported by the landing, and the issue is fetched and landed before the comment is sent again.
 * - **Deletes.** GitHub's lists do not report a deleted comment. Once a repo has caught up, an issue
 *   that changed has its comments read again and sent as a snapshot, and what is no longer there is
 *   erased. A whole repo the token lost is revoked.
 * - **Nothing is logged** but counts and GitHub's status codes.
 */
import type { ScopedConnectionContext } from '@substrat-run/kernel';
import {
  createGithubClient, GithubError, OutOfBudget,
  type GithubClient, type GithubComment, type GithubIssue, type GithubRepo, type GithubReview, type GithubUser,
} from './client.js';
import type { MessageEvent } from './events.js';

/** Requests one call makes; the platform records at most 100 outbound uses. */
export const OUTBOUND_BUDGET = 90;
/** How long one call goes on, well inside the platform's 15-minute lease on a binding. */
export const CALL_MS = 10 * 60 * 1000;
export const DEFAULT_BACKFILL_DAYS = 90;
export const MAX_REPOS = 50;
/** How often the repo list and the account are read again. */
const RELIST_MS = 24 * 60 * 60 * 1000;
const BATCH = 100;
const BODY_MAX = 65_536;

export interface GithubSyncOptions { apiBase?: string; now?: () => Date; budget?: number }
export interface GithubSyncResult { landed: number; complete: boolean }

/** What a binding holds: which repos (all the token reads when absent) and how far back. */
export interface GithubBinding { repos?: string[]; backfillFrom: string }

type Change = MessageEvent;
type LandAnswer = { applied: number; ignored: number; missing?: { channel: string; thread: string }[] };

interface Stream { since: string; page: number }
interface RepoProgress {
  fullName: string; nodeId: string;
  issues: Stream; comments: Stream; reviewComments: Stream;
  /** Discussions are read newest first until `since`, which then moves to the newest seen. */
  discussions: { since: string; after: string | null; newest: string | null; enabled: boolean };
  /** Pull requests whose reviews are still to be read. */
  reviews: number[];
  /** Where the next call picks up, so a call that ran out mid-repo does not start it over. */
  stage: Stage;
  /** When every stage last finished; a repo read this recently is skipped. */
  syncedAt: string | null;
  /** Every stream has caught up once: changes since are incremental, and re-read for deletes. */
  caughtUp: boolean;
  revoked?: boolean;
  /**
   * This repo answered something other than a verdict on the token (a 422, a 5xx): it rests until
   * then, and the others carry on. The status is kept, never GitHub's message.
   */
  failing?: { status: number; until: string };
  /**
   * Known from before a reconnect: the new token may read less. The repo is read once by name before
   * anything else, so one the token cannot reach is revoked and one it can gets its channel back.
   */
  recheck?: boolean;
}
interface Progress {
  user?: { id: number; login: string; name: string | null };
  checkedAt?: string;
  repos: Record<string, RepoProgress>;
  /** Where the next call starts, round robin, so one busy repo does not starve the rest. */
  next: number;
  /**
   * The binding's `backfillFrom` this progress was made for. Every connect binds a new one, so a
   * person who disconnected (and had their messages erased) and connected again is read from the
   * start, not from where the old binding stopped.
   */
  backfillFrom?: string;
}

const PROGRESS_KEY = 'github:progress';
const STAGES = ['issues', 'comments', 'reviewComments', 'reviews', 'discussions'] as const;
type Stage = (typeof STAGES)[number];
/** A repo read this recently is fresh: a pass over quiet repos costs nothing. */
export const FRESH_MS = 2 * 60 * 1000;

/** How long a repo that keeps failing rests before it is tried again. */
export const FAILING_REST_MS = 60 * 60 * 1000;

class StopForNow extends Error {}

const fromStart = (backfillFrom: string) => ({ since: backfillFrom, page: 1 });

/**
 * Progress for a new binding. The repos already known stay known, read again from the start, so a
 * narrower token on reconnect revokes what it no longer reads instead of leaving it behind.
 */
function restart(held: Progress | undefined, backfillFrom: string): Progress {
  const repos: Record<string, RepoProgress> = {};
  for (const repo of Object.values(held?.repos ?? {})) {
    repos[repo.nodeId] = {
      fullName: repo.fullName, nodeId: repo.nodeId,
      issues: fromStart(backfillFrom), comments: fromStart(backfillFrom), reviewComments: fromStart(backfillFrom),
      discussions: { since: backfillFrom, after: null, newest: null, enabled: repo.discussions.enabled },
      reviews: [], stage: 'issues', syncedAt: null, caughtUp: false,
      ...(repo.revoked ? { revoked: true } : { recheck: true }),
    };
  }
  return { repos, next: 0, backfillFrom };
}

const repoChannelId = (repo: { node_id: string }) => repo.node_id;
const threadKey = (number: number) => `#${number}`;
const numberFromUrl = (url: string | undefined) => Number(/\/(\d+)$/.exec(url ?? '')?.[1] ?? NaN);
const bounded = (body: string | null | undefined) => {
  const text = body ?? '';
  return text.length > BODY_MAX ? `${text.slice(0, BODY_MAX - 1)}…` : text;
};
const lostAccess = (e: unknown) => e instanceof GithubError && (e.status === 404 || e.status === 403) && !e.rateLimited;
const senderOf = (user: GithubUser | null) => ({ senderRef: user ? String(user.id) : null, senderName: user ? user.login : null });

export function parseBinding(options: Record<string, unknown>, now: Date): GithubBinding {
  const repos = Array.isArray(options.repos) ? options.repos : undefined;
  if (repos && (repos.length > MAX_REPOS || repos.some((r) => typeof r !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(r)))) {
    throw new Error(`Name up to ${MAX_REPOS} repositories as owner/name.`);
  }
  let backfillFrom = typeof options.backfillFrom === 'string' && !Number.isNaN(Date.parse(options.backfillFrom)) ? new Date(options.backfillFrom).toISOString() : undefined;
  if (!backfillFrom) {
    const days = typeof options.backfillDays === 'number' && options.backfillDays >= 1 && options.backfillDays <= 365 ? Math.floor(options.backfillDays) : DEFAULT_BACKFILL_DAYS;
    backfillFrom = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
  }
  return { ...(repos ? { repos: [...new Set(repos as string[])] } : {}), backfillFrom };
}

function channelChange(repo: GithubRepo): Change {
  const audience = repo.visibility === 'internal' ? 'internal-repo' : repo.private ? 'private-repo' : 'public-repo';
  return {
    change: 'channel', externalId: repoChannelId(repo), kind: 'repo', name: repo.full_name, url: repo.html_url,
    visibility: repo.private || repo.visibility === 'internal' ? 'private' : 'public', audience,
  };
}

function issueChanges(channel: string, issue: GithubIssue): Change[] {
  const isPull = !!issue.pull_request;
  const state = isPull && issue.pull_request?.merged_at ? 'merged' : issue.state === 'closed' ? 'closed' : 'open';
  return [
    { change: 'thread', channel, externalId: threadKey(issue.number), kind: isPull ? 'pull_request' : 'issue', title: issue.title.slice(0, 500), url: issue.html_url, state },
    {
      change: 'message', channel, thread: threadKey(issue.number), externalId: `body:${issue.node_id}`, kind: 'description',
      ...senderOf(issue.user), body: bounded(issue.body), bodyFormat: 'markdown', url: issue.html_url,
      sentAt: issue.created_at, sourceUpdatedAt: issue.updated_at,
    },
  ];
}

function commentChange(channel: string, thread: string, kind: 'comment' | 'review_comment' | 'reply', comment: GithubComment): Extract<Change, { change: 'message' }> {
  return {
    change: 'message', channel, thread, externalId: comment.node_id, kind, ...senderOf(comment.user),
    body: bounded(comment.body), bodyFormat: 'markdown', url: comment.html_url,
    sentAt: comment.created_at, sourceUpdatedAt: comment.updated_at,
  };
}

function reviewChange(channel: string, number: number, review: GithubReview): Change | null {
  if (!review.submitted_at || review.state === 'PENDING') return null;
  // A review with nothing written still says something: approved, changes requested.
  const said = review.body?.trim() ? review.body : `(${review.state.toLowerCase().replace(/_/g, ' ')})`;
  return {
    change: 'message', channel, thread: threadKey(number), externalId: review.node_id, kind: 'review', ...senderOf(review.user),
    body: bounded(said), bodyFormat: 'markdown', url: review.html_url, sentAt: review.submitted_at, sourceUpdatedAt: review.submitted_at,
  };
}

const DISCUSSIONS_QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    hasDiscussionsEnabled
    discussions(first: 10, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id number title url body createdAt updatedAt closed
        author { login ... on User { databaseId } }
        comments(first: 50) {
          totalCount
          nodes {
            id body url createdAt updatedAt author { login ... on User { databaseId } }
            replies(first: 30) { totalCount nodes { id body url createdAt updatedAt author { login ... on User { databaseId } } } }
          }
        }
      }
    }
  }
}`;
type GqlAuthor = { login: string; databaseId?: number | null } | null;
type GqlComment = { id: string; body: string; url: string; createdAt: string; updatedAt: string; author: GqlAuthor };
type GqlDiscussion = GqlComment & {
  number: number; title: string; closed: boolean;
  comments: { totalCount: number; nodes: (GqlComment & { replies: { totalCount: number; nodes: GqlComment[] } })[] };
};
const gqlSender = (author: GqlAuthor) => ({ senderRef: author ? String(author.databaseId ?? author.login) : null, senderName: author?.login ?? null });

/** One call's worth: reads, lands, and says whether there is more to do. */
export async function syncGithubMessages(ctx: ScopedConnectionContext, options: GithubSyncOptions = {}): Promise<GithubSyncResult> {
  const now = options.now ?? (() => new Date());
  const started = now().getTime();
  const binding = parseBinding(ctx.scope.options, now());
  const token = ctx.secret.token;
  if (!token) throw new Error('The GitHub connection has no token.');
  const gh = createGithubClient({ token, fetch: ctx.fetch, budget: options.budget ?? OUTBOUND_BUDGET, ...(options.apiBase ? { apiBase: options.apiBase } : {}) });
  const held = (await ctx.state.get(PROGRESS_KEY)) as Progress | undefined;
  // `bind` always stores a `backfillFrom`; options without one compute it afresh each call, so only a stored one restarts.
  const pinned = typeof ctx.scope.options.backfillFrom === 'string';
  const progress: Progress = held && (!pinned || held.backfillFrom === binding.backfillFrom) ? held : restart(held, binding.backfillFrom);
  const save = () => ctx.state.put(PROGRESS_KEY, progress);
  let landed = 0;

  const pending: Change[] = [];
  const land = async (changes: Change[]): Promise<LandAnswer> => {
    const answer = await ctx.land<LandAnswer>({ connectionId: ctx.connection.id, changes });
    landed += answer.applied;
    return answer;
  };
  /** Lands what is queued; a message whose thread has not landed gets its issue fetched and is sent again. */
  const flush = async (repo?: RepoProgress) => {
    while (pending.length) {
      const batch = pending.splice(0, BATCH);
      const answer = await land(batch);
      const missing = answer.missing ?? [];
      if (!missing.length || !repo) continue;
      const again: Change[] = [];
      for (const { channel, thread } of missing) {
        const number = Number(thread.replace(/^#/, ''));
        if (channel !== repo.nodeId || !Number.isInteger(number)) continue;
        const issue = await gh.issue(repo.fullName, number).catch((e) => { if (e instanceof GithubError && (e.status === 404 || e.status === 410)) return null; throw e; });
        if (issue) again.push(...issueChanges(channel, issue));
        again.push(...batch.filter((c) => 'thread' in c && c.channel === channel && c.thread === thread));
      }
      if (again.length) await land(again);
    }
  };
  const queue = async (changes: Change[], repo?: RepoProgress) => {
    pending.push(...changes);
    if (pending.length >= BATCH) await flush(repo);
  };
  const checkTime = () => { if (now().getTime() - started > CALL_MS) throw new StopForNow(); };

  try {
    // ── Who the token is, and which repos it reads, once a day ──
    const stale = !progress.checkedAt || started - Date.parse(progress.checkedAt) > RELIST_MS;
    if (stale) {
      const user = await gh.user();
      progress.user = { id: user.id, login: user.login, name: user.name ?? null };
      await land([{ change: 'source', accountRef: String(user.id), accountLabel: `@${user.login}`, receiverRef: String(user.id), receiverName: user.name || user.login }]);
      const listed: GithubRepo[] = [];
      if (binding.repos) {
        for (const name of binding.repos) {
          const repo = await gh.repo(name).catch((e) => { if (lostAccess(e)) return null; throw e; });
          if (repo) listed.push(repo);
        }
      } else {
        for (let page = 1; page <= 3 && listed.length < MAX_REPOS; page++) {
          const repos = await gh.repos(page);
          listed.push(...repos.filter((r) => !r.archived));
          if (repos.length < 100) break;
        }
      }
      const reached = listed.slice(0, MAX_REPOS);
      const seen = new Set(reached.map((r) => r.node_id));
      // Not being listed is not lost access: the listing is capped at the most recently pushed
      // repos, so a repo already known keeps being read, listed or not, and is revoked only when it
      // answers 404 or 403 (`syncRepo`). Named repos are each read by name, so one missing here is
      // no longer named or no longer readable.
      if (binding.repos) {
        for (const held of Object.values(progress.repos)) {
          if (!seen.has(held.nodeId) && !held.revoked) {
            await queue([{ change: 'channel-revoked', externalId: held.nodeId }]);
            held.revoked = true;
          }
        }
      }
      for (const repo of reached) {
        const held = progress.repos[repo.node_id];
        await queue([channelChange(repo)]);
        if (held) { Object.assign(held, { fullName: repo.full_name, revoked: false }); delete held.recheck; }
        else {
          progress.repos[repo.node_id] = {
            fullName: repo.full_name, nodeId: repo.node_id,
            issues: fromStart(binding.backfillFrom), comments: fromStart(binding.backfillFrom), reviewComments: fromStart(binding.backfillFrom),
            discussions: { since: binding.backfillFrom, after: null, newest: null, enabled: repo.has_discussions !== false }, reviews: [], caughtUp: false,
            stage: 'issues', syncedAt: null,
          };
        }
      }
      await flush();
      progress.checkedAt = new Date(started).toISOString();
      await save();
    }

    const live = Object.values(progress.repos).filter((r) => !r.revoked);
    const fresh = (r: RepoProgress) => (!!r.syncedAt && started - Date.parse(r.syncedAt) < FRESH_MS)
      || (!!r.failing && started < Date.parse(r.failing.until));
    const start = live.length ? progress.next % live.length : 0;
    for (let i = 0; i < live.length; i++) {
      const at = (start + i) % live.length;
      const repo = live[at]!;
      if (fresh(repo)) continue;
      // Moved on before the repo is read, so one that never finishes cannot starve the others.
      progress.next = at + 1;
      await save();
      checkTime();
      await syncRepo(repo);
      await save();
    }
    return { landed, complete: live.every((r) => r.revoked || fresh(r)) };
  } catch (error) {
    if (error instanceof OutOfBudget || error instanceof StopForNow || (error instanceof GithubError && error.rateLimited)) {
      await flush().catch(() => undefined);
      await save();
      return { landed, complete: false };
    }
    throw error;
  }

  /** One repo, from the stage it stopped at, as far as the call allows. */
  /**
   * One repo, stage by stage. A repo the token cannot read any more is revoked; one that fails some
   * other way (a 422, a 5xx) rests for {@link FAILING_REST_MS} while the others carry on. Only a
   * verdict on the token itself (401, out of requests) stops the call.
   */
  async function syncRepo(repo: RepoProgress): Promise<void> {
    const channel = repo.nodeId;
    try {
      if (repo.recheck) {
        const found = await gh.repo(repo.fullName);
        await queue([channelChange(found)]);
        await flush();
        delete repo.recheck;
        await save();
      }
      while (true) {
        checkTime();
        const stage = repo.stage ?? 'issues';
        try {
          if (stage === 'issues') await issuesStage(repo, channel);
          else if (stage === 'comments' || stage === 'reviewComments') await commentsStage(repo, channel, stage);
          else if (stage === 'reviews') await reviewsStage(repo, channel);
          else if (repo.discussions.enabled) await discussions(repo);
        } catch (error) {
          // 410: the repo has issues turned off (a fork, often). There is nothing in that stream.
          if (!(error instanceof GithubError && error.status === 410)) throw error;
          pending.length = 0;
        }
        const next = STAGES[STAGES.indexOf(stage) + 1];
        if (next) { repo.stage = next; await save(); continue; }
        Object.assign(repo, { stage: 'issues', caughtUp: true, syncedAt: new Date(now().getTime()).toISOString() });
        delete repo.failing;
        return;
      }
    } catch (error) {
      if (lostAccess(error)) {
        // The token cannot read this repo any more.
        pending.length = 0;
        await land([{ change: 'channel-revoked', externalId: channel }]);
        repo.revoked = true;
        delete repo.recheck;
        return;
      }
      if (error instanceof GithubError && !error.rateLimited && error.status !== 401) {
        pending.length = 0;
        repo.failing = { status: error.status, until: new Date(now().getTime() + FAILING_REST_MS).toISOString() };
        return;
      }
      throw error;
    }
  }

  /** Issues and pull requests, with their descriptions. */
  async function issuesStage(repo: RepoProgress, channel: string) {
    // An issue at the cursor itself was read last time; only one that changed since is re-read.
    const readBefore = repo.issues.since;
    for (;;) {
      checkTime();
      const page = await gh.issues(repo.fullName, repo.issues.since, repo.issues.page);
      const changes: Change[] = [];
      for (const issue of page) {
        changes.push(...issueChanges(channel, issue));
        if (issue.pull_request && !repo.reviews.includes(issue.number)) repo.reviews.push(issue.number);
      }
      await queue(changes, repo);
      await flush(repo);
      // Caught up: an issue that changed may have lost comments, so read them all again.
      if (repo.caughtUp) for (const issue of page) if (issue.updated_at > readBefore) await snapshot(repo, issue.number);
      if (page.length === 50) { repo.issues.page++; await save(); continue; }
      repo.issues = { since: page.at(-1)?.updated_at ?? repo.issues.since, page: 1 };
      return;
    }
  }

  /** Comments and review comments, read only once the threads they belong to have landed. */
  async function commentsStage(repo: RepoProgress, channel: string, stream: 'comments' | 'reviewComments') {
    const read = stream === 'comments' ? gh.issueComments : gh.reviewComments;
    const kind = stream === 'comments' ? 'comment' : 'review_comment';
    for (;;) {
      checkTime();
      const cursor = repo[stream];
      const page = await read(repo.fullName, cursor.since, cursor.page);
      await queue(page.map((c) => commentChange(channel, threadKey(numberFromUrl(kind === 'comment' ? c.issue_url : c.pull_request_url)), kind, c))
        .filter((c) => c.thread !== '#NaN'), repo);
      await flush(repo);
      if (page.length === 100) { cursor.page++; await save(); continue; }
      repo[stream] = { since: page.at(-1)?.updated_at ?? cursor.since, page: 1 };
      return;
    }
  }

  async function reviewsStage(repo: RepoProgress, channel: string) {
    while (repo.reviews.length) {
      checkTime();
      const number = repo.reviews[0]!;
      const reviews = await gh.reviews(repo.fullName, number).catch((e) => { if (e instanceof GithubError && e.status === 404) return []; throw e; });
      await queue(reviews.map((r) => reviewChange(channel, number, r)).filter((c): c is Change => !!c), repo);
      await flush(repo);
      repo.reviews.shift();
      await save();
    }
  }

  /** Every comment an issue has now; the landing erases the ones it no longer has. */
  async function snapshot(repo: RepoProgress, number: number) {
    const present: string[] = [];
    const changes: Change[] = [];
    for (let page = 1; page <= 3; page++) {
      const comments = await gh.commentsOf(repo.fullName, number, page);
      for (const c of comments) { present.push(c.node_id); changes.push(commentChange(repo.nodeId, threadKey(number), 'comment', c)); }
      if (comments.length < 100) {
        await queue([...changes, { change: 'thread-snapshot', channel: repo.nodeId, thread: threadKey(number), kinds: ['comment'], present }], repo);
        await flush(repo);
        return;
      }
    }
    // More than 300 comments: no snapshot, since a partial list would erase what it did not read.
    await queue(changes, repo);
    await flush(repo);
  }

  async function discussions(repo: RepoProgress) {
    const [owner, name] = repo.fullName.split('/');
    const d = repo.discussions;
    for (;;) {
      checkTime();
      const answer = await gh.graphql<{ repository: { hasDiscussionsEnabled: boolean; discussions: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: GqlDiscussion[] } } | null }>(
        DISCUSSIONS_QUERY, { owner, name, after: d.after },
      );
      const repository = answer.data?.repository;
      if (!repository || !repository.hasDiscussionsEnabled) { d.enabled = false; return; }
      let older = false;
      for (const node of repository.discussions.nodes) {
        if (node.updatedAt < d.since) { older = true; break; }
        if (!d.newest || node.updatedAt > d.newest) d.newest = node.updatedAt;
        const thread = `discussion:${node.number}`;
        const changes: Change[] = [
          { change: 'thread', channel: repo.nodeId, externalId: thread, kind: 'discussion', title: node.title.slice(0, 500), url: node.url, state: node.closed ? 'closed' : 'open' },
          { change: 'message', channel: repo.nodeId, thread, externalId: `body:${node.id}`, kind: 'description', ...gqlSender(node.author), body: bounded(node.body), bodyFormat: 'markdown', url: node.url, sentAt: node.createdAt, sourceUpdatedAt: node.updatedAt },
        ];
        const present: string[] = [];
        let whole = node.comments.totalCount <= node.comments.nodes.length;
        for (const c of node.comments.nodes) {
          present.push(c.id);
          changes.push({ change: 'message', channel: repo.nodeId, thread, externalId: c.id, kind: 'comment', ...gqlSender(c.author), body: bounded(c.body), bodyFormat: 'markdown', url: c.url, sentAt: c.createdAt, sourceUpdatedAt: c.updatedAt });
          if (c.replies.totalCount > c.replies.nodes.length) whole = false;
          for (const r of c.replies.nodes) {
            present.push(r.id);
            changes.push({ change: 'message', channel: repo.nodeId, thread, externalId: r.id, kind: 'reply', ...gqlSender(r.author), body: bounded(r.body), bodyFormat: 'markdown', url: r.url, sentAt: r.createdAt, sourceUpdatedAt: r.updatedAt });
          }
        }
        if (whole) changes.push({ change: 'thread-snapshot', channel: repo.nodeId, thread, kinds: ['comment', 'reply'], present });
        await queue(changes, repo);
      }
      await flush(repo);
      const { hasNextPage, endCursor } = repository.discussions.pageInfo;
      if (!older && hasNextPage) { d.after = endCursor; continue; }
      // The walk reached what it had read before: next time, stop at the newest seen now.
      Object.assign(d, { since: d.newest ?? d.since, after: null, newest: null });
      return;
    }
  }
}
