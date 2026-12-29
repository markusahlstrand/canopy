import type { ConnectorDefinition } from '@substrat-run/vertical-host/connectors';
import { A3DOC_CONNECTOR } from './declaration.js';
import type { ScopedConnectionContext } from '@substrat-run/kernel';
import { ConnectorRefusal } from '@substrat-run/kernel';
import { a3docWriteRequest, bindA3docContext, bindingKey, checkA3docFoldersContext, dispatchA3docContext, syncA3docContext, A3DOC_FILES_EVENT, SYNC_REPORT_KEY, type A3docBinding, type A3docFolderCheck, type A3docShowRefused } from './files.js';
import { A3docRenewalPendingError, A3docSignInNeededError, RENEW_PAUSE_MS, SIGN_IN_KEY, type A3docSignInNeeded } from './session.js';
import { probeA3docLive, probeA3docSecret } from './probe.js';
import { a3docUploadCustomerMark, nowOf, type A3docOptions } from './connection.js';

/** Where a send's failure is reported, per file: the drive keeps it on the file's pending send. */
export const FAILED_KEY = 'a3doc:failed:';

/** Since when the sweep has found a renewal only pending, in the platform's connector state. */
export const PENDING_SINCE_KEY = 'a3doc:renewal-pending';
/**
 * A pending renewal ends by itself: after {@link RENEW_PAUSE_MS} it is claimed, and succeeds or asks for a
 * person. One still pending after this long is a failure, to be seen.
 */
export const PENDING_LIMIT_MS = 4 * RENEW_PAUSE_MS;

/**
 * Whether the drive holds that this space waits for a person's sign-in, so shows it too. A refusal the
 * drive was not told of is an ordinary failure: ending quietly would leave nobody knowing.
 */
async function toldToSignIn(ctx: ScopedConnectionContext, journalOperation: string | undefined): Promise<boolean> {
  if (!journalOperation) return false;
  const told = await ctx.invoke<{ value: A3docSignInNeeded | null }>(journalOperation, { key: SIGN_IN_KEY }).then((r) => r.value, () => null);
  return !!told?.needed && told.connectionId === ctx.connection.id;
}

/** A vertical-owned provider; the platform distinguishes it from first-party connector slugs. */
export const A3DOC_VERTICAL_PROVIDER = A3DOC_CONNECTOR.provider;

/** Where the login and session may go: the address provider, and the API it names, always under these. */
export const A3DOC_HOSTS = ['*.a3software.com', '*.wolterskluwer.es'];

