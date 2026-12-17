import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ApiError,
  connectGithub,
  connectSlack,
  createMessageInbox,
  disconnectMessageSource,
  getMessageInbox,
  syncMessages,
  type MessageInbox,
} from '../../api';
import { slackAppManifest } from '@canopy/connector-slack-messages/manifest';
import type { DriveClient } from '../api.generated';
import { reads, Space, useActive, useRead } from '../data';
import { Confirm, Empty, ReadError, SidePanel } from '../ui';
import { reason } from './approvals';
import './style.css';

type Source = Awaited<ReturnType<DriveClient['messageSources']>>['sources'][number];
type Thread = Awaited<ReturnType<DriveClient['listMessageThreads']>>['entries'][number];
type Hit = Awaited<ReturnType<DriveClient['searchMessages']>>['hits'][number];

const value = (e: Event) => (e.currentTarget as HTMLInputElement).value;
const PROVIDERS: Record<string, string> = { 'canopy.github': 'GitHub', 'canopy.slack': 'Slack' };
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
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
const count = (n: number, noun: string) => n + ' ' + noun + (n === 1 ? '' : 's');
const KIND: Record<string, string> = { issue: 'Issue', pull_request: 'Pull request', discussion: 'Discussion', thread: 'Thread' };

/**
 * The person's own conversations from GitHub (and later Slack), kept in their inbox: a space only
 * they read. Each account is shown apart, with who it reads as, and nothing here is ever shared:
 * a private repo's thread carries a lock, and reads as private as it is in GitHub.
 */
export function Messages() {
  const active = useActive();
  const [inbox, setInbox] = useState<MessageInbox | null | undefined>(undefined);
  const [error, setError] = useState('');
  const [making, setMaking] = useState(false);
  // An inbox found not made yet is asked for again, once a visit: a request the platform failed is
  // then made again, and one still under way is left as it is.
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
    // While the platform makes the space, look again every few seconds.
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
          ? 'For now, only someone who can create spaces can have an inbox for their GitHub conversations.'
          : reason(e),
      );
    } finally {
      setMaking(false);
    }
  }

  return (
    <section className="inbox-messages" aria-label="Messages">
      <h2>Conversations</h2>
      {error && <p role="alert">{error}</p>}
      {inbox === undefined && !error ? null : inbox === null ? (
        <div className="row">
          <div className="grow">
            Bring your GitHub issues, pull requests, reviews and discussions here. They stay yours: nobody else in
            Canopy can read them.
          </div>
          <wa-button variant="brand" size="small" disabled={making} onClick={make}>
            Set up
          </wa-button>
        </div>
      ) : inbox && !inbox.ready ? (
        <Empty>Setting up your inbox…</Empty>
      ) : inbox ? (
        <Conversations slug={inbox.slug} />
      ) : null}
    </section>
  );
}

function Conversations({ slug }: { slug: string }) {
  const space = useMemo(() => new Space({ slug, name: 'Your inbox', current: false }), [slug]);
  // The shell re-renders for the spaces it shows; the inbox is not one of them, so it listens itself.
  useSyncExternalStore(space.subscribe, space.revision);
  useEffect(() => () => space.close(), [space]);
  const sources = useRead(space, reads.messageSources({}));
  const [open, setOpen] = useState<string | null>(null);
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
    syncMessages().then(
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
      {list.map((source) => (
        <Account key={source.id} space={space} source={source} failed={failed[source.id]} onRetry={again} onOpen={setOpen} />
      ))}
      <Connect space={space} first={!list.length} />
      {!!list.length && <Search space={space} changed={`${space.saveVersion}:${synced}`} onOpen={setOpen} />}
      {open && <ThreadPanel space={space} threadId={open} onClose={() => setOpen(null)} />}
    </>
  );
}

