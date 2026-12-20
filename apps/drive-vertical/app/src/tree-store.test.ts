import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDB } from 'idb';
import { clearMirror } from './scope-mirror';
import { bindTree, clearTree, endOtherTree, followTree, openTree, savedShell, treeContents, treeFolder } from './tree-store';
import { cached } from './v2/tree';
import { Space, reads } from './v2/data';

const site = (slug: string) => ({ slug, name: slug, current: false });
const shell = (name: string, ...slugs: string[]) => ({ me: { principal: name, user: { name } }, sites: slugs.map(site) });
const folder = (id: string, name: string, parent_id = 'root') =>
  ({ type: 'x', id: 'e', entityType: 'folder' as const, entityId: id, folder: { id, name, parent_id, path: name, created_at: '', created_by: '' } });
const file = (id: string, name: string, folder_id = 'root', more = {}) =>
  ({ type: 'x', id: 'e', entityType: 'file' as const, entityId: id, file: { id, name, folder_id, updated_at: '2026-01-01', ...more } as never });
const gone = (entityType: 'file' | 'folder', id: string) => ({ type: 'x', id: 'e', entityType, entityId: id, [entityType]: null }) as never;
type Change = ReturnType<typeof folder> | ReturnType<typeof file>;
/** A space's feed, one page per entry. */
const feed = (...pages: Change[][]) => async (after: string | null) => {
  const at = Number(after ?? 0);
  return { changes: pages[at] ?? [], cursor: String(Math.min(at + 1, pages.length)), hasMore: at + 1 < pages.length };
};
const enter = async (login: string, slug = 'home', principal = login + '@' + slug) => {
  await openTree(login, shell(login, slug));
  await bindTree(slug, principal);
};
const names = async (slug: string, id = 'root') => {
  const found = await treeContents(slug, id);
  return found && [...found.folders, ...found.files].map((row) => row.name).sort();
};
const refusal = (status: number) => async () => { throw Object.assign(new Error(), { status }); };
const stored = async () => {
  const database = await openDB('canopy-tree', 1);
  const rows = [...(await database.getAll('files')), ...(await database.getAll('folders'))];
  database.close();
  return rows as { name: string; principal: string }[];
};
/** A page that has been asked for and not yet answered. */
async function underWay() {
  let land!: () => void, sent = false;
  const held = new Promise<void>((resolve) => (land = resolve));
  const late = followTree('home', async (after) => { sent = true; await held; return feed([file('a', 'late.txt')])(after); });
  await expect.poll(() => sent).toBe(true);
  return { late, land };
}
beforeEach(() => clearTree());
afterEach(() => vi.unstubAllGlobals());

describe('what is kept of the folders and files', () => {
  it('says nothing until the whole feed has been walked once', async () => {
    await enter('ada');
    let more!: () => void;
    const held = new Promise<void>((resolve) => (more = resolve));
    const pages = feed([folder('a', 'Alpha')], [file('f', 'one.txt', 'a')]);
    const run = followTree('home', async (after) => { if (after) await held; return pages(after); });
    await expect.poll(async () => (await stored()).length).toBe(1);
    expect(await names('home')).toBeNull();
    more();
    await run;
    expect(await names('home')).toEqual(['Alpha']);
    expect(await names('home', 'a')).toEqual(['one.txt']);
  });

  it('goes on from a page that failed, without reading from the start', async () => {
    await enter('ada');
    const asked: (string | null)[] = [];
    const pages = feed([folder('a', 'Alpha')], [folder('b', 'Beta')]);
    await followTree('home', async (after) => { asked.push(after); if (after) throw new Error('offline'); return pages(after); });
    expect(await names('home')).toBeNull();
    await followTree('home', async (after) => { asked.push(after); return pages(after); });
    expect(asked).toEqual([null, '1', '1']);
    expect(await names('home')).toEqual(['Alpha', 'Beta']);
  });

  it('follows moves, renames above a folder, and deletes', async () => {
    await enter('ada');
    const pages: Change[][] = [[folder('a', 'Alpha'), folder('b', 'Beta'), folder('c', 'Inner', 'a'), file('f', 'one.txt', 'c')]];
    const read = (after: string | null) => feed(...pages)(after);
    await followTree('home', read);
    expect((await treeFolder('home', 'c'))?.path).toBe('Alpha/Inner');
    // The server says only that Alpha moved, and nothing of what is in it.
    pages.push([folder('a', 'Renamed', 'b')]);
    await followTree('home', read);
    expect((await treeFolder('home', 'c'))?.path).toBe('Beta/Renamed/Inner');
    expect(await names('home')).toEqual(['Beta']);
    pages.push([gone('file', 'f'), gone('folder', 'a')]);
    await followTree('home', read);
    // What hung below a deleted folder is not shown by its own address either.
    expect(await treeFolder('home', 'c')).toBeNull();
    expect(await names('home', 'b')).toBeNull();
  });

  it('answers the reads as the server does: order, shown names, pages, and no rights', async () => {
    await enter('ada');
    const many = Array.from({ length: 120 }, (_, i) => file('f' + i, `n${String(i).padStart(3, '0')}`, 'root', { updated_at: String(999 - i) }));
    await followTree('home', feed([folder('a', 'Alpha'), ...many, file('p', 'zz', 'root', { pinned_name: 'AA', updated_at: '9999' })]));
    const ask = (input: object, pages = 1) => cached('home', reads.listFolder({ folderId: 'root', limit: 50, ...input }), pages);
    const first = await ask({ sort: 'name', order: 'asc', names: 'better' });
    expect([first?.data.length, first?.hasMore, first?.data[0]!.id]).toEqual([50, true, 'p']);
    expect((await ask({ sort: 'name', names: 'original' }, 3))?.data.at(-1)?.id).toBe('p');
    expect((await ask({}, 3))?.hasMore).toBe(false);
    expect((await ask({ sort: 'updated_at', order: 'asc' }))?.data[0]!.id).toBe('f119');
    expect((await cached('home', reads.listFolders({ folderId: 'root' }), 1))?.data.map((f) => f.name)).toEqual(['Alpha']);
    expect((await cached('home', reads.getFolder({ folderId: 'a' }), 1))?.data).toMatchObject({ name: 'Alpha', canWrite: false, canManage: false });
    // A folder nothing is known to be in is not called empty.
    expect(await cached('home', reads.listFolder({ folderId: 'a' }), 1)).toBeUndefined();
  });
});

