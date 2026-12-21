/**
 * Folders that are made in Canopy first, and deletes that can be undone or were not confirmed for what
 * is there now, in a space whose files live in a bucket. The drive, the
 * connector and the app's uploads are the real ones; only the bucket and the relay are fake.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHANGE_GIVEN_UP_MS, connectorOf, DRIVE_PERM, ROOT_FOLDER_ID } from '@canopy/scope-drive';
import { DELETE_CONFIRMED, DELETE_UNDOABLE, UNDO_MS, type SourceChange } from '@canopy/scope-drive/spec/model';
import { waiting } from '../src/source-changes';
import { world } from './source-world';

vi.setConfig({ testTimeout: 30_000 });
type Answer = { id: string; name: string; path?: string; change?: SourceChange };

describe('what a sync does about a folder the storage has never seen', () => {
  // Made before the space was connected, so nothing says the storage has it: true of the drive as it was.
  const before = async () => {
    const w = await world('s3', { backup: [''] });
    w.s3.put('a.txt', 'a');
    const trip = await w.scope.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Trip' });
    await w.connect();
    const folders = async () => (await w.scope.invoke<{ entries: { id: string; name: string }[] }>('drive/list-folders', { folderId: ROOT_FOLDER_ID })).entries.map(({ id, name }) => ({ id, name }));
    return { ...w, trip: trip.id, folders };
  };

  it('leaves it alone, pass after pass, for as long as it takes', async () => {
    const w = await before();
    for (let n = 0; n < 4; n++) { await w.sweep(); w.clock.now += 15 * 60_000; }
    expect(await w.folders()).toEqual([{ id: w.trip, name: 'Trip' }]);
  });

  it('takes up our row when a folder by its path turns up there, also from a listing that was minutes old', async () => {
    const w = await before();
    w.s3.cache(true);
    w.s3.put('Trip/theirs.txt', 'theirs');
    await w.sweep(); w.clock.now += 8 * 60_000; await w.sweep();
    expect(await w.folders()).toEqual([{ id: w.trip, name: 'Trip' }]);
    w.s3.cached = null;
    await w.sweep();
    expect(await w.folders()).toEqual([{ id: w.trip, name: 'Trip' }]);
    expect((await w.list(w.trip)).map((f) => f.name)).toEqual(['theirs.txt']);
  });
});

/** A connected space that has read what is in its bucket. */
async function space(files: Record<string, string> = {}, options: { backup?: string[] } = {}) {
  const w = await world('s3', { backup: options.backup ?? [''] });
  for (const [key, text] of Object.entries(files)) w.s3.put(key, text);
  await w.connect(); await w.sweep();
  w.s3.calls.length = 0;
  const invoke = (op: string, input: object) => w.scope.invoke<Answer>(`drive/${op}`, input);
  const changes = async () => (await w.scope.invoke<{ changes: SourceChange[] }>('drive/source-changes', {})).changes;
  const make = (name: string, parentId: string = ROOT_FOLDER_ID) => invoke('create-folder', { parentId, name });
  const folders = async (folderId: string = ROOT_FOLDER_ID) => (await w.scope.invoke<{ entries: { id: string; name: string }[] }>('drive/list-folders', { folderId })).entries.map(({ id, name }) => ({ id, name }));
  const contents = (folderId: string) => w.scope.invoke<{ files: number; here: boolean; seen: string }>('drive/folder-contents', { folderId });
  const remove = async (folderId: string) => invoke('delete-folder', { folderId, confirm: DELETE_CONFIRMED, seen: (await contents(folderId)).seen });
  const keys = () => [...w.s3.objects.keys()].sort();
  /** Deliver with the bucket refusing every write, and every look at one key (a new folder only looks). */
  const deny = (status: number) => {
    const real = w.s3.fetch;
    Object.assign(w.ctx, { fetch: async (url: string, init?: { method?: string }) => (init?.method === 'HEAD' ? new Response(null, { status })
      : init?.method === 'PUT' || init?.method === 'DELETE' ? new Response(`<Error><Code>SlowDown</Code><Message>not allowed</Message></Error>`, { status }) : real(url, init)) });
    return () => { Object.assign(w.ctx, { fetch: real }); };
  };
  /** Run `during` while the next write, or look at one key, is on its way to the bucket. */
  const inFlight = (during: () => Promise<unknown>) => {
    const real = w.s3.fetch;
    Object.assign(w.ctx, { fetch: async (url: string, init?: { method?: string }) => {
      if (init?.method === 'PUT' || init?.method === 'HEAD') { Object.assign(w.ctx, { fetch: real }); await during(); }
      return real(url, init);
    } });
  };
  return { ...w, invoke, changes, make, folders, contents, remove, keys, deny, inFlight };
}

