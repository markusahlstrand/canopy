/**
 * What is read out of a file in a folder only the space's owners see (#514), to four readers:
 * a member and an editor never given "Can see", a member given it, and an owner.
 *
 * `restricted.test.ts` aims every operation at the hidden folder and looks for a leak. This says
 * what each reader does get: a fact a visible file also gives stays, and nothing about the rest
 * shows, not by a count, a gap in a page, a name or a refusal.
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
import { ROLES } from '../src/provision.js';
import type { GraphClaim, GraphEntity, MemoryMatch, TaskActivity, TaskLink } from '../spec/model.js';

let dir: string;
let host: SqliteScopeHost;
const staff = platformActorId.parse(ulid());
const tenant = tenantId.parse(ulid());
const scope = scopeId.parse(ulid());
const who = { owner: principalId.parse(ulid()), member: principalId.parse(ulid()), editor: principalId.parse(ulid()), sees: principalId.parse(ulid()) };
type Reader = keyof typeof who;
const without = ['member', 'editor'] as const, withSight = ['owner', 'sees'] as const;

const call = async <T>(reader: Reader, op: string, input: object = {}) =>
  (await host.getScope(who[reader], tenant, scope)).invoke<T>(op as 'drive/get-file', input);
const db = () => (host as unknown as { scopeDbFor(t: string, s: string): DatabaseSync }).scopeDbFor(tenant, scope);
const said = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { return (error as Error).message; }
  throw new Error('expected a refusal');
};
interface File { id: string; name: string; versionId: string }
let open: string, bank: string;
let letter: File, statement: File;

const later = () => new Promise((done) => setTimeout(done, 3));
async function write(folderId: string, name: string, text: string): Promise<File> {
  const file = await call<{ id: string }>('owner', 'drive/ensure-file', { folderId, name });
  const { id: blobRef } = await (await host.attachments(who.owner, tenant, scope)).upload({
    entity: { entityType: 'file', entityId: file.id }, filename: name, contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode(text),
  });
  await call('owner', 'drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef } });
  await host.runDueJobs(tenant, scope);
  const got = await call<{ file: { current_version_id: string } }>('owner', 'drive/get-file', { fileId: file.id });
  return { id: file.id, name, versionId: got.file.current_version_id };
}
/** Each reading in an instant of its own, as they are: two documents are not read at once. */
async function read(file: File, entities: [ref: string, type: string, name: string][], claims: [subject: string, predicate: string, object: string | { ref: string }, quote?: string][]) {
  await later();
  await call('owner', 'drive/record-graph-suggestions', {
    fileId: file.id, versionId: file.versionId, extractedBy: 'test-model', entities: entities.map(([ref, type, name]) => ({ ref, type, name })),
    claims: claims.map(([subject, predicate, object, quote]) => ({ subject, predicate, object: typeof object === 'string' ? { value: object } : object, ...(quote ? { quote } : {}) })),
  });
  await later();
}
const accept = async (file: File, predicate?: string) => {
  const { claims } = await call<{ claims: GraphClaim[] }>('owner', 'drive/file-graph', { fileId: file.id });
  const chosen = claims.filter((c) => c.status === 'suggested' && (!predicate || c.predicate === predicate));
  await call('owner', 'drive/decide-graph-claims', { fileId: file.id, claimIds: chosen.map((c) => c.id), expected: chosen.map((c) => c.reviewToken), decision: 'accept' });
};
const entityId = (name: string) => (db().prepare('SELECT id FROM graph_entities WHERE name = ? ORDER BY created_at').get(name) as { id: string }).id;
const profile = (reader: Reader, id: string) => call<{ entity: GraphEntity; claims: GraphClaim[]; connections: { entity: GraphEntity }[] }>(reader, 'drive/graph-entity', { entityId: id, profile: true });
const find = async (reader: Reader, query: string) => (await call<{ matches: MemoryMatch[] }>(reader, 'drive/find-in-memory', { query })).matches;
const listed = async (reader: Reader, input: object = {}) =>
  call<{ entities: { entity: GraphEntity; documents: number }[]; nextCursor?: string }>(reader, 'drive/graph-entities', input);

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'canopy-drive-derived-'));
  host = new SqliteScopeHost({ dir, attachmentExtractors: defaultAttachmentExtractors() });
  host.registerModule(driveModule);
  await host.admin.createTenant(staff, { id: tenant, slug: 'derived', name: 'Derived' });
  await host.admin.grantEntitlement(staff, tenant, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: tenant, scopeId: scope, vertical: 'drive' });
  await host.provisionBlobStore(staff, { tenantId: tenant, vertical: 'drive', binding: 'BLOBS' });
  await host.admin.activateScope(staff, tenant, scope);
  for (const role of ROLES) await host.admin.defineRole(staff, tenant, role);
  for (const [reader, roleKey] of [['owner', 'owner'], ['member', 'member'], ['editor', 'editor'], ['sees', 'member']] as const) {
    await host.admin.assignRole(staff, { principalId: who[reader], roleKey, node: { tenantId: tenant, scopeId: scope } });
  }
  open = (await call<{ id: string }>('owner', 'drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Open' })).id;
  bank = (await call<{ id: string }>('owner', 'drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Bank' })).id;
  db().prepare('UPDATE drive_folders SET restricted = 1 WHERE id = ?').run(bank);
  await call('owner', 'drive/share-folder', { folderId: bank, principal: who.sees, permission: 'drive:read-restricted' });

  // The letter and the statement both name Common AB and its phone; the rest each says alone.
  letter = await write(open, 'letter.txt', 'Common AB, +46 8 123 456 00');
  statement = await write(bank, 'statement.txt', 'Common AB, +46 8 123 456 00. Zerafina Quill.');
  await read(letter, [['c', 'Organization', 'Common AB'], ['v', 'Person', 'Vera Visible']], [
    ['document', 'provider', { ref: 'c' }], ['c', 'telephone', '+46 8 123 456 00'], ['v', 'email', 'vera@open.example'], ['v', 'worksFor', { ref: 'c' }]]);
  await read(statement, [['c', 'Organization', 'Common AB'], ['z', 'Person', 'Zerafina Quill']], [
    ['document', 'provider', { ref: 'c' }], ['c', 'telephone', '+46 8 123 456 00', 'hidden wording'], ['c', 'address', 'Hemliga gatan 5, Lund'],
    ['z', 'email', 'zera@hidden.example'], ['z', 'worksFor', { ref: 'c' }]]);
  await accept(letter);
  await accept(statement);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('Memory', () => {
  it('keeps a fact a readable file gives, and says nothing of the hidden one', async () => {
    const id = entityId('Common AB');
    for (const reader of without) {
      const seen = await profile(reader, id);
      expect(seen.entity.name).toBe('Common AB');
      expect(new Set(seen.claims.map((c) => c.fileId))).toEqual(new Set([letter.id]));
      expect(seen.claims.map((c) => c.predicate)).toContain('telephone');
      expect(seen.connections.map((c) => c.entity.name)).toEqual(['Vera Visible']);
      expect(JSON.stringify(seen)).not.toMatch(/Hemliga|Zerafina|hidden|statement/);
      const [match] = await find(reader, 'Common AB');
      expect(match).toMatchObject({ id, name: 'Common AB' });
      expect(JSON.stringify(match)).toContain(letter.id);
      expect(JSON.stringify(match)).not.toMatch(/Hemliga|Zerafina|hidden|statement/);
      expect(JSON.stringify(match)).not.toContain(statement.id);
    }
    for (const reader of withSight) {
      const seen = await profile(reader, id);
      expect(new Set(seen.claims.map((c) => c.fileId))).toEqual(new Set([letter.id, statement.id]));
      expect(seen.connections.map((c) => c.entity.name).sort()).toEqual(['Vera Visible', 'Zerafina Quill']);
      expect(JSON.stringify(await find(reader, 'Common AB'))).toContain('Hemliga gatan 5');
    }
  });

  it('counts readable documents only, and lists nobody known from hidden ones alone', async () => {
    for (const reader of without) {
      const { entities } = await listed(reader);
      expect(entities.map((e) => [e.entity.name, e.documents])).toEqual([['Common AB', 1], ['Vera Visible', 1]]);
      const decided = JSON.stringify([await listed(reader, { facts: 'entity' }), await listed(reader, { facts: 'document' })]);
      expect(decided).toContain(letter.id);
      expect(decided).not.toMatch(/Hemliga|Zerafina|hidden|statement/);
      expect(await find(reader, 'Zerafina')).toEqual([]);
      expect(await find(reader, 'zera@hidden.example')).toEqual([]);
      expect(await said(profile(reader, entityId('Zerafina Quill')))).toMatch(/^entity not found/);
    }
    for (const reader of withSight) {
      expect((await listed(reader)).entities.map((e) => [e.entity.name, e.documents])).toEqual([['Common AB', 2], ['Vera Visible', 1], ['Zerafina Quill', 1]]);
      expect((await find(reader, 'Zerafina')).map((m) => m.name)).toEqual(['Zerafina Quill']);
    }
  });

  it('fills pages with what can be read: hidden rows take no place', async () => {
    // More hidden suggestions and facts than one read of the space goes through.
    const insert = db().prepare(`INSERT INTO graph_claims (id, subject_type, subject_id, predicate, object_kind, object_value, file_id, version_id, extracted_by, ingest_time, status)
      VALUES (?, 'entity', ?, ?, 'text', ?, ?, ?, 'test-model', ?, ?)`);
    const zera = entityId('Zerafina Quill'), common = entityId('Common AB'), ids: string[] = [];
    const add = (subject: string, predicate: string, value: string, status: string) => {
      const id = ulid(); ids.push(id); insert.run(id, subject, predicate, value, statement.id, statement.versionId, '2030-01-01T00:00:00.000Z', status);
    };
    db().exec('BEGIN');
    for (let i = 0; i < 1100; i++) add(zera, 'email', `crowd${i}@hidden.example`, 'suggested');
    for (let i = 0; i < 1100; i++) add(common, 'address', `Hemliga gatan ${i}`, 'accepted');
    db().exec('COMMIT');
    const late = await write(open, 'late.txt', 'Vera Visible');
    await read(late, [['v', 'Person', 'Vera Visible']], [['v', 'telephone', '+46 8 999 888 77']]);
    try {
      for (const reader of without) {
        const { claims } = await call<{ claims: GraphClaim[] }>(reader, 'drive/graph-suggestions', { limit: 1 });
        expect(claims.map((c) => c.fileId), reader).toEqual([late.id]);
        const facts = JSON.stringify(await listed(reader, { facts: 'entity', limit: 5 }));
        expect(facts, reader).toContain('Common AB');
        expect(facts).not.toMatch(/Hemliga|scanLimited":true|nextFacts/);
        // The walk to connections goes past them too.
        expect((await profile(reader, common)).connections.map((c) => c.entity.name)).toEqual(['Vera Visible']);
      }
      for (const reader of withSight) {
        const { claims } = await call<{ claims: GraphClaim[] }>(reader, 'drive/graph-suggestions', { limit: 1 });
        expect(claims.map((c) => c.fileId), reader).toEqual([statement.id]);
      }
    } finally {
      db().prepare('DELETE FROM graph_claims WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids));
      await call('owner', 'drive/trash-file', { fileId: late.id });
    }
  });

  it('does not end a list early because of who is known only from hidden files', async () => {
    // One call reads 5000 rows; these come before every name a member may read.
    const people = db().prepare("INSERT INTO graph_entities (id, type, name, name_key, status, created_at, created_by) VALUES (?, 'Organization', ?, ?, 'accepted', '2030-01-01T00:00:00.000Z', 'x')");
    const facts = db().prepare(`INSERT INTO graph_claims (id, subject_type, subject_id, predicate, object_kind, object_value, file_id, version_id, extracted_by, ingest_time, status)
      VALUES (?, 'entity', ?, 'email', 'email', ?, ?, ?, 'test-model', '2030-01-01T00:00:00.000Z', 'accepted')`);
    db().exec('BEGIN');
    for (let i = 0; i < 5100; i++) { const id = `crowd-${i}`; people.run(id, `Aaa ${i}`, `aaa ${i}`); facts.run(id, id, `a${i}@hidden.example`, statement.id, statement.versionId); }
    db().exec('COMMIT');
    try {
      for (const reader of without) {
        const page = await listed(reader);
        expect(page.entities.map((e) => e.entity.name)).toEqual(['Common AB', 'Vera Visible']);
        expect(page).toMatchObject({ truncated: false });
      }
      expect(await listed('sees')).toMatchObject({ truncated: true });
    } finally {
      db().exec("DELETE FROM graph_claims WHERE id LIKE 'crowd-%'; DELETE FROM graph_entities WHERE id LIKE 'crowd-%'");
    }
  });

  it('does not let a hidden value move a suggestion in the queue', async () => {
    // The space knows two people; a hidden address differing from Olle's would put his suggestion first.
    const note = await write(open, 'note.txt', 'Olle Open and Pia Open'), secret = await write(bank, 'secret.txt', 'Olle Open');
    await read(note, [['o', 'Person', 'Olle Open'], ['p', 'Person', 'Pia Open']], [['o', 'address', 'Storgatan 1, Lund'], ['p', 'vatID', 'ESB58818501']]);
    await read(secret, [['o', 'Person', 'Olle Open']], [['o', 'address', 'Hemliga gatan 9, Lund']]);
    await accept(secret);
    const order = async (reader: Reader) => (await call<{ claims: GraphClaim[] }>(reader, 'drive/graph-suggestions', {})).claims.map((c) => c.predicate);
    for (const reader of without) expect(await order(reader), reader).toEqual(['vatID', 'address']);
    for (const reader of withSight) expect(await order(reader), reader).toEqual(['address', 'vatID']);
    for (const file of [note, secret]) await call('owner', 'drive/trash-file', { fileId: file.id });
  });
});

describe('what an entity is called', () => {
  let hiddenFirst: string, visibleFirst: string, spelled: string;
  beforeAll(async () => {
    const same = 'office@treasury.example';
    // The hidden file names it first, and the visible one calls it something else.
    const secret = await write(bank, 'treasury.txt', 'Zephyr Treasury Holdings'), bill = await write(open, 'bill.txt', 'An invoice from Zephyr');
    await read(secret, [['a', 'Organization', 'Zephyr Treasury Holdings']], [['document', 'provider', { ref: 'a' }], ['a', 'email', same]]);
    await read(bill, [['a', 'Organization', 'Zephyr']], [['document', 'provider', { ref: 'a' }], ['a', 'email', same]]);
    hiddenFirst = entityId('Zephyr Treasury Holdings');
    // The visible file names it first, in words that are not its text as extracted.
    const scan = await write(open, 'scan.txt', 'unreadable scan'), copy = await write(bank, 'copy.txt', 'Birch');
    await read(scan, [['a', 'Organization', 'Birch and Sons']], [['document', 'provider', { ref: 'a' }]]);
    await read(copy, [['a', 'Organization', 'Birch and Sons']], [['document', 'provider', { ref: 'a' }]]);
    visibleFirst = entityId('Birch and Sons');
    // The hidden file names it first, and the visible one has the name in its text.
    const deed = await write(bank, 'deed.txt', 'ALDER WORKS'), offer = await write(open, 'offer.txt', 'An offer from Alder Works of Lund');
    await read(deed, [['a', 'Organization', 'ALDER WORKS']], [['document', 'provider', { ref: 'a' }]]);
    await read(offer, [['a', 'Organization', 'Alder Works']], [['document', 'provider', { ref: 'a' }]]);
    spelled = entityId('ALDER WORKS');
  });

  it('is what a readable document calls it, else nothing: never the hidden one\'s words', async () => {
    for (const reader of without) {
      expect((await profile(reader, hiddenFirst)).entity.name, reader).toBe('Unnamed organization');
      expect((await profile(reader, visibleFirst)).entity.name, reader).toBe('Birch and Sons');
      expect((await profile(reader, spelled)).entity.name, reader).toBe('Alder Works');
      // Not found by a name they cannot read, nor told that there is one.
      expect(await find(reader, 'Treasury')).toEqual([]);
      expect((await find(reader, 'Alder')).map((m) => m.name)).toEqual(['Alder Works']);
      const names = (await listed(reader)).entities.map((e) => e.entity.name);
      // Last, not where its real name sorts.
      expect(names.at(-1)).toBe('Unnamed organization');
      expect(JSON.stringify(names)).not.toMatch(/Treasury|ALDER/);
      expect(JSON.stringify((await call('member', 'drive/graph-suggestions', {})))).not.toMatch(/Treasury|ALDER/);
    }
    for (const reader of withSight) {
      expect((await profile(reader, hiddenFirst)).entity.name).toBe('Zephyr Treasury Holdings');
      expect((await profile(reader, spelled)).entity.name).toBe('ALDER WORKS');
      expect((await find(reader, 'Treasury')).map((m) => m.id)).toEqual([hiddenFirst]);
    }
  });

  it('is not in what is said about someone else', async () => {
    const same = 'office@treasury.example';
    const job = await write(open, 'job.txt', 'Nils Open, Zephyr');
    await read(job, [['n', 'Person', 'Nils Open'], ['a', 'Organization', 'Zephyr']], [['a', 'email', same], ['a', 'se:orgnr', '556012-5790'], ['n', 'worksFor', { ref: 'a' }]]);
    // Rival is known by name, so a letter giving it Zephyr's number asks whose number that is.
    const rival = await write(open, 'rival.txt', 'Rival'), claim = await write(open, 'claim.txt', 'Rival');
    await read(rival, [['r', 'Organization', 'Rival']], [['r', 'email', 'r@rival.example']]);
    const nils = entityId('Nils Open');
    for (const reader of without) {
      const { claims } = await call<{ claims: GraphClaim[] }>(reader, 'drive/graph-suggestions', { limit: 100 });
      expect(claims.find((c) => c.predicate === 'worksFor' && c.fileId === job.id)?.object).toMatchObject({ entity: { id: hiddenFirst, name: 'Unnamed organization' } });
      expect(JSON.stringify(await find(reader, 'Nils'))).toContain('Unnamed organization');
      expect(JSON.stringify(await find(reader, 'Nils'))).not.toContain('Treasury');
    }
    await accept(job);
    await read(claim, [['r', 'Organization', 'Rival']], [['r', 'se:orgnr', '556012-5790']]);
    const asked = async (reader: Reader) => (await call<{ claims: GraphClaim[] }>(reader, 'drive/file-graph', { fileId: claim.id })).claims.find((c) => c.predicate === 'se:orgnr')?.identifier?.holders;
    for (const reader of without) {
      expect(await asked(reader)).toMatchObject([{ id: hiddenFirst, name: 'Unnamed organization' }]);
      expect((await profile(reader, nils)).connections.map((c) => c.entity.name)).toContain('Unnamed organization');
      expect(JSON.stringify(await profile(reader, nils))).not.toContain('Treasury');
    }
    expect(await asked('owner')).toMatchObject([{ id: hiddenFirst, name: 'Zephyr Treasury Holdings' }]);
    expect(await said(call('editor', 'drive/create-contact', { name: 'X', entityId: hiddenFirst }))).toMatch(/^“Unnamed organization” is a/);
  });

  it('is not guessed when a hidden and a readable document were read in the same instant', async () => {
    const at = (db().prepare('SELECT created_at AS at FROM graph_entities WHERE id = ?').get(hiddenFirst) as { at: string }).at;
    const bill = db().prepare("SELECT c.id, c.ingest_time AS at FROM graph_claims c JOIN drive_files f ON f.id = c.file_id WHERE f.name = 'bill.txt'").all() as { id: string; at: string }[];
    const set = db().prepare('UPDATE graph_claims SET ingest_time = ? WHERE id = ?');
    for (const c of bill) set.run(at, c.id);
    try { expect((await profile('member', hiddenFirst)).entity.name).toBe('Unnamed organization'); } finally { for (const c of bill) set.run(c.at, c.id); }
  });

  it('is not in a cursor, and a list paged one by one is the whole list', async () => {
    for (const reader of ['member', 'editor', 'sees', 'owner'] as const) {
      const all = (await listed(reader)).entities.map((e) => e.entity.id), paged: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await listed(reader, { limit: 1, ...(cursor ? { cursor } : {}) });
        paged.push(...page.entities.map((e) => e.entity.id));
        cursor = page.nextCursor;
        if (reader === 'member' || reader === 'editor') expect(cursor ?? '').not.toMatch(/treasury/i);
      } while (cursor);
      expect(paged.sort(), reader).toEqual(all.sort());
    }
  });

  it('cannot be found by asking for the list from a name on, or from an entity', async () => {
    const from = async (reader: Reader, key: string, id = '') => (await listed(reader, { cursor: JSON.stringify(['Organization', key, id, 0]) })).entities.map((e) => e.entity.id);
    const hidden = db().prepare("SELECT name_key FROM graph_entities WHERE id = ?").get(hiddenFirst) as { name_key: string };
    for (const reader of without) {
      const all = await from(reader, '');
      expect(all).toContain(hiddenFirst);
      // Just before its name, just after it, and far from it: the same answer.
      for (const key of ['a', hidden.name_key.slice(0, -1), `${hidden.name_key}a`, 'zzzz']) expect(await from(reader, key), key).toEqual(all);
      // A cursor from when nothing was hidden from them names its place by name: the type starts over, and no one is skipped.
      expect(await from(reader, hidden.name_key, 'zzzz')).toEqual(all);
      // Each page is still in order of the names they may read, with the unnamed last.
      const names = (await listed(reader)).entities.filter((e) => e.entity.type === 'Organization').map((e) => e.entity.name);
      const named = names.filter((name) => !name.startsWith('Unnamed'));
      expect(named.length).toBeGreaterThan(1);
      expect(names.slice(0, named.length)).toEqual([...named].sort((x, y) => x.localeCompare(y)));
      // An entity known only from hidden files answers as an id nobody has.
      const nobody = entityId('Zerafina Quill');
      expect(await from(reader, '', nobody)).toEqual(await from(reader, '', nobody.slice(0, -1) + (nobody.endsWith('0') ? '1' : '0')));
    }
  });

  it('a list goes on from where it was when the entity it stopped at is renamed or gone', async () => {
    for (const reader of without) {
      const all = (await listed(reader)).entities.map((e) => e.entity.id);
      for (const change of ["UPDATE graph_entities SET name_key = 'zzzz' WHERE id = ?", `UPDATE graph_entities SET merged_into = '${all.at(-1)}' WHERE id = ?`]) {
        const first = await listed(reader, { limit: 1 });
        const at = first.entities[0]!.entity.id;
        const was = db().prepare('SELECT name_key, merged_into FROM graph_entities WHERE id = ?').get(at) as { name_key: string; merged_into: string | null };
        db().prepare(change).run(at);
        try {
          const rest = await listed(reader, { cursor: first.nextCursor });
          expect([at, ...rest.entities.map((e) => e.entity.id)].sort()).toEqual([...all].sort());
        } finally { db().prepare('UPDATE graph_entities SET name_key = ?, merged_into = ? WHERE id = ?').run(was.name_key, was.merged_into, at); }
      }
    }
  });

  it('is not in what a merge says, nor is what differs only in a hidden file', async () => {
    // Two companies whose numbers differ, one of the numbers read only from a hidden file.
    const a = await write(open, 'a.txt', 'Rowan Group'), b = await write(open, 'b.txt', 'Rowan Lund'), hidden = await write(bank, 'h.txt', 'Rowan Lund');
    await read(a, [['c', 'Organization', 'Rowan Group']], [['c', 'se:orgnr', '556677-8899']]);
    await read(b, [['c', 'Organization', 'Rowan Lund']], [['c', 'email', 'rowan@open.example']]);
    await read(hidden, [['c', 'Organization', 'Rowan Lund']], [['c', 'se:orgnr', '556036-0793']]);
    for (const file of [a, b, hidden]) await accept(file);
    const input = { entityId: entityId('Rowan Group'), mergeIds: [entityId('Rowan Lund')] };
    expect(await said(call('editor', 'drive/merge-graph-entities', input))).toBe('Only the space\'s owners can merge these.');
    expect(await said(call('owner', 'drive/merge-graph-entities', input))).toMatch(/556036-?0793/);

    // Of different kinds: the refusal names what the editor may read.
    const mixed = await said(call('editor', 'drive/merge-graph-entities', { entityId: hiddenFirst, mergeIds: [entityId('Vera Visible')] }));
    expect(mixed).toMatch(/Unnamed organization/);
    expect(mixed).not.toMatch(/Treasury/);
  });

  it('a merge counts the claims an editor may read, though the hidden ones move too', async () => {
    const x = await write(open, 'x.txt', 'Elm Trading'), y = await write(open, 'y.txt', 'Elm Trade'), z = await write(bank, 'z.txt', 'Elm Trade');
    await read(x, [['a', 'Organization', 'Elm Trading']], [['a', 'email', 'x@elm.example']]);
    await read(y, [['a', 'Organization', 'Elm Trade']], [['a', 'email', 'y@elm.example']]);
    await read(z, [['a', 'Organization', 'Elm Trade']], [['a', 'address', 'Dolda gatan 1'], ['a', 'url', 'https://dold.example']]);
    const keep = entityId('Elm Trading');
    const done = await call<{ moved: number }>('editor', 'drive/merge-graph-entities', { entityId: keep, mergeIds: [entityId('Elm Trade')] });
    // The email, and the document's mention of the company. The hidden file's three are not counted.
    expect(done).toMatchObject({ merged: 1, moved: 2 });
    expect(JSON.stringify(await profile('owner', keep))).toContain('Dolda gatan 1');
    expect(JSON.stringify(await profile('editor', keep))).not.toContain('Dolda');

    // Found by the name of one merged away, as the readable document spells it.
    await call('editor', 'drive/merge-graph-entities', { entityId: keep, mergeIds: [spelled] });
    expect(await find('editor', 'Alder')).toMatchObject([{ id: keep, name: 'Elm Trading', foundAs: 'Alder Works' }]);
    expect(await find('owner', 'Alder')).toMatchObject([{ id: keep, foundAs: 'ALDER WORKS' }]);
    // What a merge answers with is named for the reader too.
    const kept = await call<{ entity: GraphEntity }>('editor', 'drive/merge-graph-entities', { entityId: hiddenFirst, mergeIds: [entityId('Birch and Sons')] });
    expect(kept.entity).toMatchObject({ id: hiddenFirst, name: 'Birch and Sons' });
    // Listed where that name belongs: not last with the unnamed, nor where its own name stands.
    for (const reader of without) {
      const names = (await listed(reader, { limit: 500 })).entities.filter((e) => e.entity.type === 'Organization').map((e) => e.entity.name);
      const named = names.filter((name) => !name.startsWith('Unnamed '));
      expect(named, reader).toContain('Birch and Sons');
      expect(names.slice(0, named.length), reader).toEqual([...named].sort((x, y) => x.localeCompare(y)));
    }
  });
});

/** The name is kept when what gave it is gone, so what is left has to show whose name it is (#571's review). */
describe('a name whose source is gone', () => {
  const provider = (ref: string): [string, string, { ref: string }] => ['document', 'provider', { ref }];
  const seenAs = async (id: string) => Promise.all(without.map(async (reader) => (await profile(reader, id)).entity.name));

  /** A hidden file names a company, and a visible one, calling it something else, joins it by email. */
  async function joined(n: number) {
    const email = `join${n}@open.example`, name = `Tresor${n} Holdings`;
    const secret = await write(bank, `join-hidden-${n}.txt`, name), bill = await write(open, `join-open-${n}.txt`, `Bill ${n}`);
    await read(secret, [['a', 'Organization', name]], [['a', 'email', email]]);
    await read(bill, [['a', 'Organization', `Bill ${n} Ltd`]], [provider('a'), ['a', 'email', email]]);
    const id = entityId(name);
    expect(await seenAs(id)).toEqual(['Unnamed organization', 'Unnamed organization']);
    return { id, secret, name };
  }
  const stillKept = async ({ id, name }: { id: string; name: string }) => {
    expect(await seenAs(id)).toEqual(['Unnamed organization', 'Unnamed organization']);
    for (const reader of without) {
      expect(await find(reader, name)).toEqual([]);
      expect(JSON.stringify(await listed(reader, { limit: 500 }))).not.toContain(name);
    }
    expect((await profile('owner', id)).entity.name).toBe(name);
  };

  it('is still not told after the hidden file is read again without it', async () => {
    const at = await joined(1);
    await read(at.secret, [], []);
    await stillKept(at);
    // What it was made from is on record, and said to nobody.
    expect((await call<{ claims: GraphClaim[] }>('owner', 'drive/file-graph', { fileId: at.secret.id })).claims).toEqual([]);
    const told = JSON.stringify([await profile('owner', at.id), await listed('owner', { facts: 'document' })]);
    expect(told).not.toContain(at.secret.id);
    // One read again before that was kept has nothing left: still not told.
    db().prepare('DELETE FROM graph_claims WHERE file_id = ?').run(at.secret.id);
    await stillKept(at);
  });

  it('nor after what it said is rejected, or it is replaced or put in the trash', async () => {
    const rejected = await joined(2);
    const { claims } = await call<{ claims: GraphClaim[] }>('owner', 'drive/file-graph', { fileId: rejected.secret.id });
    await call('owner', 'drive/decide-graph-claims', { fileId: rejected.secret.id, claimIds: claims.map((c) => c.id), expected: claims.map((c) => c.reviewToken), decision: 'reject' });
    await stillKept(rejected);

    const replaced = await joined(3);
    const next = await write(bank, 'join-hidden-3.txt', 'nothing now');
    expect(next.id).toBe(replaced.secret.id);
    await read(next, [], []);
    await stillKept(replaced);

    const trashed = await joined(4);
    await call('owner', 'drive/trash-file', { fileId: trashed.secret.id });
    await stillKept(trashed);
  });

  it('is told as before when only visible files ever named it', async () => {
    // The names are not in the documents' text, so only where they are from can tell.
    const named = async (n: number) => {
      const file = await write(open, `named-${n}.txt`, 'a scan'), other = await write(open, `other-${n}.txt`, 'a scan');
      await read(file, [['a', 'Organization', `Linden${n} Office`]], [provider('a'), ['a', 'email', `n${n}@linden.example`]]);
      await read(other, [['a', 'Organization', `L${n}`]], [provider('a'), ['a', 'email', `n${n}@linden.example`]]);
      return { file, other, id: entityId(`Linden${n} Office`), name: `Linden${n} Office` };
    };
    const kept = async ({ id, name }: { id: string; name: string }) => {
      expect(await seenAs(id)).toEqual([name, name]);
      for (const reader of without) expect((await find(reader, name)).map((m) => m.name)).toEqual([name]);
    };
    const again = await named(1);
    await read(again.file, [['a', 'Organization', again.name]], [provider('a'), ['a', 'email', 'n1@linden.example']]);
    await kept(again);

    const rejected = await named(2);
    const { claims } = await call<{ claims: GraphClaim[] }>('owner', 'drive/file-graph', { fileId: rejected.file.id });
    await call('owner', 'drive/decide-graph-claims', { fileId: rejected.file.id, claimIds: claims.map((c) => c.id), expected: claims.map((c) => c.reviewToken), decision: 'reject' });
    await kept(rejected);

    const trashed = await named(3);
    await call('owner', 'drive/trash-file', { fileId: trashed.file.id });
    await kept(trashed);

    const newer = await named(4);
    const next = await write(open, 'named-4.txt', 'another scan');
    await read(next, [], []);
    await kept(newer);
  });

  it('is told when no file hidden now was there yet to give it', async () => {
    const early = await write(open, 'early.txt', 'a scan'), other = await write(open, 'early-other.txt', 'a scan');
    await read(early, [['a', 'Organization', 'Maple Office']], [provider('a'), ['a', 'email', 'm@maple.example']]);
    await read(other, [['a', 'Organization', 'M']], [provider('a'), ['a', 'email', 'm@maple.example']]);
    const id = entityId('Maple Office');
    // Read again without it, the file is still where the name is from.
    await read(early, [], []);
    expect(await seenAs(id)).toEqual(['Maple Office', 'Maple Office']);
    // Unless that was before this was kept: then nothing left says so.
    db().prepare('DELETE FROM graph_claims WHERE file_id = ?').run(early.id);
    expect(await seenAs(id)).toEqual(['Unnamed organization', 'Unnamed organization']);
    db().prepare("UPDATE graph_entities SET created_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(id);
    expect(await seenAs(id)).toEqual(['Maple Office', 'Maple Office']);
  });

  it('what is kept of it is not counted when two are merged', async () => {
    const file = await write(open, 'count.txt', 'a scan'), other = await write(open, 'count-other.txt', 'a scan'), third = await write(open, 'count-third.txt', 'a scan');
    const email: [string, string, string] = ['a', 'email', 'c@count.example'];
    await read(file, [['a', 'Organization', 'Count Office']], [provider('a'), email]);
    await read(other, [['a', 'Organization', 'C']], [provider('a'), email]);
    await read(third, [['a', 'Organization', 'Tally Office']], [provider('a')]);
    await read(file, [], []);
    const id = entityId('Count Office');
    const said = db().prepare("SELECT count(*) AS n FROM graph_claims WHERE (subject_id = ? OR object_entity_id = ?) AND file_id = ?");
    expect(said.get(id, id, file.id)).toEqual({ n: 1 });
    const { n } = said.get(id, id, other.id) as { n: number };
    const merged = await call<{ moved: number; superseded: number }>('owner', 'drive/merge-graph-entities', { entityId: entityId('Tally Office'), mergeIds: [id] });
    expect(merged).toMatchObject({ moved: n, superseded: 0 });
    // And it still tells whose name the merged one's is.
    for (const reader of without) expect((await find(reader, 'Count Office')).map((m) => m.id)).toEqual([entityId('Tally Office')]);
  });

  it('an entity nothing is said of any more goes, whatever named it', async () => {
    const file = await write(open, 'gone.txt', 'a scan');
    const entities: [string, string, string][] = [['a', 'Organization', 'Gone Office']];
    await read(file, entities, [provider('a')]);
    await read(file, entities, [provider('a')]);
    const id = entityId('Gone Office');
    await read(file, [], []);
    expect(db().prepare('SELECT 1 FROM graph_entities WHERE id = ?').get(id)).toBeUndefined();
  });
});

describe('contacts', () => {
  it('a card for someone only hidden files know is made as for a stranger', async () => {
    const zera = entityId('Zerafina Quill');
    const card = { emails: [{ address: 'zera@hidden.example' }] };
    const byEmail = await call<{ id: string }>('editor', 'drive/create-contact', { name: 'Some Body', ...card });
    const byName = await call<{ id: string }>('editor', 'drive/create-contact', { name: 'Zerafina Quill' });
    expect([byEmail.id, byName.id]).not.toContain(zera);
    for (const { id } of [byEmail, byName]) {
      expect(JSON.stringify(await call('editor', 'drive/get-contact', { contactId: id }))).not.toMatch(/Hemliga|statement/);
      await call('editor', 'drive/delete-contact', { contactId: id });
    }
    // An owner's card is tied to what their documents say, and so is an editor's to a visible person.
    expect((await call<{ id: string }>('owner', 'drive/create-contact', { name: 'Z Quill', ...card })).id).toBe(zera);
    expect((await call<{ id: string }>('editor', 'drive/create-contact', { name: 'Vera Visible' })).id).toBe(entityId('Vera Visible'));
  });
});

describe('tasks and projects', () => {
  it('a linked hidden document is one they cannot open: no name, no id, but the task and its title stay', async () => {
    const task = await call<{ id: string }>('owner', 'drive/create-task', { title: 'Call the bank' });
    for (const file of [letter, statement]) await call('owner', 'drive/link-task', { taskId: task.id, ref: file.id });
    await call('owner', 'drive/add-task-note', { taskId: task.id, body: 'See this', fileId: statement.id });
    type Work = { task: { title: string }; links: TaskLink[]; activity: TaskActivity[] };
    for (const reader of without) {
      const seen = await call<Work>(reader, 'drive/get-task', { taskId: task.id });
      expect(seen.task.title).toBe('Call the bank');
      expect(seen.links.map((l) => [l.readable, l.ref, l.title])).toEqual([[true, letter.id, 'letter.txt'], [false, '', '']]);
      expect(seen.activity.find((a) => a.kind === 'note')).toMatchObject({ body: 'See this', readable: false, title: '', ref: '' });
      for (const answer of [seen, await call(reader, 'drive/task-activity', {})]) {
        expect(JSON.stringify(answer)).not.toContain('statement');
        expect(JSON.stringify(answer)).not.toContain(statement.id);
      }
    }
    for (const reader of withSight) {
      const seen = await call<Work>(reader, 'drive/get-task', { taskId: task.id });
      expect(seen.links.map((l) => l.title)).toEqual(['letter.txt', 'statement.txt']);
    }
    // Someone who cannot link it learns nothing by trying.
    expect(await said(call('editor', 'drive/link-task', { taskId: task.id, ref: statement.id }))).toBe('permission denied: drive:read');
  });

  it('a project says where its folder is to those who may open it', async () => {
    const project = await call<{ id: string }>('owner', 'drive/create-project', { name: 'Garden' });
    db().prepare('UPDATE drive_projects SET folder_id = ? WHERE id = ?').run(bank, project.id);
    const folder = async (reader: Reader) => (await call<{ folderId: string | null }>(reader, 'drive/get-project', { projectId: project.id })).folderId;
    for (const reader of without) {
      expect(await folder(reader)).toBeNull();
      for (const op of ['drive/list-projects', 'drive/shopping']) {
        const answer = JSON.stringify(await call(reader, op));
        expect(answer).toContain('Garden');
        expect(answer, op).not.toContain(bank);
      }
    }
    for (const reader of withSight) expect(await folder(reader)).toBe(bank);
  });

  it('a project made by someone who may not see Projects/ goes without a folder', async () => {
    const projects = (db().prepare("SELECT id FROM drive_folders WHERE path = 'Projects'").get() as { id: string }).id;
    db().prepare('UPDATE drive_folders SET restricted = 1 WHERE id = ?').run(projects);
    try {
      const before = db().prepare('SELECT count(*) AS n FROM drive_folders').get();
      expect(await call('editor', 'drive/create-project', { name: 'Attic' })).toMatchObject({ name: 'Attic', folderId: null });
      expect(db().prepare('SELECT count(*) AS n FROM drive_folders').get()).toEqual(before);
      expect(((await call<{ folderId: string | null }>('owner', 'drive/create-project', { name: 'Cellar' })).folderId)).not.toBeNull();
    } finally { db().prepare('UPDATE drive_folders SET restricted = 0 WHERE id = ?').run(projects); }
  });
});

describe('flows', () => {
  it('only an owner is told which folders are restricted, and to whom they are open', async () => {
    expect(await call('owner', 'drive/restricted-folders')).toEqual({ folders: [{ id: bank, path: 'Bank', people: [who.sees] }] });
    for (const reader of ['member', 'editor', 'sees'] as const) expect(await said(call(reader, 'drive/restricted-folders'))).toBe('permission denied: drive:manage');
  });

  it('a copy does not say which hidden file it was made from', async () => {
    const copy = await write(open, 'made by a flow.txt', 'x');
    await call('owner', 'drive/record-file-origin', { fileId: copy.id, flowId: 'flow', sourceScope: scope, sourceFileId: statement.id, sourceVersionId: statement.versionId });
    for (const reader of without) expect(JSON.stringify(await call(reader, 'drive/file-details', { fileId: copy.id }))).not.toContain(statement.id);
    for (const reader of withSight) expect(JSON.stringify(await call(reader, 'drive/file-details', { fileId: copy.id }))).toContain(statement.id);
  });
});
