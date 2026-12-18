import { keptEarlier, reviewGroups } from '@canopy/scope-drive/spec/model';
import { ApiError, type DriveClient } from '../api.generated';
import { Queue, reads, useReads, type Change, type Space } from '../data';

const limit = 100;
// Counts are lower bounds. The suggestions endpoint scans a bounded set
// and has neither pagination nor a total.
export function useMemoryReview(spaces: Space[]) {
  return useReads(spaces, reads.graphSuggestions({ limit })).map((result) => {
    const groups = reviewGroups(result.data?.claims ?? []);
    return {
      ...result,
      groups,
      count: result.data ? groups.length : undefined,
      boundedScan: true,
      atLimit: result.data?.claims.length === limit,
      href: '/v2/memory/review',
    };
  });
}
type Decision = Parameters<DriveClient['decideGraphClaims']>[0];
type Merge = Parameters<DriveClient['mergeGraphEntities']>[0];
type Claim = Awaited<ReturnType<DriveClient['fileGraph']>>['claims'][number];
export const replacementSet = (values: string[]) => JSON.stringify([...new Set(values)].sort());
const entityId = (node: Claim['subject']) => (node.kind === 'entity' ? node.entity.id : null);
export function reviewedClaims(
  claims: Pick<Claim, 'id' | 'versionId' | 'reviewToken' | 'replaces' | 'subject' | 'object'>[],
) {
  return claims.map(({ id, versionId, reviewToken, replaces, subject, object }) => ({
    id,
    versionId,
    reviewToken,
    replacements: replacementSet(replaces),
    subjectId: entityId(subject),
    objectId: entityId(object),
  }));
}
type Review = { input: Decision; reviewed: ReturnType<typeof reviewedClaims> };
type Mutation = Change & { reason?: string } & (Review | { input: Merge });

async function decide(read: DriveClient, write: DriveClient, { input: decision, reviewed }: Review) {
  // A grouped write already carries the exact readable queue snapshot and all
  // source IDs. The transaction checks every token and permission on each retry.
  if (decision.sourceFiles) {
    await write.decideGraphClaims(decision);
    return;
  }
  const input = { ...decision, expected: [] as string[] };
  const fileId = input.fileId;
  const [graph, head] = await Promise.all([read.fileGraph({ fileId }), read.getFile({ fileId })]);
  if (!graph.canWrite || !head.canWrite) throw new ApiError(403, 'This document is now read only.', null);
  const selected = input.claimIds.map((id) => graph.claims.find((c) => c.id === id));
  const applied = (c: Claim) =>
    input.decision === 'earlier'
      ? keptEarlier(c) && c.decidedBy !== 'auto:earlier'
      : c.status === (input.decision === 'accept' ? 'accepted' : 'rejected');
  // A lost response can leave the entire decision already applied.
  if (selected.every((c) => c && applied(c))) return;
  for (const claim of selected) {
    if (!claim || claim.status !== 'suggested')
      throw new ApiError(409, 'These suggestions have changed. Review the current evidence.', null);
    const snapshot = reviewed.find((r) => r.id === claim.id);
    if (claim.versionId !== head.file.current_version_id || claim.versionId !== snapshot?.versionId)
      throw new ApiError(409, 'The document version changed. Review the latest document.', null);
    // A merge rewrites these references in place without issuing a new claim ID.
    if (snapshot.subjectId !== entityId(claim.subject) || snapshot.objectId !== entityId(claim.object))
      throw new ApiError(409, 'The statement changed after a merge. Review the entities again.', null);
    if (snapshot.replacements !== replacementSet(claim.replaces))
      throw new ApiError(409, 'The current facts changed. Review the replacement again.', null);
    if (!snapshot.reviewToken || snapshot.reviewToken !== claim.reviewToken)
      throw new ApiError(409, 'The evidence changed. Refresh and review the suggestion again.', null);
    input.expected.push(snapshot.reviewToken);
  }
  const result = await write.decideGraphClaims(input);
  if (!input.claimIds.every((id) => result.claims.some((c) => c.id === id && applied(c))))
    throw new ApiError(409, 'Some suggestions were no longer open.', null);
}

async function merge(read: DriveClient, write: DriveClient, input: Merge) {
  // Both IDs can become aliases. Never follow one into an unconfirmed merge.
  const ids = [input.entityId, ...input.mergeIds];
  const canonical = await Promise.all(
    ids.map(async (entityId) => (await read.graphEntity({ entityId, depth: 1 })).entity.id),
  );
  if (canonical.every((id) => id === input.entityId)) return;
  if (canonical.some((id, i) => id !== ids[i]))
    throw new ApiError(409, 'The entities changed. Choose and confirm the pair again.', null);
  await write.mergeGraphEntities({ ...input, strictIds: true });
}
export function changes(space: Space) {
  return space.queue(
    'memory',
    () =>
      new Queue<Mutation>(space, async (api, change) => {
        try {
          if ('reviewed' in change) await decide(space.client(), api, change);
          else await merge(space.client(), api, change.input);
        } catch (e) {
          // Queue uses generic messages for conflicts and transient errors.
          change.reason = e instanceof ApiError ? e.message : undefined;
          throw e;
        }
      }),
  );
}