describe('a new folder is here at once', () => {
  it('with an id of its own that stays, and takes a file and a folder before the storage has heard of it', async () => {
    const w = await space({ 'a.txt': 'a' });
    const trip = await w.make(' Trip ');
    expect(trip).toMatchObject({ name: 'Trip', path: 'Trip', change: { op: 'create-folder', state: 'sending', entityId: trip.id } });
    expect(await w.folders()).toEqual([{ id: trip.id, name: 'Trip' }]);
    const { file } = await w.upload('IMG_1.jpg', 'one', trip.id, 'refuse');
    const beach = await w.make('Beach', trip.id);
    await w.upload('IMG_2.jpg', 'two', beach.id, 'refuse');
    expect(w.keys()).toEqual(['a.txt']);
    await w.settle();
    // No folder is written: each reaches the storage with its first file.
    expect(w.keys()).toEqual(['Trip/Beach/IMG_2.jpg', 'Trip/IMG_1.jpg', 'a.txt']);
    expect(await w.changes()).toEqual([]);
    expect([await w.folders(), await w.folders(trip.id)]).toEqual([[{ id: trip.id, name: 'Trip' }], [{ id: beach.id, name: 'Beach' }]]);
    expect((await w.list(trip.id)).map((f) => f.id)).toEqual([file.id]);
  });

  it('and stays when the storage makes none: it says so, can be tried again, and is made by its first file', async () => {
    const w = await space();
    const allow = w.deny(503);
    const trip = await w.make('Trip');
    await w.deliver();
    expect(await w.changes()).toMatchObject([{ state: 'sending', error: expect.any(String) }]);
    w.clock.now += CHANGE_GIVEN_UP_MS + 1;
    const [change] = await w.changes();
    expect(change).toMatchObject({ state: 'failed', canRetry: true, taken: false, entityId: trip.id });
    await w.sweep();
    expect(await w.folders()).toEqual([{ id: trip.id, name: 'Trip' }]);
    expect((await w.invoke('answer-source-change', { changeId: change!.id, answer: 'retry' }))).toMatchObject({ change: { state: 'sending', entityId: trip.id } });
    await w.deliver();
    await w.invoke('answer-source-change', { changeId: (await w.changes())[0]!.id, answer: 'dismiss' });
    allow();
    await w.settle();
    expect([w.keys(), await w.changes(), await w.folders()]).toEqual([[], [], [{ id: trip.id, name: 'Trip' }]]);
    await w.upload('a.jpg', 'a', trip.id, 'refuse');
    await w.settle();
    expect(w.keys()).toEqual(['Trip/a.jpg']);
    expect((await w.contents(trip.id)).here).toBe(false);
  });

  it('is kept by every sync until the storage has it, however long that takes', async () => {
    const w = await space({ 'a.txt': 'a' });
    const allow = w.deny(503), trip = await w.make('Trip');
    for (let n = 0; n < 4; n++) { await w.deliver(); await w.sweep(); w.clock.now += 15 * 60_000; }
    expect(await w.folders()).toEqual([{ id: trip.id, name: 'Trip' }]);
    expect(await w.changes()).toMatchObject([{ state: 'failed', canRetry: true }]);
    allow();
    // What is delivered after it was given up on makes nothing.
    await w.deliver();
    expect(w.keys()).toEqual(['a.txt']);
  });

  it('also where the storage lists it late, and lists it still after it is gone', async () => {
    const w = await space({ 'a.txt': 'a' });
    w.s3.cache(true);
    const trip = await w.make('Trip');
    await w.deliver();
    for (let n = 0; n < 3; n++) { await w.sweep(); w.clock.now += 3 * 60_000; }
    expect(await w.folders()).toEqual([{ id: trip.id, name: 'Trip' }]);
    w.s3.cached = null;
    await w.settle();
    expect(await w.folders()).toEqual([{ id: trip.id, name: 'Trip' }]);
  });

  it('is not made here where the source has to make it: that is each connector’s to declare', () => {
    expect(connectorOf('canopy.s3').changes).toMatchObject({ newFolders: 'here-first' });
    for (const provider of ['canopy.a3doc', 'canopy.qonto', 'nobody']) expect(connectorOf(provider).changes?.newFolders).toBeUndefined();
  });
});

