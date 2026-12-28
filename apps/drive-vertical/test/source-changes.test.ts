/**
 * Rename, move, delete and new folder in a space whose files live in a bucket: the drive is the real
 * one, with the connector as `connectors.ts` wires it. Only the bucket and the relay are fake.
 */
import { describe, expect, it, vi } from 'vitest';
import { CHANGE_GIVEN_UP_MS, ROOT_FOLDER_ID, DRIVE_PERM } from '@canopy/scope-drive';
import { DELETE_CONFIRMED, type SourceChange } from '@canopy/scope-drive/spec/model';
import { world } from './source-world';

vi.setConfig({ testTimeout: 30_000 });

type World = Awaited<ReturnType<typeof world>>;
type Answer = { id: string; name: string; change?: SourceChange; kept?: string };

/** A connected space that has read what is in its bucket. `backup: []` keeps no copies; the default keeps them all. */
async function space(files: Record<string, string>, backup?: string[]) {
  const w = await world('s3', backup ? { backup } : { backup: [''] });
  for (const [key, text] of Object.entries(files)) w.s3.put(key, text);
  await w.connect(); await w.sweep();
  w.s3.calls.length = 0;
  const changes = async () => (await w.scope.invoke<{ changes: SourceChange[] }>('drive/source-changes', {})).changes;
  const file = async (name: string, folder = '') => (await w.list(folder ? await w.folderAt(folder) : ROOT_FOLDER_ID)).find((f) => f.name === name)!;
  /** As the app asks: a delete goes out only after its dialog, and says so. */
  const invoke = (op: string, input: object) =>
    w.scope.invoke<Answer>(`drive/${op}`, ['trash-file', 'delete-folder'].includes(op) || (input as { answer?: string }).answer === 'retry' ? { confirm: DELETE_CONFIRMED, ...input } : input);
  const trash = async () => (await w.scope.invoke<{ entries: { id: string; name: string }[] }>('drive/list-trash', {})).entries;
  const paths = async () => {
    const out: string[] = [];
    const walk = async (id: string, at: string) => {
      for (const f of await w.list(id)) out.push(`${at}${f.name}`);
      for (const d of (await w.scope.invoke<{ entries: { id: string; name: string }[] }>('drive/list-folders', { folderId: id })).entries) { out.push(`${at}${d.name}/`); await walk(d.id, `${at}${d.name}/`); }
    };
    await walk(ROOT_FOLDER_ID, '');
    return out.sort();
  };
  const keys = () => [...w.s3.objects.keys()].sort();
  return { ...w, changes, file, invoke, trash, paths, keys };
}
const refused = (w: { s3: World['s3']; ctx: World['ctx'] }, code = 403) => {
  const real = w.s3.fetch;
  const fetch = async (url: string, init?: { method?: string }) => (init?.method === 'PUT' || init?.method === 'DELETE' ? new Response('<Error><Code>AccessDenied</Code><Message>not allowed</Message></Error>', { status: code }) : real(url, init));
  Object.assign(w.ctx, { fetch });
  return () => { Object.assign(w.ctx, { fetch: real }); };
};

describe('a file keeps what it is', () => {
  it.each([['rename', 'B.txt', ''], ['move', 'A.txt', 'Box']] as const)('through a %s: its id, versions, links, labels, comments, access and Memory', async (op, name, folder) => {
    const w = await space({ 'A.txt': 'hello', 'Box/x.txt': 'x' });
    const { id, current_version_id: versionId } = await w.file('A.txt');
    const box = await w.folderAt('Box');
    await w.invoke('update-file-details', { fileId: id, description: 'mine', labels: ['tax'], expectedRevision: 0 });
    await w.invoke('add-comment', { fileId: id, body: 'look' });
    await w.invoke('record-graph-suggestions', { fileId: id, versionId, extractedBy: 'test', validTime: null,
      entities: [{ ref: 'e1', type: 'Organization', name: 'Acme' }], claims: [{ subject: 'document', predicate: 'provider', object: { ref: 'e1' }, confidence: 0.9 }] });
    const task = await w.scope.invoke<{ id: string }>('drive/create-task', { title: 'Pay' });
    await w.invoke('link-task', { taskId: task.id, kind: 'file', ref: id });
    const friend = await w.person();
    await friend.grant(DRIVE_PERM.read, 'file', id);
    const about = async () => ({
      details: await w.invoke('file-details', { fileId: id }), comments: await w.invoke('list-comments', { fileId: id }), versions: await w.invoke('file-versions', { fileId: id }),
      claims: (await w.scope.invoke<{ claims: { id: string }[] }>('drive/file-graph', { fileId: id })).claims.map((claim) => claim.id), tasks: await w.invoke('file-tasks', { fileId: id }),
    });
    const before = await about();
    expect(before.claims).toHaveLength(1);

    const answer = op === 'rename' ? await w.invoke('rename-file', { fileId: id, name }) : await w.invoke('move-file', { fileId: id, folderId: box });
    // Asked, and not done: the file is where it was until the storage has done it.
    expect(answer).toMatchObject({ id, name: 'A.txt', change: { op, state: 'sending', entityId: id, error: null } });
    expect(await w.paths()).toContain('A.txt');
    await w.deliver();

    expect(await w.changes()).toEqual([]);
    expect((await w.file(name, folder)).id).toBe(id);
    expect(w.keys()).toEqual([`${folder ? `${folder}/` : ''}${name}`, 'Box/x.txt'].sort());
    expect(await about()).toEqual(before);
    expect((await friend.scope.invoke<{ file: { id: string } }>('drive/get-file', { fileId: id })).file.id).toBe(id);
    // And a sync finds nothing left to do: no second file, no new version, no bytes read again.
    await w.settle();
    expect((await w.file(name, folder)).id).toBe(id);
    expect(await w.versions(id)).toBe(1);
    expect(w.downloads()).toBe(0);
  });

  it('through a rename and a move of its folder, whose access follows it', async () => {
    const w = await space({ 'Docs/Tax/a.txt': 'a', 'Docs/b.txt': 'b', 'Archive/c.txt': 'c' });
    const a = await w.file('a.txt', 'Docs/Tax'), docs = await w.folderAt('Docs'), tax = await w.folderAt('Docs/Tax'), archive = await w.folderAt('Archive');
    const friend = await w.person();
    await w.invoke('share-folder', { folderId: tax, principal: friend.id, permission: 'drive:write' });
    await w.invoke('rename-folder', { folderId: docs, name: 'Papers' });
    await w.deliver();
    await w.invoke('move-folder', { folderId: tax, parentId: archive });
    await w.deliver();
    expect(await w.paths()).toEqual(['Archive/', 'Archive/Tax/', 'Archive/Tax/a.txt', 'Archive/c.txt', 'Papers/', 'Papers/b.txt']);
    expect([await w.folderAt('Papers'), await w.folderAt('Archive/Tax'), (await w.file('a.txt', 'Archive/Tax')).id]).toEqual([docs, tax, a.id]);
    await friend.scope.invoke('drive/update-file-details', { fileId: a.id, description: 'x', labels: [], expectedRevision: 0 });
    await w.settle();
    expect((await w.file('a.txt', 'Archive/Tax')).id).toBe(a.id);
  });

  it('when a new file comes to its old name: that one is a file of its own, and the sync goes on', async () => {
    const w = await space({ 'a.txt': 'first' });
    const first = await w.file('a.txt');
    await w.invoke('rename-file', { fileId: first.id, name: 'b.txt' });
    await w.deliver();
    w.s3.put('a.txt', 'second'); w.s3.put('z.txt', 'after');
    await w.settle();
    expect(await w.paths()).toEqual(['a.txt', 'b.txt', 'z.txt']);
    const second = await w.file('a.txt');
    expect(second.id).not.toBe(first.id);
    expect([await w.text(first.id), await w.text(second.id)]).toEqual(['first', 'second']);
    // The same for one uploaded here, after the second has moved on as well.
    await w.invoke('rename-file', { fileId: second.id, name: 'c.txt' });
    await w.deliver();
    const third = await w.upload('a.txt', 'third');
    await w.settle();
    expect(await w.text(third.file.id)).toBe('third');
    expect(await w.paths()).toEqual(['a.txt', 'b.txt', 'c.txt', 'z.txt']);
    expect(w.s3.text('a.txt')).toBe('third');
  });

  it('keeps the name it came with, as any rename by a person does', async () => {
    const w = await space({ 'scan0001.pdf': 'x' });
    const { id } = await w.file('scan0001.pdf');
    await w.invoke('rename-file', { fileId: id, name: 'Lease.pdf' });
    await w.deliver();
    expect((await w.scope.invoke<{ file: unknown }>('drive/get-file', { fileId: id })).file).toMatchObject({ name: 'Lease.pdf', original_name: 'scan0001.pdf', pinned_name: 'Lease.pdf' });
  });
});

