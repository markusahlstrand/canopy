import { ApiError, type DriveClient } from '../api.generated';
import { Queue, reads, useReads, type Change, type Space } from '../data';

const limit = 100;
// Counts are lower bounds. The suggestions endpoint scans a bounded set
// and has neither pagination nor a total.
export function useMemoryReview(spaces: Space[]) {
  return useReads(spaces, reads.graphSuggestions({ limit })).map((result) => ({
    ...result,
    count: result.data?.claims.length,
    atLimit: result.data?.claims.length === limit,
    href: '/v2/memory/review',
  }));
}
type Decision = Parameters<DriveClient['decideGraphClaims']>[0];
type Merge = Parameters<DriveClient['mergeGraphEntities']>[0];
type Mutation = Change & { input: Decision | Merge; reason?: string };
export function changes(space: Space) {
  return space.queue(
    'memory',
    () =>
      new Queue<Mutation>(space, async (api, change) => {
        const { input } = change;
        try {
          if ('decision' in input) {
            const file = await space.client().fileGraph({ fileId: input.fileId });
            if (!file.canWrite) throw new ApiError(403, 'This document is now read only.', null);
            const selected = file.claims.filter((c) => input.claimIds.includes(c.id));
            if (selected.length !== input.claimIds.length || selected.some((c) => c.status !== 'suggested')) {
              if (
                selected.length === input.claimIds.length &&
                selected.every((c) => c.status === (input.decision === 'accept' ? 'accepted' : 'rejected'))
              )
                return;
              throw new ApiError(409, 'These suggestions have changed. Review the current evidence.', null);
            }
            const result = await api.decideGraphClaims(input);
            if (result.changed !== input.claimIds.length)
              throw new ApiError(409, 'Some suggestions were no longer open.', null);
          } else await api.mergeGraphEntities(input);
        } catch (e) {
          // Queue uses generic messages for conflicts and transient errors.
          if (e instanceof ApiError) change.reason = e.message;
          throw e;
        }
      }),
  );
}
