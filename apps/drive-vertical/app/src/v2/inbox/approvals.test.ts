// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { decide, outcome, proposals } from './approvals';
import { decideDeliveries, flowDeliveries, listFlows } from '../../api';

vi.mock('../../api', () => ({ listFlows: vi.fn(), flowDeliveries: vi.fn(), decideDeliveries: vi.fn() }));
const source = vi.hoisted(() => vi.fn());
const binding = {
  provider: 'canopy.a3doc',
  canUpload: true,
  connectionId: 'source-1',
  account: 'Birch',
  folder: 'Receipts',
};
const folder = vi.hoisted(() => vi.fn());
vi.mock('../api.generated', () => ({
  createClient: () => ({
    getFolder: folder,
    getSource: source,
    getFile: async ({ fileId }: { fileId: string }) => ({
      file: { state: 'live', name: 'Order.pdf', current_version_id: 'v' },
      canWrite: fileId !== 'denied',
    }),
    fileDetails: async () => ({ labels: [], canWrite: true }),
  }),
}));

function setup(count: number) {
  source.mockReset().mockResolvedValue({ source: binding });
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
  expect(source).toHaveBeenCalledTimes(1);
  expect(page.rows[0]?.keptBy).toBe('a3doc');
  expect(page.rows[0]?.actions.join(' ')).toMatch(/June.*Tax/);
});

it('approves past a check for a folder by id only while the document is in it', async () => {
  const [delivery] = setup(1);
  const list = await listFlows();
  const graph = {
    versions: 'first' as const,
    nodes: [
      { id: 'start', type: 'trigger' as const, on: 'arrived' as const, spaces: ['home'] },
      { id: 'in', type: 'check' as const, condition: { field: 'in-folder' as const, space: 'home', folderId: 'bank', below: true } },
      { id: 'wait', type: 'approval' as const },
      { id: 'copy', type: 'copy' as const, space: 'books', folderId: 'f', alsoIn: [] },
    ],
    edges: [
      { from: 'start', to: 'in', branch: 'next' as const },
      { from: 'in', to: 'wait', branch: 'yes' as const },
      { from: 'wait', to: 'copy', branch: 'next' as const },
    ],
  };
  vi.mocked(listFlows).mockResolvedValue({ ...list, flows: list.flows.map((f) => ({ ...f, graph })) });
  const proposed = (fileId: string, folderIds: string[]) => ({ ...delivery!, fileId, folderIds, detail: { path: ['start', 'in', 'wait', 'copy'] } });
  vi.mocked(flowDeliveries).mockResolvedValue([proposed('still-in', ['y2026', 'bank']), proposed('moved-out', ['other'])]);
  const { rows } = await proposals(['home']);
  await decide(rows.filter((r) => r.delivery.flowId === 'review').slice(0, 2), 'approve');
  expect(vi.mocked(decideDeliveries).mock.calls.flatMap(([items]) => items.map((i) => i.fileId))).toEqual(['still-in']);
  expect(outcome().errors.join()).toContain('Document changed');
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

it.each(['account', 'folder', 'connectionId'])(
  'blocks a changed a3doc %s even with the same local path',
  async (field) => {
    const [item] = setup(1);
    item!.fileId = 'rebound-' + field;
    const { rows } = await proposals(['home']);
    expect(rows[0]?.actions.join(' ')).toContain('Birch › Receipts');
    source.mockResolvedValue({ source: { ...binding, [field]: 'different' } });
    await decide(rows, 'approve');
    expect(outcome().errors.join()).toContain('changed');
    expect(decideDeliveries).not.toHaveBeenCalled();
  },
);
it('blocks an unavailable destination source', async () => {
  setup(1);
  source.mockRejectedValue(Error('Source unavailable'));
  expect((await proposals(['home'])).rows[0]?.blocked).toBe('Source unavailable');
});
it('checks the graph again for file 21 after sending the first batch', async () => {
  const items = setup(21);
  items.forEach((item) => (item.fileId = 'batch-' + item.fileId));
  const { rows } = await proposals(['home']);
  const changed = structuredClone(await listFlows());
  changed.flows[0]!.graph.nodes.push({ id: 'extra', type: 'label', value: 'unexpected' });
  vi.mocked(decideDeliveries).mockImplementationOnce(async (items) => {
    vi.mocked(listFlows).mockResolvedValue(changed);
    return items.map((item) => ({ ...item, ok: true as const, state: 'approved' as const }));
  });
  await decide(rows, 'approve');
  expect(decideDeliveries).toHaveBeenCalledTimes(1);
  expect(outcome().message).toContain('20 of 21');
  expect(outcome().errors.join()).toContain('changed');
});

it('accepts an account root, preserving its empty binding separately from the local folder', async () => {
  const [item] = setup(1);
  item!.fileId = 'account-root';
  source.mockResolvedValue({ source: { ...binding, folder: '' } });
  const { rows } = await proposals(['home']);
  expect(rows[0]?.destinations.books?.folder).toBe('');
  expect(rows[0]?.actions.join(' ')).toContain('Birch › Account root › June');
  await decide(rows, 'approve');
  expect(decideDeliveries).toHaveBeenCalledTimes(1);
  source.mockResolvedValue({ source: { ...binding, folder: null } });
  expect((await proposals(['home'])).rows[0]?.blocked).toBeTruthy();
});
