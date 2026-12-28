import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDB } from 'idb';
import { clearForSignOut } from './signed-out';
import { clearTree, followTree, forgetFolder, forgetSpace, FRESH, lapse, onTree, openTree, treeContents, treeCursor, treeFolder, type TreeReads } from './tree-store';
import { cached } from './v2/tree';
import { Space, reads } from './v2/data';
import { treeHolds } from '@canopy/scope-drive/spec/tree-holds';

type Row = { id: string; name: string; in: string; kind: 'file' | 'folder' };
/** A space as the server has it: rows by id, a log of what changed, and who may read. */
function server(viewer: string, perPage = 2) {
  const rows = new Map<string, Row>();
  const log: string[] = [];
  /**
   * `hidden`: rows this person may no longer see. They leave the pages, and the feed skips what happens
   * to them without a word, as the space does. `says`: the last page of the feed says what a copy holds
   * (a server from before #514 PR 4 does not). `lies`: it says something no copy can hold.
   */
  const state = { viewer, status: 0, floor: 0, asked: [] as string[], before: async (_: string) => {}, hidden: new Set<string>(), says: true, lies: false };
  const seen = () => [...rows.values()].filter((row) => !state.hidden.has(row.id));
  const shaped = (row: Row) =>
    row.kind === 'file'
      ? { id: row.id, name: row.name, folder_id: row.in, updated_at: '2026-01-01' }
      : { id: row.id, name: row.name, parent_id: row.in, path: 'old', created_at: '', created_by: '' };
  const ask = async (what: string) => {
    state.asked.push(what);
    // Judged when it is asked, answered when the test lets it be.
    const { status, viewer: who } = state;
    if (status) throw Object.assign(new Error(), { status });
    return who;
  };
  const set = (kind: Row['kind'], id: string, name: string, at = 'root') => (rows.set(id, { id, name, in: at, kind }), log.push(id), undefined);
  const read: TreeReads = {
    async tree(after) {
      const who = await ask('tree ' + (after ?? ''));
      const all = seen().sort((a, b) => (a.kind + a.id < b.kind + b.id ? 1 : -1)).filter((r) => !after || r.kind + r.id < after);
      const page = all.slice(0, perPage);
      const answer = {
        viewer: who, cursor: String(log.length),
        folders: page.filter((r) => r.kind === 'folder').map(shaped), files: page.filter((r) => r.kind === 'file').map(shaped),
        next: all.length > perPage ? page.at(-1)!.kind + page.at(-1)!.id : null,
      };
      await state.before('tree ' + (after ?? ''));
      return answer as never;
    },
    async changes(after) {
      const who = await ask('changes ' + after);
      const ids = log.slice(Number(after), Number(after) + perPage);
      const hasMore = Number(after) + perPage < log.length;
      const now = seen();
      const holds = state.lies ? 'none' : await treeHolds(now.filter((r) => r.kind === 'folder').map((r) => r.id), now.filter((r) => r.kind === 'file').map((r) => r.id));
      const answer = {
        viewer: who, reset: Number(after) < state.floor, hasMore, cursor: String(Number(after) + ids.length),
        ...(state.says && !hasMore ? { holds } : {}),
        changes: ids.filter((id) => !state.hidden.has(id)).map((id) => {
          const row = rows.get(id), kind = row?.kind ?? (id.startsWith('f') ? 'file' : 'folder');
          return { id: 'e', type: 'x', entityType: kind, entityId: id, [kind]: row ? shaped(row) : null };
        }),
      };
      await state.before('changes ' + after);
      return answer as never;
    },
  };
  return {
    state, read,
    folder: (id: string, name: string, at?: string) => set('folder', id, name, at),
    file: (id: string, name: string, at?: string) => set('file', id, name, at),
    remove: (id: string) => (rows.delete(id), log.push(id), undefined),
    /** No longer to be seen by this person, and the feed says nothing of it. */
    hide: (...ids: string[]) => ids.forEach((id) => state.hidden.add(id)),
    show: (...ids: string[]) => ids.forEach((id) => state.hidden.delete(id)),
  };
}
const names = async (slug = 'home', id = 'root') => {
  const found = await treeContents(slug, id);
  return found && [...found.folders, ...found.files].map((row) => row.name).sort();
};
const stored = async () => {
  const database = await openDB('canopy-tree', 1);
  const rows = [...(await database.getAll('files')), ...(await database.getAll('folders'))];
  database.close();
  return rows.map((row) => `${row.principal} ${row.name}`).sort();
};
/** Holds the answers to one read back until it is let go. */
const held = (home: ReturnType<typeof server>, what: string) => {
  let go!: () => void, reached!: () => void;
  const gate = new Promise<void>((resolve) => (go = resolve)), there = new Promise<void>((resolve) => (reached = resolve));
  home.state.before = async (asked) => {
    if (!asked.startsWith(what)) return;
    reached();
    await gate;
  };
  return { go, there };
};
/** The same browser in another tab: its own memory, the same storage and channel. */
async function otherTab() {
  vi.resetModules();
  return import('./tree-store');
}
const home = () => {
  const space = server('ada@home');
  space.folder('a', 'Alpha');
  space.folder('b', 'Beta', 'a');
  space.file('f1', 'one.txt');
  space.file('f2', 'two.txt', 'b');
  return space;
};