it('makes no copy in Canopy’s storage for any change, where the space keeps none', async () => {
  const w = await space({ 'a.txt': 'a', 'Docs/b.txt': 'b', 'Docs/c.txt': 'c' }, []);
  const stored = () => w.count('SELECT COUNT(*) FROM _substrat_attachments');
  expect(await stored()).toBe(0);
  await w.invoke('rename-file', { fileId: (await w.file('a.txt')).id, name: 'z.txt' });
  await w.invoke('rename-folder', { folderId: await w.folderAt('Docs'), name: 'Papers' });
  await w.invoke('create-folder', { parentId: ROOT_FOLDER_ID, name: 'New' });
  await w.deliver();
  await w.invoke('move-file', { fileId: (await w.file('b.txt', 'Papers')).id, folderId: await w.folderAt('New') });
  await w.invoke('trash-file', { fileId: (await w.file('c.txt', 'Papers')).id });
  await w.settle();
  expect(await w.paths()).toEqual(['New/', 'New/b.txt', 'Papers/', 'z.txt']);
  expect(w.keys()).toEqual(['New/b.txt', 'z.txt']);
  expect(await stored()).toBe(0);
  expect(w.downloads()).toBe(0);
});

describe('a change that does not go through', () => {
  it('leaves the file where it was, says why, and can be tried again', async () => {
    const w = await space({ 'a.txt': 'a' });
    const { id } = await w.file('a.txt');
    w.s3.put('a.txt', 'a');
    w.s3.put('b.txt', 'theirs');
    await w.invoke('rename-file', { fileId: id, name: 'b.txt' });
    await w.deliver();
    const [change] = await w.changes();
    expect(change).toMatchObject({ state: 'failed', taken: true, canRetry: true, name: 'a.txt', newName: 'b.txt', error: "'b.txt' already exists in the bucket" });
    expect(w.s3.text('b.txt')).toBe('theirs');
    expect((await w.file('a.txt')).id).toBe(id);
    // Another name, straight from the failed change.
    const answer = await w.scope.invoke<{ change: SourceChange }>('drive/answer-source-change', { changeId: change!.id, answer: 'retry', name: 'c.txt' });
    expect(answer.change).toMatchObject({ state: 'sending', newName: 'c.txt' });
    await w.deliver();
    expect(await w.changes()).toEqual([]);
    expect((await w.file('c.txt')).id).toBe(id);
  });

  it('says what keeps it while the platform tries again, and can be stopped', async () => {
    const w = await space({ 'a.txt': 'a' });
    const { id } = await w.file('a.txt'), allow = refused(w, 503);
    await w.invoke('rename-file', { fileId: id, name: 'b.txt' });
    await w.deliver();
    const [change] = await w.changes();
    expect(change).toMatchObject({ state: 'sending', canRetry: false, error: expect.any(String) });
    await expect(w.invoke('answer-source-change', { changeId: change!.id, answer: 'retry' })).rejects.toThrow('still on its way');
    await w.invoke('answer-source-change', { changeId: change!.id, answer: 'dismiss' });
    allow();
    // The platform still has the delivery, and nothing comes of it.
    await w.deliver(); await w.settle();
    expect(w.keys()).toEqual(['a.txt']);
    expect((await w.file('a.txt')).id).toBe(id);
    expect(await w.changes()).toEqual([]);
  });

  it('reads as failed once the platform must have given up, and a delivery after that does nothing', async () => {
    const w = await space({ 'a.txt': 'a' });
    const { id } = await w.file('a.txt');
    await w.invoke('trash-file', { fileId: id });
    w.clock.now += CHANGE_GIVEN_UP_MS + 1;
    const [change] = await w.changes();
    expect(change).toMatchObject({ state: 'failed', canRetry: true, error: 'The storage did not answer.' });
    await w.deliver();
    expect(w.keys()).toEqual(['a.txt']);
    await w.invoke('answer-source-change', { changeId: change!.id, answer: 'retry' });
    await w.deliver();
    expect(w.keys()).toEqual([]);
    expect(await w.changes()).toEqual([]);
  });

  it('is refused at once where it can be known: taken names, its own folder, limits, a change under way, a file on its way', async () => {
    const many = Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`Big/${i}.txt`, `${i}`]));
    const w = await space({ 'a.txt': 'a', 'b.txt': 'b', 'Box/a.txt': 'x', 'Box/In/y.txt': 'y', ...many });
    const a = await w.file('a.txt'), box = await w.folderAt('Box'), inner = await w.folderAt('Box/In'), big = await w.folderAt('Big');
    const asked = (await w.asks()).length;
    await expect(w.invoke('rename-file', { fileId: a.id, name: 'b.txt' })).rejects.toThrow("'b.txt' already exists in this space. Pick another name.");
    await expect(w.invoke('rename-file', { fileId: a.id, name: 'Box' })).rejects.toThrow('Pick another name');
    await expect(w.invoke('move-file', { fileId: a.id, folderId: box })).rejects.toThrow("'a.txt' already exists in 'Box'");
    await expect(w.invoke('create-folder', { parentId: ROOT_FOLDER_ID, name: 'b.txt' })).rejects.toThrow('Pick another name');
    await expect(w.invoke('move-folder', { folderId: box, parentId: inner })).rejects.toThrow('inside itself');
    await expect(w.invoke('rename-folder', { folderId: big, name: 'Bigger' })).rejects.toThrow('holds 41 files and folders. One with more than 40 has to be renamed on the storage itself');
    expect(await w.invoke('folder-contents', { folderId: big })).toEqual({ files: 41, folders: 0, copies: 41, objects: 41, here: false, seen: expect.any(String) });
    expect((await w.asks()).length).toBe(asked);

    await w.invoke('rename-folder', { folderId: box, name: 'Crate' });
    for (const [op, input] of [['rename-folder', { folderId: box, name: 'Chest' }], ['trash-file', { fileId: (await w.file('y.txt', 'Box/In')).id }], ['create-folder', { parentId: box, name: 'New' }]] as const) {
      await expect(w.invoke(op, input)).rejects.toThrow('is being changed on the storage right now');
    }
    // Nor is anything written to where it will not be.
    await expect(w.upload('new.txt', 'new', box)).rejects.toThrow('is being changed');
    const inBox = await w.file('a.txt', 'Box');
    expect((await w.save(inBox, 'edited')).status).toBe(409);
    await w.deliver();
    expect((await w.save(await w.file('a.txt', 'Crate'), 'edited')).status).toBe(201);
    await expect(w.invoke('rename-folder', { folderId: box, name: 'Chest' })).rejects.toThrow('still on its way to the storage');
    await w.settle();
    expect(w.s3.text('Crate/a.txt')).toBe('edited');
    await w.invoke('rename-file', { fileId: inBox.id, name: 'later.txt' });
    await w.settle();
    expect(w.s3.text('Crate/later.txt')).toBe('edited');
  });
});