describe('while only Canopy has the folder', () => {
  it('it is renamed, moved and deleted here: the storage is asked for nothing but the folder at its last place', async () => {
    const w = await space({ 'Docs/a.txt': 'a' });
    const docs = await w.folderAt('Docs'), trip = await w.make('Trip'), inner = await w.make('Beach', trip.id);
    const renamed = await w.invoke('rename-folder', { folderId: trip.id, name: 'Holiday' });
    expect(renamed).toMatchObject({ id: trip.id, name: 'Holiday', path: 'Holiday' });
    expect(renamed.change).toBeUndefined();
    expect((await w.invoke('move-folder', { folderId: trip.id, parentId: docs })).change).toBeUndefined();
    const gone = await w.make('Gone');
    expect(await w.remove(gone.id)).toEqual({ id: gone.id });
    expect(await w.folders()).toEqual([{ id: docs, name: 'Docs' }]);
    expect((await w.asks()).map((e) => (e.payload as { request: { op: string } }).request.op)).not.toContain('move');
    await w.settle();
    expect(w.keys()).toEqual(['Docs/a.txt']);
    expect([await w.folderAt('Docs/Holiday'), await w.folderAt('Docs/Holiday/Beach')]).toEqual([trip.id, inner.id]);
    expect(await w.changes()).toEqual([]);
  });

  it('access follows it when it moves', async () => {
    const w = await space({ 'Docs/a.txt': 'a' });
    const friend = await w.person(), trip = await w.make('Trip');
    await friend.grant(DRIVE_PERM.read, 'folder', await w.folderAt('Docs'));
    await expect(friend.scope.invoke('drive/list-folder', { folderId: trip.id })).rejects.toThrow();
    await w.invoke('move-folder', { folderId: trip.id, parentId: await w.folderAt('Docs') });
    await friend.scope.invoke('drive/list-folder', { folderId: trip.id });
  });

  it.each(['rename-folder', 'move-folder', 'delete-folder'] as const)('%s waits while the storage is making it right then, and goes through after', async (op) => {
    const w = await space({ 'Docs/a.txt': 'a' });
    const trip = await w.make('Trip'), docs = await w.folderAt('Docs');
    const ask = async () => (op === 'delete-folder' ? w.remove(trip.id) : w.invoke(op, { folderId: trip.id, ...(op === 'rename-folder' ? { name: 'Holiday' } : { parentId: docs }) }));
    let refused: unknown;
    w.inFlight(async () => { refused = await ask().catch((e: Error) => e.message); });
    await w.deliver();
    expect(refused).toBe("'Trip' is being made on the storage right now. Try again in a moment.");
    expect(w.keys()).toEqual(['Docs/a.txt']);
    // The connector holds it now, so now it is the connector that changes it, still without a write.
    expect((await ask()).change).toMatchObject({ state: 'sending' });
    await w.settle();
    expect(w.keys()).toEqual(['Docs/a.txt']);
    expect((await w.folders()).some((f) => f.name === 'Trip')).toBe(false);
  });

  it('and one whose making began and was never heard of again is not stuck for ever', async () => {
    const w = await space();
    const trip = await w.make('Trip'), [ask] = await w.asks();
    await w.ctx.invoke('drive/source-write-journal', { key: `change:${(ask!.payload as { changeId: string }).changeId}` });
    await expect(w.invoke('rename-folder', { folderId: trip.id, name: 'Holiday' })).rejects.toThrow('right now');
    w.clock.now += 6 * 60_000;
    expect((await w.invoke('rename-folder', { folderId: trip.id, name: 'Holiday' })).change).toBeUndefined();
    await w.settle();
    expect(w.keys()).toEqual([]);
    expect((await w.folders()).map((f) => f.name)).toEqual(['Holiday']);
  });

  it('a file on its way into it holds it where it is, and then goes with it', async () => {
    const w = await space({}, { backup: [] });
    const trip = await w.make('Trip'), { file } = await w.upload('a.jpg', 'one', trip.id, 'refuse');
    await expect(w.invoke('rename-folder', { folderId: trip.id, name: 'Holiday' })).rejects.toThrow('still on its way');
    await expect(w.remove(trip.id)).rejects.toThrow('still on its way');
    await w.settle();
    expect((await w.invoke('rename-folder', { folderId: trip.id, name: 'Holiday' })).change).toMatchObject({ state: 'sending' });
    await w.settle();
    expect(w.keys()).toEqual(['Holiday/a.jpg']);
    expect((await w.list(trip.id)).map((f) => f.id)).toEqual([file.id]);
  });

  it('a file that failed to get there is sent to the new place, once, and never to the old', async () => {
    const w = await space();
    const allow = w.deny(503), trip = await w.make('Trip'), { file } = await w.upload('a.jpg', 'one', trip.id, 'refuse');
    await w.deliver();
    expect(await w.send(file.id)).toMatchObject({ state: 'failed' });
    // Canopy has the only copy, so the folder can't go with it.
    await expect(w.remove(trip.id)).rejects.toThrow('only in Canopy');
    await w.invoke('rename-folder', { folderId: trip.id, name: 'Holiday' });
    allow();
    // The platform still has the first request for each.
    await w.settle();
    expect(w.keys()).toEqual(['Holiday/a.jpg']);
    expect([await w.send(file.id), await w.text(file.id)]).toEqual([null, 'one']);
  });

  it('an assistant can’t delete it, and nobody can without having said yes', async () => {
    const w = await space(), trip = await w.make('Trip');
    await expect(w.invoke('delete-folder', { folderId: trip.id })).rejects.toThrow('Nothing was deleted');
    expect(await w.folders()).toHaveLength(1);
  });
});