beforeEach(() => clearTree());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('reading a space whole', () => {
  it('uses nothing until every page and what changed meanwhile are here', async () => {
    await openTree('ada', ['home']);
    const space = home();
    const last = held(space, 'changes');
    const run = followTree('home', space.read);
    await last.there;
    expect(await stored()).toHaveLength(4);
    expect(await names()).toBeNull();
    last.go();
    expect(await run).toBe(true);
    expect([await names(), await names('home', 'a'), await names('home', 'b')]).toEqual([['Alpha', 'one.txt'], ['Beta'], ['two.txt']]);
  });

  it('is right when things change between the pages', async () => {
    await openTree('ada', ['home']);
    const space = home();
    const steps = [
      () => space.file('f9', 'made.txt', 'a'),
      () => (space.folder('b', 'Renamed'), space.remove('f1')),
      () => space.file('f2', 'moved.txt', 'a'),
    ];
    space.state.before = async () => steps.shift()?.();
    expect(await followTree('home', space.read)).toBe(true);
    expect([await names(), await names('home', 'a'), await names('home', 'b')]).toEqual([['Alpha', 'Renamed'], ['made.txt', 'moved.txt'], []]);
  });

  it('goes on after an interruption, on this page or the next, from the page it had', async () => {
    await openTree('ada', ['home']);
    const space = home();
    space.state.before = async (asked) => { if (asked !== 'tree ') throw new Error('offline'); };
    expect(await followTree('home', space.read)).toBe(false);
    expect([await names(), (await stored()).length]).toEqual([null, 2]);
    expect(await treeCursor('home')).toBeNull();
    space.file('f3', 'since.txt');
    space.state.before = async () => {};
    const next = await otherTab();
    await next.openTree('ada', ['home']);
    expect(await next.followTree('home', space.read)).toBe(true);
    expect(space.state.asked.filter((asked) => asked === 'tree ')).toHaveLength(1);
    expect((await next.treeContents('home', 'root'))?.files.map((f) => f.name).sort()).toEqual(['one.txt', 'since.txt']);
  });

  it('starts over when its place in the changes is gone, and shows nothing until that is done', async () => {
    await openTree('ada', ['home']);
    const space = home();
    await followTree('home', space.read);
    space.remove('f1');
    space.file('f4', 'four.txt');
    space.file('f4', 'four.txt');
    space.state.floor = 6;
    const lost: boolean[] = [];
    const off = onTree((_, gone) => lost.push(gone));
    const pages = held(space, 'tree');
    const run = followTree('home', space.read);
    await pages.there;
    expect([await names(), await stored()]).toEqual([null, []]);
    pages.go();
    expect(await run).toBe(true);
    off();
    expect(lost).toEqual([true, false]);
    expect(await names()).toEqual(['Alpha', 'four.txt']);
  });

  it('gives up for now when it can never follow, as with a server that does not say', async () => {
    await openTree('ada', ['home']);
    const space = home();
    space.state.floor = 99;
    expect(await followTree('home', space.read)).toBe(false);
    expect(await names()).toBeNull();
  });

  it('is done once when two tabs do it', async () => {
    await openTree('ada', ['home']);
    const other = await otherTab();
    await other.openTree('ada', ['home']);
    const space = home();
    expect(await Promise.all([followTree('home', space.read), other.followTree('home', space.read)])).toEqual([true, true]);
    expect(await names()).toEqual(['Alpha', 'one.txt']);
    expect(await stored()).toHaveLength(4);
  });
});

