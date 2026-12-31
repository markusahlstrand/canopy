import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { driveManifest, driveModule, ROOT_FOLDER_ID } from '../src/index.js';
import { ROLES } from '../src/provision.js';
import { certainReadings, placeSaidAgain, quoteHolds, sameContact, type GraphClaim } from '../spec/model.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'certain-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid()), owner = principalId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'certain', name: 'Certain' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  await host.provisionBlobStore(staff, { tenantId: t, vertical: 'drive', binding: 'BLOBS' });
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  await host.admin.assignRole(staff, { principalId: owner, roleKey: 'owner', node: { tenantId: t, scopeId: s } });
  const me = await host.getScope(owner, t, s), bytes = await host.attachments(owner, t, s);
  const db = () => (host as unknown as { scopeDbFor(t: string, s: string): DatabaseSync }).scopeDbFor(t, s);
  let n = 0;
  /** A document that says `value` of `name`, quoted, unless told otherwise. */
  const say = async (name: string, predicate: string, value: string, over: { quote?: string | null; confidence?: number; type?: string; text?: string; folderId?: string; date?: string } = {}) => {
    const file = await me.invoke<{ id: string }>('drive/ensure-file', { folderId: over.folderId ?? ROOT_FOLDER_ID, name: `doc-${++n}.txt` });
    const blob = await bytes.upload({ entity: { entityType: 'file', entityId: file.id }, filename: 'x.txt', contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode(over.text ?? `text ${n}`) });
    const written = await me.invoke<{ current_version_id: string }>('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: blob.id } });
    const quote = over.quote === undefined ? `Contact: ${value}` : over.quote;
    await me.invoke('drive/record-graph-suggestions', {
      fileId: file.id, versionId: written.current_version_id, extractedBy: 'test-model', validTime: over.date ?? null,
      entities: [{ ref: 'e1', type: over.type ?? 'Person', name }],
      claims: [{ subject: 'e1', predicate, object: { value }, confidence: over.confidence ?? 0.95, ...(quote ? { quote } : {}) }],
    });
    return file.id;
  };
  const of = async (fileId: string) => (await me.invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId })).claims[0]!;
  const queue = async () => (await me.invoke<{ claims: GraphClaim[] }>('drive/graph-suggestions', {})).claims.map((c) => `${c.predicate} ${c.object.kind === 'value' ? c.object.value : ''}`);
  return { me, say, of, queue, db };
}
const certain = { status: 'accepted', decidedBy: 'auto:certain' };

describe('what is certain', () => {
  const reading = { value: 'ena@example.org', quote: 'Email: Ena@example.org', confidence: 0.95, content: 'a', mailed: false };
  it('takes two different documents, or one plain one about an organisation, and never mail alone', () => {
    expect(certainReadings('email', 'Person', [reading])).toBe(false);
    expect(certainReadings('email', 'Person', [reading, reading])).toBe(false);
    expect(certainReadings('email', 'Person', [reading, { ...reading, content: 'b' }])).toBe(true);
    expect(certainReadings('email', 'Organization', [reading])).toBe(true);
    expect(certainReadings('email', 'Organization', [{ ...reading, confidence: 0.85 }])).toBe(false);
    expect(certainReadings('email', 'Organization', [{ ...reading, quote: 'Write to us' }])).toBe(false);
    const mail = { ...reading, mailed: true };
    expect(certainReadings('email', 'Organization', [mail, { ...mail, content: 'b' }])).toBe(false);
  });
  it('knows one value written two ways, and no others', () => {
    expect(sameContact('telephone', '600111222', '+34600111222')).toBe(true);
    expect(sameContact('telephone', '0701112233', '+46701112233')).toBe(true);
    expect(sameContact('telephone', '+46600111222', '+34600111222')).toBe(false);
    expect(sameContact('telephone', '600111222', '600111223')).toBe(false);
    expect(sameContact('address', 'Calle Mayor 3, 29650 Mijas', 'CALLE MAYOR 3 29650 Mijas, España')).toBe(true);
    expect(sameContact('address', 'Calle Mayor 3, 29650 Mijas', 'Calle Mayor 5, 29650 Mijas')).toBe(false);
    expect(sameContact('email', 'a@example.org', 'b@example.org')).toBe(false);
  });
  it('wants the value itself in the quote', () => {
    expect(quoteHolds('telephone', '+34600111222', 'Tel. +34 600 11 12 22')).toBe(true);
    expect(quoteHolds('address', 'Calle Mayor 3, Mijas', 'DIRECCION: CALLE MAYOR 3 POBLACION: MIJAS')).toBe(true);
    expect(quoteHolds('address', 'Calle Mayor 3, Mijas', 'Calle Mayor')).toBe(false);
    expect(quoteHolds('url', 'example.org', null)).toBe(false);
  });
  it('knows an address that only says the place again', () => {
    expect(placeSaidAgain('Mijas', '29650 - MIJAS')).toBe(true);
    expect(placeSaidAgain('Elm Lane 9', 'Elm Lane 9, Stockholm')).toBe(true);
    expect(placeSaidAgain('Fir Park', 'Elm Lane 9, 29650 Mijas')).toBe(false);
  });
});

