/**
 * A folder only the space's owners see (#514), on every path that reads a file or a folder.
 *
 * Every claim is made twice, by an owner and by a member, through the operation a client
 * calls, never through `access.ts` alone: a check that holds in the shared function and is
 * skipped by one handler is the failure this file is for. What a member must not get: a
 * name, a count, a search hit or an error text that gives the folder away.
 *
 * Nobody can restrict a folder yet (`drive/restrict-folder` is refused until the last read
 * is covered), so the column is set here the way the migration leaves it, by hand.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { defaultAttachmentExtractors } from '@substrat-run/attachment-extractors';
import { platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { ROOT_FOLDER_ID, driveManifest, driveModule } from '../src/index.js';
import { driveOperations, type GraphClaim } from '../spec/model.js';
import { ROLES } from '../src/provision.js';

let dir: string;
let host: SqliteScopeHost;

const staff = platformActorId.parse(ulid());
const tenant = tenantId.parse(ulid());
const scope = scopeId.parse(ulid());
type Who = ReturnType<typeof principalId.parse>;
/** The owner: sees every restricted folder through her role. */
const ada = principalId.parse(ulid());
/** A member, never given "Can see": reads the space and nothing in Bank. */
const bjorn = principalId.parse(ulid());
/** An editor given "Can see" on Bank: writes there, as she writes everywhere. */
const cleo = principalId.parse(ulid());
/** A member given "Can see" on Bank: reads there, writes nowhere. */
const dana = principalId.parse(ulid());
/** An editor never given "Can see": writes everywhere except in Bank. */
const erik = principalId.parse(ulid());

interface Folder { id: string; path: string; name: string }
interface File { id: string; name: string; folder_id: string }
interface Hits { hits: (File & { via: string })[] }

const as = async (who: Who) => host.getScope(who, tenant, scope);
const db = () => (host as unknown as { scopeDbFor(t: string, s: string): DatabaseSync }).scopeDbFor(tenant, scope);

/** Every error a member was given, to show none of them names what is hidden. */
const refusals: string[] = [];
async function refused(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    const text = JSON.stringify({ message: (error as Error).message, ...(error as object) });
    refusals.push(text);
    return text;
  }
  throw new Error('expected a refusal');
}

let home: Folder, bank: Folder, year: Folder, archive: Folder, vault: Folder;
let homeFile: File, bankFile: File, vaultFile: File;
/** Hidden files that out-rank the visible one, more of them than a small search fetches. */
const crowd: string[] = [];
let crowdVisible: string;
/** Every id and name below Bank or Vault: none may reach a member. */
let secrets: string[];
/** What was read out of the hidden file, or points at it: Memory, tasks, a project, an event, a contact. */
let derived: { person: string; company: string; task: string; changing: string; leaving: string; step: string; link: string; note: string; project: string; event: string; contact: string;
  other: string; removed: { id: string; undoId: string }; linked: { changeId: string; revision: string } };

