/**
 * From an upload to its storage, and what a person may do meanwhile: the storage's word on a write is
 * enough, a change asked for too early waits, and nothing is on its way for ever. The drive is the
 * real one, with the connector as `connectors.ts` wires it. Only the bucket and the relay are fake.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ROOT_FOLDER_ID } from '@canopy/scope-drive';
import { DELETE_CONFIRMED, DELETE_UNDOABLE, UNDO_MS, type SourceChange } from '@canopy/scope-drive/spec/model';
import { waiting } from '../src/source-changes';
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

  it.each(BACKUPS)('that also packs what it sends on changes nothing: files are read, replaced, renamed, moved and deleted, %s', async (_what, backup) => {
    const w = await space([...backup]);
    w.s3.proxy = { files: /\.(pdf|jpg)$/, packs: true };
    for (const name of ['a.pdf', 'b.pdf', 'c.pdf']) w.s3.put(name, `text of ${name}`);
    await w.settle();
    const a = await named(w, 'a.pdf'), b = await named(w, 'b.pdf'), c = await named(w, 'c.pdf');
    expect(await w.text(a.id)).toBe(backup.length ? 'text of a.pdf' : null);
    const read = w.downloads();
    await w.settle();
    expect(w.downloads()).toBe(read);
    if (backup.length) { await w.upload('a.pdf', 'newer'); await w.deliver(); expect([await w.send(a.id), w.s3.text('a.pdf')]).toEqual([null, 'newer']); }
    await w.invoke('rename-file', { fileId: a.id, name: 'z.pdf' }); await w.ask.move(b.id); await w.ask.delete(c.id);
    await w.settle();
    expect([w.keys(), await w.names(), await w.changes()]).toEqual([['Docs/b.pdf', 'Docs/x.txt', 'z.pdf'], ['Docs/b.pdf', 'Docs/x.txt', 'z.pdf'], []]);
  });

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

type Space = Awaited<ReturnType<typeof space>>;
const only = async (w: Space) => { const all = await w.changes(); expect(all).toHaveLength(1); return all[0]!; };
const dismiss = async (w: Space) => w.invoke('answer-source-change', { changeId: (await only(w)).id, answer: 'dismiss' });
/** Answer some calls to the bucket otherwise; what it returns puts things back. */
function through(w: Space, answer: (method: string, path: string) => Response | undefined) {
  const real = w.s3.fetch;
  Object.assign(w.ctx, { fetch: async (url: string, init?: { method?: string }) => answer(init?.method ?? 'GET', decodeURIComponent(new URL(url).pathname)) ?? real(url, init as never) });
  return () => { Object.assign(w.ctx, { fetch: real }); };
}
const refusal = (status: number) => new Response('<Error><Code>No</Code><Message>not now</Message></Error>', { status });
const deletes = (w: Space) => w.s3.calls.filter((c) => c.method === 'DELETE').length;