describe('a name that turns out to be taken on the storage', () => {
  it('by a file: nothing is overwritten, the folder says so, and another name takes what is in it along', async () => {
    const w = await space();
    w.s3.put('Trip', 'a file called Trip');
    const trip = await w.make('Trip');
    await w.deliver();
    const [change] = await w.changes();
    expect(change).toMatchObject({ state: 'failed', taken: true, canRetry: true, made: false, entityId: trip.id, error: expect.stringContaining('already exists') });
    expect(w.s3.text('Trip')).toBe('a file called Trip');
    // A file is put in before anyone has looked at the note, and has not left yet.
    const { file } = await w.upload('a.jpg', 'one', trip.id, 'refuse');
    await expect(w.invoke('answer-source-change', { changeId: change!.id, answer: 'retry', name: 'Holiday' })).rejects.toThrow('still on its way');
    expect(await w.changes()).toEqual([change]);
    await w.settle();
    // Beside the other file: neither is lost. The folder is on the storage now, so it is renamed there.
    expect(w.keys()).toEqual(['Trip', 'Trip/a.jpg']);
    expect(await w.changes()).toEqual([]);
    await w.invoke('rename-folder', { folderId: trip.id, name: 'Holiday' });
    await w.settle();
    expect(w.keys()).toEqual(['Holiday/a.jpg', 'Trip']);
    expect([w.s3.text('Trip'), await w.text(file.id)]).toEqual(['a file called Trip', 'one']);
  });

  it('and the other name given straight from the note makes it there', async () => {
    const w = await space();
    w.s3.put('Trip', 'theirs');
    const trip = await w.make('Trip');
    await w.deliver();
    await w.invoke('answer-source-change', { changeId: (await w.changes())[0]!.id, answer: 'retry', name: 'Holiday' });
    await w.settle();
    expect([w.keys(), await w.changes(), await w.folderAt('Holiday')]).toEqual([['Trip'], [], trip.id]);
  });

  it('by a folder with things in it: they are one folder, nothing in it is touched, and it is said until put away', async () => {
    const w = await space();
    w.s3.put('Trip/theirs.txt', 'theirs');
    const trip = await w.make('Trip');
    const { file } = await w.upload('mine.txt', 'mine', trip.id, 'refuse');
    await w.deliver();
    const [note] = await w.changes();
    expect(note).toMatchObject({ state: 'failed', made: true, canRetry: false, taken: false, error: expect.stringContaining("already had a folder called 'Trip'") });
    await w.settle();
    expect(await w.folders()).toEqual([{ id: trip.id, name: 'Trip' }]);
    expect((await w.list(trip.id)).map((f) => f.name).sort()).toEqual(['mine.txt', 'theirs.txt']);
    expect([w.s3.text('Trip/theirs.txt'), await w.text(file.id)]).toEqual(['theirs', 'mine']);
    expect(await w.changes()).toEqual([note]);
    await w.invoke('answer-source-change', { changeId: note!.id, answer: 'dismiss' });
    expect(await w.changes()).toEqual([]);
  });

  it('a folder that could not be looked into is not made half-way', async () => {
    const w = await space();
    const trip = await w.make('Trip'), real = w.s3.fetch;
    // The bucket takes writes and answers no listing.
    Object.assign(w.ctx, { fetch: async (url: string, init?: { method?: string }) => (url.includes('list-type') ? new Response('<Error><Code>SlowDown</Code></Error>', { status: 503 }) : real(url, init)) });
    await w.deliver();
    expect(w.keys()).toEqual([]);
    Object.assign(w.ctx, { fetch: real });
    await w.invoke('rename-folder', { folderId: trip.id, name: 'Tour' });
    await w.settle();
    expect(w.keys()).toEqual([]);
    expect((await w.folders()).map((f) => f.name)).toEqual(['Tour']);
  });

  it('and a file there by the name of one put in it is never written over', async () => {
    const w = await space();
    w.s3.put('Trip/a.jpg', 'theirs');
    const trip = await w.make('Trip'), { file } = await w.upload('a.jpg', 'mine', trip.id, 'refuse');
    await w.settle();
    expect(w.s3.text('Trip/a.jpg')).toBe('theirs');
    expect(await w.versions(file.id)).toBe(2);
    expect(await w.send(file.id)).toMatchObject({ state: 'failed' });
  });
});

