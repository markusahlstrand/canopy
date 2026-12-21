import { describe, expect, it } from 'vitest';
import { CLEANED, S3_FILES_EVENT, S3_ITEMS_EVENT, TWIN_RECHECK_MS } from '../src/files.js';
import { s3FolderChecks } from '../src/vertical.js';
import { JOURNAL, world as bare } from './world.js';

/**
 * Folders in an S3 space are Canopy's until a file is put in one: no marker object (`name/`) is
 * written. rclone `serve s3`, measured against the real server:
 * - 1.65 to 1.75 saved a `name/` marker as an empty file `name`, which nothing can be put under (a 500),
 *   and delete whatever is there whatever `If-Match` says.
 * - 1.76 keeps directories, refuses a write under a file with a 400, and honours `If-Match` on a DELETE.
 */
async function world() {
  const w = bare();
  await w.bind('');
  await w.sweepAll();
  const mkdir = (path: string) => w.dispatch(w.event(S3_ITEMS_EVENT, { request: { op: 'mkdir', path } }));
  const move = (kind: 'file' | 'folder', from: string, to: string) => w.dispatch(w.event(S3_ITEMS_EVENT, { request: { op: 'move', kind, from, to } }));
  const remove = (kind: 'file' | 'folder', path: string) => w.dispatch(w.event(S3_ITEMS_EVENT, { request: { op: 'delete', items: [{ path, kind }] } }));
  const upload = (directory: string, name = 'up.pdf') => w.dispatch(w.event(S3_FILES_EVENT, { conflict: 'fail', directory, files: [{ attachmentId: 'att', name, size: 'bytes of att'.length }] }));
  const held = () => Object.fromEntries([...w.drive].map(([id, item]) => [id, item.path]));
  const checks = (paths: string[]) => s3FolderChecks({ journalOperation: JOURNAL })(w.ctx, paths);
  const failed = (p: Promise<unknown>) => p.then(() => undefined, (e: Error) => e);
  /** Requests that change the bucket, other than the check of a condition on Canopy's own object. */
  const writes = () => w.s3.calls.filter((c) => ['PUT', 'DELETE'].includes(c.method) && !c.key?.includes('.canopy-check-'));
  return { ...w, mkdir, move, remove, upload, held, checks, failed, writes, asked: (method: string) => w.s3.calls.filter((c) => c.method === method) };
}
type World = Awaited<ReturnType<typeof world>>;

describe('a folder made in Canopy is kept in Canopy only, until a file is put in it', () => {
  it.each(['aws', '1.75', '1.76'] as const)('writes nothing to make one (it only looks whether the name is taken), and no sync or check takes it away (%s)', async (server) => {
    const w = await world();
    if (server !== 'aws') w.s3.rclone(server);
    w.s3.calls.length = 0;
    await w.mkdir('Projects');
    await w.mkdir('Minne/Hus/Elsystem');
    expect(w.s3.calls.filter((c) => !['GET', 'HEAD'].includes(c.method))).toEqual([]);
    expect([...w.s3.objects.keys()]).toEqual([]);
    const all = { 'Projects/': 'Projects', 'Minne/': 'Minne', 'Minne/Hus/': 'Minne/Hus', 'Minne/Hus/Elsystem/': 'Minne/Hus/Elsystem' };
    expect(w.held()).toEqual(all);
    w.later(TWIN_RECHECK_MS * 2);
    await w.sweepAll();
    await w.checks(['', 'Projects', 'Minne', 'Minne/Hus', 'Minne/Hus/Elsystem']);
    await w.sweepAll();
    expect(w.held()).toEqual(all);
    expect(w.writes()).toEqual([]);
  });

  it.each(['aws', '1.76'] as const)('reaches the storage with its first file, and stays when that file is gone again (%s)', async (server) => {
    const w = await world();
    if (server !== 'aws') w.s3.rclone(server);
    await w.mkdir('Projects');
    await w.upload('Projects');
    expect([...w.s3.objects.keys()]).toEqual(['Projects/up.pdf']);
    await w.sweepAll();
    expect(w.held()).toEqual({ 'Projects/': 'Projects', 'Projects/up.pdf': 'Projects/up.pdf' });

    await w.remove('file', 'Projects/up.pdf');
    w.later(TWIN_RECHECK_MS);
    await w.sweepAll();
    await w.checks(['', 'Projects']);
    expect(w.held()).toEqual({ 'Projects/': 'Projects' });
  });

  it('keeps a folder whose first file was written into a folder made only in Canopy', async () => {
    const w = await world();
    // The drive held it here alone, so the connector first hears of it with the file.
    await w.upload('Kvitton/2026');
    w.s3.objects.delete('Kvitton/2026/up.pdf');
    w.later(TWIN_RECHECK_MS);
    await w.sweepAll();
    expect(w.held()).toEqual({ 'Kvitton/': 'Kvitton', 'Kvitton/2026/': 'Kvitton/2026' });
  });

  it('renames, moves and deletes an empty one with no more than a look at the storage', async () => {
    const w = await world();
    await w.mkdir('A');
    await w.mkdir('A/Inner');
    await w.mkdir('B');
    w.s3.calls.length = 0;
    await w.move('folder', 'A', 'A2');
    await w.move('folder', 'A2', 'B/A2');
    expect(w.held()).toEqual({ 'A/': 'B/A2', 'A/Inner/': 'B/A2/Inner', 'B/': 'B' });
    await w.remove('folder', 'B');
    expect(w.held()).toEqual({});
    expect(w.s3.calls.filter((c) => !['GET', 'HEAD'].includes(c.method))).toEqual([]);
    await w.sweepAll();
    expect(w.held()).toEqual({});
  });

  it('still lets a folder found at the storage go when the storage no longer has it', async () => {
    const w = await world();
    w.s3.put('Found/f.txt', 'f');
    await w.sweepAll();
    w.s3.objects.delete('Found/f.txt');
    await w.sweepAll();
    expect(w.held()).toEqual({});
  });
});