describe('following it', () => {
  it('through moves, renames above a folder, and deletes', async () => {
    await openTree('ada', ['home']);
    const space = home();
    await followTree('home', space.read);
    expect((await treeFolder('home', 'b'))?.path).toBe('Alpha/Beta');
    // The server says only that Alpha was renamed, and nothing of what is in it.
    space.folder('a', 'Renamed');
    await followTree('home', space.read);
    expect((await treeFolder('home', 'b'))?.path).toBe('Renamed/Beta');
    space.remove('a');
    await followTree('home', space.read);
    // What hung below a deleted folder is not shown by its own address either.
    expect([await treeFolder('home', 'b'), await names('home', 'b')]).toEqual([null, null]);
  });

  it('answers the reads as the server does: order, shown names, pages, and no rights', async () => {
    await openTree('ada', ['home']);
    const space = server('ada@home', 500);
    space.folder('a', 'Alpha');
    for (let i = 0; i < 120; i++) space.file('f' + i, `n${String(i).padStart(3, '0')}`);
    await followTree('home', space.read);
    const ask = (input: object, pages = 1) => cached('home', reads.listFolder({ folderId: 'root', limit: 50, ...input }), pages);
    const first = await ask({ sort: 'name', order: 'desc', names: 'better' });
    expect([first?.data.length, first?.hasMore, first?.data[0]!.id]).toEqual([50, true, 'f119']);
    expect([(await ask({}, 3))?.data.length, (await ask({}, 3))?.hasMore]).toEqual([120, false]);
    expect((await cached('home', reads.listFolders({ folderId: 'root' }), 1))?.data.map((f) => f.name)).toEqual(['Alpha']);
    expect((await cached('home', reads.getFolder({ folderId: 'a' }), 1))?.data).toMatchObject({ name: 'Alpha', canWrite: false, canManage: false });
    // Read whole, so one with nothing in it is empty. One that is not there is not.
    expect((await cached('home', reads.listFolder({ folderId: 'a' }), 1))?.data).toEqual([]);
    expect(await cached('home', reads.listFolder({ folderId: 'nowhere' }), 1)).toBeUndefined();
    await forgetFolder('home', 'a');
    expect(await treeFolder('home', 'a')).toBeNull();
  });

  it('orders names as the server does, also where JavaScript would not', async () => {
    await openTree('ada', ['home']);
    const space = server('ada@home', 500);
    const all = ['\u{1F600}.txt', '\uFF21.txt', '\uE000', 'a', 'ab', 'B', '\u00e5', '\u{1F600}', '\u{20000}', '\uFFFD'];
    all.forEach((name, i) => space.file('f' + i, name));
    await followTree('home', space.read);
    // SQLite compares the UTF-8 bytes.
    const bytes = [...all].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    const order = async (order: 'asc' | 'desc') => (await cached('home', reads.listFolder({ folderId: 'root', order }), 1))?.data.map((f) => f.name);
    expect([await order('asc'), await order('desc')]).toEqual([bytes, [...bytes].reverse()]);
  });
});

describe('shown only when the server has said so', () => {
  /** A browser that read everything before, opened again. */
  async function again(login = 'ada', slugs = ['home']) {
    await openTree('ada', ['home']);
    const space = home();
    await followTree('home', space.read);
    const tab = await otherTab();
    await tab.openTree(login, slugs);
    return { space, tab, seen: async () => (await tab.treeContents('home', 'root'))?.files.length ?? null };
  }

  it('not when signed in, only when the space has answered', async () => {
    const { space, tab, seen } = await again();
    expect([await seen(), await stored()].flat()).toHaveLength(5);
    const answer = held(space, 'changes');
    const run = tab.followTree('home', space.read);
    await answer.there;
    expect(await seen()).toBeNull();
    answer.go();
    await run;
    expect(await seen()).toBe(1);
    // It had only to ask what changed.
    expect(space.state.asked.filter((asked) => asked.startsWith('tree'))).toHaveLength(2);
  });

  it('not while the space cannot be reached', async () => {
    const { space, tab, seen } = await again();
    space.state.status = 500;
    await tab.followTree('home', space.read);
    expect([await seen(), (await stored()).length]).toEqual([null, 4]);
  });

  for (const status of [403, 404, 410])
    it(`not, and not kept either, when it answers ${status}`, async () => {
      const { space, tab, seen } = await again();
      space.state.status = status;
      await tab.followTree('home', space.read);
      expect([await seen(), await stored()]).toEqual([null, []]);
    });

  it('not to someone else signed in here', async () => {
    const { space, tab, seen } = await again('bo');
    expect(await stored()).toEqual([]);
    space.state.viewer = 'bo@home';
    await tab.followTree('home', space.read);
    expect([await seen(), (await stored()).every((row) => row.startsWith('bo@home'))]).toEqual([1, true]);
  });

  it('not for who the same login was there before: the rows were another’s', async () => {
    const { space, tab, seen } = await again();
    space.state.viewer = 'ada2@home';
    const pages = held(space, 'tree');
    const run = tab.followTree('home', space.read);
    await pages.there;
    expect([await seen(), await stored()]).toEqual([null, []]);
    pages.go();
    await run;
    expect((await stored()).every((row) => row.startsWith('ada2@home'))).toBe(true);
  });

  it('not a space that is no longer among the person’s', async () => {
    await again('ada', ['work']);
    expect(await stored()).toEqual([]);
  });

  it('not longer than an answer holds', async () => {
    const { space, tab, seen } = await again();
    await tab.followTree('home', space.read);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + FRESH + 1);
    expect(await seen()).toBeNull();
    await tab.followTree('home', space.read);
    expect(await seen()).toBe(1);
    vi.restoreAllMocks();
  });

  it('keeps the spaces of one person apart', async () => {
    await openTree('ada', ['home', 'work']);
    const one = home(), two = server('ada@work');
    two.file('f1', 'work.txt');
    await Promise.all([followTree('home', one.read), followTree('work', two.read)]);
    expect([await names(), await names('work')]).toEqual([['Alpha', 'one.txt'], ['work.txt']]);
    two.state.status = 403;
    await followTree('work', two.read);
    expect([await names(), await names('work')]).toEqual([['Alpha', 'one.txt'], null]);
  });
});

