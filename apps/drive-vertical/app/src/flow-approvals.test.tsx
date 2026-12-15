import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FlowsDialog } from './flows-dialog';
import { FlowApprovals } from './flow-approvals';
import type { DecisionResult, DeliveryView, FlowView } from './api';
import { columnHeader, fileRow, fileRows, rowCheckbox, rowText, toggleRow } from './test-table';

const navigation = vi.hoisted(() => ({ openSpaceFile: vi.fn((_slug: string, _fileId: string) => true) }));
vi.mock('./space-navigation', async (original) => ({ ...(await original<typeof import('./space-navigation')>()), openSpaceFile: navigation.openSpaceFile }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); navigation.openSpaceFile.mockClear(); });

const flow: FlowView = {
  id: 'f1', name: 'Invoices to a3doc', enabled: true, author: 'p', createdAt: '', updatedAt: '', failures: 0, pausedReason: null,
  graph: { nodes: [{ id: 't', type: 'trigger', on: 'arrived', spaces: ['qonto'] }, { id: 'w', type: 'approval' }], edges: [{ from: 't', to: 'w', branch: 'next' }], versions: 'first' },
  spaces: [{ slug: 'qonto', name: 'Qonto', watch: true, write: false }, { slug: 'a3', name: 'a3doc', watch: false, write: true }],
};
const proposal = (fileId: string, over: Partial<DeliveryView> = {}): DeliveryView => ({
  space: 'qonto', flowId: 'f1', flowName: 'Invoices to a3doc', fileId, versionId: 'v1', fileName: `${fileId}.pdf`,
  state: 'proposed', detail: {}, attempts: 0, createdAt: '2026-09-01T10:00:00.000Z', updatedAt: '2026-09-01T10:00:00.000Z',
  folderPath: 'Invoices/2026/09', filedIn: ['a3doc › Facturas/2026/09'], ...over,
});

type Item = { space: string; flowId: string; fileId: string; versionId: string; decision: string };

/**
 * The flow routes, keeping each delivery's state: a decision moves it only from 'proposed', as the
 * route's guard does. `refuse` names documents the space will not let the caller decide.
 */
function server(proposals: DeliveryView[], refuse: Record<string, string> = {}, hold?: (request: number) => Promise<void>, { across }: {
  /** How many a read across all flows answers at most, as the route can when it caps a space before dropping flows the caller can't see. */
  across?: number;
} = {}) {
  const states = new Map(proposals.map((p) => [p.fileId, p.state as string]));
  const decided: { items?: Item[]; single?: Item }[] = [];
  const decideOne = (item: Item): DecisionResult => {
    const key = { space: item.space, flowId: item.flowId, fileId: item.fileId, versionId: item.versionId };
    const refused = refuse[item.fileId];
    if (refused) return { ...key, ok: false, status: 403, error: refused };
    if (states.get(item.fileId) !== 'proposed') return { ...key, ok: false, status: 409, error: 'Someone already decided this one.' };
    const state = item.decision === 'approve' ? 'approved' as const : 'dismissed' as const;
    states.set(item.fileId, state);
    return { ...key, ok: true, state };
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const at = new URL(url, 'http://x');
    const method = init?.method ?? 'GET';
    if (at.pathname.endsWith('/flows') && method === 'GET') return Response.json({ flows: [flow], spaces: [{ slug: 'qonto', name: 'Qonto' }, { slug: 'a3', name: 'a3doc' }] });
    if (at.pathname.endsWith('/flow-deliveries')) {
      const now = proposals.map((p) => ({ ...p, state: states.get(p.fileId) as DeliveryView['state'] }));
      const flowId = at.searchParams.get('flowId');
      const listed = (at.searchParams.get('state') === 'proposed' ? now.filter((p) => p.state === 'proposed') : now).filter((p) => !flowId || p.flowId === flowId);
      // As the route does: the latest `limit`, no more.
      const limit = Math.min(Number(at.searchParams.get('limit') ?? 50), flowId || across === undefined ? Infinity : across);
      return Response.json({ deliveries: listed.slice(0, limit) });
    }
    if (at.pathname.endsWith('/flow-deliveries/decide')) {
      const body = JSON.parse(String(init!.body)) as { items?: Item[] } & Item;
      if (body.items) {
        decided.push({ items: body.items });
        await hold?.(decided.length);
        return Response.json({ results: body.items.map(decideOne) });
      }
      decided.push({ single: body });
      await hold?.(decided.length);
      const result = decideOne(body);
      return result.ok ? Response.json({ ...body, state: result.state }) : Response.json({ detail: result.error }, { status: result.status });
    }
    return Response.json({});
  }));
  return { states, decided };
}