describe('delete', () => {
  it('keeps Canopy’s copy in the trash where there is one, and nothing where there is none', async () => {
    const w = await space({ 'Kept/a.txt': 'a', 'Other/b.txt': 'b' }, ['Kept']);
    const a = await w.file('a.txt', 'Kept'), b = await w.file('b.txt', 'Other');
    expect([a.current_version_id, b.current_version_id]).toEqual([expect.any(String), null]);
    for (const { id } of [a, b]) expect((await w.invoke('trash-file', { fileId: id })).change).toMatchObject({ op: 'delete', state: 'sending' });
    expect(await w.trash()).toEqual([]);
    await w.deliver();
    expect(w.keys()).toEqual([]);
    expect((await w.trash()).map((f) => f.id)).toEqual([a.id]);
    // It can't be put back from here, and the trash does not pretend it can.
    await expect(w.invoke('restore-file', { fileId: a.id })).rejects.toThrow("you can't restore");
    // But it can be taken out.
    expect(await w.scope.invoke('drive/get-version', { fileId: a.id, versionId: a.current_version_id })).toMatchObject({ version: { id: a.current_version_id } });
    // A file by that name that comes later is another one; the copy stays in the trash.
    w.s3.put('Kept/a.txt', 'again');
    await w.settle();
    expect((await w.file('a.txt', 'Kept')).id).not.toBe(a.id);
    expect((await w.trash()).map((f) => f.id)).toEqual([a.id]);
  });

  it('takes a folder with all in it, keeps the copies, and leaves no empty folder behind', async () => {
    const w = await space({ 'Docs/': '', 'Docs/a.txt': 'a', 'Docs/Deep/b.txt': 'b', 'c.txt': 'c' });
    const docs = await w.folderAt('Docs'), copies = [(await w.file('a.txt', 'Docs')).id, (await w.file('b.txt', 'Docs/Deep')).id];
    const { cursor } = await w.scope.invoke<{ cursor: string }>('drive/changes', { limit: 100 });
    expect(await w.invoke('folder-contents', { folderId: docs })).toEqual({ files: 2, folders: 1, copies: 2, objects: 2, here: false, seen: expect.any(String) });
    await w.invoke('delete-folder', { folderId: docs });
    await w.deliver();
    expect(await w.changes()).toEqual([]);
    expect(w.keys()).toEqual(['c.txt']);
    expect(await w.paths()).toEqual(['c.txt']);
    expect((await w.trash()).map((f) => f.id).sort()).toEqual([...copies].sort());
    // An offline mirror drops the folders too.
    const { changes } = await w.scope.invoke<{ changes: { entityId: string; folder?: unknown }[] }>('drive/changes', { after: cursor, limit: 100 });
    expect(changes.find((c) => c.entityId === docs)).toMatchObject({ folder: null });
    await w.settle();
    expect(await w.paths()).toEqual(['c.txt']);
  });

  it('takes a big folder in several deliveries, and shows it gone only at the end', async () => {
    const w = await space(Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`Big/${i}.txt`, `${i}`])), []);
    await w.invoke('delete-folder', { folderId: await w.folderAt('Big') });
    await w.deliver();
    expect(await w.changes()).toMatchObject([{ state: 'sending', error: null }]);
    await w.deliver(); await w.deliver();
    expect(w.keys()).toEqual([]);
    expect(await w.changes()).toEqual([]);
    expect(await w.paths()).toEqual([]);
  });

  it('never takes what Canopy has not read: nothing goes, and it says so', async () => {
    const w = await space({ 'a.txt': 'a', 'Docs/b.txt': 'b' });
    w.s3.put('a.txt', 'edited since'); w.s3.put('Docs/new.txt', 'new');
    await w.invoke('trash-file', { fileId: (await w.file('a.txt')).id });
    await w.invoke('delete-folder', { folderId: await w.folderAt('Docs') });
    await w.deliver();
    expect(w.keys()).toEqual(['Docs/b.txt', 'Docs/new.txt', 'a.txt']);
    expect((await w.changes()).map((c) => [c.state, c.error])).toEqual([['failed', expect.stringContaining('was not deleted')], ['failed', expect.stringContaining('was not deleted')]]);
    expect(await w.trash()).toEqual([]);
    await w.sweep();
    for (const { id, kind, entityId } of await w.changes()) {
      const seen = kind === 'folder' ? (await w.scope.invoke<{ seen: string }>('drive/folder-contents', { folderId: entityId })).seen : undefined;
      await w.invoke('answer-source-change', { changeId: id, answer: 'retry', seen });
    }
    await w.deliver();
    expect(w.keys()).toEqual([]);
  });

  it('takes a file that never reached the storage off the space at once, and asks nothing of the storage', async () => {
    const w = await space({ 'a.txt': 'theirs' });
    const allow = refused(w, 403);
    const { file } = await w.upload('mine.txt', 'mine');
    await w.deliver();
    expect(await w.send(file.id)).toMatchObject({ state: 'failed' });
    await expect(w.invoke('rename-file', { fileId: file.id, name: 'x.txt' })).rejects.toThrow('is not on the storage yet');
    const before = (await w.asks()).length;
    expect((await w.invoke('trash-file', { fileId: file.id })).change).toBeUndefined();
    allow();
    expect((await w.asks()).length).toBe(before);
    expect((await w.trash()).map((f) => f.id)).toEqual([file.id]);
    await w.settle();
    expect(w.keys()).toEqual(['a.txt']);
  });
});

