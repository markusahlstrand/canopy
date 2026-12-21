import { describe, expect, it } from 'vitest';
import { isConnectorRefusal } from '@substrat-run/kernel';
import { MOVE_UNDER_WAY_MS, S3_FILES_EVENT, S3_ITEMS_EVENT, STALE_LISTING_MS } from '../src/files.js';
import { DELETES_PER_CALL, MAX_MOVE_OBJECTS } from '../src/items.js';
import { world as bare } from './world.js';

/** What a person does to the items of a synced bucket, on servers that answer as servers do. */
async function world(files: Record<string, string> = {}, backup: unknown = ['']) {
  const w = bare();
  w.s3.realDates = true;
  for (const [key, content] of Object.entries(files)) w.s3.put(key, content);
  await w.bind('', backup);
  await w.sweepAll();
  // People change files that have been there a while.
  w.later(5000);
  w.changes.length = 0;
  w.s3.calls.length = 0;
  const run = (request: unknown) => {
    const event = w.event(S3_ITEMS_EVENT, { request });
    const once = async () => { w.s3.calls.length = 0; return (await w.dispatch(event)) as { more: boolean }; };
    /** Deliver until it needs no more, as the drive asks. */
    const all = async () => { for (let i = 1; i < 30; i++) if (!(await once()).more) return i; throw new Error('never done'); };
    const error = () => once().then(() => undefined, (e: Error & { taken?: boolean }) => e);
    return { once, all, error };
  };
  return {
    ...w, run,
    move: (from: string, to: string, kind = 'file') => run({ op: 'move', kind, from, to }),
    remove: (path: string, kind = 'file') => run({ op: 'delete', items: [{ path, kind }] }),
    keys: () => [...w.s3.objects.keys()].sort(),
    held: () => Object.fromEntries([...w.drive].map(([id, item]) => [id, item.path])),
    asked: (method: string) => w.s3.calls.filter((c) => c.method === method).length,
  };
}

describe('identity', () => {
  it('keeps the id through a rename, lands the new path at once, and copies no bytes', async () => {
    const w = await world({ 'a.txt': 'a' });
    await w.move('a.txt', 'b.txt').all();
    expect(w.changes).toMatchObject([{ change: 'upsert', itemId: 'a.txt', path: 'b.txt', previousPath: 'a.txt', content: 'unchanged' }]);
    await w.sweepAll();
    expect(w.held()).toEqual({ 'a.txt': 'b.txt' });
    expect(w.changes.some((c) => c.change === 'content')).toBe(false);
  });

  it('gives a new a.txt an id of its own after a.txt became b.txt, put there by anyone', async () => {
    const w = await world({ 'a.txt': 'first' });
    await w.move('a.txt', 'b.txt').all();
    w.s3.put('a.txt', 'second');
    await w.sweepAll();
    expect(w.held()).toEqual({ 'a.txt': 'b.txt', 'a.txt//2': 'a.txt' });
    await w.move('a.txt', 'c.txt').all();
    await w.dispatch(w.event(S3_FILES_EVENT, { conflict: 'fail', files: [{ attachmentId: 'mine', name: 'a.txt', size: 'bytes of mine'.length }] }));
    await w.sweepAll();
    expect(w.held()).toEqual({ 'a.txt': 'b.txt', 'a.txt//2': 'c.txt', 'a.txt//3': 'a.txt' });
    expect([...w.drive.values()].map((item) => item.content)).toEqual(['first', 'second', 'mine']);
    // The same again is the same answer: nothing lands twice.
    w.changes.length = 0;
    await w.sweepAll();
    expect(w.changes).toEqual([]);
  });

  it('does so for a folder, and for a key whose file moved on or was deleted', async () => {
    const w = await world({ 'f/x.txt': 'one', 'a.txt': 'a' });
    await w.move('f', 'g', 'folder').all();
    w.s3.put('f/x.txt', 'two');
    await w.move('a.txt', 'b.txt').all();
    await w.move('b.txt', 'c.txt').all();
    w.s3.put('b.txt', 'new b');
    await w.sweepAll();
    expect(w.held()).toEqual({ 'f/': 'g', 'f/x.txt': 'g/x.txt', 'f///2': 'f', 'f/x.txt//2': 'f/x.txt', 'a.txt': 'c.txt', 'b.txt': 'b.txt' });
    await w.remove('c.txt').all();
    w.s3.put('c.txt', 'new c');
    await w.sweepAll();
    expect(w.held()).toMatchObject({ 'c.txt': 'c.txt' });
    expect(w.held()).not.toHaveProperty('a.txt');
  });

  it('leaves a half-made move to its next delivery, and after an hour takes the copy for a file of its own', async () => {
    const w = await world({ 'a.txt': 'a' });
    w.s3.faults.push((method) => method === 'DELETE');
    expect(isConnectorRefusal(await w.move('a.txt', 'b.txt').error())).toBe(false);
    await w.sweepAll();
    expect(w.held()).toEqual({ 'a.txt': 'a.txt' });
    w.later(MOVE_UNDER_WAY_MS + 1);
    await w.sweepAll();
    expect(w.held()).toEqual({ 'a.txt': 'a.txt', 'b.txt': 'b.txt' });
    // And from then on it is not this move's any more.
    expect(await w.move('a.txt', 'b.txt').error()).toMatchObject({ taken: true });
    expect(w.keys()).toEqual(['a.txt', 'b.txt']);
  });

  it('answers a delivery that comes again after it was done', async () => {
    const w = await world({ 'a.txt': 'a', 'f/x': 'x' });
    const file = w.move('a.txt', 'b.txt'), folder = w.move('f', 'g', 'folder');
    await file.all(); await folder.all();
    await w.sweepAll();
    w.changes.length = 0;
    await file.all(); await folder.all();
    expect(w.changes).toEqual([]);
    expect(w.keys()).toEqual(['b.txt', 'g/x']);
  });
});

