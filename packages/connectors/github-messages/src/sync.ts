/**
 * A person's GitHub conversations, copied into their Canopy inbox: every issue, pull request and
 * discussion in the repos their token can read, with its description, comments, reviews and review
 * comments (`documentation/planning/communication-sources.md` §5).
 *
 * - **The token is the person's**, so what lands is what they can read and nothing more. A repo's
 *   visibility becomes the channel's audience, and a repo the token can no longer read is revoked,
 *   which erases what was copied from it.
 * - **Resumable.** Every stream reads in `updated` order from a cursor kept in connector state. The
 *   cursor is the last time read, not a page number, so an item edited mid-walk (which moves to the
 *   end) cannot push an unread one back onto a page already read. A call stops at
 *   {@link OUTBOUND_BUDGET} requests, at {@link CALL_MS}, or when GitHub says the token is out of
 *   requests, and the next call carries on where it stopped. Everything landed is keyed on GitHub's
 *   ids, so reading something twice writes nothing twice.
 * - **Threads first.** A repo's comments are read only once its issues have caught up, so a
 *   comment's thread has landed. One that has not (an old issue whose comment was edited) is
 *   reported by the landing, and the issue is fetched and landed before the comment is sent again.
 * - **Deletes.** GitHub's lists do not report a deleted comment. Once a repo has caught up, an issue
 *   that changed has its comments read again and sent as a snapshot, and what is no longer there is
 *   erased; only an answer read in one request is a snapshot, since pages read apart can shift under
 *   a delete. A whole repo the token lost is revoked, and only a repo: a stream the token may not
 *   read (pull requests without that permission, say) is skipped, never taken for the repo lost.
 * - **Identity.** A repo is its node id, not its name. One not in the latest listing is found again
 *   by that id before it is read, so a renamed repo whose old name was taken by another is not read
 *   under the old one.
 * - **Nothing is logged** but counts and GitHub's status codes.
 */
import type { ScopedConnectionContext } from '@substrat-run/kernel';
import {
  createGithubClient, GithubError, graphqlFailure, OutOfBudget,
  type GithubClient, type GithubComment, type GithubIssue, type GithubRepo, type GithubReview, type GithubUser,
} from './client.js';
import type { MessageEvent } from './events.js';
import { LIST_PAGES, ownerOf, provenOwner, type GithubCoverage, type GithubOwner } from './token.js';

/** Requests one call makes; the platform records at most 100 outbound uses. */
export const OUTBOUND_BUDGET = 90;
/** How long one call goes on, well inside the platform's 15-minute lease on a binding. */
export const CALL_MS = 10 * 60 * 1000;
export const DEFAULT_BACKFILL_DAYS = 90;
export const MAX_REPOS = 50;
/** How often the repo list and the account are read again. */
const RELIST_MS = 24 * 60 * 60 * 1000;
/** How often while the token reads no repo at all: it may be waiting for an organization to approve it. */
export const RELIST_EMPTY_MS = 10 * 60 * 1000;
/** Pages of a hundred listed to find the repos of one owner among everything the token lists. */
const OWNER_PAGES = 10;
const BATCH = 100;
const BODY_MAX = 65_536;

export interface GithubSyncOptions { apiBase?: string; now?: () => Date; budget?: number }
export interface GithubSyncResult { landed: number; complete: boolean }

/** What a binding holds: which repos (all the token reads when absent) and how far back. */
export interface GithubBinding {
  repos?: string[]; backfillFrom: string;
  /**
   * What the connect learned about the token, kept with the binding because the platform answers a
   * binding's options and nothing else about it. Never the token. Absent on a binding from before
   * tokens were told apart by owner, until `bind` is asked again.
   */
  account?: string; user?: string; coverage?: Exclude<GithubCoverage, null>;
  /** Who said which owner it is: GitHub's private repositories, or the person. */
  coverageBy?: 'token' | 'person';
  expiresAt?: string | null;
  /** When this token was given. A new one is asked at once what it reads. */
  tokenAt?: string;
}