function Account({ space, source, failed, onRetry, onOpen }: { space: Space; source: Source; failed?: string; onRetry: () => void; onOpen: (id: string) => void }) {
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState('');
  async function disconnect(keep: boolean) {
    setAsking(false);
    try {
      await disconnectMessageSource(source.id, keep);
      space.saved();
      space.refresh();
    } catch (e) {
      setError(reason(e));
    }
  }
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
          {error && <div role="alert">{error}</div>}
          {failed && source.state === 'active' && (
            <div role="alert">
              The last read failed: {failed}{' '}
              <wa-button appearance="plain" size="small" onClick={onRetry}>
                Try again
              </wa-button>
            </div>
          )}
        </div>
        {source.state === 'active' && (
          <wa-button appearance="outlined" size="small" onClick={() => setAsking(true)}>
            Disconnect
          </wa-button>
        )}
      </div>
      <Threads space={space} sourceId={source.id} active={source.state === 'active'} onOpen={onOpen} />
      {asking && (
        <Confirm
          title={'Disconnect ' + provider + ' ' + (source.account_label ?? '')}
          confirm="Disconnect and erase"
          onConfirm={() => disconnect(false)}
          onClose={() => setAsking(false)}
        >
          <p>Canopy stops reading this account and erases what it copied. Nothing changes in {provider}.</p>
          <wa-button appearance="plain" size="small" onClick={() => disconnect(true)}>
            Disconnect but keep what was copied
          </wa-button>
        </Confirm>
      )}
    </div>
  );
}

type Provider = 'github' | 'slack';
const MANIFEST = JSON.stringify(slackAppManifest(), null, 2);

/** Connect an account: a choice of GitHub or Slack, then that provider's few fields. */
function Connect({ space, first }: { space: Space; first: boolean }) {
  const [which, setWhich] = useState<Provider | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [days, setDays] = useState('90');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const field = (key: string) => (fields[key] ?? '').trim();
  // Read now: the event's target is gone by the time React runs the update.
  const set = (key: string) => (e: Event) => {
    const typed = value(e);
    setFields((f) => ({ ...f, [key]: typed }));
  };
  const close = () => { setWhich(null); setFields({}); setError(''); };
  async function submit() {
    setSaving(true);
    setError('');
    try {
      const backfillDays = Number(days);
      if (which === 'github') await connectGithub({ token: field('token'), backfillDays });
      else await connectSlack({ botToken: field('botToken'), ...(field('userToken') ? { userToken: field('userToken') } : {}), backfillDays });
      close();
      space.saved();
      space.refresh();
    } catch (e) {
      setError(reason(e));
    } finally {
      setSaving(false);
    }
  }
  if (!which)
    return (
      <div className="row connect-choice">
        <span className="grow">{first ? 'Connect an account:' : 'Connect another account:'}</span>
        <wa-button appearance="outlined" size="small" onClick={() => setWhich('github')}>
          GitHub
        </wa-button>
        <wa-button appearance="outlined" size="small" onClick={() => setWhich('slack')}>
          Slack
        </wa-button>
      </div>
    );
  const ready = which === 'github' ? field('token').length >= 20 : field('botToken').startsWith('xoxb-');
  return (
    <form
      className="connect"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {which === 'github' ? (
        <>
          <p>
            Create a <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">fine-grained token</a>{' '}
            with read-only access to Issues, Pull requests, Discussions and Metadata, for the repositories you want here.
            Canopy reads only what that token can read.
          </p>
          <p className="hint">
            An organization may block fine-grained tokens or ask an owner to approve one before it reads that organization's
            repositories. Until then, Canopy sees only your own.
          </p>
          <wa-input type="password" label="GitHub token" autocomplete="off" value={fields.token ?? ''} disabled={saving} onInput={set('token')} />
        </>
      ) : (
        <>
          <ol>
            <li>
              At <a href="https://api.slack.com/apps" target="_blank" rel="noopener">api.slack.com/apps</a>, choose Create New App →
              From a manifest, pick your workspace, and paste this. It only asks to read.
              <pre className="manifest">{MANIFEST}</pre>
            </li>
            <li>Install it to your workspace, and invite it to the channels you want here (<code>/invite @Canopy</code>).</li>
            <li>
              Paste its Bot User OAuth Token. To include your own direct messages and the private channels you are in, paste your User OAuth Token too;
              it is used for nothing else.
            </li>
          </ol>
          <wa-input type="password" label="Bot token (xoxb-…)" autocomplete="off" value={fields.botToken ?? ''} disabled={saving} onInput={set('botToken')} />
          <wa-input type="password" label="Your user token for direct messages and private channels (xoxp-…, optional)" autocomplete="off" value={fields.userToken ?? ''} disabled={saving} onInput={set('userToken')} />
        </>
      )}
      <wa-select label="Start from" value={days} disabled={saving} onChange={(e) => setDays(value(e))}>
        <wa-option value="30">The last month</wa-option>
        <wa-option value="90">The last three months</wa-option>
        <wa-option value="365">The last year</wa-option>
      </wa-select>
      {error && <p role="alert">{error}</p>}
      <div className="tools">
        <wa-button appearance="outlined" size="small" disabled={saving} onClick={close}>
          Cancel
        </wa-button>
        <wa-button variant="brand" size="small" type="submit" disabled={saving || !ready}>
          Connect {which === 'github' ? 'GitHub' : 'Slack'}
        </wa-button>
      </div>
    </form>
  );
}

