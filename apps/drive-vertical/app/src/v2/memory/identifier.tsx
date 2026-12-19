import { useState } from 'react';
import { holderIdentifier, predicateById, type GraphClaim, type GraphEntity } from '@canopy/scope-drive/spec/model';
import { reads, useRead, type Space } from '../data';
import { useLeaveWarning } from '../unsaved';
import { ReadError, Loading } from '../ui';
import { useCorrection } from './corrections';
import { displayName, EntityLink } from './evidence';
import { Merge } from './merge';

type Props = { space: Space; claim: GraphClaim; writable: boolean };

export function Identifier(props: Props) {
  return holderIdentifier(props.claim.predicate) ? <IdentifierActions {...props} /> : null;
}

function IdentifierActions({ space, claim, writable }: Props) {
  const [moving, open] = useState<GraphClaim>();
  const { save, busy, status } = useCorrection(space, claim.fileId);
  if (claim.subject.kind !== 'entity') return null;
  const info = claim.identifier;
  const masked = info?.state === 'check' && !info.holders.length;
  const active = claim.status === 'suggested' || claim.status === 'accepted';
  if (!info && (!active || !writable)) return null;
  return (
    <div className="source-actions">
      {info && (
        <p>
          <strong>
            {info.state === 'belongs'
              ? 'Kept in history'
              : info.state === 'conflict'
                ? 'Conflicting holders'
                : 'Needs checking'}
          </strong>
          {info.holders.length > 0 && (
            <>
              {info.state === 'belongs' ? ' · Belongs to ' : ' · Also recorded on '}
              {info.holders.map((entity, i) => (
                <span key={entity.id}>
                  {i > 0 && ', '}
                  <EntityLink space={space} entity={entity} />
                </span>
              ))}
            </>
          )}
        </p>
      )}
      {info?.canReopen && claim.editToken && (
        <wa-button
          size="small"
          disabled={busy}
          onClick={() =>
            save(
              {
                action: 'reopenIdentifier',
                claimId: claim.id,
                expected: claim.editToken!,
              },
              'Reopened for checking',
              () => {},
            )
          }
        >
          Undo automatic decision
        </wa-button>
      )}
      {active && writable && !masked && !moving && (
        <wa-button size="small" onClick={() => open(claim)}>
          Belongs to someone else
        </wa-button>
      )}
      {!masked && moving && moving.subject.kind === 'entity' && (
        <Move space={space} claim={moving} subject={moving.subject.entity} close={() => open(undefined)} />
      )}
      {info?.holders.some((h) => h.type === (claim.subject.kind === 'entity' ? claim.subject.entity.type : null)) && (
        <Duplicates space={space} subject={claim.subject.entity} holders={info.holders} />
      )}
      {status}
    </div>
  );
}

function Duplicates({ space, subject, holders }: { space: Space; subject: GraphEntity; holders: GraphEntity[] }) {
  const directory = useRead(space, reads.graphEntities({ limit: 500 }));
  if (directory.error || !directory.data?.canMerge) return null;
  const items = [subject, ...holders].map((entity) => ({
    entity,
    documents: directory.data?.entities.find((i) => i.entity.id === entity.id)?.documents,
  }));
  return <Merge space={space} entity={subject} items={items} />;
}

type Source = { fileId: string; name: string; claims: { id: string; expected: string }[] };
function sources(rows: GraphClaim[], claim: GraphClaim, subject: GraphEntity) {
  const documents = new Map<string, Source>();
  for (const c of rows) {
    if (
      c.subject.kind !== 'entity' ||
      c.subject.entity.id !== subject.id ||
      c.predicate !== claim.predicate ||
      c.object.kind !== 'value' ||
      claim.object.kind !== 'value' ||
      c.object.value !== claim.object.value ||
      !['accepted', 'suggested'].includes(c.status)
    )
      continue;
    const source = documents.get(c.fileId) ?? { fileId: c.fileId, name: c.fileName ?? 'Document', claims: [] };
    if (c.editToken) source.claims.push({ id: c.id, expected: c.editToken });
    documents.set(c.fileId, source);
  }
  return [...documents.values()].sort((a, b) => Number(b.fileId === claim.fileId) - Number(a.fileId === claim.fileId));
}

