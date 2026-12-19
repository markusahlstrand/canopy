/**
 * A file's way from a space to the storage that space is connected to: the one place the app's
 * writers ask for it, and the one place a bucket delivery says how it went.
 */
import type { ConnectorDefinition } from '@substrat-run/vertical-host/connectors';
import { isConnectorRefusal } from '@substrat-run/kernel';
import { BUCKET_SEND_PREFIX, sourceWrites } from '@canopy/scope-drive';

interface Scope { invoke<T = unknown>(operation: string, input?: unknown): Promise<T> }
export interface SentOn { provider: string; alsoIn: string[] }

/**
 * Send a file's new version on to the space's own source. Null when there is nowhere to send it: an
 * ordinary space, or a source that takes nothing. Which source takes what, and how, is the registry
 * in `@canopy/scope-drive` (`source-writes.ts`); a connector is added there and never here.
 */
export async function sendOnward(scope: Scope, fileId: string, alsoIn: string[] = []): Promise<SentOn | null> {
  const { source } = await scope.invoke<{ source: { provider: string; canUpload: boolean } | null }>('drive/get-source');
  const send = source && source.canUpload ? sourceWrites(source.provider).send : null;
  if (!source || !send) return null;
  // Already asked for, in the same transaction as the version.
  if (send.when === 'with-version') return { provider: source.provider, alsoIn: [] };
  const sent = await scope.invoke<{ alsoIn?: string[] }>(send.operation, { fileId, ...(send.alsoIn && alsoIn.length ? { alsoIn } : {}) });
  return { provider: source.provider, alsoIn: sent.alsoIn ?? [] };
}

const BUCKET_FILES_EVENT = 's3.files-requested';

/**
 * A bucket connector whose deliveries are kept on the file: a failure shows there and can be
 * retried. The drive is also asked first, because a delivery can be late:
 *
 *  - Content a newer version has replaced, or that was already confirmed, or that was meant for
 *    another bucket, is not written. Otherwise a redelivery could put old bytes over newer ones.
 *  - A create-only write of a file this space has put there meanwhile (two quick saves) replaces its
 *    own object instead of being refused by it.
 */
export function withBucketOutcomes(definition: ConnectorDefinition, journalOperation: string): ConnectorDefinition {
  const dispatch = definition.dispatch;
  if (!dispatch) return definition;
  return {
    ...definition,
    dispatch: async (ctx, event) => {
      const payload = event.payload as { files?: { attachmentId: string }[]; conflict?: string };
      const attachmentId = payload?.files?.[0]?.attachmentId;
      if (event.type !== BUCKET_FILES_EVENT || !event.entity || !attachmentId) return dispatch(ctx, event);
      const key = `${BUCKET_SEND_PREFIX}${event.entity.entityId}`;
      const { value: held } = await ctx.invoke<{ value: { attachmentId: string | null; written: boolean } }>(journalOperation, { key });
      if (held.attachmentId !== attachmentId) return;
      const tell = (value: Record<string, unknown>) => ctx.invoke(journalOperation, { key, value: { attachmentId, ...value } });
      try {
        await dispatch(ctx, held.written && payload.conflict === 'fail' ? { ...event, payload: { ...payload, conflict: 'replace' } } : event);
      } catch (error) {
        const reason = (error instanceof Error ? error.message : String(error)) || 'The storage gave no reason.';
        // Never in the way of the platform's own handling: it decides whether to try again.
        await tell({ error: reason, refused: isConnectorRefusal(error) }).catch(() => undefined);
        throw error;
      }
      await tell({ error: null });
    },
  };
}
