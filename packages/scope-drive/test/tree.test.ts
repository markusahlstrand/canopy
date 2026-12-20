/** The whole tree page by page, and the change feed that takes over from it. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId, type PrincipalId, type ScopeId } from '@substrat-run/contracts';
import { ulid, type ScopeHost } from '@substrat-run/kernel';
import { DRIVE_PERM, ROOT_FOLDER_ID, driveManifest, driveModule } from '../src/index.js';
import { ROLES } from '../src/provision.js';

type Row = { id: string; name: string; folder_id?: string; parent_id?: string };
type Tree = { viewer: string; folders: Row[]; files: Row[]; next: string | null; cursor: string };
type Change = { entityType: 'file' | 'folder'; entityId: string; file?: Row | null; folder?: Row | null };
type Feed = { changes: Change[]; cursor: string | null; hasMore: boolean; viewer: string; reset: boolean };

let dir: string, host: ScopeHost, scope: ScopeId;
const staff = platformActorId.parse(ulid());
const tenant = tenantId.parse(ulid());
const [owner, viewer, outsider, shared] = Array.from({ length: 4 }, () => principalId.parse(ulid())) as [PrincipalId, PrincipalId, PrincipalId, PrincipalId];
const as = (who: PrincipalId) => host.getScope(who, tenant, scope);

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'canopy-drive-tree-'));
  host = new SqliteScopeHost({ dir });
  host.registerModule(driveModule);
  await host.admin.createTenant(staff, { id: tenant, slug: 'tree', name: 'Tree' });
  await host.admin.grantEntitlement(staff, tenant, driveManifest.entitlementKey as string);
  for (const role of ROLES) await host.admin.defineRole(staff, tenant, role);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(async () => {
  scope = scopeId.parse(ulid());
  await host.provisionScope(staff, { tenantId: tenant, scopeId: scope, vertical: 'drive' });
  await host.admin.activateScope(staff, tenant, scope);
  const node = { tenantId: tenant, scopeId: scope };
  await host.admin.assignRole(staff, { principalId: owner, roleKey: 'owner', node });
  await host.admin.assignRole(staff, { principalId: viewer, roleKey: 'viewer', node });
});

const folder = async (name: string, parentId: string = ROOT_FOLDER_ID) => (await (await as(owner)).invoke<Row>('drive/create-folder', { parentId, name })).id;
const file = async (name: string, folderId: string = ROOT_FOLDER_ID) => (await (await as(owner)).invoke<Row>('drive/ensure-file', { folderId, name })).id;
const run = async (op: string, input: object) => (await as(owner)).invoke(op, input);
const treePage = async (after?: string | null, limit = 1000, who = viewer) => (await as(who)).invoke<Tree>('drive/list-tree', { limit, ...(after ? { after } : {}) });
const changesAfter = async (after: string | null, who = viewer) => (await as(who)).invoke<Feed>('drive/changes', { limit: 100, ...(after ? { after } : {}) });

/** What a browser does: pages, then the feed from the first page's cursor. `between` runs after each page. */
async function copy(limit: number, between: (page: number) => Promise<unknown> = async () => {}) {
  const rows = new Map<string, Row>();
  let next: string | null = null, cursor: string | null = null, page = 0;
  do {
    const got = await treePage(next, limit);
    cursor ??= got.cursor;
    for (const row of [...got.folders, ...got.files]) rows.set(row.id, row);
    next = got.next;
    await between(page++);
  } while (next);
  for (let more = true; more; ) {
    const got = await changesAfter(cursor);
    expect(got.reset).toBe(false);
    for (const change of got.changes) {
      const row = change.file ?? change.folder;
      if (row) rows.set(change.entityId, row);
      else rows.delete(change.entityId);
    }
    ({ cursor, hasMore: more } = got);
  }
  return { rows, cursor: cursor!, pages: page };
}
const places = (rows: Iterable<Row>) => [...rows].map((row) => [row.id, row.name, row.folder_id ?? row.parent_id].join(' ')).sort();
const truth = async () => {
  const all = await treePage();
  expect(all.next).toBeNull();
  return places([...all.folders, ...all.files]);
};
const prune = async () => {
  const events = await host.admin.readUndrainedEvents(staff, tenant, scope, 200);
  await host.admin.markEventsDrained(staff, tenant, scope, events.map((event) => event.id));
  await new Promise((done) => setTimeout(done, 5));
  return host.admin.pruneDrainedEvents!(staff, tenant, scope, { drainedBefore: new Date().toISOString() as never, limit: 1000 });
};

