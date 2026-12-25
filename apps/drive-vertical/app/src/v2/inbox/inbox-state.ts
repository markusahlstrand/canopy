import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ApiError, checkGithubAccount, createMessageInbox, getGithubAccounts, getMessageInbox, listSites, syncMessages, type GithubAccount, type MessageInbox } from '../../api';
import { Space } from '../data';
import { reason } from './approvals';

/** Feeds land in the inbox too, and are shown together rather than one account each. */
export const FEED = 'canopy.feed' as const;
const GITHUB = 'canopy.github' as const;
const SLACK = 'canopy.slack' as const;
export const PROVIDERS: Record<string, string> = { [GITHUB]: 'GitHub', [SLACK]: 'Slack', [FEED]: 'Feed' };
/** What the list may be narrowed to: one kind of source, or what was put away. */
export const SHOWS = { All: undefined, GitHub: GITHUB, Slack: SLACK, Feeds: FEED, Done: undefined } as const;
export type Provider = NonNullable<(typeof SHOWS)[keyof typeof SHOWS]>;
export const count = (n: number, noun: string) => n + ' ' + (n === 1 ? noun : noun.endsWith('y') ? noun.slice(0, -1) + 'ies' : noun + 's');
export const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** For a list: the time today, the day this year, and the date before that. */
export function short(iso: string, now = new Date()) {
  const at = new Date(iso);
  if (at.toDateString() === now.toDateString()) return at.toLocaleTimeString(undefined, { timeStyle: 'short' });
  return at.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}

/** The server polls a provider at most this often, so asking sooner brings nothing. */
const SYNC_MS = 60_000;
let syncedAt = -Infinity;
/** Ask the platform for what is new. */
export function askForNew() {
  syncedAt = performance.now();
  return syncMessages();
}
/** The same from a page that only shows what came: not when it was asked for a moment ago. */
export const askForNewSometimes = () => (performance.now() - syncedAt < SYNC_MS ? null : askForNew());

export const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' });
/** A token this close to its end is worth a word; most are made for thirty days or more. */
export const EXPIRY_NOTICE_DAYS = 14;
/** Repositories the connector reads per token (`MAX_REPOS`). */
export const GITHUB_REPO_LIMIT = 50;

/**
 * What is known of the inbox, shared by everyone who shows it (the Inbox, and the GitHub and Slack
 * panels in Connections): set up from one, it is ready in all of them.
 */
let known: { inbox: MessageInbox | null | undefined; error: string } = { inbox: undefined, error: '' };
/** Asked for again once a page load, whoever finds it unmade first. */
let askedAgain = false;
const watchers = new Set<() => void>();
const learn = (next: Partial<typeof known>) => {
  known = { ...known, ...next };
  watchers.forEach((notify) => notify());
};
const watch = (notify: () => void) => {
  watchers.add(notify);
  return () => {
    watchers.delete(notify);
  };
};

/**
 * The person's inbox: the space their GitHub and Slack conversations land in. `undefined` while it
 * is being looked up, `null` when there is none yet. While the platform makes it, it is looked up
 * again every few seconds; one found not made is asked for again once a visit, so a request the
 * platform failed is made again (one still under way is left as it is). Nothing is asked while
 * `active` is false.
 */
export const NO_INBOX = 'It takes someone who manages a space to connect GitHub or Slack, and you don’t manage any yet.';
/** It takes someone who manages a space, and does not matter which: the inbox is the person's own. */
async function makeInbox() {
  // The space this browser had open last comes first, as it nearly always is one of theirs.
  const sites = (await listSites(null)).sort((a, b) => Number(!!b.current) - Number(!!a.current));
  let refused: unknown = new Error(NO_INBOX);
  for (const { slug } of sites) {
    try {
      return await createMessageInbox(slug);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 403)) throw e;
      refused = e;
    }
  }
  throw refused;
}