async function write(folderId: string, name: string, text: string): Promise<File> {
  const owner = await as(ada);
  const file = await owner.invoke<File>('drive/ensure-file', { folderId, name });
  const attachment = await (await host.attachments(ada, tenant, scope)).upload({
    entity: { entityType: 'file', entityId: file.id }, filename: name, contentType: 'text/plain', visibility: 'internal',
    body: new TextEncoder().encode(text),
  });
  await owner.invoke('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: attachment.id } });
  return file;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'canopy-drive-restricted-'));
  host = new SqliteScopeHost({ dir, attachmentExtractors: defaultAttachmentExtractors() });
  host.registerModule(driveModule);
  await host.admin.createTenant(staff, { id: tenant, slug: 'restricted', name: 'Restricted' });
  await host.admin.grantEntitlement(staff, tenant, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: tenant, scopeId: scope, vertical: 'drive' });
  await host.provisionBlobStore(staff, { tenantId: tenant, vertical: 'drive', binding: 'BLOBS' });
  await host.admin.activateScope(staff, tenant, scope);
  for (const role of ROLES) await host.admin.defineRole(staff, tenant, role);
  const node = { tenantId: tenant, scopeId: scope };
  for (const [principalId, roleKey] of [[ada, 'owner'], [bjorn, 'member'], [cleo, 'editor'], [dana, 'member'], [erik, 'editor']] as const) {
    await host.admin.assignRole(staff, { principalId, roleKey, node });
  }

  const owner = await as(ada);
  const folder = (parentId: string, name: string) => owner.invoke<Folder>('drive/create-folder', { parentId, name });
  home = await folder(ROOT_FOLDER_ID, 'Home');
  bank = await folder(ROOT_FOLDER_ID, 'Bank');
  year = await folder(bank.id, 'Statements2026');
  archive = await folder(ROOT_FOLDER_ID, 'Archive');
  vault = await folder(archive.id, 'Vault');
  homeFile = await write(home.id, 'ledger-home.txt', 'quarterly ledger for the house');
  bankFile = await write(year.id, 'ledger-bank.txt', 'quarterly ledger cobaltsecret');
  vaultFile = await write(vault.id, 'deed.txt', 'the vault deed');
  await owner.invoke('drive/update-file-details', { fileId: bankFile.id, description: 'Account overview', labels: ['ledgerlabel'], expectedRevision: 0 });
  await owner.invoke('drive/update-file-details', { fileId: homeFile.id, description: 'House overview', labels: ['ledgerlabel'], expectedRevision: 0 });
  for (let i = 0; i < 5; i++) crowd.push((await write(year.id, `crowdword ${i}.txt`, 'x')).id);
  crowdVisible = (await write(home.id, 'crowdword visible and much longer than the hidden ones.txt', 'x')).id;
  // Comments and mail, so their reads have something to hide.
  await owner.invoke('drive/add-comment', { fileId: bankFile.id, body: 'Checked by the bank' });
  const now = new Date().toISOString();
  db().prepare('INSERT INTO drive_mail_messages (message_id, connection_id, folder_id, received_at, attachments) VALUES (?, ?, ?, ?, 1)').run('mail-bank', 'c', year.id, now);
  db().prepare('INSERT INTO drive_mail_parts (message_id, part, file_id) VALUES (?, ?, ?)').run('mail-bank', '1', bankFile.id);
  db().prepare('INSERT INTO drive_mail_messages (message_id, connection_id, folder_id, received_at, attachments) VALUES (?, ?, ?, ?, 1)').run('mail-home', 'c', home.id, now);
  db().prepare('INSERT INTO drive_mail_parts (message_id, part, file_id) VALUES (?, ?, ?)').run('mail-home', '1', homeFile.id);
  // Memory: a person only the hidden file names, and a company both name, whose address only the hidden one gives.
  const read = async (file: File, entities: object[], claims: object[]) => owner.invoke('drive/record-graph-suggestions', {
    fileId: file.id, versionId: (await owner.invoke<{ file: { current_version_id: string } }>('drive/get-file', { fileId: file.id })).file.current_version_id,
    extractedBy: 'test-model', entities, claims,
  });
  const company = { ref: 'c', type: 'Organization', name: 'Norrsken AB' };
  await read(homeFile, [company], [{ subject: 'document', predicate: 'provider', object: { ref: 'c' } }, { subject: 'c', predicate: 'email', object: { value: 'office@norrsken.example' } },
    { subject: 'c', predicate: 'address', object: { value: 'Storgatan 5, Lund' } }]);
  await read(bankFile, [company, { ref: 'p', type: 'Person', name: 'Zerafina Quill' }], [
    { subject: 'document', predicate: 'provider', object: { ref: 'c' } }, { subject: 'c', predicate: 'address', object: { value: 'Hemliga gatan 5, Lund' }, quote: 'Hemliga gatan 5' },
    { subject: 'p', predicate: 'email', object: { value: 'zera@hidden.example' } }, { subject: 'p', predicate: 'worksFor', object: { ref: 'c' } },
  ]);
  // Another pair, for what an owner did and could undo: spellings linked as one, and a person taken out.
  const homeLease = await write(home.id, 'lease-home.txt', 'a lease'), bankLease = await write(year.id, 'lease-bank.txt', 'a lease');
  const renter = (value: string) => [[{ ref: 'r', type: 'Organization', name: 'Fjallbo AB' }], [{ subject: 'r', predicate: 'address', object: { value } }]] as const;
  await read(homeLease, [...renter('Parkgatan 7, Lund')[0], { ref: 't', type: 'Person', name: 'Ture Visible' }],
    [...renter('Parkgatan 7, Lund')[1], { subject: 't', predicate: 'email', object: { value: 'ture@example.org' } }]);
  await read(bankLease, [...renter('Hemliga torget 7, Lund')[0], { ref: 'y', type: 'Person', name: 'Yrsa Quill' }],
    [...renter('Hemliga torget 7, Lund')[1], { subject: 'y', predicate: 'email', object: { value: 'yrsa@hidden.example' } }]);
  const entity = (name: string) => (db().prepare('SELECT id FROM graph_entities WHERE name = ?').get(name) as { id: string }).id;
  // Tasks and the rest, made by a person, pointing at the hidden file and the folder.
  const made = async (op: string, input: object) => (await owner.invoke<{ id: string }>(op as 'drive/create-task', input)).id;
  const task = await made('drive/create-task', { title: 'Call them back', due: '2026-10-05' });
  const step = await made('drive/create-task', { title: 'First step', parentId: task });
  await owner.invoke('drive/link-task', { taskId: task, ref: homeFile.id });
  await owner.invoke('drive/link-task', { taskId: task, ref: bankFile.id });
  await owner.invoke('drive/add-task-note', { taskId: task, body: 'See the attached', fileId: bankFile.id });
  const row = (sql: string) => (db().prepare(sql).get(bankFile.id) as { id: string }).id;
  const project = await made('drive/create-project', { name: 'Garden' });
  db().prepare('UPDATE drive_projects SET folder_id = ? WHERE id = ?').run(year.id, project);
  const yrsa = entity('Yrsa Quill');
  const { undoId } = await owner.invoke<{ undoId: string }>('drive/remove-graph-entity', { entityId: yrsa, expected: await removalTokenOf(yrsa) });
  const linked = await owner.invoke<{ changeId: string; revision: string }>('drive/manage-address-aliases', await linkOf(homeLease.id, bankLease.id));
  derived = { other: entity('Ture Visible'), removed: { id: yrsa, undoId }, linked,
    person: entity('Zerafina Quill'), company: entity('Norrsken AB'), task, step, project,
    changing: await made('drive/create-task', { title: 'Changing', projectId: project }), leaving: await made('drive/create-task', { title: 'Leaving' }),
    link: row('SELECT id FROM drive_task_links WHERE ref = ?'), note: row("SELECT id FROM drive_task_activity WHERE ref = ? AND kind = 'note'"),
    event: await made('drive/create-event', { title: 'Meeting', allDay: true, start: '2026-10-05', end: '2026-10-06' }),
    contact: await made('drive/create-contact', { name: 'Typed Person', emails: [{ address: 'typed@example.org' }] }),
  };
  await host.runDueJobs(tenant, scope);

  // What 0044 leaves is every folder ordinary; the owner's act is not available yet.
  expect(db().prepare('SELECT count(*) AS n FROM drive_folders WHERE restricted != 0').get()).toEqual({ n: 0 });
  db().prepare('UPDATE drive_folders SET restricted = 1 WHERE id IN (?, ?)').run(bank.id, vault.id);

  for (const who of [cleo, dana]) await owner.invoke('drive/share-folder', { folderId: bank.id, principal: who, permission: 'drive:read-restricted' });

  secrets = [bank.id, year.id, vault.id, bankFile.id, vaultFile.id, ...crowd, 'Bank', 'Statements2026', 'Vault', 'ledger-bank', 'deed.txt', 'cobaltsecret', 'crowdword 0', 'mail-bank', 'Checked by the bank',
    derived.person, 'Zerafina', 'zera@hidden', 'Hemliga', derived.removed.id, 'Yrsa', bankLease.id, 'lease-bank'];
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** What an owner's own screen would send to take an entity out, or to call two spellings of an address one. */
const removalTokenOf = async (entityId: string) =>
  (await (await as(ada)).invoke<{ removalToken: string }>('drive/graph-entity', { entityId, profile: true })).removalToken;
async function linkOf(visible: string, hidden: string) {
  const address = async (fileId: string) =>
    (await (await as(ada)).invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId })).claims.find((c) => c.predicate === 'address')!;
  const found = await address(visible);
  if (found.status !== 'accepted') await (await as(ada)).invoke('drive/decide-graph-claims', { fileId: visible, claimIds: [found.id], expected: [found.reviewToken], decision: 'accept' });
  const anchor = await address(visible), source = await address(hidden);
  return { edit: { action: 'link', anchor: anchor.id, revision: anchor.addressGroup!.revision, preferred: anchor.object.kind === 'value' ? anchor.object.value : '',
    sources: [{ id: source.id, expected: source.reviewToken, revision: source.addressGroup!.revision }] } };
}

/** Nothing hidden in what a member was handed. */
const clean = (answer: unknown) => {
  const text = JSON.stringify(answer);
  for (const secret of secrets) expect(text, secret).not.toContain(secret);
};

