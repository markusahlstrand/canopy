import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { DriveClient } from '../api.generated';
import { reads, type Space, useActive, useRead } from '../data';
import { navigate, useRoute } from '../route';
import { Empty, Loading, ReadError, SectionLink, SidePanel } from '../ui';
import { reason } from './approvals';
import { askForNew, count, FEED, PROVIDERS, useInboxSpace, useMessageInbox, when } from './inbox-state';
import './style.css';

type Source = Awaited<ReturnType<DriveClient['messageSources']>>['sources'][number];
type Thread = Awaited<ReturnType<DriveClient['listMessageThreads']>>['entries'][number];
type Hit = Awaited<ReturnType<DriveClient['searchMessages']>>['hits'][number];

const value = (e: Event) => (e.currentTarget as HTMLInputElement).value;
/**
 * The thread list pages by its own cursor, not the platform's paged reads, so the client hands back
 * `{ entries, next }` as the operation answered it. The generated type unwraps any answer of that
 * shape to its rows, so both are accepted here.
 */
const rowsOf = (data: unknown): Thread[] =>
  Array.isArray(data) ? (data as Thread[]) : ((data as { entries?: Thread[] } | undefined)?.entries ?? []);
const nextOf = (data: unknown): string | null =>
  Array.isArray(data) ? null : ((data as { next?: string | null } | undefined)?.next ?? null);
/** Threads read at a time, per account. */
const PAGE = 20;
const KIND: Record<string, string> = { issue: 'Issue', pull_request: 'Pull request', discussion: 'Discussion', thread: 'Thread' };

/** A link to Connections, where GitHub and Slack accounts are connected and disconnected. */
const ConnectionsLink = ({ provider = 'github', children }: { provider?: string; children: ReactNode }) => (
  <SectionLink href={'/v2/settings/connections#connection-' + provider}>{children}</SectionLink>
);

/**
 * The person's own conversations from GitHub and Slack, kept in their inbox: a space only they read.
 * Each account is shown apart, with who it reads as, and nothing here is ever shared: a private
 * repo's or channel's thread carries a lock. Accounts are connected in Connections.
 */
export function Messages() {
  const active = useActive();
  const { inbox, error } = useMessageInbox(active);
  return (
    <section className="inbox-messages" aria-label="Messages">
      <h2>Conversations</h2>
      {error && <p role="alert">{error}</p>}
      {inbox === undefined && !error ? (
        <Loading as="rows" rows={2}>Loading conversations…</Loading>
      ) : inbox === null ? (
        <p>
          Bring your GitHub issues, pull requests and discussions and your Slack conversations here. They stay yours:
          nobody else in Canopy can read them. <ConnectionsLink>Connect GitHub or Slack in Connections</ConnectionsLink>
        </p>
      ) : inbox && !inbox.ready ? (
        <Empty>Setting up your inbox…</Empty>
      ) : inbox ? (
        <Conversations slug={inbox.slug} />
      ) : null}
    </section>
  );
}

function Conversations({ slug }: { slug: string }) {
  const space = useInboxSpace(slug);
  const sources = useRead(space, reads.messageSources({}));
  const [picked, setOpen] = useState<string | null>(null);
  // Search opens a conversation by its address.
  const linked = useRoute().query.get('thread');
  const open = linked ?? picked;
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

  const list = (sources.data?.sources ?? []).filter((s) => s.state === 'active' || (s.messages > 0 && !s.erased_at));
  return (
    <>
      <ReadError space={space} name="Accounts" error={sources.error} />
      {syncError && (
        <p role="alert">
          Could not ask for what is new: {syncError}{' '}
          <wa-button appearance="plain" size="small" onClick={again}>
            Try again
          </wa-button>
        </p>
      )}
      {list.filter((s) => s.provider !== FEED).map((source) => (
        <Account key={source.id} space={space} source={source} failed={failed[source.id]} onRetry={again} onOpen={setOpen} />
      ))}
      <Feeds space={space} feeds={list.filter((s) => s.provider === FEED)} failed={failed} onOpen={setOpen} />
      {sources.loading ? (
        <Loading as="rows" rows={2}>Loading conversations…</Loading>
      ) : (
        <p className="connections-link">
          {list.length || !sources.data ? (
            <ConnectionsLink>Connect or disconnect accounts in Connections</ConnectionsLink>
          ) : (
            <>
              No account connected yet. <ConnectionsLink>Connect GitHub or Slack in Connections</ConnectionsLink>
            </>
          )}
        </p>
      )}
      {!!list.length && <Search space={space} changed={`${space.saveVersion}:${synced}`} onOpen={setOpen} />}
      {open && (
        <ThreadPanel
          space={space}
          threadId={open}
          onClose={() => {
            setOpen(null);
            if (linked) navigate('/v2/inbox', true);
          }}
        />
      )}
    </>
  );
}

