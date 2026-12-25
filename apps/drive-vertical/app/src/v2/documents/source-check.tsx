import { useEffect, useRef, useState } from 'react';
import { refreshSourceFolder } from '../../api';
import { useActive, type Space } from '../data';

type Answer = Awaited<ReturnType<typeof refreshSourceFolder>>;
/** When the server names no time of its own. */
const WINDOW = 4 * 60_000;

/**
 * Opening a folder of a connected space asks its source whether anything is new there. The list does not wait: what
 * comes shows up in it. Nothing is said about it unless it could not be done.
 */
export function SourceCheck({ space, id }: { space: Space; id: string }) {
  const active = useActive();
  const [failed, fail] = useState<string>();
  const [turn, again] = useState(0);
  const [busy, setBusy] = useState(false);
  const forced = useRef(0);
  useEffect(() => {
    if (!active) return;
    let gone = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let waited = false;
    const since = Date.now();
    const ask = async (force: boolean) => {
      const answer: Answer | undefined = await refreshSourceFolder(id, space.site.slug, force).catch(() => undefined);
      if (gone) return;
      const { refresh, retryAfterMs, recheckWindowMs = WINDOW } = answer ?? {};
      if (refresh?.state === 'checking' && retryAfterMs && Date.now() - since < recheckWindowMs) {
        waited = true;
        timer = setTimeout(() => void ask(false), retryAfterMs);
        return;
      }
      setBusy(false);
      // One that never reached the server is no news about the source: what is here stays, as with any read.
      if (!refresh) return;
      fail(refresh.state === 'failed' ? (refresh.error ?? 'no reason was given') : undefined);
      if (waited && refresh.changes > 0) space.refresh();
    };
    const force = turn !== forced.current;
    forced.current = turn;
    void ask(force);
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [active, turn]);
  if (!failed) return null;
  return (
    <div className="source-note">
      <p role="status">
        Could not check the source for changes: {failed.replace(/[.\s]+$/, '')}. This is what Canopy had already.{' '}
        <button
          type="button"
          className="quiet"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            again(turn + 1);
          }}
        >
          {busy ? 'Checking…' : 'Check again'}
        </button>
      </p>
    </div>
  );
}
