/**
 * Carrying out the removal of copies a space's own storage holds (#512). Every decision is the
 * drive's (`@canopy/scope-drive` `source-copies.ts`): this only asks it, has the storage read back
 * what it names, and removes what it has already let go of. With no source that can open a file
 * again the drive names nothing, and nothing here runs.
 */
import type { ConnectorDefinition } from '@substrat-run/vertical-host/connectors';
import type { JobHandler, ScopedConnectionContext } from '@substrat-run/kernel';
import type { CopyAnswer, CopyToCheck } from '@canopy/scope-drive/spec/model';

export const COPY_FACTS_OPERATION = 'drive/copy-facts';
/** Copies one call has read back, beside its ordinary sync: each is a whole download. */
export const COPIES_PER_SWEEP = 5;

/** The copy-check capability, as a connector offers it. One it does not answer is asked again later. */
export type CopyChecks = (ctx: ScopedConnectionContext, copies: readonly CopyToCheck[]) => Promise<{ attachmentId: string; answer: CopyAnswer; etag?: string }[]>;

/** A connector whose sweep first confirms the copies the drive would let go of. It never stands in the way of the sync. */
export function withCopyChecks(definition: ConnectorDefinition, check: CopyChecks): ConnectorDefinition {
  const sweep = definition.sweep;
  if (!sweep) return definition;
  return {
    ...definition,
    sweep: async (ctx) => {
      try {
        const { copies } = await ctx.invoke<{ copies: CopyToCheck[] }>('drive/copies-to-check', { limit: COPIES_PER_SWEEP });
        if (copies.length) for (const answer of await check(ctx, copies)) await ctx.invoke('drive/copy-checked', answer);
      } catch (error) {
        console.error('drive.copies.check-failed', { error: messageOf(error) });
      }
      return sweep(ctx);
    },
  };
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export interface CopyRemovalDeps {
  /** The space as its owner, or null before it has one. */
  scope(node: { tenantId: string; scopeId: string }): Promise<{ invoke<T = unknown>(operation: string, input?: unknown): Promise<T> } | null>;
  /** The space's bytes, as its owner: the same door its flows use, so no key is added for this. */
  bytes(node: { tenantId: string; scopeId: string }): Promise<{
    upload(input: { entity: { entityType: string; entityId: string }; filename: string; contentType: string; body: Uint8Array }): Promise<{ id: string }>;
    /** Null for one that is gone already. */
    remove(attachmentId: string): Promise<unknown>;
  }>;
  log(event: string, fields: Record<string, unknown>): void;
}
export interface CopiesNext { texts: { attachmentId: string; fileId: string; name: string; text: string }[]; release: string[]; remove: string[] }
export const hasCopyWork = (next: CopiesNext) => next.texts.length + next.release.length + next.remove.length > 0;

/**
 * One small batch. Safe to stop and to repeat at any line: the drive stops pointing at the bytes
 * (`release-copy`, which asks everything again) before they are removed, so at worst bytes nobody
 * points at stay until the next run, which is told of them again.
 */
export function copyRemovalJob(deps: CopyRemovalDeps): JobHandler {
  return async (pass) => {
    const node = pass.payload as { tenantId: string; scopeId: string };
    const scope = await deps.scope(node);
    if (!scope) return { done: true };
    const next = await scope.invoke<CopiesNext>('drive/copies-next', {});
    if (!hasCopyWork(next)) return { done: true };
    const bytes = await deps.bytes(node);
    const each = async <T>(items: T[], about: (item: T) => string, work: (item: T) => Promise<void>) => {
      for (const item of items) {
        // One that fails holds up no other, and is named again at the next run.
        try { await work(item); } catch (error) { deps.log('drive.copies.failed', { attachmentId: about(item), error: messageOf(error) }); }
      }
    };
    const remove = async (attachmentId: string) => {
      await bytes.remove(attachmentId);
      await scope.invoke('drive/copy-removed', { attachmentId });
      pass.count('removed');
    };
    await each(next.remove, (id) => id, remove);
    await each(next.release, (id) => id, async (attachmentId) => {
      const { released } = await scope.invoke<{ released: boolean }>('drive/release-copy', { attachmentId });
      if (released) await remove(attachmentId);
    });
    await each(next.texts, (text) => text.attachmentId, async ({ attachmentId, fileId, name, text }) => {
      const stored = await bytes.upload({ entity: { entityType: 'file', entityId: fileId }, filename: `${name}.txt`, contentType: 'text/plain; charset=utf-8', body: new TextEncoder().encode(text) });
      await scope.invoke('drive/keep-copy-text', { attachmentId, textAttachmentId: stored.id });
    });
    return { done: true };
  };
}