describe('deleting a folder only the space’s owners see', () => {
  /** `Bank` is one; the editor and the member have no "Can see" there, the friend has. `backup: []` keeps no copies. */
  async function bank(files: Record<string, string>, restricted: string, backup?: string[]) {
    const w = await space(files, backup);
    const id = await w.folderAt(restricted);
    w.restrict(id);
    const editor = await w.person('editor'), friend = await w.person('member'), member = await w.person('member');
    await w.invoke('share-folder', { folderId: id, principal: friend.id, permission: DRIVE_PERM.readRestricted });
    const entries = async (who: { scope: typeof w.scope }) => (await who.scope.invoke<{ entries: { id: string; folder_id: string; current_version_id: string }[] }>('drive/list-trash', {})).entries;
    const trashOf = async (who: { scope: typeof w.scope }) => (await entries(who)).map((f) => f.id).sort();
    /** These files are in the trash for those who saw them, and nowhere for the editor. */
    const kept = async (ids: string[]) => {
      expect(await trashOf(w)).toEqual([...ids].sort());
      expect(await trashOf(friend)).toEqual([...ids].sort());
      expect(await trashOf(editor)).toEqual([]);
      expect(await trashOf(member)).toEqual([]);
      // The copy itself, which whoever sees a file in the trash can take out.
      for (const file of await entries(w)) {
        const copy = { fileId: file.id, versionId: file.current_version_id };
        await friend.scope.invoke('drive/get-version', copy);
        await expect(editor.scope.invoke('drive/get-version', copy)).rejects.toThrow('drive:read');
      }
    };
    /** Nothing of `Bank` reaches those without "Can see": not the folder, its changes, its trash or why it stays. */
    const unseen = async () => {
      for (const who of [editor, member]) {
        expect(await trashOf(who)).toEqual([]);
        expect((await who.scope.invoke<{ changes: unknown[] }>('drive/source-changes', {})).changes).toEqual([]);
        expect((await who.scope.invoke<{ entries: { id: string }[] }>('drive/list-folders', { folderId: ROOT_FOLDER_ID })).entries.map((f) => f.id)).not.toContain(id);
        await expect(who.scope.invoke('drive/delete-folder', { folderId: id, confirm: DELETE_CONFIRMED })).rejects.toThrow(/drive:write|folder not found/);
      }
    };
    /** Every change the feed gives someone, from the start. */
    const feedOf = async (who: { scope: typeof w.scope }) => {
      const all: unknown[] = [];
      let after: string | undefined;
      for (let more = true; more; ) {
        const page = await who.scope.invoke<{ changes: unknown[]; cursor: string | null; hasMore: boolean }>('drive/changes', { limit: 100, ...(after ? { after } : {}) });
        all.push(...page.changes);
        after = page.cursor ?? after;
        more = page.hasMore;
      }
      return JSON.stringify(all);
    };
    return { ...w, id, editor, friend, member, entries, trashOf, kept, unseen, feedOf };
  }

  it('keeps its files in the trash for those who saw them only, and so does putting one back', async () => {
    const w = await bank({ 'Bank/a.txt': 'a', 'Bank/Deep/b.txt': 'b', 'Bank/old.txt': 'o', 'c.txt': 'c' }, 'Bank');
    const [a, b, old] = [(await w.file('a.txt', 'Bank')).id, (await w.file('b.txt', 'Bank/Deep')).id, (await w.file('old.txt', 'Bank')).id] as const;
    // One was in the trash before the folder went.
    await w.invoke('trash-file', { fileId: old });
    await w.deliver();
    await w.kept([old]);
    await w.invoke('delete-folder', { folderId: w.id });
    await w.deliver();
    expect(w.keys()).toEqual(['c.txt']);
    await w.kept([a, b, old]);
    // The folder stays to hold them, and says why.
    expect(await w.paths()).toEqual(['Bank/', 'c.txt']);
    expect(await w.changes()).toMatchObject([{ op: 'delete', state: 'failed', error: expect.stringContaining('the trash still holds files from it') }]);
    await w.settle();
    await w.kept([a, b, old]);

    // A folder by that name that comes back on the storage is the same one, seen by the same people.
    w.s3.realDates = true; w.s3.ahead = 60_000;
    w.s3.put('Bank/new.txt', 'n');
    await w.settle();
    expect(await w.folderAt('Bank')).toBe(w.id);
    await expect(w.editor.scope.invoke('drive/get-file', { fileId: (await w.file('new.txt', 'Bank')).id })).rejects.toThrow('drive:read');

    // Put back, once the space has no storage to follow any more.
    await w.scope.invoke('drive/clear-source', {});
    await w.invoke('restore-file', { fileId: b });
    await expect(w.editor.scope.invoke('drive/get-file', { fileId: b })).rejects.toThrow('drive:read');
    expect(await w.friend.scope.invoke('drive/get-file', { fileId: b })).toMatchObject({ file: { id: b, state: 'live' } });
  });

  it('and so when a folder above it is deleted, or one in it', async () => {
    const above = await bank({ 'Archive/open.txt': 'o', 'Archive/Vault/Deep/v.txt': 'v', 'c.txt': 'c' }, 'Archive/Vault');
    const v = (await above.file('v.txt', 'Archive/Vault/Deep')).id, open = (await above.file('open.txt', 'Archive')).id;
    await above.invoke('delete-folder', { folderId: await above.folderAt('Archive') });
    await above.deliver();
    expect(await above.trashOf(above)).toEqual([v, open].sort());
    // What the editor could read stays readable, and the folder on the way to the hidden one says nothing of it.
    expect(await above.trashOf(above.editor)).toEqual([open]);
    expect(JSON.stringify(await above.editor.scope.invoke('drive/source-changes', {}))).not.toContain('Vault');

    const inside = await bank({ 'Bank/Year/Deep/b.txt': 'b', 'Bank/Year/a.txt': 'a' }, 'Bank');
    const b = (await inside.file('b.txt', 'Bank/Year/Deep')).id, year = await inside.folderAt('Bank/Year');
    const deep = await inside.folderAt('Bank/Year/Deep');
    await inside.invoke('delete-folder', { folderId: deep });
    await inside.deliver();
    // That it went is told to who saw it, and to nobody else: the feed gives no hidden id, nor how many went.
    expect(await inside.feedOf(inside.friend)).toContain(deep);
    for (const who of [inside.editor, inside.member]) expect(await inside.feedOf(who)).not.toContain(deep);
    expect(await inside.changes()).toEqual([]);
    expect(await inside.paths()).toEqual(['Bank/', 'Bank/Year/', 'Bank/Year/a.txt']);
    await inside.kept([b]);
    // To the folder above as anywhere else: the same people see that one.
    expect(await inside.entries(inside)).toMatchObject([{ id: b, folder_id: year }]);
  });

  it('and so for one the storage never had', async () => {
    const w = await bank({ 'Bank/a.txt': 'a', 'c.txt': 'c' }, 'Bank');
    const a = (await w.file('a.txt', 'Bank')).id;
    w.s3.objects.delete('Bank/a.txt');
    await w.settle();
    await w.kept([a]);
    // Not a fault: done, with why it stays, and nothing left on its way or failed.
    expect(await w.invoke('delete-folder', { folderId: w.id })).toEqual({ id: w.id, kept: expect.stringContaining('the trash still holds files from it') });
    expect(await w.changes()).toEqual([]);
    await w.kept([a]);
    expect(await w.paths()).toEqual(['Bank/', 'c.txt']);
    await w.unseen();
  });

  it('stays in a space that keeps no copies, for what is known about its files, and says so without the trash', async () => {
    const w = await bank({ 'Bank/a.txt': 'a', 'Bank/Deep/b.txt': 'b', 'c.txt': 'c' }, 'Bank', []);
    const [a, b] = [(await w.file('a.txt', 'Bank')).id, (await w.file('b.txt', 'Bank/Deep')).id] as const;
    await w.invoke('add-comment', { fileId: a, body: 'paid' });
    await w.invoke('delete-folder', { folderId: w.id });
    await w.deliver();
    expect(w.keys()).toEqual(['c.txt']);
    // Nothing is in the trash: Canopy held no copy. The files stay in the folder, so nothing of them goes up.
    for (const who of [w, w.friend, w.editor, w.member]) expect(await w.trashOf(who)).toEqual([]);
    expect(await w.paths()).toEqual(['Bank/', 'c.txt']);
    const rows = (folder: string) => w.rows<{ id: string }>('SELECT id FROM drive_files WHERE folder_id = ? ORDER BY id', [folder]).map((r) => r.id);
    expect(rows(w.id)).toEqual([a, b].sort());
    const [change] = await w.changes();
    expect(change).toMatchObject({ op: 'delete', state: 'failed', error: expect.stringContaining('what Memory, comments and tasks know about them is kept') });
    expect(change!.error).not.toContain('trash');
    expect(await w.friend.scope.invoke('drive/source-changes', {})).toEqual({ changes: [change] });
    await w.unseen();

    // Asked again: the same reason, as an answer, and what the first delete left to say is over.
    const again = await w.invoke('delete-folder', { folderId: w.id });
    expect(again).toEqual({ id: w.id, kept: expect.stringContaining('what Memory, comments and tasks know about them is kept') });
    expect(again.kept).not.toContain('trash');
    expect(await w.changes()).toEqual([]);
    await w.settle();
    expect(await w.changes()).toEqual([]);
    expect(await w.paths()).toEqual(['Bank/', 'c.txt']);
    expect(rows(w.id)).toEqual([a, b].sort());
    // What is known about them is kept, with them, in the folder.
    expect(w.rows<{ body: string }>('SELECT body FROM drive_file_comments WHERE file_id = ?', [a]).map((c) => c.body)).toEqual(['paid']);
    await w.unseen();
  });

  /** `Bank`, kept for a deleted file, and renamed: the storage is asked to have it by its new name. */
  const renamed = async () => {
    const w = await bank({ 'Bank/a.txt': 'a', 'c.txt': 'c' }, 'Bank');
    w.s3.objects.delete('Bank/a.txt');
    await w.settle();
    await w.invoke('rename-folder', { folderId: w.id, name: 'Vault' });
    expect(await w.changes()).toMatchObject([{ op: 'create-folder', state: 'sending', entityId: w.id }]);
    return { ...w, again: () => w.invoke('delete-folder', { folderId: w.id }) };
  };
  const stays = expect.stringContaining('the trash still holds files from it');

  it('withdraws what still asks the storage to have it, so that a late delivery makes nothing', async () => {
    const w = await renamed();
    expect(await w.again()).toEqual({ id: w.id, kept: stays });
    expect(await w.changes()).toEqual([]);
    await w.settle();
    // Still only here: the answer is the same, and not a delete to send.
    expect(await w.again()).toEqual({ id: w.id, kept: stays });
    expect(await w.paths()).toEqual(['Vault/', 'c.txt']);
    await w.unseen();
  });

  it('waits while the storage is making it right then, and goes through after', async () => {
    const w = await renamed(), real = w.s3.fetch;
    let refused: unknown;
    Object.assign(w.ctx, { fetch: async (url: string, init?: { method?: string }) => {
      if (init?.method === 'HEAD') { Object.assign(w.ctx, { fetch: real }); refused = await w.again().catch((e: Error) => e.message); }
      return real(url, init);
    } });
    await w.deliver();
    expect(refused).toBe("'Vault' is being made on the storage right now. Try again in a moment.");
    // The storage has it now, so it is deleted there first.
    expect((await w.again()).change).toMatchObject({ op: 'delete', state: 'sending' });
    await w.deliver();
    expect(await w.again()).toEqual({ id: w.id, kept: stays });
    expect(await w.changes()).toEqual([]);
  });

  it('with copies of some only, says the trash holds those', async () => {
    const w = await bank({ 'Bank/a.txt': 'a', 'Bank/Deep/b.txt': 'b', 'c.txt': 'c' }, 'Bank', ['Bank/Deep']);
    const b = (await w.file('b.txt', 'Bank/Deep')).id;
    await w.invoke('delete-folder', { folderId: w.id });
    await w.deliver();
    await w.kept([b]);
    expect(await w.paths()).toEqual(['Bank/', 'c.txt']);
    expect(await w.changes()).toMatchObject([{ error: expect.stringContaining('the trash still holds files from it') }]);
    expect(await w.invoke('delete-folder', { folderId: w.id })).toEqual({ id: w.id, kept: expect.stringContaining('the trash still holds files from it') });
    expect(await w.changes()).toEqual([]);
    await w.unseen();
  });

  it.each([['keeps copies', undefined], ['keeps none', []]] as const)('takes it off when nothing is left in it, in a space that %s', async (_, backup) => {
    const w = await bank({ 'Bank/': '', 'c.txt': 'c' }, 'Bank', backup ? [...backup] : undefined);
    await w.invoke('delete-folder', { folderId: w.id });
    await w.deliver();
    expect(await w.changes()).toEqual([]);
    expect(await w.paths()).toEqual(['c.txt']);
    expect(await w.friend.scope.invoke('drive/source-changes', {})).toEqual({ changes: [] });
    await w.unseen();
  });
});

