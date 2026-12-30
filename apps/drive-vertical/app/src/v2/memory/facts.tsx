import { Identifier } from './identifier';
import { createContext, useContext, useState } from 'react';
import {
  groupFacts,
  keptEarlier,
  newestDocumentFirst,
  nodeKey,
  predicateById,
  type FactGroup,
  type GraphClaim,
  type GraphEntity,
} from '@canopy/scope-drive/spec/model';
import { Employer } from './employer';
import { Spellings } from './spellings';
import { EditFact, NotAutomatic, SourceActions } from './corrections';
import { claimSource, DocLink } from '../document-panel/context';
import { reads, useRead, type Space } from '../data';
import { Loading, ReadError, Empty } from '../ui';
import { agreedLabel, dateLabel, displayName, EntityLink, fieldLabel, label, matches, searchable } from './evidence';

type Groups = { space: Space; groups: FactGroup[] };
function byKey<T>(items: T[], key: (item: T) => string) {
  const result = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    const list = result.get(id) ?? [];
    list.push(item);
    result.set(id, list);
  }
  return result;
}
const documentDate = (c: GraphClaim) => (c.validTime ? dateLabel(c.validTime) : 'Document date unknown');
const latest = (g: FactGroup) => g.claims[0]!;
const status = { accepted: 'Verified', suggested: 'Suggested', superseded: 'Superseded', rejected: 'Rejected' };

function Source({ space, claim, among }: { space: Space; claim: GraphClaim; among?: GraphClaim[] }) {
  return (
    <DocLink space={space} source={claimSource(claim)} sources={among?.map(claimSource)}>
      {claim.fileName ?? 'Open document'}
    </DocLink>
  );
}

function Proof({ space, claim: c, group }: { space: Space; claim: GraphClaim; group: FactGroup }) {
  const profile = useContext(ProfileContext);
  return (
    <div className="proof">
      <Source space={space} claim={c} among={group.claims} />
      {c.quote && !predicateById(c.predicate)?.sensitive && <p>“{c.quote}”</p>}
      <small>
        Applied {c.validTime ? dateLabel(c.validTime) : 'date unknown'} · Recorded {dateLabel(c.ingestTime)}
        {c.decidedAt &&
          ' · ' +
            (keptEarlier(c) ? 'Kept as history' : c.agreement ? 'Accepted automatically' : c.status === 'accepted' ? 'Accepted' : status[c.status]) +
            ' ' +
            dateLabel(c.decidedAt)}{' '}
        · {space.site.name}
      </small>
      {c.addressGroup && c.object.kind === 'value' && <small>As written · {c.object.value}</small>}
      {c.predicate === 'jobTitle' && c.editToken && c.status === 'accepted' && (
        <Employer space={space} claim={c} profileClaims={profile?.claims} />
      )}
      <details className="source-details">
        <summary>Source details</summary>
        <small>Version {c.versionId}</small>
      </details>
      {c.agreement && c.editToken && <NotAutomatic space={space} claim={c} />}
      {c.status === 'superseded' && c.identifier
        ? <Identifier space={space} claim={c} writable={!!c.editToken} />
        : <SourceActions space={space} claim={c} evidence={group.claims} />}
    </div>
  );
}

const ProfileContext = createContext<{ id: string; claims: GraphClaim[] } | undefined>(undefined);

function Value({ space, group }: { space: Space; group: FactGroup }) {
  const [open, setOpen] = useState(false);
  const c = latest(group);
  const self = useContext(ProfileContext)?.id;
  const active = c.status === 'suggested' || c.status === 'accepted';
  return (
    <details className="fact-value" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <strong>
          {c.object.kind === 'entity' ? displayName(c.object.entity) : (c.addressGroup?.preferred ?? label(c.object))}
          {c.identifier && <small> · {c.identifier.state === 'conflict' ? 'Conflicting holders' : c.identifier.state === 'belongs' ? 'Kept in history' : 'Needs checking'}</small>}
          {c.employer && ' · ' + displayName(c.employer)}
        </strong>
        <small title="Sources and latest document date">
          {group.documents} {group.documents === 1 ? 'document' : 'documents'} · {documentDate(c)}
        </small>
        {(() => {
          const agreed = group.claims.find((item) => item.agreement)?.agreement;
          return agreed && <small className="agreed-mark">{agreedLabel(agreed)}</small>;
        })()}
      </summary>
      {open && (
        <>
          {active && c.object.kind === 'entity' && c.object.entity.id !== self && (
            <EntityLink space={space} entity={c.object.entity} />
          )}
          {c.status !== 'superseded' && (
            <Identifier space={space} claim={group.claims.find(item => item.editToken) ?? c} writable={group.claims.some(item => !!item.editToken)} />
          )}
          {c.addressGroup?.canManage && c.status === 'accepted' && <Spellings space={space} anchor={c} />}
          {group.claims.map((item) => (
            <Proof group={group} key={item.id} claim={item} space={space} />
          ))}
        </>
      )}
    </details>
  );
}