/** Every feed together, newest first: a feed is one site, and nobody reads them one site at a time. */
function Feeds({ space, feeds, failed, onOpen }: { space: Space; feeds: Source[]; failed: Record<string, string>; onOpen: (id: string) => void }) {
  if (!feeds.length) return null;
  const broken = feeds.filter((f) => failed[f.id] && f.state === 'active');
  return (
    <div className="account">
      <div className="row">
        <div className="grow">
          <strong>Feeds</strong> · {count(feeds.length, 'feed')}
          <div>
            <small>{count(feeds.reduce((n, f) => n + f.threads, 0), 'article')}</small>
          </div>
          {!!broken.length && <div role="alert">Could not be read just now: {broken.map((f) => f.account_label ?? 'a new feed').join(', ')}</div>}
        </div>
      </div>
      <Threads space={space} provider={FEED} active={feeds.some((f) => f.state === 'active')} onOpen={onOpen} />
    </div>
  );
}

function Account({ space, source, failed, onRetry, onOpen }: { space: Space; source: Source; failed?: string; onRetry: () => void; onOpen: (id: string) => void }) {
  const provider = PROVIDERS[source.provider] ?? source.provider;
  return (
    <div className="account">
      <div className="row">
        <div className="grow">
          <strong>{provider}</strong> · {source.account_label ?? 'connecting…'}
          {source.receiver_name && <small> · reads as {source.receiver_name}</small>}
          <div>
            <small>
              {source.state === 'active' ? '' : 'Disconnected · '}
              {count(source.threads, 'conversation')} · {count(source.messages, 'message')}
              {source.last_landed_at && ' · updated ' + when(source.last_landed_at)}
            </small>
          </div>
          {failed && source.state === 'active' && (
            <div role="alert">
              The last read failed: {failed}{' '}
              <wa-button appearance="plain" size="small" onClick={onRetry}>
                Try again
              </wa-button>
            </div>
          )}
        </div>
      </div>
      <Threads space={space} sourceId={source.id} active={source.state === 'active'} elsewhere={source.shown_elsewhere} onOpen={onOpen} />
    </div>
  );
}

/**
 * One account's threads, newest first, a page at a time. A further page is its own read, after the
 * cursor the last one answered, so what was shown stays while more comes in below it.
 */
function Threads({ space, sourceId, provider, active, elsewhere = 0, after, onOpen }: { space: Space; sourceId?: string; provider?: typeof FEED; active: boolean; elsewhere?: number; after?: string; onOpen: (id: string) => void }) {
  const read = useRead(space, reads.listMessageThreads({ ...(sourceId ? { sourceId } : {}), ...(provider ? { provider } : {}), limit: PAGE, ...(after ? { after } : {}) }));
  const [more, setMore] = useState('');
  const threads = rowsOf(read.data);
  const next = nextOf(read.data);
  return (
    <>
      <ReadError space={space} name="Conversations" error={read.error} />
      {threads.length ? (
        <ul className="threads">
          {threads.map((t) => (
            <li key={t.id}>
              <button type="button" className="thread" onClick={() => onOpen(t.id)}>
                <span className="where">
                  {t.channel.visibility !== 'public' && (
                    <span className="lock" title="Private in the source" aria-label="Private">
                      🔒{' '}
                    </span>
                  )}
                  {t.channel.name ?? '(removed)'}
                  {!provider && ' · ' + (KIND[t.kind] ?? t.kind)}
                  {t.state && ' · ' + t.state}
                </span>
                <strong>{t.title ?? (t.kind === 'thread' ? (t.latest?.excerpt ?? '(deleted)') : '(removed)')}</strong>
                {t.latest && (
                  <small>
                    {(t.latest.sender_name ?? !provider) && (t.latest.sender_name ?? 'Someone') + ': '}
                    {t.latest.excerpt ?? '(deleted)'} · {when(t.latest.sent_at)}
                  </small>
                )}
              </button>
            </li>
          ))}
        </ul>
      ) : read.loading ? (
        <Loading as={after ? 'line' : 'rows'} rows={3}>Loading conversations…</Loading>
      ) : (
        !after && active && read.data && (
          <Empty>
            {elsewhere
              ? 'Another of your connections reads the same repositories, and their conversations are shown there.'
              : 'Nothing here yet. The first read can take a few minutes.'}
          </Empty>
        )
      )}
      {next &&
        (more === next ? (
          <Threads key={more} space={space} {...(sourceId ? { sourceId } : {})} {...(provider ? { provider } : {})} active={active} after={more} onOpen={onOpen} />
        ) : (
          <wa-button appearance="plain" size="small" onClick={() => setMore(next)}>
            Show more
          </wa-button>
        ))}
    </>
  );
}