function Move({
  space,
  subject,
  claim,
  close,
}: {
  space: Space;
  subject: GraphEntity;
  claim: GraphClaim;
  close: () => void;
}) {
  const profile = useRead(space, reads.graphEntity({ entityId: subject.id, depth: 1, profile: true }));
  const [pages, setPages] = useState<string[]>([]);
  const directory = useRead(space, reads.graphEntities({ limit: 500, cursor: pages.at(-1) }));
  const [destination, choose] = useState('');
  const [snapshot, freeze] = useState<Source[]>();
  useLeaveWarning(true);
  const documents = snapshot ?? sources(profile.data?.claims ?? [], claim, subject);
  const listed = documents.slice(0, 100);
  const writable = listed.filter((s) => s.claims.length);
  const { save, busy, status } = useCorrection(space, writable[0]?.fileId ?? claim.fileId);
  const options = [...(claim.identifier?.holders ?? []), ...(directory.data?.entities.map((i) => i.entity) ?? [])];
  const candidates = [...new Map(options.map((e) => [e.id, e])).values()].filter(
    (e) => e.id !== subject.id && predicateById(claim.predicate)?.domain.includes(e.type),
  );
  const next = directory.data?.nextCursor;
  const changed = !writable.some((s) =>
    s.claims.some((c) => c.id === claim.id && (!claim.editToken || c.expected === claim.editToken)),
  );
  const blocked = !!profile.error || !!directory.error || changed || !candidates.some((c) => c.id === destination);
  return (
    <div className="panel editor">
      <strong>Move identifier · {space.site.name}</strong>
      <ReadError name="Source documents" space={space} error={profile.error} />
      <ReadError name="Directory" space={space} error={directory.error} />
      {profile.loading || directory.loading ? (
        <Loading as="line" />
      ) : (
        !profile.denied &&
        !directory.denied && (
          <>
            <label>
              Move from {displayName(subject)} to{' '}
              <select
                aria-label="New holder"
                value={destination}
                disabled={busy}
                onChange={(e) => {
                  freeze(documents);
                  choose(e.target.value);
                }}
              >
                <option value="">Choose a holder</option>
                {candidates.map((e) => (
                  <option key={e.id} value={e.id}>
                    {displayName(e)} · {e.type}
                  </option>
                ))}
              </select>
            </label>
            {(pages.length > 0 || next) && (
              <div className="fact-actions">
                {pages.length > 0 && (
                  <wa-button
                    size="small"
                    disabled={busy}
                    onClick={() => {
                      choose('');
                      setPages(pages.slice(0, -1));
                    }}
                  >
                    Previous profiles
                  </wa-button>
                )}
                {next && (
                  <wa-button
                    size="small"
                    disabled={busy}
                    onClick={() => {
                      choose('');
                      setPages([...pages, next]);
                    }}
                  >
                    Next profiles
                  </wa-button>
                )}
              </div>
            )}
            <p>
              Move evidence from {writable.length} editable {writable.length === 1 ? 'document' : 'documents'}.
              Read-only sources and the documents themselves stay unchanged.
            </p>
            {documents.length > 100 && (
              <small>Only the first 100 documents are listed. Review the rest separately.</small>
            )}
            {listed.map((s) => (
              <div key={s.fileId}>
                {s.name}
                {!s.claims.length && ' · Read only'}
              </div>
            ))}
            {changed && <small>The source changed. Close and review the evidence again.</small>}
          </>
        )
      )}
      <div className="fact-actions">
        <wa-button
          size="small"
          variant="brand"
          disabled={busy || blocked}
          onClick={() =>
            save(
              {
                action: 'moveIdentifier',
                destination,
                sources: writable.map(({ fileId, claims }) => ({ fileId, claims })),
              },
              'Identifier moved',
              close,
            )
          }
        >
          Move identifier
        </wa-button>
        <wa-button size="small" disabled={busy} onClick={close}>
          Cancel
        </wa-button>
      </div>
      {status}
    </div>
  );
}
