import { useState } from 'react';
import { predicateById, type GraphEntity, type GraphClaim } from '@canopy/scope-drive/spec/model';
import { reads, useRead, type Space } from '../data';
import { Loading, ReadError, Empty } from '../ui';
import { EntityLink } from './evidence';

type Item = { space: Space; entity: GraphEntity };
// Match normalized values locally. Neither raw identifiers nor inferred links
// go into URLs, writes, storage or permission checks.
function identifiers(entity: GraphEntity, claims: GraphClaim[]) {
  const keys = new Map<string, string>();
  for (const c of claims) {
    const predicate = predicateById(c.predicate);
    if (
      c.status === 'accepted' &&
      c.subject.kind === 'entity' &&
      c.subject.entity.id === entity.id &&
      c.object.kind === 'value' &&
      predicate?.matchKey &&
      !predicate.sensitive
    )
      keys.set(JSON.stringify([c.predicate, c.object.value]), c.predicate);
  }
  return keys;
}
function Candidate({ space, entity, keys }: Item & { keys: Map<string, string> }) {
  const { data, error, loading } = useRead(space, reads.graphEntity({ entityId: entity.id, depth: 1 }));
  if (loading) return <Loading as="line" />;
  if (error) return <ReadError name="Identifier check" error={error} space={space} />;
  if (!data || data.entity.id !== entity.id) return null;
  const common = Array.from(identifiers(data.entity, data.claims)).find(([key]) => keys.has(key));
  return common ? (
    <div className="row">
      <EntityLink space={space} entity={data.entity} />
      <small>
        {space.site.name} · Same {common[1]}
      </small>
    </div>
  ) : null;
}
const candidateId = (i: Item) => JSON.stringify([i.space.site.slug, i.entity.id]);
export function IdentifierMatches({
  entity,
  claims,
  candidates,
}: {
  entity: GraphEntity;
  claims: GraphClaim[];
  candidates: Item[];
}) {
  const [selected, setSelected] = useState(new Set<string>());
  const checked = candidates.filter((i) => selected.has(candidateId(i)));
  const next = candidates.filter((i) => !selected.has(candidateId(i))).slice(0, 20);
  const keys = identifiers(entity, claims);
  if (!keys.size || !candidates.length) return null;
  return (
    <section>
      <h2>Other names in other spaces</h2>
      <p className="muted">
        Check accepted identifiers for possible matches. This does not link records or change access.
      </p>
      {checked.length > 0 && (
        <div className="panel fact-list">
          {checked.map((i) => (
            <Candidate key={candidateId(i)} {...i} keys={keys} />
          ))}
          <Empty>No matching identifiers found.</Empty>
        </div>
      )}
      {next.length > 0 && (
        <wa-button size="small" onClick={() => setSelected(new Set([...selected, ...next.map(candidateId)]))}>
          Check {next.length} more
        </wa-button>
      )}
    </section>
  );
}
