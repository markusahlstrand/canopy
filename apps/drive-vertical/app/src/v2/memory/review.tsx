import type { KeyboardEvent } from 'react';
import { predicateById, type GraphClaim } from '@canopy/scope-drive/spec/model';
import { reads, useRead, type Space } from '../data';
import { Empty, Loading, ReadError } from '../ui';
import { Evidence, matches, searchable } from './evidence';
import { changes, reviewedClaims, type useMemoryReview } from './model';

function sameNode(a: GraphClaim['subject'], b: GraphClaim['subject']) {
  if (a.kind === 'entity') return b.kind === 'entity' && a.entity.id === b.entity.id;
  if (a.kind === 'document') return b.kind === 'document' && a.fileId === b.fileId;
  return b.kind === 'value' && a.value === b.value;
}
type Group = { space: Space; claims: GraphClaim[] };
function Current({ space, proposal, entityId }: { space: Space; proposal: GraphClaim; entityId: string }) {
  const entity = useRead(space, reads.graphEntity({ entityId, depth: 1 }));
  return (
    <>
      <ReadError name="Current evidence" space={space} error={entity.error} />
      {entity.loading ? <Loading /> : <Prior space={space} proposal={proposal} claims={entity.data?.claims ?? []} />}
    </>
  );
}
function Prior({ space, claims, proposal }: Group & { proposal: GraphClaim }) {
  const old = claims.filter(
    (c) =>
      c.status === 'accepted' &&
      c.predicate === proposal.predicate &&
      sameNode(c.subject, proposal.subject) &&
      !sameNode(c.object, proposal.object),
  );
  return old.length ? (
    old.map((c) => <Evidence key={c.id} space={space} claim={c} />)
  ) : (
    <small>Current evidence unavailable.</small>
  );
}
function FileReview({ space, claims, query }: Group & { query: string }) {
  const fileId = claims[0]!.fileId;
  const { data, error, loading } = useRead(space, reads.fileGraph({ fileId }));
  if (!data || error) return loading ? <Loading /> : <ReadError name="Review" space={space} error={error} />;
  const ids = new Set(claims.map((c) => c.id));
  const open = data.claims.filter((c) => c.status === 'suggested' && ids.has(c.id));
  const rows = open.filter((c) => matches(searchable(c), query));
  if (!rows.length) return null;
  const queue = changes(space);
  const disabled = queue.pending.size > 0;
  const decide = (decision: 'accept' | 'reject', selection: GraphClaim[]) => {
    void queue.send({
      id: fileId,
      title: decision === 'accept' ? 'Accept suggestion' : 'Reject suggestion',
      key: crypto.randomUUID(),
      reviewed: reviewedClaims(selection),
      input: { decision, fileId, claimIds: selection.map((c) => c.id) },
    });
  };
  const bulk =
    rows.length > 1 &&
    rows.length === open.length &&
    rows.every((c) => !c.replaces.length && predicateById(c.predicate)?.cardinality === 'multi');
  return (
    <section>
      <h2>
        {rows[0]!.fileName ?? 'Document'} · {space.site.name}
      </h2>
      {!data.canWrite ? (
        <small>Read only</small>
      ) : (
        bulk && (
          <wa-button size="small" disabled={disabled} onClick={() => decide('accept', rows)}>
            Accept all {rows.length}
          </wa-button>
        )
      )}
      <div className="panel">
        {rows.map((c) => (
          <article className="editor" key={c.id}>
            <div className="comparison">
              {!!c.replaces.length && (
                <div>
                  <strong>Current</strong>
                  {c.subject.kind === 'entity' ? (
                    <Current space={space} entityId={c.subject.entity.id} proposal={c} />
                  ) : (
                    <Prior space={space} claims={data.claims} proposal={c} />
                  )}
                </div>
              )}
              <div>
                <strong>Proposed</strong>
                <Evidence space={space} claim={c} />
              </div>
            </div>
            {!!c.replaces.length && (
              <small>Accepting supersedes the current value. The server keeps the previous record.</small>
            )}
            {data.canWrite && (
              <div className="actions">
                <wa-button variant="brand" disabled={disabled} onClick={() => decide('accept', [c])}>
                  Accept
                </wa-button>
                <wa-button disabled={disabled} onClick={() => decide('reject', [c])}>
                  Reject
                </wa-button>
              </div>
            )}
          </article>
        ))}
      </div>
    </section>
  );
}
function moveBetweenSuggestions(event: KeyboardEvent<HTMLDivElement>) {
  if (!['ArrowDown', 'ArrowUp'].includes(event.key) || event.altKey || event.metaKey || event.ctrlKey) return;
  const target = event.target as HTMLElement;
  if (!target.matches('.actions wa-button')) return;
  const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('.actions wa-button:not([disabled])'));
  const next = controls[controls.indexOf(target) + (event.key === 'ArrowDown' ? 2 : -2)];
  if (next) {
    event.preventDefault();
    next.focus();
  }
}
export function Review({ results, query }: { results: ReturnType<typeof useMemoryReview>; query: string }) {
  return (
    <div onKeyDown={moveBetweenSuggestions}>
      <p className="muted">
        Use ↑ and ↓ on a decision to move between suggestions. Rejected claims appear in Facts. Superseded records are
        kept but cannot be opened here.
      </p>
      {results.map(({ space, data, loading, error, atLimit }) => {
        const groups = new Map<string, GraphClaim[]>();
        for (const c of data?.claims ?? []) {
          const list = groups.get(c.fileId) ?? [];
          list.push(c);
          groups.set(c.fileId, list);
        }
        return (
          <div key={space.site.slug}>
            <ReadError name="Review" space={space} error={error} />
            {loading && <Loading />}
            {atLimit && <small>Showing the first 100 suggestions in {space.site.name}.</small>}
            {data && !error && !data.claims.some((c) => matches(searchable(c), query)) && (
              <Empty>No matching suggestions in {space.site.name}.</Empty>
            )}
            {!error &&
              Array.from(groups, ([id, claims]) => <FileReview key={id} space={space} claims={claims} query={query} />)}
          </div>
        );
      })}
    </div>
  );
}
