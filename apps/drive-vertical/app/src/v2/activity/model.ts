import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { getProcessing, type ProcessingList } from '../../api';
import type { Space } from '../data';
import { entries, sourceEntries, snapshot, subscribe, type Entry } from './log';
import { merge, runEntry, summarize } from './list';

/** How often background work is read while something is going on, or the list is open… */
export const BUSY_MS = 3_000;
/** …and otherwise: often enough that something queued elsewhere (an upload, a flow) shows up. */
export const IDLE_MS = 60_000;

/** Background work on each space's files. A space that will not say (signed out, offline) says nothing. */
function useRuns(spaces: Space[], fast: boolean) {
  const [lists, setLists] = useState<Record<string, ProcessingList>>({});
  const slugs = spaces.filter((s) => !s.needsSignIn).map((s) => s.site.slug);
  const key = slugs.join(',');
  const busy = Object.values(lists).some((l) => l.active > 0);
  // Something just saved may have started work.
  const saves = spaces.map((s) => s.saveVersion).join(',');
  const inFlight = useRef(false);
  const load = useCallback(async () => {
    if (inFlight.current || !key) return;
    inFlight.current = true;
    try {
      const answers = await Promise.all(
        key.split(',').map((slug) =>
          getProcessing(slug).then(
            (list) => [slug, Array.isArray(list?.runs) ? list : null] as const,
            () => [slug, null] as const,
          ),
        ),
      );
      setLists((was) => {
        const next = { ...was };
        for (const [slug, list] of answers) if (list) next[slug] = list;
        return next;
      });
    } finally {
      inFlight.current = false;
    }
  }, [key]);
  useEffect(() => void load(), [load, saves]);
  useEffect(() => {
    const id = setInterval(() => {
      if (!document.hidden) void load();
    }, busy || fast ? BUSY_MS : IDLE_MS);
    return () => clearInterval(id);
  }, [load, busy, fast]);
  return lists;
}

/**
 * Everything Canopy is doing or has done lately, as one list: writes asked of the spaces, uploads, background
 * work on files, and (as the documents page hears it) what connected spaces' sources are making of changes. `open`: the list is being looked at.
 */
export function useActivity(spaces: Space[], open: boolean) {
  const log = useSyncExternalStore(subscribe, snapshot);
  const lists = useRuns(spaces, open);
  // Each space's own writes change without this component being told, so it hears them.
  const revisions = useSyncExternalStore(
    useMemo(() => (notify: () => void) => {
      const off = spaces.map((s) => s.subscribe(notify));
      return () => off.forEach((f) => f());
    }, [spaces]),
    () => spaces.map((s) => s.revision()).join(','),
  );
  // A source's sending entry goes stale once its page stops asking, so the list is looked at again.
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((n) => n + 1), 10_000);
    return () => clearInterval(id);
  }, []);
  const list = useMemo(() => {
    const runs = spaces.flatMap((space) => (lists[space.site.slug]?.runs ?? []).map((run) => runEntry(space, run)));
    return merge({ spaces, log: entries(), runs, source: sourceEntries() });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spaces, lists, log, revisions, tick]);

  const [seen, setSeen] = useState(Date.now);
  const markSeen = useCallback(() => setSeen(Date.now()), []);
  return { list, ...summarize(list, seen), markSeen } satisfies { list: Entry[]; working: number; failed: number; markSeen: () => void };
}