/** The space as production has it: folders made with a marker that the storage saved as an empty file, and a file the sync once landed for it. */
async function landed(server: '1.75' | '1.76', paths: string[]) {
  const w = await world();
  for (const path of paths) await w.mkdir(path);
  w.s3.rclone(server);
  for (const path of paths) {
    w.s3.put(path, '');
    const entry = { kind: 'file', itemId: path, path, name: path.slice(path.lastIndexOf('/') + 1), etag: w.s3.objects.get(path)!.etag, size: 0, attachmentId: null, tooLarge: false, atSource: true };
    w.state.set(`s3:item:${path}`, entry);
    w.drive.set(path, { path });
    // As the marker-made folders were held: made by Canopy, before `kept` existed.
    const folder = w.state.get(`s3:item:${path}/`) as Record<string, unknown>;
    delete folder.kept;
  }
  w.changes.length = 0;
  w.s3.calls.length = 0;
  return w;
}
const cleaned = (w: World) => ((w.state.get(CLEANED) ?? []) as { key: string }[]).map((c) => c.key);

describe('rclone serve s3 1.76: the empty files older versions left where a folder is meant', () => {
  it('removes them at the next sync, with If-Match, keeps the folders, and records what it removed', async () => {
    const w = await landed('1.76', ['Projects', 'Minne/Hus/Elsystem']);
    await w.sweepAll();
    expect(w.held()).toEqual({ 'Projects/': 'Projects', 'Minne/': 'Minne', 'Minne/Hus/': 'Minne/Hus', 'Minne/Hus/Elsystem/': 'Minne/Hus/Elsystem' });
    expect([...w.s3.objects.keys()]).toEqual([]);
    expect(w.writes().map((c) => `${c.method} ${c.key}`).sort()).toEqual(['DELETE Minne/Hus/Elsystem', 'DELETE Projects']);
    expect(cleaned(w).sort()).toEqual(['Minne/Hus/Elsystem', 'Projects']);

    // Settled: later passes and checks change nothing, ask nothing more of the bucket, and keep the folders.
    w.changes.length = 0;
    w.s3.calls.length = 0;
    w.later(TWIN_RECHECK_MS * 2);
    await w.sweepAll();
    await w.checks(['', 'Projects', 'Minne/Hus/Elsystem']);
    expect(w.changes).toEqual([]);
    expect(w.writes()).toEqual([]);
    expect(w.held()).toMatchObject({ 'Projects/': 'Projects', 'Minne/Hus/Elsystem/': 'Minne/Hus/Elsystem' });

    await w.upload('Projects');
    expect(w.s3.objects.has('Projects/up.pdf')).toBe(true);
  });

  it('makes the folder again over such an empty file instead of calling the name taken, and the next sync removes it', async () => {
    const w = await world();
    w.s3.rclone('1.76');
    w.s3.put('Test', '');
    await w.sweepAll();
    expect(w.held()).toEqual({ Test: 'Test' });
    await w.mkdir('Test');
    expect(w.writes()).toEqual([]);
    await w.sweepAll();
    expect(w.held()).toEqual({ 'Test/': 'Test' });
    expect(w.s3.objects.has('Test')).toBe(false);
    expect(cleaned(w)).toEqual(['Test']);
    // A file with something in it still has the name.
    w.s3.put('Mine', 'x');
    expect((await w.failed(w.mkdir('Mine')))?.message).toContain("A file called 'Mine' already exists");
  });

  it('removes one at the first write into its folder, and makes that write', async () => {
    const w = await landed('1.76', ['Projects']);
    await w.upload('Projects');
    expect([...w.s3.objects.keys()]).toEqual(['Projects/up.pdf']);
    expect(cleaned(w)).toEqual(['Projects']);
  });

  it('removes one at the first move into its folder, and makes that move', async () => {
    const w = await landed('1.76', ['Projects']);
    w.s3.put('a.txt', 'a');
    await w.sweepAll();
    w.s3.put('Projects', '');
    await w.move('file', 'a.txt', 'Projects/a.txt');
    expect([...w.s3.objects.keys()]).toEqual(['Projects/a.txt']);
    expect(w.held()).toMatchObject({ 'Projects/': 'Projects', 'a.txt': 'Projects/a.txt' });
  });

  it('leaves a file of the folder’s name that is not empty, and says so', async () => {
    const w = await landed('1.76', ['Notes']);
    w.s3.put('Notes', 'mine');
    await w.sweepAll();
    expect(w.s3.text('Notes')).toBe('mine');
    const error = await w.failed(w.upload('Notes'));
    expect(error?.message).toContain("The storage has a file called 'Notes' where this folder should be");
    expect(w.s3.text('Notes')).toBe('mine');
    expect(w.asked('DELETE').filter((c) => c.key === 'Notes')).toEqual([]);
  });

  it('leaves an empty file the space shows as a file, with no folder of its name held', async () => {
    const w = await world();
    w.s3.rclone('1.76');
    w.s3.put('Empty', '');
    await w.sweepAll();
    expect(w.held()).toEqual({ Empty: 'Empty' });
    const error = await w.failed(w.upload('Empty'));
    expect(error?.message).toContain("The storage has a file called 'Empty' where this folder should be");
    expect(w.s3.objects.has('Empty')).toBe(true);
    expect(w.asked('DELETE')).toEqual([]);
  });

  it('leaves one that changes between the look and the delete, and does not ask again within the hour', async () => {
    const w = await landed('1.76', ['Projects']);
    let changed = false;
    w.through(async (url, init) => {
      const i = init as { method?: string; headers?: Record<string, string> } | undefined;
      if (i?.method === 'DELETE' && url.endsWith('/Projects') && i.headers?.['if-match'] && !changed) { changed = true; w.s3.put('Projects', 'written meanwhile'); }
      return w.s3.fetch(url, init as never);
    });
    await w.sweepAll();
    expect(w.s3.text('Projects')).toBe('written meanwhile');
    expect(cleaned(w)).toEqual([]);
    // Not an empty file any more: the next sync lands it as the file it is, and nothing is deleted.
    w.s3.calls.length = 0;
    await w.sweepAll();
    expect(w.held()).toMatchObject({ 'Projects/': 'Projects', Projects: 'Projects' });
    expect(w.asked('DELETE')).toEqual([]);
  });

  it('deletes nothing on a storage that rejects a condition on a delete', async () => {
    const w = await landed('1.76', ['Projects']);
    w.s3.conditions = 'reject';
    await w.sweepAll();
    expect(w.s3.objects.has('Projects')).toBe(true);
    expect(w.writes()).toEqual([]);
    expect((await w.failed(w.upload('Projects')))?.message).toContain('Canopy did not remove that file itself');
  });

  it('removes the empty file of a folder that is deleted or moved in Canopy, so it does not come back as a file', async () => {
    const w = await landed('1.76', ['Gone', 'Moved']);
    // The sync never got to them: the storage gave no answer to the condition then.
    w.s3.conditions = 'reject';
    await w.sweepAll();
    w.s3.conditions = 'honour';
    w.later(TWIN_RECHECK_MS);
    await w.remove('folder', 'Gone');
    await w.move('folder', 'Moved', 'Elsewhere');
    expect([...w.s3.objects.keys()]).toEqual([]);
    await w.sweepAll();
    expect(w.held()).toEqual({ 'Moved/': 'Elsewhere' });
  });
});

