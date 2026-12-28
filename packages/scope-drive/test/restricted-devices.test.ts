/**
 * What a device keeps of a restricted folder (#514, PR 4): a copy made while someone could see it
 * must be told, the next time it follows the feed, that it holds what they may no longer see.
 *
 * Each person keeps a copy the way the browser does (`drive/list-tree`, then `drive/changes`), and
 * compares what it holds with the feed's `holds` once the feed reaches now. A copy that differs is
 * read again from the start. Every way of losing sight is tried for the owner, an editor and a member
 * given "Can see", and an editor and a member without it. What must hold:
 * - who lost sight is told, and the copy read again holds nothing of the folder;
 * - who still sees it is told nothing, and keeps everything;
 * - who never saw something is told nothing either: the feed gives no sign that it exists.
 *
 * Nobody can restrict a folder yet (`drive/restrict-folder` is refused until PR 5), so the column
 * is set here by hand, as the earlier tests do.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId, type PrincipalId, type ScopeId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { ROOT_FOLDER_ID, driveManifest, driveModule } from '../src/index.js';
import { ROLES } from '../src/provision.js';
import { treeHolds } from '../spec/tree-holds.js';

type Row = { id: string; name: string; folder_id?: string; parent_id?: string };
type Tree = { viewer: string; folders: Row[]; files: Row[]; next: string | null; cursor: string };
type Change = { entityType: 'file' | 'folder'; entityId: string; file?: Row | null; folder?: Row | null };
type Feed = { changes: Change[]; cursor: string | null; hasMore: boolean; viewer: string; reset: boolean; holds?: string };

let dir: string, host: SqliteScopeHost, scope: ScopeId;
const staff = platformActorId.parse(ulid());
const tenant = tenantId.parse(ulid());
const who = () => principalId.parse(ulid());
/** The owner of record: sees everything through her role. */
const ada = who();
/** A member, never given "Can see". */
const bjorn = who();
/** An editor given "Can see" on Bank. */
const cleo = who();
/** A member given "Can see" on Bank. */
const dana = who();
/** An editor never given "Can see". */
const erik = who();
/** A second owner, whose role can be taken back. */
const fia = who();
const PEOPLE = { ada, bjorn, cleo, dana, erik, fia } as const;
type Name = keyof typeof PEOPLE;

const as = (p: PrincipalId) => host.getScope(p, tenant, scope);
const db = () => (host as unknown as { scopeDbFor(t: string, s: string): DatabaseSync }).scopeDbFor(tenant, scope);
const node = () => ({ tenantId: tenant, scopeId: scope });
const run = async <T = unknown>(op: string, input: object, by: PrincipalId = ada) => (await as(by)).invoke<T>(op as never, input as never);

let home: string, sub: string, bank: string, year: string, homeFile: string, subFile: string, bankFile: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'canopy-drive-devices-'));
  host = new SqliteScopeHost({ dir });
  host.registerModule(driveModule);
  await host.admin.createTenant(staff, { id: tenant, slug: 'devices', name: 'Devices' });
  await host.admin.grantEntitlement(staff, tenant, driveManifest.entitlementKey as string);
  for (const role of ROLES) await host.admin.defineRole(staff, tenant, role);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(async () => {
  scope = scopeId.parse(ulid());
  await host.provisionScope(staff, { tenantId: tenant, scopeId: scope, vertical: 'drive' });
  await host.admin.activateScope(staff, tenant, scope);
  for (const [principalId, roleKey] of [[ada, 'owner'], [bjorn, 'member'], [cleo, 'editor'], [dana, 'member'], [erik, 'editor'], [fia, 'owner']] as const) {
    await host.admin.assignRole(staff, { principalId, roleKey, node: node() });
  }
  const folder = async (name: string, parentId = ROOT_FOLDER_ID) => (await run<Row>('drive/create-folder', { parentId, name })).id;
  const file = async (name: string, folderId: string) => (await run<Row>('drive/ensure-file', { folderId, name })).id;
  home = await folder('Home');
  sub = await folder('Receipts', home);
  bank = await folder('Bank');
  year = await folder('Statements2026', bank);
  homeFile = await file('ledger-home.txt', home);
  subFile = await file('receipt.txt', sub);
  bankFile = await file('ledger-bank.txt', year);
});

/** A device: the rows it keeps, and where it follows the feed from. */
type Copy = { rows: Map<string, Row>; cursor: string };

async function readWhole(p: PrincipalId): Promise<Copy> {
  const rows = new Map<string, Row>();
  let next: string | null = null, cursor: string | null = null;
  do {
    const page: Tree = await (await as(p)).invoke<Tree>('drive/list-tree', { limit: 2, ...(next ? { after: next } : {}) });
    cursor ??= page.cursor;
    for (const row of [...page.folders, ...page.files]) rows.set(row.id, row);
    next = page.next;
  } while (next);
  const copy = { rows, cursor: cursor! };
  const told = await follow(p, copy);
  expect(told, 'a fresh copy holds what the space says').toBe('same');
  return copy;
}