describe('nothing Canopy does not know is lost', () => {
  it('refuses to delete what is new or has changed, and a folder that holds any of it, whole', async () => {
    const w = await world({ 'a.txt': 'a', 'f/1.txt': '1', 'f/2.txt': '2' });
    w.s3.put('a.txt', 'edited');
    w.s3.put('new.txt', 'new');
    w.s3.put('f/deep/unknown.txt', 'x');
    for (const run of [w.remove('a.txt'), w.remove('new.txt'), w.remove('f', 'folder')]) {
      const e = await run.error();
      expect(isConnectorRefusal(e)).toBe(true);
      expect(e!.message).toContain('not deleted');
      expect(w.asked('DELETE')).toBe(0);
    }
    expect(w.changes).toEqual([]);
    await w.sweepAll();
    await w.remove('f', 'folder').all();
    expect(w.keys()).toEqual(['a.txt', 'new.txt']);
  });

  it.each(['honour', 'ignore', 'reject'] as const)('with a server that would %s a condition: an edit just before the delete stops it', async (conditions) => {
    const w = await world({ 'a.txt': 'a' });
    w.s3.conditions = conditions;
    // Edited as the DELETE arrives; a server that ignores the condition can't be helped there, so before its look.
    const at = conditions === 'ignore' ? 'HEAD' : 'DELETE';
    w.s3.faults.push((method) => { if (method === at && w.s3.text('a.txt') === 'a') w.s3.put('a.txt', 'edited'); return false; });
    const e = await w.remove('a.txt').error();
    expect(e).toBeDefined();
    expect(w.s3.text('a.txt')).toBe('edited');
  });

  it.each(['honour', 'ignore', 'reject'] as const)('with a server that would %s a condition: every change works', async (conditions) => {
    const w = await world({ 'a.txt': 'a', 'f/x.txt': 'x', 'f/sub/y.txt': 'y' });
    w.s3.conditions = conditions;
    w.s3.restart();
    await w.move('a.txt', 'b.txt').all();
    await w.move('f', 'g', 'folder').all();
    expect(w.keys()).toEqual(['b.txt', 'g/sub/y.txt', 'g/x.txt']);
    await w.remove('g', 'folder').all();
    await w.remove('b.txt').all();
    expect(w.keys()).toEqual([]);
    expect(w.held()).toEqual({});
  });

  it('never copies over a file that appears at the new name, and keeps an original edited meanwhile', async () => {
    const w = await world({ 'a.txt': 'a', 'c.txt': 'c' });
    w.s3.faults.push((method, key) => { if (method === 'PUT' && key === 'b.txt') w.s3.put('b.txt', 'theirs'); return false; });
    expect(await w.move('a.txt', 'b.txt').error()).toBeDefined();
    expect([w.s3.text('a.txt'), w.s3.text('b.txt')]).toEqual(['a', 'theirs']);
    w.s3.faults.length = 0;
    let copied = false;
    w.s3.faults.push((method, key) => { if (method === 'PUT') copied = true; else if (copied && method === 'HEAD' && key === 'c.txt') { copied = false; w.s3.put('c.txt', 'edited'); } return false; });
    expect(await w.move('c.txt', 'd.txt').error()).toMatchObject({ message: expect.stringContaining('changed') });
    expect(w.s3.text('c.txt')).toBe('edited');
    expect(w.keys()).not.toContain('d.txt');
  });

  it('refuses a name that is taken, by a file or a folder, and says it is the name', async () => {
    const w = await world({ 'a.txt': 'a', 'b.txt': 'b', 'f/x': 'x', 'g/y': 'y' });
    for (const run of [w.move('a.txt', 'b.txt'), w.move('a.txt', 'f'), w.move('f', 'g', 'folder'), w.move('f', 'a.txt', 'folder'), w.run({ op: 'mkdir', path: 'a.txt' })]) {
      const e = await run.error();
      expect(isConnectorRefusal(e)).toBe(true);
      expect(e).toMatchObject({ taken: true });
    }
    expect(w.keys()).toEqual(['a.txt', 'b.txt', 'f/x', 'g/y']);
  });

  it('refuses a name that only differs in case where the server can’t tell them apart', async () => {
    const w = await world({ 'a.txt': 'a', 'f/x': 'x' });
    w.s3.foldsCase = true;
    expect(await w.move('a.txt', 'A.txt').error()).toMatchObject({ taken: true });
    expect(await w.move('f', 'F', 'folder').error()).toMatchObject({ taken: true });
    expect(w.keys()).toEqual(['a.txt', 'f/x']);
  });

  it('does not move a folder that is, or holds, one of the backup folders', async () => {
    const w = await world({ 'docs/tax/a.txt': 'a', 'docs/tax/2026/b.txt': 'b', 'other/c.txt': 'c' }, ['docs/tax']);
    for (const path of ['docs', 'docs/tax']) expect(await w.move(path, 'elsewhere', 'folder').error()).toMatchObject({ message: expect.stringContaining('backup folders') });
    await w.move('other', 'more', 'folder').all();
    await w.move('docs/tax/2026', 'docs/tax/2025', 'folder').all();
    expect(w.keys()).toEqual(['docs/tax/2025/b.txt', 'docs/tax/a.txt', 'more/c.txt']);
  });
});

