import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { substratError } from '@substrat-run/contracts';
import type { FlowGraph } from '@canopy/scope-drive/spec/model';
import { mountFlows, type FlowAccess, type FlowScope, type FlowSite, type FlowStore } from './flow-routes';
import type { DirectoryFlow, FlowScopes } from './flow-directory';
import { DECIDE_BATCH_LIMIT, type DecisionResults, type DeliveryView, type FlowList, type FlowPreview, type FlowSaved, type FlowView } from './flow-contract';
import { copiesFrom } from './flow-warnings';

const graph = (over: Partial<FlowGraph> = {}): FlowGraph => ({
  versions: 'first',
  nodes: [
    { id: 't', type: 'trigger', on: 'arrived', spaces: ['bank'] },
    { id: 'copy', type: 'copy', space: 'a3docs', folderId: 'bancos', alsoIn: [] },
  ],
  edges: [{ from: 't', to: 'copy', branch: 'next' }],
  ...over,
});

const stored = (id: string, scopes: FlowScopes, over: Partial<DirectoryFlow> = {}): { flow: DirectoryFlow; scopes: FlowScopes } => ({
  flow: { id, name: id, enabled: true, graph: graph(), author: 'Ada', authorSub: 'ada', createdAt: 'c', updatedAt: 'u', failures: 0, pausedReason: null, ...over },
  scopes,
});

