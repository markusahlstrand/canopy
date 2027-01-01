/**
 * Reviewing waiting Memory facts per person or company (`drive/entity-review`), and the one receipt
 * an accept or reject answers so a single undo takes the whole decision back. Every name is invented.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { driveManifest, driveModule, ROOT_FOLDER_ID } from '../src/index.js';
import { ROLES } from '../src/provision.js';
import type { GraphClaim } from '../spec/model.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

type Doc = { id: string; versionId: string };
type Fact = { name: string; predicate: string; value: string; type?: 'Organization' | 'Person'; confidence?: number };
type Review = { total: number; entities: { id: string; documents: number; claims: GraphClaim[] }[] };

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'entity-review-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir });
  host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  const owner = principalId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'review', name: 'Review' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  await host.provisionBlobStore(staff, { tenantId: t, vertical: 'drive', binding: 'BLOBS' });
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  await host.admin.assignRole(staff, { principalId: owner, roleKey: 'owner', node: { tenantId: t, scopeId: s } });
  const human = await host.getScope(owner, t, s);
  const bytes = await host.attachments(owner, t, s);
  const vault = await human.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Vault' });
  const db = () => (host as unknown as { scopeDbFor(t: string, s: string): DatabaseSync }).scopeDbFor(t, s);
  let n = 0;
  /** A document saying these facts, each about its own named subject. */
  const doc = async (facts: Fact[], folderId = ROOT_FOLDER_ID, date = `2024-0${(++n % 9) + 1}-01`): Promise<Doc> => {
    const name = `note-${n}.txt`;
    const file = await human.invoke<{ id: string }>('drive/ensure-file', { folderId, name });
    const a = await bytes.upload({ entity: { entityType: 'file', entityId: file.id }, filename: name, contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode(name) });
    const versionId = (await human.invoke<{ current_version_id: string }>('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: a.id } })).current_version_id;
    const names = [...new Set(facts.map((f) => f.name))];
    await human.invoke('drive/record-graph-suggestions', { fileId: file.id, versionId, extractedBy: 'test-model', validTime: date,
      entities: names.map((name, i) => ({ ref: `e${i}`, type: facts.find((f) => f.name === name)!.type ?? 'Organization', name })),
      claims: facts.map((f) => ({ subject: `e${names.indexOf(f.name)}`, predicate: f.predicate, object: { value: f.value }, quote: f.value, confidence: f.confidence ?? 0.9 })) });
    return { id: file.id, versionId };
  };
  const editorId = principalId.parse(ulid());
  await host.admin.assignRole(staff, { principalId: editorId, roleKey: 'editor', node: { tenantId: t, scopeId: s } });
  const editor = await host.getScope(editorId, t, s);
  const review = (input: { offset?: number; limit?: number } = {}, as = human) => as.invoke<Review>('drive/entity-review', input);
  const claimsOf = async (file: Doc, predicate: string) =>
    (await human.invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId: file.id })).claims.filter((c) => c.predicate === predicate);
  const status = (predicate: string) => (db().prepare(
    'SELECT status FROM graph_claims WHERE predicate = ? ORDER BY ingest_time, id').all(predicate) as { status: string }[]).map((r) => r.status);
  const entityStatus = (name: string) => (db().prepare('SELECT status FROM graph_entities WHERE name = ?').get(name) as { status: string }).status;
  const undo = (fileId: string, groupId: string) => human.invoke('drive/correct-graph-fact', { fileId, edit: { action: 'undo', groupId } });
  return { human, editor, vault, db, doc, review, claimsOf, status, entityStatus, undo };
}
const subjectName = (c: GraphClaim) => (c.subject.kind === 'entity' ? c.subject.entity.name : '');

