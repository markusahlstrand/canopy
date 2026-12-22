/**
 * `drive/list-folder` with `names`: the order and the paging follow the name a person sees (a pin, else Document AI's
 * suggestion, else the file's own; or the original), not the stored name. Without `names` nothing changes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid, type ScopeHost } from '@substrat-run/kernel';
import { driveManifest, driveModule } from '../src/index.js';
import { ROLES } from '../src/provision.js';

let dir: string;
let host: ScopeHost;
const staff = platformActorId.parse(ulid());
const tenant = tenantId.parse(ulid());
const scope = scopeId.parse(ulid());
const ada = principalId.parse(ulid());

interface FileRow {
  id: string;
  name: string;
  updated_at: string;
  pinned_name: string | null;
  suggested_name: string | null;
  original_name: string | null;
}
type Page = { entries: FileRow[]; nextCursor: string | null };
const as = () => host.getScope(ada, tenant, scope);
const invoke = async <T>(op: string, input: Record<string, unknown>) => (await as()).invoke<T>(op as never, input as never) as Promise<T>;

async function folder(name: string) {
  return (await invoke<{ id: string }>('drive/create-folder', { parentId: 'root', name })).id;
}
const file = (folderId: string, name: string) => invoke<FileRow>('drive/ensure-file', { folderId, name });
const suggest = (fileId: string, name: string) => invoke('drive/set-file-name', { fileId, name, source: 'ai' });
const pin = (fileId: string, name: string) => invoke('drive/set-file-name', { fileId, name, source: 'person' });
const list = (folderId: string, more: Record<string, unknown> = {}) => invoke<Page>('drive/list-folder', { folderId, ...more });
async function walk(folderId: string, more: Record<string, unknown>, limit: number) {
  const seen: FileRow[] = [];
  let cursor: string | undefined;
  for (let pages = 0; pages < 50; pages++) {
    const page = await list(folderId, { ...more, limit, ...(cursor ? { cursor } : {}) });
    seen.push(...page.entries);
    if (!page.nextCursor) return seen;
    cursor = page.nextCursor;
  }
  throw new Error('the walk did not end');
}
const shown = (f: FileRow, mode: 'better' | 'original') => (mode === 'better' ? (f.pinned_name ?? f.suggested_name ?? f.name) : (f.original_name ?? f.name));

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'canopy-drive-shown-name-'));
  host = new SqliteScopeHost({ dir });
  host.registerModule(driveModule);
  await host.admin.createTenant(staff, { id: tenant, slug: 'shown-name', name: 'Shown name' });
  await host.admin.grantEntitlement(staff, tenant, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: tenant, scopeId: scope, vertical: 'drive' });
  await host.provisionBlobStore(staff, { tenantId: tenant, vertical: 'drive', binding: 'BLOBS' });
  await host.admin.activateScope(staff, tenant, scope);
  for (const role of ROLES) await host.admin.defineRole(staff, tenant, role);
  await host.admin.assignRole(staff, { principalId: ada, roleKey: 'owner', node: { tenantId: tenant, scopeId: scope } });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('drive/list-folder ordered by the shown name', () => {
  it('puts a suggested or pinned name where it is shown, across pages', async () => {
    const f = await folder('mixed');
    const reading = await file(f, 'Reading list.txt');
    const roof = await file(f, 'Roof estimate.pdf');
    const scan = await file(f, 'Scan_0001.pdf');
    await file(f, 'Budget.xlsx');
    await suggest(reading.id, 'Winter reading.txt');
    await pin(roof.id, 'Kitchen roof.pdf');
    await suggest(scan.id, 'Aaa invoice.pdf');
    const stored = (await list(f)).entries.map((e) => e.name);
    expect(stored).toEqual(['Budget.xlsx', 'Reading list.txt', 'Roof estimate.pdf', 'Scan_0001.pdf']);
    const expected = ['Aaa invoice.pdf', 'Budget.xlsx', 'Kitchen roof.pdf', 'Winter reading.txt'];
    for (const limit of [1, 2, 3, 10]) {
      const rows = await walk(f, { names: 'better', sort: 'name' }, limit);
      expect(rows.map((r) => shown(r, 'better'))).toEqual(expected);
    }
    const desc = await walk(f, { names: 'better', sort: 'name', order: 'desc' }, 2);
    expect(desc.map((r) => shown(r, 'better'))).toEqual([...expected].reverse());
  });

  it('follows the original names when the person chose them', async () => {
    const f = await folder('originals');
    const a = await file(f, 'Zulu.txt');
    await file(f, 'Mike.txt');
    await invoke('drive/rename-file', { fileId: a.id, name: 'Alpha.txt' });
    const rows = await walk(f, { names: 'original', sort: 'name' }, 1);
    expect(rows.map((r) => shown(r, 'original'))).toEqual(['Mike.txt', 'Zulu.txt']);
    const better = await walk(f, { names: 'better', sort: 'name' }, 1);
    expect(better.map((r) => shown(r, 'better'))).toEqual(['Alpha.txt', 'Mike.txt']);
  });

  it('keeps equal names in a stable order, so a page break between them drops and repeats nothing', async () => {
    const f = await folder('equal');
    const ids: string[] = [];
    for (const stored of ['d.txt', 'c.txt', 'b.txt', 'a.txt', 'e.txt']) {
      const row = await file(f, stored);
      await pin(row.id, 'Same name.txt');
      ids.push(row.id);
    }
    const one = await walk(f, { names: 'better', sort: 'name' }, 1);
    const two = await walk(f, { names: 'better', sort: 'name' }, 2);
    expect(one.map((r) => r.id)).toEqual([...ids].sort());
    expect(two.map((r) => r.id)).toEqual(one.map((r) => r.id));
    const desc = await walk(f, { names: 'better', sort: 'name', order: 'desc' }, 2);
    expect(desc.map((r) => r.id)).toEqual([...ids].sort().reverse());
  });

  it('a rename between pages moves only that file', async () => {
    const f = await folder('renamed');
    const rows: FileRow[] = [];
    for (const stored of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']) rows.push(await file(f, stored));
    const first = await list(f, { names: 'better', sort: 'name', limit: 2 });
    expect(first.entries.map((r) => r.name)).toEqual(['a.txt', 'b.txt']);
    // The file after the cursor is pinned to a name that sorts before it; the rest are untouched.
    await pin(rows[4]!.id, 'A first.txt');
    const rest = await list(f, { names: 'better', sort: 'name', limit: 10, cursor: first.nextCursor! });
    expect(rest.entries.map((r) => r.name)).toEqual(['c.txt', 'd.txt']);
    // Walked afresh it is where it is shown.
    const fresh = await walk(f, { names: 'better', sort: 'name' }, 2);
    expect(fresh.map((r) => shown(r, 'better'))).toEqual(['A first.txt', 'a.txt', 'b.txt', 'c.txt', 'd.txt']);
  });

  it('compares as the stored name does: case and accents as bytes', async () => {
    const f = await folder('bytes');
    for (const name of ['banana.txt', 'Zebra.txt', 'apple.txt', 'Émile.txt', 'Apple.txt', 'éclair.txt', 'ångström.txt']) await file(f, name);
    const stored = (await walk(f, {}, 3)).map((r) => r.name);
    const shownOrder = (await walk(f, { names: 'better', sort: 'name' }, 3)).map((r) => r.name);
    expect(shownOrder).toEqual(stored);
    const storedDesc = (await walk(f, { order: 'desc' }, 3)).map((r) => r.name);
    expect((await walk(f, { names: 'better', sort: 'name', order: 'desc' }, 3)).map((r) => r.name)).toEqual(storedDesc);
  });

  it('leaves the other sorts and the plain read alone', async () => {
    const f = await folder('others');
    const old = await file(f, 'old.txt');
    await file(f, 'new.txt');
    await pin(old.id, 'Zzz.txt');
    const plain = (await walk(f, {}, 1)).map((r) => r.name);
    expect(plain).toEqual(['new.txt', 'old.txt']);
    const recent = await walk(f, { names: 'better', sort: 'updated_at', order: 'desc' }, 1);
    const kernel = await walk(f, { sort: 'updated_at', order: 'desc' }, 1);
    expect(recent.map((r) => r.id)).toEqual(kernel.map((r) => r.id));
  });

  it('refuses a cursor from another walk, and keeps trashed files out', async () => {
    const f = await folder('cursors');
    const a = await file(f, 'a.txt');
    await file(f, 'b.txt');
    await file(f, 'c.txt');
    const page = await list(f, { names: 'better', sort: 'name', limit: 1 });
    await expect(list(f, { names: 'original', sort: 'name', limit: 1, cursor: page.nextCursor! })).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(list(f, { names: 'better', sort: 'name', order: 'desc', limit: 1, cursor: page.nextCursor! })).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(list(f, { names: 'better', sort: 'name', limit: 1, cursor: 'not-a-cursor' })).rejects.toMatchObject({ code: 'validation_failed' });
    await invoke('drive/trash-file', { fileId: a.id });
    expect((await walk(f, { names: 'better', sort: 'name' }, 1)).map((r) => r.name)).toEqual(['b.txt', 'c.txt']);
  });
});

describe('drive/list-folder with sizes', () => {
  type Listed = FileRow & { size: number | null; added_by: string | null; added_by_label: string | null };
  const save = async (folderId: string, name: string, bytes: number) => {
    const f = await file(folderId, name);
    const blob = await (await host.attachments(ada, tenant, scope)).upload({
      entity: { entityType: 'file', entityId: f.id }, filename: name, contentType: 'text/plain', visibility: 'internal', body: new Uint8Array(bytes),
    });
    await invoke('drive/record-version', { fileId: f.id, location: { source: 'blob', blobRef: blob.id } });
    return f;
  };

  it('says how large each file is and who added it, in every order', async () => {
    const f = await folder('sizes');
    await save(f, 'a.txt', 7);
    await file(f, 'b.txt');
    const facts = (rows: FileRow[]) => (rows as Listed[]).map((r) => [r.name, r.size, r.added_by, r.added_by_label]);
    const expected = [['a.txt', 7, ada, null], ['b.txt', null, null, null]];
    for (const more of [{}, { names: 'better' }, { names: 'better', sort: 'updated_at' }]) expect(facts(await walk(f, more, 1))).toEqual(expected);
    await invoke('drive/record-person', { name: 'Ada Green', email: 'ada@example.com' });
    expect(facts(await walk(f, {}, 5))[0]).toEqual(['a.txt', 7, ada, 'Ada Green']);
  });

  it('orders by size across pages, an unknown size as the smallest', async () => {
    const f = await folder('by-size');
    await save(f, 'large.txt', 100);
    await save(f, 'nine.txt', 9);
    const same = [(await save(f, 'one.txt', 10)).id, (await save(f, 'two.txt', 10)).id].sort();
    await save(f, 'empty.txt', 0);
    await file(f, 'unknown.txt');
    for (const limit of [1, 2, 4, 10]) {
      const up = await walk(f, { by: 'size', names: 'better' }, limit);
      expect((up as Listed[]).map((r) => r.size)).toEqual([null, 0, 9, 10, 10, 100]);
      expect(up.slice(3, 5).map((r) => r.id)).toEqual(same);
      const down = await walk(f, { by: 'size', order: 'desc' }, limit);
      expect(down.map((r) => r.id)).toEqual(up.map((r) => r.id).reverse());
    }
    const page = await list(f, { by: 'size', limit: 1 });
    await expect(list(f, { names: 'better', limit: 1, cursor: page.nextCursor! })).rejects.toMatchObject({ code: 'validation_failed' });
  });
});