describe('rclone serve s3 before 1.76: it deletes whatever If-Match says, so nothing of the person’s is deleted', () => {
  it('drops the file twin from the space at the next sync, keeps the folder, and leaves the empty file', async () => {
    const w = await landed('1.75', ['Projects', 'Minne/Hus/Elsystem']);
    await w.sweepAll();
    expect(w.held()).toEqual({ 'Projects/': 'Projects', 'Minne/': 'Minne', 'Minne/Hus/': 'Minne/Hus', 'Minne/Hus/Elsystem/': 'Minne/Hus/Elsystem' });
    expect(w.changes.filter((c) => c.kind === 'file').map((c) => `${c.change} ${c.itemId}`).sort()).toEqual(['delete Minne/Hus/Elsystem', 'delete Projects']);
    // Only Canopy's own object, made to find out, was written and deleted.
    expect(w.writes()).toEqual([]);
    expect(w.s3.calls.filter((c) => c.key?.includes('.canopy-check-')).map((c) => c.method)).toEqual(['PUT', 'DELETE', 'HEAD']);
    expect([...w.s3.objects.keys()].sort()).toEqual(['Minne/Hus/Elsystem', 'Projects']);
    expect(cleaned(w)).toEqual([]);

    // Settled, and not asked again and again.
    w.changes.length = 0;
    w.s3.calls.length = 0;
    await w.sweepAll();
    await w.checks(['', 'Projects', 'Minne', 'Minne/Hus', 'Minne/Hus/Elsystem']);
    expect(w.changes).toEqual([]);
    expect(w.s3.calls.filter((c) => ['PUT', 'DELETE'].includes(c.method))).toEqual([]);
  });

  it('refuses a write into such a folder in words that say what to do, and leaves the empty file', async () => {
    const w = await landed('1.75', ['Projects']);
    const error = await w.failed(w.upload('Projects'));
    expect(error?.message).toMatch(/keeps the folder 'Projects' as an empty file.*rclone serve s3 before version 1\.76.*Update rclone/);
    expect(w.s3.objects.has('Projects')).toBe(true);
    expect(w.writes().filter((c) => c.method === 'DELETE')).toEqual([]);
  });

  it('removes them once the storage server is updated', async () => {
    const w = await landed('1.75', ['Projects']);
    await w.sweepAll();
    expect(w.s3.objects.has('Projects')).toBe(true);
    // Updated to 1.76: the empty file stays, as a file now.
    w.s3.rclone('1.76');
    w.later(TWIN_RECHECK_MS);
    await w.sweepAll();
    expect(w.s3.objects.has('Projects')).toBe(false);
    expect(cleaned(w)).toEqual(['Projects']);
    expect(w.held()).toEqual({ 'Projects/': 'Projects' });
  });
});

