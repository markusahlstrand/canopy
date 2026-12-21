import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ProcessingRun } from '../../api';
import type { Change, Space } from '../data';
import { ActivityButton } from './button';
import { ago, merge, runEntry, sourceEntry, summarize } from './list';
import { ActivityPanel } from './panel';
import { clearLog, entries, forget, record } from './log';

beforeAll(() => {
  // jsdom has no modal dialogs.
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
});
afterEach(() => { cleanup(); clearLog(); });

const space = (changes: Change[] = [], slug = 'home') => ({ site: { slug, name: slug === 'home' ? 'Home' : 'Studio' }, changes }) as unknown as Space;
const run = (over: Partial<ProcessingRun>): ProcessingRun => ({
  id: 'r', kind: 'label', state: 'running', manual: false, file: { id: 'f', name: 'Roof estimate.pdf', folderId: 'root' },
  startedAt: new Date(Date.now() - 5 * 60_000).toISOString(), updatedAt: new Date().toISOString(), ...over,
}) as ProcessingRun;
const change = (over: Partial<Change> & Record<string, unknown>): Change => ({ key: 'k', id: 'c1', title: 'Buy tiles', ...over }) as Change;

describe('the activity list', () => {
  it('puts what is working first and the rest newest first, with writes told by the space', async () => {
    const home = space([change({ id: 'w', title: 'Book tickets' }), change({ id: 'x', title: 'Pay rent', error: 'Save failed' })]);
    record(home, change({ id: 'old', title: 'Water plants' }), 'done');
    await new Promise((r) => setTimeout(r, 5));
    record(home, change({ id: 'x', title: 'Pay rent', error: 'Save failed' }), 'failed');
    const runs = [runEntry(home, run({ id: 'a' })), runEntry(home, run({ id: 'b', state: 'done', outcome: 'extracted', endedAt: new Date(Date.now() - 3600_000).toISOString() }))];
    const list = merge({ spaces: [home], log: entries(), runs, source: [] });
    expect(list.map((e) => e.state)).toEqual(['working', 'working', 'failed', 'done', 'done']);
    expect(list.filter((e) => e.state === 'working').map((e) => e.title).sort()).toEqual(['Document AI · Roof estimate.pdf', 'Save “Book tickets”']);
    // The one that is not saved is a failure, with the space's words, and keeps the time it was told at.
    expect(list[2]).toMatchObject({ title: 'Save “Pay rent”', detail: 'Save failed' });
    expect(list[3]!.title).toBe('Save “Water plants”');
    expect(list[4]!.title).toBe('Document AI · Roof estimate.pdf');
  });
  it('names documents by what was asked of them, and a failed run by why', () => {
    const home = space();
    const asked = change({ id: 'd', title: 'x', op: 'rename', name: 'Lease.pdf', error: 'Name taken' });
    expect(merge({ spaces: [space([asked])], log: [], runs: [], source: [] })[0]).toMatchObject({ title: 'Rename “Lease.pdf”', state: 'failed' });
    expect(runEntry(home, run({ state: 'failed', error: 'no model is available' }))).toMatchObject({ state: 'failed', detail: 'no model is available' });
  });
  it('lists a connected space\'s source without naming it', () => {
    const entry = sourceEntry(space(), { id: 's', op: 'delete', kind: 'file', name: 'Old.pdf', newName: null, at: new Date().toISOString(), state: 'failed', error: 'It is read-only.', waiting: false });
    expect(entry).toMatchObject({ kind: 'source', state: 'failed', title: 'Delete “Old.pdf” at its source', detail: 'It is read-only.' });
  });
  it('asking again clears what was said about a failure', () => {
    const home = space();
    const c = change({ id: 'z' });
    record(home, c, 'failed');
    expect(entries()).toHaveLength(1);
    forget(home, c);
    expect(entries()).toHaveLength(0);
  });
  it('counts what is working and the failures not yet looked at', () => {
    const home = space();
    const old = runEntry(home, run({ id: 'o', state: 'failed', endedAt: new Date(Date.now() - 60_000).toISOString() }));
    const fresh = { ...old, id: 'n', at: Date.now() };
    expect(summarize([runEntry(home, run({})), old, fresh], Date.now() - 1000)).toEqual({ working: 1, failed: 1 });
  });
  it('says when in short words', () => {
    const now = Date.parse('2026-12-21T12:00:00');
    expect(ago(now - 5_000, now)).toBe('just now');
    expect(ago(now - 4 * 60_000, now)).toBe('4 min ago');
  });
});