function Attributes({ space, groups }: Groups) {
  const fields = byKey(groups, (g) => latest(g).predicate);
  return (
    <div className="panel attributes">
      {Array.from(fields, ([id, values]) => {
        const addresses = id === 'address'
          ? values.flatMap(g => g.claims.find(c => c.status === 'accepted' && c.addressGroup?.canManage && c.reviewToken) ?? [])
          : [];
        const conflict =
          values.length > 1 &&
          (id !== 'jobTitle' || new Set(values.map((g) => latest(g).employer?.id)).size < values.length) &&
          predicateById(id)?.cardinality === 'single' &&
          latest(values[0]!).status !== 'superseded' &&
          latest(values[0]!).status !== 'rejected';
        return (
          <div key={id} className="attribute">
            <div className="attribute-name">
              {fieldLabel(id)}
              {conflict && <small>Conflicting values</small>}
            </div>
            <div className={conflict ? 'comparison' : ''}>
              {values
                .sort((a, b) => newestDocumentFirst(latest(a), latest(b)))
                .map((g) => (
                  <Value key={latest(g).id} space={space} group={g} />
                ))}
            </div>
            {addresses.length > 1 && (
              <div style={{ gridColumn: '-2 / -1' }}>
                <Spellings space={space} anchor={addresses[0]!} proposals={addresses} grouped />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function Subject({ space, groups }: Groups) {
  const first = latest(groups[0]!);
  return (
    <section className="fact-subject">
      <h3>
        {first.subject.kind === 'entity' ? (
          first.status === 'accepted' || first.status === 'suggested' ? (
            <EntityLink entity={first.subject.entity} space={space} />
          ) : (
            displayName(first.subject.entity)
          )
        ) : (
          <Source claim={first} space={space} />
        )}
      </h3>
      <Attributes space={space} groups={groups} />
    </section>
  );
}

function Subjects({ space, groups }: Groups) {
  const subjects = byKey(groups, (g) => JSON.stringify(nodeKey(latest(g).subject)));
  return (
    <>
      {Array.from(subjects, ([key, rows]) => (
        <Subject key={key} space={space} groups={rows} />
      ))}
    </>
  );
}

function History({ space, groups }: Groups) {
  const old = groups.filter((g) => ['rejected', 'superseded'].includes(latest(g).status));
  if (!old.length) return null;
  return (
    <details className="fact-history">
      <summary>History ({old.length})</summary>
      {(['earlier', 'superseded', 'rejected'] as const).map((s) => {
        const rows = old.filter((g) => (keptEarlier(latest(g)) ? 'earlier' : latest(g).status) === s);
        return rows.length ? (
          <section key={s}>
            <h3>{s === 'earlier' ? 'Was true earlier' : status[s]}</h3>
            <Subjects space={space} groups={rows} />
          </section>
        ) : null;
      })}
    </details>
  );
}

export function Profile({
  space,
  entity,
  claims,
  appearances = [],
}: {
  space: Space;
  entity: GraphEntity;
  claims: GraphClaim[];
  appearances?: GraphClaim[];
}) {
  const groups = groupFacts(claims);
  const own = (g: FactGroup) => {
    const s = latest(g).subject;
    return s.kind === 'entity' && s.entity.id === entity.id;
  };
  const live = groups.filter((g) => ['accepted', 'suggested'].includes(latest(g).status));
  const sources = Array.from(
    byKey(
      [...claims, ...appearances]
        .filter((c) => c.status === 'accepted' || c.status === 'suggested')
        .sort(newestDocumentFirst),
      (c) => c.fileId,
    ).values(),
  );
  const [all, setAll] = useState(false);
  const [adding, add] = useState<GraphClaim>();
  return (
    <ProfileContext value={{ id: entity.id, claims }}>
      {(['accepted', 'suggested'] as const).map((s) => {
        const rows = live.filter((g) => latest(g).status === s);
        const fields = rows.filter(own);
        const references = rows.filter((g) => !own(g));
        if (!rows.length && s === 'suggested') return null;
        return (
          <section key={s}>
            <h2>{s === 'accepted' ? 'Verified facts' : 'Suggestions'}</h2>
            {!!fields.length && <Attributes space={space} groups={fields} />}
            {!rows.length && <Empty>No verified facts yet.</Empty>}
            {!!references.length && (
              <details className="fact-history">
                <summary>Mentions and relationships ({references.length})</summary>
                <Subjects space={space} groups={references} />
              </details>
            )}
          </section>
        );
      })}
      <History space={space} groups={groups} />
      <section>
        <h2>
          In documents <small>{sources.length}</small>
        </h2>
        <div className="panel">
          {(all ? sources : sources.slice(0, 3)).map(
            ([c]) =>
              c && (
                <div key={c.fileId} className="row">
                  <Source space={space} claim={c} among={sources.flatMap(([first]) => first ?? [])} />
                  <small>{documentDate(c)}</small>
                  {c.editToken && c.currentVersionId && (
                    <wa-button className="add-fact" size="small" appearance="outlined" onClick={() => add(c)}>
                      Add a fact
                    </wa-button>
                  )}
                </div>
              ),
          )}
        </div>
        {adding?.currentVersionId && (
          <EditFact
            key={adding.fileId}
            about={entity}
            fileId={adding.fileId}
            versionId={adding.currentVersionId}
            stale={
              !sources.some(
                ([c]) => c?.fileId === adding.fileId && c.currentVersionId === adding.currentVersionId && c.editToken,
              )
            }
            space={space}
            close={() => add(undefined)}
          />
        )}
        {sources.length > 3 && (
          <wa-button size="small" appearance="plain" onClick={() => setAll(!all)}>
            {all ? 'Show fewer' : 'Show all ' + sources.length + ' documents'}
          </wa-button>
        )}
        {displayName(entity) !== entity.name && (
          <details>
            <summary>Original name</summary>
            <span>{entity.name}</span>
          </details>
        )}
      </section>
    </ProfileContext>
  );
}

type PageProps = {
  space: Space;
  query: string;
  facts: 'entity' | 'document';
  afterFacts?: string;
  carried?: FactGroup[];
};
function Page({ space, query, facts, afterFacts, carried = [] }: PageProps) {
  const { data, error, loading } = useRead(space, reads.graphEntities({ facts, limit: 20, afterFacts }));
  const [more, setMore] = useState('');
  const fresh = error ? [] : (data?.groups ?? []);
  const combined = carried.length ? groupFacts([...carried, ...fresh].flatMap((g) => g.claims)) : fresh;
  // A bounded scan may split a subject. Recombine before searching or counting sources.
  if (!error && data?.scanLimited && data.nextFacts && more === data.nextFacts)
    return <Page key={more} space={space} query={query} facts={facts} afterFacts={more} carried={combined} />;
  const groups = combined.filter((g) => g.claims.some((c) => matches(searchable(c), query)));
  const current = groups.filter((g) => latest(g).status === 'accepted');
  return (
    <>
      {!!current.length && <Subjects groups={current} space={space} />}
      <History groups={groups} space={space} />
      <ReadError name="Facts" space={space} error={error} />
      {loading && <Loading as="rows" />}
      {!loading && !error && !groups.length && <Empty>No matching facts in {space.site.name} on this page.</Empty>}
      {(data?.scanLimited || (carried.length > 0 && (loading || error))) && (
        <p className="muted">Partial results. More evidence may change the document counts.</p>
      )}
      {!error &&
        data?.nextFacts &&
        (more === data.nextFacts ? (
          <Page key={more} space={space} query={query} facts={facts} afterFacts={more} />
        ) : (
          <wa-button onClick={() => setMore(data.nextFacts!)}>Search more in {space.site.name}</wa-button>
        ))}
    </>
  );
}
export function Facts({ spaces, query }: { spaces: Space[]; query: string }) {
  const [documents, setDocuments] = useState(false);
  return (
    <>
      <label className="document-filter">
        <input type="checkbox" checked={documents} onChange={(e) => setDocuments(e.target.checked)} /> Document facts
        only
      </label>
      {spaces.map((space) => (
        <section key={space.site.slug}>
          <h2>
            {space.site.name} <small>Verified</small>
          </h2>
          <Page key={String(documents)} space={space} query={query} facts={documents ? 'document' : 'entity'} />
        </section>
      ))}
    </>
  );
}
