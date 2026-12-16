import { useRef, useState } from 'react';
import { useLeaveWarning } from '../unsaved';
import type { Space } from '../data';
import type { DriveClient } from '../api.generated';

// Keep an ambiguous retry on the same key. Changing the submitted draft
// starts a distinct operation. Never retry a write automatically.
export function useWrite(space: Space) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  const previous = useRef<{ request: string; key: string } | null>(null);
  useLeaveWarning(busy);
  async function run(request: unknown, save: (client: DriveClient) => Promise<unknown>, done?: () => void) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    const identity = JSON.stringify(request);
    if (previous.current?.request !== identity) previous.current = { request: identity, key: crypto.randomUUID() };
    try {
      await save(space.client(previous.current.key));
      previous.current = null;
      space.saved();
      done?.();
    } catch (e) {
      setError((e instanceof Error && e.message) || 'Save failed. Check this space before trying again.');
    } finally {
      lock.current = false;
      setBusy(false);
      space.refresh();
    }
  }
  return {
    busy,
    run,
    status: (
      <>
        {busy && <p role="status">Saving in {space.site.name}…</p>}
        {error && (
          <p role="alert">
            {space.site.name} · {error}
          </p>
        )}
      </>
    ),
  };
}