describe('a folder on the storage, changed around one that is not there yet', () => {
  it('is not moved while the folder in it is on its way, and takes it along after', async () => {
    const w = await space({ 'Docs/a.txt': 'a' });
    const docs = await w.folderAt('Docs'), inner = await w.make('New', docs);
    await expect(w.invoke('rename-folder', { folderId: docs, name: 'Papers' })).rejects.toThrow('being changed on the storage');
    await w.deliver();
    await w.invoke('rename-folder', { folderId: docs, name: 'Papers' });
    await w.settle();
    expect(w.keys()).toEqual(['Papers/a.txt']);
    expect(await w.folderAt('Papers/New')).toBe(inner.id);
  });

  it('takes one along that could not be made, which then can still be', async () => {
    const w = await space({ 'Docs/a.txt': 'a' });
    const docs = await w.folderAt('Docs'), allow = w.deny(503), inner = await w.make('New', docs);
    await w.deliver(); allow();
    w.clock.now += CHANGE_GIVEN_UP_MS + 1;
    await w.invoke('rename-folder', { folderId: docs, name: 'Papers' });
    await w.deliver();
    expect(await w.folderAt('Papers/New')).toBe(inner.id);
    await w.invoke('answer-source-change', { changeId: (await w.changes())[0]!.id, answer: 'retry' });
    await w.settle();
    expect(w.keys()).toEqual(['Papers/a.txt']);
  });

  it('is not tried again at a place that is being left, and a request from before is not made there', async () => {
    const w = await space({ 'Docs/a.txt': 'a' });
    const docs = await w.folderAt('Docs'), allow = w.deny(503);
    await w.make('New', docs);
    await w.deliver(); allow();
    w.clock.now += CHANGE_GIVEN_UP_MS + 1;
    const again = async () => w.invoke('answer-source-change', { changeId: (await w.changes()).find((c) => c.op === 'create-folder')!.id, answer: 'retry' });
    await w.invoke('rename-folder', { folderId: docs, name: 'Papers' });
    await expect(again()).rejects.toThrow('being changed on the storage');
    await w.deliver();
    await again();
    await w.settle();
    expect(w.keys()).toEqual(['Papers/a.txt']);
  });

  it('a folder its first file made there is not held up by the marker that failed', async () => {
    const w = await space(), trip = await w.make('Trip'), allow = w.deny(503);
    await w.deliver(); allow();
    w.s3.put('Trip/theirs.txt', 'theirs');
    await w.sweep();
    expect(await w.changes()).toEqual([]);
    await w.invoke('rename-folder', { folderId: trip.id, name: 'Tour' });
    await w.settle();
    expect(w.keys()).toEqual(['Tour/theirs.txt']);
    expect(await w.folders()).toEqual([{ id: trip.id, name: 'Tour' }]);
  });

  it('a file moves into a new one before the storage has it', async () => {
    const w = await space({ 'a.txt': 'a' });
    const trip = await w.make('Trip'), [a] = await w.list();
    await w.invoke('move-file', { fileId: a!.id, folderId: trip.id });
    await w.settle();
    expect(w.keys()).toEqual(['Trip/a.txt']);
    expect((await w.list(trip.id)).map((f) => f.id)).toEqual([a!.id]);
  });
});