/**
 * One account's threads, newest first, a page at a time. A further page is its own read, after the
 * cursor the last one answered, so what was shown stays while more comes in below it.
 */
function Threads({ space, sourceId, active, after, onOpen }: { space: Space; sourceId: string; active: boolean; after?: string; onOpen: (id: string) => void }) {
  const read = useRead(space, reads.listMessageThreads({ sourceId, limit: PAGE, ...(after ? { after } : {}) }));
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
                  {t.channel.name ?? '(removed)'} · {KIND[t.kind] ?? t.kind}
                  {t.state && ' · ' + t.state}
                </span>
                <strong>{t.title ?? (t.kind === 'thread' ? (t.latest?.excerpt ?? '(deleted)') : '(removed)')}</strong>
                {t.latest && (
                  <small>
                    {t.latest.sender_name ?? 'Someone'}: {t.latest.excerpt ?? '(deleted)'} · {when(t.latest.sent_at)}
                  </small>
                )}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        !after && active && read.data && <Empty>Nothing here yet. The first read can take a few minutes.</Empty>
      )}
      {next &&
        (more === next ? (
          <Threads key={more} space={space} sourceId={sourceId} active={active} after={more} onOpen={onOpen} />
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
  const asked = useRef(0);
  const searched = useRef('');
  async function search(text = term.trim()) {
    const current = ++asked.current;
    searched.current = text;
    setError('');
    if (text.length < 2) return setHits(null);
    try {
      const { hits } = await space.client().searchMessages({ term: text });
      if (current === asked.current) setHits(hits);
    } catch (e) {
      if (current === asked.current) setError(reason(e));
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
      {hits && !hits.length && <Empty>No conversation mentions that.</Empty>}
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

function ThreadPanel({ space, threadId, onClose }: { space: Space; threadId: string; onClose: () => void }) {
  const thread = useRead(space, reads.getMessageThread({ threadId }));
  const t = thread.data;
  return (
    <SidePanel title={t?.title ?? 'Conversation'} onClose={onClose}>
      <ReadError space={space} name="Conversation" error={thread.error} />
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
                    Open in {t.channel.kind === 'repo' ? 'GitHub' : 'Slack'}
                  </a>
                </>
              )}
            </small>
          </p>
          {t.messages_in_order.map((m) => (
            <article key={m.id} className={m.from_receiver ? 'mine' : undefined}>
              <header>
                <strong>{m.from_receiver ? 'You' : (m.sender_name ?? 'Someone')}</strong>{' '}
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
