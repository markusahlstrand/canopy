/**
 * From an upload to its storage, and what a person may do meanwhile: the storage's word on a write is
 * enough, a change asked for too early waits, and nothing is on its way for ever. The drive is the
 * real one, with the connector as `connectors.ts` wires it. Only the bucket and the relay are fake.
 */
import { describe, expect, it, vi } from 'vitest';
import { ROOT_FOLDER_ID } from '@canopy/scope-drive';
import { DELETE_CONFIRMED, type SourceChange } from '@canopy/scope-drive/spec/model';
import { world } from './source-world';

vi.setConfig({ testTimeout: 30_000 });

const LONG = 21 * 60_000;
type Answer = { id: string; change?: SourceChange };
async function space(backup: string[], files: Record<string, string> = {}) {
  const w = await world('s3', { backup });
  for (const [key, text] of Object.entries({ 'Docs/x.txt': 'x', ...files })) w.s3.put(key, text);
  await w.connect(); await w.sweep();
  const docs = await w.folderAt('Docs');
  const invoke = (op: string, input: object) => w.scope.invoke<Answer>(`drive/${op}`, input);
  const ask = { move: (fileId: string) => invoke('move-file', { fileId, folderId: docs }), rename: (fileId: string) => invoke('rename-file', { fileId, name: 'new.yaml' }), delete: (fileId: string) => invoke('trash-file', { fileId, confirm: DELETE_CONFIRMED }) };
  const changes = async () => (await w.scope.invoke<{ changes: SourceChange[] }>('drive/source-changes', {})).changes;
  const names = async () => [...(await w.list()).map((f) => f.name), ...(await w.list(docs)).map((f) => `Docs/${f.name}`)].sort();
  const keys = () => [...w.s3.objects.keys()].sort();
  const retry = (fileId: string) => w.scope.invoke('drive/retry-source-send', { fileId });
  /** A call that wrote the object and was lost before anything was kept of it. */
  const arriveUnheard = async () => {
    const { land, invoke: tell } = w.ctx;
    Object.assign(w.ctx, { land: async () => { throw new Error('the call died'); }, invoke: async (op: string, input: { value?: unknown }) => { if (input.value !== undefined) throw new Error('the call died'); return tell(op, input); } });
    await w.deliver();
    Object.assign(w.ctx, { land, invoke: tell });
  };
  return { ...w, docs, ask, changes, names, keys, retry, invoke, arriveUnheard };
}
const BACKUPS = [['with copies in Canopy', ['']], ['without copies', []]] as const;
const AFTER = { move: ['Docs/c.yaml', 'Docs/x.txt'], rename: ['Docs/x.txt', 'new.yaml'], delete: ['Docs/x.txt'] };

describe.each(BACKUPS)('%s', (_what, backup) => {
  it.each(['move', 'rename', 'delete'] as const)('an uploaded file takes a %s as soon as the storage has it, and no late sync undoes it', async (op) => {
    const w = await space([...backup]);
    w.s3.realDates = true;
    const { file } = await w.upload('c.yaml', 'a: 1');
    await w.deliver();
    expect(await w.send(file.id)).toBeNull();
    // Nothing has been listed since the upload.
    w.s3.cache();
    expect((await w.ask[op](file.id)).change).toMatchObject({ op, state: 'sending', waiting: false });
    await w.deliver();
    expect(await w.changes()).toEqual([]);
    for (const listing of ['from before the change', 'fresh']) {
      if (listing === 'fresh') w.s3.cached = null;
      await w.settle();
      expect(w.keys(), listing).toEqual(AFTER[op]);
      expect(await w.names(), listing).toEqual(AFTER[op]);
    }
    if (op !== 'delete') {
      expect((await w.list(op === 'move' ? w.docs : ROOT_FOLDER_ID)).find((f) => f.name !== 'x.txt')!.id).toBe(file.id);
      expect([await w.versions(file.id), await w.text(file.id)]).toEqual([1, 'a: 1']);
    }
  });

  it('a listing from before the upload neither takes the file away nor brings the old content back', async () => {
    const w = await space([...backup], { 'c.yaml': 'old' });
    if (!backup.length) { w.s3.objects.delete('c.yaml'); await w.sweep(); await w.upload('c.yaml', 'old'); await w.settle(); }
    const before = (await w.list()).find((f) => f.name === 'c.yaml')!;
    w.s3.cache(true);
    await w.upload('c.yaml', 'new'); const { file } = await w.upload('d.yaml', 'd');
    // The server answers a HEAD for the write itself, and from its cache after that.
    w.s3.cached!.heads = false; await w.deliver(); w.s3.cached!.heads = true;
    await w.sweep(); await w.sweep();
    expect(await w.names()).toEqual(['Docs/x.txt', 'c.yaml', 'd.yaml']);
    expect([await w.text(before.id), await w.text(file.id)]).toEqual(['new', 'd']);
    w.s3.cached = null;
    await w.settle();
    expect([await w.text(before.id), await w.text(file.id)]).toEqual(['new', 'd']);
    expect(w.s3.text('c.yaml')).toBe('new');
  });

  it.each(['move', 'rename', 'delete'] as const)('a %s asked for during the upload is kept, and made when the file has arrived', async (op) => {
    const w = await space([...backup]);
    const { file } = await w.upload('c.yaml', 'a: 1');
    const { change } = await w.ask[op](file.id);
    expect(change).toMatchObject({ op, state: 'sending', waiting: true, error: null, canRetry: false });
    expect(await w.names()).toEqual(['Docs/x.txt', 'c.yaml']);
    expect(await w.asks()).toEqual([]);
    await w.deliver();
    // Arrived: now it is asked of the storage, as the same change.
    expect(await w.changes()).toMatchObject([{ id: change!.id, waiting: false, state: 'sending' }]);
    await w.settle();
    expect(await w.changes()).toEqual([]);
    expect([w.keys(), await w.names()]).toEqual([AFTER[op], AFTER[op]]);
  });
});