it('keeps an empty file a file where no folder of its name is held, on any server', async () => {
  const w = await world();
  w.s3.put('empty', '');
  w.s3.put('Docs/', '');
  await w.sweepAll();
  expect(w.held()).toEqual({ empty: 'empty', 'Docs/': 'Docs' });
  expect(w.changes.filter((c) => c.change === 'upsert').map((c) => `${c.kind} ${c.path}`)).toEqual(['folder Docs', 'file empty']);
  expect(w.asked('DELETE')).toEqual([]);
});

describe('what is kept, and what is asked of the storage, in the cases a review found', () => {
  it('lets a folder found at the storage go with it, even beside an empty file of its name that holds something too (1.76)', async () => {
    const w = await world();
    w.s3.rclone('1.76');
    w.s3.objects.clear();
    w.s3.put('A', '');
    w.s3.put('A/x.txt', 'x');
    await w.sweepAll();
    await w.sweepAll();
    expect(w.held()).toMatchObject({ 'A/': 'A' });
    // A folder that holds something is not the empty file's to take away.
    expect([...w.s3.objects.keys()].sort()).toEqual(['A', 'A/x.txt']);
    w.s3.objects.clear();
    w.later(TWIN_RECHECK_MS * 2);
    await w.sweepAll();
    expect(w.held()).toEqual({});
  });

  it('does not count a twin tried within the hour against the few a sync asks about (1.76)', async () => {
    const w = await landed('1.76', ['P1', 'P2', 'P3', 'P4']);
    // The first three hold something under their name too, so they stay.
    for (const p of ['P1', 'P2', 'P3']) w.s3.put(`${p}/c.txt`, 'c');
    await w.sweepAll();
    expect([...w.s3.objects.keys()]).toContain('P4');
    await w.sweepAll();
    expect(cleaned(w)).toEqual(['P4']);
    expect([...w.s3.objects.keys()].filter((k) => !k.includes('/')).sort()).toEqual(['P1', 'P2', 'P3']);
  });

  it('completes a folder check that holds more empty kept folders than a check verifies', async () => {
    const w = await world();
    await w.mkdir('Box');
    for (let i = 0; i < 12; i++) await w.mkdir(`Box/F${i}`);
    w.later(TWIN_RECHECK_MS);
    const [check] = await w.checks(['Box']);
    expect(check).toMatchObject({ path: 'Box', complete: true });
    expect(Object.keys(w.held())).toHaveLength(13);
  });

  it('moves an empty kept folder to its new path when the space is bound higher up', async () => {
    const w = bare();
    await w.bind('a/b');
    await w.sweepAll();
    await w.dispatch(w.event(S3_ITEMS_EVENT, { request: { op: 'mkdir', path: 'Empty' } }));
    w.later(TWIN_RECHECK_MS);
    await w.bind('a');
    await w.sweepAll();
    await w.sweepAll();
    expect(Object.values(Object.fromEntries([...w.drive].map(([id, item]) => [id, item.path])))).toContain('b/Empty');
    expect(w.state.get('s3:item:a/b/Empty/')).toMatchObject({ path: 'b/Empty', kept: true });
    expect((w.state.get('s3:item:a/b/Empty/') as { previousPath?: string }).previousPath).toBeUndefined();
  });

  it('takes away its check object even when the check itself fails on the way (1.76)', async () => {
    const w = await landed('1.76', ['Projects']);
    w.s3.faults.push((method, key) => method === 'DELETE' && !!key?.includes('.canopy-check-'));
    await w.failed(w.sweepAll());
    expect([...w.s3.objects.keys()].filter((k) => k.includes('.canopy-check-'))).toEqual([]);
  });

  it('keeps a folder found at the storage once Canopy has put a file in it, also under another name', async () => {
    const w = await world();
    w.s3.put('Found/f.txt', 'f');
    w.s3.put('Other/up.pdf', 'other');
    await w.sweepAll();
    await w.upload('Found');
    await w.dispatch(w.event(S3_FILES_EVENT, { conflict: 'rename', directory: 'Other', files: [{ attachmentId: 'att', name: 'up.pdf', size: 'bytes of att'.length }] }));
    w.s3.objects.clear();
    w.later(TWIN_RECHECK_MS);
    await w.sweepAll();
    await w.sweepAll();
    expect(w.held()).toEqual({ 'Found/': 'Found', 'Other/': 'Other' });
  });

  it('never removes an empty file in the way of an upload when the space holds no folder of its name (1.76)', async () => {
    const w = await world();
    w.s3.rclone('1.76');
    w.s3.put('Unseen', '');
    const e = await w.failed(w.upload('Unseen'));
    expect(e?.message).toMatch(/file called 'Unseen' where this folder should be/);
    expect([...w.s3.objects.keys()]).toEqual(['Unseen']);
    expect(w.writes().filter((c) => c.method === 'DELETE')).toEqual([]);
  });

  it('takes a move of an empty kept folder delivered again as done', async () => {
    const w = await world();
    await w.mkdir('A');
    await w.move('folder', 'A', 'B');
    await w.move('folder', 'A', 'B');
    expect(w.held()).toEqual({ 'A/': 'B' });
  });
});

