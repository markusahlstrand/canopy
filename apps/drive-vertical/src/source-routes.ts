import type { Context, Env, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { connectionId as connectionIdSchema, type ScopeId, type TenantId } from '@substrat-run/contracts';
import type { FetchLike, ScopeStub } from '@substrat-run/kernel';
import { bindConnection, ConnectionRequestError, listBindings, syncConnections, unbindConnection, upsertConnection, type ConnectionRelayAccess } from '@substrat-run/vertical-host';
import { connectorOf } from './connector-list.js';
import { A3docSignInRefusedError, a3docSecret, A3DOC_VERTICAL_PROVIDER, mfaCompletionOf, newSessionKey, signInToA3doc, type A3docLogin } from '@canopy/connector-a3docs';
import { qontoSecret, QONTO_VERTICAL_PROVIDER } from '@canopy/connector-qonto';
import { MAX_BACKUP_FOLDERS, s3Secret, S3_VERTICAL_PROVIDER } from '@canopy/connector-s3';
import { TAKEN_RETRY_MS, UNTAKEN_RETRY_MS } from '@canopy/scope-drive';
import { oldCopies, type OldCopies } from '@canopy/scope-drive/spec/model';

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

export type SourceRelay = ConnectionRelayAccess & { tenantId: TenantId; scopeId: ScopeId };

/** The a3doc login and the folder under its root this space mirrors (`''` is the root). */
// Bound and reported as `Facturas`, whatever slashes or spaces the user typed around it.
const folderPath = z.string().max(500).transform(folder => folder.split('/').map(s => s.trim()).filter(Boolean).join('/'));
const connectInput = a3docSecret.omit({ sessionToken: true, sessionKey: true }).extend({
  folder: folderPath,
  /**
   * The address a3doc's MFA page ended on, once the person has entered the code a3doc emailed them,
   * and the attempt the first request answered. Only the completion id in the address is used.
   */
  mfaAddress: z.string().max(4000).optional(), attempt: z.string().max(64).optional(),
});
const backupInput = z.array(folderPath).max(MAX_BACKUP_FOLDERS);
/** An S3 bucket (a NAS, MinIO, R2, AWS): its key, the prefix the space mirrors, and what is backed up. */
const s3ConnectInput = s3Secret.extend({ folder: folderPath.default(''), backup: backupInput.default([]) });

/** `host/bucket`, so two buckets on one NAS, or one bucket name on two hosts, read apart. */
function s3Account(secret: { bucket: string; endpoint?: string }): string {
  const host = secret.endpoint ? secret.endpoint.replace(/^https?:\/\//i, '').replace(/\/.*$/, '') : 'aws';
  return `${host}/${secret.bucket}`.slice(0, 200);
}

const backupOf = (options: Record<string, unknown> | undefined): SourceBackup =>
  Array.isArray(options?.backup) ? options.backup.filter((p): p is string => typeof p === 'string') : null;

/** What to connect, read from the request. A body naming no provider is an a3doc login. */
function parseConnect(body: unknown) {
  if ((body as { provider?: unknown } | null)?.provider === QONTO_VERTICAL_PROVIDER) {
    const input = qontoSecret.safeParse(body);
    if (!input.success) throw new HTTPException(400, { message: 'Enter the Qonto login and secret key.' });
    return { provider: QONTO_VERTICAL_PROVIDER, label: `Qonto ${input.data.login}`, account: input.data.login, user: undefined, secret: input.data, folder: '' };
  }
  if ((body as { provider?: unknown } | null)?.provider === S3_VERTICAL_PROVIDER) {
    const input = s3ConnectInput.safeParse(body);
    if (!input.success) throw new HTTPException(400, { message: 'Enter the bucket, access key and secret key, and an endpoint that is an http(s) address.' });
    const { folder, backup, endpoint, ...rest } = input.data;
    // The credential is a string map: a blank endpoint (AWS) is left out, never sent as undefined.
    const secret = { ...rest, ...(endpoint ? { endpoint } : {}) };
    const account = s3Account(secret);
    return { provider: S3_VERTICAL_PROVIDER, label: `S3 ${account}`, account, user: undefined, secret, folder, backup };
  }
  const input = connectInput.safeParse(body);
  if (!input.success) throw new HTTPException(400, { message: 'Enter the a3doc company code, user and password.' });
  const { folder, mfaAddress, attempt, ...login } = input.data;
  return { provider: A3DOC_VERTICAL_PROVIDER, label: `a3doc ${login.companyCode}`, account: login.companyCode, user: login.user, secret: login, folder, backup: undefined, a3doc: { login, mfaAddress, attempt } };
}

/**
 * Sign in to a3doc as its login form does, before anything is stored: the credential to keep, or the
 * page where a3doc wants this person to enter a code, with the attempt that belongs to it. An attempt
 * is this person's, for this login, for 15 minutes and for one answer (`drive/source-sign-in`). The
 * address they paste is read here and goes no further: not to a3doc, a log, an error or storage.
 */
async function signInFirst(scope: ScopeStub, { login, mfaAddress, attempt }: { login: A3docLogin; mfaAddress?: string; attempt?: string }, fetch: FetchLike | undefined): Promise<{ secret: Record<string, string> } | { challengeUrl: string; attempt: string }> {
  const attemptFor = async (id?: string) => scope.invoke<{ attempt: string; valid: boolean }>('drive/source-sign-in', { login: await loginMark(login), ...(id === undefined ? {} : { attempt: id }) });
  try {
    if (mfaAddress === undefined) {
      const begun = await signInToA3doc(login, undefined, fetch ? { fetch } : {});
      return 'challengeUrl' in begun ? { ...begun, attempt: (await attemptFor()).attempt } : begun;
    }
    // Read first, so a wrong paste can be corrected without a new code.
    const completion = mfaCompletionOf(mfaAddress);
    if (!(await attemptFor(attempt ?? '')).valid) throw new HTTPException(422, { message: 'This sign-in is over: it was finished, replaced, or open for more than 15 minutes. Start again.' });
    const done = await signInToA3doc(login, completion, fetch ? { fetch } : {});
    if ('challengeUrl' in done) throw new Error('a3doc asked for another code');
    return done;
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    if (error instanceof A3docSignInRefusedError) throw new HTTPException(422, { message: error.message });
    // With a code entered there is no other way on. Without one, a3doc being out of reach from here
    // says nothing about the login: the platform checks it as it stores it.
    if (mfaAddress !== undefined) throw new HTTPException(502, { message: 'Could not reach a3doc to finish signing in. Start again in a moment.' });
    return { secret: { ...login, sessionKey: newSessionKey() } };
  }
}

/** Which login an attempt is for, without keeping the login: the password is left out, since a hash of it could be guessed. */
async function loginMark({ companyCode, user }: A3docLogin): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(['a3doc', companyCode, user])));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Connect a space to its own a3doc folder, or disconnect it (#358, substrat#2732).
 *
 * `drive/source-access` decides (it checks `drive:manage`); these routes effect the decision
 * through the platform's connection relay, because module code cannot fetch and a credential must
 * never rest in a scope row. Each space owns its connection: two spaces on one a3doc account hold
 * two connections, each bound to its own folder. The platform's bind asks the connector, which
 * checks the folder exists and reads whether this a3doc user may upload.
 */
export function mountSource<E extends Env>(
  app: Hono<E>,
  resolve: (c: Context<E>) => Promise<{ scope: ScopeStub; relay: () => SourceRelay }>,
  options: {
    folderRefreshMs?: (c: Context<E>) => number | undefined;
    /** Whether the provider's connector answers folder requests itself (`hasFolderChecks`). */
    checksFolders?: (provider: string) => boolean;
    /** How the sign-in reaches a3doc; the kernel's fetch unless a test says otherwise. */
    a3docFetch?: FetchLike;
  } = {},
) {
  app.get('/api/source/status', async (c) => {
    const { scope, relay } = await resolve(c);
    const { source, report, signIn, waiting } = await scope.invoke<{ source: DriveSource | null; report?: SourceSyncReport; signIn?: SourceSignIn; waiting?: number }>('drive/get-source');
    if (!source) return c.json({ source: null, binding: null, report: null, signIn: null });
    const { bindings } = await relayed(() => listBindings(relay()));
    const binding = bindings.find((b) => b.connectionId === source.connectionId) ?? null;
    const backup: SourceBackup = source.provider === S3_VERTICAL_PROVIDER ? backupOf(binding?.options) : null;
    return c.json({ source, binding: binding && { status: binding.status, lastSyncedAt: binding.lastSyncedAt, lastError: binding.lastError }, report: report ?? null, signIn: signIn ?? null, waiting: waiting ?? 0, backup });
  });

  app.put('/api/source', async (c) => {
    const { scope, relay } = await resolve(c);
    const asked = parseConnect(await c.req.json().catch(() => null));
    const { provider, label, account, user, folder, backup } = asked;
    const { principal, source: prior, uploadCustomerMark } = await scope.invoke<{ principal: string; source: DriveSource | null; uploadCustomerMark?: string | null }>('drive/source-access');
    const access = relay();
    let secret: Record<string, string> = asked.secret;
    if (asked.a3doc) {
      const signedIn = await signInFirst(scope, asked.a3doc, options.a3docFetch);
      // Nothing is stored yet: the person enters a3doc's code, and the page sends the login again.
      if ('challengeUrl' in signedIn) return c.json({ mfa: { url: signedIn.challengeUrl, attempt: signedIn.attempt } }, 202);
      secret = signedIn.secret;
      if (prior?.provider === A3DOC_VERTICAL_PROVIDER && prior.account === account && uploadCustomerMark === undefined) {
        await captureLegacyUploadCustomer(scope, access, prior, principal);
      }
    }
    const { connectionId } = await relayed(() => upsertConnection({
      ...access, provider, owner: 'scope', label,
      externalAccountRef: account, secret, createdBy: principal,
    }));
    // A space mirrors one folder: another account's binding goes before this one is made.
    const replaced = prior && prior.connectionId !== connectionId ? prior : null;
    // Put back as it was, backup folders included: a rebind without them would copy a NAS whole.
    const replacedOptions = replaced ? await priorOptions(access, replaced) : null;
    if (replaced) {
      await relayed(() => unbindConnection({ ...access, connectionId: connectionIdSchema.parse(replaced.connectionId), unboundBy: principal }));
    }
    // The backup folders may come back changed; `record-source` says it again once they are.
    if (prior && backup) await scope.invoke('drive/recheck-copies', {});
    let bound: Awaited<ReturnType<typeof bindConnection>>;
    try {
      bound = await relayed(() => bindConnection({ ...access, connectionId, options: { folder, ...(backup ? { backup } : {}) }, boundBy: principal }));
    } catch (error) {
      // The space must not keep recording a source nothing binds any more: put the previous
      // account back on its folder, or, when even that fails, record no source at all.
      if (replaced) {
        await relayed(() => bindConnection({ ...access, connectionId: connectionIdSchema.parse(replaced.connectionId), options: replacedOptions ?? { folder: replaced.folder }, boundBy: principal }))
          // The bind's own refusal is what the user needs to read; a failed cleanup must not replace it.
          .catch(() => scope.invoke('drive/clear-source').catch(() => {}));
      }
      throw error;
    }
    const source = await scope.invoke<DriveSource>('drive/record-source', {
      provider, connectionId, account, ...(user ? { user } : {}),
      folder: typeof bound.options.folder === 'string' ? bound.options.folder : folder,
      canUpload: bound.options.canUpload === true,
      ...(provider === A3DOC_VERTICAL_PROVIDER && (typeof bound.options.uploadCustomerMark === 'string' || bound.options.uploadCustomerMark === null)
        ? { uploadCustomerMark: bound.options.uploadCustomerMark } : {}),
    });
    // The first sync starts now rather than at the platform's next pass, without holding up the
    // answer: the poll reads and lands a whole batch. Best effort; the scheduled pass is the backstop.
    background(c, syncConnections({ ...access, provider }).catch(() => {}));
    return c.json(source);
  });

  /**
   * An S3 space's backup folders: only files under them are copied into Canopy's storage. The
   * binding is made again with the new list (the connector checks it); its sync state stays, and the
   * next pass copies what a newly backed-up folder holds. The copies of one no longer backed up are
   * removed once the bucket has confirmed them and, for those from before this, once the person has
   * agreed to the count they saw (`remove`). Where a file can't be opened from the bucket yet, they stay.
   */
  app.put('/api/source/backup', async (c) => {
    const { scope, relay } = await resolve(c);
    const body = await c.req.json().catch(() => null) as { backup?: unknown; remove?: unknown } | null;
    const parsed = backupInput.safeParse(body?.backup), seen = oldCopies.optional().safeParse(body?.remove);
    if (!seen.success) throw new HTTPException(400, { message: 'Count the copies to remove first.' });
    if (!parsed.success) throw new HTTPException(400, { message: `Name up to ${MAX_BACKUP_FOLDERS} folders to back up.` });
    const { principal, source } = await scope.invoke<{ principal: string; source: DriveSource | null }>('drive/source-access');
    if (source?.provider !== S3_VERTICAL_PROVIDER) throw new HTTPException(409, { message: 'Only a space connected to an S3 bucket has backup folders.' });
    const access = relay();
    // Nothing the storage confirmed for the old list may go on under the new one.
    await scope.invoke('drive/recheck-copies', {});
    const bound = await relayed(() => bindConnection({
      ...access, connectionId: connectionIdSchema.parse(source.connectionId), options: { folder: source.folder, backup: parsed.data }, boundBy: principal,
    }));
    // Again, for a check that was under way with the old list.
    await scope.invoke('drive/recheck-copies', {});
    const backup = backupOf(bound.options) ?? parsed.data;
    // The copies shown before the folder was taken off the list. Changed since: they stay, and are counted again on the page.
    if (seen.data) await scope.invoke('drive/confirm-old-copies', { keptIn: backup, seen: seen.data }).catch(() => undefined);
    background(c, syncConnections({ ...access, provider: source.provider }).catch(() => {}));
    return c.json({ backup });
  });

  /** The folders that keep a copy now, as the binding says; `['']` is everything, also where nothing can be read of it. */
  const keptNow = async (access: SourceRelay, source: DriveSource) => {
    const { bindings } = await relayed(() => listBindings(access));
    return backupOf(bindings.find((b) => b.connectionId === source.connectionId)?.options) ?? [''];
  };

  /**
   * What a cleanup would remove, counted and nothing more: outside the folders backed up now, or
   * with `backup` outside those, before they are saved. `old: null` where copies can't be removed.
   */
  app.post('/api/source/copies/count', async (c) => {
    const { scope, relay } = await resolve(c);
    const { source } = await scope.invoke<{ source: DriveSource | null }>('drive/source-access');
    if (!source || !connectorOf(source.provider).servesAgain) return c.json({ old: null } satisfies { old: OldCopies | null });
    const asked = backupInput.optional().safeParse((await c.req.json().catch(() => null) as { backup?: unknown } | null)?.backup);
    if (!asked.success) throw new HTTPException(400, { message: `Name up to ${MAX_BACKUP_FOLDERS} folders to back up.` });
    return c.json(await scope.invoke<{ old: OldCopies | null }>('drive/old-copies', asked.data ? { keptIn: asked.data, all: true } : { keptIn: await keptNow(relay(), source) }));
  });

  /** A person saw the count and agreed. The sweeps do the rest, a few at a time. */
  app.post('/api/source/copies/remove', async (c) => {
    const { scope, relay } = await resolve(c);
    const { source } = await scope.invoke<{ source: DriveSource | null }>('drive/source-access');
    const seen = oldCopies.safeParse(await c.req.json().catch(() => null));
    if (!source || !seen.success) throw new HTTPException(400, { message: 'Count the copies to remove first.' });
    return c.json(await scope.invoke<{ confirmed: number }>('drive/confirm-old-copies', { keptIn: await keptNow(relay(), source), seen: seen.data }));
  });

  /** **Sync now**: poll this space's binding at once and say what the poll did. */
  app.post('/api/source/sync', async (c) => {
    const { scope, relay } = await resolve(c);
    const { source } = await scope.invoke<{ principal: string; source: DriveSource | null }>('drive/source-access');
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
    const { scope, relay } = await resolve(c);
    const { principal, source } = await scope.invoke<{ principal: string; source: DriveSource | null }>('drive/source-access');
    if (source) {
      await relayed(() => unbindConnection({ ...relay(), connectionId: connectionIdSchema.parse(source.connectionId), unboundBy: principal }));
      await scope.invoke('drive/clear-source');
    }
    return c.body(null, 204);
  });
}

/** Keep the old credential in place until Drive knows the customer its queued files were sent to. */
async function captureLegacyUploadCustomer(scope: ScopeStub, access: SourceRelay, prior: DriveSource, principal: string) {
  const { bindings } = await relayed(() => listBindings(access));
  const options = bindings.find(binding => binding.connectionId === prior.connectionId)?.options;
  if (!options) return;
  const existing = options.uploadCustomerMark;
  const mark = typeof existing === 'string' || existing === null ? existing : (await relayed(() => bindConnection({
    ...access, connectionId: connectionIdSchema.parse(prior.connectionId),
    options: { ...options, captureUploadCustomer: true }, boundBy: principal,
  }))).options.uploadCustomerMark;
  if (typeof mark !== 'string' && mark !== null) throw new HTTPException(409, { message: 'Canopy could not read the previous a3doc upload destination. Start again.' });
  const { boundAt: _, ...source } = prior;
  await scope.invoke('drive/record-source', { ...source, uploadCustomerMark: mark, captureUploadCustomer: true });
}

/**
 * The options an S3 source is bound with now, so a failed replacement can bind it again exactly so
 * (`null` for any other provider, which binds again by its folder alone). Read before the old
 * binding goes, and a failed read stops the replacement: an S3 binding put back without its backup
 * folders would copy the whole bucket. One the platform no longer lists has no known folders, so it
 * goes back copying nothing.
 */
async function priorOptions(access: SourceRelay, source: DriveSource): Promise<Record<string, unknown> | null> {
  if (source.provider !== S3_VERTICAL_PROVIDER) return null;
  const { bindings } = await relayed(() => listBindings(access));
  const options = bindings.find((b) => b.connectionId === source.connectionId)?.options;
  if (!options) return { folder: source.folder, backup: [] };
  return { folder: source.folder, ...(Array.isArray(options.backup) ? { backup: options.backup } : {}) };
}

/** Keep work running after the answer where the runtime allows it; elsewhere it simply runs on. */
function background(c: Context, work: Promise<unknown>) {
  try {
    c.executionCtx.waitUntil(work);
  } catch {
    // No execution context (Node, tests): the promise still runs, it just isn't awaited.
  }
}

/** The relay's refusal in its own words: a credential a3doc rejected or a folder it lacks is the caller's to fix. */
async function relayed<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!(error instanceof ConnectionRequestError)) throw error;
    const status = error.status === 409 || error.status === 422 ? error.status : 502;
    // A refusal is the user's to read; anything else keeps which relay call failed and its status,
    // since "unknown error" alone cannot tell a platform crash from an answer that would not parse.
    // The platform names the provider before a connector's own sentence; the person only needs the latter.
    if (status !== 502) throw new HTTPException(status, { message: error.message.replace(/^.*?\(\d+\): /, '').replace(/^the \S+ connector refused the binding: /, '') });
    throw new HTTPException(502, { message: `Could not reach the source through the platform: ${error.message}` });
  }
}
