import { describe, expect, it, vi } from 'vitest';
import { docs, isPending, makeFolder, moveTo, renameTo, takeAway, UNNAMED, uploadTo } from './queue';
import { Space } from '../data';
import { reads } from '../data';
import { folderOrder, type Listed } from './sort';
import { entries } from '../activity/log';

const space = () => {
  const s = new Space({ slug: 'home', name: 'Home' } as never);
  return s;
};
const file = (id: string, name: string, folder = 'a') =>
  ({ id, name, folder_id: folder, updated_at: '2026-01-01', created_at: '', state: 'live', current_version_id: null, deleted_at: null, suggested_name: null, suggested_version_id: null, pinned_name: null, original_name: null, size: null, added_by: null, added_by_label: null }) as Required<Listed>;
const list = (folder = 'a') => reads.listFolder({ folderId: folder, sort: 'name', order: 'asc' });
const never = () => new Promise<never>(() => {});

describe('what was asked is drawn over the lists', () => {
  it('shows a rename, a move and a delete at once, and puts them back when refused', async () => {
    const s = space();
    const q = docs(s);
    const rows = [file('1', 'b.txt'), file('2', 'c.txt'), file('3', 'a.txt')];
    void q.ask({ ...renameTo(rows[0]!, 'z.txt'), act: never });
    void q.ask({ ...moveTo(rows[1]!, { id: 'b', path: 'B' }), act: never });
    void q.ask({ ...takeAway(rows[2]!, never, false) });
    expect(s.drawn(list(), rows).map((f) => f.name)).toEqual(['z.txt']);
    // The destination gets the file that moved.
    expect(s.drawn(list('b'), []).map((f) => f.name)).toEqual(['c.txt']);
    const failing = [...q.pending.values()][0]!;
    q.pending.set(failing.id, { ...failing, error: 'No' });
    expect(s.drawn(list(), rows).map((f) => f.name)).toEqual(['b.txt']);
  });

  it('a folder that stays after its delete is drawn where it is, and why is told on its line', async () => {
    const s = space();
    const q = docs(s);
    const bank = { id: 'f', name: 'Bank', parent_id: 'a', path: 'A/Bank' } as never;
    const why = "'Bank' stays here because the trash still holds files from it, which only those who see this folder may see.";
    await q.ask(takeAway(bank, async () => ({ id: 'f', kept: why }), true));
    const folders = reads.listFolders({ folderId: 'a', sort: 'name', order: 'asc' });
    expect(s.drawn(folders, [bank], s.saveVersion - 1).map((f: { name: string }) => f.name)).toEqual(['Bank']);
    expect(entries()[0]).toMatchObject({ title: 'Delete “Bank”', state: 'done', detail: why });
  });

  it('draws a new folder with an id of its own, in order', () => {
    const s = space();
    const q = docs(s);
    void q.ask({ ...makeFolder({ id: 'a', path: 'A' }, 'Beta'), act: never });
    const out = s.drawn(reads.listFolders({ folderId: 'a', sort: 'name', order: 'asc' }), [
      { id: 'x', name: 'Alpha', parent_id: 'a', path: 'A/Alpha' } as never,
      { id: 'y', name: 'Gamma', parent_id: 'a', path: 'A/Gamma' } as never,
    ]);
    expect(out.map((f) => f.name)).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(isPending(out[1]!.id)).toBe(true);
  });

  it('keeps a change drawn after it is answered, until a read that came after it', async () => {
    const s = space();
    const q = docs(s);
    const rows = [file('1', 'b.txt')];
    await q.ask({ ...renameTo(rows[0]!, 'z.txt'), act: async () => ({}) });
    expect(q.pending.size).toBe(0);
    const before = s.saveVersion - 1;
    expect(s.drawn(list(), rows, before)[0]!.name).toBe('z.txt');
    expect(s.drawn(list(), rows, s.saveVersion)[0]!.name).toBe('b.txt');
  });

  it('an upload that adds a version adds no row, and a new one adds one', () => {
    const s = space();
    const q = docs(s);
    const send = async () => ({ id: 'n' });
    q.begin(uploadTo({ id: 'a', path: 'A' }, new globalThis.File(['x'], 'b.txt'), send));
    q.begin(uploadTo({ id: 'a', path: 'A' }, new globalThis.File(['x'], 'new.txt'), send));
    expect(s.drawn(list(), [file('1', 'b.txt')]).map((f) => f.name)).toEqual(['b.txt', 'new.txt']);
    expect(q.sending).toBe(true);
  });

  it('keeps the order by size, with what is added, and folders A to Z', () => {
    const s = space();
    const q = docs(s);
    const small = { ...file('1', 'small.txt'), size: 10 }, large = { ...file('2', 'large.txt'), size: 900 }, unknown = file('3', 'unknown.txt');
    q.begin(uploadTo({ id: 'a', path: 'A' }, new globalThis.File(['x'.repeat(50)], 'new.txt'), never));
    const out = (order: 'asc' | 'desc', rows: ReturnType<typeof file>[]) => s.drawn(reads.listFolder({ folderId: 'a', by: 'size', order }), rows).map((f) => f.name);
    expect(out('desc', [large, small, unknown])).toEqual(['large.txt', 'new.txt', 'small.txt', 'unknown.txt']);
    expect(out('asc', [unknown, small, large])).toEqual(['unknown.txt', 'small.txt', 'new.txt', 'large.txt']);
    expect(folderOrder({ key: 'size', order: 'desc' })).toBe('asc');
    expect(folderOrder({ key: 'name', order: 'desc' })).toBe('desc');
  });

  it('a rename leads over a suggested name, and the list stays in the order of the names shown', () => {
    const s = space();
    const q = docs(s);
    const a = { ...file('1', 'Roof estimate.pdf'), pinned_name: 'Kitchen roof' };
    const b = { ...file('2', 'Reading list.txt'), suggested_name: 'Winter reading' };
    void q.ask({ ...renameTo(b, 'Alpha.txt'), act: never });
    const out = s.drawn(reads.listFolder({ folderId: 'a', sort: 'name', order: 'asc', names: 'better' }), [a, b]);
    expect(out.map((f) => f.pinned_name ?? f.suggested_name ?? f.name)).toEqual(['Alpha.txt', 'Kitchen roof']);
    // Without a change, the server's order is left alone.
    expect(docs(space()).files('a', [b, a], { key: 'name', order: 'asc' })).toEqual([b, a]);
  });

  it('a refusal says why and the change can be asked again under a new key', async () => {
    const s = space();
    const q = docs(s);
    const { ApiError } = await import('../api.generated');
    let calls = 0;
    const change = {
      ...renameTo(file('1', 'b.txt'), 'c.txt'),
      act: async () => {
        if (!calls++) throw new ApiError(409, 'That name is taken', null);
      },
    };
    await q.ask(change);
    const failed = q.failed[0]!;
    expect(failed.error).toBe('That name is taken');
    await q.again(failed);
    expect(q.failed).toHaveLength(0);
    expect(calls).toBe(2);
  });
});

