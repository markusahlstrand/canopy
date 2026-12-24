import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, GitBranch, ListChecks, Lock, MessageSquare, Rss, Undo2 } from 'lucide-react';
import type { MessageInbox } from '../../api';
import type { DriveClient } from '../api.generated';
import { initials } from '../contacts/model';
import { reads, type Space, useActive, useRead } from '../data';
import { Segments } from '../documents/segments';
import { Empty, Loading, ReadError, SectionLink } from '../ui';
import { reason } from './approvals';
import { askForNew, count, FEED, PROVIDERS, short, SHOWS, when, type Provider } from './inbox-state';
import type { Place } from './place';
import { useSave } from './relevance';
import { KIND } from './thread';

type Source = Awaited<ReturnType<DriveClient['messageSources']>>['sources'][number];
type Thread = Awaited<ReturnType<DriveClient['listMessageThreads']>>['entries'][number];
type Hit = Awaited<ReturnType<DriveClient['searchMessages']>>['hits'][number];
/**
 * The thread list pages by its own cursor, not the platform's paged reads, so the client hands back
 * `{ entries, next }` as the operation answered it. The generated type unwraps any answer of that
 * shape to its rows, so both are accepted here.
 */
const rowsOf = (data: unknown): Thread[] => (Array.isArray(data) ? (data as Thread[]) : ((data as { entries?: Thread[] } | undefined)?.entries ?? []));
const nextOf = (data: unknown): string | null => (Array.isArray(data) ? null : ((data as { next?: string | null } | undefined)?.next ?? null));
/** Threads read at a time. */
const PAGE = 20;

type Show = keyof typeof SHOWS;

/** A link to Connections, where GitHub and Slack accounts are connected and disconnected. */
const ConnectionsLink = ({ children }: { children: ReactNode }) => <SectionLink href="/settings/connections#connection-github">{children}</SectionLink>;

type Props = {
  inbox: MessageInbox | null | undefined;
  error?: string;
  /** The person's own inbox, once it is ready: a space only they read. */
  space: Space | null;
  place: Place;
  decisions?: number;
  problems?: number;
  onOpen: (place: Place) => void;
};

export function InboxList({ inbox, error, space, place, decisions, problems, onOpen }: Props) {
  // The row that was opened last gets the focus back when what it opened is closed.
  const [last, setLast] = useState('');
  const open = (next: Place) => {
    setLast(next.kind === 'thread' ? next.id : next.kind);
    onOpen(next);
  };
  const waiting = [
    decisions ? `${decisions} to decide` : '',
    problems ? count(problems, 'problem') : '',
  ].filter(Boolean);
  return (
    <section
      className="inbox-messages"
      aria-label="Messages"
      onKeyDown={(e) => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        const rows = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('.thread'));
        const i = rows.indexOf(e.target as HTMLElement);
        if (i < 0) return;
        e.preventDefault();
        rows[i + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
      }}
    >
      <ul className="threads">
        <li data-current={place.kind === 'you' || undefined}>
          <button type="button" className="thread" data-last={last === 'you' || undefined} aria-current={place.kind === 'you' || undefined} onClick={() => open({ kind: 'you' })}>
            <span className="face" data-shape="icon">
              <ListChecks size={19} aria-hidden />
            </span>
            <span className="said">
              <strong>Waiting for you</strong>
              <small>{waiting.join(' · ') || (decisions === undefined || problems === undefined ? 'Checking…' : 'Nothing right now')}</small>
            </span>
          </button>
        </li>
      </ul>
      {error && <p role="alert">{error}</p>}
      {inbox === undefined && !error ? (
        <Loading as="rows" rows={3}>Loading conversations…</Loading>
      ) : inbox === null ? (
        <p className="note">
          Bring your GitHub issues, pull requests and discussions and your Slack conversations here. They stay yours: nobody else in Canopy can read them.{' '}
          <ConnectionsLink>Connect GitHub or Slack in Connections</ConnectionsLink>
        </p>
      ) : inbox && !inbox.ready ? (
        <Empty>Setting up your inbox…</Empty>
      ) : space ? (
        <Conversations space={space} current={place.kind === 'thread' ? place.id : ''} last={last} onOpen={(id) => open({ kind: 'thread', id })} />
      ) : null}
      <p className="note">
        <SectionLink href="/inbox?show=addresses">Addresses to forward mail to</SectionLink>
      </p>
    </section>
  );
}