describe('confirming it', () => {
  it('asks about a person after one document and not after two, in both', async () => {
    const w = await world();
    const a = await w.say('Ena Brook', 'email', 'ena@example.org');
    expect(await w.queue()).toEqual(['email ena@example.org']);
    const b = await w.say('Ena Brook', 'email', 'ena@example.org');
    for (const id of [a, b]) expect(await w.of(id)).toMatchObject({ ...certain, subject: { entity: { status: 'accepted' } } });
    expect(await w.queue()).toEqual([]);
  });
  it('counts copies of one document once', async () => {
    const w = await world();
    for (let i = 0; i < 2; i++) await w.say('Ena Brook', 'email', 'ena@example.org', { text: 'the same' });
    expect(await w.queue()).toHaveLength(2);
  });
  it('always asks about identity numbers and bank accounts', async () => {
    const w = await world();
    for (let i = 0; i < 3; i++) await w.say('Acme', 'iban', 'ES91 2100 0418 4502 0005 1332', { type: 'Organization' });
    for (let i = 0; i < 3; i++) await w.say('Acme', 'es:nif', 'B58818501', { type: 'Organization' });
    expect(new Set((await w.queue()).map((q) => q.split(' ')[0]))).toEqual(new Set(['iban', 'es:nif']));
  });
  it('asks when there are two addresses, and never replaces the current one', async () => {
    const w = await world();
    const acme = { type: 'Organization' };
    await w.say('Acme', 'address', 'Calle Mayor 3, 29650 Mijas', acme);
    expect(await w.queue()).toEqual([]);
    for (let i = 0; i < 2; i++) await w.say('Acme', 'address', 'Elm Lane 9, 11122 Stockholm', acme);
    expect(await w.queue()).toHaveLength(2);
    const c = await world();
    await c.say('Acme', 'address', 'Elm Lane 9, 11122 Stockholm', { ...acme, confidence: 0.5 });
    for (let i = 0; i < 2; i++) await c.say('Acme', 'address', 'Calle Mayor 3, 29650 Mijas', acme);
    expect(await c.queue()).toHaveLength(3);
  });
  it('always asks where a person lives, once for every way it is written', async () => {
    const w = await world();
    await w.say('Ena Brook', 'address', 'Calle Mayor 3, 29650 Mijas, España');
    let asked = '';
    for (let i = 0; i < 2; i++) asked = await w.say('Ena Brook', 'address', 'Calle Mayor 3, 29650 Mijas');
    expect(await w.queue()).toEqual(Array(2).fill('address Calle Mayor 3, 29650 Mijas'));
    await w.me.invoke('drive/decide-graph-claims', { fileId: asked, claimIds: [(await w.of(asked)).id], decision: 'accept' });
    expect(await w.queue()).toEqual([]);
  });
  it('keeps one way to write an address and does not ask about the others', async () => {
    const w = await world();
    const acme = { type: 'Organization', confidence: 0.85 };
    await w.say('Acme', 'address', 'Calle Mayor 3, 29650 Mijas, España', acme);
    for (let i = 0; i < 2; i++) await w.say('Acme', 'address', 'Calle Mayor 3, 29650 Mijas', acme);
    expect(await w.queue()).toEqual([]);
    const values = new Set((w.db().prepare("SELECT object_value FROM graph_claims WHERE predicate = 'address' AND status = 'accepted'").all() as { object_value: string }[]).map((r) => r.object_value));
    expect(values.size).toBe(1);
  });
  it('can be undone, and then leaves it to the person', async () => {
    const w = await world();
    const a = await w.say('Ena Brook', 'email', 'ena@example.org'), b = await w.say('Ena Brook', 'email', 'ena@example.org');
    for (const fileId of [a, b]) {
      const { matchUndoId } = await w.of(fileId);
      await w.me.invoke('drive/correct-graph-fact', { fileId, edit: { action: 'undo', groupId: matchUndoId } });
    }
    await w.say('Ena Brook', 'email', 'ena@example.org');
    expect(await w.queue()).toHaveLength(3);
  });
  it('never brings back what a person rejected', async () => {
    const w = await world();
    const a = await w.say('Ena Brook', 'email', 'ena@example.org');
    await w.me.invoke('drive/decide-graph-claims', { fileId: a, claimIds: [(await w.of(a)).id], decision: 'reject' });
    for (let i = 0; i < 2; i++) expect((await w.of(await w.say('Ena Brook', 'email', 'ena@example.org'))).status).toBe('rejected');
  });
  it('goes through what waited before, when the next document is read', async () => {
    const w = await world();
    for (let i = 0; i < 2; i++) await w.say('Ena Brook', 'email', 'ena@example.org');
    w.db().exec("DELETE FROM graph_edits; UPDATE graph_claims SET status = 'suggested', decided_by = NULL, decided_at = NULL");
    expect(await w.queue()).toHaveLength(2);
    await w.say('Jun Field', 'email', 'jun@example.org');
    expect(await w.queue()).toEqual(['email jun@example.org']);
  });
  it('confirms nothing in an open folder with what a restricted one says', async () => {
    const w = await world();
    const hidden = await w.me.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Private' });
    w.db().prepare('UPDATE drive_folders SET restricted = 1 WHERE id = ?').run(hidden.id);
    await w.say('Ena Brook', 'email', 'ena@example.org', { folderId: hidden.id });
    const open = await w.say('Ena Brook', 'email', 'ena@example.org');
    expect((await w.of(open)).status).toBe('suggested');
  });
  it('asks about a mailed document', async () => {
    const w = await world();
    const a = await w.say('Acme', 'telephone', '600111222', { type: 'Organization', confidence: 0.85 });
    const parts = w.db().prepare('PRAGMA table_info(drive_mail_parts)').all() as { name: string; type: string; notnull: number }[];
    const cols = parts.filter((c) => c.notnull || c.name === 'file_id');
    w.db().exec('PRAGMA foreign_keys = OFF');
    w.db().prepare(`INSERT INTO drive_mail_parts (${cols.map((c) => c.name)}) VALUES (${cols.map(() => '?')})`).run(...cols.map((c) => c.name === 'file_id' ? a : c.type === 'INTEGER' ? 1 : 'x'));
    w.db().exec('UPDATE graph_claims SET confidence = 1');
    await w.say('Jun Field', 'email', 'jun@example.org');
    expect((await w.of(a)).status).toBe('suggested');
  });
});
