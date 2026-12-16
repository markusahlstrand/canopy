import type { KeyboardEvent } from 'react';
import { predicateById, type GraphClaim } from '@canopy/scope-drive/spec/model';
import { reads, useRead, useReads, type Space } from '../data';
import { Empty, Loading, ReadError } from '../ui';
import { Evidence, label, matches, searchable } from './evidence';
import { changes, replacementSet, reviewedClaims, type useMemoryReview } from './model';

function sameNode(a: GraphClaim['subject'], b: GraphClaim['subject']) {
  if (a.kind === 'entity') return b.kind === 'entity' && a.entity.id === b.entity.id;
  if (a.kind === 'document') return b.kind === 'document' && a.fileId === b.fileId;
  return b.kind === 'value' && a.value === b.value;
}
type Group = { space: Space; claims: GraphClaim[] };
function Proposal({
  space,
  claims,
  proposal,
  disabled,
  canWrite,
  decide,
}: Group & {
  proposal: GraphClaim;
  disabled: boolean;
  canWrite: boolean;
  decide: (decision: 'accept' | 'reject', selection: GraphClaim[]) => void;
}) {
  const entityId =
    proposal.replaces.length && proposal.subject.kind === 'entity' ? proposal.subject.entity.id : undefined;
  const [entity] = useReads(entityId ? [space] : [], reads.graphEntity({ entityId: entityId ?? '', depth: 1 }));
  const evidence = entityId ? (entity?.error ? [] : (entity?.data?.claims ?? [])) : claims;
  const old = evidence.filter(
    (item) =>
      item.status === 'accepted' &&
      item.predicate === proposal.predicate &&
      sameNode(item.subject, proposal.subject) &&
      !sameNode(item.object, proposal.object),
  );

  const ready =
    !proposal.replaces.length ||
    (!entity?.loading && replacementSet(old.map((item) => label(item.object))) === replacementSet(proposal.replaces));
  return (
    <article className="editor">
      <div className="comparison">
        {!!proposal.replaces.length && (
          <div>
            <strong>Current</strong>
            <ReadError name="Current evidence" space={space} error={entity?.error} />
            {entity?.loading ? (
              <Loading />
            ) : old.length ? (
              old.map((item) => <Evidence key={item.id} claim={item} space={space} />)
            ) : (
              <small>Current evidence unavailable.</small>
            )}
            {!ready && old.length > 0 && <small>Current evidence has changed. Refresh before accepting.</small>}
          </div>
        )}
        <div>
          <strong>Proposed</strong>
          <Evidence space={space} claim={proposal} />
        </div>
      </div>
      {!!proposal.replaces.length && (
        <small>Accepting supersedes the current value. The server keeps the previous record.</small>
      )}
      {canWrite && (
        <div className="actions">
          <wa-button variant="brand" disabled={disabled || !ready} onClick={() => decide('accept', [proposal])}>
            Accept
          </wa-button>
          <wa-button disabled={disabled} onClick={() => decide('reject', [proposal])}>
            Reject
          </wa-button>
        </div>
      )}
    </article>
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
          <Proposal
            key={c.id}
            proposal={c}
            claims={data.claims}
            space={space}
            disabled={disabled}
            canWrite={data.canWrite}
            decide={decide}
          />
        ))}
      </div>
    </section>
  );
}
function moveBetweenSuggestions(event: KeyboardEvent<HTMLDivElement>) {
  if (!['ArrowDown', 'ArrowUp'].includes(event.key) || event.altKey || event.metaKey || event.ctrlKey) return;
  const target = event.target as HTMLElement;
  if (!target.matches('.actions wa-button')) return;
  const position = target.matches(':first-child') ? 'first' : 'last';
  const controls = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>(`.actions wa-button:${position}-child:not([disabled])`),
  );
  const next = controls[controls.indexOf(target) + (event.key === 'ArrowDown' ? 1 : -1)];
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
      {results.some((r) => r.boundedScan) && (
        <p className="muted">
          Review scans a limited set of suggestions per space. Some suggestions may be missing even when fewer than 100
          appear.
        </p>
      )}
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
              <Empty>No matching suggestions in {space.site.name} within this scan.</Empty>
            )}
            {!error &&
              Array.from(groups, ([id, claims]) => <FileReview key={id} space={space} claims={claims} query={query} />)}
          </div>
        );
      })}
    </div>
  );
}