/**
 * What the browser does when it follows: the feed's changes, then the check on the last page. `again`:
 * the copy holds something else and is read again. `reset`: the feed can't be followed from there.
 */
async function follow(p: PrincipalId, copy: Copy, seen: Feed[] = []): Promise<'same' | 'again' | 'reset'> {
  for (;;) {
    const feed = await (await as(p)).invoke<Feed>('drive/changes', { limit: 3, after: copy.cursor });
    seen.push(feed);
    if (feed.reset) return 'reset';
    for (const change of feed.changes) {
      const row = change.file ?? change.folder;
      if (row) copy.rows.set(change.entityId, row);
      else copy.rows.delete(change.entityId);
    }
    copy.cursor = feed.cursor ?? copy.cursor;
    if (feed.hasMore) {
      expect(feed.holds, 'said only on the last page').toBeUndefined();
      continue;
    }
    const folders = [...copy.rows.values()].filter((r) => r.parent_id !== undefined).map((r) => r.id);
    const files = [...copy.rows.values()].filter((r) => r.folder_id !== undefined).map((r) => r.id);
    return (await treeHolds(folders, files)) === feed.holds ? 'same' : 'again';
  }
}

/** Every person's device, made before anything changes. */
async function devices(): Promise<Record<Name, Copy>> {
  const out = {} as Record<Name, Copy>;
  for (const [name, p] of Object.entries(PEOPLE) as [Name, PrincipalId][]) out[name] = await readWhole(p);
  return out;
}
/** What each device is told the next time it follows, and what it holds once it has acted on it. */
async function next(copies: Record<Name, Copy>) {
  const told = {} as Record<Name, 'same' | 'again' | 'reset'>;
  const after = {} as Record<Name, Set<string>>;
  const feeds = {} as Record<Name, Feed[]>;
  for (const [name, p] of Object.entries(PEOPLE) as [Name, PrincipalId][]) {
    feeds[name] = [];
    told[name] = await follow(p, copies[name], feeds[name]);
    const kept = told[name] === 'same' ? copies[name] : await readWhole(p);
    after[name] = new Set(kept.rows.keys());
  }
  return { told, after, feeds };
}

const restrict = (...ids: string[]) => {
  for (const id of ids) db().prepare('UPDATE drive_folders SET restricted = 1 WHERE id = ?').run(id);
};
const canSee = async (folderId: string, ...people: PrincipalId[]) => {
  for (const principal of people) await run('drive/share-folder', { folderId, principal, permission: 'drive:read-restricted' });
};
/** Bank only owners see, and Cleo and Dana given "Can see". */
async function bankRestricted() {
  restrict(bank);
  await canSee(bank, cleo, dana);
}

const SIGHTED = ['ada', 'cleo', 'dana', 'fia'] as const;
const BLIND = ['bjorn', 'erik'] as const;