export function useMessageInbox(active: boolean) {
  const { inbox, error: lookError } = useSyncExternalStore(watch, () => known);
  const [error, setError] = useState('');
  const [making, setMaking] = useState(false);
  useEffect(() => {
    if (!active || inbox?.ready) return;
    let stopped = false;
    const look = () =>
      getMessageInbox().then(
        (r) => {
          if (stopped) return;
          learn({ inbox: r.inbox, error: '' });
          if (r.inbox && !r.inbox.ready && !askedAgain) {
            askedAgain = true;
            makeInbox().catch(() => {});
          }
        },
        (e) => !stopped && learn({ error: reason(e) }),
      );
    look();
    // Looked up again while it is being made, and while a lookup has not answered yet.
    const timer = inbox === undefined || (inbox && !inbox.ready) ? window.setInterval(look, 3000) : undefined;
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [active, inbox?.ready, inbox?.slug]);

  async function make() {
    setMaking(true);
    setError('');
    try {
      learn({ inbox: (await makeInbox()).inbox });
    } catch (e) {
      setError(
        e instanceof ApiError && e.status === 403
          ? NO_INBOX
          : reason(e),
      );
    } finally {
      setMaking(false);
    }
  }
  return { inbox, error: error || lookError, making, make };
}

/**
 * What each connected GitHub token is for and how it fares, by source id. Read again when an account
 * changes, and when it is `wanted` again: the Inbox may have found out meanwhile that one is refused.
 * GitHub is asked about one that does not say its owner, or whose last read failed, once a visit: the
 * app does not hold the token, so only the platform can ask.
 */
export function useGithubAccounts(space: Space, wanted: boolean): Map<string, GithubAccount> {
  const [accounts, setAccounts] = useState<Map<string, GithubAccount>>(new Map());
  const asked = useRef(new Set<string>());
  const version = space.saveVersion;
  useEffect(() => {
    if (!wanted) return;
    let stopped = false;
    const show = (list: GithubAccount[]) => !stopped && setAccounts(new Map(list.map((a) => [a.sourceId, a])));
    (async () => {
      const { accounts } = await getGithubAccounts();
      show(accounts);
      const unsure = accounts.filter((a) => !a.refused && (!a.owner || a.failing) && !asked.current.has(a.sourceId));
      if (!unsure.length || stopped) return;
      for (const a of unsure) {
        asked.current.add(a.sourceId);
        await checkGithubAccount(a.sourceId);
      }
      // GitHub is asked in a moment, not at once.
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      if (!stopped) show((await getGithubAccounts()).accounts);
    })().catch(() => {}); // The rows stand without it: what is missing is the small print.
    return () => {
      stopped = true;
    };
  }, [wanted, version]);
  return accounts;
}

/**
 * One live connection to the inbox, shared by whoever shows it (the Inbox, and each connection in
 * Connections): what is connected in one shows in the others at once. It closes when the last one
 * goes, a moment later, so a remount does not open it again. Null for someone with no inbox (yet).
 */
const shared = new Map<string, { space: Space; users: number; closing?: number }>();

const nothing = () => () => {};

export function useInboxSpace(slug: string): Space;
export function useInboxSpace(slug: string | null): Space | null;
export function useInboxSpace(slug: string | null) {
  const entry = useMemo(() => {
    if (slug === null) return null;
    let found = shared.get(slug);
    if (!found) {
      found = { space: new Space({ slug, name: 'Your inbox', current: false }), users: 0 };
      shared.set(slug, found);
    }
    return found;
  }, [slug]);
  useEffect(() => {
    if (!entry) return;
    entry.users++;
    window.clearTimeout(entry.closing);
    return () => {
      entry.users--;
      if (entry.users) return;
      entry.closing = window.setTimeout(() => {
        if (entry.users) return;
        shared.delete(slug!);
        entry.space.close();
      }, 1000);
    };
  }, [entry, slug]);
  // The shell re-renders for the spaces it shows; the inbox is not one of them, so it listens itself.
  useSyncExternalStore(entry?.space.subscribe ?? nothing, () => entry?.space.revision() ?? 0);
  return entry?.space ?? null;
}