describe('a folder asked for where the space has its own storage', () => {
  const folders = reads.listFolders({ folderId: 'a', sort: 'name', order: 'asc' });

  it('is not taken for a folder under the request id the space answered with', async () => {
    const s = space();
    const q = docs(s);
    // The space answers with the request: no folder has this id, the storage makes one later.
    const made = makeFolder({ id: 'a', path: 'A' }, 'Elsystem');
    await q.ask({ ...made, act: async () => ({ id: 'req-1', change: { id: 'req-1' } }) });
    const out = s.drawn(folders, [], s.saveVersion - 1) as { id: string }[];
    expect(out).toHaveLength(1);
    expect(out.map((f) => f.id)).not.toContain('req-1');
    expect(out.every((f) => isPending(f.id))).toBe(true);
    expect(q.real(made.entityId)).toBeUndefined();
  });

  it('is a folder under its own id when the space made it at once', async () => {
    const s = space();
    const q = docs(s);
    const change = makeFolder({ id: 'a', path: 'A' }, 'Elsystem');
    await q.ask({ ...change, act: async () => ({ id: 'f-1', path: 'A/Elsystem', change: { id: 'req-2' } }) });
    expect((s.drawn(folders, [], s.saveVersion - 1) as { id: string }[]).map((f) => f.id)).toEqual(['f-1']);
  });

  it('is not drawn for hours after it was answered, whatever the lists last said', async () => {
    const s = space();
    const q = docs(s);
    await q.ask({ ...makeFolder({ id: 'a', path: 'A' }, 'Elsystem'), act: async () => ({ id: 'f-1', path: 'A/Elsystem', change: { id: 'req-3' } }) });
    expect(s.drawn(folders, [], s.saveVersion - 1)).toHaveLength(1);
    const later = Date.now() + 3 * 60 * 60_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(later);
    expect(s.drawn(folders, [], s.saveVersion - 1)).toHaveLength(0);
    now.mockRestore();
  });
});

describe('a move to a folder that is gone', () => {
  it('says so in plain words, not as the server worded it', async () => {
    const s = space();
    const q = docs(s);
    // The file itself can still be read.
    q.stillSeen = async () => true;
    const { ApiError } = await import('../api.generated');
    const move = moveTo(file('1', 'b.txt'), { id: 'gone', path: 'Gone' });
    await q.ask({ ...move, act: async () => { throw new ApiError(404, 'folder not found: gone', null); } });
    const failed = q.failed[0]!;
    expect(failed.error).toBe('“b.txt” or the folder you chose is no longer there. Reload the page and try again.');
    expect(failed.error).not.toMatch(/not found|01M/);
  });
});