describe('a folder delete that failed and is tried again', () => {
  const failed = async () => {
    const w = await space({ 'Docs/a.txt': 'a', 'b.txt': 'b' });
    const docs = await w.folderAt('Docs'), allow = w.deny(503), { seen } = await w.contents(docs);
    await w.invoke('delete-folder', { folderId: docs, confirm: DELETE_CONFIRMED, seen });
    await w.deliver(); allow();
    w.clock.now += CHANGE_GIVEN_UP_MS + 1;
    const [change] = await w.changes();
    expect(change).toMatchObject({ op: 'delete', state: 'failed', canRetry: true });
    const again = (input: object) => w.invoke('answer-source-change', { changeId: change!.id, answer: 'retry', ...input });
    return { w, docs, seen, change: change!, again };
  };

  it('needs a look at what it holds now', async () => {
    const { w, seen, change, again } = await failed();
    await expect(again({ seen })).rejects.toThrow('a person has to do it');
    await expect(again({ confirm: DELETE_CONFIRMED })).rejects.toThrow('Look at what');
    expect(await w.changes()).toEqual([change]);
    await again({ confirm: DELETE_CONFIRMED, seen });
    await w.settle();
    expect(w.keys()).toEqual(['b.txt']);
  });

  it('is refused when a file came in since, and takes it only once that was confirmed too', async () => {
    const { w, docs, seen, again } = await failed();
    await w.upload('new.txt', 'new', docs, 'refuse');
    await w.settle();
    await expect(again({ confirm: DELETE_CONFIRMED, seen })).rejects.toThrow('holds something else than when you confirmed');
    expect(w.keys()).toEqual(['Docs/a.txt', 'Docs/new.txt', 'b.txt']);
    const now = await w.contents(docs);
    expect(now).toMatchObject({ files: 2 });
    await again({ confirm: DELETE_CONFIRMED, seen: now.seen });
    await w.settle();
    expect(w.keys()).toEqual(['b.txt']);
  });

  it('and a first one is refused the same way, also when the sync brings the file in after the yes', async () => {
    const w = await space({ 'Docs/a.txt': 'a' });
    const docs = await w.folderAt('Docs'), { seen } = await w.contents(docs);
    await w.make('In', docs);
    await w.deliver();
    await expect(w.invoke('delete-folder', { folderId: docs, confirm: DELETE_CONFIRMED, seen })).rejects.toThrow('holds something else');
    await w.remove(docs);
    w.clock.now += 1_000;
    w.s3.put('Docs/new.txt', 'new');
    await w.sweep();
    await w.deliver();
    expect(w.keys()).toContain('Docs/new.txt');
    expect(await w.changes()).toMatchObject([{ state: 'failed', canRetry: true, error: expect.stringContaining('was added') }]);
  });
});

