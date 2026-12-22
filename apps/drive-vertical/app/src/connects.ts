import { useCallback, useEffect, useRef, useState } from 'react';
import { answerConnectCode, cancelConnect, listConnects, startConnect, type Connect, type ConnectPlace, type NewConnect } from './api';

/** How often a connection under way is asked about: someone is watching, and each answer is a small read. */
export const CONNECT_POLL_MS = 2_000;
export const underWay = (c: Connect) => c.state === 'form' || c.state === 'binding' || c.state === 'code';

/**
 * The connections one place has under way, followed until each is done. The credential is typed into
 * the platform's form in another tab, so coming back to this one asks at once.
 *
 * Read when the page opens too: one that was left midway goes on where it was.
 */
export function useConnects(place: ConnectPlace | null, active: boolean, onDone: (connect: Connect) => void) {
  const [connects, setConnects] = useState<Connect[]>([]);
  const key = place && place.prefix + ' ' + (place.site ?? '');
  const at = useRef(place), done = useRef(onDone), seen = useRef(new Map<string, string>());
  at.current = place;
  done.current = onDone;
  const show = useCallback((next: Connect[], announce: boolean) => {
    for (const c of next) {
      const before = seen.current.get(c.id);
      seen.current.set(c.id, c.state);
      // Only what was followed here is news; a page opened afterwards has nothing to announce.
      if (announce && c.state === 'done' && before !== undefined && before !== 'done') done.current(c);
    }
    setConnects(next);
  }, []);
  const load = useCallback(async () => {
    const asked = at.current;
    if (!asked) return;
    const answer = await listConnects(asked).catch(() => null);
    if (answer && at.current?.prefix === asked.prefix && at.current?.site === asked.site) show(answer.connects, true);
  }, [show]);
  useEffect(() => {
    seen.current.clear();
    setConnects([]);
  }, [key]);
  // Kept while its page is behind another one: what someone was in the middle of is still there after.
  useEffect(() => {
    if (active && key) void load();
  }, [active, key, load]);
  const open = connects.some(underWay);
  useEffect(() => {
    if (!active || !open) return;
    const back = () => void (document.hidden || load());
    const timer = setInterval(back, CONNECT_POLL_MS);
    addEventListener('focus', back);
    document.addEventListener('visibilitychange', back);
    return () => {
      clearInterval(timer);
      removeEventListener('focus', back);
      document.removeEventListener('visibilitychange', back);
    };
  }, [active, open, load]);
  const one = (c: Connect) => show([c, ...connects.filter((o) => o.id !== c.id)], false);
  return {
    connects,
    start: async (input: NewConnect) => { const c = await startConnect(at.current!, input); one(c); return c; },
    answer: async (c: Connect, address: string) => one(await answerConnectCode(at.current!, c, address)),
    cancel: async (c: Connect) => {
      setConnects((all) => all.filter((o) => o.id !== c.id));
      await cancelConnect(at.current!, c.id).catch(() => {});
    },
    load,
  };
}
export type Connects = ReturnType<typeof useConnects>;
