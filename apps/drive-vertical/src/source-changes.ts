/**
 * A change a person asked of a space's source (`drive/rename-file` and its like, in a space whose
 * files live there), on its way through the connector: the drive is asked first whether it still
 * stands, and told how it went. Any connector that declares `changes` is wrapped in this.
 *
 *  - A change that was replaced, put away or given up on is not made: a delivery can be late.
 *  - One that can still be undone waits here, for as long as the drive says is left, and is then asked
 *    about again. The drive decides in one place whether the undo or the delivery came first. It waits
 *    in the delivery because the platform has no later time to give one; the next for this space waits with it.
 *  - It is made only in the folder the drive asked for: the platform's binding changes a moment
 *    before the drive's record of it.
 *  - A connector that did its share and has more to do is asked again, as a new delivery, so that
 *    what it noted down is kept.
 */
import type { ConnectorDefinition } from '@substrat-run/vertical-host/connectors';
import { isConnectorRefusal } from '@substrat-run/kernel';
import { normalFolder, SOURCE_CHANGE_PREFIX } from '@canopy/scope-drive';

/** A delivery never waits longer than this for an undo, whatever it is told. */
const LONGEST_WAIT_MS = 11_000, WAITS = 2;
/** How a delivery waits. Here so that a test need not. */
export const waiting = { sleep: (ms: number) => new Promise<void>((done) => { setTimeout(done, ms); }) };

export function withSourceChanges(definition: ConnectorDefinition, changes: { event: string }, journalOperation: string): ConnectorDefinition {
  const dispatch = definition.dispatch;
  if (!dispatch) return definition;
  return {
    ...definition,
    dispatch: async (ctx, event) => {
      if (event.type !== changes.event) return dispatch(ctx, event);
      const { changeId } = event.payload as { changeId?: string };
      const run = async () => ((await (dispatch(ctx, event) as Promise<unknown>)) ?? {}) as { more?: boolean; existed?: boolean };
      // Asked by an assistant, not from a screen: nothing is kept of it, and the platform tries again.
      if (!changeId) {
        if ((await run()).more) throw new Error('There is more to do; carrying on.');
        return;
      }
      const key = `${SOURCE_CHANGE_PREFIX}${changeId}`;
      const read = async () => (await ctx.invoke<{ value: { active: boolean; folder: string; waitMs: number } }>(journalOperation, { key })).value;
      let held = await read();
      for (let n = 0; held.active && held.waitMs > 0 && n < WAITS; n++) { await waiting.sleep(Math.min(held.waitMs, LONGEST_WAIT_MS)); held = await read(); }
      if (!held.active) return;
      if (held.waitMs > 0) throw new Error('This can still be undone. Trying again.');
      const tell = (value: Record<string, unknown>) => ctx.invoke(journalOperation, { key, value });
      let done: { more?: boolean; existed?: boolean };
      try {
        const bound = ctx.scope.options.folder;
        if (typeof bound === 'string' && normalFolder(bound) !== held.folder) throw new Error('The connected folder is being changed. Trying again.');
        done = await run();
      } catch (error) {
        const reason = (error instanceof Error ? error.message : String(error)) || 'The storage gave no reason.';
        // Never in the way of the platform's own handling: it decides whether to try again.
        await tell({ error: reason, refused: isConnectorRefusal(error), taken: (error as { taken?: unknown }).taken === true }).catch(() => undefined);
        throw error;
      }
      await tell(done.more ? { more: true } : { error: null, ...(done.existed ? { existed: true } : {}) });
    },
  };
}
