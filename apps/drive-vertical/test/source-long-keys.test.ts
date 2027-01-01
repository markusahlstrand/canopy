/**
 * A file with a long path once stopped an S3 space: each run landed it, then failed on the connector's
 * notes and lost them all. What such a space does now, on the real drive, from the state it was left in.
 */
import { expect, it, vi } from 'vitest';
import { ROOT_FOLDER_ID } from '@canopy/scope-drive';
import { DELETE_CONFIRMED, type SourceChange } from '@canopy/scope-drive/spec/model';
import { world } from './source-world';

vi.setConfig({ testTimeout: 30_000 });

const FOLDER = 'd'.repeat(290), LONG = `${FOLDER}/a.txt`, NAME = `${'n'.repeat(900)}.txt`;

/** A space whose runs land everything and then lose the connector's notes, three times over. */
async function stuck(files: Record<string, string>) {
  const w = await world('s3', { backup: [''] });
  await w.connect();
  for (const [key, text] of Object.entries(files)) w.s3.put(key, text);
  const before = new Map(w.state);
  for (let run = 0; run < 3; run++) {
    await w.sweep().catch(() => undefined);
    w.state.clear();
    for (const [key, value] of before) w.state.set(key, value);
  }
  const live = () => w.rows<{ id: string; name: string; versions: number }>("SELECT id, name, (SELECT COUNT(*) FROM drive_file_versions v WHERE v.file_id = f.id) AS versions FROM drive_files f WHERE state = 'live' ORDER BY name");
  return { ...w, live };
}

it.each([['path', LONG], ['name', NAME]])('settles by itself after a long %s: what landed is the same file, with no second one and no new version', async (_what, long) => {
  const w = await stuck({ [long]: 'a', '0.txt': 'b' });
  const landed = w.live();
  expect(landed.map((f) => [f.name, f.versions])).toEqual([['0.txt', 1], [long.slice(long.indexOf('/') + 1), 1]]);
  const folders = w.rows('SELECT id, path FROM drive_folders ORDER BY path');
  w.s3.put('new.txt', 'new');
  await w.sweep();
  expect(w.live().filter((f) => f.name !== 'new.txt')).toEqual(landed);
  expect(w.live()).toHaveLength(3);
  expect(w.rows('SELECT id, path FROM drive_folders ORDER BY path')).toEqual(folders);
  // And nothing is read again once it has settled.
  const read = w.downloads();
  await w.sweep();
  expect(w.downloads()).toBe(read);
  // An edit on the storage is a version of that file, and a delete there takes it away.
  const { id } = landed[1]!;
  w.s3.put(long, 'edited');
  await w.sweep();
  expect(await w.text(id)).toBe('edited');
  expect(await w.versions(id)).toBe(2);
  w.s3.objects.delete(long);
  await w.sweep();
  expect(w.live().map((f) => f.id)).not.toContain(id);
});

it('keeps the file at its old path when the path was shortened on the storage meanwhile, until a person deletes it', async () => {
  const w = await stuck({ [LONG]: 'a' });
  const [old] = w.live();
  w.s3.objects.delete(LONG);
  w.s3.put('short/a.txt', 'a');
  await w.sweep();
  // Nothing remembers that the old one came from there, so no one asks the storage about it.
  expect(w.live().map((f) => f.versions)).toEqual([1, 1]);
  expect(w.live().map((f) => f.id)).toContain(old!.id);
  // The connector holds nothing to take away, so the first delete only unties the file from the storage, and the next one is Canopy's own.
  const remove = async () => { await w.scope.invoke('drive/trash-file', { fileId: old!.id, confirm: DELETE_CONFIRMED }); await w.deliver(); };
  await remove();
  expect((await w.scope.invoke<{ changes: SourceChange[] }>('drive/source-changes', {})).changes).toMatchObject([{ op: 'delete', state: 'failed', error: expect.stringContaining('stays here') }]);
  await remove();
  expect(w.live().map((f) => f.id)).not.toContain(old!.id);
  expect([...w.s3.objects.keys()]).toEqual(['short/a.txt']);
  expect(await w.list(ROOT_FOLDER_ID)).toEqual([]);
});
