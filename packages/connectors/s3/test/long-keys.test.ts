import { describe, expect, it } from 'vitest';
import { checkS3FoldersContext, S3_FILES_EVENT, S3_ITEMS_EVENT } from '../src/files.js';
import { JOURNAL, world as bare } from './world.js';

/** The longest key a new item gets a short row for: a state key takes 200 characters, and `s3:item:` is 8 of them. */
const LENGTHS = [192, 193, 300, 1000];
/** A file's key of exactly `n` characters, the long part in its folder or in its name. */
const KEYS = {
  folder: (n: number, letter = 'd') => `Docs/${letter.repeat(n - 'Docs//a.txt'.length)}/a.txt`,
  name: (n: number, letter = 'n') => `Docs/${letter.repeat(n - 'Docs/.txt'.length)}.txt`,
};
const CASES = LENGTHS.flatMap((n) => (['folder', 'name'] as const).map((where) => ({ n, where, key: KEYS[where](n) })));
const LONG = KEYS.folder(300), LONGER = KEYS.folder(1000, 'e');
const dirOf = (key: string) => key.slice(0, key.lastIndexOf('/'));

async function world(files: Record<string, string> = {}, prepare?: (w: ReturnType<typeof bare>) => void) {
  const w = bare();
  w.s3.realDates = true;
  for (const [key, content] of Object.entries(files)) w.s3.put(key, content);
  await w.bind('', ['']);
  await w.sweepAll();
  prepare?.(w);
  w.later(5000);
  w.changes.length = 0;
  const ask = async (request: unknown) => {
    const event = w.event(S3_ITEMS_EVENT, { request });
    for (let i = 0; i < 30; i++) if (!((await w.dispatch(event)) as { more: boolean }).more) return;
    throw new Error('never done');
  };
  return {
    ...w,
    move: (from: string, to: string, kind = 'file') => ask({ op: 'move', kind, from, to }),
    remove: (path: string, kind = 'file') => ask({ op: 'delete', items: [{ path, kind }] }),
    mkdir: (path: string) => ask({ op: 'mkdir', path }),
    /** Once more, which may confirm what was done from here, and then a pass that must find nothing to do. */
    quiet: async () => { await w.sweepAll(); w.changes.length = 0; await w.sweepAll(); expect(w.changes).toEqual([]); },
    paths: () => [...w.drive.values()].map((item) => item.path).sort(),
    content: (path: string) => [...w.drive.values()].find((item) => item.path === path)?.content,
    idAt: (path: string) => [...w.drive].find(([, item]) => item.path === path)?.[0],
    itemRows: () => [...w.state.keys()].filter((key) => /^s3:(long-)?item:/.test(key)),
  };
}

it.each(CASES)('reads, edits and deletes a file whose $where makes its key $n characters', async ({ n, key }) => {
  expect(key).toHaveLength(n);
  const w = await world({ [key]: 'one', 'b.txt': 'b' });
  expect(w.content(key)).toBe('one');
  expect(w.content('b.txt')).toBe('b');
  w.changes.length = 0;
  await w.sweepAll();
  expect(w.changes).toEqual([]);
  w.s3.put(key, 'two');
  await w.sweepAll();
  expect(w.changes).toMatchObject([{ change: 'upsert', itemId: key }, { change: 'content', itemId: key }]);
  expect(w.content(key)).toBe('two');
  await w.quiet();
  w.s3.objects.delete(key);
  await w.sweepAll();
  expect(w.paths()).toEqual(['b.txt']);
  expect(w.itemRows()).toEqual(['s3:item:b.txt']);
});

it.each(LENGTHS)('reads and deletes a folder with a key of %i characters, and deletes it from here', async (n) => {
  const key = `${'f'.repeat(n - 1)}/`, path = key.slice(0, -1);
  const w = await world({ [key]: '' });
  expect(w.paths()).toEqual([path]);
  await w.quiet();
  w.s3.objects.delete(key);
  await w.sweepAll();
  expect(w.paths()).toEqual([]);
  // Canopy's own, which the storage has nothing of.
  await w.mkdir(path);
  await w.mkdir(`${path}/in`);
  await w.quiet();
  expect(w.paths()).toEqual([path, `${path}/in`]);
  await w.remove(path, 'folder');
  await w.quiet();
  expect(w.paths()).toEqual([]);
  expect(w.itemRows()).toEqual([]);
});