describe('a delete with Undo of a file that is still uploading', () => {
  const real = waiting.sleep;
  afterEach(() => { waiting.sleep = real; });
  /** `held`: the storage has an earlier version of it. */
  const start = async (held = false) => {
    const w = await space([''], held ? { 'c.yaml': 'old' } : {});
    const waited: number[] = [], during: { run?: () => Promise<unknown> } = {};
    waiting.sleep = async (ms) => { waited.push(ms); w.clock.now += ms / 2; await during.run?.(); w.clock.now += ms / 2; };
    const { file } = await w.upload('c.yaml', 'mine');
    const remove = () => w.invoke('trash-file', { fileId: file.id, confirm: DELETE_UNDOABLE });
    const kept = async () => {
      await w.settle(); w.clock.now += LONG; await w.settle();
      expect([w.s3.text('c.yaml'), await w.text(file.id), await w.changes(), await w.send(file.id), deletes(w)]).toEqual(['mine', 'mine', [], null, 0]);
      expect((await w.list()).map((f) => f.id)).toContain(file.id);
    };
    return { w, file, waited, during, remove, kept };
  };

  it.each([['a new file', false], ['a newer version', true]])('Undo before the upload arrived keeps %s', async (_what, held) => {
    const { w, remove, kept } = await start(held);
    expect((await remove()).change).toMatchObject({ op: 'delete', state: 'sending', waiting: true, undo: true });
    await dismiss(w);
    await kept();
  });

  it('Undo after it arrived, with time left, keeps the file', async () => {
    const { w, remove, kept } = await start();
    await remove();
    w.clock.now += 3000; await w.deliver();
    expect(await only(w)).toMatchObject({ waiting: false, undo: true });
    await dismiss(w);
    await kept();
  });

  it('the time runs from the click: what is left of it is waited for after the arrival, and Undo works in it', async () => {
    const { w, waited, during, remove, kept } = await start();
    await remove();
    w.clock.now += 3000; await w.deliver();
    during.run = () => dismiss(w);
    await w.deliver();
    expect(waited).toEqual([UNDO_MS - 3000]);
    await kept();
  });

  it('without an Undo it goes, once the file has arrived and the time is over', async () => {
    const { w, file, waited, remove } = await start();
    await remove(); w.clock.now += 3000;
    await w.deliver();
    expect([w.keys(), deletes(w)]).toEqual([['Docs/x.txt', 'c.yaml'], 0]);
    await w.settle();
    expect([w.keys(), waited, await w.changes()]).toEqual([['Docs/x.txt'], [UNDO_MS - 3000], []]);
    expect((await w.scope.invoke<{ entries: { id: string }[] }>('drive/list-trash', {})).entries.map((f) => f.id)).toEqual([file.id]);
  });

  it('an upload that takes longer than the time can still be undone, and is deleted on arrival if it was not', async () => {
    const { w, remove, kept } = await start();
    await remove(); w.clock.now += 60_000;
    expect(await only(w)).toMatchObject({ waiting: true, undo: true });
    await dismiss(w);
    await kept();
    const { file } = await w.upload('d.yaml', 'd');
    await w.invoke('trash-file', { fileId: file.id, confirm: DELETE_UNDOABLE }); w.clock.now += 60_000;
    await w.settle();
    expect(w.keys()).toEqual(['Docs/x.txt', 'c.yaml']);
  });

  it('an upload that is tried again can be undone meanwhile, and goes through as a file', async () => {
    const { w, remove, kept } = await start();
    const allow = through(w, (method) => (method === 'PUT' ? refusal(503) : undefined));
    await remove(); await w.deliver(); allow();
    expect(await only(w)).toMatchObject({ state: 'sending', waiting: true, undo: true, error: expect.stringContaining('did not reach the storage') });
    await dismiss(w);
    await kept();
  });

  it('an upload that is never heard of keeps the file, and its Retry deletes nothing', async () => {
    const { w, file, remove } = await start();
    await remove(); w.clock.now += LONG;
    expect(await only(w)).toMatchObject({ state: 'failed', undo: false, waiting: false });
    expect((await w.list()).map((f) => f.id)).toEqual([file.id]);
    // Not at the storage for sure: deleting it now has to be confirmed.
    await expect(remove()).rejects.toMatchObject({ code: 'precondition_failed' });
    await w.retry(file.id); await w.settle();
    expect([w.s3.text('c.yaml'), (await w.list()).map((f) => f.id), deletes(w)]).toEqual(['mine', [file.id], 0]);
  });

  it('a file uploaded by that name meanwhile is refused, not taken along', async () => {
    const { w, remove, kept } = await start();
    await remove();
    await expect(w.upload('c.yaml', 'another')).rejects.toThrow('being changed on the storage');
    await dismiss(w);
    await kept();
  });
});