describe('taken away', () => {
  async function open() {
    await openTree('ada', ['home']);
    const space = home();
    await followTree('home', space.read);
    const lost: string[] = [];
    const off = onTree((slug, gone) => gone && lost.push(slug));
    return { space, lost, off };
  }

  for (const [how, end] of [
    ['signing out', () => clearForSignOut()],
    ['a refused session', (s: ReturnType<typeof server>) => ((s.state.status = 401), followTree('home', s.read))],
    ['a refused space', () => forgetSpace('home')],
  ] as const)
    it(`by ${how}: said at once, nothing kept`, async () => {
      const { space, lost, off } = await open();
      await end(space);
      off();
      expect([lost, await names(), await stored()]).toEqual([['home'], null, []]);
    });

  for (const [how, end] of [['signed out', (t: typeof import('./tree-store')) => t.clearTree()], ['refused', (t: typeof import('./tree-store')) => t.forgetSpace('home')]] as const)
    it(`in this tab when another is ${how}`, async () => {
      const { lost, off } = await open();
      const tab = await otherTab();
      await tab.openTree('ada', ['home']);
      expect(lost).toEqual([]);
      await end(tab);
      await expect.poll(() => lost).toEqual(['home']);
      off();
      expect(await names()).toBeNull();
    });

  it('on a page the browser had put away', async () => {
    const { space, lost, off } = await open();
    lapse();
    off();
    expect([lost, await names()]).toEqual([['home'], null]);
    await followTree('home', space.read);
    expect(await names()).toEqual(['Alpha', 'one.txt']);
  });

  for (const what of ['tree', 'changes'])
    for (const [how, end, reopen] of [
      ['the session ended and began again', () => clearTree(), () => openTree('ada', ['home'])],
      ['the space refused', () => forgetSpace('home'), async () => {}],
    ] as const)
      it(`does not come back with an answer (${what}) asked for before ${how}`, async () => {
        await openTree('ada', ['home']);
        const space = home();
        const late = held(space, what);
        const run = followTree('home', space.read);
        await late.there;
        await end();
        await reopen();
        late.go();
        expect(await run).toBe(false);
        expect([await names(), await stored()]).toEqual([null, []]);
      });

  it('does not come back with an answer asked for before another tab signed out', async () => {
    const { space, off } = await open();
    const tab = await otherTab();
    await tab.openTree('ada', ['home']);
    space.file('f7', 'late.txt');
    const late = held(space, 'changes');
    const run = followTree('home', space.read);
    await late.there;
    await tab.clearTree();
    await tab.openTree('bo', ['home']);
    late.go();
    expect(await run).toBe(false);
    off();
    expect([await names(), await stored()]).toEqual([null, []]);
  });

  it('gives no answer to a look that was under way', async () => {
    const { off } = await open();
    const look = treeContents('home', 'root');
    const end = forgetSpace('home');
    expect(await look).toBeNull();
    await end;
    off();
  });

  it('ends everything when a space answers as another person than it did on this page', async () => {
    const { space, lost, off } = await open();
    space.state.viewer = 'bo@home';
    await followTree('home', space.read);
    off();
    expect([lost, await stored()]).toEqual([['home'], []]);
  });
});

