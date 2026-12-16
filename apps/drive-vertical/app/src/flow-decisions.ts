import type { DeliveryView } from './api';
import { DECIDE_BATCH_LIMIT } from '../../src/flow-contract';
type Decision = 'approve' | 'dismiss';
/** How many decisions go in one request: under the route's limit, so a progress line moves often. */
export const APPROVAL_CHUNK = Math.min(20, DECIDE_BATCH_LIMIT);
/** How many proposals one look reads: the route's most. */
export const APPROVALS_LIMIT = 200;
export const keyOf = (d: DeliveryView) => `${d.space}:${d.flowId}:${d.fileId}:${d.versionId}`;
export const decisionOf = (d: DeliveryView, decision: Decision) => ({ space: d.space, flowId: d.flowId, fileId: d.fileId, versionId: d.versionId, decision });