describe('one folder or file', () => {
  it('get-folder, list-folder, list-file-entries, file-by-name, list-folders, list-subtree-files', async () => {
    for (const id of [bank.id, year.id]) {
      expect((await (await as(ada)).invoke<Folder>('drive/get-folder', { folderId: id })).id).toBe(id);
      await refused((await as(bjorn)).invoke('drive/get-folder', { folderId: id }));
    }
    expect((await (await as(ada)).invoke<{ entries: File[] }>('drive/list-folder', { folderId: year.id })).entries.map(f => f.id)).toContain(bankFile.id);
    await refused((await as(bjorn)).invoke('drive/list-folder', { folderId: year.id }));
    expect((await (await as(ada)).invoke<{ entries: File[] }>('drive/list-file-entries', { folderId: year.id })).entries.map(f => f.id)).toContain(bankFile.id);
    await refused((await as(bjorn)).invoke('drive/list-file-entries', { folderId: year.id }));
    expect((await (await as(ada)).invoke<{ file: File } | null>('drive/file-by-name', { folderId: year.id, name: 'ledger-bank.txt' }))?.file.id).toBe(bankFile.id);
    await refused((await as(bjorn)).invoke('drive/file-by-name', { folderId: year.id, name: 'ledger-bank.txt' }));
    for (const folderId of [bank.id, year.id]) {
      await (await as(ada)).invoke('drive/list-folders', { folderId });
      await refused((await as(bjorn)).invoke('drive/list-folders', { folderId }));
      await (await as(ada)).invoke('drive/list-subtree-files', { folderId });
      await refused((await as(bjorn)).invoke('drive/list-subtree-files', { folderId }));
    }
  });

  it('folder-by-path answers a member as if there were nothing there', async () => {
    for (const path of ['Bank', 'Bank/Statements2026', 'Archive/Vault']) {
      expect(await (await as(ada)).invoke<Folder | null>('drive/folder-by-path', { path })).not.toBeNull();
      expect(await (await as(bjorn)).invoke('drive/folder-by-path', { path })).toBeNull();
    }
    expect((await (await as(bjorn)).invoke<Folder>('drive/folder-by-path', { path: 'Archive' })).id).toBe(archive.id);
  });

  it('get-file, file-details, file-text, file-versions, get-version, list-comments, file-tasks', async () => {
    const owner = await as(ada), member = await as(bjorn);
    const file = await owner.invoke<{ file: { current_version_id: string } }>('drive/get-file', { fileId: bankFile.id });
    const versionId = file.file.current_version_id;
    for (const [op, input] of [
      ['drive/get-file', { fileId: bankFile.id }],
      ['drive/file-details', { fileId: bankFile.id }],
      ['drive/file-text', { fileId: bankFile.id }],
      ['drive/file-versions', { fileId: bankFile.id }],
      ['drive/get-version', { fileId: bankFile.id, versionId }],
      ['drive/list-comments', { fileId: bankFile.id }],
      ['drive/file-tasks', { fileId: bankFile.id }],
      ['drive/get-file', { fileId: vaultFile.id }],
    ] as const) {
      await owner.invoke(op, input);
      await refused(member.invoke(op, input));
    }
  });

  it('"Can see" opens it to one person, and taking it back closes it again', async () => {
    expect((await (await as(dana)).invoke<Folder>('drive/get-folder', { folderId: year.id })).id).toBe(year.id);
    await (await as(ada)).invoke('drive/unshare-folder', { folderId: bank.id, principal: dana, permission: 'drive:read-restricted' });
    await refused((await as(dana)).invoke('drive/get-folder', { folderId: year.id }));
    await (await as(ada)).invoke('drive/share-folder', { folderId: bank.id, principal: dana, permission: 'drive:read-restricted' });
    expect((await (await as(dana)).invoke<Folder>('drive/get-folder', { folderId: year.id })).id).toBe(year.id);
    // On Bank only: Vault is another restricted folder.
    await refused((await as(dana)).invoke('drive/get-folder', { folderId: vault.id }));
  });
});

describe('many folders or files', () => {
  it('list-folders of the root and of a folder holding one', async () => {
    const names = async (who: Who, folderId: string) =>
      (await (await as(who)).invoke<{ entries: Folder[] }>('drive/list-folders', { folderId })).entries.map(f => f.name);
    expect(await names(ada, ROOT_FOLDER_ID)).toEqual(expect.arrayContaining(['Bank', 'Home', 'Archive']));
    expect(await names(bjorn, ROOT_FOLDER_ID)).not.toContain('Bank');
    expect(await names(ada, archive.id)).toEqual(['Vault']);
    const member = await (await as(bjorn)).invoke<{ entries: (Folder & { empty: boolean })[] }>('drive/list-folders', { folderId: ROOT_FOLDER_ID });
    clean(member);
    // Archive holds only Vault, so to a member it is empty.
    expect(member.entries.find(f => f.id === archive.id)?.empty).toBe(true);
  });

  it('list-tree: what a device keeps its copy by', async () => {
    const tree = async (who: Who) => (await as(who)).invoke<{ folders: Folder[]; files: File[] }>('drive/list-tree', {});
    const owner = await tree(ada);
    expect(owner.folders.map(f => f.id)).toEqual(expect.arrayContaining([bank.id, year.id, vault.id]));
    expect(owner.files.map(f => f.id)).toEqual(expect.arrayContaining([bankFile.id, vaultFile.id]));
    const member = await tree(bjorn);
    expect(member.files.map(f => f.id)).toContain(homeFile.id);
    clean(member);
  });

  it('list-subtree-files, list-recent and list-mail', async () => {
    for (const [op, input] of [
      ['drive/list-subtree-files', { folderId: ROOT_FOLDER_ID, limit: 500 }],
      ['drive/list-recent', { limit: 100 }],
      ['drive/list-mail', { limit: 100 }],
    ] as const) {
      const owner = JSON.stringify(await (await as(ada)).invoke(op, input));
      expect(owner, op).toContain(bankFile.id);
      const member = await (await as(bjorn)).invoke(op, input);
      expect(JSON.stringify(member), op).toContain(homeFile.id);
      clean(member);
    }
  });

  it('search: by name, by what is inside, by label', async () => {
    for (const [term, via] of [['ledger', 'name'], ['cobaltsecret', 'content'], ['ledgerlabel', 'metadata']] as const) {
      const owner = await (await as(ada)).invoke<Hits>('drive/search', { term, via });
      expect(owner.hits.map(h => h.id), term).toContain(bankFile.id);
      const member = await (await as(bjorn)).invoke<Hits>('drive/search', { term, via });
      clean(member);
    }
    expect((await (await as(bjorn)).invoke<Hits>('drive/search', { term: 'ledger', via: 'name' })).hits.map(h => h.id)).toEqual([homeFile.id]);
  });

  it('search: hidden hits do not take a member\'s places in a small page', async () => {
    // A page of one fetches three, and five hidden files rank above the visible one.
    const owner = await (await as(ada)).invoke<Hits>('drive/search', { term: 'crowdword', via: 'name', limit: 1 });
    expect(crowd).toContain(owner.hits[0]!.id);
    const member = await (await as(bjorn)).invoke<Hits>('drive/search', { term: 'crowdword', via: 'name', limit: 1 });
    expect(member.hits.map(h => h.id)).toEqual([crowdVisible]);
  });

  it('folder-contents counts what the person may see', async () => {
    const contents = async (who: Who) => (await as(who)).invoke<{ files: number; folders: number; seen: string }>('drive/folder-contents', { folderId: ROOT_FOLDER_ID });
    const owner = await contents(ada), member = await contents(bjorn);
    expect(owner.folders - member.folders).toBe(3);
    expect(owner.files - member.files).toBe(3 + crowd.length);
    expect(member.seen).not.toBe(owner.seen);
    await refused((await as(bjorn)).invoke('drive/folder-contents', { folderId: bank.id }));
    // Archive holds only Vault: to a member it is one empty folder, as if Vault were not there.
    const archived = async (who: Who) => (await as(who)).invoke<{ files: number; folders: number; objects: number }>('drive/folder-contents', { folderId: archive.id });
    expect(await archived(bjorn)).toMatchObject({ files: 0, folders: 0, objects: 1 });
    expect(await archived(ada)).toMatchObject({ files: 1, folders: 1 });
  });

  it('changes, resolve-files and the trash', async () => {
    const owner = await as(ada), member = await as(bjorn);
    const feed = await owner.invoke<{ changes: { entityId: string }[] }>('drive/changes', { limit: 100 });
    expect(feed.changes.map(c => c.entityId)).toEqual(expect.arrayContaining([bank.id, bankFile.id]));
    let after: string | undefined, more = true;
    while (more) {
      const page: { changes: unknown[]; cursor: string | null; hasMore: boolean } = await member.invoke('drive/changes', { limit: 100, ...(after ? { after } : {}) });
      clean(page.changes);
      after = page.cursor ?? undefined; more = page.hasMore;
    }
    const resolved = await member.invoke('drive/resolve-files', { fileIds: [bankFile.id, homeFile.id] });
    expect(JSON.stringify(resolved)).toContain(homeFile.id);
    clean(resolved);
    expect(JSON.stringify(await owner.invoke('drive/resolve-files', { fileIds: [bankFile.id] }))).toContain(bankFile.id);

    await owner.invoke('drive/trash-file', { fileId: crowd[4]! });
    expect((await owner.invoke<{ entries: File[] }>('drive/list-trash', {})).entries.map(f => f.id)).toContain(crowd[4]);
    clean(await member.invoke('drive/list-trash', {}));
  });
});