describe('an empty folder Canopy made before, with a marker at the storage', () => {
  /** As made before markers stopped: `Old/` at the storage, the entry `madeAt` long ago. */
  async function made() {
    const w = await world();
    w.s3.put('Old/', '');
    await w.sweepAll();
    w.state.set('s3:item:Old/', { ...(w.state.get('s3:item:Old/') as object), madeAt: 0 });
    w.later(TWIN_RECHECK_MS);
    return w;
  }

  it('takes its marker away when it is deleted, so no later sync brings it back', async () => {
    const w = await made();
    await w.remove('folder', 'Old');
    expect([...w.s3.objects.keys()]).toEqual([]);
    w.later(TWIN_RECHECK_MS);
    await w.sweepAll();
    expect(w.held()).toEqual({});
  });

  it('leaves no marker of its old name when it is renamed', async () => {
    const w = await made();
    await w.move('folder', 'Old', 'New');
    expect([...w.s3.objects.keys()]).not.toContain('Old/');
    w.later(TWIN_RECHECK_MS);
    await w.sweepAll();
    expect(Object.values(w.held())).toEqual(['New']);
  });
});

describe('an empty kept folder moved onto a name the storage has and the space has not read', () => {
  it.each([
    ['a folder', 'Reports/r.pdf', /'Reports' already exists/],
    ['a file', 'Reports', /A file called 'Reports' already exists/],
  ])('is refused when the storage has %s of that name', async (_, key, message) => {
    const w = await world();
    await w.mkdir('A');
    w.s3.put(key, 'theirs');
    const e = await w.failed(w.move('folder', 'A', 'Reports'));
    expect(e?.message).toMatch(message);
    expect(w.held()).toEqual({ 'A/': 'A' });
  });
});