type Change = MessageEvent;
type LandAnswer = { applied: number; ignored: number; missing?: { channel: string; thread: string }[] };

interface Stream { since: string; page: number }
interface RepoProgress {
  fullName: string; nodeId: string;
  issues: Stream; comments: Stream; reviewComments: Stream;
  /** Discussions are read newest first until `since`, which then moves to the newest seen. */
  discussions: { since: string; after: string | null; newest: string | null; enabled: boolean };
  /** Pull requests whose reviews are still to be read, and the page the first of them is at. */
  reviews: number[];
  reviewPage?: number;
  /** Issues whose comments are to be read again for deletes, one request each. */
  snapshots?: number[];
  /** Streams the token may not read here, and until when they are left alone. */
  denied?: Partial<Record<Stage, string>>;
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
   * Known from before a reconnect (the new token may read less) or not in the latest listing. The repo
   * is found by its node id before anything else: one the token cannot reach is revoked, and one it
   * can gets its current name and its channel back.
   */
  recheck?: boolean;
}
interface Progress {
  user?: { id: number; login: string; name: string | null };
  checkedAt?: string;
  repos: Record<string, RepoProgress>;
  /** Where the next call starts, round robin, so one busy repo does not starve the rest. */
  next: number;
  /** Named repos whose lookup failed for some other reason than access: tried again once rested. */
  retryNames?: { name: string; until: string }[];
  /**
   * The binding's `backfillFrom` this progress was made for. Every connect binds a new one, so a
   * person who disconnected (and had their messages erased) and connected again is read from the
   * start, not from where the old binding stopped.
   */
  backfillFrom?: string;
  /** The binding's `tokenAt` the repo list was read with. */
  tokenAt?: string;
}

const PROGRESS_KEY = 'github:progress';
const STAGES = ['issues', 'snapshots', 'comments', 'reviewComments', 'reviews', 'discussions'] as const;
type Stage = (typeof STAGES)[number];
/** A repo read this recently is fresh: a pass over quiet repos costs nothing. */
export const FRESH_MS = 2 * 60 * 1000;

/** How long a repo that keeps failing rests before it is tried again. */
export const FAILING_REST_MS = 60 * 60 * 1000;
/** Further GraphQL reads one discussion may take for its comments and replies past the first answer. */
export const DISCUSSION_MORE = 6;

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
/** A failure that says nothing about the token: a 5xx, a 422. Rested and tried again. */
const transient = (e: unknown) => e instanceof GithubError && !e.rateLimited && e.status !== 401 && !lostAccess(e);
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Where a stream's cursor goes after a page. Keyset on `updated_at`: the next read starts at the last
 * time read (whatever is at that time is read again and lands as the same rows), so nothing moves
 * from an unread page to a read one. Only a full page all at the time it started from moves by page.
 */
function advance(cursor: Stream, page: { updated_at: string }[], full: boolean): { next: Stream; done: boolean } {
  const last = page.at(-1)?.updated_at;
  if (!full) return { next: { since: last && last > cursor.since ? last : cursor.since, page: 1 }, done: true };
  if (last && last > cursor.since) return { next: { since: last, page: 1 }, done: false };
  return { next: { since: cursor.since, page: cursor.page + 1 }, done: false };
}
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
  return { ...(repos ? { repos: [...new Set(repos as string[])] } : {}), backfillFrom, ...tokenNotes(options) };
}

