import { useState } from 'react';
import type { GraphClaim } from '@canopy/scope-drive/spec/model';
import { reads, useReads, type Space } from '../data';
import { claimSource, DocLink } from '../document-panel/context';
import { dateLabel, label } from './evidence';
import { useCorrection } from './corrections';

const raw = (c: GraphClaim) => (c.object.kind === 'value' ? c.object.value : '');

export function Employer({
  space,
  claim,
  profileClaims,
}: {
  space: Space;
  claim: GraphClaim;
  profileClaims?: GraphClaim[];
}) {
  const { save: correct, busy, status } = useCorrection(space, claim.fileId);
  const [selected, select] = useState<string>();
  const entityId = claim.subject.kind === 'entity' ? claim.subject.entity.id : '';
  // Use one snapshot for the employment evidence and the titles it could replace.
  const [profile] = useReads(
    !profileClaims && entityId ? [space] : [],
    reads.graphEntity({ entityId, profile: true, depth: 1 }),
  );
  const claims = profileClaims ?? profile?.data?.claims;
  const jobs =
    claims?.filter(
      (c) =>
        c.fileId === claim.fileId &&
        c.predicate === 'worksFor' &&
        c.status === 'accepted' &&
        (c.versionId === claim.versionId ||
          (c.object.kind === 'entity' && c.object.entity.id === claim.employer?.id)) &&
        c.subject.kind === 'entity' &&
        c.subject.entity.id === entityId,
    ) ?? [];
  const current = jobs.find((j) => j.object.kind === 'entity' && j.object.entity.id === claim.employer?.id)?.id ?? '';
  const evidence = jobs.find((j) => j.id === selected);
  const target = evidence?.object.kind === 'entity' ? evidence.object.entity.id : undefined;
  const prior =
    claims?.filter(
      (c) =>
        c.status === 'accepted' &&
        c.predicate === 'jobTitle' &&
        c.subject.kind === 'entity' &&
        c.subject.entity.id === entityId &&
        c.employer?.id === target &&
        raw(c) !== raw(claim),
    ) ?? [];
  const blocked =
    busy ||
    !claims ||
    !!profile?.error ||
    profile?.loading ||
    (!!selected && !evidence) ||
    prior.some((c) => !c.editToken);
  function save() {
    if (blocked || selected === undefined) return;
    const input = {
      fileId: claim.fileId,
      edit: {
        action: 'employer' as const,
        claimId: claim.id,
        expected: claim.editToken!,
        evidence: selected || null,
        ...(prior.length ? { replaceTitles: prior.map((c) => ({ id: c.id, expected: c.editToken! })) } : {}),
      },
    };
    correct(input.edit, 'Employer updated', () => select(undefined));
  }
  if (profile?.error) return <small>Could not check current titles. Refresh and try again.</small>;
  if (!claims) return <small>Checking current titles…</small>;
  if (!jobs.length && !claim.employer) return <small>Unassigned · Confirm employment in this document first.</small>;
  return (
    <div>
      <label>
        Employer
        <select
          disabled={busy}
          value={selected ?? current}
          onChange={(e) => select(e.target.value === current ? undefined : e.target.value)}
        >
          <option value="">Unassigned</option>
          {jobs
            .filter((c) => c.versionId === claim.versionId || c.id === current)
            .map((c) => (
              <option key={c.id} value={c.id}>
                {label(c.object)}
              </option>
            ))}
        </select>
      </label>
      {selected !== undefined && (
        <>
          {prior.length > 0 && (
            <div>
              <p>Replacing the current title with {raw(claim)} keeps the following evidence in history.</p>
              {prior.map((c) => (
                <p key={c.id}>
                  {raw(c)} · {c.validTime ? dateLabel(c.validTime) : 'Document date unknown'} ·{' '}
                  <DocLink space={space} source={claimSource(c)}>
                    {c.fileName}
                  </DocLink>
                </p>
              ))}
              {prior.some((c) => !c.editToken) && <small>Write access is required on each source.</small>}
            </div>
          )}
          <wa-button size="small" disabled={blocked} onClick={save}>
            {prior.length ? 'Replace current title' : 'Save employer'}
          </wa-button>
          <wa-button size="small" disabled={busy} onClick={() => select(undefined)}>
            Cancel
          </wa-button>
        </>
      )}
      {status}
    </div>
  );
}