/** Hosted definition: credentials, fetch and scope authority come only from the platform. */
export function a3docConnectorDefinition(
  config: { journalOperation: string; showRefused?: A3docShowRefused } & Partial<Pick<A3docOptions, 'apiBase' | 'addressProvider' | 'now'>>,
): ConnectorDefinition {
  const options = (fetch: A3docOptions['fetch']) => ({ ...config, fetch });
  return {
    label: 'a3doc', description: 'Documents shared by your gestoría through Wolters Kluwer a3doc.', monogram: 'a3',
    fields: [
      { key: 'companyCode', label: 'Company code', secret: false },
      { key: 'user', label: 'User', secret: false },
      // D-81: the password travels only in the login body to the a3doc API, whose host the
      // address provider names at runtime — always under these, the vertical's declared outbound.
      { key: 'password', label: 'Password', secret: true, sentTo: { hosts: A3DOC_HOSTS } },
      { key: 'customerId', label: 'Customer NIF/CIF for uploads', secret: false, optional: true },
    ],
    // Attachments use the drive's ordinary write permission; landing itself is granted by the binding.
    grants: ['drive:write'], events: [A3DOC_FILES_EVENT],
    probeCandidate: (secret, io) => probeA3docSecret({ ...secret }, options(io.fetch)),
    probe: (ctx) => probeA3docLive(ctx.secret, options(ctx.fetch)),
    bind: (ctx, binding) => bindA3docContext({ ...ctx, scope: { ...ctx.scope, options: binding } }, options(ctx.fetch)),
    sweep: async (ctx) => {
      // A first sign-in still waiting for the person's code: there is nothing to read with yet.
      if (ctx.scope.options.codeUrl && ctx.scope.options.containerId === undefined) return { landed: 0, more: false };
      let result: Awaited<ReturnType<typeof syncA3docContext>>;
      try {
        result = await syncA3docContext(ctx, options(ctx.fetch));
      } catch (error) {
        // Waiting is not failing: the drive shows that a person is needed, and until one has signed in
        // every pass ends here without reaching a3doc.
        if (error instanceof A3docSignInNeededError && await toldToSignIn(ctx, config.journalOperation)) {
          await ctx.state.put(PENDING_SINCE_KEY, null);
          return { landed: 0, more: false };
        }
        if (error instanceof A3docRenewalPendingError) {
          const now = nowOf(config).getTime();
          const since = await ctx.state.get(PENDING_SINCE_KEY) as number | undefined;
          if (since === undefined) await ctx.state.put(PENDING_SINCE_KEY, now);
          if (now - (since ?? now) < PENDING_LIMIT_MS) return { landed: 0, more: false };
        }
        throw error;
      }
      if (await ctx.state.get(PENDING_SINCE_KEY) !== undefined) await ctx.state.put(PENDING_SINCE_KEY, null);
      // Only diagnostics: a report that cannot be kept must not fail the files that did land.
      if (result.report && !result.superseded) {
        await ctx.invoke(config.journalOperation, { key: SYNC_REPORT_KEY, value: result.report }).catch(async () => {
          // The report is lost, so the binding must not claim one: the next sweep reads in full again.
          const key = bindingKey(ctx.scope.scopeId);
          const binding = await ctx.state.get(key) as A3docBinding | undefined;
          if (binding?.reported) { delete binding.reported; await ctx.state.put(key, binding); }
        }).catch(() => {});
      }
      return { landed: result.changes, more: !result.complete };
    },
    dispatch: async (ctx, event) => {
      // Each try's outcome goes to the file it sends, so the drive can show a failure and offer a retry.
      // Best effort: telling the drive must never turn a send that worked into one that failed.
      const key = event.entity.entityType === 'file' ? `${FAILED_KEY}${event.entity.entityId}` : null;
      let requestId: string | undefined;
      const tell = (error: string | null, waiting = false) => !key ? Promise.resolve(false) : ctx
        .invoke(config.journalOperation, { key, value: { error, eventId: event.id, requestId: requestId ?? null, ...(waiting ? { waiting } : {}) } })
        .then(() => true, () => false);
      try {
        ({ requestId } = a3docWriteRequest.parse(event.payload));
        if (key) {
          type Destination = { connectionId: string; account: string; folder: string; uploadCustomerMark?: string | null };
          const { value } = await ctx.invoke<{ value: { requestId?: string | null; destination?: Destination | null } | null }>(config.journalOperation, { key });
          if (value?.requestId !== requestId || value?.destination === null) return;
          // The platform binds the connector before Drive records the new destination.
          const expected = value?.destination;
          if (expected && (expected.connectionId !== ctx.connection.id || (expected.account !== ctx.secret.companyCode?.trim() && expected.account !== ctx.connection.externalAccountRef) || expected.folder !== ctx.scope.options.folder
            || ((expected.uploadCustomerMark !== undefined || ctx.scope.options.uploadCustomerMark !== undefined)
              && expected.uploadCustomerMark !== await a3docUploadCustomerMark(ctx)))) {
            throw new Error('Canopy is changing the a3doc destination. This send is tried again by the platform.');
          }
        }
        if (ctx.scope.options.canUpload !== true) throw new ConnectorRefusal('This a3doc user may only read.');
        await dispatchA3docContext(ctx, event, options(ctx.fetch), config.journalOperation);
      } catch (error) {
        const signedOut = error instanceof A3docSignInNeededError || error instanceof A3docRenewalPendingError;
        // Without a session there is nothing to retry. The drive holds the file and asks for it anew
        // once there is one, so this request ends here and none of its tries go to waste.
        if (await tell(error instanceof Error ? error.message : String(error), signedOut) && signedOut) return;
        throw error;
      }
      await tell(null);
    },
  };
}

/**
 * The folder-check capability, for a vertical that checks a folder when someone opens it: each
 * path's own documents are read from a3doc again and adds, edits and removals land, all in one
 * call that signs in at most once. Paths are the space's (`''` is the bound folder).
 */
export function a3docFolderChecks(
  config: { journalOperation?: string; showRefused?: A3docShowRefused } & Partial<Pick<A3docOptions, 'apiBase' | 'addressProvider' | 'now'>> = {},
): (ctx: ScopedConnectionContext, paths: string[]) => Promise<A3docFolderCheck[]> {
  return async (ctx, paths) => {
    let checks: A3docFolderCheck[];
    try {
      checks = await checkA3docFoldersContext(ctx, paths, { ...config, fetch: ctx.fetch });
    } catch (error) {
      // No session, so no folder was read: each one says why.
      const waits = error instanceof A3docRenewalPendingError
        || (error instanceof A3docSignInNeededError && await toldToSignIn(ctx, config.journalOperation));
      if (!waits) throw error;
      return paths.map((path) => ({ path, changes: 0, complete: false, error: (error as Error).message, waiting: true as const }));
    }
    // A refusal met partway is reported per folder, in a3doc's words.
    if (!checks.some((c) => c.error) || !await toldToSignIn(ctx, config.journalOperation)) return checks;
    return checks.map((c) => (c.error ? { ...c, waiting: true as const } : c));
  };
}
