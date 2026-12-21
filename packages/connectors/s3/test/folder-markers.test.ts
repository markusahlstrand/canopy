import { describe, expect, it } from 'vitest';
import { S3_ITEMS_EVENT } from '../src/files.js';
import { s3FolderChecks } from '../src/vertical.js';
import { JOURNAL, world as bare } from './world.js';

/**
 * Folder markers as rclone `serve s3` answers them, measured against the real server:
 * - 1.76 makes a directory for `name/`, honours `If-None-Match`, and lists `name/` (size 0) only
 *   while the directory is empty.
 * - 1.65 to 1.75 write `name/` as an empty file `name`, list `name` (size 0, no slash) from then on,
 *   answer HEAD `name/` for it, ignore `If-None-Match`, and fail a PUT under `name/` with a 500.
 */
async function world() {
  const w = bare();
  await w.bind('');
  await w.sweepAll();
  const mkdir = (path: string) => w.dispatch(w.event(S3_ITEMS_EVENT, { request: { op: 'mkdir', path } }));
  const held = () => Object.fromEntries([...w.drive].map(([id, item]) => [id, item.path]));
  const checks = (paths: string[]) => s3FolderChecks({ journalOperation: JOURNAL })(w.ctx, paths);
  return { ...w, mkdir, held, checks, asked: (method: string) => w.s3.calls.filter((c) => c.method === method) };
}

describe('rclone serve s3 1.76', () => {
  it('lands a marker as its folder only, while the folder is empty and after a file is put in it', async () => {
    const w = await world();
    w.s3.onDisk = true;
    w.s3.markersWhileEmpty = true;
    await w.mkdir('Projects');
    await w.mkdir('Minne/Hus/Elsystem');
    await w.sweepAll();
    expect(w.held()).toEqual({ 'Projects/': 'Projects', 'Minne/': 'Minne', 'Minne/Hus/': 'Minne/Hus', 'Minne/Hus/Elsystem/': 'Minne/Hus/Elsystem' });

    w.s3.put('Projects/p.txt', 'p');
    await w.sweepAll();
    await w.checks(['', 'Projects', 'Minne/Hus']);
    expect(w.held()).toEqual({ 'Projects/': 'Projects', 'Projects/p.txt': 'Projects/p.txt', 'Minne/': 'Minne', 'Minne/Hus/': 'Minne/Hus', 'Minne/Hus/Elsystem/': 'Minne/Hus/Elsystem' });
    expect(w.changes.filter((c) => c.kind === 'file').map((c) => c.path)).toEqual(['Projects/p.txt', 'Projects/p.txt']);
  });
});