type Opens = { current: string; last: string; onOpen: (id: string) => void };

/** The person's own conversations, whichever account they came from. Nothing here is ever shared. */
function Conversations({ space, ...opens }: { space: Space } & Opens) {
  const sources = useRead(space, reads.messageSources({}));
  const active = useActive();
  const [syncing, setSyncing] = useState(0);
  const [synced, setSynced] = useState(0);
  /** Why the last sync could not reach the platform, and each account's own failure, by source id. */
  const [syncError, setSyncError] = useState('');
  const [failed, setFailed] = useState<Record<string, string>>({});
  // Opening the Inbox, and coming back to it, is what asks the platform for what is new (no webhooks
  // yet). Nothing is asked while it is hidden.
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    askForNew().then(
      ({ synced }) => {
        if (stopped) return;
        setSyncError('');
        setFailed(Object.fromEntries(synced.filter((s) => s.outcome === 'failed').map((s) => [s.sourceId, s.error ?? 'The last read failed.'])));
        setSynced((n) => n + 1);
        space.refresh();
      },
      (e) => !stopped && setSyncError(reason(e)),
    );
    return () => {
      stopped = true;
    };
  }, [space, active, syncing]);
  const again = () => setSyncing((n) => n + 1);
  const TryAgain = (
    <wa-button appearance="plain" size="small" onClick={again}>
      Try again
    </wa-button>
  );
  const [picked, pick] = useState<Show>('All');
  const [searching, setSearching] = useState(false);
  const list = (sources.data?.sources ?? []).filter((s) => s.state === 'active' || (s.messages > 0 && !s.erased_at));
  const shows = (Object.keys(SHOWS) as Show[]).filter((s) => s === 'All' || s === 'Done' || list.some((source) => source.provider === SHOWS[s]));
  const show = shows.includes(picked) ? picked : 'All';
  const broken = list.filter((s) => failed[s.id] && s.state === 'active');
  const feeds = broken.filter((s) => s.provider === FEED);
  return (
    <>
      <ReadError space={space} name="Accounts" error={sources.error} />
      {syncError && (
        <p role="alert">
          Could not ask for what is new: {syncError} {TryAgain}
        </p>
      )}
      {broken.filter((s) => s.provider !== FEED).map((s) => (
        <p role="alert" key={s.id}>
          {PROVIDERS[s.provider] ?? s.provider} {s.account_label} · The last read failed: {failed[s.id]} {TryAgain}
        </p>
      ))}
      {!!feeds.length && <p role="alert">Could not be read just now: {feeds.map((f) => f.account_label ?? 'a new feed').join(', ')}</p>}
      {!!list.length && (
        <div className="inbox-filters">
          <Segments of={shows} on={show} onPick={pick} label="Show" />
          <Search space={space} changed={`${space.saveVersion}:${synced}`} onSearching={setSearching} {...opens} />
        </div>
      )}
      {!!list.length && !searching && (
        <>
          {show !== 'Done' && <Needs space={space} provider={SHOWS[show]} {...opens}>{(needs) => <Threads key={show} space={space} provider={SHOWS[show]} away={false} without={needs} {...opens} />}</Needs>}
          {show === 'Done' && <Threads key="done" space={space} away without={[]} {...opens} />}
        </>
      )}
      {sources.loading ? (
        <Loading as="rows" rows={3}>Loading conversations…</Loading>
      ) : (
        <div className="accounts">
          {list.filter((s) => s.provider !== FEED).map((s) => (
            <Account key={s.id} source={s} />
          ))}
          {list.some((s) => s.provider === FEED) && (
            <small>
              Feeds · {count(list.filter((s) => s.provider === FEED).length, 'feed')} · {count(list.filter((s) => s.provider === FEED).reduce((n, f) => n + f.threads, 0), 'article')}
            </small>
          )}
          <p className="connections-link">
            {!list.length && sources.data && 'No account connected yet. '}
            <ConnectionsLink>{list.length || !sources.data ? 'Connect or disconnect accounts in Connections' : 'Connect GitHub or Slack in Connections'}</ConnectionsLink>
          </p>
        </div>
      )}
    </>
  );
}