describe('a file uploading into a folder the storage does not have yet', () => {
  /** `marker`: whether the storage takes the folder's own empty object. Without it only the file makes the folder there. */
  const start = async (marker: boolean, backup: string[] = []) => {
    const w = await space(backup);
    const allow = through(w, (method, path) => (!marker && method === 'PUT' && path.endsWith('/') ? refusal(403) : undefined));
    const trip = (await w.invoke('create-folder', { parentId: ROOT_FOLDER_ID, name: 'Trip' })).id;
    return { w, trip, allow };
  };
  const MARKERS = [['', true], [' and never takes empty', false]] as const;
  const AT = { move: 'Docs/a.jpg', rename: 'Trip/new.yaml', delete: null };

  describe.each(MARKERS)('%s', (_what, marker) => {
    it.each(['move', 'rename', 'delete'] as const)('takes a %s during the upload, which is made on arrival', async (op) => {
      const { w, trip } = await start(marker);
      const { file } = await w.upload('a.jpg', 'one', trip, 'refuse');
      expect((await w.ask[op](file.id)).change).toMatchObject({ op, waiting: true });
      await w.settle(); await w.settle();
      expect(w.keys().filter((key) => !key.endsWith('/'))).toEqual(['Docs/x.txt', ...(AT[op] ? [AT[op]] : [])].sort());
      if (op !== 'delete') expect((await w.list(op === 'move' ? w.docs : trip)).map((f) => f.id)).toContain(file.id);
      expect((await w.changes()).filter((c) => c.entityId === file.id)).toEqual([]);
    });

    it.each(['rename-folder', 'move-folder', 'delete-folder'])('%s goes through as soon as the file has arrived, without a sync, with the file in it', async (op) => {
      const { w, trip } = await start(marker);
      const { file } = await w.upload('a.jpg', 'one', trip, 'refuse');
      const ask = async () => w.invoke(op, { folderId: trip, name: 'Tour', parentId: w.docs, ...(op === 'delete-folder' ? { confirm: DELETE_CONFIRMED, seen: (await w.invoke('folder-contents', { folderId: trip }) as unknown as { seen: string }).seen } : {}) });
      await expect(ask()).rejects.toThrow('still on its way');
      await w.deliver();
      expect((await ask()).change).toMatchObject({ state: 'sending' });
      await w.deliver();
      expect((await w.changes()).filter((c) => c.entityId === trip)).toEqual([]);
      for (let n = 0; n < 2; n++) {
        const to = op === 'rename-folder' ? 'Tour' : 'Docs/Trip';
        expect(w.keys().filter((key) => !key.endsWith('/'))).toEqual(['Docs/x.txt', ...(op === 'delete-folder' ? [] : [`${to}/a.jpg`])].sort());
        if (op !== 'delete-folder') { expect(await w.folderAt(to)).toBe(trip); expect((await w.list(trip)).map((f) => f.id)).toEqual([file.id]); }
        expect(await w.count("SELECT COUNT(*) FROM drive_folders WHERE id != 'root'")).toBe(op === 'delete-folder' ? 1 : 2);
        await w.settle();
      }
    });

    it('a file moved there takes the folder along too', async () => {
      const { w, trip } = await start(marker);
      const { file } = await w.upload('a.jpg', 'one'); await w.deliver();
      await w.invoke('move-file', { fileId: file.id, folderId: trip }); await w.deliver();
      await w.invoke('rename-folder', { folderId: trip, name: 'Tour' }); await w.deliver();
      expect([await w.folderAt('Tour'), (await w.list(trip)).map((f) => f.id)]).toEqual([trip, [file.id]]);
      await w.settle();
      expect(w.keys()).toContain('Tour/a.jpg');
    });
  });

  it('a folder whose file may be there already is not renamed here alone: that would leave a second copy behind', async () => {
    const { w, trip, allow } = await start(false);
    const { file } = await w.upload('a.jpg', 'one', trip, 'refuse');
    await w.arriveUnheard(); w.clock.now += LONG;
    expect(await w.send(file.id)).toMatchObject({ unconfirmed: true });
    const rename = () => w.invoke('rename-folder', { folderId: trip, name: 'Tour' });
    await expect(rename()).rejects.toThrow("The storage has not confirmed a file in 'Trip'. Retry its upload or delete it first");
    allow();
    await w.retry(file.id); await w.deliver();
    await rename(); await w.settle();
    expect(w.keys().filter((key) => !key.endsWith('/'))).toEqual(['Docs/x.txt', 'Tour/a.jpg']);
    expect((await w.list(trip)).map((f) => f.id)).toEqual([file.id]);
  });
});

