/**
 * A change a person asked of a space's source (`drive/rename-file` and its like, in a space whose
 * files live there), on its way through the connector: the drive is asked first whether it still
 * stands, and told how it went. Any connector that declares `changes` is wrapped in this.
 *
 *  - A change that was replaced, put away or given up on is not made: a delivery can be late.
 *  - It is made only in the folder the drive asked for: the platform's binding changes a moment
 *    before the drive's record of it.
 *  - A connector that did its share and has more to do is asked again, as a new delivery, so that
 *    what it noted down is kept.
 */
import type { ConnectorDefinition } from '@substrat-run/vertical-host/connectors';
import { isConnectorRefusal } from '@substrat-run/kernel';
import { normalFolder, SOURCE_CHANGE_PREFIX } from '@canopy/scope-drive';

export function withSourceChanges(definition: ConnectorDefinition, changes: { event: string }, journalOperation: string): ConnectorDefinition {
  const dispatch = definition.dispatch;
  if (!dispatch) return definition;
  return {
    ...definition,
    dispatch: async (ctx, event) => {
      if (event.type !== changes.event) return dispatch(ctx, event);
      const { changeId } = event.payload as { changeId?: string };
      const run = async () => ((await (dispatch(ctx, event) as Promise<unknown>)) as { more?: boolean } | undefined)?.more === true;
      // Asked by an assistant, not from a screen: nothing is kept of it, and the platform tries again.
      if (!changeId) {
        if (await run()) throw new Error('There is more to do; carrying on.');
        return;
      }
      const key = `${SOURCE_CHANGE_PREFIX}${changeId}`;
      const { value: held } = await ctx.invoke<{ value: { active: boolean; folder: string } }>(journalOperation, { key });
      if (!held.active) return;
      const tell = (value: Record<string, unknown>) => ctx.invoke(journalOperation, { key, value });
      let more: boolean;
      try {
        const bound = ctx.scope.options.folder;
        if (typeof bound === 'string' && normalFolder(bound) !== held.folder) throw new Error('The connected folder is being changed. Trying again.');
        more = await run();
      } catch (error) {
        const reason = (error instanceof Error ? error.message : String(error)) || 'The storage gave no reason.';
        // Never in the way of the platform's own handling: it decides whether to try again.
        await tell({ error: reason, refused: isConnectorRefusal(error), taken: (error as { taken?: unknown }).taken === true }).catch(() => undefined);
        throw error;
      }
      await tell(more ? { more: true } : { error: null });
    },
  };
}
