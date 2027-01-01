import type { Context, Env, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import type { ScopeStub } from '@substrat-run/kernel';
import { ConnectionRequestError, listBindings, syncConnections } from '@substrat-run/vertical-host';
import { FEED_MESSAGES_PROVIDER } from '@canopy/connector-feed';
import { GITHUB_MESSAGES_PROVIDER } from '@canopy/connector-github-messages';
import { SLACK_MESSAGES_PROVIDER } from '@canopy/connector-slack-messages';
import { background, mountConnects, relayed, type SourceRelay } from './connect-routes.js';
import { inboxAccess, type InboxAccessLevel } from './inbox-assistants.js';
import { heldOf, statusOf, type GithubAccountStatus, type GithubHeld } from './github-accounts.js';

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

/** What can be connected here, and what it is called on the platform's form. */
const LABELS = { [GITHUB_MESSAGES_PROVIDER]: 'GitHub', [SLACK_MESSAGES_PROVIDER]: 'Slack', [FEED_MESSAGES_PROVIDER]: 'Feed' };
const connectInput = z.object({
  provider: z.enum(Object.keys(LABELS) as [keyof typeof LABELS]),
  /** The connected account to give a new credential. */
  sourceId: z.string().min(1).max(200).optional(),
  backfillDays: z.number().int().min(1).max(365).optional(),
  /** The owner a GitHub token is for, as the person knows it: GitHub does not always say. */
  owner: z.string().trim().max(100).optional(),
  repos: z.array(z.string().regex(/^[\w.-]+\/[\w.-]+$/)).max(50).optional(),
});
/** Articles are read for less time back than conversations. */
const FEED_BACKFILL_DAYS = 30;
const GITHUB_REFUSES = 'GitHub refuses this token: it has expired or was revoked. Replace it in Connections.';

/**
 * Connect a person's GitHub and Slack to their inbox, disconnect them, and sync them now
 * (`documentation/planning/communication-sources.md`).
 *
 * The inbox is a scope only its person is the owner of; every message read goes to it with the
 * generated client (`x-site: <inbox slug>`), where `drive/*-message*` decide who may read what. These
 * routes only do what module code cannot: say where the platform's form is, and read from the platform
 * how each binding goes. Whose account a token is, its connector says as it is bound.
 */
export function mountMessages<E extends Env>(
  app: Hono<E>,
  deps: {
    /** The caller's own inbox, or null when they have none yet. */
    inbox: (c: Context<E>) => Promise<InboxAccess | null>;
    /** Ask for the caller's inbox to be made; the worker refuses whoever may not create a space. */
    createInbox: (c: Context<E>) => Promise<{ slug: string }>;
    /** What the caller lets assistants do in their inbox. The worker keeps a token from these routes (`keepFromTokens`). */
    assistants: { read: (c: Context<E>) => Promise<InboxAccessLevel>; write: (c: Context<E>, access: InboxAccessLevel) => Promise<void> };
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

  /** How the person's assistants reach the inbox. Theirs to choose before there is one, too. */
  app.get('/api/messages/assistants', async (c) => c.json({ access: await deps.assistants.read(c) }));
  app.put('/api/messages/assistants', async (c) => {
    const input = z.object({ access: inboxAccess }).safeParse(await c.req.json().catch(() => null));
    if (!input.success) throw new HTTPException(400, { message: 'Choose off, read, or read and act.' });
    await deps.assistants.write(c, input.data.access);
    return c.json({ access: input.data.access });
  });

  mountConnects(app, '/api/messages', ready, {
    prepare: async (c, body) => {
      const input = connectInput.safeParse(body);
      if (!input.success) throw new HTTPException(400, { message: 'Choose what to connect, and up to 50 repositories as owner/name.' });
      const { provider, sourceId, backfillDays, owner, repos } = input.data;
      const github = provider === GITHUB_MESSAGES_PROVIDER;
      const held = sourceId && github ? (await githubAccounts(c)).held.find((h) => h.source.id === sourceId) : undefined;
      // A renewal goes on from where the old one stopped, unless the person asks to read further back.
      const backfillFrom = sourceId && backfillDays === undefined ? {} : { backfillFrom: daysAgo(backfillDays ?? (provider === FEED_MESSAGES_PROVIDER ? FEED_BACKFILL_DAYS : DEFAULT_BACKFILL_DAYS)) };
      return {
        kind: 'messages', provider, label: LABELS[provider], again: !!sourceId, ...(sourceId ? { sourceId } : {}), ...(held?.account ? { accountRef: held.account } : {}),
        options: { ...backfillFrom, ...(github ? { tokenAt: new Date(deps.now()).toISOString(), ...(owner ? { owner } : {}), ...(repos ? { repos } : {}) } : {}) },
      };
    },
    completionOf: () => { throw new Error('This account asks for no code.'); },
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
   * own `bind` with it, which notes what GitHub answers. The platform does that in a moment, so the
   * answer is there the next time someone looks. Best effort: one being asked already is left alone.
   */
  async function checkGithub(c: Context<E>, { source }: GithubHeld, options: { tokenAt?: string } = {}) {
    const { scope } = await ready(c);
    await scope.invoke('drive/start-connect', { kind: 'messages', provider: GITHUB_MESSAGES_PROVIDER, label: 'GitHub', credential: 'stored', sourceId: source.id, options }).catch(() => {});
  }

  /** What each connected GitHub token is for, when it expires, and whether GitHub still takes it. */
  app.get('/api/messages/github', async (c) => c.json<{ accounts: GithubAccountStatus[] }>({ accounts: (await githubAccounts(c)).statuses }));

  /** Ask GitHub about one connected account's token now. One that reads nothing yet is read again at once. */
  app.post('/api/messages/github/:sourceId/check', async (c) => {
    const found = (await githubAccounts(c)).held.find((h) => h.source.id === c.req.param('sourceId'));
    if (!found) throw new HTTPException(404, { message: 'No such connected account.' });
    // One that reads nothing yet is read again at once: its new `tokenAt` has every repo asked for anew.
    await checkGithub(c, found, found.source.channels === 0 ? { tokenAt: new Date(deps.now()).toISOString() } : {});
    return c.json({ account: (await githubAccounts(c)).statuses.find((a) => a.sourceId === found.source.id) ?? null }, 202);
  });

  /** Disconnect one account. Its messages are erased unless `?keep=1`. */
  app.delete('/api/messages/sources/:sourceId', async (c) => {
    const { scope } = await ready(c);
    return c.json(await scope.invoke<MessageSource>('drive/remove-message-source', { sourceId: c.req.param('sourceId'), keep: c.req.query('keep') === '1' }));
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
    // The platform says a read failed, not why. What GitHub said of the token when it was last asked is
    // told now; one nobody has asked about is asked, for the next time.
    const failed = synced.filter((s) => s.outcome === 'failed' && active.some((a) => a.id === s.sourceId && a.provider === GITHUB_MESSAGES_PROVIDER));
    if (failed.length) {
      const { held, statuses } = await githubAccounts(c).catch(() => ({ held: [], statuses: [] }));
      for (const f of failed) {
        const account = statuses.find((a) => a.sourceId === f.sourceId), its = held.find((h) => h.source.id === f.sourceId);
        if (account?.refused) f.error = GITHUB_REFUSES;
        else if (account?.otherOwner) f.error = `GitHub shows this token is for ${account.otherOwner}, not ${account.owner}. Replace it in Connections.`;
        else if (its) await checkGithub(c, its);
      }
    }
    return c.json({ synced });
  });
}
