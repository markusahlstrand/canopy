import { useEffect, useRef, useState } from 'react';
import { ArrowUp, ExternalLink, Plus, SlidersHorizontal, ThumbsDown, ThumbsUp } from 'lucide-react';
import { useActive, useRead, reads, type SectionProps, type Space } from '../data';
import { Segments } from '../documents/segments';
import { FEED, short, useInboxSpace, useMessageInbox, when } from '../inbox/inbox-state';
import { Picture } from '../inbox/picture';
import { LessOf, titleOf, useSave, Weights, whyText } from '../inbox/relevance';
import { ThreadPanel } from '../inbox/thread';
import { navigate, setAddress, useRoute } from '../route';
import { Empty, Loading, PageActions, SectionLink, SidePanel } from '../ui';
import { usePages, type Article, type Show } from './pages';
import './style.css';

const SHOWS: readonly Show[] = ['For you', 'Newest'];
const ADD = '/settings/connections#connection-feed';

/** The articles of the feeds the person follows: those worth knowing first, or simply the newest. */
export default function Feeds(_: SectionProps) {
  const active = useActive();
  const { inbox, error } = useMessageInbox(active);
  const space = useInboxSpace(inbox?.ready ? inbox.slug : null);
  return (
    <div className="relevance feeds-page">
      <PageActions>
        <wa-button size="small" appearance="outlined" onClick={() => navigate(ADD)}>
          <Plus slot="start" size={16} aria-hidden /> Add a feed
        </wa-button>
      </PageActions>
      {error && <p role="alert">{error}</p>}
      {space ? <Following space={space} /> : inbox === null ? <NoFeeds /> : !error && <Loading as="rows" rows={4}>Loading articles…</Loading>}
    </div>
  );
}

const NoFeeds = () => (
  <Empty>
    <span>
      You follow no feeds yet. <SectionLink href={ADD}>Add one</SectionLink>, a news site or a blog, and its articles come here.
    </span>
  </Empty>
);

function Following({ space }: { space: Space }) {
  const show: Show = useRoute().query.get('show') === 'newest' ? 'Newest' : 'For you';
  const sources = useRead(space, reads.messageSources({}));
  const [tuning, setTuning] = useState(false);
  const [weighed, weigh] = useState(false);
  const none = sources.data && !sources.data.sources.some((s) => s.provider === FEED && (s.state === 'active' || s.threads > 0));
  if (none) return <NoFeeds />;
  const erased = new Set(sources.data?.sources.filter((s) => s.erased_at).map((s) => s.id));
  return (
    <div className="feeds-two">
      <section aria-label="Articles">
        <div className="feeds-bar">
          <Segments of={SHOWS} on={show} onPick={(one) => {
            // The other list is read as it opens.
            weigh(false);
            setAddress(one === 'Newest' ? '/feeds?show=newest' : '/feeds', true);
          }} label="Show" />
          <button type="button" className="icon tune" title="What you see more of" aria-label="What you see more of" onClick={() => setTuning(true)}>
            <SlidersHorizontal size={19} aria-hidden />
          </button>
        </div>
        <Articles key={show} space={space} show={show} weighed={weighed} erased={erased} onAgain={() => weigh(false)} />
      </section>
      <aside aria-labelledby="feeds-more-of">
        <h2 id="feeds-more-of">What you see more of</h2>
        <Weights space={space} provider={FEED} onChange={() => weigh(true)} />
      </aside>
      {tuning && (
        <SidePanel title="What you see more of" onClose={() => setTuning(false)}>
          <div className="relevance">
            <Weights space={space} provider={FEED} onChange={() => weigh(true)} />
          </div>
        </SidePanel>
      )}
    </div>
  );
}

