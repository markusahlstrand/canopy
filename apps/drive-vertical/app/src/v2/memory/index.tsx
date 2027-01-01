import { useLayoutEffect, useRef, useState } from 'react';
import { initialsOf } from '@substrat-run/elements/session';
import { nameKey, type GraphEntity } from '@canopy/scope-drive/spec/model';
import { reads, useReads, type Result, type SectionProps, type Space } from '../data';
import type { DriveClient } from '../api.generated';
import { navigate, useRoute } from '../route';
import { Empty, Loading, Pending, ReadError, SectionLink, SpaceLabel, WriteStatus } from '../ui';
import { displayName, EntityLink, matches } from './evidence';
import { Facts, Profile } from './facts';
import { IdentifierMatches } from './matches';
import { Corrections, RemoveEntity } from './corrections';
import { Merge } from './merge';
import { ContactLink } from './contact';
import { Review } from './review';
import { ByEntity } from './by-entity';
import { changes, useMemoryReview } from './model';
import './style.css';

const kinds = { people: 'Person', organizations: 'Organization', places: 'Place' } as const;
const tabs = ['people', 'organizations', 'places', 'facts', 'review'];
type Entry = { space: Space; entity: GraphEntity; documents: number };
function Directory({ items }: { items: Entry[] }) {
  return (
    <div className="panel">
      {items.map(({ space, entity, documents }) => (
        <div className="row" key={JSON.stringify(['merge', space.site.slug, entity.id])}>
          <span className={'avatar ' + entity.type.toLowerCase()} aria-hidden>
            {initialsOf(entity.name)}
          </span>
          <div className="grow">
            <EntityLink space={space} entity={entity} />
            <br />
            <small>
              {documents} {documents === 1 ? 'document' : 'documents'}
              {entity.status === 'suggested' ? ' · Suggested' : ''}
            </small>
          </div>
          <SpaceLabel space={space} />
        </div>
      ))}
    </div>
  );
}
type DetailResult = Result<Awaited<ReturnType<DriveClient['graphEntity']>>>;
function Detail({ result, items, canMerge }: { result: DetailResult; items: Entry[]; canMerge: boolean }) {
  const { space, data, loading, error } = result;
  if (!data) return loading ? <Loading as="detail" /> : <ReadError space={space} name="Entity" error={error} />;
  const { entity, connections, claims } = data;
  const key = nameKey(entity.type, entity.name);
  const others = items.filter((i) => i.space !== space && entity.type === i.entity.type);
  const similar = others.filter((i) => key && nameKey(entity.type, i.entity.name) === key);
  return (
    <>
      <ReadError space={space} name="Entity" error={error} />
      <h1 className="entity-name" title={entity.name}>
        {displayName(entity)}
      </h1>
      <small>
        {entity.type} · {space.site.name}
        {entity.status === 'suggested' ? ' · Suggested' : ''}
      </small>
      {!error && <ContactLink key={entity.id} space={space} entity={entity} />}
      {canMerge && !error && (
        <Merge
          key={JSON.stringify(['profile', space.site.slug, entity.id])}
          space={space}
          entity={entity}
          items={items.filter((i) => i.space === space)}
        />
      )}
      {canMerge && !error && data.removalToken && (
        <RemoveEntity key={entity.id} space={space} entity={entity} claims={claims} token={data.removalToken} />
      )}
      <Profile
        key={JSON.stringify(['matches', space.site.slug, entity.id])}
        space={space}
        entity={entity}
        claims={claims}
        appearances={data.appearances}
      />
      {!!connections.length && (
        <>
          <h2>Related in {space.site.name}</h2>
          <div className="panel">
            {connections.map((c) => (
              <div key={c.entity.id} className="row">
                <EntityLink entity={c.entity} space={space} />
                <small>
                  {c.entity.type}
                  {c.depth > 1 ? ' · Indirect' : ''}
                </small>
              </div>
            ))}
          </div>
        </>
      )}
      {!!similar.length && (
        <>
          <h2>Similar names in other spaces</h2>
          <p className="muted">Possible matches only. Facts and access stay separate.</p>
          <Directory items={similar} />
        </>
      )}
      {!error && (
        <IdentifierMatches
          key={JSON.stringify([space.site.slug, entity.id])}
          entity={entity}
          claims={claims}
          candidates={others.filter((i) => !similar.includes(i))}
        />
      )}
    </>
  );
}
const title = (tab: string) => tab.charAt(0).toUpperCase() + tab.slice(1);
const entityLinks = (list: HTMLDivElement) => Array.from(list.querySelectorAll<HTMLAnchorElement>('a[data-entity]'));
type Origin = { tab: string; scroll: number; link: HTMLAnchorElement; list: HTMLDivElement; index: number };
export default function Memory({ visible }: SectionProps) {
  const { path, query } = useRoute();
  const tab = path[0] ?? 'people';
  const [search, setSearch] = useState('');
  const [origin, remember] = useState<Origin>();
  const activeButton = useRef<HTMLButtonElement>(null);
  const detail = tab === 'entity';
  const list = detail ? origin?.tab : tab;
  useLayoutEffect(() => {
    if (detail || !origin) return;
    if (origin.tab !== tab) {
      remember(undefined);
      return;
    }
    // navigate() scrolls to the top after dispatching the route change.
    const frame = requestAnimationFrame(() => {
      let target: HTMLElement | null = origin.link;
      if (!origin.link.getClientRects().length) {
        // A live refresh may have removed the suggestion while its detail was open.
        const links = entityLinks(origin.list).filter((link) => link.getClientRects().length);
        target = links[origin.index] ?? links.at(-1) ?? activeButton.current;
      }
      target?.focus({ preventScroll: true });
      window.scrollTo(0, origin.scroll);
      remember(undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [tab, detail, origin]);
  const review = useMemoryReview(visible);
  const count = review.reduce((n, r) => n + (r.error ? 0 : (r.count ?? 0)), 0);
  const incomplete = review.some((r) => r.atLimit || r.error || r.loading);
  const results = useReads(tab === 'facts' || tab === 'review' ? [] : visible, reads.graphEntities({ limit: 500 }));
  const items = results.flatMap(({ space, data }) => data?.entities.map((item) => ({ ...item, space })) ?? []);
  const space = visible.find((s) => s.site.slug === query.get('space'));
  const id = query.get('id');
  const [selected] = useReads(
    detail && space && id ? [space] : [],
    reads.graphEntity({ entityId: id ?? '', depth: 2, profile: true }),
  );
  const activeTab = detail ? Object.entries(kinds).find(([, type]) => type === selected?.data?.entity.type)?.[0] : tab;
  const backTab = origin?.tab ?? activeTab ?? 'people';
  const kind = kinds[list as keyof typeof kinds];
  const filtered = items
    .filter((i) => i.entity.type === kind && matches(i.entity.name + ' ' + i.space.site.name, search))
    .sort((a, b) => a.entity.name.localeCompare(b.entity.name));
  const busy = results.some((r) => r.loading);
  return (
    <>
      <nav className="tabs" aria-label="Memory views">
        {tabs.map((t) => (
          <button
            type="button"
            key={t}
            ref={activeTab === t ? activeButton : undefined}
            aria-pressed={activeTab === t ? 'true' : 'false'}
            onClick={() => {
              if (t !== list) setSearch('');
              navigate('/memory/' + t);
            }}
          >
            {title(t)}
            {t === 'review' && count > 0 ? ' ' + count + (incomplete ? '+' : '') : ''}
          </button>
        ))}
      </nav>
      {detail && (
        <wa-button size="small" appearance="plain" onClick={() => navigate('/memory/' + backTab)}>
          ← Back to {title(backTab)}
        </wa-button>
      )}
      {!detail && (
        <wa-input
          type="search"
          className="wa-visually-hidden-label"
          label="Search Memory"
          placeholder={'Search ' + tab}
          value={search}
          onInput={(e) => setSearch((e.currentTarget as HTMLInputElement).value)}
        />
      )}
      {visible.map((s) => {
        const queue = changes(s);
        const conflict = Array.from(queue.pending.values()).find((c) => c.refusal === 409 && c.reason);
        const failed = review.find((r) => r.space === s)?.error;
        if (!queue.pending.size && (!failed || tab === 'review')) return null;
        return (
          <div key={s.site.slug}>
            {tab !== 'review' && <ReadError name="Review count" space={s} error={failed} />}
            {conflict ? (
              <wa-callout variant="danger" role="alert">
                {s.site.name} · {conflict.title} · {conflict.reason}{' '}
                <wa-button size="small" onClick={() => queue.discard(conflict.id)}>
                  Discard
                </wa-button>
              </wa-callout>
            ) : (
              <WriteStatus
                queue={queue}
                disabled={!!failed && Array.from(queue.pending.values()).some((c) => 'reviewed' in c)}
              />
            )}
            {Array.from(queue.pending.values()).map(
              (c) =>
                c !== conflict &&
                c.error &&
                c.reason &&
                c.reason !== c.error && (
                  <p role="alert" key={c.id}>
                    {s.site.name} · {c.reason}
                  </p>
                ),
            )}
          </div>
        );
      })}
      {results.map((r) => (
        <ReadError key={r.space.site.slug} space={r.space} name="Directory" error={r.error} />
      ))}
      {results
        .filter((r) => r.data?.entities.length === 500)
        .map((r) => (
          <small key={r.space.site.slug}>Showing the first 500 entities in {r.space.site.name}.</small>
        ))}
      <Corrections key={JSON.stringify([space?.site.slug, id])} missing={!!selected?.error}>
        {detail &&
          (selected ? (
            <Detail
              canMerge={results.some((r) => r.space === space && !r.error && r.data?.canMerge)}
              result={selected}
              items={items}
            />
          ) : (
            <Empty>Entity unavailable in the visible spaces.</Empty>
          ))}
      </Corrections>
      <div
        hidden={detail}
        onClickCapture={(e) => {
          const link = (e.target as HTMLElement).closest<HTMLAnchorElement>('a[data-entity]');
          if (link && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey)
            remember({
              tab,
              scroll: window.scrollY,
              link,
              list: e.currentTarget,
              index: entityLinks(e.currentTarget).indexOf(link),
            });
        }}
      >
        {list === 'review' ? (
          <Corrections>
            <nav className="review-views" aria-label="Review views">
              {(['list', 'entity'] as const).map((v) => (
                <button
                  type="button"
                  key={v}
                  aria-pressed={(query.get('by') === 'entity') === (v === 'entity') ? 'true' : 'false'}
                  onClick={() => navigate('/memory/review' + (v === 'entity' ? '?by=entity' : ''))}
                >
                  {v === 'entity' ? 'By person or company' : 'One by one'}
                </button>
              ))}
            </nav>
            {query.get('by') === 'entity' ? <ByEntity spaces={visible} query={search} /> : <Review results={review} query={search} />}
          </Corrections>
        ) : list === 'facts' ? (
          <Corrections>
            <Facts spaces={visible} query={search} />
          </Corrections>
        ) : filtered.length ? (
          <Directory items={filtered} />
        ) : (
          list && !busy && <Empty>No matching {list} in the visible spaces.</Empty>
        )}
      </div>
      {!detail && (
        <Pending of={results} empty={!filtered.length} as="rows" rows={5}>
          Loading Memory…
        </Pending>
      )}
      <p className="muted">
        What is read from documents is chosen for each space in <SectionLink href="/settings/spaces">Settings</SectionLink>.
      </p>
    </>
  );
}