it('keeps a short row under its own key to the last character, and a longer one only under the prefix of its own', async () => {
  const [fits, over] = [KEYS.name(192), KEYS.name(193, 'm')];
  const w = await world({ [fits]: 'a', [over]: 'b' });
  const rows = w.itemRows();
  expect(rows).toContain(`s3:item:${fits}`);
  expect(w.state.get(`s3:item:${fits}`)).toMatchObject({ kind: 'file', itemId: fits });
  const long = rows.filter((key) => key.startsWith('s3:long-item:'));
  expect(long).toEqual([expect.stringMatching(/^s3:long-item:[0-9a-f]{64}$/)]);
  expect(w.state.get(long[0]!)).toMatchObject({ key: over, entry: { kind: 'file', itemId: over } });
  // What a version from before this lists are object keys, every one of them.
  expect(rows.filter((key) => key.startsWith('s3:item:')).map((key) => key.slice(8)).sort()).toEqual(['Docs/', fits].sort());
});

it('reads a key with other letters than ASCII as it is, on either side of the limit', async () => {
  const at = (n: number) => `Året/${'å'.repeat(n - 'Året/🌲.txt'.length)}🌲.txt`;
  const w = await world({ [at(192)]: 'fits', [at(193)]: 'over', [at(300)]: 'long' });
  expect(w.paths()).toEqual(['Året', at(192), at(193), at(300)].sort());
  expect(w.itemRows().filter((key) => key.startsWith('s3:long-item:'))).toHaveLength(2);
  await w.quiet();
  await w.move(at(300), at(250));
  await w.quiet();
  expect(w.idAt(at(250))).toBe(at(300));
});

it('copies in a file whose name is longer than the platform takes for an attachment, whatever the cut falls on', async () => {
  const names = [`${'n'.repeat(900)}.pdf`, `${'🌲'.repeat(200)}${'n'.repeat(200)}.pdf`, `${'🌲'.repeat(200)}${'n'.repeat(201)}.pdf`];
  const uploaded: string[] = [];
  const w = bare();
  const { upload } = w.ctx.attachments;
  w.ctx.attachments.upload = (input) => { uploaded.push(input.filename); return upload(input); };
  for (const name of names) w.s3.put(name, name.slice(-9));
  await w.bind('', ['']);
  await w.sweepAll();
  expect([...w.drive.values()].map((item) => item.path).sort()).toEqual([...names].sort());
  for (const name of uploaded) { expect(name.length).toBeLessThanOrEqual(512); expect(name).toMatch(/\.pdf$/); expect(() => encodeURIComponent(name)).not.toThrow(); }
});

it.each(CASES)('uploads to a key of $n characters, the long part in the $where', async ({ key }) => {
  const w = await world({ 'b.txt': 'b' });
  const write = (id: string, conflict: string) => w.dispatch(w.event(S3_FILES_EVENT, { conflict, directory: dirOf(key), files: [{ attachmentId: id, name: key.slice(dirOf(key).length + 1), size: `bytes of ${id}`.length }] }));
  await write('one', 'fail');
  expect(w.content(key)).toBe('one');
  // The one before is known to be Canopy's own, so it can be written over.
  await write('two', 'replace');
  expect(w.s3.text(key)).toBe('bytes of two');
  await w.sweepAll();
  expect(w.content(key)).toBe('two');
  await w.quiet();
});

describe('a move', () => {
  const MOVES = [
    { how: 'short to long', from: 'Docs/a.txt', to: LONG }, { how: 'long to short', from: LONG, to: 'Docs/a.txt' },
    { how: 'long to long', from: LONG, to: LONGER }, { how: 'a long name to another', from: KEYS.name(300), to: KEYS.name(1000, 'm') },
  ];
  it.each(MOVES)('keeps the file it is: $how', async ({ from, to }) => {
    const w = await world({ [from]: 'a' });
    await w.move(from, to);
    expect(w.idAt(to)).toBe(from);
    await w.quiet();
    expect(w.content(to)).toBe('a');
    expect([...w.drive.keys()].filter((id) => !id.endsWith('/'))).toEqual([from]);
    // A new object where it was is another file.
    w.s3.put(from, 'new');
    await w.sweepAll();
    expect(w.content(from)).toBe('new');
    expect(w.content(to)).toBe('a');
    await w.quiet();
  });

  const FOLDERS = [
    { how: 'short to long', from: 'Docs', to: `Else/${'d'.repeat(290)}` }, { how: 'long to short', from: dirOf(LONG), to: 'Papers' },
    { how: 'long to long', from: dirOf(LONG), to: dirOf(KEYS.folder(600, 'e')) },
  ];
  it.each(FOLDERS)('takes a folder and its short and long children along: $how', async ({ from, to }) => {
    const long = `${'s'.repeat(190)}/b.txt`;
    const w = await world({ [`${from}/a.txt`]: 'a', [`${from}/${long}`]: 'b' });
    await w.move(from, to, 'folder');
    expect(w.paths()).toEqual(expect.arrayContaining([`${to}/a.txt`, `${to}/${long}`]));
    await w.sweepAll();
    expect(w.idAt(`${to}/a.txt`)).toBe(`${from}/a.txt`);
    expect(w.idAt(`${to}/${long}`)).toBe(`${from}/${long}`);
    expect(w.paths().some((path) => path.startsWith(`${from}/`) && !path.startsWith(`${to}/`))).toBe(false);
    await w.quiet();
  }, 30_000);

  it('takes an empty folder kept here along, with a long one in it', async () => {
    const w = await world();
    await w.mkdir('Plans');
    await w.mkdir(`Plans/${'p'.repeat(300)}`);
    await w.move('Plans', 'Old', 'folder');
    await w.quiet();
    expect(w.paths()).toEqual(['Old', `Old/${'p'.repeat(300)}`]);
  });
});