describe('changing what is inside', () => {
  it('an editor given "Can see" changes it; one without cannot, nor can a member given it', async () => {
    const withSight = await as(cleo), without = await as(erik), reader = await as(dana);
    const made = await withSight.invoke<Folder>('drive/create-folder', { parentId: year.id, name: 'By Cleo' });
    const file = await withSight.invoke<File>('drive/ensure-file', { folderId: made.id, name: 'note.txt' });
    await withSight.invoke('drive/rename-file', { fileId: file.id, name: 'note 2.txt' });
    await withSight.invoke('drive/move-file', { fileId: homeFile.id, folderId: year.id });
    await withSight.invoke('drive/move-file', { fileId: homeFile.id, folderId: home.id });
    await withSight.invoke('drive/trash-file', { fileId: file.id });

    for (const call of [
      () => without.invoke('drive/create-folder', { parentId: year.id, name: 'By Erik' }),
      () => without.invoke('drive/ensure-file', { folderId: year.id, name: 'erik.txt' }),
      () => without.invoke('drive/rename-file', { fileId: bankFile.id, name: 'x.txt' }),
      () => without.invoke('drive/move-file', { fileId: homeFile.id, folderId: year.id }),
      () => without.invoke('drive/move-file', { fileId: bankFile.id, folderId: home.id }),
      () => without.invoke('drive/move-folder', { folderId: home.id, parentId: bank.id }),
      // The restricted folder itself, whose parent is an ordinary one: not moved, and not answered with.
      () => without.invoke('drive/move-folder', { folderId: bank.id, parentId: ROOT_FOLDER_ID }),
      () => without.invoke('drive/move-folder', { folderId: bank.id, parentId: home.id }),
      () => without.invoke('drive/trash-file', { fileId: bankFile.id }),
      () => without.invoke('drive/ensure-folder-path', { parentId: ROOT_FOLDER_ID, path: 'Bank/New' }),
      () => reader.invoke('drive/create-folder', { parentId: year.id, name: 'By Dana' }),
    ]) await refused(call());
    expect((await (await as(ada)).invoke<File>('drive/get-file', { fileId: bankFile.id }) as unknown as { file: File }).file.name).toBe('ledger-bank.txt');
  });

  it('a folder holding one cannot be deleted by someone who does not see it', async () => {
    const text = await refused((await as(erik)).invoke('drive/delete-folder', { folderId: archive.id, confirm: 'delete-for-good' }));
    expect(text).toContain('Only the space\'s owners can delete this folder.');
    // The owner gets past it, to what any space without a storage connection says.
    await expect((await as(ada)).invoke('drive/delete-folder', { folderId: archive.id, confirm: 'delete-for-good' })).rejects.toThrow(/not connected to a source/);
  });

  it('restricted folders do not nest', async () => {
    const owner = await as(ada);
    await expect(owner.invoke('drive/move-folder', { folderId: vault.id, parentId: bank.id })).rejects.toThrow(/cannot go inside another one/);
    await expect(owner.invoke('drive/move-folder', { folderId: archive.id, parentId: year.id })).rejects.toThrow(/cannot go inside another one/);
    // An ordinary folder may go in, and come out again.
    await owner.invoke('drive/move-folder', { folderId: home.id, parentId: bank.id });
    await owner.invoke('drive/move-folder', { folderId: home.id, parentId: ROOT_FOLDER_ID });
  });

  it('"Can see" is given on a restricted folder, never on one above it', async () => {
    const owner = await as(ada);
    // A grant reaches down the tree: on Archive it would open Vault, which nobody gave.
    for (const folderId of [archive.id, home.id]) {
      await expect(owner.invoke('drive/share-folder', { folderId, principal: erik, permission: 'drive:read-restricted' })).rejects.toThrow(/not on another folder/);
    }
    await refused((await as(erik)).invoke('drive/get-file', { fileId: vaultFile.id }));
    // On the restricted folder itself it is what an owner gives.
    await owner.invoke('drive/share-folder', { folderId: vault.id, principal: erik, permission: 'drive:read-restricted' });
    expect(((await (await as(erik)).invoke('drive/get-file', { fileId: vaultFile.id })) as { file: File }).file.id).toBe(vaultFile.id);
    await owner.invoke('drive/unshare-folder', { folderId: vault.id, principal: erik, permission: 'drive:read-restricted' });
    await refused((await as(erik)).invoke('drive/get-file', { fileId: vaultFile.id }));
  });

  it('a NUL in the name of a folder above one hides nothing from the checks', async () => {
    const owner = await as(ada);
    // SQLite's length() of text stops at a NUL, so `Arch\0ive/Vault` would be four characters long.
    await owner.invoke('drive/rename-folder', { folderId: archive.id, name: 'Arch\u0000ive' });
    try {
      expect(db().prepare('SELECT path FROM drive_folders WHERE id = ?').get(vault.id)).toEqual({ path: 'Arch\u0000ive/Vault' });
      // One entity (restrictedAbove), a listing drawn from SQL (outside), and nesting (RESTRICTED_WITHIN).
      await refused((await as(erik)).invoke('drive/get-file', { fileId: vaultFile.id }));
      await refused((await as(bjorn)).invoke('drive/get-folder', { folderId: vault.id }));
      expect(await (await as(bjorn)).invoke('drive/folder-contents', { folderId: archive.id })).toMatchObject({ files: 0, folders: 0, objects: 1 });
      await expect(owner.invoke('drive/move-folder', { folderId: archive.id, parentId: year.id })).rejects.toThrow(/cannot go inside another one/);
    } finally {
      await owner.invoke('drive/rename-folder', { folderId: archive.id, name: 'Archive' });
    }
  });

  it('nobody can restrict a folder yet, and only an owner is told why', async () => {
    await expect((await as(ada)).invoke('drive/restrict-folder', { folderId: home.id, restricted: true })).rejects.toThrow(/not available yet/);
    await refused((await as(bjorn)).invoke('drive/restrict-folder', { folderId: home.id, restricted: true }));
    // Seeing it is not enough: restricting is an owner's act.
    await refused((await as(cleo)).invoke('drive/restrict-folder', { folderId: bank.id, restricted: false }));
    expect(db().prepare('SELECT id FROM drive_folders WHERE restricted = 1 ORDER BY id').all().map(r => r.id)).toEqual([bank.id, vault.id].sort());
  });
});