it('is not drawn while it has not heard of what was saved here', async () => {
  await enter('ada');
  let answer = () => Response.json({ detail: 'down' }, { status: 500 });
  vi.stubGlobal('fetch', vi.fn(async () => answer()));
  const space = new Space(site('home'));
  try {
    expect(space.behind).toBe(false);
    space.saved();
    await space.follow();
    expect(space.behind).toBe(true);
    answer = () => Response.json({ changes: [], cursor: '1', hasMore: false });
    await space.follow();
    expect(space.behind).toBe(false);
  } finally {
    space.close();
  }
});

describe('whose it is', () => {
  it('keeps spaces apart, and drops one that refuses', async () => {
    await openTree('ada', shell('ada', 'home', 'work'));
    await bindTree('home', 'p1');
    await bindTree('work', 'p2');
    await followTree('home', feed([file('same', 'home.txt')]));
    await followTree('work', feed([file('same', 'work.txt')]));
    expect([await names('home'), await names('work')]).toEqual([['home.txt'], ['work.txt']]);
    await followTree('work', refusal(403));
    expect([await names('home'), await names('work')]).toEqual([['home.txt'], null]);
    expect((await stored()).map((row) => row.principal)).toEqual(['p1']);
  });

  it('drops a space that is no longer the person’s, and one where they are now someone else', async () => {
    await openTree('ada', shell('ada', 'home', 'work'));
    await bindTree('home', 'p1');
    await bindTree('work', 'p2');
    await followTree('home', feed([file('a', 'home.txt')]));
    await followTree('work', feed([file('b', 'work.txt')]));
    await openTree('ada', shell('ada', 'home'));
    expect((await stored()).map((row) => row.name)).toEqual(['home.txt']);
    await bindTree('home', 'p9');
    expect(await stored()).toEqual([]);
  });

  it('gives another login nothing, in v2 and when they signed in in v1', async () => {
    await enter('ada');
    await followTree('home', feed([file('a', 'private.txt')]));
    expect((await savedShell())?.me.user?.name).toBe('ada');
    // At once, not only when the server has said who they are in each space.
    await openTree('bo', shell('bo', 'home'));
    expect(await stored()).toEqual([]);
    await enter('bo');
    expect([await names('home'), await stored()]).toEqual([null, []]);
    await followTree('home', feed([file('b', 'bo.txt')]));
    await endOtherTree('bo');
    expect(await names('home')).toEqual(['bo.txt']);
    await endOtherTree('cy');
    expect([await savedShell(), await stored()]).toEqual([null, []]);
  });

  for (const [how, end] of [['signing out', () => clearMirror()], ['a refused session', () => followTree('home', refusal(401))]] as const)
    it(`keeps nothing after ${how}, the frame included`, async () => {
      await enter('ada');
      await followTree('home', feed([file('a', 'private.txt')]));
      await end();
      expect([await savedShell(), await names('home'), await stored()]).toEqual([null, null, []]);
    });

  it('does not add a page that was asked for before the session ended, even when it opened again', async () => {
    await enter('ada');
    const { late, land } = await underWay();
    await clearTree();
    await enter('ada');
    land();
    await late;
    expect(await stored()).toEqual([]);
  });

  it('does not add a page that was asked for before the space refused', async () => {
    await enter('ada');
    const { late, land } = await underWay();
    await bindTree('home', null);
    await bindTree('home', 'ada@home');
    land();
    await late;
    expect(await stored()).toEqual([]);
  });

  it('gives no answer to a look that was under way when the session ended', async () => {
    await enter('ada');
    await followTree('home', feed([file('a', 'private.txt')]));
    const look = treeContents('home', 'root');
    const end = clearTree();
    expect(await look).toBeNull();
    await end;
  });

  it('ends with the session of another tab', async () => {
    await enter('ada');
    await followTree('home', feed([file('a', 'private.txt')]));
    // Another tab signed out and in again: the stored session is not the one this tab reads under.
    const database = await openDB('canopy-tree', 1);
    const session = await database.get('session', 'session');
    await database.put('session', { ...session, epoch: session.epoch + 1 });
    database.close();
    expect(await names('home')).toBeNull();
    await followTree('home', feed([file('a', 'private.txt')], [file('b', 'more.txt')]));
    expect((await stored()).map((row) => row.name)).toEqual(['private.txt']);
  });
});
