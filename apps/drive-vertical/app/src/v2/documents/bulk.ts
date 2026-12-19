import { useRef, useState } from 'react';
import { useLeaveWarning } from '../unsaved';
import type { Space } from '../data';
import type { DriveClient } from '../api.generated';
import type { Item } from './actions';

const items = (count: number) => (count === 1 ? '1 item' : `${count} items`);

/**
 * Several writes, one at a time. Each answers for itself: a refusal does not stop the rest, and the
 * result says how many went and why the others did not.
 */
export function useBulk(space: Space) {
  const [progress, setProgress] = useState('');
  const [result, setResult] = useState('');
  const lock = useRef(false);
  // What was asked for while a run was on its way, in words: it did not go, and that has to be said.
  const [turnedAway, setTurnedAway] = useState('');
  // An answer that never came is retried under the same key.
  const keys = useRef(new Map<string, string>());
  useLeaveWarning(!!progress);
  /** Resolves with the ids that did not go, or undefined when another run is still on its way. */
  async function run(
    what: Item[],
    verb: 'moved' | 'moved to trash' | 'deleted',
    to: string,
    write: (client: DriveClient, item: Item) => Promise<unknown>,
  ) {
    if (!what.length) return;
    if (lock.current) {
      const names = what.map((item) => item.name).join(', ');
      setTurnedAway(
        (said) => `${said} ${names} ${what.length > 1 ? 'were' : 'was'} not ${verb}: another move was still running.`,
      );
      return;
    }
    lock.current = true;
    setResult('');
    setTurnedAway('');
    const failed: { item: Item; why: string }[] = [];
    // In a connected space the answer is that it was asked for, not that it is done.
    let asked = false;
    for (const [index, item] of what.entries()) {
      setProgress(`${verb === 'deleted' ? 'Deleting' : 'Moving'} ${index + 1} of ${what.length}…`);
      const identity = JSON.stringify([verb, to, item.id]);
      const key = keys.current.get(identity) ?? crypto.randomUUID();
      keys.current.set(identity, key);
      try {
        const answer = await write(space.client(key), item);
        asked ||= !!(answer as { change?: unknown } | undefined)?.change;
        keys.current.delete(identity);
        space.saved();
      } catch (e) {
        failed.push({ item, why: (e instanceof Error && e.message) || 'Save failed' });
      }
    }
    lock.current = false;
    setProgress('');
    const went = what.length - failed.length;
    setResult(
      failed.length
        ? (asked ? `${went} of ${what.length} on the way to being ${verb} on the storage.` : `${went} of ${what.length} ${verb}.`) +
            ` Not ${verb}: ` +
            failed.map((f) => `${f.item.name} (${f.why})`).join(', ')
        : asked
          ? `Asked the storage for ${items(what.length)} to be ${verb}${to ? ` to ${to}. Access follows the new folder` : ''}.`
          : `${items(what.length)} ${verb}${to ? ` to ${to}. Access follows the new folder.` : '.'}`,
    );
    space.refresh();
    return failed.map((f) => f.item.id);
  }
  return {
    busy: !!progress,
    status: (progress || result) + turnedAway,
    run,
    dismiss: () => {
      setResult('');
      setTurnedAway('');
    },
  };
}