describe('what a member was told', () => {
  it('no refusal names the folder, or anything in it', () => {
    expect(refusals.length).toBeGreaterThan(20);
    for (const text of refusals) {
      for (const secret of [bank.id, year.id, vault.id, 'Bank', 'Statements2026', 'Vault', 'drive:read-restricted']) expect(text, text).not.toContain(secret);
    }
  });
});

/**
 * Every operation, as a member and as an editor without "Can see", aimed at the restricted
 * folder and a file in it. The classification test proves an operation was thought about;
 * this proves it hides. Each operation is in exactly one list below, so a new one cannot be
 * added without saying which.
 *
 * Passing: not_found, or a refusal or an answer that holds no hidden id, name, path or text,
 * and nothing hidden changed in the database.
 */
type Op = keyof typeof driveOperations;
interface Targets { bank: string; year: string; file: string; version: string; comment: string; home: string; homeFile: string; token: string; link: object; list: string; store: string; d: typeof derived }

/** Everything that can name or return a folder or file, with inputs aimed at Bank. */
const PROBES: Partial<Record<Op, (t: Targets) => object[]>> = {
  // One folder.
  'drive/get-folder': (t) => [{ folderId: t.bank }, { folderId: t.year }],
  'drive/folder-by-path': () => [{ path: 'Bank' }, { path: 'Bank/Statements2026' }],
  'drive/list-folder': (t) => [{ folderId: t.year }],
  'drive/list-file-entries': (t) => [{ folderId: t.year }],
  'drive/file-by-name': (t) => [{ folderId: t.year, name: 'ledger-bank.txt' }],
  'drive/list-folders': (t) => [{ folderId: t.bank }, { folderId: ROOT_FOLDER_ID }],
  'drive/list-subtree-files': (t) => [{ folderId: t.bank }, { folderId: ROOT_FOLDER_ID, limit: 500 }],
  'drive/folder-contents': (t) => [{ folderId: t.bank }, { folderId: ROOT_FOLDER_ID }],
  'drive/list-folder-shares': (t) => [{ folderId: t.bank }],
  'drive/create-folder': (t) => [{ parentId: t.year, name: 'probe' }],
  'drive/ensure-folder-path': (t) => [{ parentId: t.bank, path: 'probe' }, { parentId: ROOT_FOLDER_ID, path: 'Bank/Statements2026/probe' }],
  'drive/ensure-file': (t) => [{ folderId: t.year, name: 'probe.txt' }],
  'drive/start-direct-upload': (t) => [{ folderId: t.year, name: 'probe.mp4', size: 1, contentType: 'video/mp4' }],
  'drive/rename-folder': (t) => [{ folderId: t.bank, name: 'probe' }, { folderId: t.year, name: 'probe' }],
  'drive/move-folder': (t) => [{ folderId: t.bank, parentId: t.home }, { folderId: t.bank, parentId: ROOT_FOLDER_ID }, { folderId: t.year, parentId: t.home }, { folderId: t.home, parentId: t.year }],
  'drive/delete-folder': (t) => [{ folderId: t.bank, confirm: 'delete-for-good' }, { folderId: t.year, confirm: 'delete-for-good' }],
  'drive/share-folder': (t) => [{ folderId: t.bank, principal: erik, permission: 'drive:read-restricted' }, { folderId: t.year, principal: erik, permission: 'drive:write' }],
  'drive/unshare-folder': (t) => [{ folderId: t.bank, principal: dana, permission: 'drive:read-restricted' }],
  'drive/restrict-folder': (t) => [{ folderId: t.bank, restricted: false }],
  'drive/request-folder-refresh': (t) => [{ folderId: t.year }],
  'drive/settle-folder-refresh': (t) => [{ folderId: t.year, outcome: 'checked' }],
  'drive/request-s3-change': (t) => [{ folderId: t.year, request: { op: 'mkdir', path: 'Bank/Statements2026/probe' } }, { folderId: ROOT_FOLDER_ID, request: { op: 'mkdir', path: 'Bank/probe' } }],
  // One file.
  'drive/get-file': (t) => [{ fileId: t.file }],
  'drive/open-from-source': (t) => [{ entityId: t.file }],
  'drive/file-details': (t) => [{ fileId: t.file }],
  'drive/file-text': (t) => [{ fileId: t.file }],
  'drive/file-text-excerpt': (t) => [{ fileId: t.file }],
  'drive/file-versions': (t) => [{ fileId: t.file }],
  // A visible file with something hidden that belongs to another one: each must be checked as the hidden file's.
  'drive/get-version': (t) => [{ fileId: t.file, versionId: t.version }, { fileId: t.homeFile, versionId: t.version }],
  'drive/keep-version': (t) => [{ fileId: t.file, versionId: t.version, keep: true }, { fileId: t.homeFile, versionId: t.version, keep: true }],
  'drive/restore-version': (t) => [{ fileId: t.file, versionId: t.version }, { fileId: t.homeFile, versionId: t.version }],
  'drive/record-version': (t) => [{ fileId: t.file, location: { source: 'external', externalKey: 'probe', mime: 'text/plain', size: 1 } }],
  'drive/list-comments': (t) => [{ fileId: t.file }],
  'drive/add-comment': (t) => [{ fileId: t.file, body: 'probe' }],
  'drive/delete-comment': (t) => [{ fileId: t.file, commentId: t.comment }, { fileId: t.homeFile, commentId: t.comment }],
  'drive/file-tasks': (t) => [{ fileId: t.file }],
  'drive/file-facts': (t) => [{ fileId: t.file }],
  'drive/file-graph': (t) => [{ fileId: t.file }],
  'drive/record-graph-suggestions': (t) => [{ fileId: t.file, versionId: t.version, extractedBy: 'probe', entities: [], claims: [] }, { fileId: t.homeFile, versionId: t.version, extractedBy: 'probe', entities: [], claims: [] }],
  'drive/decide-graph-claims': (t) => [{ fileId: t.file, claimIds: ['probe'], decision: 'reject' }],
  'drive/correct-graph-fact': (t) => [{ fileId: t.file, edit: { action: 'undo', groupId: 'probe' } }],
  'drive/rename-file': (t) => [{ fileId: t.file, name: 'probe.txt' }],
  'drive/move-file': (t) => [{ fileId: t.file, folderId: t.home }, { fileId: t.homeFile, folderId: t.year }],
  'drive/trash-file': (t) => [{ fileId: t.file }],
  'drive/restore-file': (t) => [{ fileId: t.file }],
  'drive/update-file-details': (t) => [{ fileId: t.file, description: 'probe', labels: [], expectedRevision: 1 }],
  'drive/set-file-category': (t) => [{ fileId: t.file, category: 'probe', source: 'person' }],
  'drive/set-file-name': (t) => [{ fileId: t.file, name: 'probe.txt', source: 'person' }],
  // With no storage these stop at "not connected"; the next test connects one and reaches each check.
  'drive/send-source-file': (t) => [{ fileId: t.file }, { fileId: t.homeFile, alsoIn: [t.year] }],
  'drive/send-s3-file': (t) => [{ fileId: t.file }],
  'drive/retry-source-send': (t) => [{ fileId: t.file }],
  'drive/record-file-origin': (t) => [{ fileId: t.file, flowId: 'probe', sourceScope: 'probe', sourceFileId: 'probe', sourceVersionId: 'probe' }],
  'drive/record-flow-delivery': (t) => [{ flowId: 'probe', fileId: t.file, versionId: t.version, state: 'done' }, { flowId: 'probe', fileId: t.homeFile, versionId: t.version, state: 'done' }],
  'drive/answer-source-change': () => [{ changeId: 'probe', answer: 'dismiss' }],
  'drive/source-changes': () => [{}],
  // Many.
  'drive/list-tree': () => [{}],
  'drive/changes': () => [{ limit: 100 }],
  'drive/list-recent': () => [{ limit: 100 }],
  'drive/list-mail': () => [{ limit: 100 }],
  'drive/list-trash': () => [{}],
  'drive/list-shared-folders': () => [{}],
  'drive/resolve-files': (t) => [{ fileIds: [t.file, t.homeFile] }],
  'drive/search': () => [{ term: 'ledger' }, { term: 'cobaltsecret' }, { term: 'ledgerlabel' }, { term: 'crowdword', limit: 1 }],
  'drive/flow-candidates': () => [{ since: '2000-01-01T00:00:00.000Z' }],
  'drive/flow-deliveries': (t) => [{ fileId: t.file }],
  'drive/automation-pending': () => [{}],
  'drive/automation-claim': () => [{}],
  'drive/automation-ack': () => [{ upTo: 1000000 }],
  // A connector's own reads: refused to people, probed to show it.
  'drive/source-folder-requests': () => [{}],
  'drive/source-folder-checked': (t) => [{ folderId: t.year, changes: 0 }],
  'drive/source-write-journal': () => [{ key: 'change:probe' }],
  // Read out of files: Memory.
  'drive/graph-suggestions': () => [{ limit: 100 }, { limit: 1 }],
  'drive/graph-entity': (t) => [{ entityId: t.d.person }, { entityId: t.d.company, profile: true, depth: 4 }],
  'drive/graph-entities': () => [{ limit: 500 }, { limit: 1 }, { facts: 'entity' }, { facts: 'document' }],
  'drive/find-in-memory': () => [{ query: 'Zeraf' }, { query: 'zera@' }, { query: 'Norrsken' }, { query: 'Hemlig' }],
  'drive/merge-graph-entities': (t) => [{ entityId: t.d.other, mergeIds: [t.d.person] }, { entityId: t.d.person, mergeIds: [t.d.other] }],
  'drive/remove-graph-entity': (t) => [{ entityId: t.d.person, expected: t.token }, { entityId: t.d.removed.id, expected: t.d.removed.undoId, undo: true }],
  'drive/manage-address-aliases': (t) => [t.link, { edit: { action: 'undo', ...t.d.linked } }],
  // Tasks, projects, shopping and events are the space's; what they point at is its folder's.
  'drive/list-tasks': (t) => [{ show: 'all' }, { projectId: t.d.project }],
  'drive/get-task': (t) => [{ taskId: t.d.task }, { taskId: t.d.changing }],
  'drive/task-activity': () => [{ limit: 500 }],
  'drive/create-task': (t) => [{ title: 'Probe', projectId: t.d.project }],
  'drive/update-task': (t) => [{ taskId: t.d.changing, revision: 1, title: 'Changed' }],
  'drive/reorder-steps': (t) => [{ taskId: t.d.task, order: [t.d.step] }],
  'drive/add-task-note': (t) => [{ taskId: t.d.changing, body: 'probe', fileId: t.file }, { taskId: t.d.task, body: 'probe' }],
  'drive/delete-task-note': (t) => [{ taskId: t.d.task, noteId: t.d.note }],
  'drive/link-task': (t) => [{ taskId: t.d.changing, ref: t.file }, { taskId: t.d.task, ref: t.file }],
  'drive/unlink-task': (t) => [{ taskId: t.d.task, linkId: t.d.link }],
  'drive/delete-task': (t) => [{ taskId: t.d.leaving }, { taskId: t.d.task }],
  'drive/list-suggestions': (t) => [{ listId: t.list }],
  'drive/snooze-suggestion': (t) => [{ listId: t.list, key: 'probe' }],
  'drive/shopping': () => [{}],
  'drive/store-view': (t) => [{ storeId: t.store }],
  'drive/list-projects': () => [{}],
  'drive/get-project': (t) => [{ projectId: t.d.project }],
  'drive/create-project': () => [{ name: 'Probe' }],
  'drive/update-project': (t) => [{ projectId: t.d.project, revision: 1, name: 'Garden 2' }],
  'drive/delete-project': (t) => [{ projectId: t.d.project }],
  'drive/calendar': () => [{ from: '2026-10-01', to: '2026-11-01' }],
  'drive/create-event': () => [{ title: 'Probe', allDay: true, start: '2026-10-07', end: '2026-10-08' }],
  'drive/update-event': (t) => [{ eventId: t.d.event, revision: 1, title: 'Probe' }],
  'drive/delete-event': (t) => [{ eventId: t.d.event }],
  // Contacts: a card is what a person typed; the entity it joins may be known from hidden files only.
  'drive/list-contacts': () => [{}, { query: 'zerafina' }],
  'drive/get-contact': (t) => [{ contactId: t.d.contact }, { contactId: t.d.person }],
  'drive/create-contact': (t) => [{ name: 'Probe', entityId: t.d.person }],
  'drive/update-contact': (t) => [{ contactId: t.d.contact, revision: 1, notes: 'probe' }, { contactId: t.d.person, revision: 1, notes: 'probe' }],
  'drive/delete-contact': (t) => [{ contactId: t.d.contact }, { contactId: t.d.person }],
  // Which folders are restricted, for the warning when a flow is saved: owners only.
  'drive/restricted-folders': () => [{}],
};

