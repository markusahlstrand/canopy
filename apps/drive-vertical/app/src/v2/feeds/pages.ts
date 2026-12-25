import { useCallback, useEffect, useRef, useState } from 'react';
import type { DriveClient } from '../api.generated';
import { useActive, type Space } from '../data';
import { reason } from '../inbox/approvals';
import { askForNewSometimes, FEED } from '../inbox/inbox-state';
import type { RelevantThread } from '../inbox/relevance';

export type Show = 'For you' | 'Newest';
/** An article, and why it stands where it does when it was ranked. */
export type Article = Omit<RelevantThread, 'why' | 'about'> & Partial<Pick<RelevantThread, 'why' | 'about'>>;
type Page = { entries: Article[]; next: string | null };

/** Articles asked for at a time. */
const PAGE = 20;

export async function readPage(api: DriveClient, show: Show, after?: string): Promise<Page> {
  const from = { provider: FEED, limit: PAGE, ...(after ? { after } : {}) };
  if (show === 'Newest') return api.listMessageThreads({ ...from, away: false });
  const { worth, next } = await api.relevantThreads({ ...from, held: 0 });
  return { entries: worth, next };
}
/** What a further page adds: an article that moved between two readings is not shown twice. */
export const joined = (held: Article[], more: Article[]) => [...held, ...more.filter((m) => !held.some((h) => h.id === m.id))];

/**
 * A list that is read on from where it ended. It is no live read: what is on screen keeps its place
 * while the person is far down in it, and they are told when there is something new to show.
 */
export function usePages(space: Space, show: Show) {
  const active = useActive();
  const [entries, setEntries] = useState<Article[]>();
  /** Null when there is no more, undefined before the first answer. */
  const [next, setNext] = useState<string | null>();
  const [error, setError] = useState('');
  /** Where the reading that failed began, undefined for the top. */
  const failed = useRef<string>(undefined);
  const [loading, setLoading] = useState(false);
  const [fresh, setFresh] = useState(false);
  /** Counts the times the list was started over: an answer to an earlier one is dropped. */
  const round = useRef(0);
  const busy = useRef(false);
  const shown = useRef(entries);
  shown.current = entries;

  const read = useCallback(
    async (after?: string) => {
      if (after && busy.current) return;
      const mine = after ? round.current : ++round.current;
      busy.current = true;
      setLoading(true);
      setError('');
      try {
        const page = await readPage(space.client(), show, after);
        if (mine !== round.current) return;
        setEntries((held) => (after ? joined(held ?? [], page.entries) : page.entries));
        setNext(page.next);
        if (!after) setFresh(false);
      } catch (e) {
        if (mine !== round.current) return;
        failed.current = after;
        setError(reason(e));
      } finally {
        if (mine === round.current) {
          busy.current = false;
          setLoading(false);
        }
      }
    },
    [space, show],
  );

  useEffect(() => {
    void read();
    return () => void round.current++;
  }, [read]);
  // Opening the page, and coming back to it, asks the platform for what is new.
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    void (async () => {
      const asked = askForNewSometimes();
      // Just asked, by another page: still worth a look when this one has stood a while.
      if (!asked && !shown.current) return;
      await asked?.catch(() => {});
      const page = await readPage(space.client(), show).catch(() => null);
      if (stopped || !page) return;
      const held = shown.current;
      if (!held?.length) {
        if (page.entries.length) void read();
      } else if (page.entries.some((e) => !held.some((h) => h.id === e.id))) setFresh(true);
    })();
    return () => {
      stopped = true;
    };
  }, [space, show, active, read]);

  return {
    entries, next, error, loading, fresh,
    more: () => next && void read(next),
    /** Reads again what failed. */
    retry: () => void read(failed.current),
    restart: () => {
      scrollTo({ top: 0 });
      void read();
    },
    change: (id: string, to: Partial<Article> | null) =>
      setEntries((held) => held?.flatMap((e) => (e.id !== id ? [e] : to ? [{ ...e, ...to }] : []))),
  };
}