function Articles({ space, show, weighed, onAgain, erased }: { space: Space; show: Show; /** Feeds whose articles were taken away since. */ erased: ReadonlySet<string>; /** Something is weighed differently since the list was read. */ weighed: boolean; onAgain: () => void }) {
  const { entries, next, error, loading, fresh, more, retry, restart, change } = usePages(space, show);
  const [open, setOpen] = useState<string | null>(null);
  const [asking, setAsking] = useState<string[]>([]);
  const { error: failed, save } = useSave(space);
  const downs = useRef(new Map<string, Promise<boolean>>());
  const vote = async (t: Article, vote: 'up' | 'down' | null, about?: 'channel' | 'sender' | 'thread') => {
    const saved = await save(t.id, (api) => api.voteMessageThread({ threadId: t.id, vote, ...(about ? { about } : {}) }));
    if (saved) change(t.id, { vote });
    return saved;
  };
  const settle = (id: string, away = false) => {
    setAsking((all) => all.filter((a) => a !== id));
    // By time it is still where it was; ranked, it is one they would rather not have.
    if (away && show === 'For you') change(id, null);
  };
  async function less(t: Article) {
    if (t.vote === 'down') return void vote(t, null);
    setAsking((all) => [...all, t.id]);
    // Just this one until they say more, as on My Day.
    const saved = vote(t, 'down', 'thread');
    downs.current.set(t.id, saved);
    if (!(await saved)) settle(t.id);
  }
  return (
    <>
      {(fresh || (weighed && show === 'For you')) && !!entries?.length && (
        <div className="feeds-fresh">
          <button type="button" onClick={() => { onAgain(); restart(); }}>
            <ArrowUp size={16} aria-hidden /> {fresh ? 'New articles' : 'Show with your changes'}
          </button>
        </div>
      )}
      {failed && <p role="alert">{failed}</p>}
      {entries?.filter((t) => !erased.has(t.source_id)).map((t) =>
        asking.includes(t.id) ? (
          <LessOf
            key={t.id}
            name={titleOf(t)}
            channel={t.channel.name}
            sender={t.latest?.sender_name}
            onLess={async (about) => (await vote(t, 'down', about)) && settle(t.id, true)}
            // It goes once that is saved: answered sooner than that, and refused, it is still there.
            onJust={async () => (await downs.current.get(t.id)) && settle(t.id, true)}
            onUndo={async () => (await vote(t, null)) && settle(t.id)}
          />
        ) : (
          <ArticleRow key={t.id} article={t} onOpen={() => setOpen(t.id)} onMore={() => vote(t, t.vote === 'up' ? null : 'up')} onLess={() => less(t)} />
        ),
      )}
      {error ? (
        <p role="alert">
          Could not read {entries?.length ? 'more articles' : 'your articles'}: {error}{' '}
          <wa-button appearance="plain" size="small" onClick={retry}>
            Try again
          </wa-button>
        </p>
      ) : loading ? (
        <Loading as={entries?.length ? 'line' : 'rows'} rows={5}>{entries?.length ? 'Loading more articles…' : 'Loading articles…'}</Loading>
      ) : next === null ? (
        entries?.length ? <p className="feeds-end">That is everything from your feeds.</p> : <Empty>Nothing here yet. The first read of a feed can take a few minutes.</Empty>
      ) : null}
      {!!next && !error && <End key={next} onReach={more} />}
      {open && <ThreadPanel space={space} threadId={open} onClose={() => setOpen(null)} />}
    </>
  );
}

/** Where the list ends for now. More is read well before it comes into view. */
function End({ onReach }: { onReach: () => void }) {
  const line = useRef<HTMLDivElement>(null);
  const reach = useRef(onReach);
  reach.current = onReach;
  useEffect(() => {
    const seen = new IntersectionObserver(([e]) => e!.isIntersecting && reach.current(), { rootMargin: '900px 0px' });
    seen.observe(line.current!);
    return () => seen.disconnect();
  }, []);
  return <div ref={line} className="feeds-on" />;
}

function ArticleRow({ article: t, onOpen, onMore, onLess }: { article: Article; onOpen: () => void; onMore: () => void; onLess: () => void }) {
  const title = titleOf(t);
  const said = t.latest?.excerpt;
  return (
    <article className="feed-article">
      <div className="words">
        <p className="source">
          <b>{t.channel.name ?? '(removed)'}</b>
          <time dateTime={t.last_message_at} title={when(t.last_message_at)}>
            {short(t.last_message_at)}
          </time>
        </p>
        <h2>
          <button type="button" onClick={onOpen}>
            {title}
          </button>
        </h2>
        {said && said !== title && <p className="excerpt">{said}</p>}
        {t.why && t.why !== 'recent' && <p className="why">{whyText({ why: t.why, about: t.about ?? null })}</p>}
      </div>
      <Picture of={t.image} />
      <span className="thumbs">
        <button type="button" className="icon" title={'More from ' + (t.channel.name ?? 'here')} aria-label={'More like this: ' + title} aria-pressed={t.vote === 'up'} onClick={onMore}>
          <ThumbsUp size={18} aria-hidden />
        </button>
        <button type="button" className="icon" title="Less like this" aria-label={'Less like this: ' + title} aria-pressed={t.vote === 'down'} onClick={onLess}>
          <ThumbsDown size={18} aria-hidden />
        </button>
        {t.url && (
          <a className="icon" href={t.url} target="_blank" rel="noopener noreferrer" title="Open the article" aria-label={'Open the article: ' + title}>
            <ExternalLink size={18} aria-hidden />
          </a>
        )}
      </span>
    </article>
  );
}