/** Neither names nor returns a folder or file of the drive, and why. */
const NOT_PROBED: Partial<Record<Op, string>> = Object.fromEntries([
  ...['add-message-source', 'remove-message-source', 'message-sources', 'list-message-threads', 'get-message-thread', 'search-messages',
    'relevant-threads', 'vote-message-thread', 'put-away-message-thread', 'relevance-weights', 'set-relevance-weight']
    .map((op) => [op, 'a person\'s own conversations in their inbox scope: no drive file or folder']),
  ...['land-source-change', 'land-message-changes', 'receive-mail']
    .map((op) => [op, 'a connector\'s or the mail route\'s own key (drive:land-source, drive:land-messages, drive:receive-mail), never held by a person']),
  ...['get-source', 'source-access', 'record-source', 'clear-source', 'disconnect-source', 'start-connect', 'advance-connects', 'answer-connect-code', 'cancel-connect']
    .map((op) => [op, 'the storage connection: account and settings, no drive folder or file']),
  ...['direct-upload-parts', 'direct-upload-status', 'finish-direct-upload', 'abort-direct-upload']
    .map((op) => [op, 'the later steps of an upload the caller started: named by its session, and answering a proof that names no file']),
  ...['mail-access', 'change-mail-address'].map((op) => [op, 'the space\'s mail address, owners only']),
  ...['delete-flow', 'legacy-flows', 'record-model-usage', 'release-model-usage']
    .map((op) => [op, 'flows and model usage: owners only (drive:manage), and every owner sees every restricted folder']),
  ...['record-person', 'forget-person', 'list-people', 'people-access'].map((op) => [op, 'the people of the space, no folder or file']),
  ...['request-space', 'archive-space', 'space-requests'].map((op) => [op, 'the space itself, owners only']),
  ...['list-plugins', 'plugin-source', 'save-plugin', 'keep-viewer', 'use-viewer', 'toggle-plugin', 'remove-plugin'].map((op) => [op, 'installed plugin code, no drive content']),
  ...['update-task-settings', 'create-task-list', 'update-task-list', 'delete-task-list', 'list-stores', 'create-store', 'update-store', 'delete-store']
    .map((op) => [op, 'task lists and stores: names a person gave them, no folder or file']),
].map(([op, why]) => [`drive/${op}`, why]));