describe('deleting a folder that holds a file the storage has not confirmed', () => {
  const start = async (unheard: boolean) => {
    const w = await space(['']);
    const look = async () => w.invoke('folder-contents', { folderId: w.docs }) as unknown as Promise<{ files: number; seen: string }>;
    const before = await look();
    const allow = through(w, (method) => (method === 'DELETE' ? refusal(503) : undefined));
    const { change } = await w.invoke('delete-folder', { folderId: w.docs, confirm: DELETE_CONFIRMED, seen: before.seen });
    await w.deliver(); w.clock.now += LONG; allow();
    expect(await only(w)).toMatchObject({ state: 'failed', canRetry: true });
    const { file } = await w.upload('late.txt', 'late', w.docs, 'refuse');
    if (unheard) await w.arriveUnheard();
    w.clock.now += LONG;
    expect(await w.send(file.id)).toMatchObject({ unconfirmed: true });
    const again = async (seen: string) => w.invoke('answer-source-change', { changeId: change!.id, answer: 'retry', confirm: DELETE_CONFIRMED, seen });
    return { w, look, before, file, again };
  };

  it.each([['is there', true], ['is not', false]])('counts it again, and takes nothing while nobody knows whether it %s', async (_what, unheard) => {
    const { w, look, before, file, again } = await start(unheard);
    expect(await look()).toMatchObject({ files: 2 });
    await expect(again(before.seen)).rejects.toThrow('holds something else than when you confirmed');
    await expect(again((await look()).seen)).rejects.toThrow("The storage has not confirmed a file in 'Docs'. Retry its upload or delete it first, then delete the folder.");
    expect(w.s3.text('Docs/x.txt')).toBe('x');
    // Confirmed: the same count holds, and all of it goes.
    const { seen } = await look();
    await w.retry(file.id); await w.deliver();
    expect((await look()).seen).toBe(seen);
    await again(seen); await w.settle();
    expect([w.keys(), await w.names().catch(() => [])]).toEqual([[], []]);
  });

  it.each([['is there', true], ['is not', false]])('goes after that file was deleted, whether it %s', async (_what, unheard) => {
    const { w, look, file, again } = await start(unheard);
    const { seen } = await look();
    await w.ask.delete(file.id); await w.deliver();
    await expect(again(seen)).rejects.toThrow('holds something else than when you confirmed');
    await again((await look()).seen); await w.settle();
    expect(w.keys()).toEqual([]);
  });
});

describe('a new folder behind a proxy that asks the storage with a GET', () => {
  const start = async (files: Record<string, string> = {}) => {
    const w = await space([], files);
    w.s3.proxy = { files: /./ };
    const make = async (name: string) => (await w.invoke('create-folder', { parentId: ROOT_FOLDER_ID, name })).id;
    return { w, make };
  };

  it('is made, and a file in it is moved with it', async () => {
    const { w, make } = await start();
    const id = await make('Trip.jpg'); await w.deliver();
    expect([w.keys(), await w.changes()]).toEqual([['Docs/x.txt', 'Trip.jpg/'], []]);
    const { file } = await w.upload('a.jpg', 'one', id, 'refuse'); await w.deliver();
    await w.invoke('rename-folder', { folderId: id, name: 'Tour' }); await w.settle();
    expect([w.keys(), (await w.list(id)).map((f) => f.id)]).toEqual([['Docs/x.txt', 'Tour/', 'Tour/a.jpg'], [file.id]]);
  });

  it('still sees a file by that name, and a folder with things of others in it', async () => {
    const { w, make } = await start();
    w.s3.put('Taken.jpg', 'theirs'); w.s3.put('Shared/theirs.txt', 'theirs');
    const [taken, shared] = [await make('Taken.jpg'), await make('Shared')];
    await w.deliver();
    const all = await w.changes();
    expect(all.find((c) => c.entityId === taken)).toMatchObject({ state: 'failed', taken: true });
    expect(all.find((c) => c.entityId === shared)).toMatchObject({ made: true, error: expect.stringContaining('already had a folder') });
    expect([w.s3.text('Taken.jpg'), w.s3.text('Shared/theirs.txt')]).toEqual(['theirs', 'theirs']);
    expect(w.keys()).not.toContain('Taken.jpg/');
  });

  it('is not made where no look gets through, and is made once one does', async () => {
    const { w, make } = await start();
    w.s3.proxy!.signs = true;
    const id = await make('Trip.jpg'); await w.deliver();
    expect(w.keys()).toEqual(['Docs/x.txt']);
    expect(await only(w)).toMatchObject({ entityId: id, error: expect.any(String) });
    w.s3.proxy!.signs = undefined;
    await w.settle();
    expect([w.keys(), await w.changes()]).toEqual([['Docs/x.txt', 'Trip.jpg/'], []]);
  });
});