describe('a change that waits for an upload', () => {
  it('fails with it when the storage refuses the upload, and the file stays where it was', async () => {
    const w = await space([]);
    w.s3.put('c.yaml', 'theirs');
    const { file } = await w.upload('c.yaml', 'mine');
    await w.ask.move(file.id);
    await w.deliver();
    expect(await w.changes()).toMatchObject([{ op: 'move', state: 'failed', waiting: false, canRetry: true, error: expect.stringMatching(/^Its upload did not reach the storage: .*already exists/) }]);
    await w.settle();
    expect(await w.names()).toEqual(['Docs/x.txt', 'c.yaml']);
    expect(w.s3.text('c.yaml')).toBe('theirs');
    expect(await w.asks()).toEqual([]);
  });

  it('says what holds it up while the upload is tried again, then goes on, or stops when told to', async () => {
    for (const stop of [false, true]) {
      const w = await space([]);
      const { file } = await w.upload('c.yaml', 'a: 1'), { change } = await w.ask.delete(file.id);
      w.s3.failing = ['PUT'];
      await w.deliver();
      expect(await w.changes()).toMatchObject([{ state: 'sending', waiting: true, error: expect.stringContaining('Its upload did not reach the storage') }]);
      if (stop) await w.invoke('answer-source-change', { changeId: change!.id, answer: 'dismiss' });
      w.s3.failing = [];
      await w.settle();
      expect(await w.names()).toEqual(stop ? ['Docs/x.txt', 'c.yaml'] : ['Docs/x.txt']);
      expect(w.keys()).toEqual(stop ? ['Docs/x.txt', 'c.yaml'] : ['Docs/x.txt']);
    }
  });

  it('can be cancelled before anything is asked, and lets a newer version through', async () => {
    const w = await space([]);
    const { file } = await w.upload('c.yaml', 'one'), { change } = await w.ask.move(file.id);
    await w.upload('c.yaml', 'two');
    await w.invoke('answer-source-change', { changeId: change!.id, answer: 'dismiss' });
    await w.ask.rename(file.id);
    await w.settle();
    expect(w.keys()).toEqual(['Docs/x.txt', 'new.yaml']);
    expect([w.s3.text('new.yaml'), await w.text(file.id)]).toEqual(['two', 'two']);
  });

  it('is checked again when the file arrives: a name taken by then is not written over', async () => {
    const w = await space([]);
    const { file } = await w.upload('c.yaml', 'mine');
    await w.ask.move(file.id);
    w.s3.put('Docs/c.yaml', 'theirs'); await w.sweep();
    await w.deliver();
    expect(await w.changes()).toMatchObject([{ state: 'failed', waiting: false, error: expect.stringContaining("already exists in 'Docs'") }]);
    await w.settle();
    expect([w.s3.text('c.yaml'), w.s3.text('Docs/c.yaml')]).toEqual(['mine', 'theirs']);
  });

  it('is over when the upload is not confirmed in time, and is not made by an upload that comes later', async () => {
    const w = await space([]);
    const { file } = await w.upload('c.yaml', 'a: 1');
    await w.ask.delete(file.id);
    w.clock.now += LONG;
    expect(await w.changes()).toMatchObject([{ state: 'failed', waiting: false, canRetry: true, error: 'The storage never confirmed its upload.' }]);
    await w.settle();
    expect([w.keys(), await w.names()]).toEqual([['Docs/x.txt', 'c.yaml'], ['Docs/x.txt', 'c.yaml']]);
    expect(await w.send(file.id)).toBeNull();
  });
});

