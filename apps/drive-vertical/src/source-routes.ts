import type { Context, Env, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import type { ScopeStub } from '@substrat-run/kernel';
import { ConnectionRequestError, listBindings, syncConnections } from '@substrat-run/vertical-host';
import { A3DOC_VERTICAL_PROVIDER, mfaCompletionOf } from '@canopy/connector-a3docs';
import { QONTO_VERTICAL_PROVIDER } from '@canopy/connector-qonto';
import { MAX_BACKUP_FOLDERS, S3_VERTICAL_PROVIDER } from '@canopy/connector-s3';
import { connectorOf, TAKEN_RETRY_MS, UNTAKEN_RETRY_MS } from '@canopy/scope-drive';
import { mountConnects, relayed, type SourceRelay } from './connect-routes.js';
export type { SourceRelay } from './connect-routes.js';

export interface DriveSource { provider: string; connectionId: string; account: string; user?: string; folder: string; canUpload: boolean; boundAt: string }

/**
 * An S3 space's backup folders (paths in the space, `''` for all of it): only their files are
 * copied into Canopy's storage; the rest stay in the bucket. `null` for a binding from before
 * backup folders, which copies everything, and for every other provider.
 */
export type SourceBackup = string[] | null;

/** What the connector's last full read found; see `A3docSyncReport`. */
export interface SourceSyncReport { at: string; complete: boolean; total: number; read: number; skipped: number; skippedContainers: number[]; files: number }

/** The source wants a person to sign in again, and since when; see `drive/get-source`. */
export interface SourceSignIn { reason: 'mfa' | 'refused' | 'expired'; since: string }

/** Where one folder of a connected space stands against its source; see `drive/request-folder-refresh`. */
export interface FolderRefresh { folderId: string; path: string; state: 'unchecked' | 'checking' | 'checked' | 'failed'; checkedAt: string | null; error: string | null; changes: number; notice?: string }
/**
 * What asking for a folder check answers: the folder's state and, while it is checking, how soon to
 * ask again and for how long to keep asking before the page stops waiting.
 */
export interface FolderRefreshAnswer { refresh: FolderRefresh | null; retryAfterMs?: number; recheckWindowMs?: number }
/** How soon a page showing "Checking…" asks again: cheap, since only `start` reaches the source. */
export const FOLDER_RECHECK_MS = 5_000;
/**
 * How long a page keeps asking while a check shows "Checking…": as long as the drive can keep a
 * request under way (a connector that took it and died is given {@link TAKEN_RETRY_MS}, one nobody
 * took {@link UNTAKEN_RETRY_MS} before a re-ask starts it again), plus one more ask. Derived, so
 * the page never gives up on a check the drive still calls under way.
 */
export const FOLDER_RECHECK_WINDOW_MS = TAKEN_RETRY_MS + UNTAKEN_RETRY_MS + FOLDER_RECHECK_MS;

/** What one poll of this space's binding did; `pending` means more is left for a later sync. */
export interface SourceSyncOutcome { outcome: 'landed' | 'unchanged' | 'failed' | 'in-progress'; at: string; pending: boolean; error?: string }

// Bound and reported as `Facturas`, whatever slashes or spaces the user typed around it.
const folderPath = z.string().max(500).transform(folder => folder.split('/').map(s => s.trim()).filter(Boolean).join('/'));
const backupInput = z.array(folderPath).max(MAX_BACKUP_FOLDERS);
/** What is chosen here, beside the credential, which is typed into the platform's form. */
const connectInput = z.object({
  provider: z.enum([A3DOC_VERTICAL_PROVIDER, QONTO_VERTICAL_PROVIDER, S3_VERTICAL_PROVIDER]),
  folder: folderPath.default(''), backup: backupInput.optional(),
  /** The same account again, with a new credential. */
  again: z.boolean().optional(),
  /** With the credential the platform already holds: another folder, or a new sign-in. */
  stored: z.boolean().optional(),
});

const backupOf = (options: Record<string, unknown> | undefined): SourceBackup =>
  Array.isArray(options?.backup) ? options.backup.filter((p): p is string => typeof p === 'string') : null;

/**
 * Connect a space to its own source, or disconnect it (#358). `drive:manage` decides, in the drive's
 * own operations; the credential is the platform's alone (`connect-routes.ts`). Each space owns its
 * connection: two spaces on one a3doc account hold two connections, each bound to its own folder.
 */
export function mountSource<E extends Env>(
  app: Hono<E>,
  resolve: (c: Context<E>) => Promise<{ scope: ScopeStub; relay: () => SourceRelay }>,
  options: {
    folderRefreshMs?: (c: Context<E>) => number | undefined;
    /** Whether the provider's connector answers folder requests itself (`hasFolderChecks`). */
    checksFolders?: (provider: string) => boolean;
  } = {},
) {
  mountConnects(app, '/api/source', resolve, {
    prepare: async (_c, body) => {
      const input = connectInput.safeParse(body);
      if (!input.success) throw new HTTPException(400, { message: `Choose what to connect, and up to ${MAX_BACKUP_FOLDERS} folders to back up.` });
      const { provider, folder, backup, again, stored } = input.data;
      // A bucket copies nothing unless asked: a NAS would otherwise be copied whole.
      const copies = provider === S3_VERTICAL_PROVIDER ? { backup: backup ?? (stored ? undefined : []) } : {};
      return { kind: 'files', provider, label: connectorOf(provider).label, options: { folder, ...copies }, credential: stored ? 'stored' : 'form', again: !!again };
    },
    completionOf: (_provider, address) => mfaCompletionOf(address),
  });

  app.get('/api/source/status', async (c) => {
    const { scope, relay } = await resolve(c);
    const { source, report, signIn, waiting, readAt } = await scope.invoke<{ source: DriveSource | null; report?: SourceSyncReport; signIn?: SourceSignIn; waiting?: number; readAt?: string }>('drive/get-source');
    if (!source) return c.json({ source: null, binding: null, report: null, signIn: null });
    const { bindings } = await relayed(() => listBindings(relay()));
    const binding = bindings.find((b) => b.connectionId === source.connectionId) ?? null;
    const backup: SourceBackup = source.provider === S3_VERTICAL_PROVIDER ? backupOf(binding?.options) : null;
    // A connector that does not read its source on every call says when it last did: the platform's
    // time is of the last call that went well, which may have asked the source nothing.
    return c.json({ source, binding: binding && { status: binding.status, lastSyncedAt: readAt ?? binding.lastSyncedAt, lastError: binding.lastError }, report: report ?? null, signIn: signIn ?? null, waiting: waiting ?? 0, backup });
  });

  /**
   * An S3 space's backup folders: only files under them are copied into Canopy's storage. The
   * binding is made again with the new list (the connector checks it); its sync state stays, and the
   * next pass copies what a newly backed-up folder holds. A folder no longer backed up keeps the
   * copies that still match the bucket, until the bucket's file changes.
   */
  app.put('/api/source/backup', async (c) => {
    const { scope, relay } = await resolve(c);
    const body = await c.req.json().catch(() => null) as { backup?: unknown } | null;
    const parsed = backupInput.safeParse(body?.backup);
    if (!parsed.success) throw new HTTPException(400, { message: `Name up to ${MAX_BACKUP_FOLDERS} folders to back up.` });
    const { source } = await scope.invoke<{ source: DriveSource | null }>('drive/source-access', {});
    if (source?.provider !== S3_VERTICAL_PROVIDER) throw new HTTPException(409, { message: 'Only a space connected to an S3 bucket has backup folders.' });
    relay();
    await scope.invoke('drive/start-connect', { kind: 'files', provider: source.provider, label: 'Backup folders', credential: 'stored', options: { folder: source.folder, backup: parsed.data } });
    // The platform binds in a moment, and the page follows it (`GET /api/source/connects`).
    return c.json({ backup: parsed.data }, 202);
  });

  /** **Sync now**: poll this space's binding at once and say what the poll did. */
  app.post('/api/source/sync', async (c) => {
    const { scope, relay } = await resolve(c);
    // `read` is kept by the drive until a pass has answered it, so it survives a poll that is refused or fails.
    const { source } = await scope.invoke<{ principal: string; source: DriveSource | null }>('drive/source-access', { read: true });
    if (!source) throw new HTTPException(409, { message: 'This space has no source to sync.' });
    let polled: Awaited<ReturnType<typeof syncConnections>>;
    try {
      polled = await syncConnections({ ...relay(), provider: source.provider });
    } catch (error) {
      if (error instanceof ConnectionRequestError && error.status === 429) {
        // Connecting starts a sync too, so this can be the first one, still running, not the person's own.
        throw new HTTPException(429, { message: 'A sync started less than a minute ago. Try again in a minute.' });
      }
      return relayed(() => Promise.reject(error));
    }
    const mine = polled.bindings.find((b) => b.connectionId === source.connectionId);
    if (!mine) throw new HTTPException(409, { message: 'The platform holds no binding for this space’s source. Connect it again.' });
    const { connectionId: _, ...outcome } = mine;
    // A source waiting for a sign-in ends its pass without a failure, having read nothing: say why.
    const { signIn } = await scope.invoke<{ signIn?: SourceSignIn }>('drive/get-source');
    if (signIn && outcome.outcome !== 'in-progress') {
      return c.json({ outcome: 'failed', at: outcome.at, pending: false, error: 'Nothing can be read until someone signs in again, from the space\u2019s source settings.' } satisfies SourceSyncOutcome);
    }
    return c.json(outcome satisfies SourceSyncOutcome);
  });

  /**
   * Someone opened a folder (or pressed its refresh): check it against the source unless that was
   * done within the throttle or is already under way. The drive decides (`drive/request-folder-refresh`,
   * which needs only read access to the folder); only a `start` polls the source, through the
   * platform, which itself polls a binding at most once a minute. A connector with the folder-check
   * capability reads that folder's children in the poll; any other runs its ordinary pass. Failures
   * are recorded on the folder and answered as its state, never as an error: the listing stands.
   */
  app.post('/api/source/folders/:folderId/refresh', async (c) => {
    const { scope, relay } = await resolve(c);
    const body = await c.req.json().catch(() => ({})) as { force?: unknown };
    const folderId = c.req.param('folderId');
    const throttleMs = options.folderRefreshMs?.(c);
    const asked = await scope.invoke<{ decision: 'start' | 'joined' | 'fresh' | 'unsupported'; provider: string | null; refresh: FolderRefresh | null }>(
      'drive/request-folder-refresh', { folderId, force: body.force === true, ...(throttleMs ? { throttleMs } : {}) },
    );
    const answer = (refresh: FolderRefresh | null): FolderRefreshAnswer =>
      ({ refresh, ...(refresh?.state === 'checking' ? { retryAfterMs: FOLDER_RECHECK_MS, recheckWindowMs: FOLDER_RECHECK_WINDOW_MS } : {}) });
    if (asked.decision !== 'start' || !asked.provider) return c.json(answer(asked.refresh));
    const settle = async (outcome: 'checked' | 'failed', error?: string) =>
      (await scope.invoke<{ refresh: FolderRefresh }>('drive/settle-folder-refresh', { folderId, outcome, ...(error ? { error: error.slice(0, 500) } : {}) })).refresh;
    let polled: Awaited<ReturnType<typeof syncConnections>>;
    try {
      polled = await syncConnections({ ...relay(), provider: asked.provider });
    } catch (error) {
      // Polled within the last minute: the request waits for the pass under way or the next one.
      if (error instanceof ConnectionRequestError && error.status === 429) return c.json(answer(asked.refresh));
      if (error instanceof ConnectionRequestError && error.status === 501) return c.json(answer(await settle('failed', 'This source can\u2019t be checked on request.')));
      const reason = error instanceof HTTPException || error instanceof ConnectionRequestError ? error.message : 'Could not reach the source through the platform.';
      return c.json(answer(await settle('failed', reason)));
    }
    const failed = polled.bindings.find((b) => b.outcome === 'failed');
    if (failed) return c.json(answer(await settle('failed', failed.error ?? 'The source gave no reason.')));
    // Another pass was already running, so nothing read this folder: the request waits for the next.
    if (polled.bindings.length && polled.bindings.every((b) => b.outcome === 'in-progress')) return c.json(answer(asked.refresh));
    // A connector that checks folders answered this one in the poll, or did not take it (a sweep
    // takes only a few): either way the drive's record is the truth, and a poll that went well says
    // nothing about a folder nobody read. Asking again reads it without starting anything: `fresh`
    // with the answer, or `joined` while the request still waits for the next sweep.
    if (options.checksFolders?.(asked.provider)) {
      const now = await scope.invoke<{ refresh: FolderRefresh | null }>('drive/request-folder-refresh', { folderId, ...(throttleMs ? { throttleMs } : {}) });
      return c.json(answer(now.refresh));
    }
    // Any other connector ran its ordinary pass, which is the whole of what a check can be there.
    return c.json(answer(await settle('checked')));
  });

  app.delete('/api/source', async (c) => {
    const { scope } = await resolve(c);
    await scope.invoke('drive/disconnect-source');
    return c.body(null, 204);
  });
}