/** What a connect noted about the token, as far as it reads. */
function tokenNotes(options: Record<string, unknown>): Omit<GithubBinding, 'repos' | 'backfillFrom'> {
  const text = (v: unknown) => (typeof v === 'string' && v.length > 0 && v.length <= 200 ? v : undefined);
  const instant = (v: unknown) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : undefined);
  const owner = options.coverage as Partial<GithubOwner> | 'all' | undefined;
  const coverage = owner === 'all' ? owner : owner && text(owner.id) && text(owner.login) ? { id: owner.id!, login: owner.login! } : undefined;
  const account = text(options.account), user = text(options.user), tokenAt = instant(options.tokenAt), expiresAt = instant(options.expiresAt);
  return {
    ...(account ? { account } : {}), ...(user ? { user } : {}), ...(tokenAt ? { tokenAt } : {}), ...(expiresAt ? { expiresAt } : {}),
    ...(coverage ? { coverage, coverageBy: options.coverageBy === 'person' ? 'person' : 'token' } : {}),
  };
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
          pageInfo { hasNextPage endCursor }
          nodes {
            id body url createdAt updatedAt author { login ... on User { databaseId } }
            replies(first: 30) { pageInfo { hasNextPage endCursor } nodes { id body url createdAt updatedAt author { login ... on User { databaseId } } } }
          }
        }
      }
    }
  }
}`;
const MORE_COMMENTS_QUERY = `query($id: ID!, $after: String) {
  node(id: $id) {
    ... on Discussion {
      comments(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id body url createdAt updatedAt author { login ... on User { databaseId } }
          replies(first: 30) { pageInfo { hasNextPage endCursor } nodes { id body url createdAt updatedAt author { login ... on User { databaseId } } } }
        }
      }
    }
  }
}`;
const MORE_REPLIES_QUERY = `query($id: ID!, $after: String) {
  node(id: $id) {
    ... on DiscussionComment {
      replies(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id body url createdAt updatedAt author { login ... on User { databaseId } } } }
    }
  }
}`;
/** A repo by its node id: its current name, or nothing when the token cannot read it. */
const REPO_BY_ID_QUERY = `query($id: ID!) {
  node(id: $id) { ... on Repository { id nameWithOwner url isPrivate visibility hasDiscussionsEnabled isArchived } }
}`;
type GqlRepo = { id: string; nameWithOwner: string; url: string; isPrivate: boolean; visibility: string; hasDiscussionsEnabled: boolean; isArchived: boolean };
type GqlAuthor = { login: string; databaseId?: number | null } | null;
type GqlComment = { id: string; body: string; url: string; createdAt: string; updatedAt: string; author: GqlAuthor };
type GqlPage = { hasNextPage: boolean; endCursor: string | null };
type GqlTopComment = GqlComment & { replies: { pageInfo: GqlPage; nodes: GqlComment[] } };
type GqlDiscussion = GqlComment & {
  number: number; title: string; closed: boolean;
  comments: { pageInfo: GqlPage; nodes: GqlTopComment[] };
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
  if (progress.tokenAt !== binding.tokenAt) {
    // A renewed token: what it reads is asked at once, and what the old one was refused is tried
    // again. Where each repo was read up to stays, so nothing is read from the start.
    if (binding.tokenAt) progress.tokenAt = binding.tokenAt; else delete progress.tokenAt;
    delete progress.checkedAt;
    for (const repo of Object.values(progress.repos)) { delete repo.denied; delete repo.failing; }
  }
  const owner = binding.coverage && binding.coverage !== 'all' ? binding.coverage : null;
  const save = () => ctx.state.put(PROGRESS_KEY, progress);
  let landed = 0;

  const pending: Change[] = [];
  const land = async (changes: Change[]): Promise<LandAnswer> => {
    const answer = await ctx.land<LandAnswer>({ connectionId: ctx.connection.id, changes });
    landed += answer.applied;
    return answer;
  };
  /**
   * Lands what is queued. A message whose thread has not landed gets its issue fetched, and each
   * issue lands as soon as it is fetched, so a call that runs out keeps every thread it repaired.
   * The messages are then sent again, never more than {@link BATCH} at a time.
   */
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
        if (!issue) continue;
        await land(issueChanges(channel, issue));
        again.push(...batch.filter((c) => 'thread' in c && c.channel === channel && c.thread === thread));
      }
      for (let i = 0; i < again.length; i += BATCH) await land(again.slice(i, i + BATCH));
    }
  };
  const queue = async (changes: Change[], repo?: RepoProgress) => {
    pending.push(...changes);
    if (pending.length >= BATCH) await flush(repo);
  };
  const checkTime = () => { if (now().getTime() - started > CALL_MS) throw new StopForNow(); };
  const later = (ms: number) => new Date(now().getTime() + ms).toISOString();

  /** A repo the listing (or a lookup) answered: its channel, and progress kept or begun. */
  const adopt = async (repo: GithubRepo) => {
    await queue([channelChange(repo)]);
    const held = progress.repos[repo.node_id];
    // One that was lost is read from the start of the window again: losing it erased what was read.
    if (held && !held.revoked) {
      held.fullName = repo.full_name;
      // Discussions turned on since are read from now on; turned off, the stage is skipped.
      held.discussions.enabled = repo.has_discussions !== false;
      delete held.recheck;
      return;
    }
    progress.repos[repo.node_id] = {
      fullName: repo.full_name, nodeId: repo.node_id,
      issues: fromStart(binding.backfillFrom), comments: fromStart(binding.backfillFrom), reviewComments: fromStart(binding.backfillFrom),
      discussions: { since: binding.backfillFrom, after: null, newest: null, enabled: repo.has_discussions !== false }, reviews: [], caughtUp: false,
      stage: 'issues', syncedAt: null,
    };
  };
  const revoke = async (held: RepoProgress) => {
    pending.length = 0;
    await land([{ change: 'channel-revoked', externalId: held.nodeId }]);
    held.revoked = true;
    delete held.recheck;
  };
  /** A repo by its node id, whatever it is called now. Throws a 404 when the token cannot read it. */
  const byId = async (nodeId: string): Promise<GithubRepo> => {
    const answer = await gh.graphql<{ node: GqlRepo | null }>(REPO_BY_ID_QUERY, { id: nodeId });
    const found = answer.data?.node;
    if (!found?.nameWithOwner) throw graphqlFailure(answer.errors);
    return {
      node_id: found.id, full_name: found.nameWithOwner, html_url: found.url, private: found.isPrivate,
      visibility: found.visibility.toLowerCase(), has_discussions: found.hasDiscussionsEnabled, archived: found.isArchived,
    };
  };
  /** A named repo looked up by name: found, gone (`null`), or failing for now (`'later'`). */
  const named = async (name: string): Promise<GithubRepo | null | 'later'> => {
    try { return await gh.repo(name); } catch (e) {
      if (lostAccess(e)) return null;
      if (transient(e)) return 'later';
      throw e;
    }
  };

  const identify = async () => {
    const user = await gh.user();
    progress.user = { id: user.id, login: user.login, name: user.name ?? null };
    await land([{ change: 'source', accountRef: String(user.id), accountLabel: (owner ? `@${user.login} · ${owner.login}` : `@${user.login}`).slice(0, 200), receiverRef: String(user.id), receiverName: user.name || user.login }]);
  };

  try {
    // Known to be for another owner than the person named (`bind`): it is said whose account it is, and
    // no repo is read until the token is replaced, not even a public one of the owner named.
    if (ctx.scope.options.otherOwner) {
      if (!progress.user) { await identify(); await save(); }
      return { landed, complete: true };
    }
    // ── Who the token is, and which repos it reads, once a day ──
    const reads = Object.values(progress.repos).some((r) => !r.revoked);
    const stale = !progress.checkedAt || started - Date.parse(progress.checkedAt) > (reads ? RELIST_MS : RELIST_EMPTY_MS);
    if (stale) {
      await identify();
      const listed: GithubRepo[] = [];
      /** What GitHub shows before it is narrowed to the owner: what tells whose token it is. */
      const shown: GithubRepo[] = [];
      const retry: string[] = [];
      if (binding.repos) {
        // Each name is looked up on its own: one failing for now does not stop the others, and is
        // tried again later rather than taken for gone.
        for (const name of binding.repos) {
          const repo = await named(name);
          if (repo === 'later') retry.push(name);
          else if (repo) listed.push(repo);
        }
        progress.retryNames = retry.map((name) => ({ name, until: later(FAILING_REST_MS) }));
      } else {
        // A token for one owner reads that owner's repos. Others it lists are public ones, which any
        // token reads: they are not what the person connected, so they are not started here.
        for (let page = 1; page <= (owner ? OWNER_PAGES : 3) && listed.length < MAX_REPOS; page++) {
          const repos = await gh.repos(page);
          if (page <= LIST_PAGES) shown.push(...repos);
          listed.push(...repos.filter((r) => !r.archived && (!owner || ownerOf(r)?.id === owner.id)));
          if (repos.length < 100) break;
        }
      }
      // The person named the owner while GitHub showed nothing private. Now it does: if it is another's,
      // nothing is read. The failed read is what has the app bind again, which notes whose it is.
      const proven = owner && binding.coverageBy === 'person' ? provenOwner(binding.repos ? listed : shown) : null;
      if (proven && proven.id !== owner!.id) throw new Error('GitHub shows this token is for another owner than the one it was connected for.');
      const reached = listed.slice(0, MAX_REPOS);
      const seen = new Set(reached.map((r) => r.node_id));
      for (const held of Object.values(progress.repos)) {
        if (seen.has(held.nodeId) || held.revoked) continue;
        if (binding.repos) {
          // Named repos are each read by name, so one missing here is no longer named or no longer
          // readable; one whose lookup failed for now is neither.
          if (retry.some((name) => sameName(name, held.fullName))) continue;
          await queue([{ change: 'channel-revoked', externalId: held.nodeId }]);
          held.revoked = true;
        } else {
          // Not being listed is not lost access: the listing is capped at the most recently pushed
          // repos. It is found again by its id before it is read (`syncRepo`).
          held.recheck = true;
        }
      }
      for (const repo of reached) await adopt(repo);
      await flush();
      progress.checkedAt = new Date(started).toISOString();
      await save();
    } else if (progress.retryNames?.length) {
      const due = progress.retryNames.filter((r) => started >= Date.parse(r.until));
      for (const retry of due) {
        const repo = await named(retry.name);
        if (repo === 'later') { retry.until = later(FAILING_REST_MS); continue; }
        progress.retryNames = progress.retryNames.filter((r) => r !== retry);
        if (repo) await adopt(repo);
        else for (const held of Object.values(progress.repos)) if (!held.revoked && sameName(held.fullName, retry.name)) await revoke(held);
        await flush();
        await save();
      }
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
    await flush();
    return { landed, complete: live.every((r) => r.revoked || fresh(r)) };
  } catch (error) {
    if (error instanceof OutOfBudget || error instanceof StopForNow || (error instanceof GithubError && error.rateLimited)) {
      await flush().catch(() => undefined);
      await save();
      return { landed, complete: false };
    }
    throw error;
  }

  /**
   * One repo, stage by stage, from the stage it stopped at. A repo the token cannot read any more is
   * revoked; one that fails some other way (a 422, a 5xx) rests for {@link FAILING_REST_MS} while the
   * others carry on. Only a verdict on the token itself (401, out of requests) stops the call.
   */
  async function syncRepo(repo: RepoProgress): Promise<void> {
    const channel = repo.nodeId;
    try {
      if (repo.recheck) {
        const found = await byId(repo.nodeId);
        await adopt(found);
        await flush();
        await save();
      }
      while (true) {
        checkTime();
        const stage = repo.stage ?? 'issues';
        const deniedUntil = repo.denied?.[stage];
        if (!deniedUntil || started >= Date.parse(deniedUntil)) {
          try {
            if (stage === 'issues') await issuesStage(repo, channel);
            else if (stage === 'snapshots') await snapshotsStage(repo);
            else if (stage === 'comments' || stage === 'reviewComments') await commentsStage(repo, channel, stage);
            else if (stage === 'reviews') await reviewsStage(repo, channel);
            else if (repo.discussions.enabled) await discussions(repo);
            if (repo.denied?.[stage]) delete repo.denied[stage];
          } catch (error) {
            pending.length = 0;
            // 410: the repo has issues turned off (a fork, often). There is nothing in that stream.
            if (error instanceof GithubError && error.status === 410) { /* next stage */ }
            else if (lostAccess(error)) {
              // Refused one stream: the token may lack that permission (pull requests, discussions)
              // while still reading the repo. Only a repo its id no longer finds is lost; byId throws
              // that 404 to the catch below. A stream refused is left alone until the next relist.
              await adopt(await byId(repo.nodeId));
              repo.denied = { ...repo.denied, [stage]: later(RELIST_MS) };
            } else throw error;
          }
        }
        const next = STAGES[STAGES.indexOf(stage) + 1];
        if (next) { repo.stage = next; await save(); continue; }
        Object.assign(repo, { stage: 'issues', caughtUp: true, syncedAt: new Date(now().getTime()).toISOString() });
        delete repo.failing;
        return;
      }
    } catch (error) {
      if (lostAccess(error)) { await revoke(repo); return; }
      if (transient(error)) {
        pending.length = 0;
        repo.failing = { status: (error as GithubError).status, until: later(FAILING_REST_MS) };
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
      // Caught up: an issue that changed may have lost comments. Its comments are read again in the
      // next stage, one issue at a time, so a call that runs out picks up from the next one.
      if (repo.caughtUp) {
        const snapshots = (repo.snapshots ??= []);
        for (const issue of page) if (issue.updated_at > readBefore && !snapshots.includes(issue.number)) snapshots.push(issue.number);
      }
      const { next, done } = advance(repo.issues, page, page.length === 50);
      repo.issues = next;
      await save();
      if (done) return;
    }
  }

  async function snapshotsStage(repo: RepoProgress) {
    const snapshots = repo.snapshots ?? [];
    while (snapshots.length) {
      checkTime();
      await snapshot(repo, snapshots[0]!);
      snapshots.shift();
      await save();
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
      const { next, done } = advance(cursor, page, page.length === 100);
      repo[stream] = next;
      await save();
      if (done) return;
    }
  }

  /** Each pull request's reviews, every page of them, before it leaves the queue. */
  async function reviewsStage(repo: RepoProgress, channel: string) {
    while (repo.reviews.length) {
      checkTime();
      const number = repo.reviews[0]!;
      const page = repo.reviewPage ?? 1;
      const reviews = await gh.reviews(repo.fullName, number, page).catch((e) => { if (e instanceof GithubError && e.status === 404) return []; throw e; });
      await queue(reviews.map((r) => reviewChange(channel, number, r)).filter((c): c is Change => !!c), repo);
      await flush(repo);
      if (reviews.length === 100) { repo.reviewPage = page + 1; await save(); continue; }
      repo.reviews.shift();
      delete repo.reviewPage;
      await save();
    }
  }

  /**
   * Every comment an issue has now, and the landing erases the ones it no longer has. Only an answer
   * that came in one request is a snapshot: pages read apart can shift under a delete, so a comment
   * still there could look gone. A longer thread lands what was read and erases nothing.
   */
  async function snapshot(repo: RepoProgress, number: number) {
    const comments = await gh.commentsOf(repo.fullName, number, 1).catch((e) => {
      // The issue itself is gone (deleted, or moved away): there is nothing to compare with.
      if (e instanceof GithubError && (e.status === 404 || e.status === 410)) return null;
      throw e;
    });
    if (!comments) return;
    const changes: Change[] = comments.map((c) => commentChange(repo.nodeId, threadKey(number), 'comment', c));
    if (comments.length < 100) changes.push({ change: 'thread-snapshot', channel: repo.nodeId, thread: threadKey(number), kinds: ['comment'], present: comments.map((c) => c.node_id) });
    await queue(changes, repo);
    await flush(repo);
  }

  /**
   * A discussion's comments and replies past the first answer, cursor by cursor, up to
   * {@link DISCUSSION_MORE} further reads. `whole` says everything was read, so a snapshot may erase.
   */
  async function restOf(node: GqlDiscussion): Promise<{ comments: GqlTopComment[]; replies: Map<string, GqlComment[]>; whole: boolean }> {
    let more = 0;
    const comments = [...node.comments.nodes];
    let page = node.comments.pageInfo;
    while (page.hasNextPage) {
      if (more++ >= DISCUSSION_MORE) return { comments, replies: new Map(comments.map((c) => [c.id, c.replies.nodes])), whole: false };
      const answer = await gh.graphql<{ node: { comments?: { pageInfo: GqlPage; nodes: GqlTopComment[] } } | null }>(MORE_COMMENTS_QUERY, { id: node.id, after: page.endCursor });
      const next = answer.data?.node?.comments;
      if (!next) throw graphqlFailure(answer.errors);
      comments.push(...next.nodes);
      page = next.pageInfo;
    }
    const replies = new Map<string, GqlComment[]>();
    let whole = true;
    for (const comment of comments) {
      const list = [...comment.replies.nodes];
      replies.set(comment.id, list);
      let at = comment.replies.pageInfo;
      while (at.hasNextPage) {
        if (more++ >= DISCUSSION_MORE) { whole = false; break; }
        const answer = await gh.graphql<{ node: { replies?: { pageInfo: GqlPage; nodes: GqlComment[] } } | null }>(MORE_REPLIES_QUERY, { id: comment.id, after: at.endCursor });
        const next = answer.data?.node?.replies;
        if (!next) throw graphqlFailure(answer.errors);
        list.push(...next.nodes);
        at = next.pageInfo;
      }
    }
    return { comments, replies, whole };
  }

  async function discussions(repo: RepoProgress) {
    const [owner, name] = repo.fullName.split('/');
    const d = repo.discussions;
    for (;;) {
      checkTime();
      const answer = await gh.graphql<{ repository: { hasDiscussionsEnabled: boolean; discussions: { pageInfo: GqlPage; nodes: GqlDiscussion[] } } | null }>(
        DISCUSSIONS_QUERY, { owner, name, after: d.after },
      );
      const repository = answer.data?.repository;
      // No repository is a failure (rate limits are thrown by the client), never "no discussions".
      if (!repository) throw graphqlFailure(answer.errors);
      if (!repository.hasDiscussionsEnabled) { d.enabled = false; return; }
      let older = false;
      for (const node of repository.discussions.nodes) {
        if (node.updatedAt < d.since) { older = true; break; }
        if (!d.newest || node.updatedAt > d.newest) d.newest = node.updatedAt;
        const thread = `discussion:${node.number}`;
        const changes: Change[] = [
          { change: 'thread', channel: repo.nodeId, externalId: thread, kind: 'discussion', title: node.title.slice(0, 500), url: node.url, state: node.closed ? 'closed' : 'open' },
          { change: 'message', channel: repo.nodeId, thread, externalId: `body:${node.id}`, kind: 'description', ...gqlSender(node.author), body: bounded(node.body), bodyFormat: 'markdown', url: node.url, sentAt: node.createdAt, sourceUpdatedAt: node.updatedAt },
        ];
        const { comments, replies, whole } = await restOf(node);
        const present: string[] = [];
        for (const c of comments) {
          present.push(c.id);
          changes.push({ change: 'message', channel: repo.nodeId, thread, externalId: c.id, kind: 'comment', ...gqlSender(c.author), body: bounded(c.body), bodyFormat: 'markdown', url: c.url, sentAt: c.createdAt, sourceUpdatedAt: c.updatedAt });
          for (const r of replies.get(c.id) ?? []) {
            present.push(r.id);
            changes.push({ change: 'message', channel: repo.nodeId, thread, externalId: r.id, kind: 'reply', ...gqlSender(r.author), body: bounded(r.body), bodyFormat: 'markdown', url: r.url, sentAt: r.createdAt, sourceUpdatedAt: r.updatedAt });
          }
        }
        if (whole) changes.push({ change: 'thread-snapshot', channel: repo.nodeId, thread, kinds: ['comment', 'reply'], present });
        // The thread lands before its messages, a batch at a time, and the snapshot last.
        await queue(changes, repo);
      }
      await flush(repo);
      const { hasNextPage, endCursor } = repository.discussions.pageInfo;
      if (!older && hasNextPage) { d.after = endCursor; await save(); continue; }
      // The walk reached what it had read before: next time, stop at the newest seen now.
      Object.assign(d, { since: d.newest ?? d.since, after: null, newest: null });
      return;
    }
  }
}