/**
 * Search over the person's conversations. What it shows is asked again whenever the messages change
 * (`changed`: a disconnect, a sync), so an account's erased messages do not linger in the hits, and
 * an answer to a search asked before the change is dropped.
 */
function Search({ space, changed, onOpen }: { space: Space; changed: string; onOpen: (id: string) => void }) {
  const [term, setTerm] = useState('');
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [error, setError] = useState('');
  const [looking, setLooking] = useState(false);
  const asked = useRef(0);
  const searched = useRef('');
  async function search(text = term.trim()) {
    const current = ++asked.current;
    searched.current = text;
    setError('');
    setLooking(text.length >= 2);
    if (text.length < 2) return setHits(null);
    try {
      const { hits } = await space.client().searchMessages({ term: text });
      if (current === asked.current) setHits(hits);
    } catch (e) {
      if (current === asked.current) setError(reason(e));
    } finally {
      if (current === asked.current) setLooking(false);
    }
  }
  useEffect(() => {
    if (!searched.current) return;
    setHits(null);
    search(searched.current);
    // Only a change to the messages asks again; typing does not.
  }, [changed]);
  return (
    <div className="search">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          search();
        }}
      >
        <wa-input type="search" label="Search your conversations" value={term} onInput={(e) => setTerm(value(e))} />
      </form>
      {error && <p role="alert">{error}</p>}
      {looking && <Loading as="line">Searching…</Loading>}
      {hits && !hits.length && !looking && <Empty>No conversation mentions that.</Empty>}
      {hits?.map((hit) => (
        <button key={hit.message_id} type="button" className="thread" onClick={() => onOpen(hit.thread_id)}>
          <strong>{hit.thread_title ?? '(removed)'}</strong>
          <small>
            {hit.sender_name ?? 'Someone'}: {hit.excerpt ?? ''} · {when(hit.sent_at)}
          </small>
        </button>
      ))}
    </div>
  );
}

export function ThreadPanel({ space, threadId, onClose }: { space: Space; threadId: string; onClose: () => void }) {
  const thread = useRead(space, reads.getMessageThread({ threadId }));
  const t = thread.data;
  return (
    <SidePanel title={t?.title ?? 'Conversation'} onClose={onClose}>
      <ReadError space={space} name="Conversation" error={thread.error} />
      {thread.loading && <Loading as="rows" rows={3}>Loading conversation…</Loading>}
      {t && (
        <div className="inbox-thread">
          <p>
            <small>
              {t.channel.visibility !== 'public' && '🔒 '}
              {t.channel.name ?? '(removed)'} · {KIND[t.kind] ?? t.kind}
              {t.state && ' · ' + t.state}
              {t.url && (
                <>
                  {' · '}
                  <a href={t.url} target="_blank" rel="noopener">
                    {t.channel.kind === 'repo' ? 'Open in GitHub' : t.title ? 'Open the article' : 'Open in Slack'}
                  </a>
                </>
              )}
            </small>
          </p>
          {t.messages_in_order.map((m) => (
            <article key={m.id} className={m.from_receiver ? 'mine' : undefined}>
              <header>
                <strong>{m.from_receiver ? 'You' : (m.sender_name ?? (t.channel.kind !== 'repo' && t.title ? t.channel.name : 'Someone'))}</strong>{' '}
                <small>
                  {when(m.sent_at)}
                  {m.edited_at && ' · edited'}
                </small>
              </header>
              {m.deleted_at ? <p className="muted">This message was deleted.</p> : <p className="body">{m.body}</p>}
            </article>
          ))}
        </div>
      )}
    </SidePanel>
  );
}