describe('what the person may no longer see, which the feed does not say (#514)', () => {
  async function open() {
    await openTree('ada', ['home']);
    const space = home();
    expect(await followTree('home', space.read)).toBe(true);
    const lost: string[] = [];
    const off = onTree((slug, gone) => gone && lost.push(slug));
    space.state.asked = [];
    return { space, lost, off };
  }
  const read = (space: ReturnType<typeof home>) => space.state.asked.filter((asked) => asked.startsWith('tree')).length;

  it('a folder hidden with what is in it: it goes from the copy and the screen, here and in every tab, and the rest stays', async () => {
    const { space, lost, off } = await open();
    const tab = await otherTab();
    await tab.openTree('ada', ['home']);
    // Showing it too: only what a tab shows is taken off its screen.
    expect(await tab.followTree('home', space.read)).toBe(true);
    space.state.asked = [];
    const there: string[] = [];
    const offThere = tab.onTree((slug, gone) => gone && there.push(slug));
    space.hide('b', 'f2');
    expect(await followTree('home', space.read)).toBe(true);
    await expect.poll(() => there).toEqual(['home']);
    off(), offThere();
    expect(lost).toEqual(['home']);
    expect(read(space)).toBeGreaterThan(0);
    expect([await names(), await names('home', 'a'), await names('home', 'b')]).toEqual([['Alpha', 'one.txt'], [], null]);
    expect(await stored()).toEqual(['ada@home Alpha', 'ada@home one.txt']);
  });

  it('a file moved out of sight goes too, and so do the bytes the browser kept', async () => {
    const { space, off } = await open();
    const asked = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', asked);
    space.hide('f1');
    expect(await followTree('home', space.read)).toBe(true);
    expect(asked).toHaveBeenCalledWith('/api/forget-cached', expect.objectContaining({ method: 'POST' }));
    off();
    expect(await names()).toEqual(['Alpha']);
    expect(await stored()).not.toContain('ada@home one.txt');
  });

  it('seen again: it comes back without anything done by hand', async () => {
    const { space, off } = await open();
    space.hide('b', 'f2');
    await followTree('home', space.read);
    space.show('b', 'f2');
    expect(await followTree('home', space.read)).toBe(true);
    off();
    expect([await names('home', 'a'), await names('home', 'b')]).toEqual([['Beta'], ['two.txt']]);
  });

  it('what was never seen changes nothing: not told, not read again', async () => {
    const { space, lost, off } = await open();
    const asked = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', asked);
    space.state.hidden.add('s').add('f8');
    space.folder('s', 'Secret');
    space.file('f8', 'plans.txt', 's');
    expect(await followTree('home', space.read)).toBe(true);
    off();
    expect([lost, read(space), asked.mock.calls.length]).toEqual([[], 0, 0]);
    expect(JSON.stringify(await stored())).not.toMatch(/Secret|plans/);
  });

  it('an answer another tab asked for before it was found out does not bring it back', async () => {
    const { space, off } = await open();
    const tab = await otherTab();
    await tab.openTree('ada', ['home']);
    expect(await tab.followTree('home', space.read)).toBe(true);
    const there: string[] = [];
    const offThere = tab.onTree((slug, gone) => gone && there.push(slug));
    space.file('f7', 'late.txt', 'b');
    const late = held(space, 'changes');
    const run = tab.followTree('home', space.read);
    await late.there;
    space.state.before = async () => {};
    space.hide('b', 'f2', 'f7');
    expect(await followTree('home', space.read)).toBe(true);
    await expect.poll(() => there).toEqual(['home']);
    late.go();
    await run;
    off(), offThere();
    expect(JSON.stringify(await stored())).not.toMatch(/Beta|two|late/);
    expect(await names('home', 'a')).toEqual([]);
  });

  it('put away while the copy is being compared: not shown, even when it is the same', async () => {
    const { space, off } = await open();
    let go!: () => void;
    const gate = new Promise<void>((done) => (go = done));
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let comparing!: () => void;
    const there = new Promise<void>((done) => (comparing = done));
    let first = true;
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (...args: Parameters<typeof digest>) => {
      // The fake server works it out first; the second is the browser's own.
      if (!first) (comparing(), await gate);
      first = false;
      return digest(...args);
    });
    const run = followTree('home', space.read);
    await there;
    lapse();
    go();
    expect(await run).toBe(false);
    vi.restoreAllMocks();
    off();
    expect(await names()).toBeNull();
  });

  it('still not the same when read again: nothing is shown, and nothing kept', async () => {
    const { space, off } = await open();
    space.state.lies = true;
    expect(await followTree('home', space.read)).toBe(false);
    off();
    expect([await names(), await stored()]).toEqual([null, []]);
  });

  it('a server that does not say leaves the copy as it was', async () => {
    const { space, lost, off } = await open();
    space.state.says = false;
    space.file('f3', 'three.txt');
    expect(await followTree('home', space.read)).toBe(true);
    off();
    expect([lost, read(space), await names()]).toEqual([[], 0, ['Alpha', 'one.txt', 'three.txt']]);
  });
});