/** Which accounts the list is made of, and who each reads as. */
function Account({ source }: { source: Source }) {
  return (
    <small>
      <b>{PROVIDERS[source.provider] ?? source.provider}</b> · {source.account_label ?? 'connecting…'}
      {source.receiver_name && <span> · reads as {source.receiver_name}</span>}
      {' · '}
      {source.state === 'active' ? '' : 'Disconnected · '}
      {count(source.threads, 'conversation')}
      {!!source.shown_elsewhere && ` · ${source.shown_elsewhere} more shown under another connection`}
      {source.last_landed_at && ' · updated ' + when(source.last_landed_at)}
    </small>
  );
}

/** Those somebody waits for an answer in come first, and are left out of the rest. */
function Needs({ space, provider, children, ...opens }: { space: Space; provider?: Provider; children: (ids: string[]) => ReactNode } & Opens) {
  const read = useRead(space, reads.relevantThreads({}));
  const sources = useRead(space, reads.messageSources({}));
  const of = (t: Thread) => sources.data?.sources.find((s) => s.id === t.source_id)?.provider;
  const needs = (read.data?.needs ?? []).filter((t) => !provider || of(t) === provider);
  return (
    <>
      {!!needs.length && (
        <>
          <h2>Needs an answer</h2>
          <ul className="threads">
            {needs.map((t) => (
              <Row key={t.id} space={space} thread={t} {...opens} />
            ))}
          </ul>
          <h2>The rest</h2>
        </>
      )}
      {children(needs.map((t) => t.id))}
    </>
  );
}

/**
 * Threads newest first, a page at a time. A further page is its own read, after the cursor the last
 * one answered, so what was shown stays while more comes in below it.
 */
function Threads({ space, provider, away, without, after, ...opens }: { space: Space; provider?: Provider; away: boolean; without: string[]; after?: string } & Opens) {
  const read = useRead(space, reads.listMessageThreads({ ...(provider ? { provider } : {}), away, limit: PAGE, ...(after ? { after } : {}) }));
  const [more, setMore] = useState('');
  const threads = rowsOf(read.data);
  const next = nextOf(read.data);
  const shown = threads.filter((t) => !without.includes(t.id));
  return (
    <>
      <ReadError space={space} name="Conversations" error={read.error} />
      {shown.length ? (
        <ul className="threads">
          {shown.map((t) => (
            <Row key={t.id} space={space} thread={t} away={away} {...opens} />
          ))}
        </ul>
      ) : read.loading ? (
        <Loading as={after ? 'line' : 'rows'} rows={3}>Loading conversations…</Loading>
      ) : (
        !after && read.data && !next && !without.length && <Empty>{away ? 'What you mark as done is here, until something new is written in it.' : 'Nothing here yet. The first read can take a few minutes.'}</Empty>
      )}
      {next &&
        (more === next ? (
          <Threads key={more} space={space} provider={provider} away={away} without={without} after={more} {...opens} />
        ) : (
          <wa-button appearance="plain" size="small" onClick={() => setMore(next)}>
            Show more
          </wa-button>
        ))}
    </>
  );
}

function Face({ thread: t }: { thread: Thread }) {
  if (t.channel.kind === 'dm')
    return (
      <span className="face" aria-hidden>
        {initials(t.latest?.sender_name ?? '')}
      </span>
    );
  const Icon = t.channel.kind === 'repo' ? GitBranch : t.title ? Rss : MessageSquare;
  return (
    <span className="face" data-shape="icon">
      <Icon size={19} aria-hidden />
    </span>
  );
}