it('makes a folder, also one inside another, and only where the name is free', async () => {
  const w = await space({ 'a.txt': 'a' });
  const answer = await w.invoke('create-folder', { parentId: ROOT_FOLDER_ID, name: ' Cafe\u0301 ' });
  expect(answer).toMatchObject({ name: 'Café', change: { op: 'create-folder', state: 'sending', entityId: answer.id } });
  expect(await w.paths()).toEqual(['Café/', 'a.txt']);
  await w.deliver();
  expect(await w.paths()).toEqual(['Café/', 'a.txt']);
  await w.invoke('create-folder', { parentId: await w.folderAt('Café'), name: 'In' });
  await w.settle();
  // Made in Canopy only: a folder reaches the storage with its first file.
  expect(w.keys()).toEqual(['a.txt']);
  expect(await w.paths()).toEqual(['Café/', 'Café/In/', 'a.txt']);
  await expect(w.invoke('create-folder', { parentId: ROOT_FOLDER_ID, name: 'Cafe\u0301' })).rejects.toThrow('already exists');
});

describe('a photo uploaded into a folder that was just made', () => {
  /** A folder asked for and made, as the person sees it appear, with no sync in between. */
  const made = async (w: Awaited<ReturnType<typeof space>>, name: string, parent = ROOT_FOLDER_ID) => {
    await w.invoke('create-folder', { parentId: parent, name });
    await w.deliver();
    const { entries } = await w.scope.invoke<{ entries: { id: string; name: string }[] }>('drive/list-folders', { folderId: parent });
    return entries.find((f) => f.name === name)!.id;
  };
  for (const [copies, backup] of [['with', ['']], ['without', []]] as const) {
    it(`lands in the bucket and stays, ${copies} copies in Canopy`, async () => {
      const w = await space({ 'a.txt': 'a' }, [...backup]);
      const trip = await made(w, 'Trip');
      const first = await w.upload('IMG_0001.jpg', 'one', trip, 'refuse');
      const inner = await made(w, 'Beach', trip);
      const second = await w.upload('IMG_0002.jpg', 'two', inner, 'refuse');
      expect([first.source?.sent, second.source?.sent]).toEqual([true, true]);
      await w.settle();
      expect(w.s3.text('Trip/IMG_0001.jpg')).toBe('one');
      expect(w.s3.text('Trip/Beach/IMG_0002.jpg')).toBe('two');
      expect(await w.paths()).toEqual(['Trip/', 'Trip/Beach/', 'Trip/Beach/IMG_0002.jpg', 'Trip/IMG_0001.jpg', 'a.txt']);
      expect((await w.file('IMG_0001.jpg', 'Trip')).id).toBe(first.file.id);
    });
  }

  it('also where the server lists its folders late, and keeps its folders on a disk', async () => {
    const w = await space({ 'a.txt': 'a' });
    w.s3.onDisk = true;
    w.s3.cache();
    const trip = await made(w, 'Trip');
    const { file } = await w.upload('IMG_0001.jpg', 'one', trip, 'refuse');
    await w.settle();
    w.s3.cached = null;
    await w.settle();
    expect(w.s3.text('Trip/IMG_0001.jpg')).toBe('one');
    expect(await w.paths()).toEqual(['Trip/', 'Trip/IMG_0001.jpg', 'a.txt']);
    expect((await w.file('IMG_0001.jpg', 'Trip')).id).toBe(file.id);
  });

  it('also while a sync that began before either is still going', async () => {
    const w = await space({ 'a.txt': 'a' });
    const trip = await made(w, 'Trip');
    w.s3.cache();
    w.s3.cached!.objects.delete('Trip/');
    await w.sweep();
    // The listing without the folder must not take away the folder, or what is put in it.
    const { file } = await w.upload('IMG_0001.jpg', 'one', trip, 'refuse');
    await w.sweep();
    w.s3.cached = null;
    await w.settle();
    expect(w.s3.text('Trip/IMG_0001.jpg')).toBe('one');
    expect((await w.file('IMG_0001.jpg', 'Trip')).id).toBe(file.id);
  });
});