describe('a move that can’t be finished', () => {
  it.each([['file', 'a.txt', 'b.txt'], ['folder', 'f', 'g']])('is undone when the storage will not delete the original (%s)', async (kind, from, to) => {
    const w = await world({ 'a.txt': 'a', 'f/x.txt': 'x', 'f/y.txt': 'y' });
    const keys = w.keys();
    // The copy may be removed; only the original may not.
    w.through(async (url, init) => ((init as { method?: string } | undefined)?.method === 'DELETE' && /\/(a\.txt|f\/)/.test(url) ? new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 }) : w.s3.fetch(url, init)));
    expect(await w.move(from, to, kind).error()).toBeDefined();
    expect(w.keys()).toEqual(keys);
    expect(w.journal.get('s3:moves')).toEqual({});
    await w.sweepAll();
    expect(w.held()).toEqual({ 'a.txt': 'a.txt', 'f/': 'f', 'f/x.txt': 'f/x.txt', 'f/y.txt': 'f/y.txt' });
  });

  it('says so when its copy has to stay, and that a bare 500 can mean missing rights', async () => {
    const w = await world({ 'a.txt': 'a' });
    w.s3.failing = ['DELETE'];
    const e = await w.move('a.txt', 'b.txt').error();
    expect(e!.message).toContain('may not change files');
    expect(w.s3.text('a.txt')).toBe('a');
    w.s3.failing = ['PUT', 'DELETE'];
    for (const run of [w.remove('a.txt'), w.move('a.txt', 'c.txt')]) expect((await run.error())!.message).toContain('may not change files');
    expect(w.s3.text('a.txt')).toBe('a');
    expect(w.changes).toEqual([]);
  });

  describe('a folder the storage keeps as an empty file (rclone serve s3 before 1.76)', () => {
    const asFile = async () => {
      const w = await world({ 'img.heic': 'pic', 'f/x.txt': 'x', Test: '' });
      w.s3.onDisk = true;
      // It deletes whatever If-Match says, so Canopy removes nothing there.
      w.s3.conditions = 'ignore';
      return w;
    };
    const plain = (e: Error | undefined, folder: string) => {
      expect(e).toBeDefined();
      expect(isConnectorRefusal(e)).toBe(true);
      expect(e!.message).toMatch(new RegExp(`'${folder}' as an empty file|file called '${folder}' where this folder should be`));
      expect(e!.message).not.toContain('may not change files');
    };

    it('refuses a file move into it by naming the folder, and leaves the file where it was', async () => {
      const w = await asFile();
      plain(await w.move('img.heic', 'Test/img.heic').error(), 'Test');
      expect(w.s3.text('img.heic')).toBe('pic');
      expect(w.keys()).not.toContain('Test/img.heic');
    });

    it('refuses a folder move into it', async () => {
      const w = await asFile();
      plain(await w.move('f', 'Test/f', 'folder').error(), 'Test');
      expect(w.s3.text('f/x.txt')).toBe('x');
    });

    it('finds the empty file anywhere on the way down', async () => {
      const w = await asFile();
      plain(await w.move('img.heic', 'Test/deeper/img.heic').error(), 'Test');
    });

    it('does not guess when the parent is a real folder: a bare 500 there is still the rights hint', async () => {
      const w = await world({ 'img.heic': 'pic', 'f/x.txt': 'x' });
      w.s3.failing = ['PUT'];
      expect((await w.move('img.heic', 'f/img.heic').error())!.message).toContain('may not change files');
    });
  });

  it('carries on after a lost answer, at any point of a folder move, with nothing lost', async () => {
    for (let at = 0; at < 14; at++) {
      const w = await world({ 'f/': '', 'f/x.txt': 'x', 'f/s/y.txt': 'y' });
      let n = 0;
      w.through(async (url, init) => { const answer = await w.s3.fetch(url, init); if (n++ === at) throw new Error('connection reset'); return answer; });
      const move = w.move('f', 'g', 'folder');
      await move.error();
      w.through(w.s3.fetch);
      await move.all();
      expect(w.keys()).toEqual(['g/', 'g/s/y.txt', 'g/x.txt']);
      expect([w.s3.text('g/x.txt'), w.s3.text('g/s/y.txt')]).toEqual(['x', 'y']);
      await w.sweepAll();
      expect(w.held()).toEqual({ 'f/': 'g', 'f/s/': 'g/s', 'f/x.txt': 'g/x.txt', 'f/s/y.txt': 'g/s/y.txt' });
    }
  });

  it('recognises its copy of a file uploaded in parts, whose ETag is another', async () => {
    const w = await world();
    w.s3.putInParts('big.bin', 'in parts'); w.s3.putInParts('f/x', 'too');
    await w.sweepAll();
    w.s3.faults.push((method) => method === 'DELETE');
    const move = w.move('big.bin', 'moved.bin');
    await move.error();
    await move.all();
    await w.move('f', 'g', 'folder').all();
    expect(w.keys()).toEqual(['g/x', 'moved.bin']);
  });
});

