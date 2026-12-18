import { reviewOptions, type GraphClaim } from '@canopy/scope-drive/spec/model';
import { reads, useReads, type Space } from '../data';
import { label } from './evidence';
import { replacementSet } from './model';

export const newest = (rows: GraphClaim[]) =>
  rows.reduce((a, b) => ((a.validTime ?? '') >= (b.validTime ?? '') ? a : b));
function sameNode(a: GraphClaim['subject'], b: GraphClaim['subject']) {
  if (a.kind === 'entity') return b.kind === 'entity' && a.entity.id === b.entity.id;
  if (a.kind === 'document') return b.kind === 'document' && a.fileId === b.fileId;
  return b.kind === 'value' && a.value === b.value;
}

export function useCurrentEvidence(space: Space, proposal: GraphClaim, claims: GraphClaim[]) {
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
  const { conflict } = reviewOptions(proposal);
  const ready =
    !proposal.replacementUnavailable &&
    (!conflict ||
      (!entity?.loading &&
        replacementSet(old.map((item) => label(item.object))) === replacementSet(proposal.replaces) &&
        (proposal.currentDocuments === undefined ||
          proposal.currentDocuments === new Set(old.map((c) => c.fileId)).size) &&
        (proposal.currentValidTime === undefined ||
          (old.length > 0 && newest(old).validTime === proposal.currentValidTime))));
  const address =
    ready && current.size === 1 && proposal.addressGroup?.canManage
      ? old.find((c) => c.addressGroup?.canManage && c.editToken)
      : undefined;
  return { entity, old, current, ready, address };
}