describe('waiting facts by person or company', () => {
  it('gives every waiting fact of each one, not the first page of rows', async () => {
    const w = await world();
    const phones = Array.from({ length: 130 }, (_, i) => ({ name: 'Bright Tiles Ltd', predicate: 'telephone', value: `+34 600 000 ${String(i).padStart(3, '0')}` }));
    await w.doc([...phones, { name: 'Bright Tiles Ltd', predicate: 'url', value: 'https://brighttiles.example' }]);
    const { entities } = await w.review();
    expect(entities).toHaveLength(1);
    expect(entities[0]!.claims).toHaveLength(131);
    expect(entities[0]!.claims.every((c) => subjectName(c) === 'Bright Tiles Ltd' && c.status === 'suggested')).toBe(true);
  });

  it('puts the one with most documents and surest readings first, and pages by person or company', async () => {
    const w = await world();
    await w.doc([{ name: 'Bright Tiles Ltd', predicate: 'telephone', value: '+34 600 111 222', confidence: 0.99 }]);
    for (let i = 0; i < 3; i++) await w.doc([{ name: 'Quiet Oak Studio', predicate: 'url', value: 'https://quietoak.example', confidence: 0.7 }]);
    await w.doc([{ name: 'Lone Pine Farm', predicate: 'telephone', value: '+44 20 7946 0000', confidence: 0.6 }]);
    const all = await w.review();
    expect(all.total).toBe(3);
    expect(all.entities.map((e) => [subjectName(e.claims[0]!), e.documents])).toEqual([
      ['Quiet Oak Studio', 3], ['Bright Tiles Ltd', 1], ['Lone Pine Farm', 1]]);
    const second = await w.review({ offset: 1, limit: 1 });
    expect(second.total).toBe(3);
    expect(second.entities.map((e) => subjectName(e.claims[0]!))).toEqual(['Bright Tiles Ltd']);
  });

  it('neither shows nor counts what only a restricted folder says', async () => {
    const w = await world();
    w.db().prepare('UPDATE drive_folders SET restricted = 1 WHERE id = ?').run(w.vault.id);
    await w.doc([{ name: 'Bright Tiles Ltd', predicate: 'telephone', value: '+34 600 111 222' }]);
    await w.doc([{ name: 'Bright Tiles Ltd', predicate: 'iban', value: 'ES91 2100 0418 4502 0005 1332' },
      { name: 'Calm Harbour Inn', predicate: 'telephone', value: '+34 600 333 444' }], w.vault.id);
    expect((await w.review()).total).toBe(2);
    const { total, entities } = await w.review({}, w.editor);
    expect(total).toBe(1);
    expect(entities[0]!.documents).toBe(1);
    expect(entities[0]!.claims.map((c) => c.predicate)).toEqual(['telephone']);
  });
});

