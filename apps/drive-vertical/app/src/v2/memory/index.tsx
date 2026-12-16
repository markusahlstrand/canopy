import { useState } from 'react';
import { nameKey, type GraphEntity } from '@canopy/scope-drive/spec/model';
import { reads, useReads, useRead, type SectionProps, type Space } from '../data';
import { navigate, useRoute } from '../route';
import { Empty, Loading, ReadError, SpaceLabel, WriteStatus } from '../ui';
import { EntityLink, Evidence, matches } from './evidence';
import { Facts } from './facts';
import { IdentifierMatches } from './matches';
import { Merge } from './merge';
import { Review } from './review';
import { changes, useMemoryReview } from './model';
import './style.css';

const kinds = { people: 'Person', organizations: 'Organization', places: 'Place' } as const;
const tabs = ['people', 'organizations', 'places', 'facts', 'review'];
type Entry = { space: Space; entity: GraphEntity; documents: number };
function Directory({ items }: { items: Entry[] }) {
  return (
    <div className="panel">
      {items.map(({ space, entity, documents }) => (
        <div className="row" key={JSON.stringify([space.site.slug, entity.id])}>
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
function Detail({ space, id, items, canMerge }: { space: Space; id: string; items: Entry[]; canMerge: boolean }) {
  const { data, loading, error } = useRead(space, reads.graphEntity({ entityId: id, depth: 2 }));
  if (!data) return loading ? <Loading /> : <ReadError space={space} name="Entity" error={error} />;
  const { entity, connections, claims } = data;
  const key = nameKey(entity.type, entity.name);
  const others = items.filter((i) => i.space !== space && entity.type === i.entity.type);
  const similar = others.filter((i) => key && nameKey(entity.type, i.entity.name) === key);
  return (
    <>
      <ReadError space={space} name="Entity" error={error} />
      <h2>{entity.name}</h2>
      <small>
        {entity.type} · {space.site.name} · {entity.status}
      </small>
      {canMerge && !error && (
        <Merge
          key={JSON.stringify([space.site.slug, entity.id])}
          space={space}
          entity={entity}
          items={items.filter((i) => i.space === space)}
        />
      )}
      {(['accepted', 'suggested'] as const).map((status) => {
        const rows = claims.filter((c) => c.status === status);
        if (!rows.length && status === 'suggested') return null;
        return (
          <section key={status}>
            <h2>{status === 'accepted' ? 'Known facts' : 'Suggestions'}</h2>
            <div className="panel">
              {rows.length ? (
                rows.map((c) => (
                  <div className="row" key={c.id}>
                    <Evidence space={space} claim={c} />
                  </div>
                ))
              ) : (
                <Empty>No accepted facts yet.</Empty>
              )}
            </div>
          </section>
        );
      })}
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
export default function Memory({ visible }: SectionProps) {
  const { path, query } = useRoute();
  const tab = path[0] ?? 'people';
  const [search, setSearch] = useState('');
  const review = useMemoryReview(visible);
  const count = review.reduce((n, r) => n + (r.error ? 0 : (r.count ?? 0)), 0);
  const incomplete = review.some((r) => r.atLimit || r.error || r.loading);
  const results = useReads(tab === 'facts' || tab === 'review' ? [] : visible, reads.graphEntities({ limit: 500 }));
  const items = results.flatMap(({ space, data }) => data?.entities.map((item) => ({ ...item, space })) ?? []);
  const space = visible.find((s) => s.site.slug === query.get('space'));
  const kind = kinds[tab as keyof typeof kinds];
  const filtered = items
    .filter((i) => i.entity.type === kind && matches(i.entity.name + ' ' + i.space.site.name, search))
    .sort((a, b) => a.entity.name.localeCompare(b.entity.name));
  const busy = results.some((r) => r.loading);
  return (
    <>
      <nav className="tools" aria-label="Memory views">
        {tabs.map((t) => (
          <wa-button
            size="small"
            key={t}
            aria-pressed={tab === t ? 'true' : 'false'}
            variant={tab === t ? 'brand' : 'neutral'}
            appearance={tab === t ? 'filled' : 'outlined'}
            onClick={() => {
              setSearch('');
              navigate('/v2/memory/' + t);
            }}
          >
            {t[0]!.toUpperCase() + t.slice(1)}
            {t === 'review' && count > 0 ? ' ' + count + (incomplete ? '+' : '') : ''}
          </wa-button>
        ))}
      </nav>
      {tab !== 'entity' && (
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
              <WriteStatus queue={queue} disabled={!!failed} />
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
      {busy && <Loading />}
      {results
        .filter((r) => r.data?.entities.length === 500)
        .map((r) => (
          <small key={r.space.site.slug}>Showing the first 500 entities in {r.space.site.name}.</small>
        ))}
      {tab === 'entity' ? (
        space && query.get('id') ? (
          <Detail
            canMerge={results.some((r) => r.space === space && !r.error && r.data?.canMerge)}
            space={space}
            id={query.get('id')!}
            items={items}
          />
        ) : (
          <Empty>Entity unavailable in the visible spaces.</Empty>
        )
      ) : tab === 'review' ? (
        <Review results={review} query={search} />
      ) : tab === 'facts' ? (
        visible.map((s) => (
          <section key={s.site.slug}>
            <h2>{s.site.name}</h2>
            <Facts space={s} query={search} />
          </section>
        ))
      ) : filtered.length ? (
        <Directory items={filtered} />
      ) : (
        !busy && <Empty>No matching {tab} in the visible spaces.</Empty>
      )}
      <p className="muted">
        For document extraction and backfill, open <a href="/">Canopy v1</a>.
      </p>
    </>
  );
}