it('keeps to who may do what: a reader asks nothing, sees only what they can read, and answers nothing', async () => {
  const w = await space({ 'a.txt': 'a', 'Docs/b.txt': 'b', 'Docs/c.txt': 'c' });
  const reader = await w.person('viewer'), guest = await w.person(), docs = await w.folderAt('Docs');
  const a = await w.file('a.txt'), b = await w.file('b.txt', 'Docs');
  await guest.grant(DRIVE_PERM.read, 'folder', docs);
  for (const [op, input] of [['rename-file', { fileId: a.id, name: 'x.txt' }], ['trash-file', { fileId: a.id }], ['move-file', { fileId: a.id, folderId: docs }], ['create-folder', { parentId: docs, name: 'X' }], ['rename-folder', { folderId: docs, name: 'X' }], ['delete-folder', { folderId: docs }]] as const) {
    await expect(reader.scope.invoke(`drive/${op}`, input), op).rejects.toThrow();
  }
  refused(w, 400);
  await w.invoke('rename-file', { fileId: a.id, name: 'x.txt' });
  await w.invoke('rename-file', { fileId: b.id, name: 'y.txt' });
  const seen = async (who: typeof reader) => (await who.scope.invoke<{ changes: SourceChange[] }>('drive/source-changes', {})).changes;
  expect((await seen(reader)).map((c) => c.name)).toEqual(['a.txt', 'b.txt']);
  expect((await seen(guest)).map((c) => c.name)).toEqual(['b.txt']);
  await w.deliver();
  const [change] = await seen(reader);
  await expect(reader.scope.invoke('drive/answer-source-change', { changeId: change!.id, answer: 'dismiss' })).rejects.toThrow();
  expect(await seen(reader)).toHaveLength(2);
});