describe('reading the whole tree', () => {
  for (const limit of [1, 2, 3, 7, 1000])
    it(`names every folder and live file once, ${limit} at a time`, async () => {
      const a = await folder('A'), b = await folder('B', a);
      const ids = [ROOT_FOLDER_ID, a, b, await file('1'), await file('2', a), await file('3', b)];
      await run('drive/trash-file', { fileId: await file('gone') });
      const seen: string[] = [];
      let next: string | null = null;
      do {
        const got: Tree = await treePage(next, limit);
        expect(got.folders.length + got.files.length).toBeLessThanOrEqual(limit);
        expect(got.viewer).toBe(viewer);
        seen.push(...got.folders.map((f) => f.id), ...got.files.map((f) => f.id));
        next = got.next;
      } while (next);
      expect([...seen].sort()).toEqual([...ids].sort());
    });

  it('ends up right whatever changes between the pages', async () => {
    const a = await folder('A'), b = await folder('B'), inner = await folder('Inner', a);
    const files: string[] = [];
    for (let i = 0; i < 8; i++) files.push(await file('f' + i, i % 2 ? inner : a));
    const steps = [
      () => file('new behind the cursor'),
      () => run('drive/move-file', { fileId: files[0], folderId: b }),
      () => run('drive/rename-file', { fileId: files[7], name: 'renamed.txt' }),
      () => run('drive/trash-file', { fileId: files[1] }),
      () => run('drive/trash-file', { fileId: files[6] }),
      () => run('drive/move-folder', { folderId: inner, parentId: b }),
      () => run('drive/rename-folder', { folderId: a, name: 'A2' }),
      () => run('drive/restore-file', { fileId: files[1] }),
      () => folder('Late', inner),
    ];
    const { rows, pages } = await copy(1, async (page) => steps[page]?.());
    expect(pages).toBeGreaterThan(steps.length);
    expect(places(rows.values())).toEqual(await truth());
  });

  it('starts an untouched space from before its first event', async () => {
    const { cursor } = await treePage();
    expect((await changesAfter(cursor)).reset).toBe(false);
    const id = await file('first');
    expect((await changesAfter(cursor)).changes.map((c) => c.entityId)).toEqual([id]);
  });

  it('refuses a page cursor it did not give', async () => {
    for (const after of ['x', 'file:', 'root']) await expect(treePage(after)).rejects.toThrow(/page cursor/);
  });
});

describe('who may', () => {
  it('nobody without read on the space, and each page is asked for anew', async () => {
    await file('1'); await file('2');
    await expect(as(outsider).then((stub) => stub.invoke('drive/list-tree', {}))).rejects.toThrow();
    const first = await treePage(null, 1);
    await host.admin.unassignRole(staff, { principalId: viewer, roleKey: 'viewer', node: { tenantId: tenant, scopeId: scope } } as never);
    await expect(treePage(first.next, 1)).rejects.toThrow();
    await expect(changesAfter(first.cursor)).rejects.toThrow();
  });

  it('not a person who was shared one folder only, in the tree or in the feed', async () => {
    const open = await folder('Open'), closed = await folder('Closed');
    await file('mine', open); await file('theirs', closed);
    await host.admin.grant(staff, {
      principalId: shared, permission: DRIVE_PERM.read, node: { tenantId: tenant, scopeId: scope },
      entity: { entityType: 'folder', entityId: open }, grantedBy: owner,
    });
    const stub = await as(shared);
    expect((await stub.invoke<{ entries: Row[] }>('drive/list-folder', { folderId: open })).entries).toHaveLength(1);
    for (const op of ['drive/list-tree', 'drive/changes']) await expect(stub.invoke(op, {})).rejects.toMatchObject({ code: 'permission_denied' });
  });

  it('says who it answered', async () => {
    expect([(await treePage(null, 1, owner)).viewer, (await changesAfter(null, owner)).viewer, (await changesAfter(null)).viewer]).toEqual([owner, owner, viewer]);
  });
});

describe('a cursor the log no longer reaches', () => {
  it('is said to be lost, and the tree still names what the feed has forgotten', async () => {
    await file('early');
    const { cursor } = await copy(1000);
    const commented = await file('commented');
    await run('drive/add-comment', { fileId: commented, body: 'Looks right' });
    await file('later');
    expect((await changesAfter(cursor)).reset).toBe(false);
    expect(await prune()).toBeGreaterThan(0);
    const replay = await changesAfter(cursor);
    expect(replay.reset).toBe(true);
    // What makes it matter: the file is there and the feed does not say so.
    expect(replay.changes.map((c) => c.entityId)).not.toContain(commented);
    expect((await changesAfter(null)).reset).toBe(true);
    const fresh = await copy(2);
    expect([...fresh.rows.keys()]).toContain(commented);
    expect(places(fresh.rows.values())).toEqual(await truth());
  });

  it('is fine where pruning has not reached it', async () => {
    const id = await file('a');
    await run('drive/rename-file', { fileId: id, name: 'b' });
    await file('c');
    const { cursor } = await copy(1000);
    expect(await prune()).toBeGreaterThan(0);
    expect((await changesAfter(cursor)).reset).toBe(false);
  });

  it('is lost when the space never had that event, as after a restore', async () => {
    await file('a');
    expect((await changesAfter(ulid())).reset).toBe(true);
  });
});