/** Ada owns `bank` and `a3docs`, and is only a member of `shared`. */
function app(opts: { flows?: { flow: DirectoryFlow; scopes: FlowScopes }[]; bank?: Record<string, unknown>; start?: FlowAccess['start']; drive?: boolean } = {}) {
  const bankInvoke = vi.fn(async (op: string, input?: Record<string, unknown>) => {
    if (opts.bank && op in opts.bank) {
      const answer = opts.bank[op];
      return typeof answer === 'function' ? (answer as (i?: Record<string, unknown>) => unknown)(input) : answer;
    }
    if (op === 'drive/restricted-folders') return { folders: [] };
    throw new Error(`unexpected ${op}`);
  });
  const a3docs: FlowScope = { invoke: vi.fn(async (op: string, input?: Record<string, unknown>) => {
    if (op === 'drive/flow-deliveries') return { deliveries: [] };
    if (op === 'drive/restricted-folders') return { folders: [] };
    if (op === 'drive/get-source') return { source: { provider: 'canopy.a3doc', canUpload: true } };
    if (input?.folderId === 'bancos') return { id: 'bancos', path: 'Bancos', canWrite: true };
    if (input?.folderId === 'read-only') return { id: 'read-only', canWrite: false };
    throw new Error('not_found');
  }) as FlowScope['invoke'] };
  const sites: FlowSite[] = [
    { slug: 'bank', name: 'Bank', scopeId: 's-bank', scope: { invoke: bankInvoke } as FlowScope, manages: true },
    { slug: 'a3docs', name: 'Gestoría', scopeId: 's-a3', scope: a3docs, manages: true },
    { slug: 'shared', name: 'Shared', scopeId: 's-shared', scope: { invoke: vi.fn() } as unknown as FlowScope, manages: false },
  ];
  const flows = opts.flows ?? [];
  const store: FlowStore = {
    list: vi.fn(async () => flows),
    save: vi.fn(async (input) => ({ ...input, createdAt: input.now, updatedAt: input.now, failures: 0, pausedReason: null })),
    delete: vi.fn(async () => {}),
  };
  const start = vi.fn(opts.start ?? (async () => {}));
  const drive = vi.fn(async () => {});
  const access: FlowAccess = { sub: 'ada', author: 'Ada', tenantId: 't', sites: async () => sites, store, newId: () => 'new-id', now: () => 'now', start, ...(opts.drive ? { drive } : {}) };
  const hono = new Hono();
  mountFlows(hono, async () => access);
  const call = (method: string, path: string, body?: unknown) => hono.request(path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { call, bankInvoke, store, start, drive };
}

describe('listing flows', () => {
  it('shows a flow only to someone who owns every space it touches, tagged with them', async () => {
    const a = app({ flows: [
      stored('mine', { watch: ['s-bank'], write: ['s-a3'] }),
      stored('not-mine', { watch: ['s-bank'], write: ['s-shared'] }),
      stored('orphan', { watch: [], write: [] }),
      stored('someone-elses-orphan', { watch: [], write: [] }, { authorSub: 'bob' }),
    ] });
    const body = await (await a.call('GET', '/api/flows')).json() as FlowList;
    expect(body.flows.map((f) => f.id)).toEqual(['mine', 'orphan']);
    expect(body.flows[0]!.spaces).toEqual([{ slug: 'bank', name: 'Bank', watch: true, write: false }, { slug: 'a3docs', name: 'Gestoría', watch: false, write: true }]);
    expect(body.flows[0]).not.toHaveProperty('authorSub');
    expect(body.spaces).toEqual([{ slug: 'bank', name: 'Bank', a3doc: false }, { slug: 'a3docs', name: 'Gestoría', a3doc: true }]);
  });
});

describe('saving a flow', () => {
  it('saves it as the caller login, with the spaces it touches by scope', async () => {
    const a = app();
    const res = await a.call('PUT', '/api/flows', { name: 'Statements', enabled: true, graph: graph() });
    expect(res.status).toBe(200);
    expect(a.store.save).toHaveBeenCalledWith(expect.objectContaining({
      id: 'new-id', authorSub: 'ada', author: 'Ada', name: 'Statements', scopes: { watch: ['s-bank'], write: ['s-a3'] },
    }), true);
    expect(((await res.json()) as FlowView).spaces.map((s) => s.slug)).toEqual(['bank', 'a3docs']);
  });

  it('refuses a space the caller does not own, a folder they cannot add to, and a graph that cannot run', async () => {
    const a = app();
    const copyTo = (space: string, folderId: string) => graph({ nodes: [graph().nodes[0]!, { id: 'copy', type: 'copy', space, folderId, alsoIn: [] }] });
    expect((await a.call('PUT', '/api/flows', { name: 'x', enabled: true, graph: copyTo('shared', 'bancos') })).status).toBe(403);
    expect((await a.call('PUT', '/api/flows', { name: 'x', enabled: true, graph: copyTo('nope', 'bancos') })).status).toBe(403);
    expect((await a.call('PUT', '/api/flows', { name: 'x', enabled: true, graph: copyTo('a3docs', 'read-only') })).status).toBe(400);
    const watchShared = graph({ nodes: [{ id: 't', type: 'trigger', on: 'arrived', spaces: ['shared'] }, graph().nodes[1]!] });
    expect((await a.call('PUT', '/api/flows', { name: 'x', enabled: true, graph: watchShared })).status).toBe(403);
    const loose = await a.call('PUT', '/api/flows', { name: 'x', enabled: true, graph: graph({ edges: [] }) });
    expect(loose.status).toBe(400);
    expect(await loose.text()).toContain('Connect the trigger to the first step.');
    expect(a.store.save).not.toHaveBeenCalled();
  });

  it('replaces only a flow the caller can see', async () => {
    const a = app({ flows: [stored('mine', { watch: ['s-bank'], write: ['s-a3'] }), stored('theirs', { watch: ['s-shared'], write: [] })] });
    expect((await a.call('PUT', '/api/flows', { id: 'theirs', name: 'x', enabled: true, graph: graph() })).status).toBe(404);
    expect((await a.call('PUT', '/api/flows', { id: 'mine', name: 'x', enabled: true, graph: graph() })).status).toBe(200);
    expect(a.store.save).toHaveBeenCalledWith(expect.objectContaining({ id: 'mine' }), false);
  });
});

describe('warning that a copy reaches more people', () => {
  const payroll = { id: 'payroll', path: 'Payroll', people: ['dana'] };
  type Restricted = typeof payroll;
  const FOLDERS: Record<string, string> = { root: '', payroll: 'Payroll', y2026: 'Payroll/2026', open: 'Open', board: 'Board', finance: 'Finance' };
  const save = async (over: { condition?: unknown; space?: string; folderId?: string; restricted?: Restricted[]; enabled?: boolean } = {}) => {
    const a = app({ bank: {
      'drive/restricted-folders': { folders: over.restricted ?? [payroll] },
      'drive/get-folder': (input?: Record<string, unknown>) => ({ id: input!.folderId, path: FOLDERS[input!.folderId as string], canWrite: true }),
    } });
    const copy = { id: 'copy', type: 'copy', space: over.space ?? 'bank', folderId: over.folderId ?? 'open', alsoIn: [] };
    const trigger = graph().nodes[0]!;
    const g = over.condition
      ? { versions: 'first', nodes: [trigger, { id: 'c', type: 'check', condition: over.condition }, copy], edges: [{ from: 't', to: 'c', branch: 'next' }, { from: 'c', to: 'copy', branch: 'yes' }] }
      : { versions: 'first', nodes: [trigger, copy], edges: [{ from: 't', to: 'copy', branch: 'next' }] };
    const res = await a.call('PUT', '/api/flows', { name: 'x', enabled: over.enabled ?? true, graph: g });
    expect(res.status).toBe(200);
    expect(a.store.save).toHaveBeenCalledTimes(1);
    return ((await res.json()) as FlowSaved).warnings;
  };

  it('says which folder, and who could open the copies', async () => {
    expect(await save()).toEqual(['Only owners see “Payroll” in Bank, but this flow can copy documents from it to “Open” in Bank, where everyone in Bank can open the copies.']);
    expect(await save({ space: 'a3docs', folderId: 'bancos' })).toEqual([expect.stringContaining('where everyone in Gestoría can open the copies')]);
    expect(await save({ folderId: 'root' })).toEqual([expect.stringContaining('the top level of Bank')]);
  });

  it('says nothing when the copies stay with the same people', async () => {
    expect(await save({ restricted: [] })).toEqual([]);
    // Nor of a flow that is off: it copies nothing.
    expect(await save({ enabled: false })).toEqual([]);
    expect(await save({ folderId: 'payroll' })).toEqual([]);
    expect(await save({ folderId: 'y2026' })).toEqual([]);
    const board = (people: string[]) => [payroll, { id: 'board', path: 'Board', people }];
    // Each folder's documents go to Board: Payroll's readers must include Board's.
    expect(await save({ folderId: 'board', restricted: board([]) })).toEqual([]);
    expect(await save({ folderId: 'board', restricted: board(['erik']) })).toEqual([expect.stringContaining('where other people can open the copies')]);
  });

  it('looks at what the checks on the way let through, and warns when it cannot tell', async () => {
    const folder = (op: string, path: string) => save({ condition: { field: 'folder', op, path } });
    for (const [op, path] of [['under', 'Open'], ['is', 'Open'], ['is', 'Payrolls'], ['matches', 'Open/*'], ['matches', '{year}/{month}/x']] as const) {
      expect(await folder(op, path), `${op} ${path}`).toHaveLength(op === 'matches' && path.startsWith('{') ? 1 : 0);
    }
    for (const [op, path] of [['under', ''], ['under', 'Payroll'], ['under', 'Payroll/2026'], ['is', 'Payroll/2026'], ['matches', 'Payroll/{year}']] as const) {
      expect(await folder(op, path), `${op} ${path}`).toHaveLength(1);
    }
    expect(await save({ condition: { field: 'name', op: 'contains', value: 'x' } })).toHaveLength(1);
    // A condition this does not know: maybe, so it warns.
    const unknown = { ...graph(), nodes: [graph().nodes[0]!, { id: 'c', type: 'check', condition: { field: 'later', folderId: 'f' } }, graph().nodes[1]!],
      edges: [{ from: 't', to: 'c', branch: 'next' }, { from: 'c', to: 'copy', branch: 'yes' }] } as unknown as FlowGraph;
    expect(copiesFrom(unknown, { space: 'bank', path: 'Payroll' }, []).map((n) => n.id)).toEqual(['copy']);
  });

  it('follows the No exit of a check on the folder', () => {
    const no = (path: string) => copiesFrom({ ...graph(), nodes: [graph().nodes[0]!, { id: 'c', type: 'check', condition: { field: 'folder', op: 'under', path } }, graph().nodes[1]!],
      edges: [{ from: 't', to: 'c', branch: 'next' }, { from: 'c', to: 'copy', branch: 'no' }] }, { space: 'bank', path: 'Payroll' }, []).length;
    expect(no('Payroll')).toBe(0);
    expect(no('Payroll/2026')).toBe(1);
    expect(no('Open')).toBe(1);
  });

  it('looks at a folder checked by id as at one checked by path', async () => {
    const byId = (folderId: string, below = true) => save({ condition: { field: 'in-folder', space: 'bank', folderId, below } });
    for (const [id, below, warned] of [
      ['payroll', true, 1], ['payroll', false, 1], ['y2026', true, 1], ['y2026', false, 1],
      // `finance` holds Payroll here: only a check on everything below it lets those documents through.
      ['finance', true, 1], ['finance', false, 0], ['open', true, 0], ['open', false, 0],
    ] as const) {
      const restricted = id === 'finance' ? [{ ...payroll, path: 'Finance/Payroll' }] : undefined;
      const got = restricted ? await save({ restricted, condition: { field: 'in-folder', space: 'bank', folderId: id, below } }) : await byId(id, below);
      expect(got, `${id} ${below}`).toHaveLength(warned);
    }
  });

  it('follows both exits of a check by id, and warns when its folder cannot be found', () => {
    const from = { space: 'bank', path: 'Finance/Payroll' };
    const reaches = (branch: 'yes' | 'no', found: string | null, over: { below?: boolean; space?: string } = {}) => {
      const space = over.space ?? 'bank';
      const g: FlowGraph = { ...graph(), nodes: [graph().nodes[0]!, { id: 'c', type: 'check', condition: { field: 'in-folder', space, folderId: 'f', below: over.below ?? true } }, graph().nodes[1]!],
        edges: [{ from: 't', to: 'c', branch: 'next' }, { from: 'c', to: 'copy', branch }] };
      return copiesFrom(g, from, [found === null ? { space, folderId: 'f', state: 'missing' } : { space, folderId: 'f', state: 'found', path: found }]).length === 1;
    };
    // [where the folder is, only directly in it, Yes, No]
    for (const [path, below, yes, no] of [
      ['Finance/Payroll', true, true, false], ['Finance', true, true, false], ['Finance/Payroll/2026', true, true, true], ['Open', true, false, true],
      ['Finance/Payroll', false, true, true], ['Finance', false, false, true], [null, true, true, true],
    ] as const) {
      expect([reaches('yes', path, { below }), reaches('no', path, { below })], `${path} ${below}`).toEqual([yes, no]);
    }
    // A folder of another space holds none of this one's documents, whatever its path.
    expect([reaches('yes', 'Finance/Payroll', { space: 'a3docs' }), reaches('no', 'Finance/Payroll', { space: 'a3docs' })]).toEqual([false, true]);
  });

  it('warns when a folder is renamed while it looks', async () => {
    const g = graph({ nodes: [graph().nodes[0]!, { id: 'c', type: 'check', condition: { field: 'in-folder', space: 'bank', folderId: 'y2026', below: true } }, graph().nodes[1]!],
      edges: [{ from: 't', to: 'c', branch: 'next' }, { from: 'c', to: 'copy', branch: 'yes' }] });
    // Payroll is called Wages by the time the restricted folders are read, after its subfolder was looked up.
    let top = 'Payroll';
    const a = app({ bank: {
      'drive/restricted-folders': () => { top = 'Wages'; return { folders: [{ ...payroll, path: top }] }; },
      'drive/get-folder': () => ({ id: 'y2026', path: `${top}/2026`, canWrite: true }),
    } });
    const res = await a.call('PUT', '/api/flows', { name: 'x', enabled: true, graph: g });
    expect(res.status).toBe(200);
    expect(((await res.json()) as FlowSaved).warnings).toHaveLength(1);
  });

  it('warns of a flow kept with a check whose folder is gone', async () => {
    const g = graph({ nodes: [graph().nodes[0]!, { id: 'c', type: 'check', condition: { field: 'in-folder', space: 'bank', folderId: 'gone', below: true } }, graph().nodes[1]!],
      edges: [{ from: 't', to: 'c', branch: 'next' }, { from: 'c', to: 'copy', branch: 'yes' }] });
    const a = app({ flows: [stored('mine', { watch: ['s-bank'], write: ['s-a3'] }, { graph: g })], bank: {
      'drive/restricted-folders': { folders: [payroll] },
      'drive/get-folder': () => { throw substratError('not_found', 'folder not found'); },
    } });
    const res = await a.call('PUT', '/api/flows', { id: 'mine', name: 'x', enabled: true, graph: g });
    expect(res.status).toBe(200);
    expect(((await res.json()) as FlowSaved).warnings).toHaveLength(1);
  });

  it('saves nothing when it cannot find out', async () => {
    const a = app({ bank: { 'drive/restricted-folders': () => { throw new Error('down'); } } });
    expect((await a.call('PUT', '/api/flows', { name: 'x', enabled: true, graph: graph() })).status).toBe(500);
    expect(a.store.save).not.toHaveBeenCalled();
  });
});

describe('a check that looks for a folder by id', () => {
  const looking = (folderId: string, space = 'bank', over: Partial<FlowGraph> = {}): FlowGraph => graph({
    nodes: [
      graph().nodes[0]!, { id: 'in', type: 'check', condition: { field: 'in-folder', space, folderId, below: true } }, graph().nodes[1]!,
    ],
    edges: [{ from: 't', to: 'in', branch: 'next' }, { from: 'in', to: 'copy', branch: 'yes' }],
    ...over,
  });
  /** `qonto` is at Finance/Qonto; `private` is there but refused; `slow` can't be read just now. */
  const bank = {
    'drive/get-source': { source: null },
    'drive/get-folder': (input?: Record<string, unknown>) => {
      if (input?.folderId === 'qonto') return { id: 'qonto', path: 'Finance/Qonto', canWrite: true };
      if (input?.folderId === 'private') throw substratError('forbidden', 'not allowed: drive:read on Secret plans');
      if (input?.folderId === 'slow') throw new Error('the space did not answer');
      throw substratError('not_found', 'folder not found');
    },
  };
  const put = (a: ReturnType<typeof app>, g: FlowGraph, over: object = {}) => a.call('PUT', '/api/flows', { name: 'x', enabled: true, graph: g, ...over });
  const mine = (folderId: string) => stored('mine', { watch: ['s-bank'], write: ['s-a3'] }, { graph: looking(folderId) });

  it('is saved with the id, and answered with where the folder is now', async () => {
    const a = app({ bank });
    const saved = await (await put(a, looking('qonto'))).json() as FlowView;
    expect(saved.folders).toEqual([{ space: 'bank', folderId: 'qonto', state: 'found', path: 'Finance/Qonto' }]);
    expect(saved.graph.nodes[1]).toMatchObject({ condition: { field: 'in-folder', space: 'bank', folderId: 'qonto', below: true } });
  });

  it('refuses a folder that is gone and one the caller can’t see in the same words, naming neither', async () => {
    const a = app({ bank });
    const said = async (id: string) => { const res = await put(a, looking(id)); return [res.status, await res.text()]; };
    const gone = await said('gone');
    expect(gone).toEqual([400, 'A check looks for a folder that isn’t in \'bank\', or that you can’t see. Choose another folder.']);
    expect(await said('private')).toEqual(gone);
    expect((await put(a, looking('slow'))).status).toBe(503);
    expect(a.store.save).not.toHaveBeenCalled();
  });

  it('refuses a folder of a space the flow doesn’t watch, and the top folder', async () => {
    const a = app({ bank });
    const other = await put(a, looking('bancos', 'a3docs'));
    expect([other.status, await other.text()]).toEqual([400, expect.stringContaining('a space the flow doesn’t watch')]);
    const top = await put(a, looking('root'));
    expect([top.status, await top.text()]).toEqual([400, expect.stringContaining('below the top level')]);
  });

  it('can still be switched off once its folder is gone, but not pointed at another that is', async () => {
    const a = app({ bank, flows: [mine('gone')] });
    const off = await put(a, looking('gone'), { id: 'mine', enabled: false });
    expect(off.status).toBe(200);
    expect(((await off.json()) as FlowView).folders).toEqual([{ space: 'bank', folderId: 'gone', state: 'missing' }]);
    expect((await put(a, looking('gone-too'), { id: 'mine' })).status).toBe(400);
  });

  it('says in the list which folders are gone, without saying more of one that can’t be seen', async () => {
    const a = app({ bank, flows: [
      mine('qonto'), { ...mine('gone'), flow: { ...mine('gone').flow, id: 'b' } }, { ...mine('private'), flow: { ...mine('private').flow, id: 'c' } },
      { ...mine('slow'), flow: { ...mine('slow').flow, id: 'd' } }, stored('old', { watch: ['s-bank'], write: [] }),
    ] });
    const res = await a.call('GET', '/api/flows');
    const text = await res.text();
    expect((JSON.parse(text) as FlowList).flows.map((f) => f.folders.map((x) => x.state))).toEqual([['found'], ['missing'], ['missing'], ['unknown'], []]);
    expect(text).not.toContain('Secret plans');
  });

  it('previews against the folders a document is in now, and matches none when the folder is gone', async () => {
    const file = (fileId: string, folderIds: string[]) => ({
      fileId, name: `${fileId}.pdf`, folderId: folderIds[0] ?? 'root', folderPath: 'Anywhere', folderIds, state: 'live', versionId: 'v', labels: [], category: null, copiedByFlow: false,
    });
    const a = app({ bank: { ...bank, 'drive/flow-candidates': { files: [file('in', ['y2026', 'qonto', 'finance']), file('out', ['other']), file('top', [])], next: null } } });
    const preview = async (id: string) => await (await a.call('POST', '/api/flows/preview', { graph: looking(id) })).json() as FlowPreview;
    const here = await preview('qonto');
    expect(here.matches.map((m) => m.fileId)).toEqual(['in']);
    expect(here.folders).toEqual([{ space: 'bank', folderId: 'qonto', state: 'found', path: 'Finance/Qonto' }]);
    expect(await preview('gone')).toMatchObject({ matched: 0, reach: { t: 3, in: 3 }, folders: [{ state: 'missing' }] });
  });
});

describe('deleting and running', () => {
  it('deletes a visible flow and its history in the spaces it watched', async () => {
    const a = app({ flows: [stored('mine', { watch: ['s-bank'], write: ['s-a3'] })], bank: { 'drive/delete-flow': { ok: true } } });
    expect((await a.call('DELETE', '/api/flows/theirs')).status).toBe(404);
    expect((await a.call('DELETE', '/api/flows/mine')).status).toBe(200);
    expect(a.store.delete).toHaveBeenCalledWith('mine');
    expect(a.bankInvoke).toHaveBeenCalledWith('drive/delete-flow', { id: 'mine' });
  });

  it('runs a flow over what is already in each space it watches', async () => {
    const a = app({ flows: [stored('mine', { watch: ['s-bank', 's-a3'], write: [] }), stored('off', { watch: ['s-bank'], write: [] }, { enabled: false })] });
    expect((await a.call('POST', '/api/flows/mine/run')).status).toBe(202);
    expect(a.start).toHaveBeenCalledWith('s-bank', 'flow-backfill', 'mine', expect.objectContaining({ scopeId: 's-bank', flowId: 'mine' }));
    expect(a.start).toHaveBeenCalledWith('s-a3', 'flow-backfill', 'mine', expect.objectContaining({ scopeId: 's-a3' }));
    expect((await a.call('POST', '/api/flows/off/run')).status).toBe(409);
  });
});

describe('deliveries', () => {
  const key = { space: 'bank', flowId: 'mine', fileId: 'file', versionId: 'v1' };
  const flows = [stored('mine', { watch: ['s-bank'], write: ['s-a3'] })];

  it('lists what the caller’s flows did, with the space and the flow’s name', async () => {
    const a = app({ flows, bank: { 'drive/flow-deliveries': { deliveries: [
      { flowId: 'mine', fileId: 'f', versionId: 'v', fileName: 'a.pdf', state: 'proposed', detail: {}, attempts: 0, createdAt: 'c', updatedAt: '2' },
      { flowId: 'hidden', fileId: 'g', versionId: 'v', fileName: 'b.pdf', state: 'proposed', detail: {}, attempts: 0, createdAt: 'c', updatedAt: '3' },
    ] } } });
    const body = await (await a.call('GET', '/api/flow-deliveries?state=proposed')).json() as { deliveries: DeliveryView[] };
    expect(body.deliveries).toEqual([expect.objectContaining({ flowId: 'mine', space: 'bank', flowName: 'mine' })]);
    expect(a.bankInvoke).toHaveBeenCalledWith('drive/flow-deliveries', { state: 'proposed', limit: 50 });
  });

  it('starts the run in the document’s space on approval, and nothing on dismissal', async () => {
    const a = app({ flows, bank: { 'drive/record-flow-delivery': { changed: true, delivery: { state: 'approved' }, previous: 'proposed' } } });
    expect((await a.call('POST', '/api/flow-deliveries/decide', { ...key, decision: 'approve' })).status).toBe(200);
    expect(a.bankInvoke).toHaveBeenCalledWith('drive/record-flow-delivery', expect.objectContaining({ state: 'approved', expect: ['proposed'] }));
    expect(a.start).toHaveBeenCalledWith('s-bank', 'flow-run', 'mine:file:v1', expect.objectContaining({ approved: true, scopeId: 's-bank' }));
    const b = app({ flows, bank: { 'drive/record-flow-delivery': { changed: true, delivery: { state: 'dismissed' }, previous: 'proposed' } } });
    await b.call('POST', '/api/flow-deliveries/decide', { ...key, decision: 'dismiss' });
    expect(b.start).not.toHaveBeenCalled();
    // A space the flow does not watch has no deliveries of it.
    expect((await a.call('POST', '/api/flow-deliveries/decide', { ...key, space: 'a3docs', decision: 'approve' })).status).toBe(404);
  });

  it('retries past the wait only what a person had approved', async () => {
    const approved = app({ flows, bank: {
      'drive/flow-deliveries': { deliveries: [{ ...key, state: 'failed', detail: { approved: true } }] },
      'drive/record-flow-delivery': { changed: true, delivery: { state: 'approved' }, previous: 'failed' },
    } });
    expect((await approved.call('POST', '/api/flow-deliveries/decide', { ...key, decision: 'retry' })).status).toBe(200);
    expect(approved.start).toHaveBeenCalledWith('s-bank', 'flow-run', 'mine:file:v1', expect.objectContaining({ approved: true }));
    // From before graphs: `matched` meant the same.
    const legacy = app({ flows, bank: {
      'drive/flow-deliveries': { deliveries: [{ ...key, state: 'failed', detail: { matched: true } }] },
      'drive/record-flow-delivery': { changed: true, delivery: { state: 'approved' }, previous: 'failed' },
    } });
    await legacy.call('POST', '/api/flow-deliveries/decide', { ...key, decision: 'retry' });
    expect(legacy.start).toHaveBeenCalledWith('s-bank', 'flow-run', 'mine:file:v1', expect.objectContaining({ approved: true }));
    const unasked = app({ flows, bank: { 'drive/flow-deliveries': { deliveries: [{ ...key, state: 'failed', detail: { error: "Couldn't ask the model", approved: false } }] } } });
    expect((await unasked.call('POST', '/api/flow-deliveries/decide', { ...key, decision: 'retry' })).status).toBe(200);
    expect(unasked.bankInvoke).not.toHaveBeenCalledWith('drive/record-flow-delivery', expect.anything());
    expect(unasked.start).toHaveBeenCalledWith('s-bank', 'flow-run', 'mine:file:v1', expect.objectContaining({ approved: false }));
    const done = app({ flows, bank: { 'drive/flow-deliveries': { deliveries: [{ ...key, state: 'done', detail: {} }] } } });
    expect((await done.call('POST', '/api/flow-deliveries/decide', { ...key, decision: 'retry' })).status).toBe(409);
  });

  it('says where a proposal is and where it would go, as the run will go on after approval', async () => {
    const byMonth = graph({
      nodes: [
        { id: 't', type: 'trigger', on: 'arrived', spaces: ['bank'] },
        { id: 'month', type: 'check', condition: { field: 'folder', op: 'matches', path: 'Invoices/{year}/{month}' } },
        { id: 'early', type: 'copy', space: 'a3docs', folderId: 'bancos', alsoIn: [], subfolder: 'Early/{year}' },
        { id: 'ask', type: 'check', condition: { field: 'ask', question: 'Is it an invoice?' } },
        { id: 'w', type: 'approval' },
        { id: 'copy', type: 'copy', space: 'a3docs', folderId: 'bancos', alsoIn: [], subfolder: '{year}/{month}' },
      ],
      edges: [
        { from: 't', to: 'month', branch: 'next' }, { from: 'month', to: 'early', branch: 'yes' },
        { from: 'early', to: 'ask', branch: 'next' }, { from: 'ask', to: 'w', branch: 'yes' }, { from: 'w', to: 'copy', branch: 'next' },
      ],
    });
    const proposal = (fileId: string, versionId = 'v', detail: Record<string, unknown> = {}) =>
      ({ flowId: 'mine', fileId, versionId, fileName: `${fileId}.pdf`, state: 'proposed', detail, attempts: 0, createdAt: 'c', updatedAt: fileId });
    const a = app({ flows: [stored('mine', { watch: ['s-bank'], write: ['s-a3'] }, { graph: byMonth })], bank: {
      'drive/flow-deliveries': { deliveries: [
        // Waiting after the model said yes and the early copy was made.
        proposal('f1', 'v', { answers: { ask: true }, done: { early: { fileId: 'x' } } }),
        // Unasked: the walk stops at the model's question, so nothing after it is listed.
        proposal('f2'),
        // A newer version came since: where that one would go is not this one's destination.
        proposal('f3', 'old', { answers: { ask: true } }),
        proposal('gone'),
      ] },
      'drive/file-facts': (input?: Record<string, unknown>) => {
        if (input?.fileId === 'gone') throw new Error('not_found');
        return { fileId: input?.fileId, name: 'x.pdf', folderId: 'x', folderPath: 'Invoices/2026/09', state: 'live', versionId: 'v', labels: [], category: null, copiedByFlow: false };
      },
    } });
    const body = await (await a.call('GET', '/api/flow-deliveries?state=proposed&limit=200')).json() as { deliveries: DeliveryView[] };
    expect(Object.fromEntries(body.deliveries.map((d) => [d.fileId, [d.folderPath, d.filedIn]]))).toEqual({
      f1: ['Invoices/2026/09', ['Gestoría › Bancos/2026/09']],
      f2: ['Invoices/2026/09', ['Gestoría › Bancos/Early/2026']],
      f3: ['Invoices/2026/09', undefined],
      gone: [undefined, undefined],
    });
  });

  it('puts an approval back when its run cannot be started', async () => {
    const a = app({ flows, start: async () => { throw new Error('no runner'); }, bank: { 'drive/record-flow-delivery': { changed: true, delivery: { state: 'approved' }, previous: 'proposed' } } });
    expect((await a.call('POST', '/api/flow-deliveries/decide', { ...key, decision: 'approve' })).status).toBe(500);
    expect(a.bankInvoke).toHaveBeenLastCalledWith('drive/record-flow-delivery', expect.objectContaining({ state: 'proposed', expect: ['approved'] }));
  });
});

describe('deciding several at once', () => {
  const flows = [stored('mine', { watch: ['s-bank'], write: ['s-a3'] }), stored('theirs', { watch: ['s-bank', 's-shared'], write: [] })];
  const item = (fileId: string, decision: 'approve' | 'dismiss' | 'retry' = 'approve', over: Record<string, string> = {}) =>
    ({ space: 'bank', flowId: 'mine', fileId, versionId: 'v1', decision, ...over });

  /** A space that keeps each delivery's state and moves it only from the state a decision expects, as the scope does. */
  function bank(states: Record<string, string>, refuse: string[] = []) {
    return {
      'drive/record-flow-delivery': (input?: Record<string, unknown>) => {
        const { fileId, state, expect: from } = input as { fileId: string; state: string; expect: string[] };
        if (refuse.includes(fileId)) throw substratError('forbidden', 'You cannot change deliveries here.');
        const previous = states[fileId] ?? 'none';
        if (!from.includes(previous)) return { changed: false, delivery: null, previous };
        states[fileId] = state;
        return { changed: true, delivery: { flowId: 'mine', fileId, versionId: 'v1', state }, previous };
      },
    };
  }
  const decideMany = async (a: ReturnType<typeof app>, items: unknown[]) => {
    const res = await a.call('POST', '/api/flow-deliveries/decide', { items });
    expect(res.status).toBe(200);
    return (await res.json() as DecisionResults).results;
  };

  it('approves each, starts its run, and drives the space once', async () => {
    const states: Record<string, string> = { a: 'proposed', b: 'proposed', c: 'proposed' };
    const a = app({ flows, drive: true, bank: bank(states) });
    const results = await decideMany(a, ['a', 'b', 'c'].map((f) => item(f)));
    expect(results).toEqual(['a', 'b', 'c'].map((fileId) => ({ space: 'bank', flowId: 'mine', fileId, versionId: 'v1', ok: true, state: 'approved' })));
    expect(states).toEqual({ a: 'approved', b: 'approved', c: 'approved' });
    expect(a.start).toHaveBeenCalledTimes(3);
    expect(a.start).toHaveBeenCalledWith('s-bank', 'flow-run', 'mine:a:v1', expect.objectContaining({ approved: true }), { drive: false });
    expect(a.drive).toHaveBeenCalledTimes(1);
    expect(a.drive).toHaveBeenCalledWith('s-bank', 3);
  });

  it('rejects each without starting anything', async () => {
    const states: Record<string, string> = { a: 'proposed', b: 'proposed' };
    const a = app({ flows, drive: true, bank: bank(states) });
    const results = await decideMany(a, [item('a', 'dismiss'), item('b', 'dismiss')]);
    expect(results.map((r) => r.ok && r.state)).toEqual(['dismissed', 'dismissed']);
    expect(states).toEqual({ a: 'dismissed', b: 'dismissed' });
    expect(a.start).not.toHaveBeenCalled();
    expect(a.drive).not.toHaveBeenCalled();
  });

  it('keeps what succeeded when others fail, and says which failed and why', async () => {
    const states: Record<string, string> = { ok: 'proposed', decided: 'dismissed', refused: 'proposed', broken: 'proposed' };
    const a = app({
      flows, drive: true, bank: bank(states, ['refused']),
      start: async (_scope, _job, instance) => { if (instance === 'mine:broken:v1') throw new Error('no runner'); },
    });
    const results = await decideMany(a, [item('ok'), item('decided'), item('missing'), item('refused'), item('broken'), item('x', 'approve', { flowId: 'nope' })]);
    expect(results).toEqual([
      expect.objectContaining({ fileId: 'ok', ok: true, state: 'approved' }),
      expect.objectContaining({ fileId: 'decided', ok: false, status: 409, error: 'Someone already decided this one.' }),
      expect.objectContaining({ fileId: 'missing', ok: false, status: 409, error: 'There is no such delivery.' }),
      expect.objectContaining({ fileId: 'refused', ok: false, status: 403, error: 'You cannot change deliveries here.' }),
      expect.objectContaining({ fileId: 'broken', ok: false, error: 'no runner' }),
      expect.objectContaining({ fileId: 'x', flowId: 'nope', ok: false, status: 404, error: 'Flow not found.' }),
    ]);
    // The one approved stays approved; the one whose run could not start is put back to wait.
    expect(states).toMatchObject({ ok: 'approved', decided: 'dismissed', refused: 'proposed', broken: 'proposed' });
    // Driven for the one run that started.
    expect(a.drive).toHaveBeenCalledWith('s-bank', 1);
  });

  it('approves a delivery once, however many times it is asked', async () => {
    const states: Record<string, string> = { a: 'proposed' };
    const a = app({ flows, drive: true, bank: bank(states) });
    // Twice in one batch (a double click), then again from another tab.
    const first = await decideMany(a, [item('a'), item('a')]);
    expect(first.filter((r) => r.ok)).toHaveLength(1);
    expect(first.find((r) => !r.ok)).toMatchObject({ status: 409, error: 'Someone already decided this one.' });
    const again = await decideMany(a, [item('a')]);
    expect(again).toEqual([expect.objectContaining({ ok: false, status: 409 })]);
    const single = await a.call('POST', '/api/flow-deliveries/decide', item('a', 'dismiss'));
    expect(single.status).toBe(409);
    expect(a.start).toHaveBeenCalledTimes(1);
    expect(states.a).toBe('approved');
  });

  it('refuses deliveries of a flow over a space the caller does not own, and touches nothing there', async () => {
    const states: Record<string, string> = { a: 'proposed' };
    const a = app({ flows, drive: true, bank: bank(states) });
    const results = await decideMany(a, [item('a', 'approve', { flowId: 'theirs' }), item('a', 'approve', { space: 'shared' })]);
    expect(results).toEqual([
      expect.objectContaining({ ok: false, status: 404, error: 'Flow not found.' }),
      expect.objectContaining({ ok: false, status: 404, error: 'There is no such delivery.' }),
    ]);
    expect(states.a).toBe('proposed');
    expect(a.bankInvoke).not.toHaveBeenCalled();
    expect(a.start).not.toHaveBeenCalled();
  });

  it('takes a batch only of a size it can finish', async () => {
    const a = app({ flows });
    expect((await a.call('POST', '/api/flow-deliveries/decide', { items: [] })).status).toBe(400);
    const tooMany = Array.from({ length: DECIDE_BATCH_LIMIT + 1 }, (_, i) => item(`f${i}`));
    expect((await a.call('POST', '/api/flow-deliveries/decide', { items: tooMany })).status).toBe(400);
    expect((await a.call('POST', '/api/flow-deliveries/decide', { items: [{ ...item('a'), decision: 'maybe' }] })).status).toBe(400);
  });

  it('drives each run on its own when the host cannot drive a space once for the batch', async () => {
    const states: Record<string, string> = { a: 'proposed', b: 'proposed' };
    const a = app({ flows, bank: bank(states) });
    await decideMany(a, [item('a'), item('b')]);
    expect(a.start).toHaveBeenCalledWith('s-bank', 'flow-run', 'mine:a:v1', expect.objectContaining({ approved: true }));
    expect(a.start.mock.calls.every((call) => call.length === 4)).toBe(true);
  });
});

describe('previewing a flow', () => {
  const facts = (fileId: string, name: string, over: Record<string, unknown> = {}) => ({
    fileId, name, folderId: 'x', folderPath: '', state: 'live', versionId: `${fileId}-v1`, blobRef: null, mime: null, size: null,
    versionCreatedAt: null, labels: [], category: null, copiedByFlow: false, ...over,
  });
  const files = [facts('a', 'Statement 1.pdf'), facts('b', 'Invoice.pdf'), facts('c', 'notes.txt'), facts('d', 'Statement 2.pdf', { copiedByFlow: true })];
  const branching = graph({
    nodes: [
      { id: 't', type: 'trigger', on: 'arrived', spaces: ['bank'] },
      { id: 'pdf', type: 'check', condition: { field: 'extension', values: ['pdf'] } },
      { id: 'statement', type: 'check', condition: { field: 'ask', question: 'Is it a bank statement?' } },
      { id: 'copy', type: 'copy', space: 'a3docs', folderId: 'bancos', alsoIn: [] },
      { id: 'label', type: 'label', value: 'check me' },
    ],
    edges: [
      { from: 't', to: 'pdf', branch: 'next' },
      { from: 'pdf', to: 'statement', branch: 'yes' },
      { from: 'statement', to: 'copy', branch: 'yes' },
      { from: 'statement', to: 'label', branch: 'no' },
    ],
  });

  it('counts the documents reaching each step, marks what hinges on the model, and leaves out copies', async () => {
    const a = app({ bank: { 'drive/flow-candidates': { files, next: null } } });
    const res = await a.call('POST', '/api/flows/preview', { graph: branching });
    expect(res.status).toBe(200);
    const body = await res.json() as FlowPreview;
    expect(body).toMatchObject({ matched: 2, uncertain: 2, scanned: 4, truncated: false });
    expect(body.reach).toEqual({ t: 3, pdf: 3, statement: 2 });
    expect(body.maybe).toEqual({ copy: 2, label: 2 });
    expect(body.matches).toMatchObject([{ space: 'bank', fileId: 'a', needsAnswer: true, handled: false }, { fileId: 'b' }]);
  });

  it('marks what a saved flow already handled', async () => {
    const a = app({ bank: {
      'drive/flow-candidates': { files: files.slice(0, 1), next: null },
      'drive/flow-deliveries': (input?: Record<string, unknown>) => ({ deliveries: input?.fileId === 'a' ? [{ flowId: 'f1', fileId: 'a', versionId: 'a-v1', state: 'done' }] : [] }),
    } });
    const body = await (await a.call('POST', '/api/flows/preview', { id: 'f1', graph: graph() })).json() as FlowPreview;
    expect(body.matches).toMatchObject([{ fileId: 'a', handled: true, needsAnswer: false }]);
  });

  it('says where its copies file a document by its own year and month, and when it cannot tell', async () => {
    const byMonth = graph({
      nodes: [
        { id: 't', type: 'trigger', on: 'arrived', spaces: ['bank'] },
        { id: 'month', type: 'check', condition: { field: 'folder', op: 'matches', path: 'Client invoices/{year}/{month}' } },
        { id: 'copy', type: 'copy', space: 'a3docs', folderId: 'bancos', alsoIn: [], subfolder: '{year}/{month}', alsoInPaths: ['Facturas/{year}'] },
        { id: 'gone', type: 'copy', space: 'a3docs', folderId: 'deleted', alsoIn: [], subfolder: '{year}', alsoInPaths: ['Ventas/{year}'] },
      ],
      edges: [
        { from: 't', to: 'month', branch: 'next' },
        { from: 'month', to: 'copy', branch: 'yes' },
        { from: 'copy', to: 'gone', branch: 'next' },
      ],
    });
    const a = app({ bank: { 'drive/flow-candidates': { files: [facts('a', 'F-12.pdf', { folderPath: 'Client invoices/2026/09' })], next: null } } });
    const body = await (await a.call('POST', '/api/flows/preview', { graph: byMonth })).json() as FlowPreview;
    expect(body.matches[0]!.filedIn).toEqual([
      'Gestoría › Bancos/2026/09',
      'Gestoría › Facturas/2026',
      // Its folder is gone: no path below it is shown as if it were at the top. Categories by path still are.
      "Gestoría › can't tell: the folder it copies to isn't there",
      'Gestoría › Ventas/2026',
    ]);
  });

  it('refuses a graph that cannot run, and spaces the caller does not own', async () => {
    const a = app({ bank: { 'drive/flow-candidates': { files, next: null } } });
    expect((await a.call('POST', '/api/flows/preview', { graph: graph({ edges: [] }) })).status).toBe(400);
    const shared = graph({ nodes: [{ id: 't', type: 'trigger', on: 'arrived', spaces: ['shared'] }, graph().nodes[1]!] });
    expect((await a.call('POST', '/api/flows/preview', { graph: shared })).status).toBe(403);
  });
});