function Row({ space, thread: t, away, current, last, onOpen }: { space: Space; thread: Thread; away?: boolean } & Opens) {
  const { error, busy, save } = useSave(space);
  const title = t.title ?? (t.kind === 'thread' ? (t.latest?.excerpt ?? '(deleted)') : '(removed)');
  const [who, said] = [t.latest?.sender_name, t.latest ? (t.latest.excerpt ?? '(deleted)') : ''];
  return (
    <li data-current={t.id === current || undefined}>
      <button type="button" className="thread" data-thread={t.id} data-last={t.id === last || undefined} aria-current={t.id === current || undefined} onClick={() => onOpen(t.id)}>
        <Face thread={t} />
        <span className="said">
          <span className="where">
            <span>
              {t.channel.visibility !== 'public' && <Lock size={12} aria-label="Private" />}
              {t.channel.name ?? '(removed)'}
              {t.channel.kind === 'repo' && ' · ' + (KIND[t.kind] ?? t.kind)}
              {t.state && ' · ' + t.state}
            </span>
            <time dateTime={t.last_message_at} title={when(t.last_message_at)}>
              {short(t.last_message_at)}
            </time>
          </span>
          <strong>{title}</strong>
          {/* A Slack thread has no title of its own, so what was said is not said twice. */}
          {(t.title || who) && (
            <small>
              {who && who + (t.title ? ': ' : '')}
              {t.title && said}
            </small>
          )}
        </span>
      </button>
      <button
        type="button"
        className="icon done"
        disabled={busy}
        title={away ? 'Bring back' : 'Done, until something new is written'}
        aria-label={(away ? 'Bring back: ' : 'Done: ') + title}
        onClick={() => save(t.id, (api) => api.putAwayMessageThread({ threadId: t.id, away: !away }))}
      >
        {away ? <Undo2 size={17} aria-hidden /> : <Check size={18} aria-hidden />}
      </button>
      {error && <p role="alert">{error}</p>}
    </li>
  );
}

/**
 * Search over the person's conversations. What it shows is asked again whenever the messages change
 * (`changed`: a disconnect, a sync), so an account's erased messages do not linger in the hits, and
 * an answer to a search asked before the change is dropped.
 */
function Search({ space, changed, onSearching, current, last, onOpen }: { space: Space; changed: string; /** Its hits stand where the list was. */ onSearching: (on: boolean) => void } & Opens) {
  const [term, setTerm] = useState('');
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [error, setError] = useState('');
  const [looking, setLooking] = useState(false);
  const asked = useRef(0);
  const searched = useRef('');
  async function search(text = term.trim()) {
    const mine = ++asked.current;
    searched.current = text;
    setError('');
    onSearching(text.length >= 2);
    setLooking(text.length >= 2);
    if (text.length < 2) return setHits(null);
    try {
      const { hits } = await space.client().searchMessages({ term: text });
      if (mine === asked.current) setHits(hits);
    } catch (e) {
      if (mine === asked.current) setError(reason(e));
    } finally {
      if (mine === asked.current) setLooking(false);
    }
  }
  useEffect(() => {
    if (!searched.current) return;
    setHits(null);
    void search(searched.current);
    // Only a change to the messages asks again; typing does not.
  }, [changed]);
  return (
    <div className="search">
      <form
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          void search();
        }}
      >
        <input
          type="search"
          aria-label="Search your conversations"
          placeholder="Search your conversations"
          value={term}
          onChange={(e) => {
            setTerm(e.currentTarget.value);
            // Emptied, it is the list again.
            if (!e.currentTarget.value) void search('');
          }}
        />
      </form>
      {error && <p role="alert">{error}</p>}
      {looking && <Loading as="line">Searching…</Loading>}
      {hits && !hits.length && !looking && <Empty>No conversation mentions that.</Empty>}
      {!!hits?.length && (
        <ul className="threads">
          {hits.map((hit) => (
            <li key={hit.message_id} data-current={hit.thread_id === current || undefined}>
              <button type="button" className="thread" data-last={hit.thread_id === last || undefined} onClick={() => onOpen(hit.thread_id)}>
                <span className="said">
                  <strong>{hit.thread_title ?? '(removed)'}</strong>
                  <small>
                    {hit.sender_name ?? 'Someone'}: {hit.excerpt ?? ''} · {when(hit.sent_at)}
                  </small>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