describe('a device is told when it holds what its person may no longer see', () => {
  it('ordinary folders: moves, renames, trash and restore leave every copy as the space says', async () => {
    const copies = await devices();
    await run('drive/move-file', { fileId: homeFile, folderId: year });
    await run('drive/rename-folder', { folderId: sub, name: 'Kvitton' });
    await run('drive/trash-file', { fileId: subFile });
    await run('drive/restore-file', { fileId: subFile });
    await run('drive/move-folder', { folderId: sub, parentId: bank });
    const { told } = await next(copies);
    for (const name of Object.keys(PEOPLE) as Name[]) expect(told[name], name).toBe('same');
  });

  it('a folder becomes one only owners see', async () => {
    const copies = await devices();
    await bankRestricted();
    const { told, after } = await next(copies);
    for (const name of BLIND) {
      expect(told[name], name).toBe('again');
      for (const id of [bank, year, bankFile]) expect(after[name].has(id), `${name} keeps ${id}`).toBe(false);
      expect(after[name].has(homeFile), name).toBe(true);
    }
    for (const name of SIGHTED) {
      expect(told[name], name).toBe('same');
      for (const id of [bank, year, bankFile, homeFile]) expect(after[name].has(id), name).toBe(true);
    }
  });

  it('a file is moved into a restricted folder', async () => {
    await bankRestricted();
    const copies = await devices();
    await run('drive/move-file', { fileId: homeFile, folderId: year });
    const { told, after } = await next(copies);
    for (const name of BLIND) {
      expect(told[name], name).toBe('again');
      expect(after[name].has(homeFile), name).toBe(false);
    }
    for (const name of SIGHTED) {
      expect(told[name], name).toBe('same');
      expect(after[name].has(homeFile), name).toBe(true);
    }
  });

  it('a folder is moved into a restricted folder, with what is in it', async () => {
    await bankRestricted();
    const copies = await devices();
    await run('drive/move-folder', { folderId: sub, parentId: bank });
    const { told, after } = await next(copies);
    for (const name of BLIND) {
      expect(told[name], name).toBe('again');
      for (const id of [sub, subFile]) expect(after[name].has(id), name).toBe(false);
    }
    for (const name of SIGHTED) {
      expect(told[name], name).toBe('same');
      for (const id of [sub, subFile]) expect(after[name].has(id), name).toBe(true);
    }
  });

  it('"Can see" is taken back, and given again', async () => {
    await bankRestricted();
    let copies = await devices();
    await run('drive/unshare-folder', { folderId: bank, principal: dana, permission: 'drive:read-restricted' });
    let result = await next(copies);
    for (const name of Object.keys(PEOPLE) as Name[]) expect(result.told[name], name).toBe(name === 'dana' ? 'again' : 'same');
    expect(result.after.dana.has(bankFile)).toBe(false);
    expect(result.after.cleo.has(bankFile)).toBe(true);

    // Given again: her copy lacks Bank, so it is read again and has it, without anything done by hand.
    copies = await devices();
    await canSee(bank, dana);
    result = await next(copies);
    for (const name of Object.keys(PEOPLE) as Name[]) expect(result.told[name], name).toBe(name === 'dana' ? 'again' : 'same');
    expect(result.after.dana.has(bankFile)).toBe(true);
  });

  it('an owner becomes a member, and a member an owner', async () => {
    await bankRestricted();
    let copies = await devices();
    await host.admin.unassignRole(staff, { principalId: fia, roleKey: 'owner', node: node() } as never);
    await host.admin.assignRole(staff, { principalId: fia, roleKey: 'member', node: node() });
    let result = await next(copies);
    for (const name of Object.keys(PEOPLE) as Name[]) expect(result.told[name], name).toBe(name === 'fia' ? 'again' : 'same');
    expect(result.after.fia.has(bankFile)).toBe(false);

    copies = await devices();
    await host.admin.unassignRole(staff, { principalId: bjorn, roleKey: 'member', node: node() } as never);
    await host.admin.assignRole(staff, { principalId: bjorn, roleKey: 'owner', node: node() });
    result = await next(copies);
    for (const name of Object.keys(PEOPLE) as Name[]) expect(result.told[name], name).toBe(name === 'bjorn' ? 'again' : 'same');
    expect(result.after.bjorn.has(bankFile)).toBe(true);
  });

  it('a folder becomes ordinary again: who could not see it gets it, without anything done by hand', async () => {
    await bankRestricted();
    const copies = await devices();
    db().prepare('UPDATE drive_folders SET restricted = 0 WHERE id = ?').run(bank);
    const { told, after } = await next(copies);
    for (const name of BLIND) {
      expect(told[name], name).toBe('again');
      expect(after[name].has(bankFile), name).toBe(true);
    }
    for (const name of ['ada', 'fia'] as const) expect(told[name], name).toBe('same');
  });

  it('a device away longer than the feed goes back reads the space again, and gets nothing of the folder', async () => {
    const copies = await devices();
    await bankRestricted();
    await run('drive/move-file', { fileId: homeFile, folderId: year });
    const events = await host.admin.readUndrainedEvents(staff, tenant, scope, 500);
    await host.admin.markEventsDrained(staff, tenant, scope, events.map((event) => event.id));
    await new Promise((done) => setTimeout(done, 5));
    await host.admin.pruneDrainedEvents!(staff, tenant, scope, { drainedBefore: new Date().toISOString() as never, limit: 1000 });
    const { told, after } = await next(copies);
    for (const name of Object.keys(PEOPLE) as Name[]) expect(told[name], name).toBe('reset');
    for (const name of BLIND) for (const id of [bank, year, bankFile, homeFile]) expect(after[name].has(id), name).toBe(false);
    for (const name of SIGHTED) expect(after[name].has(homeFile), name).toBe(true);
  });
});

describe('the feed gives no sign of what was never seen', () => {
  it('a folder made and restricted while a device was away: nothing in the feed, and the copy is not read again', async () => {
    await bankRestricted();
    const copies = await devices();
    const secret = (await run<Row>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Secret' })).id;
    const inside = (await run<Row>('drive/ensure-file', { folderId: secret, name: 'plans.txt' })).id;
    await run('drive/rename-file', { fileId: inside, name: 'plans-v2.txt' });
    restrict(secret);
    // Bank's own content changes too, which members never saw.
    await run('drive/ensure-file', { folderId: year, name: 'new-statement.txt' });
    const { told, feeds } = await next(copies);
    for (const name of BLIND) {
      expect(told[name], name).toBe('same');
      const said = JSON.stringify(feeds[name]);
      for (const hidden of [secret, inside, 'Secret', 'plans', 'new-statement']) expect(said, `${name}: ${hidden}`).not.toContain(hidden);
    }
    // The owner's copy lacks the new folder only as far as the feed did not bring it: it did.
    expect(told.ada).toBe('same');
  });

  it('what is said on the last page is the same for a member whether or not anything is hidden', async () => {
    const before = (await (await as(bjorn)).invoke<Feed>('drive/changes', { limit: 100 })).holds;
    const secret = (await run<Row>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Secret' })).id;
    // Made and restricted at once: what a member reads is unchanged, and so is what they are told.
    restrict(secret);
    const page = await (await as(bjorn)).invoke<Feed>('drive/changes', { limit: 100 });
    // The folder's creation is in the log, but not for him.
    expect(JSON.stringify(page.changes)).not.toContain(secret);
    expect(page.holds).toBe(before);
  });
});
