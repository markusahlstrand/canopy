import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ApiError, createMessageInbox, getMessageInbox, type MessageInbox } from '../../api';
import { Space } from '../data';
import { reason } from './approvals';

export const PROVIDERS: Record<string, string> = { 'canopy.github': 'GitHub', 'canopy.slack': 'Slack' };
export const count = (n: number, noun: string) => n + ' ' + noun + (n === 1 ? '' : 's');
export const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/**
 * The person's inbox: the space their GitHub and Slack conversations land in. `undefined` while it
 * is being looked up, `null` when there is none yet. While the platform makes it, it is looked up
 * again every few seconds; one found not made is asked for again once a visit, so a request the
 * platform failed is made again (one still under way is left as it is). Nothing is asked while
 * `active` is false.
 */
export function useMessageInbox(active: boolean) {
  const [inbox, setInbox] = useState<MessageInbox | null | undefined>(undefined);
  const [error, setError] = useState('');
  const [making, setMaking] = useState(false);
  const askedAgain = useRef(false);
  useEffect(() => {
    if (!active || inbox?.ready) return;
    let stopped = false;
    const look = () =>
      getMessageInbox().then(
        (r) => {
          if (stopped) return;
          setInbox(r.inbox);
          if (r.inbox && !r.inbox.ready && !askedAgain.current) {
            askedAgain.current = true;
            createMessageInbox().catch(() => {});
          }
        },
        (e) => !stopped && setError(reason(e)),
      );
    look();
    const timer = inbox && !inbox.ready ? window.setInterval(look, 3000) : undefined;
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [active, inbox?.ready, inbox?.slug]);

  async function make() {
    setMaking(true);
    setError('');
    try {
      setInbox((await createMessageInbox()).inbox);
    } catch (e) {
      setError(
        e instanceof ApiError && e.status === 403
          ? 'For now, only someone who can create spaces can connect GitHub or Slack.'
          : reason(e),
      );
    } finally {
      setMaking(false);
    }
  }
  return { inbox, error, making, make };
}

/**
 * One live connection to the inbox, shared by whoever shows it (the Inbox, and each connection in
 * Settings): what is connected in one shows in the others at once. It closes when the last one
 * goes, a moment later, so a remount does not open it again.
 */
const shared = new Map<string, { space: Space; users: number; closing?: number }>();

export function useInboxSpace(slug: string): Space {
  const entry = useMemo(() => {
    let found = shared.get(slug);
    if (!found) {
      found = { space: new Space({ slug, name: 'Your inbox', current: false }), users: 0 };
      shared.set(slug, found);
    }
    return found;
  }, [slug]);
  useEffect(() => {
    entry.users++;
    window.clearTimeout(entry.closing);
    return () => {
      entry.users--;
      if (entry.users) return;
      entry.closing = window.setTimeout(() => {
        if (entry.users) return;
        shared.delete(slug);
        entry.space.close();
      }, 1000);
    };
  }, [entry, slug]);
  // The shell re-renders for the spaces it shows; the inbox is not one of them, so it listens itself.
  useSyncExternalStore(entry.space.subscribe, entry.space.revision);
  return entry.space;
}