describe('one undo for a whole decision', () => {
  it('an accept across documents, and the value it replaced', async () => {
    const w = await world();
    const first = await w.doc([{ name: 'Bright Tiles Ltd', predicate: 'address', value: '12 Mill Lane, Lowtown' }]);
    const [old] = await w.claimsOf(first, 'address');
    await w.human.invoke('drive/decide-graph-claims', { fileId: first.id, claimIds: [old!.id], decision: 'accept' });
    const a = await w.doc([{ name: 'Bright Tiles Ltd', predicate: 'address', value: '4 Harbour Road, Hightown' }]);
    const b = await w.doc([{ name: 'Bright Tiles Ltd', predicate: 'address', value: '4 Harbour Road, Hightown' }]);
    const picked = [(await w.claimsOf(a, 'address'))[0]!, (await w.claimsOf(b, 'address'))[0]!];
    const r = await w.human.invoke<{ undoId?: string }>('drive/decide-graph-claims', { fileId: a.id, decision: 'accept', replaceCurrent: true,
      claimIds: picked.map((c) => c.id), sourceFiles: [a.id, b.id], expected: picked.map((c) => c.reviewToken!) });
    expect(w.status('address')).toEqual(['superseded', 'accepted', 'accepted']);
    expect(r.undoId).toBeTruthy();
    await w.undo(b.id, r.undoId!);
    expect(w.status('address')).toEqual(['accepted', 'suggested', 'suggested']);
  });

  it('a rejection', async () => {
    const w = await world();
    const a = await w.doc([{ name: 'Bright Tiles Ltd', predicate: 'telephone', value: '+34 600 111 222' }]);
    const [c] = await w.claimsOf(a, 'telephone');
    const r = await w.human.invoke<{ undoId?: string }>('drive/decide-graph-claims', { fileId: a.id, claimIds: [c!.id], decision: 'reject' });
    expect(w.status('telephone')).toEqual(['rejected']);
    await w.undo(a.id, r.undoId!);
    expect(w.status('telephone')).toEqual(['suggested']);
  });

  it('the copies accepted with it, and the entity it made real', async () => {
    const w = await world();
    const a = await w.doc([{ name: 'Lone Pine Farm', predicate: 'telephone', value: '+44 20 7946 0000' }]);
    await w.doc([{ name: 'Lone Pine Farm', predicate: 'telephone', value: '+44 20 7946 0000' }]);
    const [c] = await w.claimsOf(a, 'telephone');
    const r = await w.human.invoke<{ undoId?: string }>('drive/decide-graph-claims', { fileId: a.id, claimIds: [c!.id], decision: 'accept' });
    expect(w.status('telephone')).toEqual(['accepted', 'accepted']);
    expect(w.entityStatus('Lone Pine Farm')).toBe('accepted');
    await w.undo(a.id, r.undoId!);
    expect(w.status('telephone')).toEqual(['suggested', 'suggested']);
    expect(w.entityStatus('Lone Pine Farm')).toBe('suggested');
    // The copy's own receipt went with it.
    expect((w.db().prepare("SELECT COUNT(*) AS n FROM graph_edits WHERE action = 'match' AND undone_at IS NULL").get() as { n: number }).n).toBe(0);
  });

  it('leaves an entity real that was real before it', async () => {
    const w = await world();
    const a = await w.doc([{ name: 'Lone Pine Farm', predicate: 'telephone', value: '+44 20 7946 0000' }]);
    // Made real earlier by something that left no accepted fact (a contact card since deleted, say).
    w.db().prepare("UPDATE graph_entities SET status = 'accepted' WHERE name = 'Lone Pine Farm'").run();
    const [c] = await w.claimsOf(a, 'telephone');
    const r = await w.human.invoke<{ undoId?: string }>('drive/decide-graph-claims', { fileId: a.id, claimIds: [c!.id], decision: 'accept' });
    await w.undo(a.id, r.undoId!);
    expect(w.status('telephone')).toEqual(['suggested']);
    expect(w.entityStatus('Lone Pine Farm')).toBe('accepted');
  });

  it('an identifier it took from another holder', async () => {
    const w = await world();
    // Two family members one document each gives the same number: two people, until one holds it.
    const a = await w.doc([{ name: 'Wren Finch', type: 'Person', predicate: 'vatID', value: 'ESB12345674' }]);
    await w.doc([{ name: 'Remy Finch', type: 'Person', predicate: 'vatID', value: 'ESB12345674' }]);
    const [c] = await w.claimsOf(a, 'vatID');
    const r = await w.human.invoke<{ undoId?: string }>('drive/decide-graph-claims', { fileId: a.id, claimIds: [c!.id], decision: 'accept' });
    expect(w.status('vatID')).toEqual(['accepted', 'superseded']);
    await w.undo(a.id, r.undoId!);
    expect(w.status('vatID')).toEqual(['suggested', 'suggested']);
  });

  it('a wording that counts as the same, accepted with it', async () => {
    const w = await world();
    const a = await w.doc([{ name: 'Marta Lind', type: 'Person', predicate: 'jobTitle', value: 'Administrador Único' }]);
    await w.doc([{ name: 'Marta Lind', type: 'Person', predicate: 'jobTitle', value: 'ADMINISTRADOR UNICO' }]);
    const [c] = await w.claimsOf(a, 'jobTitle');
    const r = await w.human.invoke<{ undoId?: string }>('drive/decide-graph-claims', { fileId: a.id, claimIds: [c!.id], decision: 'accept' });
    expect(w.status('jobTitle')).toEqual(['accepted', 'accepted']);
    await w.undo(a.id, r.undoId!);
    expect(w.status('jobTitle')).toEqual(['suggested', 'suggested']);
  });

  it('leaves a replaced value the undo its own copies had', async () => {
    const w = await world();
    const first = await w.doc([{ name: 'Bright Tiles Ltd', predicate: 'address', value: '12 Mill Lane, Lowtown' }]);
    const copy = await w.doc([{ name: 'Bright Tiles Ltd', predicate: 'address', value: '12 Mill Lane, Lowtown' }]);
    const [old] = await w.claimsOf(first, 'address');
    await w.human.invoke('drive/decide-graph-claims', { fileId: first.id, claimIds: [old!.id], decision: 'accept' });
    const [copied] = await w.claimsOf(copy, 'address');
    const open = () => (w.db().prepare("SELECT COUNT(*) AS n FROM graph_edits WHERE action = 'match' AND undone_at IS NULL AND claim_id = ?").get(copied!.id) as { n: number }).n;
    expect(open()).toBe(1);
    const next = await w.doc([{ name: 'Bright Tiles Ltd', predicate: 'address', value: '4 Harbour Road, Hightown' }]);
    const [b] = await w.claimsOf(next, 'address');
    const r = await w.human.invoke<{ undoId?: string }>('drive/decide-graph-claims', { fileId: next.id, claimIds: [b!.id], decision: 'accept', replaceCurrent: true, expected: [b!.reviewToken!] });
    expect(w.status('address')).toEqual(['superseded', 'superseded', 'accepted']);
    await w.undo(next.id, r.undoId!);
    expect(w.status('address')).toEqual(['accepted', 'accepted', 'suggested']);
    expect(open()).toBe(1);
  });
});
