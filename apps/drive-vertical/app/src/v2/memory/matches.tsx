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
  if (loading) return <Loading />;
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
export function IdentifierMatches({
  entity,
  claims,
  candidates,
}: {
  entity: GraphEntity;
  claims: GraphClaim[];
  candidates: Item[];
}) {
  const [limit, setLimit] = useState(0);
  const keys = identifiers(entity, claims);
  if (!keys.size || !candidates.length) return null;
  return (
    <section>
      <h2>Other names in other spaces</h2>
      <p className="muted">
        Check accepted identifiers for possible matches. This does not link records or change access.
      </p>
      {limit > 0 && (
        <div className="panel fact-list">
          {candidates.slice(0, limit).map((i) => (
            <Candidate key={JSON.stringify([i.space.site.slug, i.entity.id])} {...i} keys={keys} />
          ))}
          <Empty>No matching identifiers found.</Empty>
        </div>
      )}
      {limit < candidates.length && (
        <wa-button size="small" onClick={() => setLimit(limit + 20)}>
          Check {Math.min(20, candidates.length - limit)} more
        </wa-button>
      )}
    </section>
  );
}