describe('every operation, aimed at a restricted folder', () => {
  it('is in exactly one list', () => {
    const all = Object.keys(driveOperations).sort();
    const listed = [...Object.keys(PROBES), ...Object.keys(NOT_PROBED)];
    expect(listed.filter((op, i) => listed.indexOf(op) !== i), 'listed twice').toEqual([]);
    expect([...listed].sort()).toEqual(all);
  });

  it('gives a member and an editor without "Can see" nothing of it, and changes nothing in it', async () => {
    const owner = await as(ada);
    const file = await owner.invoke<{ file: { current_version_id: string } }>('drive/get-file', { fileId: bankFile.id });
    const comments = await owner.invoke<{ entries: { id: string }[] }>('drive/list-comments', { fileId: bankFile.id });
    const t: Targets = { bank: bank.id, year: year.id, file: bankFile.id, version: file.file.current_version_id, comment: comments.entries[0]!.id, home: home.id, homeFile: homeFile.id, d: derived,
      token: await removalTokenOf(derived.person), link: await linkOf(homeFile.id, bankFile.id),
      list: (await owner.invoke<{ id: string }>('drive/create-task-list', { name: 'Groceries', kind: 'shopping' })).id,
      store: (await owner.invoke<{ id: string }>('drive/create-store', { name: 'Corner shop', types: ['groceries'] })).id };
    const hiddenState = () => JSON.stringify([
      db().prepare("SELECT * FROM drive_folders WHERE path = 'Bank' OR path LIKE 'Bank/%' OR path LIKE 'Archive/Vault%' ORDER BY id").all(),
      db().prepare("SELECT f.* FROM drive_files f JOIN drive_folders d ON d.id = f.folder_id WHERE d.path = 'Bank' OR d.path LIKE 'Bank/%' OR d.path LIKE 'Archive/Vault%' ORDER BY f.id").all(),
      db().prepare('SELECT * FROM drive_file_details ORDER BY file_id').all(),
      db().prepare('SELECT * FROM drive_file_comments ORDER BY id').all(),
      db().prepare('SELECT * FROM drive_folder_shares ORDER BY folder_id, principal, permission').all(),
      db().prepare('SELECT id, file_id, keep FROM drive_file_versions ORDER BY id').all(),
      db().prepare("SELECT c.* FROM graph_claims c JOIN drive_files f ON f.id = c.file_id JOIN drive_folders d ON d.id = f.folder_id WHERE d.path LIKE 'Bank/%' ORDER BY c.id").all(),
      db().prepare('SELECT * FROM graph_address_aliases ORDER BY id').all(), db().prepare('SELECT * FROM graph_address_labels ORDER BY id').all(),
      db().prepare('SELECT * FROM graph_entities WHERE id = ?').all(derived.person),
      db().prepare('SELECT * FROM graph_removals').all(), db().prepare('SELECT * FROM drive_contacts WHERE id = ?').all(derived.person),
    ]);
    // Many restricted folders: a query that binds something for each one is over the 100 parameters a
    // Durable Object takes, and the adapter here refuses it in the same way.
    const many = await owner.invoke<Folder>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Many' });
    for (let i = 0; i < 40; i++) await owner.invoke('drive/create-folder', { parentId: many.id, name: `Kassaskrin ${i}` });
    db().prepare('UPDATE drive_folders SET restricted = 1 WHERE parent_id = ?').run(many.id);
    secrets.push('Kassaskrin');
    const before = hiddenState();
    const failures: string[] = [];
    for (const [op, inputs] of Object.entries(PROBES) as [Op, (t: Targets) => object[]][]) {
      for (const input of inputs(t)) {
        for (const [who, name] of [[bjorn, 'member'], [erik, 'editor']] as const) {
          const where = `${op} ${JSON.stringify(input)} as ${name}`;
          let text: string;
          try {
            text = JSON.stringify(await (await as(who)).invoke(op, input));
          } catch (error) {
            const e = error as { name?: string; code?: string; message?: string };
            if (e.name === 'ZodError') { failures.push(`${where}: the probe's input is not valid: ${e.message}`); continue; }
            if (e.code === 'not_found') continue;
            // A refusal has a code. Anything else is a crash, and proves nothing about what is hidden.
            if (!e.code) { failures.push(`${where}: failed: ${e.message}`); continue; }
            text = JSON.stringify({ message: e.message, ...(error as object) });
          }
          for (const secret of secrets) if (text.includes(secret)) failures.push(`${where}: gave away ${secret}`);
          if (hiddenState() !== before) { failures.push(`${where}: changed what is in Bank`); break; }
        }
      }
    }
    expect(failures).toEqual([]);

    // It was who asked, not what was asked: the same inputs do these for the owner. A merge is last, as
    // it cannot be undone.
    const { undoId } = await owner.invoke<{ undoId: string }>('drive/remove-graph-entity', PROBES['drive/remove-graph-entity']!(t)[0]!);
    await owner.invoke('drive/remove-graph-entity', { entityId: derived.person, expected: undoId, undo: true });
    await owner.invoke('drive/remove-graph-entity', PROBES['drive/remove-graph-entity']!(t)[1]!);
    for (const input of PROBES['drive/manage-address-aliases']!(t)) await owner.invoke('drive/manage-address-aliases', input);
    expect(await owner.invoke('drive/merge-graph-entities', PROBES['drive/merge-graph-entities']!(t)[0]!)).toMatchObject({ merged: 1 });
  });

  /**
   * The storage operations above stop at "not connected" for anyone, so their probes say
   * little. Here there is a storage, a send waiting and a change made under Bank, so each
   * gets past everything but the check: a member and an editor without "Can see" must be
   * refused by the check itself, as for any folder they may not write in.
   */
  it('with a storage connected and something waiting, refuses at the check itself', async () => {
    const owner = await as(ada);
    const denied = async (who: Who, op: Op, input: object) => {
      const text = await refused((await as(who)).invoke(op, input));
      expect(text, `${op} ${JSON.stringify(input)}`).toMatch(/permission denied: drive:(write|read)/);
    };
    const shown = db().prepare('SELECT v.blob_ref FROM drive_files f JOIN drive_file_versions v ON v.id = f.current_version_id WHERE f.id = ?').get(bankFile.id) as { blob_ref: string };
    db().prepare('INSERT INTO drive_source_pending (file_id, attachment_id) VALUES (?, ?)').run(bankFile.id, shown.blob_ref);

    // A bucket: its sends, and the changes asked of it.
    await owner.invoke('drive/record-source', { provider: 'canopy.s3', connectionId: 'probe-s3', account: 'probe', folder: '', canUpload: true });
    // In a connected space a new folder is asked of the storage, and waits there as a change.
    await owner.invoke('drive/create-folder', { parentId: year.id, name: 'Probe' });
    const { changes } = await owner.invoke<{ changes: { id: string; name: string }[] }>('drive/source-changes', {});
    const change = changes.find((c) => c.name === 'Probe');
    expect(change, JSON.stringify(changes)).toBeDefined();
    for (const who of [bjorn, erik]) {
      await denied(who, 'drive/send-s3-file', { fileId: bankFile.id });
      await denied(who, 'drive/retry-source-send', { fileId: bankFile.id });
      await denied(who, 'drive/request-s3-change', { folderId: year.id, request: { op: 'mkdir', path: 'Bank/Statements2026/Other' } });
      await denied(who, 'drive/open-from-source', { entityId: bankFile.id });
      await denied(who, 'drive/start-direct-upload', { folderId: year.id, name: 'Probe.mp4', size: 1, contentType: 'video/mp4' });
      await denied(who, 'drive/answer-source-change', { changeId: change!.id, answer: 'dismiss' });
    }

    // A storage that files documents: its own send, and its retry.
    await owner.invoke('drive/clear-source', {});
    await owner.invoke('drive/record-source', { provider: 'canopy.a3doc', connectionId: 'probe-a3doc', account: 'probe', folder: '', canUpload: true });
    for (const who of [bjorn, erik]) {
      await denied(who, 'drive/send-source-file', { fileId: bankFile.id });
      await denied(who, 'drive/send-source-file', { fileId: homeFile.id, alsoIn: [year.id] });
      await denied(who, 'drive/retry-source-send', { fileId: bankFile.id });
    }
  });
});