describe('a folder', () => {
  it(`moves with ${MAX_MOVE_OBJECTS} objects inside what a call may ask, and is refused with one more`, async () => {
    const files = Object.fromEntries(Array.from({ length: MAX_MOVE_OBJECTS }, (_, i) => [`f/${String(i).padStart(2, '0')}.txt`, `${i}`]));
    const w = await world(files);
    const move = w.move('f', 'g', 'folder');
    expect(await move.once()).toEqual({ more: true });
    expect(w.s3.calls.length).toBeLessThan(90);
    expect(w.keys()).toHaveLength(80);
    expect(await move.once()).toEqual({ more: false });
    expect(w.s3.calls.length).toBeLessThan(90);
    expect(w.keys().every((key) => key.startsWith('g/'))).toBe(true);
    w.s3.put('g/one-more', '');
    expect(await w.move('g', 'h', 'folder').error()).toMatchObject({ message: expect.stringContaining('more than 40') });
    expect(w.keys()).toHaveLength(41);
  });

  it('is deleted in parts, also on a server that goes on listing what is gone', async () => {
    const n = DELETES_PER_CALL * 2 + 5;
    const w = await world({ 'f/': '', ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`f/${i}.txt`, `${i}`])) });
    w.s3.cache();
    const remove = w.remove('f', 'folder');
    expect(await remove.once()).toEqual({ more: true });
    expect(w.s3.calls.length).toBeLessThan(90);
    expect(await remove.all()).toBe(2);
    expect(w.keys()).toEqual([]);
    expect(w.held()).toEqual({});
  });

  it('is made where nothing has its name, shows at once, and a listing without it does not take it away', async () => {
    const w = await world({ 'a.txt': 'a' });
    w.s3.cache();
    await w.run({ op: 'mkdir', path: 'new' }).all();
    expect(w.changes).toMatchObject([{ change: 'upsert', kind: 'folder', path: 'new' }]);
    await w.sweepAll();
    expect(w.held()).toEqual({ 'a.txt': 'a.txt', 'new/': 'new' });
    await w.run({ op: 'mkdir', path: 'new' }).all();
    // Canopy's alone until a file is put in it.
    expect(w.keys()).toEqual(['a.txt']);
  });
});