describe('the activity button', () => {
  it('spins and says how many are under way, and flags a failure in its name', () => {
    render(<ActivityButton summary={{ working: 2, failed: 1 }} onOpen={() => {}} />);
    const button = screen.getByRole('button', { name: 'Activity: 2 in progress, 1 failed' });
    expect(button.hasAttribute('data-working')).toBe(true);
    expect(button.hasAttribute('data-failed')).toBe(true);
    expect(button.textContent).toContain('2');
  });
  it('is quiet when nothing is going on', () => {
    render(<ActivityButton compact summary={{ working: 0, failed: 0 }} onOpen={() => {}} />);
    expect(screen.getByRole('button', { name: 'Activity' }).hasAttribute('data-working')).toBe(false);
  });
});

describe('the activity panel', () => {
  const home = space();
  const list = [
    runEntry(home, run({ id: 'a' })),
    { ...runEntry(home, run({ id: 'f', state: 'failed', error: 'the model is unavailable' })), at: Date.now() - 1000 },
    { ...runEntry(home, run({ id: 'd', state: 'done', outcome: 'labelled' })), at: Date.now() - 600_000 },
  ];
  it('shows work under way, then what ended with failures spelled out', () => {
    render(<ActivityPanel list={list} spaces={1} onClose={() => {}} />);
    const dialog = screen.getByRole('dialog', { name: 'Activity' });
    expect(within(within(dialog).getByRole('region', { name: 'In progress' })).getAllByRole('listitem')).toHaveLength(1);
    const recent = within(within(dialog).getByRole('region', { name: 'Recent' })).getAllByRole('listitem');
    expect(recent[0]!.textContent).toContain('Failed — the model is unavailable');
    expect(recent[1]!.textContent).toContain('Done — Labelled and described');
  });
  it('names the space only when there are several', () => {
    const { rerender } = render(<ActivityPanel list={list} spaces={1} onClose={() => {}} />);
    expect(screen.queryByText(/Home ·/)).toBeNull();
    rerender(<ActivityPanel list={list} spaces={2} onClose={() => {}} />);
    expect(screen.getAllByText(/Home ·/).length).toBeGreaterThan(0);
  });
  it('says so when there is nothing yet, and closes', () => {
    let closed = 0;
    render(<ActivityPanel list={[]} spaces={1} onClose={() => closed++} />);
    expect(screen.getByText('Nothing is going on right now.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close activity' }));
    expect(closed).toBe(1);
  });
});

describe('a source that is no longer asked', () => {
  it('stops showing what was sending, and keeps what failed', async () => {
    const { setSource, sourceEntries, SOURCE_FRESH_MS } = await import('./log');
    const home = space();
    const at = new Date().toISOString();
    const base = { id: 's', op: 'rename', kind: 'file', name: 'A.pdf', newName: 'B.pdf', at, error: null, waiting: false } as const;
    setSource('home', [sourceEntry(home, { ...base, state: 'sending' }), sourceEntry(home, { ...base, id: 't', state: 'failed', error: 'No.' })]);
    expect(sourceEntries().map((e) => e.state)).toEqual(['working', 'failed']);
    expect(sourceEntries(Date.now() + SOURCE_FRESH_MS + 1000).map((e) => e.state)).toEqual(['failed']);
  });
});