it.each([['Docs', LONG], [dirOf(LONG), LONG], [dirOf(LONG), `${dirOf(LONG)}/${'x'.repeat(200)}/b.txt`]])('deletes a folder with what is in it, whichever of them is long', async (folder, key) => {
  const w = await world({ [key]: 'a', [`${folder}/c.txt`]: 'c', 'b.txt': 'b' });
  await w.remove(folder, 'folder');
  expect([...w.s3.objects.keys()]).toEqual(['b.txt']);
  await w.quiet();
  expect(w.paths().filter((path) => path === folder || path.startsWith(`${folder}/`))).toEqual([]);
});

it('refuses to delete a long file that changed since it was read, as any other', async () => {
  const w = await world({ [LONG]: 'a' });
  w.s3.put(LONG, 'changed');
  await expect(w.remove(LONG)).rejects.toThrow('has changed in the bucket');
  await expect(w.remove('Docs', 'folder')).rejects.toThrow('has changed in the bucket');
  await w.sweepAll();
  await w.remove(LONG);
  await w.quiet();
  expect(w.content(LONG)).toBeUndefined();
});

it.each([['Docs', KEYS.name(300)], [dirOf(LONG), LONG]])('checks a folder for what came, changed and went, its key long or its child\'s', async (folder, key) => {
  const w = await world({ [key]: 'a' });
  const check = () => w.call(() => checkS3FoldersContext(w.ctx, [folder], { journalOperation: JOURNAL }));
  expect(await check()).toMatchObject([{ changes: 0, complete: true }]);
  const added = `${folder}/${'z'.repeat(250)}.txt`;
  w.s3.put(added, 'z');
  w.s3.put(key, 'b');
  await check();
  expect(w.content(added)).toBe('z');
  expect(w.content(key)).toBe('b');
  w.s3.objects.delete(key);
  await check();
  expect(w.content(key)).toBeUndefined();
  await w.quiet();
});

it('moves what is held to its new path when the space is bound to another folder, short and long', async () => {
  const w = await world({ [LONG]: 'a', 'Docs/c.txt': 'c' });
  await w.bind('Docs', ['']);
  await w.sweepAll();
  expect(w.idAt(LONG.slice('Docs/'.length))).toBe(LONG);
  expect(w.idAt('c.txt')).toBe('Docs/c.txt');
  await w.quiet();
});

/**
 * The platform counts a state key in code points, so a key of emoji over 192 UTF-16 units but within 192 code
 * points has always had a short row. It is the item's only one, now and after an older version has been back.
 */