describe('nothing is on its way for ever', () => {
  it('a delivery that never ran shows as not confirmed, and Retry sends the file once', async () => {
    const w = await space([]);
    const { file } = await w.upload('c.yaml', 'a: 1');
    await expect(w.retry(file.id)).rejects.toThrow('still being sent');
    w.clock.now += LONG;
    expect(await w.send(file.id)).toMatchObject({ state: 'failed', unconfirmed: true, error: expect.stringContaining('has not confirmed this file') });
    await expect(w.ask.move(file.id)).rejects.toThrow("The storage has not confirmed 'c.yaml'. Retry its upload first");
    await w.retry(file.id);
    expect(await w.send(file.id)).toMatchObject({ state: 'sending' });
    // The old delivery comes along with the new one.
    await w.settle();
    expect(await w.send(file.id)).toBeNull();
    expect([w.keys(), await w.names(), await w.versions(file.id)]).toEqual([['Docs/x.txt', 'c.yaml'], ['Docs/x.txt', 'c.yaml'], 1]);
  });

  it.each(['by itself', 'with Retry'])('a row left by an earlier version, whose object did arrive, gets out of it %s', async (how) => {
    const w = await space([]);
    const { file } = await w.upload('c.yaml', 'a: 1');
    await w.arriveUnheard();
    expect(w.s3.text('c.yaml')).toBe('a: 1');
    w.raw('UPDATE drive_source_pending SET last_error = NULL, attempts = 0');
    w.raw('UPDATE drive_source_writes SET value = ? WHERE key = ?', JSON.stringify({ requestId: null, s3ConnectionId: w.conn, arrived: true }), `a3doc:failed:${file.id}`);
    w.clock.now += LONG;
    expect(await w.send(file.id)).toMatchObject({ state: 'failed', unconfirmed: true });
    if (how === 'by itself') await w.sweep(); else { await w.retry(file.id); await w.deliver(); }
    expect(await w.send(file.id)).toBeNull();
    await w.ask.move(file.id); await w.settle();
    expect([w.keys(), await w.names(), await w.versions(file.id)]).toEqual([AFTER.move, AFTER.move, 1]);
  });

  it('a Retry writes over nothing that is not this file’s', async () => {
    const w = await space([]);
    const { file } = await w.upload('c.yaml', 'mine');
    w.s3.put('c.yaml', 'theirs');
    w.clock.now += LONG;
    await w.retry(file.id); await w.deliver();
    expect(w.s3.text('c.yaml')).toBe('theirs');
    expect(await w.send(file.id)).toMatchObject({ state: 'failed', error: expect.stringContaining('already exists') });
  });

  it.each([true, false])('an unconfirmed file can be deleted, and goes from the storage if it is there (%s)', async (there) => {
    const w = await space([]);
    const { file } = await w.upload('c.yaml', 'a: 1');
    if (there) { const { land } = w.ctx; Object.assign(w.ctx, { land: async () => ({}) }); await w.deliver(); Object.assign(w.ctx, { land }); }
    w.clock.now += LONG;
    await w.ask.delete(file.id); await w.settle();
    expect([w.keys(), await w.names(), await w.changes()]).toEqual([['Docs/x.txt'], ['Docs/x.txt'], []]);
  });

  it('a late delivery does not write a file where it no longer is', async () => {
    const w = await space([], { 'c.yaml': 'old' });
    w.s3.objects.delete('c.yaml'); await w.sweep();
    const { file } = await w.upload('c.yaml', 'one'); await w.settle();
    await w.upload('c.yaml', 'two');
    w.s3.failing = ['PUT']; await w.deliver(); w.s3.failing = [];
    const late = (await w.requests()).at(-1)!;
    // Its newer version failed, so the file as the storage has it may be moved.
    await w.ask.move(file.id);
    for (const event of await w.asks()) await w.dispatch(event);
    await w.dispatch(late);
    expect(w.keys()).toEqual(AFTER.move);
    await w.retry(file.id); await w.settle();
    expect([w.keys(), w.s3.text('Docs/c.yaml'), await w.names()]).toEqual([AFTER.move, 'two', AFTER.move]);
  });
});

