// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { decide, outcome, proposals } from './approvals';
import { decideDeliveries, flowDeliveries, listFlows } from '../../api';

vi.mock('../../api', () => ({ listFlows: vi.fn(), flowDeliveries: vi.fn(), decideDeliveries: vi.fn() }));
const folder = vi.hoisted(() => vi.fn());
vi.mock('../api.generated', () => ({
  createClient: () => ({
    getFolder: folder,
    getFile: async ({ fileId }: { fileId: string }) => ({
      file: { state: 'live', name: 'Order.pdf', current_version_id: 'v' },
      canWrite: fileId !== 'denied',
    }),
    fileDetails: async () => ({ labels: [], canWrite: true }),
  }),
}));

function setup(count: number) {
  const graph = {
    nodes: [
      { id: 'start', type: 'trigger' },
      { id: 'wait', type: 'approval' },
      { id: 'copy', type: 'copy', space: 'books', folderId: 'f', alsoIn: ['tax'] },
    ],
    edges: [
      { from: 'start', to: 'wait', branch: 'next' },
      { from: 'wait', to: 'copy', branch: 'next' },
    ],
  };
  const flows = ['review', 'unavailable'].map((id) => ({
    id,
    name: id,
    graph,
    spaces: [{ watch: true, slug: 'home' }],
  }));
  vi.mocked(listFlows).mockResolvedValue({
    flows,
    spaces: [{ slug: 'books', name: 'Accounts', a3doc: true }],
  } as Awaited<ReturnType<typeof listFlows>>);
  folder
    .mockReset()
    .mockImplementation(async ({ folderId }) => ({ canWrite: true, path: folderId === 'tax' ? 'Tax' : 'June' }));
  const deliveries = Array.from({ length: count }, (_, i) => ({
    fileId: String(i),
    space: 'home',
    fileName: 'Order.pdf',
    flowId: 'review',
    flowName: 'Review',
    versionId: 'v',
    folderPath: '',
    detail: { path: ['start', 'wait', 'copy'] },
    updatedAt: '2026-01-01',
    createdAt: '2026-01-01',
    state: 'proposed' as const,
    attempts: 1,
  }));
  vi.mocked(flowDeliveries).mockImplementation(async (q) => {
    if (q?.flowId === 'unavailable') throw Error('Access refused');
    return deliveries;
  });
  vi.mocked(decideDeliveries)
    .mockReset()
    .mockImplementation(async (items) =>
      items.map((item) => ({ ...item, ok: true as const, state: 'approved' as const })),
    );
  return deliveries;
}

it('checks fixed destinations once per folder and does not hide another flow on failure', async () => {
  setup(200);
  const page = await proposals(['home']);
  expect(page.capped).toBe(true);
  expect(page.errors).toEqual(['unavailable · Access refused']);
  expect(folder).toHaveBeenCalledTimes(2);
  expect(page.rows[0]?.a3doc).toBe(true);
  expect(page.rows[0]?.actions.join(' ')).toMatch(/June.*Tax/);
});

it('stops when the destination changed or access was lost', async () => {
  setup(1);
  const { rows } = await proposals(['home']);
  folder.mockResolvedValue({ path: 'Changed', canWrite: true });
  await decide(rows, 'approve');
  expect(outcome().errors.join()).toContain('changed');
  expect(decideDeliveries).not.toHaveBeenCalled();
  folder.mockResolvedValue({ canWrite: false });
  expect((await proposals(['home'])).rows[0]?.blocked).toContain('read only');
});

it('only sends confirmed items once across batches, rapid clicks and stale reads', async () => {
  const deliveries = setup(21);
  const { rows } = await proposals(['home']);
  deliveries.push({ ...deliveries[0]!, fileId: 'late' });
  await Promise.all([decide(rows, 'approve'), decide(rows, 'approve')]);
  await decide(rows, 'approve');
  const batches = vi.mocked(decideDeliveries).mock.calls.map(([items]) => items);
  expect(batches.map((b) => b.length)).toEqual([20, 1]);
  expect(batches.flat().map((item) => item.fileId)).toEqual(rows.map((row) => row.delivery.fileId));
});

it('isolates a newly refused file before sending a mixed batch', async () => {
  const items = setup(2);
  items[0]!.fileId = 'denied';
  items[1]!.fileId = 'allowed';
  const { rows } = await proposals(['home']);
  await decide(rows, 'approve');
  expect(outcome().errors.join()).toContain('no longer writable');
  expect(decideDeliveries).toHaveBeenCalledWith([expect.objectContaining({ fileId: 'allowed' })]);
});
