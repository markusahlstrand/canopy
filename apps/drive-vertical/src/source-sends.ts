/**
 * A file's way from a space to the storage that space is connected to: the one place the app's
 * writers ask for it, and the one place a bucket delivery says how it went.
 */
import type { ConnectorDefinition } from '@substrat-run/vertical-host/connectors';
import { isConnectorRefusal } from '@substrat-run/kernel';
import { BUCKET_SEND_PREFIX, normalFolder } from '@canopy/scope-drive';
import { connectorOf } from './connector-list.js';

interface Scope { invoke<T = unknown>(operation: string, input?: unknown): Promise<T> }
/** `error`: the source's send was refused. The file is in Canopy all the same. */
export interface SentOn { provider: string; alsoIn: string[]; error?: unknown }
/** A version just written, as `drive/record-version` returns it: `queuedFor` is the source it asked a send to. */
export interface Written { id: string; queuedFor?: string }

/**
 * Send a file's new version on to the space's own source. Null when there is nowhere to send it: an
 * ordinary space, or a source that takes nothing. Which source takes what, and how, is
 * each connector's own declaration (`connector-list.ts`); a connector is added there and never here.
 *
 * A send that goes with the version is only ever reported from the version's own answer: the space
 * may have been connected since, and then nothing was asked for.
 */
export async function sendOnward(scope: Scope, written: Written, alsoIn: string[] = []): Promise<SentOn | null> {
  if (written.queuedFor && connectorOf(written.queuedFor).uploads?.when === 'with-version') return { provider: written.queuedFor, alsoIn: [] };
  const { source } = await scope.invoke<{ source: { provider: string; canUpload: boolean } | null }>('drive/get-source');
  const uploads = source && source.canUpload ? connectorOf(source.provider).uploads : null;
  if (!source || uploads?.when !== 'after-version') return null;
  try {
    const sent = await scope.invoke<{ alsoIn?: string[] }>('drive/send-source-file', { fileId: written.id, ...(uploads.alsoIn && alsoIn.length ? { alsoIn } : {}) });
    return { provider: source.provider, alsoIn: sent.alsoIn ?? [] };
  } catch (error) {
    return { provider: source.provider, alsoIn: [], error };
  }
}

const BUCKET_FILES_EVENT = 's3.files-requested';

/**
 * A bucket connector whose deliveries are kept on the file: a failure shows there and can be
 * retried. The drive is also asked first, because a delivery can be late:
 *
 *  - Content a newer version or a newer request for it has replaced, or that was already confirmed, or that was meant for
 *    another bucket, is not written. Otherwise a redelivery could put old bytes over newer ones.
 *  - It is written only into the folder the drive asked for: the platform's binding changes a moment
 *    before the drive's record of it.
 */
export function withBucketOutcomes(definition: ConnectorDefinition, journalOperation: string): ConnectorDefinition {
  const dispatch = definition.dispatch;
  if (!dispatch) return definition;
  return {
    ...definition,
    dispatch: async (ctx, event) => {
      const payload = event.payload as { files?: { attachmentId: string; name?: string }[]; conflict?: string; directory?: string };
      const attachmentId = payload?.files?.[0]?.attachmentId;
      if (event.type !== BUCKET_FILES_EVENT || !event.entity || !attachmentId) return dispatch(ctx, event);
      const key = `${BUCKET_SEND_PREFIX}${event.entity.entityId}`;
      const { value: held } = await ctx.invoke<{ value: { attachmentId: string | null; folder: string; asked: { conflict: string; directory: string; name: string } | null } }>(journalOperation, { key });
      if (held.attachmentId !== attachmentId) return;
      const asked = { conflict: payload.conflict, directory: payload.directory, name: payload.files![0]!.name };
      if (held.asked && (held.asked.conflict !== asked.conflict || held.asked.directory !== asked.directory || held.asked.name !== asked.name)) return;
      const tell = (value: Record<string, unknown>) => ctx.invoke(journalOperation, { key, value: { attachmentId, asked, ...value } });
      try {
        const bound = ctx.scope.options.folder;
        if (typeof bound === 'string' && normalFolder(bound) !== held.folder) throw new Error('The connected folder is being changed. Trying again.');
        await dispatch(ctx, event);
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