describe('a proxy that asks the storage with a GET for what it can cache', () => {
  const proxied = async (files: Record<string, string>, backup: string[] = ['']) => {
    const w = await space(backup, files);
    w.s3.proxy = { files: /\.(pdf|jpg)$/ };
    return w;
  };
  const named = async (w: Awaited<ReturnType<typeof space>>, name: string) => (await w.list()).find((f) => f.name === name)!;

  it.each(BACKUPS)('renames, moves, deletes, uploads and replaces, %s', async (_what, backup) => {
    const w = await proxied({ 'a.pdf': 'a', 'b.pdf': 'b', 'c.pdf': 'c', 'Docs/': '', 'empty.pdf': '' }, [...backup]);
    const a = await named(w, 'a.pdf'), b = await named(w, 'b.pdf'), c = await named(w, 'c.pdf'), empty = await named(w, 'empty.pdf');
    await w.invoke('rename-file', { fileId: a.id, name: 'z.pdf' });
    await w.ask.move(b.id); await w.ask.delete(c.id); await w.ask.delete(empty.id);
    const { file } = await w.upload('up.jpg', 'one');
    await w.settle();
    await w.upload('up.jpg', 'two'); await w.settle();
    expect(await w.changes()).toEqual([]);
    expect(w.keys()).toEqual(['Docs/', 'Docs/b.pdf', 'Docs/x.txt', 'up.jpg', 'z.pdf']);
    expect(await w.names()).toEqual(['Docs/b.pdf', 'Docs/x.txt', 'up.jpg', 'z.pdf']);
    expect([w.s3.text('up.jpg'), await w.text(file.id), await w.versions(file.id)]).toEqual(['two', 'two', 2]);
  });

  it('moves, renames and deletes a whole folder', async () => {
    const w = await proxied(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`Album/${i}.jpg`, `${i}`])));
    await w.invoke('move-folder', { folderId: await w.folderAt('Album'), parentId: w.docs });
    for (let i = 0; i < 3; i++) await w.deliver();
    expect(w.keys()).toHaveLength(31);
    expect(w.keys().filter((key) => key.startsWith('Docs/Album/'))).toHaveLength(30);
    await w.invoke('delete-folder', { folderId: await w.folderAt('Docs/Album'), confirm: DELETE_CONFIRMED });
    for (let i = 0; i < 3; i++) await w.deliver();
    expect([w.keys(), await w.changes()]).toEqual([['Docs/x.txt'], []]);
  });

  it('still takes nothing that changed, and reads an edit and a removal', async () => {
    const w = await proxied({ 'a.pdf': 'a', 'b.pdf': 'b' });
    const a = await named(w, 'a.pdf');
    w.s3.put('a.pdf', 'edited there'); w.s3.objects.delete('b.pdf');
    await w.ask.delete(a.id); await w.deliver();
    expect(w.s3.text('a.pdf')).toBe('edited there');
    expect(await w.changes()).toMatchObject([{ state: 'failed', error: expect.stringContaining('has changed in the bucket') }]);
    await w.sweep();
    expect(await w.text(a.id)).toBe('edited there');
    expect(await w.names()).toEqual(['Docs/x.txt', 'a.pdf']);
  });

  it.each([
    ['nothing gets through as it was signed', { signs: true as const }, 'a proxy changed the request on its way'],
    ['it answers from its cache', { age: 90 }, 'answered with an earlier copy of this file'],
  ])('where %s, the change is refused in words, and nothing is taken for gone or unchanged', async (_what, proxy, says) => {
    const w = await proxied({ 'a.pdf': 'a' }, []);
    Object.assign(w.s3.proxy!, proxy);
    const a = await named(w, 'a.pdf');
    for (const op of ['move', 'rename', 'delete'] as const) {
      const { change } = await w.ask[op](a.id);
      await w.deliver();
      expect(await w.changes()).toMatchObject([{ op, error: expect.stringContaining(says) }]);
      await w.invoke('answer-source-change', { changeId: change!.id, answer: 'dismiss' });
    }
    await w.settle();
    expect([w.keys(), await w.names()]).toEqual([['Docs/x.txt', 'a.pdf'], ['Docs/x.txt', 'a.pdf']]);
  });

  it('a wrong key still reads as one', async () => {
    const w = await proxied({ 'a.pdf': 'a' });
    w.s3.deny = true;
    await w.ask.delete((await named(w, 'a.pdf')).id); await w.deliver();
    expect(await w.changes()).toMatchObject([{ error: expect.stringContaining('does not know this access key ID') }]);
  });

  it('one file nothing can tell about stops neither an upload nor what is new on the storage', async () => {
    // More than one page, so that what is new sorts before where the pass would be stopped.
    const w = await proxied({ 'gone.pdf': 'p', ...Object.fromEntries(Array.from({ length: 110 }, (_, i) => [`z/${i}.txt`, 'z'])) }, []);
    w.s3.proxy!.signs = true;
    w.s3.objects.delete('gone.pdf');
    await w.sweep();
    const { file } = await w.upload('c.yaml', 'a: 1'); w.s3.put('b.txt', 'new');
    await w.settle();
    expect(await w.send(file.id)).toBeNull();
    expect(await w.names()).toEqual(['Docs/x.txt', 'b.txt', 'c.yaml', 'gone.pdf']);
    await w.ask.move(file.id); await w.settle();
    expect(w.keys()).toContain('Docs/c.yaml');
    // Once it can be told, it goes.
    w.s3.proxy = null; await w.sweep();
    expect(await w.names()).toEqual(['Docs/c.yaml', 'Docs/x.txt', 'b.txt']);
  });
});
