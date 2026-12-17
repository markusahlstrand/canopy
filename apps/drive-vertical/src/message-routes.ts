import type { Context, Env, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { connectionId as connectionIdSchema } from '@substrat-run/contracts';
import type { FetchLike, ScopeStub } from '@substrat-run/kernel';
import { bindConnection, ConnectionRequestError, syncConnections, unbindConnection, upsertConnection } from '@substrat-run/vertical-host';
import { GITHUB_MESSAGES_PROVIDER, probeGithubToken } from '@canopy/connector-github-messages';
import { SLACK_MESSAGES_PROVIDER, whoIsSlack } from '@canopy/connector-slack-messages';
import type { SourceRelay } from './source-routes.js';

/** A person's inbox: the scope their GitHub and Slack conversations land in. `scope` is null while it is still being made. */
export interface InboxAccess { slug: string; scope: ScopeStub | null; relay: () => SourceRelay }

/** One connected account, as `drive/message-sources` answers it. */
export interface MessageSource {
  id: string; connection_id: string; provider: string;
  account_ref: string | null; account_label: string | null; receiver_ref: string | null; receiver_name: string | null;
  state: string; backfill_from: string | null; connected_at: string; disconnected_at: string | null; erased_at: string | null; last_landed_at: string | null;
  channels: number; threads: number; messages: number;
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
  backfillDays: z.number().int().min(1).max(365).default(DEFAULT_BACKFILL_DAYS),
  repos: z.array(z.string().regex(/^[\w.-]+\/[\w.-]+$/)).max(50).optional(),
});

const slackConnectInput = z.object({
  botToken: z.string().trim().regex(/^xoxb-[A-Za-z0-9-]{10,400}$/),
  userToken: z.string().trim().regex(/^xoxp-[A-Za-z0-9-]{10,400}$/).optional().or(z.literal('').transform(() => undefined)),
  backfillDays: z.number().int().min(1).max(365).default(DEFAULT_BACKFILL_DAYS),
});
type MessageProvider = typeof GITHUB_MESSAGES_PROVIDER | typeof SLACK_MESSAGES_PROVIDER;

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
   * new token on the first, and connecting the same one again replaces its token.
   */
  async function connect(c: Context<E>, input: { provider: MessageProvider; accountRef: string; label: string; secret: Record<string, string>; backfillDays: number; options?: Record<string, unknown> }) {
    const { scope, relay } = await ready(c);
    const { principal } = await scope.invoke<{ principal: string }>('drive/source-access');
    const access = relay();
    const { connectionId } = await relayed(() => upsertConnection({
      ...access, provider: input.provider, owner: 'scope', label: input.label.slice(0, 200),
      externalAccountRef: input.accountRef, secret: input.secret, createdBy: principal,
    }));
    const before = (await sourcesOf(scope)).find((s) => s.connection_id === connectionId);
    const backfillFrom = new Date(deps.now() - input.backfillDays * 86_400_000).toISOString();
    // Recorded before the binding, so the first sweep finds the source it lands into.
    const source = await scope.invoke<MessageSource>('drive/add-message-source', { connectionId, provider: input.provider, backfillFrom });
    try {
      await relayed(() => bindConnection({ ...access, connectionId, options: { backfillFrom, ...input.options }, boundBy: principal }));
    } catch (error) {
      // A source made by this request goes again. One that was disconnected goes back to how it was:
      // disconnected, with what it kept (or erased, as it was). One already active stays as it is.
      if (!before) await scope.invoke('drive/remove-message-source', { sourceId: source.id }).catch(() => {});
      else if (before.state !== 'active') await scope.invoke('drive/remove-message-source', { sourceId: source.id, keep: !before.erased_at }).catch(() => {});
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
    const { token, backfillDays, repos } = input.data;
    // Who the token is, asked before anything is stored.
    const probe = await probeGithubToken({ token }, { fetch: deps.outbound });
    if (!probe.ok || !probe.accountRef) {
      throw new HTTPException(probe.refused ? 422 : 503, { message: probe.refused ? 'GitHub refused this token.' : 'Could not reach GitHub to check this token. Try again in a moment.' });
    }
    return c.json(await connect(c, {
      provider: GITHUB_MESSAGES_PROVIDER, accountRef: probe.accountRef, label: `GitHub ${probe.accountLabel ?? probe.accountRef}`,
      secret: { token }, backfillDays, ...(repos ? { options: { repos } } : {}),
    }));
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
      secret: { botToken, ...(userToken ? { userToken } : {}) }, backfillDays,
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