/** The table shows `n` rows, each with its cells drawn. */
const shows = (n: number) => waitFor(() => {
  expect(fileRows()).toHaveLength(n);
  expect(fileRows().every((row) => rowText(row).includes('.pdf'))).toBe(true);
});
const rowNames = () => fileRows().map((row) => rowText(row).split('.pdf')[0]!.trim());


/** The list header's main decision button ("Approve all (3)", "Approve selected (2)"). */
const headerButton = () => within(screen.getByRole('group', { name: 'Decide waiting documents' })).getAllByRole('button')[0]!;
/** Pick an entry of the header's "More decisions" menu. */
async function fromMenu(name: string) {
  fireEvent.keyDown(screen.getByRole('button', { name: 'More decisions' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name }));
}
/** The confirmation, and its yes. */
const confirmation = (name: RegExp | string) => screen.findByRole('alertdialog', { name });
const phone = () => vi.stubGlobal('matchMedia', (query: string) => ({
  matches: query === '(max-width: 767px)', media: query, addEventListener: () => {}, removeEventListener: () => {},
}));

describe('documents waiting for approval, in the file table', () => {
  it('says where each comes from, the flow, where it would go and when it arrived, and sorts', async () => {
    server([proposal('b-invoice'), proposal('a-invoice', { space: 'a3', folderPath: '', filedIn: undefined, createdAt: '2026-09-02T10:00:00.000Z' })]);
    render(<FlowsDialog open onOpenChange={() => {}} />);
    await shows(2);
    const row = rowText(fileRow('b-invoice.pdf'));
    expect(row).toContain('Qonto › Invoices/2026/09');
    expect(row).toContain('Invoices to a3doc');
    expect(row).toContain('a3doc › Facturas/2026/09');
    expect(row).toMatch(/2026/);
    // A document at the top of its space, whose destination can't be worked out.
    expect(rowText(fileRow('a-invoice.pdf'))).toContain('a3doc › Top level');
    expect(screen.getByText('Waiting for you · 2')).toBeTruthy();

    expect(rowNames()).toEqual(['b-invoice', 'a-invoice']);
    fireEvent.click(columnHeader('Name'));
    await waitFor(() => expect(rowNames()).toEqual(['a-invoice', 'b-invoice']));
    fireEvent.click(columnHeader('Name'));
    await waitFor(() => expect(rowNames()).toEqual(['b-invoice', 'a-invoice']));
  });

  it('approves all three waiting from the header, after saying which flows and where they go', async () => {
    const { decided, states } = server([
      proposal('one'), proposal('two'),
      proposal('three', { flowId: 'f2', flowName: 'Receipts to Gestoria', filedIn: ['Gestoria › Tickets'] }),
    ]);
    render(<FlowsDialog open onOpenChange={() => {}} />);
    await shows(3);
    expect(headerButton().textContent).toContain('Approve all (3)');
    fireEvent.click(headerButton());
    const ask = await confirmation('Approve all 3 waiting documents?');
    // Nothing is decided before the yes.
    expect(decided).toHaveLength(0);
    const flows = within(within(ask).getByRole('list', { name: 'Flows it covers' })).getAllByRole('listitem').map((li) => li.textContent);
    expect(flows).toEqual([
      'Invoices to a3doc · 2 documentsGoes to a3doc › Facturas/2026/09',
      'Receipts to Gestoria · 1 documentGoes to Gestoria › Tickets',
    ]);
    fireEvent.click(within(ask).getByRole('button', { name: 'Approve 3' }));
    await screen.findByText('Approved 3 of 3. They run in a moment.');
    // One request for the three, each an approval.
    expect(decided.map((d) => d.items!.map((i) => `${i.fileId}:${i.decision}`))).toEqual([['one:approve', 'two:approve', 'three:approve']]);
    expect([...states.values()]).toEqual(['approved', 'approved', 'approved']);
    await shows(0);
  });

  it('cancelling the confirmation decides nothing', async () => {
    const { decided } = server([proposal('one'), proposal('two')]);
    render(<FlowsDialog open onOpenChange={() => {}} />);
    await shows(2);
    await fromMenu('Dismiss all (2)');
    const ask = await confirmation('Dismiss all 2 waiting documents?');
    expect(ask.textContent).toContain('They won’t go on through their flows');
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(decided).toHaveLength(0);
    expect(fileRows()).toHaveLength(2);
  });

  it('approves in batches, showing how far it got', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const many = ['a', 'b', 'c', 'd', 'e'].map((f) => proposal(f));
    // The second request waits, so the progress shows what the first did.
    const { decided, states } = server(many, {}, (request) => (request === 2 ? held : Promise.resolve()));
    const onDecided = vi.fn();
    render(<FlowApprovals chunk={2} spaceName={(slug) => (slug === 'qonto' ? 'Qonto' : slug)} include={null} refresh="" onDecided={onDecided} onOpen={() => {}} />);
    await shows(5);
    fireEvent.click(headerButton());
    fireEvent.click(within(await confirmation(/Approve all 5/)).getByRole('button', { name: 'Approve 5' }));
    await screen.findByText('Approving 2 of 5…');
    expect(screen.getByRole('progressbar', { name: 'Approving documents' })).toHaveProperty('value', 2);
    // While it runs, nothing else can be decided.
    expect((headerButton() as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Approve e.pdf' }) as HTMLButtonElement).disabled).toBe(true);
    release();
    await screen.findByText('Approved 5 of 5. They run in a moment.');
    expect(decided.map((d) => d.items!.map((i) => i.fileId))).toEqual([['a', 'b'], ['c', 'd'], ['e']]);
    expect([...states.values()]).toEqual(Array(5).fill('approved'));
    await shows(0);
    expect(onDecided).toHaveBeenCalled();
  });

  it('“all” means all waiting, past what one look lists', async () => {
    const many = ['a', 'b', 'c', 'd', 'e'].map((f) => proposal(f));
    const { decided, states } = server(many, { b: 'You cannot change deliveries here.' });
    render(<FlowApprovals limit={2} spaceName={(slug) => slug} include={null} refresh="" onDecided={() => {}} onOpen={() => {}} />);
    await shows(2);
    // Only two listed, and the header says there are more.
    expect(screen.getByText('Waiting for you · 2+')).toBeTruthy();
    expect(headerButton().textContent).toContain('Approve all (2+)');
    fireEvent.click(headerButton());
    const ask = await confirmation('Approve all 2+ waiting documents?');
    expect(ask.textContent).toContain('More than 2 are waiting. After these, the rest are read 2 at a time and approved too, until none are left.');
    fireEvent.click(within(ask).getByRole('button', { name: 'Approve 2+' }));
    await screen.findByText('Approved 4 of 5. They run in a moment.');
    // Every waiting document was decided, the refused one once only.
    expect(decided.flatMap((d) => d.items!.map((i) => i.fileId)).sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect([...states.entries()].filter(([, s]) => s === 'proposed').map(([f]) => f)).toEqual(['b']);
    expect(screen.getByRole('list', { name: 'Not decided' }).textContent).toBe('b.pdf — You cannot change deliveries here.');
    await waitFor(() => expect(rowNames()).toEqual(['b']));
  });

  it('dismisses all, keeping what worked and saying which failed and why', async () => {
    const { decided, states } = server([proposal('ok'), proposal('locked'), proposal('raced')], { locked: 'You cannot change deliveries here.' });
    render(<FlowsDialog open onOpenChange={() => {}} />);
    await shows(3);
    // Someone else decides one in another tab after it was listed here.
    states.set('raced', 'approved');
    await fromMenu('Dismiss all (3)');
    fireEvent.click(within(await confirmation('Dismiss all 3 waiting documents?')).getByRole('button', { name: 'Dismiss 3' }));
    await screen.findByText('Dismissed 1 of 3.');
    expect(decided).toHaveLength(1);
    expect(decided[0]!.items!.map((i) => i.decision)).toEqual(['dismiss', 'dismiss', 'dismiss']);
    const failed = screen.getByRole('list', { name: 'Not decided' });
    expect(within(failed).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'locked.pdf — You cannot change deliveries here.',
      'raced.pdf — Someone already decided this one.',
    ]);
    expect(screen.getByRole('alert').textContent).toContain('2 documents couldn’t be dismissed');
    expect(states.get('ok')).toBe('dismissed');
    // What was refused, and still waits, stays to be decided.
    await waitFor(() => expect(rowNames()).toEqual(['locked']));
  });

  it('with rows ticked, the header decides just those', async () => {
    const { decided, states } = server([proposal('one'), proposal('two'), proposal('three')]);
    render(<FlowsDialog open onOpenChange={() => {}} />);
    await shows(3);
    toggleRow(fileRow('one.pdf'));
    toggleRow(fileRow('three.pdf'));
    await waitFor(() => expect(headerButton().textContent).toContain('Approve selected (2)'));
    // The menu offers the selection's other decision, and all.
    fireEvent.keyDown(screen.getByRole('button', { name: 'More decisions' }), { key: 'Enter' });
    expect((await screen.findAllByRole('menuitem')).map((m) => m.textContent)).toEqual(['Dismiss selected (2)', 'Approve all (3)', 'Dismiss all (3)', 'Clear selection']);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    fireEvent.click(headerButton());
    fireEvent.click(within(await confirmation('Approve 2 documents?')).getByRole('button', { name: 'Approve 2' }));
    await screen.findByText('Approved 2 of 2. They run in a moment.');
    expect(decided.map((d) => d.items!.map((i) => i.fileId))).toEqual([['one', 'three']]);
    expect(states.get('two')).toBe('proposed');
    await waitFor(() => expect(rowNames()).toEqual(['two']));
    // Decided, the selection is gone: the header is back to all.
    expect(headerButton().textContent).toContain('Approve all (1)');
  });

  it('decides one document from its row, and only once however often it is clicked', async () => {
    const { decided } = server([proposal('one'), proposal('two')]);
    render(<FlowsDialog open onOpenChange={() => {}} />);
    await shows(2);
    const approve = screen.getByRole('button', { name: 'Approve one.pdf' });
    expect(approve.textContent).toBe('Approve');
    fireEvent.click(approve);
    fireEvent.click(approve);
    await screen.findByText('Approved. It runs in a moment.');
    await waitFor(() => expect(rowNames()).toEqual(['two']));
    expect(decided).toEqual([{ single: { space: 'qonto', flowId: 'f1', fileId: 'one', versionId: 'v1', decision: 'approve' } }]);
  });

  it('a row refused on its own says why', async () => {
    server([proposal('locked')], { locked: 'You cannot change deliveries here.' });
    render(<FlowsDialog open onOpenChange={() => {}} />);
    await shows(1);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss locked.pdf' }));
    await screen.findByText('Dismissed 0 of 1.');
    expect(screen.getByRole('list', { name: 'Not decided' }).textContent).toBe('locked.pdf — You cannot change deliveries here.');
  });

  it('opens a document of this space in its preview, and one elsewhere in its own space', async () => {
    server([proposal('here', { space: 'a3' }), proposal('there')]);
    const onOpenFile = vi.fn(() => true);
    const onOpenChange = vi.fn();
    render(<FlowsDialog open onOpenChange={onOpenChange} here="a3" onOpenFile={onOpenFile} />);
    await shows(2);
    fireEvent.doubleClick(screen.getByText('here.pdf'));
    await waitFor(() => expect(onOpenFile).toHaveBeenCalledWith('here'));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    fireEvent.doubleClick(screen.getByText('there.pdf'));
    await waitFor(() => expect(navigation.openSpaceFile).toHaveBeenCalledWith('qonto', 'there'));
    expect(onOpenFile).toHaveBeenCalledTimes(1);
  });

  it('keeps the table, and what it says of a running batch, on screen until the batch is through', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    server([proposal('one'), proposal('two')], { two: 'You cannot change deliveries here.' }, () => held);
    const onOpenChange = vi.fn();
    render(<FlowsDialog open onOpenChange={onOpenChange} />);
    await shows(2);
    fireEvent.click(headerButton());
    fireEvent.click(within(await confirmation(/Approve all 2/)).getByRole('button', { name: 'Approve 2' }));
    await screen.findByText('Approving 0 of 2…');
    // Nothing that would take the table away while it runs: no editor, no closing.
    const newFlow = screen.getByRole('button', { name: /New flow/ }) as HTMLButtonElement;
    expect(newFlow.disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Edit Invoices to a3doc' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(onOpenChange).not.toHaveBeenCalled();
    release();
    await screen.findByText('Approved 1 of 2. They run in a moment.');
    expect(screen.getByRole('list', { name: 'Not decided' }).textContent).toContain('two.pdf — You cannot change deliveries here.');
    await waitFor(() => expect(newFlow.disabled).toBe(false));
  });

  it('drops the proposals of a flow deleted here, even ones older than what flows did lately', async () => {
    let deleted = false;
    let proposedReads = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const at = new URL(url, 'http://x');
      const method = init?.method ?? 'GET';
      if (at.pathname.endsWith('/flows') && method === 'GET') return Response.json({ flows: deleted ? [] : [flow], spaces: [{ slug: 'qonto', name: 'Qonto' }] });
      if (at.pathname.endsWith('/flows/f1') && method === 'DELETE') { deleted = true; return Response.json({ ok: true }); }
      if (at.pathname.endsWith('/flow-deliveries')) {
        // The proposal is older than the latest deliveries the dialog polls, which say nothing of it.
        if (at.searchParams.get('state') !== 'proposed') return Response.json({ deliveries: [] });
        proposedReads++;
        return Response.json({ deliveries: deleted ? [] : [proposal('old')] });
      }
      return Response.json({});
    }));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<FlowsDialog open onOpenChange={() => {}} />);
    await shows(1);
    const before = proposedReads;
    fireEvent.click(screen.getByRole('button', { name: 'Delete Invoices to a3doc' }));
    await screen.findByText('Flow deleted.');
    await shows(0);
    expect(proposedReads).toBe(before + 1);
  });

  it('a filtered “all” reads on flow by flow, past a page of other spaces’ proposals', async () => {
    // Newest first: one Qonto proposal, then a page of another space's, then more of Qonto's.
    const other = (fileId: string) => proposal(fileId, { space: 'b', flowId: 'f2', flowName: 'Elsewhere', filedIn: undefined });
    const { decided, states } = server([proposal('q1'), other('b1'), other('b2'), other('b3'), proposal('q2'), proposal('q3')]);
    const include = { key: 'qonto', test: (d: DeliveryView) => d.space === 'qonto' };
    render(<FlowApprovals limit={2} include={include} flowIds={['f1']} spaceName={(slug) => slug} refresh="" onDecided={() => {}} onOpen={() => {}} />);
    await shows(1);
    fireEvent.click(headerButton());
    fireEvent.click(within(await confirmation('Approve all 1+ waiting documents?')).getByRole('button', { name: 'Approve 1+' }));
    await screen.findByText('Approved 3 of 3. They run in a moment.');
    expect(decided.flatMap((d) => d.items!.map((i) => i.fileId))).toEqual(['q1', 'q2', 'q3']);
    // The other space's proposals were never in it.
    expect(['b1', 'b2', 'b3'].map((f) => states.get(f))).toEqual(['proposed', 'proposed', 'proposed']);
  });

  it('a short look across all flows is not taken as the end of “all”', async () => {
    // The route answers one at a time across flows (its per-space cap), all of a flow when asked for one.
    const { decided } = server([proposal('a'), proposal('b'), proposal('c', { flowId: 'f2', flowName: 'Other' })], {}, undefined, { across: 1 });
    render(<FlowApprovals flowIds={['f1', 'f2']} include={null} spaceName={(slug) => slug} refresh="" onDecided={() => {}} onOpen={() => {}} />);
    await shows(1);
    // One listed and no sign of more: the question says one…
    fireEvent.click(headerButton());
    fireEvent.click(within(await confirmation('Approve all 1 waiting document?')).getByRole('button', { name: 'Approve 1' }));
    // …but "all" decides every one waiting.
    await screen.findByText('Approved 3 of 3. They run in a moment.');
    expect(decided.flatMap((d) => d.items!.map((i) => i.fileId))).toEqual(['a', 'b', 'c']);
  });

  it('without its flows, “all” reads across them until a look has nothing new', async () => {
    const { decided } = server([proposal('a'), proposal('b'), proposal('c', { flowId: 'f2', flowName: 'Other' })], {}, undefined, { across: 1 });
    render(<FlowApprovals include={null} spaceName={(slug) => slug} refresh="" onDecided={() => {}} onOpen={() => {}} />);
    await shows(1);
    fireEvent.click(headerButton());
    fireEvent.click(within(await confirmation('Approve all 1 waiting document?')).getByRole('button', { name: 'Approve 1' }));
    await screen.findByText('Approved 3 of 3. They run in a moment.');
    expect(decided.flatMap((d) => d.items!.map((i) => i.fileId))).toEqual(['a', 'b', 'c']);
  });

  it('a row still deciding holds the header back, so its late answer can’t overwrite a bulk result', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const { decided } = server([proposal('one'), proposal('two')], {}, (request) => (request === 1 ? held : Promise.resolve()));
    render(<FlowsDialog open onOpenChange={() => {}} />);
    await shows(2);
    fireEvent.click(screen.getByRole('button', { name: 'Approve one.pdf' }));
    await waitFor(() => expect((headerButton() as HTMLButtonElement).disabled).toBe(true));
    release();
    await screen.findByText('Approved. It runs in a moment.');
    await waitFor(() => expect((headerButton() as HTMLButtonElement).disabled).toBe(false));
    expect(decided).toHaveLength(1);
  });

  it('a changed filter takes back an open confirmation', async () => {
    const { decided } = server([proposal('one'), proposal('two', { space: 'a3' })]);
    const props = { spaceName: (slug: string) => slug, refresh: '', onDecided: () => {}, onOpen: () => {} };
    const { rerender } = render(<FlowApprovals {...props} include={null} />);
    await shows(2);
    fireEvent.click(headerButton());
    await confirmation('Approve all 2 waiting documents?');
    rerender(<FlowApprovals {...props} include={{ key: 'a3', test: (d) => d.space === 'a3' }} />);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(decided).toHaveLength(0);
  });

  it('on a phone: the header decides all, each row has its own icon buttons, and rows can still be ticked', async () => {
    phone();
    const { decided } = server([proposal('one'), proposal('two'), proposal('three')]);
    render(<FlowsDialog open onOpenChange={() => {}} />);
    await shows(3);
    expect(headerButton().textContent).toContain('Approve all (3)');
    // Icons, named for the document they decide.
    const approve = screen.getByRole('button', { name: 'Approve one.pdf' });
    expect(approve.textContent).toBe('');
    expect(approve.getAttribute('title')).toBe('Approve');
    expect(screen.getByRole('button', { name: 'Dismiss one.pdf' }).getAttribute('title')).toBe('Dismiss');
    // A tap on a button decides; it does not open the sheet a tap on the row opens.
    fireEvent.click(approve);
    await screen.findByText('Approved. It runs in a moment.');
    expect(screen.queryByRole('dialog', { name: /one\.pdf/ })).toBeNull();
    await shows(2);
    // Ticking works here too, and the header follows it.
    expect(rowCheckbox(fileRow('two.pdf'))).toBeTruthy();
    toggleRow(fileRow('two.pdf'));
    await waitFor(() => expect(headerButton().textContent).toContain('Approve selected (1)'));
    await fromMenu('Dismiss selected (1)');
    fireEvent.click(within(await confirmation('Dismiss 1 document?')).getByRole('button', { name: 'Dismiss 1' }));
    await screen.findByText('Dismissed.');
    expect(decided.at(-1)).toEqual({ items: [expect.objectContaining({ fileId: 'two', decision: 'dismiss' })] });
    await waitFor(() => expect(rowNames()).toEqual(['three']));
  });

  it('on a phone, a tap opens the document in a bottom sheet to decide', async () => {
    phone();
    const { decided } = server([proposal('phone')]);
    render(<FlowsDialog open onOpenChange={() => {}} />);
    await shows(1);
    fireEvent.click(screen.getByText('phone.pdf'));
    const sheet = await screen.findByRole('dialog', { name: /phone\.pdf/ });
    expect(sheet.textContent).toContain('Qonto › Invoices/2026/09');
    expect(sheet.textContent).toContain('a3doc › Facturas/2026/09');
    expect(within(sheet).getByRole('button', { name: 'Dismiss' })).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Approve' }));
    await screen.findByText('Approved. It runs in a moment.');
    expect(decided).toEqual([{ single: expect.objectContaining({ fileId: 'phone', decision: 'approve' }) }]);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /phone\.pdf/ })).toBeNull());
  });
});