describe('each operation keeps to the access it states, also for a folder shared on its own', () => {
  /** `shared` and `editor` have the folder Mine and nothing else; `outsider` has nothing. */
  const people = async () => {
    const w = await space({ 'Mine/a.txt': 'a', 'Mine/Sub/c.txt': 'c', 'Other/b.txt': 'b' });
    const [mine, sub, other] = [await w.folderAt('Mine'), await w.folderAt('Mine/Sub'), await w.folderAt('Other')];
    const outsider = await w.person(), reader = await w.person('viewer'), shared = await w.person(), editor = await w.person();
    await shared.grant(DRIVE_PERM.read, 'folder', mine);
    for (const permission of [DRIVE_PERM.read, DRIVE_PERM.write]) await editor.grant(permission, 'folder', mine);
    const seen = async (who: typeof outsider) => (await who.scope.invoke<{ changes: SourceChange[] }>('drive/source-changes', {})).changes;
    return { w, mine, sub, other, outsider, reader, shared, editor, seen };
  };
  const denied = (who: { scope: World['scope'] }, op: string, input: unknown) => expect(who.scope.invoke(`drive/${op}`, input)).rejects.toMatchObject({ code: 'permission_denied' });

  it('delete-folder: write on that folder', async () => {
    const { w, mine, sub, other, outsider, reader, shared, editor } = await people();
    for (const who of [outsider, reader, shared]) await denied(who, 'delete-folder', { folderId: mine });
    for (const folderId of [other, ROOT_FOLDER_ID]) await denied(editor, 'delete-folder', { folderId });
    expect(await w.asks()).toHaveLength(0);
    await editor.scope.invoke('drive/delete-folder', { folderId: sub, confirm: DELETE_CONFIRMED });
    await w.deliver();
    expect(w.keys()).toEqual(['Mine/a.txt', 'Other/b.txt']);
  });

  it('folder-contents: read on that folder', async () => {
    const { mine, other, outsider, reader, shared } = await people();
    await denied(outsider, 'folder-contents', { folderId: mine });
    for (const folderId of [other, ROOT_FOLDER_ID]) await denied(shared, 'folder-contents', { folderId });
    for (const who of [shared, reader]) expect(await who.scope.invoke('drive/folder-contents', { folderId: mine })).toMatchObject({ files: 2, folders: 1 });
  });

  it('source-changes: names nothing the caller cannot read, in a change or in the reason it failed', async () => {
    const { w, mine, sub, other, outsider, reader, shared, seen } = await people();
    const a = await w.file('a.txt', 'Mine'), b = await w.file('b.txt', 'Other');
    // Taken on the storage by a file nobody here has read yet.
    w.s3.put('Other/a.txt', 'not ours');
    await w.invoke('move-file', { fileId: a.id, folderId: other });
    await w.invoke('rename-file', { fileId: b.id, name: 'secret.txt' });
    const only = await w.person();
    await only.grant(DRIVE_PERM.read, 'folder', sub);
    w.s3.put('Mine/Taken/x.txt', 'x');
    await w.invoke('rename-folder', { folderId: sub, name: 'Taken' });
    expect((await seen(shared)).find((c) => c.entityId === a.id)).toMatchObject({ state: 'sending', toParentId: null });
    await w.deliver();
    expect((await w.changes()).find((c) => c.entityId === a.id)).toMatchObject({ state: 'failed', toParentId: other, taken: true, error: expect.stringContaining('Other/a.txt') });
    expect((await seen(reader)).find((c) => c.entityId === a.id)!.error).toContain('Other/a.txt');
    expect(await seen(outsider)).toEqual([]);
    const told = await seen(shared);
    expect(told.map((c) => c.entityId).sort()).toEqual([a.id, sub].sort());
    expect(told.find((c) => c.entityId === a.id)).toMatchObject({ state: 'failed', toParentId: null, taken: false, error: 'The storage did not make this change.' });
    expect(JSON.stringify(told)).not.toMatch(/Other|secret|b\.txt/);
    // A share on the folder itself: its own change, and nothing of what is beside it.
    expect(await seen(only)).toMatchObject([{ entityId: sub, parentId: mine, state: 'failed', error: 'The storage did not make this change.' }]);
  });

  it('answer-source-change: write on what the change is about', async () => {
    const { w, outsider, reader, shared, editor, seen } = await people();
    const a = await w.file('a.txt', 'Mine'), b = await w.file('b.txt', 'Other');
    await w.invoke('rename-file', { fileId: a.id, name: 'x.txt' });
    await w.invoke('rename-file', { fileId: b.id, name: 'y.txt' });
    w.clock.now += CHANGE_GIVEN_UP_MS + 1;
    const [ofA, ofB] = [a, b].map((file) => file.id);
    const all = await w.changes(), idOf = (id?: string) => all.find((c) => c.entityId === id)!.id;
    for (const answer of ['retry', 'dismiss'] as const) {
      for (const who of [outsider, reader, shared]) await denied(who, 'answer-source-change', { changeId: idOf(ofA), answer });
      await denied(editor, 'answer-source-change', { changeId: idOf(ofB), answer });
    }
    expect(await w.changes()).toEqual(all);
    await editor.scope.invoke('drive/answer-source-change', { changeId: idOf(ofA), answer: 'retry' });
    await w.deliver();
    expect(w.keys()).toContain('Mine/x.txt');
    expect(await seen(editor)).toEqual([]);
  });

  it('a retry is checked like the change itself: write where it moves to as well', async () => {
    const { w, other, editor } = await people();
    const a = await w.file('a.txt', 'Mine');
    await w.invoke('move-file', { fileId: a.id, folderId: other });
    w.clock.now += CHANGE_GIVEN_UP_MS + 1;
    const [change] = await w.changes();
    await denied(editor, 'answer-source-change', { changeId: change!.id, answer: 'retry' });
    // A refused retry leaves the change to be answered by someone who may.
    expect(await w.changes()).toEqual([change]);
  });
});