describe('two tabs, as far as storage alone can tell', () => {
  async function two() {
    await openTree('ada', ['home']);
    const space = home();
    await followTree('home', space.read);
    const tab = await otherTab();
    await tab.openTree('ada', ['home']);
    return { space, tab };
  }

  it('an older answer does not go over what another tab has heard since', async () => {
    const { space, tab } = await two();
    space.file('f1', 'older.txt');
    const late = held(space, 'changes');
    const run = followTree('home', space.read);
    await late.there;
    space.state.before = async () => {};
    space.file('f1', 'newer.txt');
    await tab.followTree('home', space.read);
    late.go();
    await run;
    expect(await stored()).toContain('ada@home newer.txt');
  });

  it('what another tab is reading anew is not shown here half read', async () => {
    const { space, tab } = await two();
    space.state.floor = 99;
    space.state.before = async (asked) => { if (asked.startsWith('tree f')) throw new Error('offline'); };
    await tab.followTree('home', space.read);
    expect((await stored()).length).toBeGreaterThan(0);
    expect(await names()).toBeNull();
  });

  it('a copy whose changes are half read is not yet whole', async () => {
    await openTree('ada', ['home']);
    const space = home();
    space.state.before = async (asked) => {
      if (asked === 'tree ') for (const n of [5, 6, 7, 8]) space.file('f' + n, n + '.txt');
      if (asked === 'changes 6') throw new Error('offline');
    };
    await followTree('home', space.read);
    expect(space.state.asked).toContain('changes 6');
    expect(await treeCursor('home')).toBeNull();
  });

  it('a session that is another now is neither shown nor added to, without a word from its tab', async () => {
    await two();
    const database = await openDB('canopy-tree', 1);
    const session = await database.get('session', 'session');
    await database.put('session', { ...session, epoch: session.epoch + 1 });
    database.close();
    expect(await names()).toBeNull();
    const before = await stored(), space = home();
    space.file('f8', 'more.txt');
    expect(await followTree('home', space.read)).toBe(false);
    expect([await stored(), space.state.asked]).toEqual([before, []]);
  });

  it('spaces are read whole one after another', async () => {
    await openTree('ada', ['home', 'work']);
    const order: string[] = [];
    const [one, other] = ['home', 'work'].map((slug) => {
      const space = server('ada@' + slug);
      for (const n of [1, 2, 3, 4, 5]) space.file('f' + n, slug + n);
      space.state.before = async (asked) => { if (asked.startsWith('tree')) order.push(slug); };
      return space;
    });
    await Promise.all([followTree('home', one!.read), followTree('work', other!.read)]);
    expect(order).toEqual(['home', 'home', 'home', 'work', 'work', 'work']);
  });
});

describe('a space in v2', () => {
  const site = { slug: 'home', name: 'Home', current: false };
  it('does not draw the copy while it has not heard of what was saved here', async () => {
    await openTree('ada', ['home']);
    let up = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      !up ? Response.json({ detail: 'down' }, { status: 500 })
      : String(url).includes('/tree') ? Response.json({ viewer: 'p', folders: [], files: [], next: null, cursor: '1' })
      : Response.json({ viewer: 'p', changes: [], cursor: '1', hasMore: false, reset: false })));
    const space = new Space(site);
    try {
      expect(space.behind).toBe(false);
      space.saved();
      await space.follow();
      expect(space.behind).toBe(true);
      up = true;
      await space.follow();
      expect(space.behind).toBe(false);
    } finally {
      space.close();
    }
  });

  it('asks nothing for the copy until it is known who is signed in', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
    const space = new Space(site);
    await space.follow();
    expect(fetch).not.toHaveBeenCalled();
    space.close();
  });
});