describe('a change to something the person may no longer see (#514)', () => {
  for (const [status, said] of [[403, 'drive:write'], [404, 'file not found: 1']] as const)
    it(`refused (${status}): neither the notice nor the activity list names it, and asking again is the same request`, async () => {
      const s = space();
      const q = docs(s);
      const { ApiError } = await import('../api.generated');
      let asked = 0;
      // As the space answers once the file is in a folder the person no longer sees, or gone: not found.
      const looked: string[] = [];
      q.stillSeen = async (change) => (looked.push(change.entityId), false);
      await q.ask({ ...renameTo(file('1', 'Statement 2026.pdf', 'f9'), 'Kontoutdrag.pdf'), act: async () => { asked++; throw new ApiError(status, said, null); } });
      expect(looked).toEqual(['1']);
      const failed = q.failed[0]!;
      expect([failed.not, failed.error, failed.title]).toEqual([UNNAMED.not, UNNAMED.why, UNNAMED.title]);
      expect(JSON.stringify(failed)).not.toMatch(/Statement|Kontoutdrag|bank|drive:write|not found/);
      expect(entries()[0]).toMatchObject({ title: UNNAMED.title, state: 'failed', detail: UNNAMED.why });
      // Not drawn: the list shows what the space says.
      expect(s.drawn(list('f9'), [file('1', 'Statement 2026.pdf', 'f9')]).map((f) => f.name)).toEqual(['Statement 2026.pdf']);
      // Nothing it named is kept to ask again with: it can only be dismissed.
      await q.again(failed);
      expect([asked, q.failed.length, failed.unnamed]).toEqual([1, 1, true]);
      q.discard(failed.id);
      expect(q.failed).toEqual([]);
    });

  it('is said without its name at once, while the space is asked, and with it once the space says it can be read', async () => {
    const s = space();
    const q = docs(s);
    const { ApiError } = await import('../api.generated');
    let answer!: (seen: boolean) => void;
    q.stillSeen = () => new Promise<boolean>((done) => (answer = done));
    const asked = q.ask({ ...renameTo(file('1', 'b.txt'), 'c.txt'), act: async () => { throw new ApiError(403, 'You may not change this', null); } });
    await vi.waitFor(() => expect(q.failed).toHaveLength(1));
    expect(q.failed[0]).toMatchObject({ name: '', not: UNNAMED.not, unnamed: true });
    expect(entries()[0]).toMatchObject({ title: UNNAMED.title, state: 'failed' });
    answer(true);
    await asked;
    expect(q.failed[0]).toMatchObject({ name: 'b.txt', error: 'You may not change this' });
    expect(q.failed[0]!.unnamed).toBeUndefined();
    expect(entries()[0]).toMatchObject({ title: 'Rename “b.txt”', state: 'failed' });
  });

  it('a space that does not answer whether it can be read leaves it without its name', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const s = space();
      const q = docs(s);
      const { ApiError } = await import('../api.generated');
      q.stillSeen = () => new Promise<boolean>(() => {});
      const asked = q.ask({ ...renameTo(file('1', 'b.txt'), 'c.txt'), act: async () => { throw new ApiError(404, 'gone', null); } });
      await vi.advanceTimersByTimeAsync(5_000);
      await asked;
      expect(q.failed[0]).toMatchObject({ name: '', unnamed: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('another refusal still says what it was about, and so does one about what can still be read', async () => {
    const s = space();
    const q = docs(s);
    const { ApiError } = await import('../api.generated');
    let looked = 0;
    q.stillSeen = async () => (looked++, true);
    await q.ask({ ...renameTo(file('1', 'b.txt'), 'c.txt'), act: async () => { throw new ApiError(409, 'That name is taken', null); } });
    expect([q.failed[0]!.name, looked]).toEqual(['b.txt', 0]);
    await q.ask({ ...renameTo(file('2', 'd.txt'), 'e.txt'), act: async () => { throw new ApiError(403, 'You may not change this', null); } });
    expect(q.failed.find((c) => c.entityId === '2')).toMatchObject({ name: 'd.txt', error: 'You may not change this' });
    expect(looked).toBe(1);
  });

  it('asks about the folder a change was for when the thing itself is not made yet', async () => {
    const s = space();
    const q = docs(s);
    const { ApiError } = await import('../api.generated');
    const asked: string[] = [];
    vi.spyOn(s, 'client').mockReturnValue({
      getFolder: async ({ folderId }: { folderId: string }) => { asked.push(folderId); throw new ApiError(404, 'folder not found', null); },
      getFile: async () => { throw new Error('not this'); },
    } as never);
    await q.ask({ ...makeFolder({ id: 'f9', path: 'Bank' }, 'Kvitton'), act: async () => { throw new ApiError(403, 'drive:write', null); } });
    expect(asked).toEqual(['f9']);
    expect(JSON.stringify(q.failed[0])).not.toMatch(/Kvitton|Bank/);
  });
});