it.each([false, true])('a server that lists what is gone for minutes shows no deleted or moved file again (HEAD as well: %s)', async (heads) => {
  const w = await world({ 'a.txt': 'a', 'b.txt': 'b', 'f/x.txt': 'x' });
  w.s3.cache(heads);
  await w.remove('a.txt').all();
  if (!heads) { await w.move('b.txt', 'c.txt').all(); await w.move('f', 'g', 'folder').all(); }
  const held = heads ? { 'b.txt': 'b.txt', 'f/': 'f', 'f/x.txt': 'f/x.txt' } : { 'b.txt': 'c.txt', 'f/': 'g', 'f/x.txt': 'g/x.txt' };
  await w.sweepAll();
  expect(w.held()).toEqual(held);
  w.s3.cached = null;
  // What is put there afterwards is new, and shows.
  w.s3.put('a.txt', 'again');
  await w.sweepAll();
  expect(w.drive.get('a.txt')).toEqual({ path: 'a.txt', content: 'again' });
  w.later(STALE_LISTING_MS + 1);
  await w.sweepAll();
  expect(w.held()).toEqual({ ...held, 'a.txt': 'a.txt' });
});

it('keeps no bytes in Canopy for a change: nothing is uploaded but what the sync read before', async () => {
  const w = await world({ 'a.txt': 'a', 'f/x.txt': 'x' }, []);
  let uploads = 0;
  const upload = w.ctx.attachments.upload;
  Object.assign(w.ctx.attachments, { upload: (input: never) => { uploads++; return upload(input); } });
  await w.move('a.txt', 'b.txt').all();
  await w.move('f', 'g', 'folder').all();
  await w.sweepAll();
  expect(uploads).toBe(0);
  expect(w.held()).toEqual({ 'a.txt': 'b.txt', 'f/': 'g', 'f/x.txt': 'g/x.txt' });
});
