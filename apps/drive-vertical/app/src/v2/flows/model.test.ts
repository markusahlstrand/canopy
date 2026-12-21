import { expect, it } from 'vitest';
import type { DeliveryView, FlowView } from '../../api';
import { activityByFlow, canRunNow, mayEdit, noteOf, roleOf, shownFlows } from './model';

const graph = (on: 'arrived' | 'schedule' = 'arrived') =>
  ({ nodes: [{ id: 't', type: 'trigger', on, spaces: ['home'], position: { x: 0, y: 0 } }], edges: [], versions: 'first' }) as FlowView['graph'];
const flow = (over: Partial<FlowView> = {}) =>
  ({ id: 'f', name: 'File invoices', enabled: true, graph: graph(), spaces: [{ slug: 'home', name: 'Home', watch: true, write: false }], ...over }) as FlowView;
const delivery = (over: Partial<DeliveryView> = {}) =>
  ({ flowId: 'f', fileId: 'a', versionId: 'v', space: 'home', flowName: 'File invoices', fileName: 'a.pdf', state: 'done', detail: {}, attempts: 1, createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z', ...over }) as DeliveryView;

it('lets someone change a flow only when they own every space it touches', () => {
  const owned = [{ slug: 'home', name: 'Home', a3doc: false }];
  expect(mayEdit(flow(), owned)).toBe(true);
  const both = flow({ spaces: [...flow().spaces, { slug: 'work', name: 'Work', watch: false, write: true }] });
  expect(mayEdit(both, owned)).toBe(false);
  expect(mayEdit(both, [...owned, { slug: 'work', name: 'Work', a3doc: false }])).toBe(true);
});

it('runs now only a switched-on flow that is not on a schedule', () => {
  expect(canRunNow(flow())).toBe(true);
  expect(canRunNow(flow({ enabled: false }))).toBe(false);
  expect(canRunNow(flow({ graph: graph('schedule') }))).toBe(false);
});

it('says what a flow does with a space', () => {
  expect(roleOf({ watch: true, write: false })).toBe('watches');
  expect(roleOf({ watch: false, write: true })).toBe('copies in');
  expect(roleOf({ watch: true, write: true })).toBe('watches, copies in');
});

it('says why a delivery failed or was skipped, when it says', () => {
  expect(noteOf(delivery({ detail: { error: 'No access' } }))).toBe('No access');
  expect(noteOf(delivery({ detail: { reason: 'Already there' } }))).toBe('Already there');
  expect(noteOf(delivery({ detail: { error: 3 } }))).toBeUndefined();
});

it('keeps each flow’s newest deliveries and counts what waits, apart from them', () => {
  const recent = [
    ...Array.from({ length: 7 }, (_, i) => delivery({ fileId: 'f' + i, updatedAt: '2026-12-0' + (i + 1) + 'T10:00:00Z' })),
    delivery({ flowId: 'other', fileId: 'x' }),
  ];
  const by = activityByFlow(recent, [delivery({ state: 'proposed' }), delivery({ state: 'proposed', fileId: 'b' }), delivery({ flowId: 'other', state: 'proposed' })]);
  expect(by.get('f')!.recent.map((d) => d.fileId)).toEqual(['f6', 'f5', 'f4', 'f3', 'f2']);
  expect(by.get('f')!.waiting).toBe(2);
  expect(by.get('other')).toEqual({ recent: [expect.objectContaining({ fileId: 'x' })], waiting: 1 });
});

it('shows every flow, or those that touch the spaces the sidebar shows', () => {
  const work = flow({ id: 'w', spaces: [{ slug: 'work', name: 'Work', watch: true, write: false }] });
  expect(shownFlows([flow(), work], 'All', [])).toHaveLength(2);
  expect(shownFlows([flow(), work], 'Work', ['work']).map((f) => f.id)).toEqual(['w']);
});
