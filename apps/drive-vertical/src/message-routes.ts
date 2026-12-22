import type { Context, Env, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { connectionId as connectionIdSchema } from '@substrat-run/contracts';
import type { FetchLike, ScopeStub } from '@substrat-run/kernel';
import { bindConnection, ConnectionRequestError, listBindings, syncConnections, unbindConnection, upsertConnection } from '@substrat-run/vertical-host';
import { FeedError, feedAddress, FEED_MESSAGES_PROVIDER, findFeed, shortId } from '@canopy/connector-feed';
import { describeGithubToken, GITHUB_MESSAGES_PROVIDER } from '@canopy/connector-github-messages';
import { SLACK_MESSAGES_PROVIDER, whoIsSlack } from '@canopy/connector-slack-messages';
import { heldOf, planGithubConnect, statusOf, type GithubAccountStatus, type GithubHeld } from './github-accounts.js';
import type { SourceRelay } from './source-routes.js';

/** A person's inbox: the scope their GitHub and Slack conversations land in. `scope` is null while it is still being made. */
export interface InboxAccess { slug: string; scope: ScopeStub | null; relay: () => SourceRelay }

/** One connected account, as `drive/message-sources` answers it. */
export interface MessageSource {
  id: string; connection_id: string; provider: string;
  account_ref: string | null; account_label: string | null; receiver_ref: string | null; receiver_name: string | null;
  state: string; backfill_from: string | null; connected_at: string; disconnected_at: string | null; erased_at: string | null; last_landed_at: string | null;
  channels: number; private_channels: number; threads: number; messages: number; shown_elsewhere: number;
}

/** What one poll of a source did; see `SourceSyncOutcome` for a space's source. */
export interface MessageSyncOutcome { sourceId: string; outcome: 'landed' | 'unchanged' | 'failed' | 'in-progress' | 'recent'; error?: string }

/** How far back a first read goes when the person does not say. */
export const DEFAULT_BACKFILL_DAYS = 90;

const githubConnectInput = z.object({
  // A token that acts as the person: a fine-grained PAT (github_pat_), a classic PAT (ghp_) or a
  // GitHub App user token (ghu_). An installation token (ghs_) acts as the app, not as the person,
  // so it could read what the person cannot: refused (communication-sources.md §5).
  token: z.string().trim().min(20).max(400).regex(/^[A-Za-z0-9_]+$/).refine((t) => !t.startsWith('ghs_'), 'installation'),
  backfillDays: z.number().int().min(1).max(365).optional(),
  // The person's answers, when GitHub does not say enough about the token (`GithubAnswer`).
  owner: z.string().trim().regex(/^@?[A-Za-z0-9](?:[A-Za-z0-9-]|_){0,99}$/).transform((o) => o.replace(/^@/, '')).optional(),
  replaces: z.string().min(1).max(200).optional(),
  confirmed: z.boolean().optional(),
  separate: z.boolean().optional(),
  repos: z.array(z.string().regex(/^[\w.-]+\/[\w.-]+$/)).max(50).optional(),
});

const slackConnectInput = z.object({
  botToken: z.string().trim().regex(/^xoxb-[A-Za-z0-9-]{10,400}$/),
  userToken: z.string().trim().regex(/^xoxp-[A-Za-z0-9-]{10,400}$/).optional().or(z.literal('').transform(() => undefined)),
  backfillDays: z.number().int().min(1).max(365).default(DEFAULT_BACKFILL_DAYS),
});
const GITHUB_UNREACHABLE = 'Could not reach GitHub to check this token. Try again in a moment.';
const GITHUB_REFUSES = 'GitHub refuses this token: it has expired or was revoked. Replace it in Connections.';
type MessageProvider = typeof GITHUB_MESSAGES_PROVIDER | typeof SLACK_MESSAGES_PROVIDER | typeof FEED_MESSAGES_PROVIDER;

/**
 * Connect a person's GitHub and Slack to their inbox, disconnect them, and sync them now
 * (`documentation/planning/communication-sources.md`).
 *
 * The inbox is a scope only its person is the owner of; every message read goes to it with the
 * generated client (`x-site: <inbox slug>`), where `drive/*-message*` decide who may read what. These
 * routes only do what module code cannot: reach the platform's connection relay, and ask the
 * provider whose account a token is before it is stored, so each account is its own connection.
 */
export function mountMessages<E extends Env>(
  app: Hono<E>,
  deps: {
    /** The caller's own inbox, or null when they have none yet. */
    inbox: (c: Context<E>) => Promise<InboxAccess | null>;
    /** Ask for the caller's inbox to be made; the worker refuses whoever may not create a space. */
    createInbox: (c: Context<E>) => Promise<{ slug: string }>;
    /** How a connect asks the provider who a token is (`api.github.com`, `slack.com`): the worker's own fetch. */
    outbound: FetchLike;
    /** The time, in ms, a connect's read window counts back from. */
    now: () => number;
  },
) {
  const ready = async (c: Context<E>) => {
    const inbox = await deps.inbox(c);
    if (!inbox) throw new HTTPException(404, { message: 'Make your inbox first.' });
    if (!inbox.scope) throw new HTTPException(409, { message: 'Your inbox is still being made. Try again in a moment.' });
    return { ...inbox, scope: inbox.scope };
  };
  const daysAgo = (days: number) => new Date(deps.now() - days * 86_400_000).toISOString();
  const sourcesOf = async (scope: ScopeStub) => (await scope.invoke<{ sources: MessageSource[] }>('drive/message-sources', {})).sources;

  app.get('/api/messages/inbox', async (c) => {
    const inbox = await deps.inbox(c);
    return c.json({ inbox: inbox ? { slug: inbox.slug, ready: inbox.scope !== null } : null });
  });

  app.post('/api/messages/inbox', async (c) => {
    const inbox = await deps.inbox(c);
    if (inbox?.scope) return c.json({ inbox: { slug: inbox.slug, ready: true } });
    // Not made yet, or never: asking again for the same address is safe. The platform request is made
    // again only when the last one failed, so one still under way is not asked for twice.
    const made = await deps.createInbox(c);
    return c.json({ inbox: { slug: made.slug, ready: false } }, 202);
  });

  /**
   * Store a token the provider has just named the account of, record the source, and bind it. The
   * account keys the platform connection, so a second account is a second connection rather than a
   * new token on the first, and connecting the same one again replaces its token. `backfillFrom` is
   * the window to read from: a connection whose window does not change is not read from the start.
   */
  async function connect(c: Context<E>, input: { provider: MessageProvider; accountRef: string; label: string; secret: Record<string, string>; backfillFrom: string; options?: Record<string, unknown> }) {
    const { scope, relay } = await ready(c);
    const { principal } = await scope.invoke<{ principal: string }>('drive/source-access');
    const access = relay();
    const { connectionId } = await relayed(() => upsertConnection({
      ...access, provider: input.provider, owner: 'scope', label: input.label.slice(0, 200),
      externalAccountRef: input.accountRef, secret: input.secret, createdBy: principal,
    }));
    const before = (await sourcesOf(scope)).find((s) => s.connection_id === connectionId);
    const { backfillFrom } = input;
    // Recorded before the binding, so the first sweep finds the source it lands into.
    const source = await scope.invoke<MessageSource>('drive/add-message-source', { connectionId, provider: input.provider, backfillFrom });
    try {
      await relayed(() => bindConnection({ ...access, connectionId, options: { backfillFrom, ...input.options }, boundBy: principal }));
    } catch (error) {
      // A source made by this request goes again. One that was disconnected goes back to how it was:
      // disconnected, with what it kept (or erased, as it was). One already active stays as it is.
      if (!before) await scope.invoke('drive/remove-message-source', { sourceId: source.id }).catch(() => {});
      else if (before.state !== 'active') await scope.invoke('drive/remove-message-source', { sourceId: source.id, keep: !before.erased_at }).catch(() => {});
      // The platform is reading this account at this moment, and a binding is not changed mid-read.
      if (error instanceof HTTPException && /bind again shortly/.test(error.message)) {
        throw new HTTPException(503, { message: 'Canopy is reading this account right now. Try again in a minute.' });
      }
      throw error;
    }
    background(c, syncConnections({ ...access, provider: input.provider }).catch(() => {}));
    return source;
  }

  app.post('/api/messages/github', async (c) => {
    await ready(c);
    const input = githubConnectInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) {
      const installation = input.error.issues.some((i) => i.message === 'installation');
      throw new HTTPException(400, { message: installation
        ? 'That is a GitHub App installation token, which acts as the app rather than as you. Paste a token that acts as you.'
        : 'Paste a GitHub access token, and up to 50 repositories as owner/name.' });
    }
    const { token, backfillDays, repos, ...answer } = input.data;
    // Who and what the token is, asked before anything is stored.
    const described = await describeGithubToken(token, { fetch: deps.outbound });
    if (!described.ok) {
      throw new HTTPException(described.refused ? 422 : 503, { message: described.refused ? 'GitHub refused this token.' : GITHUB_UNREACHABLE });
    }
    const { facts } = described;
    let accounts = await githubAccounts(c);
    // A connection from before owners were noted is asked about with its own token first, so a person
    // is only asked what GitHub cannot say.
    const unknown = accounts.held.filter((h) => !h.coverage && !h.options.refusedAt && (h.user === null || h.user === facts.user.id));
    for (const h of unknown) await checkGithub(c, h);
    if (unknown.length) accounts = await githubAccounts(c);
    const plan = await planGithubConnect(facts, answer, accounts.held, token, deps.outbound)
      .catch(() => { throw new HTTPException(503, { message: GITHUB_UNREACHABLE }); });
    if ('refuse' in plan) throw new HTTPException(plan.status, { message: plan.refuse });
    if ('ask' in plan) return c.json(plan, 202);
    // A renewal goes on from where the old token stopped, unless the person asks to read further back.
    const asked = daysAgo(backfillDays ?? DEFAULT_BACKFILL_DAYS);
    const from = plan.renews?.options.backfillFrom;
    const backfillFrom = from && (answer.replaces || backfillDays === undefined || from <= asked) ? from : asked;
    const owner = plan.coverage === 'all' ? '' : ` \u00b7 ${plan.coverage.login}`;
    return c.json(await connect(c, {
      provider: GITHUB_MESSAGES_PROVIDER, accountRef: plan.account, label: `GitHub @${facts.user.login}${owner}`,
      secret: { token }, backfillFrom,
      options: {
        account: plan.account, user: facts.user.id, coverage: plan.coverage, coverageBy: plan.by,
        // Named even when GitHub gives none: a rebind keeps an option left out, the old token's expiry here.
        expiresAt: facts.expiresAt, tokenAt: new Date(deps.now()).toISOString(), ...(repos ? { repos } : {}),
      },
    }));
  });

  /** The caller's connected GitHub accounts, with what the platform holds of each one's binding. */
  async function githubAccounts(c: Context<E>) {
    const { scope, relay } = await ready(c);
    const sources = (await sourcesOf(scope)).filter((s) => s.provider === GITHUB_MESSAGES_PROVIDER && s.state === 'active');
    const bindings = sources.length ? (await relayed(() => listBindings(relay()))).bindings : [];
    return { held: sources.map((s) => heldOf(s, bindings)), statuses: sources.map((s) => statusOf(s, bindings)) };
  }

  /**
   * Ask GitHub about a stored token. The app does not hold it, but binding again runs the connector's
   * own `bind` with it, which notes what GitHub answers. Best effort: a binding being read right now
   * cannot be bound again, and is asked about next time. What is known already goes along, so a token
   * GitHub no longer takes does not lose whose it was.
   */
  async function checkGithub(c: Context<E>, { source, options: { user, coverage, coverageBy, expiresAt } }: GithubHeld, more: Record<string, unknown> = {}) {
    const { scope, relay } = await ready(c);
    const { principal } = await scope.invoke<{ principal: string }>('drive/source-access');
    await bindConnection({
      ...relay(), connectionId: connectionIdSchema.parse(source.connection_id),
      options: { ...(user ? { user } : {}), ...(coverage ? { coverage, coverageBy } : {}), ...(expiresAt ? { expiresAt } : {}), ...more }, boundBy: principal,
    }).catch(() => {});
  }

  /** What each connected GitHub token is for, when it expires, and whether GitHub still takes it. */
  app.get('/api/messages/github', async (c) => c.json<{ accounts: GithubAccountStatus[] }>({ accounts: (await githubAccounts(c)).statuses }));

  /** Ask GitHub about one connected account's token now. One that reads nothing yet is read again at once. */
  app.post('/api/messages/github/:sourceId/check', async (c) => {
    const found = (await githubAccounts(c)).held.find((h) => h.source.id === c.req.param('sourceId'));
    if (!found) throw new HTTPException(404, { message: 'No such connected account.' });
    const waiting = found.source.channels === 0;
    await checkGithub(c, found, waiting ? { tokenAt: new Date(deps.now()).toISOString() } : {});
    if (waiting) background(c, (async () => { await syncConnections({ ...(await ready(c)).relay(), provider: GITHUB_MESSAGES_PROVIDER }); })().catch(() => {}));
    return c.json({ account: (await githubAccounts(c)).statuses.find((a) => a.sourceId === found.source.id) ?? null });
  });

  /**
   * Slack: the bot token of the internal app the person made in their workspace, and, for their
   * direct messages, their own user token. The workspace is the account, so pasting tokens for the
   * same workspace again replaces them: leaving out the user token stops reading direct messages.
   */
  app.post('/api/messages/slack', async (c) => {
    await ready(c);
    const input = slackConnectInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) throw new HTTPException(400, { message: 'Paste the app\u2019s bot token (xoxb-…) and, for direct messages, your user token (xoxp-…).' });
    const { botToken, userToken, backfillDays } = input.data;
    const who = await whoIsSlack({ botToken, ...(userToken ? { userToken } : {}) }, { fetch: deps.outbound });
    if ('refused' in who) throw new HTTPException(422, { message: who.refused });
    if ('unreachable' in who) throw new HTTPException(503, { message: 'Could not reach Slack to check these tokens. Try again in a moment.' });
    return c.json(await connect(c, {
      provider: SLACK_MESSAGES_PROVIDER, accountRef: who.team.team_id, label: `Slack ${who.team.team}`,
      secret: { botToken, ...(userToken ? { userToken } : {}) }, backfillFrom: daysAgo(backfillDays),
    }));
  });

  /**
   * Follow a feed. A site's own address is enough: the feed its page names is the one followed. The
   * feed is read once before anything is stored, so an address that cannot be read is told at once,
   * with why, rather than as a connection that never lands anything.
   */
  app.post('/api/messages/feeds', async (c) => {
    await ready(c);
    const input = z.object({ url: z.string().trim().min(1).max(2000) }).safeParse(await c.req.json().catch(() => null));
    const url = input.success ? feedAddress(input.data.url) : null;
    if (!url) throw new HTTPException(400, { message: 'Give the address of a public site or feed, such as example.com/feed.' });
    const found = await findFeed(url, deps.outbound).catch((e: unknown) => {
      if (e instanceof FeedError) throw new HTTPException(e.problem === 'unreachable' ? 503 : 422, { message: e.message });
      throw e;
    });
    return c.json(await connect(c, {
      provider: FEED_MESSAGES_PROVIDER, accountRef: await shortId(found.url), label: `Feed ${found.feed.title}`,
      secret: { url: found.url }, backfillFrom: daysAgo(30),
    }));
  });

  /** Disconnect one account. Its messages are erased unless `?keep=1`. */
  app.delete('/api/messages/sources/:sourceId', async (c) => {
    const { scope, relay } = await ready(c);
    const sourceId = c.req.param('sourceId');
    // Only the caller's own sources are listed, so another person's id is simply not found.
    const source = (await sourcesOf(scope)).find((s) => s.id === sourceId);
    if (!source) throw new HTTPException(404, { message: 'No such connected account.' });
    const { principal } = await scope.invoke<{ principal: string }>('drive/source-access');
    if (source.state === 'active') {
      await relayed(() => unbindConnection({ ...relay(), connectionId: connectionIdSchema.parse(source.connection_id), unboundBy: principal }));
    }
    const keep = c.req.query('keep') === '1';
    return c.json(await scope.invoke<MessageSource>('drive/remove-message-source', { sourceId, keep }));
  });

  /**
   * **Sync now**, and what the Inbox asks for when it opens: poll each connected provider's bindings.
   * The platform polls a provider at most once a minute; a poll within that minute answers `recent`.
   */
  app.post('/api/messages/sync', async (c) => {
    const inbox = await deps.inbox(c);
    if (!inbox?.scope) return c.json({ synced: [] });
    const active = (await sourcesOf(inbox.scope)).filter((s) => s.state === 'active');
    const synced: MessageSyncOutcome[] = [];
    for (const provider of new Set(active.map((s) => s.provider))) {
      const mine = active.filter((s) => s.provider === provider);
      try {
        const polled = await syncConnections({ ...inbox.relay(), provider });
        for (const s of mine) {
          const outcome = polled.bindings.find((b) => b.connectionId === s.connection_id);
          synced.push({ sourceId: s.id, outcome: outcome?.outcome ?? 'failed', ...(outcome?.error ? { error: outcome.error } : outcome ? {} : { error: 'The platform holds no binding for this account. Connect it again.' }) });
        }
      } catch (error) {
        if (error instanceof ConnectionRequestError && error.status === 429) { for (const s of mine) synced.push({ sourceId: s.id, outcome: 'recent' }); continue; }
        await relayed(() => Promise.reject(error));
      }
    }
    // The platform says a read failed, not why. Whether GitHub refuses the token, or shows it is another owner's, is asked once; the
    // answer is kept with the binding until a token is given or a read works.
    const failed = synced.filter((s) => s.outcome === 'failed' && active.some((a) => a.id === s.sourceId && a.provider === GITHUB_MESSAGES_PROVIDER));
    if (failed.length) {
      const refusals = await (async () => {
        const { held, statuses } = await githubAccounts(c);
        const unasked = held.filter((h) => failed.some((f) => f.sourceId === h.source.id) && !statuses.find((a) => a.sourceId === h.source.id)?.refused);
        for (const h of unasked) await checkGithub(c, h);
        return unasked.length ? (await githubAccounts(c)).statuses : statuses;
      })().catch(() => []);
      for (const f of failed) {
        const account = refusals.find((a) => a.sourceId === f.sourceId);
        if (account?.refused) f.error = GITHUB_REFUSES;
        else if (account?.otherOwner) f.error = `GitHub shows this token is for ${account.otherOwner}, not ${account.owner}. Replace it in Connections.`;
      }
    }
    return c.json({ synced });
  });
}

function background(c: Context, work: Promise<unknown>) {
  try { c.executionCtx.waitUntil(work); } catch { /* No execution context (Node, tests): it still runs. */ }
}

/** The relay's refusal in its own words when it is the caller's to fix; anything else is a 502. */
async function relayed<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!(error instanceof ConnectionRequestError)) throw error;
    if (error.status === 409 || error.status === 422) throw new HTTPException(error.status, { message: error.message.replace(/^.*?\(\d+\): /, '') });
    throw new HTTPException(502, { message: `Could not reach the platform: ${error.message}` });
  }
}