describe('a short row whose key counts as long', () => {
  const tree = (n: number, rest = '') => `Docs/${'🌲'.repeat(n)}${rest}.txt`;
  const KEY = tree(97), LAST = tree(183), PLAIN = 'Docs/plain.txt';
  const longRows = (w: { state: Map<string, unknown> }) => [...w.state].filter(([key]) => key.startsWith('s3:long-item:'));
  /** The rows as the version before this wrote them: the same entries, each under its object's own key. */
  const asBefore = (w: { state: Map<string, unknown> }) => {
    for (const [key, value] of longRows(w)) {
      const row = value as { key: string; entry: unknown };
      w.state.delete(key);
      w.state.set(`s3:item:${row.key}`, row.entry);
    }
  };
  const before = (files: Record<string, string>) => world(files, asBefore);
  const shorts = (w: { itemRows: () => string[] }) => w.itemRows().map((key) => key.replace(/^s3:item:/, '')).sort();

  it.each([['just counted as long', KEY], ['the longest the platform takes', LAST]])('stays the only one through a sync, an edit and a delete on the storage: %s', async (_what, key) => {
    expect(8 + key.length).toBeGreaterThan(200);
    expect(8 + [...key].length).toBeLessThanOrEqual(200);
    const w = await before({ [key]: 'one', [PLAIN]: 'p' });
    const size = () => JSON.stringify([...w.state]).length, was = size();
    await w.sweepAll();
    await w.sweepAll();
    expect(w.changes).toEqual([]);
    expect(size()).toBeLessThanOrEqual(was);
    expect(shorts(w)).toEqual(['Docs/', PLAIN, key].sort());
    w.s3.put(key, 'two');
    await w.sweepAll();
    expect(w.content(key)).toBe('two');
    await w.quiet();
    expect(shorts(w)).toEqual(['Docs/', PLAIN, key].sort());
    w.s3.objects.delete(key);
    await w.sweepAll();
    expect(w.changes.filter((c) => c.change === 'delete')).toHaveLength(1);
    await w.quiet();
    expect(shorts(w)).toEqual(['Docs/', PLAIN]);
  });

  it.each([['a short key', 'Docs/b.txt'], ['another such key', tree(98)], ['a long key', KEYS.name(300)]])('leaves with the file when it moves to %s, before any sync, and a new object there is another file', async (_what, to) => {
    const w = await before({ [KEY]: 'a' });
    await w.move(KEY, to);
    expect(w.itemRows()).not.toContain(`s3:item:${KEY}`);
    w.s3.put(KEY, 'new');
    w.later(60 * 60_000);
    await w.sweepAll();
    expect(w.idAt(to)).toBe(KEY);
    expect([w.content(to), w.content(KEY)]).toEqual(['a', 'new']);
    await w.quiet();
    expect(w.itemRows()).toHaveLength(3);
  });

  it('goes when the file is deleted here, before any sync', async () => {
    const w = await before({ [KEY]: 'a', [PLAIN]: 'p' });
    await w.remove(KEY);
    expect(w.paths()).toEqual(['Docs', PLAIN]);
    expect(shorts(w)).toEqual(['Docs/', PLAIN]);
    await w.quiet();
  });

  it('goes along with its folder, and goes with it, the folder\'s own row being such a one too', async () => {
    const dir = `Docs/${'🌳'.repeat(100)}`, files = { [KEY]: 'a', [`${dir}/a.txt`]: 'b', [PLAIN]: 'p' };
    const moved = await before(files);
    await moved.move('Docs', 'Papers', 'folder');
    await moved.quiet();
    for (const key of Object.keys(files)) expect(moved.idAt(key.replace('Docs', 'Papers'))).toBe(key);
    expect(moved.paths()).toHaveLength(5);
    expect(moved.itemRows()).toHaveLength(5);
    const inner = await before(files);
    await inner.move(dir, 'Trees', 'folder');
    await inner.quiet();
    expect(inner.idAt('Trees/a.txt')).toBe(`${dir}/a.txt`);
    expect(inner.itemRows()).toHaveLength(5);
    const gone = await before(files);
    await gone.remove('Docs', 'folder');
    await gone.quiet();
    expect([gone.paths(), gone.itemRows()]).toEqual([[], []]);
  });

  it('can be written over by an upload', async () => {
    const w = await before({ [PLAIN]: 'p' });
    const write = (id: string, conflict: string) => w.dispatch(w.event(S3_FILES_EVENT, { conflict, directory: 'Docs', files: [{ attachmentId: id, name: KEY.slice(5), size: `bytes of ${id}`.length }] }));
    await write('one', 'fail');
    asBefore(w);
    await write('two', 'replace');
    expect(w.s3.text(KEY)).toBe('bytes of two');
    await w.quiet();
    expect(w.content(KEY)).toBe('two');
    expect(shorts(w)).toEqual(['Docs/', PLAIN, KEY].sort());
  });

  it('keeps state from growing with many of them, read again and again', async () => {
    const keys = Array.from({ length: 120 }, (_, n) => tree(150, String(n)));
    const w = await before(Object.fromEntries(keys.map((key) => [key, 'x'])));
    const size = () => JSON.stringify([...w.state]).length, was = size();
    for (let n = 0; n < 3; n++) { await w.sweepAll(); expect(size()).toBeLessThanOrEqual(was); }
    expect(w.itemRows()).toHaveLength(121);
  });

  it('replaces the long row an older version could not see and wrote beside', async () => {
    const w = await world({ [KEY]: 'a' });
    const [[long, row]] = longRows(w) as [[string, { entry: object }]];
    w.state.set(`s3:item:${KEY}`, { ...row.entry, attachmentId: 'later' });
    await w.sweepAll();
    expect(w.state.has(long)).toBe(false);
    expect(w.state.get(`s3:item:${KEY}`)).toMatchObject({ attachmentId: 'later' });
    await w.quiet();
    w.s3.objects.delete(KEY);
    await w.sweepAll();
    expect(w.itemRows()).toEqual([]);
  });
});
