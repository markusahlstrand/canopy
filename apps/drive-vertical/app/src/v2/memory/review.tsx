import type { KeyboardEvent } from 'react';
import {
  reviewSections,
  reviewSelection,
  predicateById,
  reviewOptions,
  type GraphDecision,
  type GraphClaim,
} from '@canopy/scope-drive/spec/model';
import { reads, useRead, useReads, type Space } from '../data';
import { Empty, Loading, ReadError } from '../ui';
import { EntityLink, Evidence, label, dateLabel, fieldLabel, matches, searchable } from './evidence';
import { changes, replacementSet, reviewedClaims, type useMemoryReview } from './model';
import { Spellings, variantQuestions } from './spellings';
import { claimSource, DocLink } from '../document-panel/context';

const documentDate = (c: GraphClaim) => (c.validTime ? dateLabel(c.validTime) : 'Date unknown');
const newest = (rows: GraphClaim[]) => rows.reduce((a, b) => ((a.validTime ?? '') >= (b.validTime ?? '') ? a : b));
function ComparisonValue({ space, claims }: Group) {
  const c = newest(claims);
  const documents = new Set(claims.map((item) => item.fileId)).size;
  const evidence = claims.map((item) => (
    <div key={item.id} className="proof">
      {item.quote && !predicateById(item.predicate)?.sensitive && <q>{item.quote}</q>}
      <DocLink space={space} source={claimSource(item)} sources={claims.map(claimSource)}>
        {item.fileName ?? 'Open document'}
      </DocLink>
      {claims.length > 1 && (
        <small>
          {documentDate(item)}
          {item.canWrite === false && ' · Read only'}
        </small>
      )}
    </div>
  ));
  return (
    <div className="comparison-value">
      <strong>
        {c.object.kind === 'entity' ? (
          <EntityLink space={space} entity={c.object.entity} />
        ) : (
          (c.addressGroup?.preferred ?? label(c.object))
        )}
      </strong>
      <small>
        {claims.length > 1 ? 'Latest document' : 'Document date'} · {documentDate(c)}
      </small>
      {claims.length > 1 ? (
        <details>
          <summary>
            {documents} {documents === 1 ? 'document' : 'documents'}
          </summary>
          {evidence}
        </details>
      ) : (
        evidence
      )}
    </div>
  );
}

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
  sources,
  disabled,
  canWrite,
  decide,
}: Group & {
  proposal: GraphClaim;
  sources?: GraphClaim[];
  disabled: boolean;
  canWrite: boolean;
  decide: (decision: GraphDecision, selection: GraphClaim[]) => void;
}) {
  const entityId =
    proposal.replaces.length && proposal.subject.kind === 'entity' ? proposal.subject.entity.id : undefined;
  const [entity] = useReads(
    entityId ? [space] : [],
    reads.graphEntity({ entityId: entityId ?? '', depth: 1, profile: true }),
  );
  const evidence = entityId ? (entity?.error ? [] : (entity?.data?.claims ?? [])) : claims;
  const old = evidence.filter(
    (item) =>
      item.status === 'accepted' &&
      item.predicate === proposal.predicate &&
      (proposal.predicate !== 'jobTitle' || item.employer?.id === proposal.employer?.id) &&
      sameNode(item.subject, proposal.subject) &&
      !sameNode(item.object, proposal.object) &&
      (!proposal.addressGroup || item.addressGroup?.revision !== proposal.addressGroup.revision),
  );

  const current = new Map<string, GraphClaim[]>();
  for (const item of old) {
    const key =
      item.addressGroup?.revision ?? (item.object.kind === 'entity' ? item.object.entity.id : label(item.object));
    current.set(key, [...(current.get(key) ?? []), item]);
  }
  const { conflict, earlier, recommendEarlier, recommendAccept } = reviewOptions(proposal);
  const ready =
    !proposal.replacementUnavailable &&
    (!conflict ||
      (!entity?.loading &&
        replacementSet(old.map((item) => label(item.object))) === replacementSet(proposal.replaces) &&
        (proposal.currentDocuments === undefined ||
          proposal.currentDocuments === new Set(old.map((c) => c.fileId)).size) &&
        (proposal.currentValidTime === undefined ||
          (old.length > 0 && newest(old).validTime === proposal.currentValidTime))));
  const buttons = [
    <wa-button
      key="accept"
      variant={recommendAccept ? 'brand' : 'neutral'}
      disabled={disabled || !ready}
      onClick={() => decide('accept', [proposal])}
    >
      {conflict ? 'Replace current' : 'Accept'}
    </wa-button>,
    earlier && (
      <wa-button
        key="earlier"
        variant={recommendEarlier ? 'brand' : 'neutral'}
        disabled={disabled || !ready}
        onClick={() => decide('earlier', [proposal])}
      >
        Was true earlier
      </wa-button>
    ),
  ];
  return (
    <article className="editor">
      {conflict ? (
        <>
          <strong>
            {proposal.subject.kind === 'entity' ? (
              <EntityLink space={space} entity={proposal.subject.entity} />
            ) : (
              label(proposal.subject)
            )}{' '}
            · {fieldLabel(proposal.predicate)}
          </strong>
          <div className="comparison review-values">
            <div>
              <small>Current</small>
              <ReadError name="Current evidence" space={space} error={entity?.error} />
              {entity?.loading ? (
                <Loading as="line" />
              ) : old.length ? (
                Array.from(current, ([key, rows]) => <ComparisonValue key={key} space={space} claims={rows} />)
              ) : (
                <small>Current evidence unavailable.</small>
              )}
              {!ready && old.length > 0 && <small>Current evidence has changed. Refresh before deciding.</small>}
            </div>
            <div>
              <small>Proposed</small>
              <ComparisonValue space={space} claims={sources ?? [proposal]} />
            </div>
          </div>
          {earlier && (
            <small>
              {recommendEarlier && ready && 'The proposal is from an older document. '}“Was true earlier” keeps the
              proposal in history and leaves the current value unchanged.
            </small>
          )}
        </>
      ) : (
        <>
          <Evidence space={space} claim={proposal} among={[proposal, ...(sources?.slice(1) ?? [])]} />
          {sources?.slice(1).map((item) => (
            <Evidence key={item.id} space={space} claim={item} sourceOnly among={[proposal, ...sources.slice(1)]} />
          ))}
        </>
      )}
      {proposal.replacementUnavailable && (
        <small>Current evidence unavailable. Acceptance requires readable evidence.</small>
      )}
      {canWrite && (
        <div className="actions">
          {recommendEarlier ? buttons.reverse() : buttons}
          {ready && !disabled && current.size === 1 && proposal.addressGroup?.canManage && old[0]?.addressGroup && (
            <Spellings space={space} anchor={old[0]} proposals={sources ?? [proposal]} />
          )}
          <wa-button appearance="plain" disabled={disabled} onClick={() => decide('reject', [proposal])}>
            Reject
          </wa-button>
        </div>
      )}
    </article>
  );
}
function Repeated({ space, claims }: Group) {
  const selection = reviewSelection(claims);
  const queue = changes(space);
  const decide = (decision: GraphDecision) => {
    if (!selection) return;
    void queue.send({
      id: selection.fileId,
      key: crypto.randomUUID(),
      title:
        decision === 'earlier'
          ? 'Keep earlier value'
          : decision === 'accept'
            ? 'Accept repeated statement'
            : 'Reject repeated statement',
      reviewed: reviewedClaims(claims),
      input: {
        ...selection,
        decision,
        ...(decision === 'accept' && claims[0]!.replaces.length ? { replaceCurrent: true } : {}),
      },
    });
  };
  return (
    <section>
      <h2>
        {claims.length} documents · {space.site.name}
      </h2>
      {!selection ? (
        <small>Read only</small>
      ) : (
        selection.claimIds.length !== claims.length && (
          <small>Applies to {selection.claimIds.length} writable documents only.</small>
        )
      )}
      <div className="panel">
        <Proposal
          proposal={claims[0]!}
          sources={claims}
          space={space}
          claims={claims}
          canWrite={!!selection}
          disabled={queue.pending.size > 0}
          decide={decide}
        />
      </div>
    </section>
  );
}
function FileReview({ space, claims, query }: Group & { query: string }) {
  const fileId = claims[0]!.fileId;
  const { data, error, loading } = useRead(space, reads.fileGraph({ fileId }));
  if (!data || error)
    return loading ? <Loading as="rows" rows={2} /> : <ReadError name="Review" space={space} error={error} />;
  const ids = new Set(claims.map((c) => c.id));
  const open = data.claims
    .filter((c) => c.status === 'suggested' && ids.has(c.id))
    .sort((a, b) => claims.findIndex((c) => c.id === a.id) - claims.findIndex((c) => c.id === b.id));
  const rows = open.filter((c) => matches(searchable(c), query));
  if (!rows.length) return null;
  const queue = changes(space);
  const disabled = queue.pending.size > 0;
  const decide = (decision: GraphDecision, selection: GraphClaim[]) => {
    void queue.send({
      id: fileId,
      title:
        decision === 'earlier'
          ? 'Keep earlier value'
          : decision === 'accept'
            ? 'Accept suggestion'
            : 'Reject suggestion',
      key: crypto.randomUUID(),
      reviewed: reviewedClaims(selection),
      input: {
        decision,
        fileId,
        ...(decision === 'accept' && selection.length === 1 && selection[0]!.replaces.length
          ? { replaceCurrent: true }
          : {}),
        claimIds: selection.map((c) => c.id),
      },
    });
  };
  const bulk =
    rows.length > 1 &&
    rows.length === open.length &&
    rows.every(
      (c) => !c.replacementUnavailable && !c.replaces.length && predicateById(c.predicate)?.cardinality === 'multi',
    );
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
  const position = target.matches(':last-child') ? 'last' : 'first';
  const controls = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>(`.actions wa-button:${position}-child:not([disabled])`),
  );
  const anchor = target.parentElement?.querySelector<HTMLElement>('wa-button:' + position + '-child') ?? target;
  const next = controls[controls.indexOf(anchor) + (event.key === 'ArrowDown' ? 1 : -1)];
  if (next) {
    event.preventDefault();
    next.focus();
  }
}
export function Review({ results, query }: { results: ReturnType<typeof useMemoryReview>; query: string }) {
  return (
    <div onKeyDown={moveBetweenSuggestions}>
      <p className="muted">
        Use ↑ and ↓ on a decision to move between suggestions. Open History in Facts to see rejected and superseded
        claims.
      </p>
      {results.some((r) => r.boundedScan) && (
        <p className="muted">
          Review scans a limited set of suggestions per space. Some suggestions may be missing even when fewer than 100
          appear.
        </p>
      )}
      {results.map(({ space, data, groups, loading, error, atLimit }) => {
        const visible = groups.filter((group) => group.some((c) => matches(searchable(c), query)));
        const { questions, seen } = variantQuestions(space, visible.flat(), (rows) =>
          rows.map((c) => <FileReview key={c.id} space={space} claims={[c]} query={query} />),
        );
        const sections = reviewSections(
          visible.map((group) => group.filter((c) => !seen.has(c.id))).filter((g) => g.length),
        );
        return (
          <div key={space.site.slug}>
            <ReadError name="Review" space={space} error={error} />
            {loading && <Loading as="rows" rows={3} />}
            {atLimit && <small>Showing the first 100 suggestions in {space.site.name}.</small>}
            {data && !error && !sections.length && !seen.size && (
              <Empty>No matching suggestions in {space.site.name} within this scan.</Empty>
            )}
            {!error && questions}
            {!error &&
              sections.map(({ repeated, rows }) =>
                repeated ? (
                  <Repeated key={rows[0]!.id} space={space} claims={rows} />
                ) : (
                  <FileReview key={rows[0]!.id} space={space} claims={rows} query={query} />
                ),
              )}
          </div>
        );
      })}
    </div>
  );
}