describe('a folder delete takes what was confirmed and no more', () => {
  it.each([['an empty folder', 'Docs/New/', ''], ['a file, in the same instant', 'Docs/new.txt', 'new']])('%s that the sync brings in stops it', async (_, key, text) => {
    const w = await space({ 'Docs/a.txt': 'a' });
    await w.remove(await w.folderAt('Docs'));
    w.s3.put(key, text);
    await w.sweep();
    await w.deliver();
    expect(w.keys()).toEqual(['Docs/a.txt', key].sort());
    expect(await w.changes()).toMatchObject([{ state: 'failed', canRetry: true, error: expect.stringContaining('was added') }]);
  });

  it('one too big for a single delivery still goes, whole', async () => {
    const w = await space(Object.fromEntries(Array.from({ length: 60 }, (_, n) => [`Docs/${n}.txt`, String(n)])));
    await w.remove(await w.folderAt('Docs'));
    await w.settle();
    expect([w.keys(), await w.changes(), await w.folders()]).toEqual([[], [], []]);
  });
});

describe('one file deleted with an Undo', () => {
  const real = waiting.sleep;
  afterEach(() => { waiting.sleep = real; });
  /** The delivery's wait passes on the space's clock; `during` runs in the middle of it. */
  const start = async (during?: (w: Awaited<ReturnType<typeof space>>, id: string) => Promise<unknown>, files: Record<string, string> = { 'a.txt': 'a' }) => {
    const w = await space(files), [a] = await w.list();
    const waited: number[] = [];
    waiting.sleep = async (ms) => { waited.push(ms); w.clock.now += ms / 2; await during?.(w, a!.id); expect(w.s3.calls).toEqual([]); w.clock.now += ms / 2; };
    const remove = () => w.invoke('trash-file', { fileId: a!.id, confirm: DELETE_UNDOABLE });
    const undo = async () => w.invoke('answer-source-change', { changeId: (await w.changes())[0]!.id, answer: 'dismiss' });
    return { w, a: a!, waited, remove, undo };
  };

  it('asks nothing of the storage until the time is over, and then deletes', async () => {
    const { w, a, waited, remove } = await start();
    expect((await remove()).change).toMatchObject({ op: 'delete', state: 'sending', undo: true });
    await w.deliver();
    expect(waited).toEqual([UNDO_MS]);
    expect(w.keys()).toEqual([]);
    expect((await w.scope.invoke<{ entries: { id: string }[] }>('drive/list-trash', {})).entries.map((f) => f.id)).toEqual([a.id]);
    expect(await w.changes()).toEqual([]);
  });

  it('an Undo in that time keeps the file, and the storage never hears of it', async () => {
    const { w, a, remove, undo } = await start(async (w) => { await w.invoke('answer-source-change', { changeId: (await w.changes())[0]!.id, answer: 'dismiss' }); });
    await remove();
    await w.deliver();
    expect([w.keys(), w.s3.calls, await w.changes(), (await w.list()).map((f) => f.id)]).toEqual([['a.txt'], [], [], [a.id]]);
    // And before any delivery began.
    await remove(); await undo();
    await w.deliver();
    expect([w.keys(), w.s3.calls]).toEqual([['a.txt'], []]);
  });

  it('a delivery that comes late waits no more, and an Undo still works until it has begun', async () => {
    const { w, waited, remove, undo } = await start();
    await remove();
    w.clock.now += 60_000;
    await undo();
    await remove();
    w.clock.now += UNDO_MS;
    await w.deliver();
    expect([w.keys(), waited]).toEqual([[], []]);
  });

  it('an Undo after the storage was asked is refused, never half done', async () => {
    const { w, remove, undo } = await start();
    await remove();
    let answer: unknown;
    const fetch = w.s3.fetch;
    Object.assign(w.ctx, { fetch: async (url: string, init?: { method?: string }) => { if (init?.method === 'DELETE') answer = await undo().catch((e: Error) => e.message); return fetch(url, init); } });
    await w.deliver();
    expect(answer).toBe("It is too late to undo: 'a.txt' is being deleted from the storage.");
    expect([w.keys(), await w.changes()]).toEqual([[], []]);
  });

  it('nor is one while a second delivery is at it, after a first that failed', async () => {
    const { w, remove, undo } = await start();
    await remove();
    const allow = w.deny(503);
    await w.deliver(); allow();
    expect(await w.changes()).toMatchObject([{ state: 'sending', error: expect.any(String) }]);
    let answer: unknown;
    const fetch = w.s3.fetch;
    Object.assign(w.ctx, { fetch: async (url: string, init?: { method?: string }) => { if (init?.method === 'DELETE') answer = await undo().catch((e: Error) => e.message); return fetch(url, init); } });
    await w.settle();
    expect(answer).toBe("It is too late to undo: 'a.txt' is being deleted from the storage.");
    expect([w.keys(), await w.changes()]).toEqual([[], []]);
  });

  it('a delivery cut off in its wait is made again, and one that never comes leaves the file and says so', async () => {
    const { w, a, remove } = await start();
    await remove();
    waiting.sleep = async () => { throw new Error('cut off'); };
    await w.deliver();
    expect(w.s3.calls).toEqual([]);
    expect(await w.changes()).toMatchObject([{ state: 'sending', undo: true }]);
    w.clock.now += 21 * 60_000;
    expect(await w.changes()).toMatchObject([{ state: 'failed', canRetry: true, undo: false }]);
    await w.deliver();
    expect([w.keys(), (await w.list()).map((f) => f.id)]).toEqual([['a.txt'], [a.id]]);
  });

  it('is refused where the storage never got something of the file, and for a folder', async () => {
    const { w, a } = await start(undefined, { 'a.txt': 'a', 'Docs/b.txt': 'b' });
    w.deny(503);
    expect((await w.save(a, 'newer')).status).toBe(201);
    await w.deliver();
    const never = await w.upload('never.txt', 'mine');
    await w.deliver();
    for (const fileId of [a.id, never.file.id]) await expect(w.invoke('trash-file', { fileId, confirm: DELETE_UNDOABLE })).rejects.toMatchObject({ code: 'precondition_failed' });
    await expect(w.invoke('delete-folder', { folderId: await w.folderAt('Docs'), confirm: DELETE_UNDOABLE })).rejects.toThrow();
    expect((await w.list()).map((f) => f.name).sort()).toEqual(['a.txt', 'never.txt']);
  });
});