it('forgets what was asked of another bucket when the space is connected to one', async () => {
  const w = await space({ 'a.txt': 'a', 'Sub/a.txt': 'b' });
  await w.invoke('trash-file', { fileId: (await w.file('a.txt')).id });
  await w.connect('Sub');
  await w.deliver();
  expect(w.keys()).toEqual(['Sub/a.txt', 'a.txt']);
});

it.each(['a3doc', 'qonto'] as const)('refuses all of it in a space whose source (%s) can’t, as before', async (kind) => {
  const w = await world(kind);
  const folder = await w.scope.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Local' });
  await w.connect();
  for (const [op, input] of [['create-folder', { parentId: ROOT_FOLDER_ID, name: 'X' }], ['rename-folder', { folderId: folder.id, name: 'X' }], ['delete-folder', { folderId: folder.id }]] as const) {
    await expect(w.scope.invoke(`drive/${op}`, input), op).rejects.toThrow(/can't (create|rename|delete) folders/);
  }
  expect(await w.scope.invoke('drive/source-changes', {})).toEqual({ changes: [] });
});

it('has WebDAV refuse what it could only call done: the files stay, and nothing is asked', async () => {
  const w = await space({ 'a.txt': 'a', 'Docs/b.txt': 'b' });
  expect((await w.dav('a.txt', 'DELETE')).status).toBe(403);
  expect((await w.dav('New', 'MKCOL')).status).toBe(403);
  expect((await w.dav('a.txt', 'MOVE', undefined, { Destination: 'https://canopy.test/dav/Space/b.txt' })).status).toBe(403);
  expect(await w.asks()).toEqual([]);
  expect(await w.paths()).toEqual(['Docs/', 'Docs/b.txt', 'a.txt']);
  // Onto a file that is there: neither the one moved nor the one it would replace is touched.
  const versions = async () => [(await w.file('a.txt')).current_version_id, (await w.file('b.txt', 'Docs')).current_version_id];
  const before = await versions(), onto = { Destination: 'https://canopy.test/dav/Space/Docs/b.txt' };
  for (const headers of [onto, { ...onto, Overwrite: 'T' }]) expect((await w.dav('a.txt', 'MOVE', undefined, headers)).status).toBe(403);
  await w.deliver(); await w.settle();
  expect(await versions()).toEqual(before);
  expect(await w.asks()).toEqual([]);
  expect([w.s3.text('a.txt'), w.s3.text('Docs/b.txt')]).toEqual(['a', 'b']);
});

describe('a browser\u2019s copy of a connected space', () => {
  type Row = { id: string; name: string; folder_id?: string; parent_id?: string; current_version_id?: string | null };
  type Tree = { folders: Row[]; files: Row[]; next: string | null; cursor: string };
  type Feed = { changes: { entityId: string; file?: Row | null; folder?: Row | null }[]; cursor: string; hasMore: boolean; reset: boolean };
  it('ends up as the space is, whatever its source and the people in it change while it is read', async () => {
    const w = await space({ 'Docs/Tax/a.txt': 'a', 'Docs/b.txt': 'b', 'Archive/c.txt': 'c', 'Old/Deep/d.txt': 'd', 'e.txt': 'e', 'f.txt': 'f' });
    const docs = await w.folderAt('Docs'), tax = await w.folderAt('Docs/Tax'), archive = await w.folderAt('Archive');
    const steps = [
      async () => { w.s3.put('New/g.txt', 'g'); w.s3.put('e.txt', 'changed there'); await w.settle(); },
      async () => { await w.invoke('rename-folder', { folderId: docs, name: 'Papers' }); await w.deliver(); },
      async () => { await w.invoke('move-folder', { folderId: tax, parentId: archive }); await w.deliver(); },
      async () => { await w.invoke('delete-folder', { folderId: await w.folderAt('Old') }); await w.deliver(); },
      async () => { w.s3.objects.delete('f.txt'); await w.settle(); },
      async () => { await w.invoke('create-folder', { parentId: archive, name: 'Made here' }); await w.deliver(); },
      async () => { await w.invoke('trash-file', { fileId: (await w.file('b.txt', 'Papers')).id }); await w.deliver(); await w.settle(); },
    ];
    const rows = new Map<string, Row>();
    let next: string | null = null, cursor = '', page = 0;
    do {
      const got: Tree = await w.scope.invoke<Tree>('drive/list-tree', { limit: 1, ...(next ? { after: next } : {}) });
      cursor ||= got.cursor;
      for (const row of [...got.folders, ...got.files]) rows.set(row.id, row);
      next = got.next;
      await steps[page++]?.();
    } while (next);
    expect(page).toBeGreaterThanOrEqual(steps.length);
    for (let more = true; more; ) {
      const got: Feed = await w.scope.invoke<Feed>('drive/changes', { after: cursor, limit: 100 });
      expect(got.reset).toBe(false);
      for (const { entityId, file, folder } of got.changes) (file ?? folder) ? rows.set(entityId, (file ?? folder)!) : rows.delete(entityId);
      ({ cursor, hasMore: more } = got);
    }
    const said = (list: Iterable<Row>) => [...list].map((r) => [r.id, r.name, r.folder_id ?? r.parent_id, r.current_version_id].join(' ')).sort();
    const now = await w.scope.invoke<Tree>('drive/list-tree', {});
    expect(said(rows.values())).toEqual(said([...now.folders, ...now.files]));
    expect(now.files).toHaveLength((await w.paths()).filter((path) => !path.endsWith('/')).length);
  });
});