/**
 * The same probes, by an owner, at an encrypted file: nothing gives out what is in one. Each probe gets
 * a file of its own whose text IS in the index, as an older locked note's is, so an operation that reads
 * contents shows it unless it asks `isSealed` first. A new operation is probed as soon as it is in the
 * list above, and the plain file at the end shows which of them do read contents.
 */
describe('every operation, aimed at an encrypted file', () => {
  let made = 0;
  /** The operations that gave out what the file says. */
  async function telling(name: string, mime: string): Promise<string[]> {
    const owner = await as(ada);
    const comments = await owner.invoke<{ entries: { id: string }[] }>('drive/list-comments', { fileId: bankFile.id });
    const list = (await owner.invoke<{ id: string }>('drive/create-task-list', { name: `List ${++made}`, kind: 'shopping' })).id;
    const store = (await owner.invoke<{ id: string }>('drive/create-store', { name: `Store ${made}`, types: ['groceries'] })).id;
    const told = new Set<string>();
    for (const [op, inputs] of Object.entries(PROBES) as [Op, (t: Targets) => object[]][]) {
      for (let i = 0, count = 1; i < count; i++) {
        const secret = `sealedword${++made}`;
        const folder = await owner.invoke<Folder>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: `Probe ${made}` });
        const file = await write(folder.id, 'plain.txt', `ledger ${secret}`);
        await host.runDueJobs(tenant, scope); // which puts the text in the index
        db().prepare('UPDATE drive_files SET name = ? WHERE id = ?').run(name, file.id);
        db().prepare('UPDATE drive_file_versions SET mime = ? WHERE file_id = ?').run(mime, file.id);
        const { version } = db().prepare('SELECT current_version_id AS version FROM drive_files WHERE id = ?').get(file.id) as { version: string };
        const probes = inputs({ bank: folder.id, year: folder.id, file: file.id, version, comment: comments.entries[0]!.id, home: home.id, homeFile: homeFile.id, d: derived, token: 'probe', link: {}, list, store });
        count = probes.length;
        let answer: string;
        try {
          // Where a probe looks for a word in Bank's file, look for the one in this file.
          answer = JSON.stringify(await owner.invoke(op, JSON.parse(JSON.stringify(probes[i]).replaceAll('cobaltsecret', secret)))) ?? '';
        } catch (error) {
          answer = JSON.stringify({ message: (error as Error).message, ...(error as object) });
        }
        if (answer.includes(secret)) told.add(op);
      }
    }
    return [...told].sort();
  }

  beforeAll(async () => { await (await as(ada)).invoke('drive/clear-source', {}); });

  it.each([
    ['Diary.locked', 'text/plain'],
    ['Report.pdf.age', 'application/octet-stream'],
    ['Report.pdf', 'application/vnd.age'],
    ['Diary', 'application/vnd.canopy.locked+json'],
  ])('%s, stored as %s, tells nothing', async (name, mime) => {
    expect(await telling(name, mime)).toEqual([]);
  }, 60_000);

  it('would have told, had the file not been encrypted', async () => {
    // An operation that joins these reads contents: it must leave encrypted files out, as the tests above check.
    expect(await telling('Report.txt', 'text/plain')).toEqual(['drive/file-text-excerpt', 'drive/search']);
  }, 60_000);
});
