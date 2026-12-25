import type { DeliveryView, FlowList, FlowSpace, FlowView } from '../../api';

type Owned = FlowList['spaces'];

/** The spaces whose source keeps what it gets for good: a copy there cannot be taken back. */
export const keepsForGood = (owned: Owned) => new Set(owned.filter((s) => s.a3doc).map((s) => s.slug));

/** How a delivery is worded, by the state the flow left it in. */
export const STATE_TEXT: Record<DeliveryView['state'], string> = {
  proposed: 'Waiting for you',
  approved: 'Approved',
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  dismissed: 'Dismissed',
  skipped: 'Skipped',
};
/** The badge colour of each state. */
export const STATE_VARIANT: Record<DeliveryView['state'], 'brand' | 'success' | 'danger' | 'warning' | 'neutral'> = {
  proposed: 'warning',
  approved: 'brand',
  running: 'brand',
  done: 'success',
  failed: 'danger',
  dismissed: 'neutral',
  skipped: 'neutral',
};

/**
 * Whether the person may change this flow: they own every space it touches. The routes list only
 * such flows and refuse anyone else's save, so this is the page agreeing with them, not guarding.
 */
export function mayEdit(flow: Pick<FlowView, 'spaces'>, owned: Owned): boolean {
  return flow.spaces.every((s) => owned.some((o) => o.slug === s.slug));
}

/** A flow that waits for a schedule has nothing to run over "now". The others look at what is already there. */
export function canRunNow(flow: Pick<FlowView, 'enabled' | 'graph'>): boolean {
  const trigger = flow.graph.nodes.find((n) => n.type === 'trigger');
  return flow.enabled && trigger?.type === 'trigger' && trigger.on !== 'schedule';
}

/** What a flow does with a space, in a few words. */
export function roleOf({ watch, write }: Pick<FlowSpace, 'watch' | 'write'>): string {
  return watch && write ? 'watches, copies in' : watch ? 'watches' : 'copies in';
}

/** Why a delivery ended as it did, when it says. */
export function noteOf(d: Pick<DeliveryView, 'detail'>): string | undefined {
  const { error, reason } = d.detail as { error?: unknown; reason?: unknown };
  const said = typeof error === 'string' && error ? error : typeof reason === 'string' && reason ? reason : undefined;
  return said;
}

export type Activity = { recent: DeliveryView[]; waiting: number };
/**
 * Each flow's latest deliveries (newest first, at most `keep`) and how many wait for a decision.
 * `proposed` is read apart from `recent`, which is cut at the newest few and may not reach them.
 */
export function activityByFlow(recent: DeliveryView[], proposed: DeliveryView[], keep = 5): Map<string, Activity> {
  const by = new Map<string, Activity>();
  const of = (id: string) => {
    if (!by.has(id)) by.set(id, { recent: [], waiting: 0 });
    return by.get(id)!;
  };
  for (const d of [...recent].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    const activity = of(d.flowId);
    if (activity.recent.length < keep) activity.recent.push(d);
  }
  for (const d of proposed) of(d.flowId).waiting++;
  return by;
}

/** The flows to show: all of them, or those that touch a space the sidebar shows. */
export function shownFlows(flows: FlowView[], filter: string, visible: readonly string[]): FlowView[] {
  return filter === 'All' ? flows : flows.filter((f) => f.spaces.some((s) => visible.includes(s.slug)));
}