describe('rclone serve s3 before 1.76: a folder kept as an empty file of its name', () => {
  /** The space as production has it: a folder Canopy made, and a file the sync landed for the empty file the server keeps for it. */
  async function landed(paths: string[]) {
    const w = await world();
    for (const path of paths) await w.mkdir(path);
    w.s3.onDisk = true;
    w.s3.foldersAsFiles = true;
    for (const path of paths) {
      w.s3.objects.delete(`${path}/`);
      w.s3.put(path, '');
      const entry = { kind: 'file', itemId: path, path, name: path.slice(path.lastIndexOf('/') + 1), etag: w.s3.objects.get(path)!.etag, size: 0, attachmentId: null, tooLarge: false, atSource: true };
      w.state.set(`s3:item:${path}`, entry);
      w.drive.set(path, { path });
    }
    w.changes.length = 0;
    w.s3.calls.length = 0;
    return w;
  }

  it('drops the file twin at the next sync and keeps the folder, without asking the bucket to delete anything', async () => {
    const w = await landed(['Projects', 'Minne/Hus/Elsystem']);
    expect(w.held()).toMatchObject({ Projects: 'Projects', 'Projects/': 'Projects', 'Minne/Hus/Elsystem': 'Minne/Hus/Elsystem' });
    await w.sweepAll();
    expect(w.held()).toEqual({ 'Projects/': 'Projects', 'Minne/': 'Minne', 'Minne/Hus/': 'Minne/Hus', 'Minne/Hus/Elsystem/': 'Minne/Hus/Elsystem' });
    expect(w.changes.filter((c) => c.kind === 'file')).toEqual([
      expect.objectContaining({ change: 'delete', kind: 'file', itemId: 'Minne/Hus/Elsystem' }),
      expect.objectContaining({ change: 'delete', kind: 'file', itemId: 'Projects' }),
    ]);
    expect(w.asked('DELETE')).toEqual([]);
    expect([...w.s3.objects.keys()].sort()).toEqual(['Minne/Hus/Elsystem', 'Projects']);

    // Settled: the next passes and checks land nothing, and the folders stay.
    w.changes.length = 0;
    await w.sweepAll();
    await w.sweepAll();
    await w.checks(['', 'Projects', 'Minne', 'Minne/Hus', 'Minne/Hus/Elsystem']);
    expect(w.changes).toEqual([]);
    expect(w.held()).toEqual({ 'Projects/': 'Projects', 'Minne/': 'Minne', 'Minne/Hus/': 'Minne/Hus', 'Minne/Hus/Elsystem/': 'Minne/Hus/Elsystem' });
    expect(w.asked('DELETE')).toEqual([]);
  });

  it('drops it on a folder check as well', async () => {
    const w = await landed(['Projects']);
    const [root] = await w.checks(['']);
    expect(root).toMatchObject({ path: '', complete: true });
    expect(w.held()).toEqual({ 'Projects/': 'Projects' });
    expect(w.asked('DELETE')).toEqual([]);
    await w.sweepAll();
    expect(w.held()).toEqual({ 'Projects/': 'Projects' });
  });

  it('refuses a new folder in words that say why, and leaves nothing behind in the bucket or the space', async () => {
    const w = await world();
    w.s3.onDisk = true;
    w.s3.foldersAsFiles = true;
    w.s3.put('a.txt', 'a');
    await w.sweepAll();
    w.changes.length = 0;
    const error = await w.mkdir('New').then(() => undefined, (e: Error) => e);
    expect(error?.message).toMatch(/saved the folder 'New' as an empty file.*rclone serve s3 before version 1\.76/);
    expect([...w.s3.objects.keys()]).toEqual(['a.txt']);
    expect(w.changes).toEqual([]);
    await w.sweepAll();
    expect(w.held()).toEqual({ 'a.txt': 'a.txt' });
  });

  it('takes its own empty file away when the same delivery comes again after a try that stopped', async () => {
    const w = await world();
    w.s3.onDisk = true;
    w.s3.foldersAsFiles = true;
    // The listing after the marker's PUT is lost, so the first try ends before it can clean up.
    w.s3.faults.push((method, key) => method === 'GET' && key === null && w.s3.objects.has('New'));
    const event = w.event(S3_ITEMS_EVENT, { request: { op: 'mkdir', path: 'New' } });
    expect((await w.dispatch(event).then(() => undefined, (e: Error) => e))?.message).toBe('connection reset');
    expect([...w.s3.objects.keys()]).toEqual(['New']);
    expect((await w.dispatch(event).then(() => undefined, (e: Error) => e))?.message).toMatch(/saved the folder 'New' as an empty file.*make the folder again\.$/);
    expect([...w.s3.objects.keys()]).toEqual([]);
    // Another delivery does not take it for its own.
    w.s3.put('Other', '', { 'canopy-write': 'someone-else:mkdir' });
    expect((await w.mkdir('Other').then(() => undefined, (e: Error) => e))?.message).toContain("A file called 'Other' already exists");
    expect(w.s3.objects.has('Other')).toBe(true);
  });

  it('leaves an empty file it can’t tell is its own, and says so', async () => {
    const w = await world();
    w.s3.onDisk = true;
    w.s3.foldersAsFiles = true;
    // Someone else writes an empty file of that name just after the marker.
    w.through(async (url, init) => {
      const res = await w.s3.fetch(url, init);
      if ((init as { method?: string } | undefined)?.method === 'PUT' && url.endsWith('/New/')) w.s3.put('New', '');
      return res;
    });
    expect((await w.mkdir('New').then(() => undefined, (e: Error) => e))?.message).toContain("The empty file 'New' is still in the bucket: Canopy could not make sure it was removing only its own");
    expect(w.asked('DELETE')).toEqual([]);
    expect(w.s3.objects.has('New')).toBe(true);
  });

  it.each([
    ['gives no ETag to make the delete conditional on', (w: Awaited<ReturnType<typeof world>>) => { w.s3.etags = false; }],
    ['refuses the condition on a delete', (w: Awaited<ReturnType<typeof world>>) => { w.s3.conditions = 'reject'; }],
  ])('leaves its own empty file where the storage %s, and never deletes without one', async (_, server) => {
    const w = await world();
    w.s3.onDisk = true;
    w.s3.foldersAsFiles = true;
    server(w);
    expect((await w.mkdir('New').then(() => undefined, (e: Error) => e))?.message).toContain("The empty file 'New' is still in the bucket");
    expect(w.s3.objects.has('New')).toBe(true);
    expect(w.asked('DELETE').length).toBeLessThanOrEqual(1);
  });

  it('still refuses a folder over a file of its name, which such a server would empty', async () => {
    const w = await world();
    w.s3.onDisk = true;
    w.s3.foldersAsFiles = true;
    w.s3.put('Notes', 'mine');
    await w.sweepAll();
    expect((await w.mkdir('Notes').then(() => undefined, (e: Error) => e))?.message).toContain("A file called 'Notes' already exists");
    expect(w.s3.text('Notes')).toBe('mine');
  });
});

it('keeps an empty file a file where no folder of its name is held, on any server', async () => {
  const w = await world();
  w.s3.put('empty', '');
  w.s3.put('Docs/', '');
  await w.sweepAll();
  expect(w.held()).toEqual({ empty: 'empty', 'Docs/': 'Docs' });
  expect(w.changes.filter((c) => c.change === 'upsert').map((c) => `${c.kind} ${c.path}`)).toEqual(['folder Docs', 'file empty']);
});
