import { distinctPeople } from '../src/identifier.js';
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { graphHandlers } from '../src/graph.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { driveManifest, driveModule, DRIVE_PERM, ROOT_FOLDER_ID } from '../src/index.js';
import { ROLES } from '../src/provision.js';
import { holderIdentifier, reviewOptions, reviewGroups, reviewSelection, groupFacts, type FactGroup, type DocumentReading, type GraphClaim, type GraphExtraction } from '../spec/model.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'graph-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  const owner = principalId.parse(ulid()), narrow = principalId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'graph', name: 'Graph' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  await host.provisionBlobStore(staff, { tenantId: t, vertical: 'drive', binding: 'BLOBS' });
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  await host.admin.assignRole(staff, { principalId: owner, roleKey: 'owner', node: { tenantId: t, scopeId: s } });
  const human = await host.getScope(owner, t, s);
  const secondWriter = async () => {
    const other = principalId.parse(ulid());
    await host.admin.assignRole(staff, { principalId: other, roleKey: 'owner', node: { tenantId: t, scopeId: s } });
    return host.getScope(other, t, s);
  };
  const bytes = await host.attachments(owner, t, s);
  const shared = await human.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Shared' });
  // Reads one folder and nothing else: the reader the visibility rules are for.
  await host.admin.grant(staff, { principalId: narrow, permission: DRIVE_PERM.read, node: { tenantId: t, scopeId: s },
    entity: { entityType: 'folder', entityId: shared.id }, grantedBy: owner });
  const reader = await host.getScope(narrow, t, s);
  const upload = async (name: string, text = 'x', folderId = ROOT_FOLDER_ID) => {
    const file = await human.invoke<{ id: string }>('drive/ensure-file', { folderId, name });
    const a = await bytes.upload({ entity: { entityType: 'file', entityId: file.id }, filename: name, contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode(text) });
    const written = await human.invoke<{ current_version_id: string }>('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: a.id } });
    return { id: file.id, versionId: written.current_version_id };
  };
  const record = (file: { id: string; versionId: string }, body: Omit<GraphExtraction, 'fileId' | 'versionId' | 'extractedBy'>) =>
    human.invoke<{ suggested: number; corroborated: number; dropped: number; entities: number }>('drive/record-graph-suggestions',
      { fileId: file.id, versionId: file.versionId, extractedBy: 'test-model', ...body });
  const claims = async (fileId: string) => (await human.invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId })).claims;
  const decide = (fileId: string, claimIds: string[], decision: 'accept' | 'reject') =>
    human.invoke<{ changed: number; claims: GraphClaim[] }>('drive/decide-graph-claims', { fileId, claimIds, decision });
  const allowWrite = (id: string) => host.admin.grant(staff, { principalId: narrow, permission: DRIVE_PERM.write,
    node: { tenantId: t, scopeId: s }, entity: { entityType: 'file', entityId: id }, grantedBy: owner });
  // Someone who reads and writes these folders only.
  const memberOf = async (...folderIds: string[]) => {
    const who = principalId.parse(ulid());
    for (const folderId of folderIds) for (const permission of [DRIVE_PERM.read, DRIVE_PERM.write])
      await host.admin.grant(staff, { principalId: who, permission, node: { tenantId: t, scopeId: s },
        entity: { entityType: 'folder', entityId: folderId }, grantedBy: owner });
    return host.getScope(who, t, s);
  };
  // Inspect the adapter's actual writer connection, not a separately opened database.
  const database = () => (host as unknown as { scopeDbFor(t: string, s: string): DatabaseSync }).scopeDbFor(t, s);
  return { human, reader, shared, upload, record, claims, decide, secondWriter, allowWrite, memberOf, database };
}

const triple = (c: GraphClaim) => {
  const name = (n: GraphClaim['subject']) => (n.kind === 'entity' ? n.entity.name : n.kind === 'document' ? 'doc' : n.display);
  return `${name(c.subject)} ${c.predicate} ${name(c.object)}`;
};

const invoice = {
  validTime: '2026-10-01',
  entities: [
    { ref: 'e1', type: 'Organization', name: 'Acme, S.L.' },
    { ref: 'e2', type: 'Organization', name: 'Canopy AB' },
  ],
  claims: [
    { subject: 'document', predicate: 'provider', object: { ref: 'e1' }, quote: 'Acme, S.L. — Factura', confidence: 0.95 },
    { subject: 'document', predicate: 'customer', object: { ref: 'e2' }, confidence: 0.9 },
    { subject: 'e1', predicate: 'vatID', object: { value: 'ES B-58818501' }, confidence: 0.9 },
    { subject: 'e1', predicate: 'es:nif', object: { value: 'B58818501' }, confidence: 0.9 },
    { subject: 'document', predicate: 'totalPaymentDue', object: { value: '1210,00 EUR' }, confidence: 0.8 },
    // Not in the vocabulary, a wrong subject, a misread checksum: all dropped.
    { subject: 'e1', predicate: 'ceoOf', object: { ref: 'e2' } },
    { subject: 'e2', predicate: 'paymentDueDate', object: { value: '2026-11-01' } },
    { subject: 'e2', predicate: 'iban', object: { value: 'ES91 2100 0418 4502 0005 1333' } },
  ],
};

const guarded = (fileId: string, claims: GraphClaim[]) => ({
  fileId, decision: 'accept', claimIds: claims.map(c => c.id), expected: claims.map(c => c.reviewToken!),
});

it('enforces journal foreign keys and cascades hard deletion on the scope writer', async () => {
  const w = await world();
  const file = await w.human.invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name: 'empty.txt' });
  const db = w.database();
  expect(db.prepare('PRAGMA foreign_keys').get()).toMatchObject({ foreign_keys: 1 });
  const insert = db.prepare(`INSERT INTO graph_edits (group_id,file_id,claim_id,action,actor,edited_at,after_json,group_size)
    VALUES ('group',?,'claim','change','writer','now','{}',1)`);
  expect(() => insert.run('missing')).toThrow(/foreign key/i);
  insert.run(file.id);
  db.prepare('DELETE FROM drive_files WHERE id = ?').run(file.id);
  expect(db.prepare('SELECT file_id FROM graph_edits').all()).toEqual([]);
});

describe('manual facts', () => {
  const subject = { kind: 'new', type: 'Person', name: 'Ena Brook' };
  const draft = { subject, predicate: 'email', object: { kind: 'value', value: 'Ena@example.org' }, validTime: '2024-01-03' };
  const add = (file: { id: string; versionId: string }, fact: unknown = draft) => ({
    fileId: file.id, edit: { action: 'add', versionId: file.versionId, fact },
  });
  const operation = 'drive/correct-graph-fact';

  it('records the person and original version without synthetic evidence through reruns and uploads', async () => {
    const w = await world();
    const file = await w.upload('note.txt');
    await w.human.invoke(operation, add(file));
    const [claim] = await w.claims(file.id);
    expect(claim).toMatchObject({ status: 'accepted', validTime: draft.validTime, quote: null, confidence: null,
      object: { value: 'ena@example.org' }, versionId: file.versionId });
    expect(claim!.decidedBy).toBeTruthy();
    expect(claim!.extractedBy).toBe('manual:' + claim!.decidedBy);
    const reading = {
      entities: [{ ref: 'a', name: subject.name, type: subject.type }],
      claims: [{ subject: 'a', predicate: 'email', object: { value: draft.object.value } }],
    };
    await w.record(file, reading);
    expect(await w.claims(file.id)).toEqual([claim]);
    const next = await w.upload('note.txt', 'revised');
    await expect(w.human.invoke(operation, add(file))).rejects.toMatchObject({ code: 'conflict' });
    await w.record(next, reading);
    await expect(w.human.invoke(operation, { fileId: file.id, edit: {
      action: 'source', claimId: claim!.id, expected: claim!.editToken,
    } })).rejects.toMatchObject({ code: 'conflict' });
    expect(await w.claims(file.id)).toEqual(expect.arrayContaining([expect.objectContaining({
      id: claim!.id, versionId: file.versionId, status: 'accepted', extractedBy: claim!.extractedBy,
    }), expect.objectContaining({
      versionId: next.versionId, decidedBy: 'auto:corroborates',
    })]));
  });

  it('validates all types before writing and refuses inaccessible parties and files', async () => {
    const w = await world();
    const file = await w.upload('notice.txt', 'x', w.shared.id);
    await expect(w.reader.invoke(operation, add(file))).rejects.toMatchObject({ code: 'permission_denied' });
    for (const fact of [
      { ...draft, validTime: '2024-02-31' },
      { ...draft, object: { kind: 'value', value: 'bad' } },
      { ...draft, subject: { ...subject, type: 'Place' } },
      { ...draft, predicate: 'worksFor', object: { kind: 'new', type: 'Place', name: 'Ink Hall' } },
    ]) await expect(w.human.invoke(operation, add(file, fact))).rejects.toMatchObject({ code: 'validation_failed' });
    const hidden = await w.upload('private.txt');
    await w.human.invoke(operation, add(hidden));
    const person = (await w.claims(hidden.id))[0]!.subject;
    if (person.kind !== 'entity') throw Error('missing person');
    await w.allowWrite(file.id);
    const relation = { ...draft, subject: { kind: 'existing', id: person.entity.id }, predicate: 'worksFor',
      object: { kind: 'new', type: 'Organization', name: 'Reed Lab' } };
    await expect(w.reader.invoke(operation, add(file, relation))).rejects.toMatchObject({ code: 'conflict' });
    expect(await w.claims(file.id)).toEqual([]);
    await w.human.invoke(operation, add(file, relation));
    expect((await w.claims(file.id)).map(triple)).toEqual(['Ena Brook worksFor Reed Lab']);
  });

  it('does not replace a single value when adding another source', async () => {
    const w = await world();
    const file = await w.upload('first.txt');
    await w.human.invoke(operation, add(file, { ...draft, predicate: 'address', object: { kind: 'value', value: 'Fir Way 5' } }));
    const person = (await w.claims(file.id))[0]!.subject;
    if (person.kind !== 'entity') throw Error('missing person');
    const other = await w.upload('other.txt');
    await expect(w.human.invoke(operation, add(other, { ...draft, subject: { kind: 'existing', id: person.entity.id },
      predicate: 'address', object: { kind: 'value', value: 'Elm Way 2' } }))).rejects.toMatchObject({ code: 'conflict' });
    expect(await w.claims(other.id)).toEqual([]);
    expect((await w.claims(file.id))[0]?.status).toBe('accepted');
  });
});

describe('correcting Memory', () => {
  const operation = 'drive/correct-graph-fact';
  const reading = (name = 'Ena Brook') => ({
    entities: [{ ref: 'p', type: 'Person', name }],
    claims: [{ subject: 'p', predicate: 'email', object: { value: 'ena@example.org' }, quote: 'Ena' }],
  });
  const edit = (c: GraphClaim, action: string) => ({ fileId: c.fileId, edit: { action, claimId: c.id, expected: c.editToken } });
  const undo = (fileId: string, groupId: string) => ({ fileId, edit: { action: 'undo', groupId } });
  const profile = (entityId: string) => ({ entityId, profile: true });
  const entity = (c: GraphClaim) => c.subject.kind === 'entity' ? c.subject.entity.id : '';
  it.each(['source', 'false'])('removes and restores accepted and suggested claims with %s semantics', async action => {
    const w = await world();
    const a = await w.upload('a.txt'), b = await w.upload('b.txt');
    await w.record(a, reading());
    await w.record(b, reading());
    const [proposal] = await w.claims(a.id);
    await w.decide(a.id, [proposal!.id], 'accept');
    // Reopen the automatic match to exercise mixed pending and accepted sources.
    await w.human.invoke(operation, undo(b.id, (await w.claims(b.id))[0]!.matchUndoId!));
    await expect(w.human.invoke(operation, edit(proposal!, action))).rejects.toMatchObject({ code: 'conflict' });
    const [current] = await w.claims(a.id);
    const { undoId } = await w.human.invoke<{ undoId: string }>(operation, edit(current!, action));
    expect((await w.claims(a.id))[0]?.status).toBe(action === 'source' ? 'superseded' : 'rejected');
    expect((await w.claims(b.id))[0]?.status).toBe(action === 'source' ? 'suggested' : 'rejected');
    const other = await w.upload('new.txt');
    await w.record(other, reading());
    expect((await w.claims(other.id))[0]?.status).toBe(action === 'source' ? 'suggested' : 'rejected');
    await expect((await w.secondWriter()).invoke(operation, undo(a.id, undoId))).rejects.toMatchObject({ code: 'conflict' });
    await w.human.invoke(operation, undo(a.id, undoId));
    expect(await w.claims(a.id)).toEqual([current]);
    expect((await w.claims(b.id))[0]?.status).toBe('suggested');
    await expect(w.human.invoke(operation, undo(a.id, undoId))).rejects.toMatchObject({ code: 'conflict' });
    const result = await w.human.invoke<{ undoId: string }>(operation, edit((await w.claims(b.id))[0]!, action));
    await w.human.invoke(operation, undo(b.id, result.undoId));
    expect((await w.claims(b.id))[0]?.status).toBe('suggested');
  });

  it('leaves other files untouched without write permission and refuses stale grouped undo', async () => {
    const w = await world();
    const a = await w.upload('a.txt', 'x', w.shared.id), b = await w.upload('b.txt', 'x', w.shared.id);
    for (const file of [a, b]) await w.record(file, reading());
    const [first] = await w.claims(a.id);
    await expect(w.reader.invoke(operation, edit(first!, 'false'))).rejects.toMatchObject({ code: 'permission_denied' });
    await w.allowWrite(a.id);
    const limited = await w.reader.invoke<{ undoId: string }>(operation, edit(first!, 'false'));
    expect((await w.claims(b.id))[0]?.status).toBe('suggested');
    await w.reader.invoke(operation, undo(a.id, limited.undoId));
    const all = await w.human.invoke<{ undoId: string }>(operation, edit(first!, 'false'));
    await w.upload('b.txt', 'revised', w.shared.id);
    await expect(w.human.invoke(operation, undo(a.id, all.undoId))).rejects.toMatchObject({ code: 'conflict' });
    expect((await w.claims(a.id))[0]?.status).toBe('rejected');
  });

  it('corrects the endpoints and relation, keeps history, validates before mutation and survives new versions', async () => {
    const w = await world();
    const a = await w.upload('memo.txt');
    await w.record(a, reading());
    const [original] = await w.claims(a.id);
    const change = (type: string) => ({ fileId: a.id, edit: { ...edit(original!, 'change').edit, versionId: a.versionId,
      fact: { subject: { kind: 'new', type: 'Person', name: 'Sage Reed' }, predicate: 'worksFor',
        object: { kind: 'new', type, name: 'Fir Lab' }, validTime: null } } });
    await expect(w.human.invoke(operation, change('Place'))).rejects.toMatchObject({ code: 'validation_failed' });
    expect(await w.claims(a.id)).toEqual([original]);
    const result = await w.human.invoke<{ undoId: string }>(operation, change('Organization'));
    await w.human.invoke(operation, undo(a.id, result.undoId));
    expect(await w.claims(a.id)).toEqual([original]);
    await w.human.invoke(operation, change('Organization'));
    await w.record(a, reading());
    await w.record(await w.upload('memo.txt', 'again'), reading());
    const claims = await w.claims(a.id);
    expect(claims).toHaveLength(2);
    expect(claims.find(c => c.id === original!.id)).toMatchObject({ quote: 'Ena', status: 'superseded' });
    expect(claims.filter(c => c.status === 'accepted').map(triple)).toEqual(['Sage Reed worksFor Fir Lab']);
  });

  it.each(['source', 'change'])('retires all corroborating versions of one address on %s and restores them on undo', async action => {
    const w = await world();
    const data = { entities: reading().entities, claims: [{ subject: 'p', predicate: 'address', object: { value: 'Elm Lane 1' } }] };
    const first = await w.upload('home.txt');
    await w.record(first, data);
    await w.decide(first.id, [(await w.claims(first.id))[0]!.id], 'accept');
    const next = await w.upload('home.txt', 'revised');
    await w.record(next, data);
    const all = await w.claims(first.id);
    expect(all.map(c => c.status)).toEqual(['accepted', 'accepted']);
    const latest = all.find(c => c.versionId === next.versionId)!;
    const input = edit(latest, action);
    const result = await w.human.invoke<{ undoId: string }>(operation, action === 'source' ? input : {
      ...input, edit: { ...input.edit, versionId: next.versionId, fact: {
        subject: { kind: 'existing', id: entity(latest) }, predicate: 'address', object: { kind: 'value', value: 'Fir Way 2' }, validTime: null,
      } },
    });
    const active = (await w.claims(first.id)).filter(c => c.status === 'accepted');
    expect(active.map(triple)).toEqual(action === 'source' ? [] : ['Ena Brook address Fir Way 2']);
    await w.human.invoke(operation, undo(first.id, result.undoId));
    expect(await w.claims(first.id)).toEqual(all);
  });

  it('skips outdated suggestions when rejecting a group and can immediately undo', async () => {
    const w = await world();
    const a = await w.upload('a.txt'), b = await w.upload('b.txt');
    for (const file of [a, b]) await w.record(file, reading());
    await w.upload('b.txt', 'revised');
    expect((await w.claims(b.id))[0]?.editToken).toBeUndefined();
    const result = await w.human.invoke<{ undoId: string }>(operation, edit((await w.claims(a.id))[0]!, 'false'));
    expect((await w.claims(b.id))[0]?.status).toBe('suggested');
    await w.human.invoke(operation, undo(a.id, result.undoId));
    expect((await w.claims(a.id))[0]?.status).toBe('suggested');
  });

  it('does not restore a hidden parent over a different accepted parent', async () => {
    const w = await world();
    const a = await w.upload('firm.txt');
    await w.record(a, {
      entities: ['Fir Lab', 'Oak Group'].map(ref => ({ ref, type: 'Organization', name: ref })),
      claims: [{ subject: 'Fir Lab', predicate: 'parentOrganization', object: { ref: 'Oak Group' } },
        { subject: 'Fir Lab', predicate: 'email', object: { value: 'fir@example.org' } }],
    });
    const claims = await w.claims(a.id);
    await w.decide(a.id, claims.map(c => c.id), 'accept');
    const parent = claims.find(c => c.predicate === 'parentOrganization')!;
    const id = parent.object.kind === 'entity' ? parent.object.entity.id : '';
    const view = await w.human.invoke<{ removalToken: string }>('drive/graph-entity', profile(id));
    const { undoId } = await w.human.invoke<{ undoId: string }>('drive/remove-graph-entity', { entityId: id, expected: view.removalToken });
    const b = await w.upload('new.txt');
    await w.human.invoke(operation, { fileId: b.id, edit: { action: 'add', versionId: b.versionId, fact: {
      subject: { kind: 'existing', id: entity(parent) }, predicate: 'parentOrganization',
      object: { kind: 'new', name: 'Birch Group', type: 'Organization' }, validTime: null,
    } } });
    await expect(w.human.invoke('drive/remove-graph-entity', { entityId: id, expected: undoId, undo: true }))
      .rejects.toMatchObject({ code: 'conflict' });
    expect((await w.claims(a.id)).map(c => c.predicate)).toEqual(['email']);
  });

  it('prefers a hand-added profile to a removed match key, including a live name fallback', async () => {
    const w = await world();
    const a = await w.upload('before.txt');
    await w.record(a, reading());
    const [c] = await w.claims(a.id);
    await w.decide(a.id, [c!.id], 'accept');
    const id = entity(c!);
    const view = await w.human.invoke<{ removalToken: string }>('drive/graph-entity', profile(id));
    await w.human.invoke('drive/remove-graph-entity', { entityId: id, expected: view.removalToken });
    const b = await w.upload('hand.txt');
    await w.human.invoke(operation, { fileId: b.id, edit: { action: 'add', versionId: b.versionId, fact: {
      subject: { kind: 'new', name: 'Ena Brook', type: 'Person' }, predicate: 'address',
      object: { kind: 'value', value: 'Fir Way 5' }, validTime: null,
    } } });
    const live = entity((await w.claims(b.id))[0]!);
    for (const name of ['Ena Brook', 'Other spelling']) {
      const file = await w.upload(name + '.txt');
      await w.record(file, reading(name));
      expect(entity((await w.claims(file.id))[0]!)).toBe(live);
    }
  });

  it('ignores a hidden newer parent while merging two organizations', async () => {
    const w = await world();
    async function firm(name: string, parent: string, validTime: string) {
      const file = await w.upload(name + '.txt');
      await w.record(file, { validTime, entities: [name, parent].map(ref => ({ ref, type: 'Organization', name: ref })),
        claims: [{ subject: name, predicate: 'parentOrganization', object: { ref: parent } },
          { subject: name, predicate: 'telephone', object: { value: '12345678' } }] });
      const claims = await w.claims(file.id);
      await w.decide(file.id, claims.map(c => c.id), 'accept');
      return claims.find(c => c.predicate === 'parentOrganization')!;
    }
    const a = await firm('Fir', 'Oak', '2025-01-01');
    const b = await firm('Pine', 'Elm', '2024-01-01');
    const id = a.object.kind === 'entity' ? a.object.entity.id : '';
    const view = await w.human.invoke<{ removalToken: string }>('drive/graph-entity', profile(id));
    await w.human.invoke('drive/remove-graph-entity', { entityId: id, expected: view.removalToken });
    await w.human.invoke('drive/merge-graph-entities', { entityId: entity(a), mergeIds: [entity(b)] });
    expect((await w.claims(b.fileId)).find(c => c.id === b.id)?.status).toBe('accepted');
  });

  it('restores incoming accepted relations and open evidence after a hidden profile was re-read', async () => {
    const w = await world();
    const a = await w.upload('site.txt');
    const data = {
      entities: [...reading().entities, { ref: 'site', type: 'Place', name: 'Elm Hall' }],
      claims: [...reading().claims, { subject: 'p', predicate: 'location', object: { ref: 'site' } },
        { subject: 'site', predicate: 'address', object: { value: 'Elm Lane 11' } }],
    };
    await w.record(a, data);
    const claims = await w.claims(a.id);
    const relation = claims.find(c => c.predicate === 'location')!;
    const place = relation.object.kind === 'entity' ? relation.object.entity.id : '';
    await w.decide(a.id, [relation.id], 'accept');
    const view = (id: string) => w.human.invoke<{ removalToken: string; claims: GraphClaim[] }>('drive/graph-entity', profile(id));
    const remove = 'drive/remove-graph-entity';
    const { undoId } = await w.human.invoke<{ undoId: string }>(remove, { entityId: place, expected: (await view(place)).removalToken });
    await w.record(a, data);
    expect(JSON.stringify(await view(entity(relation)))).not.toContain('Elm Hall');
    expect(JSON.stringify(await w.human.invoke('drive/graph-suggestions', {}))).not.toContain('Elm Hall');
    expect(JSON.stringify(await w.human.invoke('drive/graph-entities', { facts: 'entity' }))).not.toContain('Elm Hall');
    await w.human.invoke(remove, { entityId: place, expected: undoId, undo: true });
    const restored = await w.claims(a.id);
    expect(restored.find(c => c.id === relation.id)?.status).toBe('accepted');
    expect(restored.find(c => c.predicate === 'address')?.status).toBe('suggested');
  });

  it('hides a merged entity and aliases until undo and permits a manual addition', async () => {
    const w = await world();
    const a = await w.upload('one.txt'), b = await w.upload('two.txt');
    const ref = (name: string) => ({ entities: [{ ref: 'p', type: 'Person', name }, { ref: 'o', type: 'Organization', name: 'Fir Lab' }],
      claims: [{ subject: 'p', predicate: 'worksFor', object: { ref: 'o' } }] });
    await w.record(a, ref('Ena Brook'));
    await w.record(b, ref('E. Brook'));
    const [first] = await w.claims(a.id), [second] = await w.claims(b.id);
    const entityId = entity(first!), alias = entity(second!);
    await w.decide(a.id, [first!.id], 'accept');
    await w.human.invoke('drive/merge-graph-entities', { entityId, mergeIds: [alias] });
    await expect(w.human.invoke(operation, edit(second!, 'source'))).rejects.toMatchObject({ code: 'conflict' });
    const view = (id: string) => w.human.invoke<{ removalToken: string }>('drive/graph-entity', profile(id));
    const remove = 'drive/remove-graph-entity';
    const input = { entityId, expected: (await view(entityId)).removalToken };
    await expect(w.reader.invoke(remove, input)).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(w.human.invoke(remove, { ...input, expected: 'old' })).rejects.toMatchObject({ code: 'conflict' });
    const { undoId } = await w.human.invoke<{ undoId: string }>(remove, input);
    for (const id of [entityId, alias]) await expect(view(id)).rejects.toMatchObject({ code: 'not_found' });
    expect(await w.claims(a.id)).toEqual([]);
    await w.record(a, ref('Ena Brook'));
    await w.record(await w.upload('two.txt', 'again'), ref('E. Brook'));
    const fresh = await w.upload('three.txt');
    await w.record(fresh, ref('E. Brook'));
    expect(await w.claims(fresh.id)).toEqual([]);
    await w.human.invoke(remove, { entityId, expected: undoId, undo: true });
    expect((await w.claims(a.id))[0]?.status).toBe('accepted');
    await w.human.invoke(remove, { entityId, expected: (await view(entityId)).removalToken });
    await w.human.invoke(operation, { fileId: fresh.id, edit: { action: 'add', versionId: fresh.versionId,
      fact: { subject: { kind: 'new', type: 'Person', name: 'Ena Brook' }, predicate: 'email',
        object: { kind: 'value', value: 'new@example.org' }, validTime: null } } });
    expect(entity((await w.claims(fresh.id))[0]!)).not.toBe(entityId);
  });
});

describe('time-aware review', () => {
  const reading = (value: string, validTime: string | null, predicate = 'address', name = 'Jun Field') => ({
    validTime,
    entities: [{ ref: 'p', type: 'Person', name }],
    claims: [{ subject: 'p', predicate, object: { value }, quote: 'Source: ' + value }],
  });
  async function setup(current: string | null = '2025-06-10', predicate = 'address') {
    const w = await world();
    const add = async (name: string, value: string, date: string | null, folder?: string) => {
      const file = await w.upload(name, name, folder);
      await w.record(file, reading(value, date, predicate));
      return (await w.claims(file.id)).find((c) => c.versionId === file.versionId)!;
    };
    const first = await add('current.txt', 'Pine', current, w.shared.id);
    await w.decide(first.fileId, [first.id], 'accept');
    return { ...w, add, first };
  }
  it.each([true, false])(
    'uses the latest human date with no current value (copies waiting first %s)',
    async (waiting) => {
      const w = await world();
      const add = async (date: string | null, value = 'Willow Walk') => {
        const file = await w.upload(ulid() + '.txt');
        await w.record(file, reading(value, date));
        return (await w.claims(file.id))[0]!;
      };
      const a = await add('2021-03-01'),
        b = await add('2023-03-01');
      const copies = () => Promise.all(['2022-01-01', '2023-03-01', '2023-03-02', null].map((date) => add(date)));
      let rows = waiting ? await copies() : [];
      const input = { ...guarded(a.fileId, [a, b]), sourceFiles: [a.fileId, b.fileId], decision: 'earlier' };
      await expect(
        w.human.invoke('drive/decide-graph-claims', { ...input, expected: [a.reviewToken, '0'.repeat(64)] }),
      ).rejects.toMatchObject({ code: 'conflict' });
      expect((await w.claims(a.fileId))[0]!.status).toBe('suggested');
      await w.human.invoke('drive/decide-graph-claims', input);
      if (!waiting) rows = await copies();
      const states = await Promise.all(rows.map(async (c) => (await w.claims(c.fileId))[0]!));
      expect(states.map((c) => c.status)).toEqual(['superseded', 'superseded', 'suggested', 'suggested']);
      expect(states.slice(0, 2).every((c) => c.decidedBy === 'auto:earlier')).toBe(true);
      const profile = () =>
        w.human.invoke<{ claims: GraphClaim[] }>('drive/graph-entity', {
          entityId: a.subject.kind === 'entity' ? a.subject.entity.id : '',
          profile: true,
        });
      expect((await profile()).claims.some((c) => c.status === 'accepted')).toBe(false);
      const current = await add('2024-01-01', 'Hazel Walk');
      await w.decide(current.fileId, [current.id], 'accept');
      expect((await profile()).claims.filter((c) => c.status === 'accepted').map((c) => c.id)).toEqual([current.id]);
      expect((await w.claims(b.fileId))[0]!.decidedBy).toMatch(/^earlier:/);
      expect((await add('2024-01-01')).status).toBe('suggested');
      expect((await add('2023-12-31')).decidedBy).toBe('auto:earlier');
    },
  );

  it('does not infer an earlier date from ingest time and undoes an unopposed decision', async () => {
    const w = await world();
    const a = await w.upload('past.txt');
    await w.record(a, reading('Garden Road', null));
    const input = { ...guarded(a.id, await w.claims(a.id)), decision: 'earlier' };
    await w.human.invoke('drive/decide-graph-claims', input);
    const b = await w.upload('repeat.txt');
    await w.record(b, reading('Garden Road', '2020-03-01'));
    expect((await w.claims(b.id))[0]!.status).toBe('suggested');
    const past = (await w.claims(a.id))[0]!;
    await w.human.invoke('drive/correct-graph-fact', {
      fileId: a.id,
      edit: { action: 'undoEarlier', claimId: past.id, expected: past.editToken },
    });
    expect((await w.claims(a.id))[0]!.status).toBe('suggested');
  });

  it('keeps an earlier parent relation, protects read-only copies and undoes only the writable group', async () => {
    const w = await world();
    const add = async () => {
      const f = await w.upload(ulid() + '.txt', 'x', w.shared.id);
      await w.record(f, {
        validTime: '2023-06-01',
        entities: ['Spruce', 'Meadow'].map((ref) => ({ ref, name: ref, type: 'Organization' })),
        claims: [{ subject: 'Spruce', predicate: 'parentOrganization', object: { ref: 'Meadow' } }],
      });
      return (await w.claims(f.id))[0]!;
    };
    const a = await add(),
      b = await add(),
      c = await add();
    expect(reviewOptions(a).earlier).toBe(true);
    await w.allowWrite(a.fileId);
    await w.allowWrite(b.fileId);
    await expect(
      w.reader.invoke('drive/decide-graph-claims', {
        ...guarded(a.fileId, [a, c]),
        decision: 'earlier',
        sourceFiles: [a.fileId, c.fileId],
      }),
    ).rejects.toMatchObject({ code: 'permission_denied' });
    await w.reader.invoke('drive/decide-graph-claims', { ...guarded(a.fileId, [a]), decision: 'earlier' });
    expect((await w.claims(c.fileId))[0]!.status).toBe('suggested');
    expect((await w.claims(b.fileId))[0]!.decidedBy).toBe('auto:earlier');
    const { claims } = await w.reader.invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId: a.fileId });
    await w.reader.invoke('drive/correct-graph-fact', {
      fileId: a.fileId,
      edit: { action: 'undoEarlier', claimId: a.id, expected: claims[0]!.editToken },
    });
    for (const row of [a, b, c]) expect((await w.claims(row.fileId))[0]!.status).toBe('suggested');
  });

  it('reconciles an equal date on a duplicate profile when there is no current title', async () => {
    const w = await world();
    const add = async (name: string) => {
      const f = await w.upload(ulid() + '.txt');
      await w.record(f, reading('Curator', '2023-03-01', 'jobTitle', name));
      return (await w.claims(f.id))[0]!;
    };
    const a = await add('Rin Moss'),
      b = await add('Rina Moss');
    await w.human.invoke('drive/decide-graph-claims', { ...guarded(a.fileId, [a]), decision: 'earlier' });
    if (a.subject.kind !== 'entity' || b.subject.kind !== 'entity') throw Error('missing person');
    await w.human.invoke('drive/merge-graph-entities', {
      entityId: a.subject.entity.id,
      mergeIds: [b.subject.entity.id],
    });
    expect((await w.claims(b.fileId))[0]!.decidedBy).toBe('auto:earlier');
  });

  it('undoes a decision and its waiting copy on the kept profile after a merge', async () => {
    const w = await world();
    const add = async (name: string, value: string) => {
      const file = await w.upload(ulid() + '.txt');
      await w.record(file, reading(value, '2022-01-01', 'address', name));
      return (await w.claims(file.id))[0]!;
    };
    const past = await add('Linden Lake', 'Ivy Yard');
    const copy = await add('Linden Lake', 'Ivy Yard');
    const keep = await add('L. Lake', 'Beech Yard');
    await w.human.invoke('drive/decide-graph-claims', { ...guarded(past.fileId, [past]), decision: 'earlier' });
    expect((await w.claims(copy.fileId))[0]!.decidedBy).toBe('auto:earlier');
    if (past.subject.kind !== 'entity' || keep.subject.kind !== 'entity') throw Error('missing person');
    const entityId = keep.subject.entity.id;
    await w.human.invoke('drive/merge-graph-entities', { entityId, mergeIds: [past.subject.entity.id] });
    const [moved] = await w.claims(past.fileId);
    await w.human.invoke('drive/correct-graph-fact', {
      fileId: past.fileId,
      edit: { action: 'undoEarlier', claimId: past.id, expected: moved!.editToken },
    });
    for (const row of [past, copy])
      expect((await w.claims(row.fileId))[0]).toMatchObject({ status: 'suggested', subject: { entity: { id: entityId } } });
  });

  it('issues a fresh document token when a proposed fact becomes accepted', async () => {
    const w = await setup();
    const [accepted] = await w.claims(w.first.fileId);
    expect(accepted?.status).toBe('accepted');
    expect(accepted?.reviewToken).toHaveLength(64);
    expect(accepted?.reviewToken).not.toBe(w.first.reviewToken);
    expect((await w.claims(w.first.fileId))[0]?.reviewToken).toBe(accepted?.reviewToken);
  });

  it.each([
    ['2025-06-09', '2025-06-10', true, false],
    ['2025-06-11', '2025-06-10', false, true],
    ['2025-06-10', '2025-06-10', false, false],
    [null, '2025-06-10', false, false],
    ['2025-06-10', null, false, false],
  ] as const)('compares document date %s against %s', async (date, current, recommendEarlier, recommendAccept) => {
    const w = await setup(current);
    const proposal = await w.add('proposal.txt', 'Birch', date);
    expect(reviewOptions(proposal)).toMatchObject({ earlier: true, recommendEarlier, recommendAccept });
    const input = guarded(proposal.fileId, [proposal]);
    await expect(w.human.invoke('drive/decide-graph-claims', input)).rejects.toMatchObject({ code: 'conflict' });
    await expect(w.decide(proposal.fileId, [proposal.id], 'accept')).rejects.toMatchObject({ code: 'conflict' });
    await w.human.invoke('drive/decide-graph-claims', { ...input, replaceCurrent: true });
    expect((await w.claims(proposal.fileId))[0]?.status).toBe('accepted');
  });

  it('keeps earlier evidence across re-runs and versions, and asks again for a possible return', async () => {
    const w = await setup('2024-01-01');
    const second = await w.add('second.txt', 'Pine', '2026-03-01');
    const old = await w.add('old.txt', 'Birch', '2025-01-01');
    expect(old).toMatchObject({ replaces: ['Pine'], currentValidTime: '2026-03-01', currentDocuments: 2 });
    const input = { ...guarded(old.fileId, [old]), decision: 'earlier' };
    const third = await w.add('third.txt', 'Pine', '2025-02-01');
    await expect(w.human.invoke('drive/decide-graph-claims', input)).rejects.toMatchObject({ code: 'conflict' });
    const fresh = await w.claims(old.fileId);
    expect(fresh[0]?.replaces).toEqual(['Pine']);
    await w.human.invoke('drive/decide-graph-claims', { ...guarded(old.fileId, fresh), decision: 'earlier' });
    await w.record({ id: old.fileId, versionId: old.versionId }, reading('Birch', '2025-01-01'));
    expect(await w.claims(old.fileId)).toMatchObject([
      {
        id: old.id,
        status: 'superseded',
        decidedBy: expect.stringMatching(/^earlier:/),
        decidedAt: expect.any(String),
        quote: 'Source: Birch',
        validTime: '2025-01-01',
      },
    ]);
    expect((await w.claims(w.first.fileId))[0]?.status).toBe('accepted');
    expect(await w.add('copy.txt', 'Birch', '2024-01-01')).toMatchObject({ status: 'superseded', decidedBy: 'auto:earlier' });
    expect(await w.add('old.txt', 'Birch', '2027-01-01')).toMatchObject({ status: 'suggested' });
    expect(await w.add('undated.txt', 'Birch', null)).toMatchObject({ status: 'suggested' });
    expect(await w.add('same.txt', 'Birch', '2026-03-01')).toMatchObject({ status: 'suggested' });
    await expect(w.decide(w.first.fileId, [w.first.id], 'reject')).rejects.toMatchObject({ code: 'conflict' });
    await w.human.invoke('drive/correct-graph-fact', { fileId: w.first.fileId,
      edit: { action: 'false', claimId: w.first.id, expected: (await w.claims(w.first.fileId))[0]!.editToken } });
    expect(await w.add('after.txt', 'Birch', '2024-01-01')).toMatchObject({ decidedBy: 'auto:earlier' });
    expect(await w.add('return.txt', 'Birch', '2025-01-02')).toMatchObject({ status: 'suggested' });
  });

  it('undoes a human earlier decision without promoting it or replacing the current value', async () => {
    const w = await setup();
    const old = await w.add('past.txt', 'Oak', '2022-01-01');
    await w.human.invoke('drive/decide-graph-claims', { ...guarded(old.fileId, [old]), decision: 'earlier' });
    const [past] = await w.claims(old.fileId);
    await w.human.invoke('drive/correct-graph-fact', { fileId: old.fileId,
      edit: { action: 'undoEarlier', claimId: old.id, expected: past!.editToken } });
    expect((await w.claims(old.fileId))[0]?.status).toBe('suggested');
    expect((await w.claims(w.first.fileId))[0]?.status).toBe('accepted');
  });

  it('undoes earlier after a merge without moving the endpoint back', async () => {
    const w = await setup();
    const old = await w.add('past.txt', 'Oak', '2022-01-01');
    await w.human.invoke('drive/decide-graph-claims', { ...guarded(old.fileId, [old]), decision: 'earlier' });
    const file = await w.upload('other.txt');
    await w.record(file, reading('Writer', null, 'jobTitle', 'J. Field'));
    const other = (await w.claims(file.id))[0]!.subject;
    if (other.kind !== 'entity' || old.subject.kind !== 'entity') throw Error('missing entity');
    await w.human.invoke('drive/merge-graph-entities', { entityId: other.entity.id, mergeIds: [old.subject.entity.id] });
    const [moved] = await w.claims(old.fileId);
    await w.human.invoke('drive/correct-graph-fact', { fileId: old.fileId,
      edit: { action: 'undoEarlier', claimId: old.id, expected: moved!.editToken } });
    expect((await w.claims(old.fileId))[0]).toMatchObject({ status: 'suggested', subject: { entity: { id: other.entity.id } } });
  });

  it('keeps the previous parent visible as history without creating a live connection', async () => {
    const w = await world();
    const parent = async (name: string, validTime: string) => {
      const file = await w.upload(name + '.txt');
      await w.record(file, {
        validTime,
        entities: [
          { ref: 'a', name: 'Birch', type: 'Organization' },
          { ref: 'b', name, type: 'Organization' },
        ],
        claims: [{ subject: 'a', predicate: 'parentOrganization', object: { ref: 'b' } }],
      });
      return (await w.claims(file.id))[0]!;
    };
    const now = await parent('Maple', '2026-03-01');
    await w.decide(now.fileId, [now.id], 'accept');
    const old = await parent('Aspen', '2023-02-01');
    if (old.object.kind !== 'entity') throw new Error('Missing previous parent');
    await w.human.invoke('drive/decide-graph-claims', { ...guarded(old.fileId, [old]), decision: 'earlier' });
    const profile = await w.human.invoke('drive/graph-entity', { entityId: old.object.entity.id, profile: true });
    expect(profile).toMatchObject({
      entity: { status: 'accepted' },
      connections: [],
      claims: [{ id: old.id, status: 'superseded', decidedBy: expect.stringMatching(/^earlier:/) }],
    });
    expect((await w.claims(now.fileId))[0]?.status).toBe('accepted');
  });

  it('returns a fresh token for a second proposal in the same file after accepting the first', async () => {
    const w = await world();
    const file = await w.upload('alternatives.txt');
    const options = reading('Pine', '2025-01-01');
    options.claims.push(...reading('Birch', '2025-01-01').claims);
    await w.record(file, options);
    const [first, other] = await w.claims(file.id);
    const result = await w.decide(file.id, [first!.id], 'accept');
    const refreshed = result.claims.find(c => c.id === other!.id)!;
    expect(refreshed.reviewToken).toBeTruthy();
    expect(refreshed.reviewToken).not.toBe(other!.reviewToken);
    await expect(w.human.invoke('drive/decide-graph-claims', { ...guarded(file.id, [refreshed]), decision: 'earlier' }))
      .resolves.toMatchObject({ changed: 1 });
  });

  it('blocks bulk acceptance of an older replacement before changing any other claim', async () => {
    const w = await setup();
    const file = await w.upload('bulk.txt');
    const batch = reading('Birch', '2022-01-01');
    batch.claims.push({ subject: 'p', predicate: 'email', object: { value: 'jun@example.org' }, quote: 'Contact' });
    await w.record(file, batch);
    const rows = await w.claims(file.id);
    await expect(w.decide(file.id, rows.map((c) => c.id).reverse(), 'accept')).rejects.toMatchObject({ code: 'conflict' });
    expect((await w.claims(file.id)).every((c) => c.status === 'suggested')).toBe(true);
    expect((await w.claims(w.first.fileId))[0]?.status).toBe('accepted');
  });

  it('moves earlier decisions with a merged entity and settles only older matching suggestions', async () => {
    const w = await setup();
    const old = await w.add('former.txt', 'Birch', '2022-05-01');
    await w.human.invoke('drive/decide-graph-claims', { ...guarded(old.fileId, [old]), decision: 'earlier' });
    const copy = await w.upload('alias.txt'),
      later = await w.upload('return.txt');
    await w.record(copy, reading('Birch', '2021-01-01', 'address', 'Jun Vale'));
    await w.record(later, reading('Birch', '2027-01-01', 'address', 'Jun Vale'));
    const alias = (await w.claims(copy.id))[0]!.subject;
    if (alias.kind !== 'entity' || old.subject.kind !== 'entity') throw new Error('Missing person');
    await w.human.invoke('drive/merge-graph-entities', { entityId: alias.entity.id, mergeIds: [old.subject.entity.id] });
    expect((await w.claims(old.fileId))[0]).toMatchObject({
      subject: { entity: { id: alias.entity.id } },
      decidedBy: expect.stringMatching(/^earlier:/),
    });
    expect((await w.claims(copy.id))[0]?.decidedBy).toBe('auto:earlier');
    expect((await w.claims(later.id))[0]?.status).toBe('suggested');
    expect(await w.add('more.txt', 'Birch', '2022-01-01')).toMatchObject({ decidedBy: 'auto:earlier' });
  });

  it('requires an interval predicate and a reviewed token even without a current value', async () => {
    const w = await setup();
    const job = await w.upload('job.txt');
    await w.record(job, reading('Designer', '2021-01-01', 'jobTitle'));
    const unopposed = await w.claims(job.id);
    expect(reviewOptions(unopposed[0]!)).toMatchObject({ earlier: true, recommendAccept: true, recommendEarlier: false });
    await expect(w.human.invoke('drive/decide-graph-claims', {
      fileId: job.id, claimIds: [unopposed[0]!.id], decision: 'earlier',
    })).rejects.toMatchObject({ code: 'conflict' });
    await expect(w.human.invoke('drive/decide-graph-claims', {
      ...guarded(job.id, unopposed), decision: 'earlier',
    })).resolves.toMatchObject({ changed: 1 });
    const proposal = await w.add('old.txt', 'Elm', '2022-01-01');
    await expect(
      w.human.invoke('drive/decide-graph-claims', { fileId: proposal.fileId, claimIds: [proposal.id], decision: 'earlier' }),
    ).rejects.toMatchObject({ code: 'conflict' });
    const invoice = await w.upload('order.txt');
    await w.record(invoice, {
      entities: ['Fir', 'Pine'].map((ref) => ({ ref, type: 'Organization', name: ref })),
      claims: ['Fir', 'Pine'].map((ref) => ({ subject: 'document', predicate: 'provider', object: { ref } })),
    });
    await w.decide(invoice.id, [(await w.claims(invoice.id))[0]!.id], 'accept');
    const provider = (await w.claims(invoice.id)).find((c) => c.status === 'suggested')!;
    expect(reviewOptions(provider).earlier).toBe(false);
    await expect(
      w.human.invoke('drive/decide-graph-claims', { ...guarded(invoice.id, [provider]), decision: 'earlier' }),
    ).rejects.toMatchObject({ code: 'conflict' });
  });

  it('rejects repeated proposals on either side of an unreadable current date', async () => {
    const w = await setup('2025-01-01');
    await w.add('past.txt', 'Birch', '2024-01-01');
    await w.add('future.txt', 'Birch', '2026-01-01');
    await w.human.invoke('drive/trash-file', { fileId: w.first.fileId });
    const { claims } = await w.human.invoke<{ claims: GraphClaim[] }>('drive/graph-suggestions', {});
    const groups = reviewGroups(claims);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toHaveLength(2);
    expect(claims.every((c) => c.replacementUnavailable && !c.replaces.length && !c.currentValidTime)).toBe(true);
    expect(reviewOptions(claims[0]!)).toMatchObject({ recommendAccept: false, recommendEarlier: false });
    const selection = reviewSelection(groups[0]!)!;
    for (const decision of ['accept', 'earlier']) {
      await expect(
        w.human.invoke('drive/decide-graph-claims', { ...selection, decision, replaceCurrent: true }),
      ).rejects.toMatchObject({ code: 'conflict' });
    }
    await expect(
      w.human.invoke('drive/decide-graph-claims', { ...selection, decision: 'reject' }),
    ).resolves.toMatchObject({ changed: 2 });
  });

  it.each(['revised', 'trashed'])('reopens the selected earlier claim when a sibling is %s', async state => {
    const w = await setup();
    const a = await w.add('a.txt', 'Birch', '2022-01-01');
    const b = await w.add('b.txt', 'Birch', '2023-01-01');
    await w.human.invoke('drive/decide-graph-claims', {
      ...guarded(a.fileId, [a, b]), sourceFiles: [a.fileId, b.fileId], decision: 'earlier',
    });
    if (state === 'revised') await w.upload('b.txt', 'revised');
    else await w.human.invoke('drive/trash-file', { fileId: b.fileId });
    await w.human.invoke('drive/correct-graph-fact', { fileId: a.fileId,
      edit: { action: 'undoEarlier', claimId: a.id, expected: (await w.claims(a.fileId))[0]!.editToken } });
    expect((await w.claims(a.fileId))[0]?.status).toBe('suggested');
    if (state === 'revised') expect((await w.claims(b.fileId))[0]?.status).toBe('superseded');
  });

  it('validates every source before keeping repeated earlier job titles', async () => {
    const w = await setup('2026-01-01', 'jobTitle');
    const a = await w.add('a.txt', 'Writer', '2022-01-01', w.shared.id);
    const b = await w.add('b.txt', 'Writer', '2024-01-01', w.shared.id);
    const later = await w.add('later.txt', 'Writer', '2027-01-01');
    expect(reviewGroups([a, b, later]).map((group) => group.length)).toEqual([2, 1]);
    const input = { ...guarded(a.fileId, [a, b]), sourceFiles: [a.fileId, b.fileId], decision: 'earlier' };
    await w.allowWrite(a.fileId);
    await expect(w.reader.invoke('drive/decide-graph-claims', input)).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(w.human.invoke('drive/decide-graph-claims', { ...input, decision: 'accept' })).rejects.toMatchObject({
      code: 'conflict',
    });
    await expect(
      w.human.invoke('drive/decide-graph-claims', {
        ...input,
        ...guarded(a.fileId, [a, later]),
        decision: 'earlier',
        sourceFiles: [a.fileId, later.fileId],
      }),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect((await w.claims(a.fileId))[0]?.status).toBe('suggested');
    await expect(w.human.invoke('drive/decide-graph-claims', input)).resolves.toMatchObject({ changed: 2 });
    for (const row of [a, b]) expect((await w.claims(row.fileId))[0]?.decidedBy).toMatch(/^earlier:/);
    await w.human.invoke('drive/correct-graph-fact', { fileId: a.fileId,
      edit: { action: 'undoEarlier', claimId: a.id, expected: (await w.claims(a.fileId))[0]!.editToken } });
    for (const row of [a, b]) expect((await w.claims(row.fileId))[0]?.status).toBe('suggested');
    expect((await w.claims(w.first.fileId))[0]?.status).toBe('accepted');
  });
});

it('matches only current writable exact evidence and lets the reviewer reopen each source', async () => {
  const w = await world();
  const files = [];
  for (const name of ['primary', 'extra', 'read-only', 'stale', 'private']) {
    const file = await w.upload(name + '.txt', 'x', name === 'private' ? ROOT_FOLDER_ID : w.shared.id);
    await w.record(file, { entities: [{ ref: 'p', type: 'Person', name: 'Alba Fern' }],
      claims: [{ subject: 'p', predicate: 'address', object: { value: '14 Dawn Lane' } }] });
    if (name !== 'read-only' && name !== 'private') await w.allowWrite(file.id);
    files.push(file.id);
  }
  await w.upload('stale.txt', 'revised', w.shared.id);
  const a = (await w.claims(files[0]!))[0]!;
  await w.reader.invoke('drive/decide-graph-claims', guarded(a.fileId, [a]));
  const fileId = files[1]!;
  const extra = (await w.reader.invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId })).claims[0]!;
  expect(extra).toMatchObject({ status: 'accepted', decidedBy: 'auto:matched', matchUndoId: expect.any(String) });
  expect((await w.claims(fileId))[0]?.matchUndoId).toBeUndefined();
  for (const id of files.slice(2)) expect((await w.claims(id))[0]?.status).toBe('suggested');
  await w.reader.invoke('drive/correct-graph-fact', { fileId, edit: { action: 'undo', groupId: extra.matchUndoId } });
  const reopened = (await w.claims(fileId))[0]!;
  expect(reopened).toMatchObject({ status: 'suggested', replaces: [], matchesCurrent: true });
  expect(reviewOptions(reopened)).toMatchObject({ earlier: false, recommendAccept: true });
  await expect(w.human.invoke('drive/decide-graph-claims', {
    ...guarded(fileId, [reopened]), decision: 'earlier',
  })).rejects.toMatchObject({ code: 'conflict' });
  for (const id of files.slice(1)) expect((await w.claims(id))[0]?.status).toBe('suggested');
  expect((await w.claims(a.fileId))[0]?.status).toBe('accepted');
});

it('does not disclose a matching current value from an inaccessible document', async () => {
  const w = await world();
  const file = await w.upload('pending.txt', 'x', w.shared.id);
  const hidden = await w.upload('private.txt');
  const data = { entities: [{ ref: 'p', type: 'Person', name: 'Wren Hill' }],
    claims: [{ subject: 'p', predicate: 'address', object: { value: 'Willow Yard' } }] };
  await w.record(file, data);
  await w.record(hidden, data);
  await w.decide(hidden.id, [(await w.claims(hidden.id))[0]!.id], 'accept');
  const matched = (await w.claims(file.id))[0]!;
  await w.human.invoke('drive/correct-graph-fact', {
    fileId: file.id, edit: { action: 'undo', groupId: matched.matchUndoId },
  });
  await w.allowWrite(file.id);
  const { claims } = await w.reader.invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId: file.id });
  const proposal = claims.find(c => c.id === matched.id)!;
  expect(proposal).toMatchObject({ replacementUnavailable: true, replaces: [] });
  expect(proposal.matchesCurrent).toBeUndefined();
  expect(proposal.currentDocuments).toBeUndefined();
  expect(proposal.currentValidTime).toBeUndefined();
  for (const decision of ['accept', 'earlier'])
    await expect(w.reader.invoke('drive/decide-graph-claims', {
      ...guarded(file.id, [proposal]), decision,
    })).rejects.toMatchObject({ code: 'conflict' });
  await expect(w.reader.invoke('drive/decide-graph-claims', {
    ...guarded(file.id, [proposal]), decision: 'reject',
  })).resolves.toMatchObject({ changed: 1 });
});

describe('geography and document roles', () => {
  const entities = [{ ref: 'p', type: 'Person', name: 'Alba Fern' }, { ref: 't', type: 'Place', name: 'Monteclaro' }];
  const location = { subject: 'p', predicate: 'location', object: { ref: 't' } };
  it('filters pending geography and non-jobs without deleting evidence or hiding a venue with facts', async () => {
    const w = await world();
    const f = await w.upload('form.txt');
    const result = await w.record(f, { entities, claims: [location,
      { subject: 'p', predicate: 'address', object: { value: 'Calle del Albar 18 12345 Monteclaro' } },
      { subject: 'p', predicate: 'jobTitle', object: { value: 'Patient' } }] });
    expect(result.suggested).toBe(1);
    expect((await w.claims(f.id)).map(c => c.predicate)).toEqual(['address']);
    const list = () => w.human.invoke('drive/graph-entities', {});
    expect(JSON.stringify(await list())).not.toContain('Monteclaro');
    const queue = await w.human.invoke<{ claims: GraphClaim[] }>('drive/graph-suggestions', {});
    expect(queue.claims.map(c => c.predicate)).toEqual(['address']);
    expect(w.database().prepare("SELECT id FROM graph_claims WHERE predicate IN ('jobTitle','location') AND status='suggested'").all()).toHaveLength(2);
    await w.record(await w.upload('venue.txt'), { entities, claims: [
      { subject: 't', predicate: 'address', object: { value: '14 Dawn Lane' } }] });
    expect(JSON.stringify(await list())).toContain('Monteclaro');
    expect((await w.claims(f.id)).map(c => c.predicate)).toContain('location');
  });
  it('keeps accepted town mentions in history and ignores unreadable evidence when classifying', async () => {
    const w = await world();
    const shared = await w.upload('public.txt', 'x', w.shared.id);
    await w.record(shared, { entities, claims: [location] });
    const f = await w.upload('private.txt');
    await w.record(f, { entities, claims: [{ subject: 'document', predicate: 'mentions', object: { ref: 't' }, quote: 'City of Monteclaro' }] });
    w.database().prepare("UPDATE graph_claims SET status='accepted' WHERE file_id=? AND quote IS NOT NULL").run(f.id);
    expect(JSON.stringify(await w.human.invoke('drive/graph-entities', {}))).not.toContain('Monteclaro');
    expect((await w.claims(f.id))[0]).toMatchObject({ status: 'accepted', predicate: 'mentions' });
    const reader = await w.reader.invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId: shared.id });
    expect(reader.claims.map(c => c.predicate)).toEqual(['location']);
  });
  it('keeps a venue inside a postal address in Places and Review', async () => {
    const w = await world();
    const f = await w.upload('exhibition.txt');
    await w.record(f, { entities: [entities[0]!, { ...entities[1]!, name: 'Fern Gallery' }],
      claims: [{ ...location, quote: 'In 2024 Fern Gallery' },
        { subject: 'p', predicate: 'address', object: { value: 'Calle del Albar 18, Fern Gallery, 12345 Monteclaro' } }] });
    expect((await w.claims(f.id)).map(c => c.predicate)).toContain('location');
    expect(JSON.stringify(await w.human.invoke('drive/graph-entities', {}))).toContain('Fern Gallery');
    expect(JSON.stringify(await w.human.invoke('drive/graph-suggestions', {}))).toContain('Fern Gallery');
  });
  it.each([true, false])('prefers an explicit address before a partial location (street first: %s)', async first => {
    const w = await world();
    const f = await w.upload('complete.txt');
    const address = { subject: 'p', predicate: 'address', object: { value: 'Calle del Albar 18, 12345 Monteclaro' } };
    const people = [entities[0]!, { ...entities[1]!, name: 'Calle del Albar 18' }];
    await w.record(f, { entities: people, claims: first ? [location, address] : [address, location] });
    const claims = await w.claims(f.id);
    expect(claims.map(triple)).toEqual(['Alba Fern address ' + address.object.value]);
    await w.decide(f.id, [claims[0]!.id], 'accept');
    const later = await w.upload('short.txt');
    expect(await w.record(later, { entities: people, claims: [location] })).toMatchObject({ suggested: 0 });
    expect(await w.claims(later.id)).toEqual([]);
    expect((await w.claims(f.id))[0]?.status).toBe('accepted');
  });
  it('corroborates exact street locations from a second document and a new version', async () => {
    const w = await world();
    const data = { entities: [entities[0]!, { ...entities[1]!, name: 'Calle del Albar 18' }], claims: [location] };
    const f = await w.upload('site.txt');
    await w.record(f, data);
    await w.decide(f.id, [(await w.claims(f.id))[0]!.id], 'accept');
    for (const extra of [await w.upload('copy.txt'), await w.upload('site.txt', 'revised')]) {
      expect(await w.record(extra, data)).toMatchObject({ corroborated: 1, suggested: 0 });
      expect((await w.claims(extra.id)).find(c => c.versionId === extra.versionId))
        .toMatchObject({ predicate: 'address', status: 'accepted', decidedBy: 'auto:corroborates' });
    }
  });
  it('reads an extracted street as a party address instead of a separate location', async () => {
    const w = await world();
    const f = await w.upload('street.txt');
    await w.record(f, { entities: [entities[0]!, { ...entities[1]!, name: 'Calle del Albar 18' }], claims: [location] });
    expect((await w.claims(f.id)).map(triple)).toEqual(['Alba Fern address Calle del Albar 18']);
  });
});

describe('grouped facts', () => {
  const subject = { kind: 'entity' as const, entity: { id: 'one', name: 'Jun Field', type: 'Person' as const, status: 'accepted' as const } };
  const claim: GraphClaim = {
    id: 'c', subject, predicate: 'telephone', object: { kind: 'value', valueKind: 'telephone', value: '+12025550129', display: '+12025550129' },
    fileId: 'f', fileName: 'one.pdf', versionId: 'v1', status: 'accepted', validTime: null,
    ingestTime: '2026-03-01', decidedAt: null, decidedBy: null, confidence: null, quote: null, extractedBy: 'test', replaces: [],
  };
  it('orders evidence by document date even when imported in reverse order', () => {
    const older = { ...claim, id: 'old', validTime: '2021-01-01' };
    const recent = { ...claim, id: 'new', validTime: '2024-01-01', ingestTime: '2025-01-01' };
    expect(groupFacts([claim, older, recent])[0]!.claims).toEqual([recent, older, claim]);
  });
  it('counts documents once, keeps every version, and orders normalized values by newest evidence', () => {
    const rows = Array.from({ length: 510 }, (_, i) => ({ ...claim, id: String(i), fileId: String(i) }));
    const newest = { ...claim, id: 'new', versionId: 'v2', fileId: '1', ingestTime: '2026-03-02',
      object: { kind: 'value' as const, valueKind: 'telephone' as const, value: '00 1 (202) 555-0129', display: '00 1 (202) 555-0129' } };
    const groups = groupFacts([...rows, newest]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.documents).toBe(510);
    expect(groups[0]!.claims).toHaveLength(511);
    expect(groups[0]!.claims[0]).toBe(newest);
  });
  it('folds address case and whitespace without mixing subjects, statuses, fields or different values', () => {
    const address = (value: string): GraphClaim => ({ ...claim, predicate: 'address', object: { kind: 'value', valueKind: 'text', value, display: value } });
    const first = address('Fir Lane');
    const groups = groupFacts([first, address('  FIR   LANE '), address('Fir Lane 2'),
      { ...first, status: 'superseded' }, { ...first, status: 'suggested' }, { ...first, predicate: 'location' },
      { ...first, subject: { ...subject, entity: { ...subject.entity, id: 'another' } } }]);
    expect(groups.map(g => g.claims.length)).toEqual([2, 1, 1, 1, 1, 1]);
  });
  it('bounds unauthorized file checks and resumes without disclosing a hidden subject or claim ID', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE TABLE graph_removals (entity_id PRIMARY KEY); CREATE TABLE graph_claims (subject_type, subject_id, id, status, file_id, predicate, object_kind, object_value);
        CREATE TABLE drive_files (id PRIMARY KEY, name, state); CREATE TABLE drive_folders (id PRIMARY KEY, path, restricted DEFAULT 0);
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 1000)
        INSERT INTO drive_files SELECT 'hidden-' || i, 'Private', 'live' FROM n;
        INSERT INTO drive_files VALUES ('visible', 'Public', 'live');
        INSERT INTO graph_claims SELECT 'document', id, 'claim-' || id, 'accepted', id, 'dateIssued', 'date', '2026-03-01' FROM drive_files; ALTER TABLE graph_claims ADD COLUMN object_entity_id; ALTER TABLE graph_claims ADD COLUMN decided_by; ALTER TABLE drive_files ADD COLUMN current_version_id;`);
      let checks = 0;
      const list = graphHandlers['drive/graph-entities'];
      const ctx = {
        sql: { query: (sql: string, args: string[]) => db.prepare(sql).all(...args) },
        check: async (_perm: string, file?: {entityId:string}) => {
          if (file && _perm === DRIVE_PERM.read) checks++;
          return { allowed: !file || file.entityId === 'visible' };
        },
      } as unknown as Parameters<typeof list>[0];
      const first = await list(ctx, { facts: 'document' });
      expect(checks).toBe(1000);
      expect(first).toMatchObject({ groups: [], scanLimited: true });
      expect(JSON.stringify(first)).not.toContain('hidden-');
      if (!('nextFacts' in first)) throw new Error('Missing continuation');
      const second = await list(ctx, { facts: 'document', afterFacts: first.nextFacts });
      expect(second).toMatchObject({ groups: [{ documents: 1, claims: [{ fileId: 'visible' }] }] });
      expect(checks).toBe(1001);
    } finally { db.close(); }
  });

  it('pages whole subjects, separates documents and drops trashed evidence from counts', async () => {
    const w = await world();
    const files = [await w.upload('a.pdf'), await w.upload('b.pdf'), await w.upload('c.pdf')];
    for (const [i, file] of files.entries()) {
      await w.record(file, { entities: [{ ref: 'p', type: 'Person', name: i === 2 ? 'Jules Lake' : 'Jun Field' }],
        claims: [{ subject: 'document', predicate: 'customer', object: { ref: 'p' } },
          { subject: 'p', predicate: 'email', object: { value: i === 2 ? 'lake@example.org' : 'jun@example.org' } }] });
      await w.decide(file.id, (await w.claims(file.id)).map(c => c.id), 'accept');
    }
    const page = (afterFacts?: string, facts = 'entity') =>
      w.human.invoke<{ groups: FactGroup[]; nextFacts?: string }>('drive/graph-entities', { facts, limit: 1, afterFacts });
    const first = await page();
    expect(first.nextFacts).toBeTruthy();
    const second = await page(first.nextFacts);
    expect(second.nextFacts).toBeUndefined();
    expect([...first.groups, ...second.groups].map(g => g.documents).sort()).toEqual([1, 2]);
    expect((await page(undefined, 'document')).groups[0]!.claims[0]!.subject.kind).toBe('document');
    await w.human.invoke('drive/trash-file', { fileId: files[0]!.id });
    const remaining = await page();
    const groups = [...remaining.groups, ...(await page(remaining.nextFacts)).groups];
    expect(groups.map(g => g.documents)).toEqual([1, 1]);
    expect(groups.flatMap(g => g.claims).some(c => c.fileId === files[0]!.id)).toBe(false);
    await expect(w.reader.invoke('drive/graph-entities', { facts: 'entity' })).rejects.toMatchObject({ code: 'permission_denied' });
  });
});

describe('graph suggestions', () => {
  it('counts all readable appearances of a qualified entity across a large directory', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE TABLE graph_removals (entity_id PRIMARY KEY); CREATE TABLE graph_claims (subject_type, subject_id, object_entity_id, file_id, predicate, status, version_id, decided_by);
        CREATE TABLE drive_files (id PRIMARY KEY, state, current_version_id); CREATE TABLE drive_folders (id PRIMARY KEY, path, restricted DEFAULT 0);
        CREATE TABLE graph_entities (id, type, name, name_key, status, merged_into);
        INSERT INTO graph_entities VALUES ('a','Place','Fir Park','fir park','accepted',NULL);
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 5003)
        INSERT INTO drive_files SELECT 'f' || i, 'live', 'v' FROM n;
        INSERT INTO graph_claims VALUES ('entity','a',NULL,'f1','address','accepted','v',NULL);
        INSERT INTO graph_claims SELECT 'document',id,'a',id,'mentions','suggested','v',NULL FROM drive_files;`);
      const list = graphHandlers['drive/graph-entities'];
      const ctx = {
        sql: { query: (sql: string, args: string[] = []) => db.prepare(sql).all(...args) },
        check: async (_perm: string, file?: {entityId:string}) => ({ allowed: file?.entityId !== 'f2' }),
      } as unknown as Parameters<typeof list>[0];
      expect(await list(ctx, {})).toMatchObject({ entities: [{ documents: 5002 }] });
    } finally { db.close(); }
  });

  it('preserves accepted and rejected mention history while hiding an existing open row', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE TABLE graph_removals (entity_id PRIMARY KEY); CREATE TABLE graph_claims (id, subject_type, subject_id, file_id, predicate, object_entity_id, status, quote, decided_by,
          version_id DEFAULT 'v', ingest_time DEFAULT '2026-03-19');
        CREATE TABLE drive_files (id, name, state, current_version_id DEFAULT 'v'); CREATE TABLE drive_folders (id PRIMARY KEY, path, restricted DEFAULT 0);
        CREATE TABLE graph_entities (id, type, name, status, merged_into, name_key);
        CREATE TABLE drive_contacts (id, deleted_at);
        INSERT INTO drive_files (id, name, state) VALUES ('doc', 'Guide.pdf', 'live');
        INSERT INTO graph_entities (id, type, name, status) VALUES ('a','Place','Fir Park','accepted'), ('b','Place','Elm Park','suggested'),
          ('c','Place','Oak Park','suggested');
        INSERT INTO graph_claims (id, subject_type, subject_id, file_id, predicate, object_entity_id, status, quote) VALUES ('1','document','doc','doc','mentions','a','accepted','Fir Park'),
          ('2','document','doc','doc','mentions','b','rejected','Elm Park'),
          ('3','document','doc','doc','mentions','c','suggested','Oak Park');`);
      const read = graphHandlers['drive/file-graph'];
      let canRead = true;
      const ctx = {
        sql: { query: (sql: string, args: string[] = []) => db.prepare(sql).all(...args) },
        check: async (_perm: string, file?: { entityId: string }) => ({ allowed: !file || canRead }),
      } as unknown as Parameters<typeof read>[0];
      const result = await read(ctx, { fileId: 'doc' });
      expect(result.claims.map(c => [c.status, c.quote])).toEqual([['accepted', 'Fir Park'], ['rejected', 'Elm Park']]);
      const list = () => graphHandlers['drive/graph-entities'](ctx, {});
      const view = (entityId: string, profile = false) => graphHandlers['drive/graph-entity'](ctx, { entityId, profile });
      expect(await list()).toMatchObject({ entities: [{ entity: { id: 'a' }, documents: 1 }] });
      expect(await view('a')).toMatchObject({ appearances: [{ id: '1' }], connections: [] });
      expect(await view('a', true)).toMatchObject({ claims: [{ id: '1', status: 'accepted' }] });
      for (const id of ['b', 'c']) await expect(view(id, true)).rejects.toMatchObject({ code: 'not_found' });
      canRead = false;
      expect(await list()).toMatchObject({ entities: [] });
      await expect(view('a')).rejects.toMatchObject({ code: 'not_found' });
      expect(db.prepare('SELECT * FROM graph_claims').all()).toHaveLength(3);
    } finally { db.close(); }
  });

  it('keeps old open mentions as readable documents, never decisions or standalone directory entries', async () => {
    const w = await world();
    const entities = [{ ref: 'p', type: 'Place', name: 'Birch Bay' }];
    const a = await w.upload('map.txt');
    const b = await w.upload('guide.txt');
    const list = async () =>
      (await w.human.invoke<{ entities: { entity: { id: string; status: string } }[] }>('drive/graph-entities', {})).entities;
    const queue = async () => (await w.human.invoke<{ claims: GraphClaim[] }>('drive/graph-suggestions', {})).claims;
    expect(
      await w.record(a, { entities, claims: [{ subject: 'document', predicate: 'mentions', object: { ref: 'p' }, confidence: 1 }] }),
    ).toMatchObject({ suggested: 0 });
    expect(await list()).toEqual([]);
    expect(await w.claims(a.id)).toEqual([]);
    expect(await queue()).toEqual([]);
    await w.record(b, { entities, claims: [{ subject: 'p', predicate: 'address', object: { value: '4 Fir Lane' } }] });
    const [item] = await list();
    expect(item).toMatchObject({ documents: 2 });
    expect(item!.entity.status).toBe('suggested');
    const profile = () =>
      w.human.invoke<{ claims: GraphClaim[]; appearances: GraphClaim[] }>('drive/graph-entity', {
        entityId: item!.entity.id,
        profile: true,
      });
    const view = await profile();
    expect(view.claims.map((c) => c.predicate)).toEqual(['address']);
    expect(view.appearances.map((c) => c.fileId).sort()).toEqual([a.id, b.id].sort());
    const old = view.appearances.find((c) => c.fileId === a.id)!;
    expect((await w.decide(a.id, [old.id], 'accept')).changed).toBe(0);
    expect((await queue()).map((c) => c.predicate)).toEqual(['address']);
    await w.human.invoke('drive/trash-file', { fileId: a.id });
    expect((await profile()).appearances.map((c) => c.fileId)).toEqual([b.id]);
  });

  it('keeps replacement labels from private sources out of a shared file', async () => {
    const w = await world();
    const old = await w.upload('private.txt'),
      fresh = await w.upload('shared.txt', 'x', w.shared.id);
    const proposal = (value: string) => ({
      entities: [{ ref: 'p', type: 'Person', name: 'Jun Field' }],
      claims: [{ subject: 'p', predicate: 'address', object: { value } }],
    });
    await w.record(old, proposal('1 Private Road'));
    await w.decide(
      old.id,
      (await w.claims(old.id)).map((c) => c.id),
      'accept',
    );
    await w.record(fresh, proposal('2 Public Road'));
    const view = await w.reader.invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId: fresh.id });
    expect(view.claims[0]).toMatchObject({ replaces: [], replacementUnavailable: true });
    expect(JSON.stringify(view)).not.toContain('1 Private Road');
    expect((await w.claims(fresh.id))[0]?.replaces).toEqual(['1 Private Road']);
  });

  it('refuses a grouped decision before changing the first file if the second is read-only', async () => {
    const w = await world();
    const files = [await w.upload('one.txt', 'x', w.shared.id), await w.upload('two.txt', 'x', w.shared.id)];
    const rows: GraphClaim[] = [];
    for (const f of files) {
      await w.record(f, {
        entities: [{ ref: 'p', type: 'Person', name: 'Jun Field' }],
        claims: [{ subject: 'p', predicate: 'email', object: { value: 'jun@example.org' } }],
      });
      rows.push(...(await w.claims(f.id)));
    }
    await w.allowWrite(files[0]!.id);
    const selection = reviewSelection(rows.map((c) => ({ ...c, canWrite: true })))!;
    await expect(w.reader.invoke('drive/decide-graph-claims', { ...selection, decision: 'reject' })).rejects.toMatchObject({
      code: 'permission_denied',
    });
    for (const f of files) expect((await w.claims(f.id))[0]?.status).toBe('suggested');
  });

  it.each(['accept', 'reject'])('can %s identical statements together, failing atomically on a stale source', async (decision) => {
    const w = await world();
    const proposal = {
      entities: [{ ref: 'p', type: 'Person', name: 'Jun Field' }],
      claims: [{ subject: 'p', predicate: 'address', object: { value: '3 Lime Walk' } }],
    };
    const a = await w.upload('first.txt'),
      b = await w.upload('second.txt');
    await w.record(a, proposal);
    await w.record(b, proposal);
    const selection = async () => {
      const { claims } = await w.human.invoke<{ claims: GraphClaim[] }>('drive/graph-suggestions', {});
      const groups = reviewGroups(claims);
      expect(groups).toHaveLength(1);
      expect(groups[0]).toHaveLength(2);
      return { ...reviewSelection(groups[0]!)!, decision };
    };
    const stale = await selection();
    const replaced = stale.sourceFiles[1] === a.id ? 'first.txt' : 'second.txt';
    const newer = await w.upload(replaced, 'changed');
    await expect(w.human.invoke('drive/decide-graph-claims', stale)).rejects.toMatchObject({ code: 'conflict' });
    expect((await w.claims(stale.fileId))[0]!.status).toBe('suggested');
    await w.record(newer, proposal);
    await expect(w.human.invoke('drive/decide-graph-claims', await selection())).resolves.toMatchObject({ changed: 2 });
    for (const f of [a, b]) expect((await w.claims(f.id))[0]!.status).toBe(decision === 'accept' ? 'accepted' : 'rejected');
  });

  it('refuses the whole reviewed batch if another writer changed what it would replace', async () => {
    const w = await world();
    const other = await w.secondWriter();
    const address = (value: string) => ({
      entities: [{ ref: 'p', type: 'Person', name: 'Ana López' }],
      claims: [{ subject: 'p', predicate: 'address', object: { value } }],
    });
    const first = await w.upload('old.txt'), next = await w.upload('proposal.txt'), concurrent = await w.upload('concurrent.txt');
    await w.record(first, address('1 Pine Road'));
    await w.decide(first.id, (await w.claims(first.id)).map(c => c.id), 'accept');
    const proposed = address('2 Pine Road');
    proposed.claims.push({ subject: 'p', predicate: 'email', object: { value: 'ana@example.org' } });
    await w.record(next, proposed);
    const top = await w.human.invoke<{ claims: GraphClaim[] }>('drive/graph-suggestions', { limit: 1 });
    expect(top.claims.map(c => c.predicate)).toEqual(['address']);
    const review = await w.claims(next.id);
    const email = review.find(c => c.predicate === 'email')!;
    const move = review.find(c => c.predicate === 'address')!;
    expect(move.replaces).toEqual(['1 Pine Road']);
    const request = { ...guarded(next.id, [email, move]), replaceCurrent: true };
    await w.record(concurrent, address('3 Pine Road'));
    await other.invoke('drive/decide-graph-claims', { ...guarded(concurrent.id, await w.claims(concurrent.id)), replaceCurrent: true });
    await expect(w.human.invoke('drive/decide-graph-claims', request)).rejects.toMatchObject({ code: 'conflict' });
    const refreshed = await w.claims(next.id);
    expect(refreshed.every(c => c.status === 'suggested')).toBe(true);
    expect(refreshed.find(c => c.id === move.id)?.replaces).toEqual(['3 Pine Road']);
    const selected = refreshed.filter(c => request.claimIds.includes(c.id));
    await expect(w.human.invoke('drive/decide-graph-claims', { ...guarded(next.id, selected), replaceCurrent: true })).resolves.toMatchObject({ changed: 2 });
  });

  it('checks the live file version even before extraction retires old suggestions', async () => {
    const w = await world();
    const file = await w.upload('invoice.pdf');
    await w.record(file, invoice);
    const request = guarded(file.id, await w.claims(file.id));
    await w.upload('invoice.pdf', 'revised');
    await expect(w.human.invoke('drive/decide-graph-claims', request)).rejects.toMatchObject({ code: 'conflict' });
    expect((await w.claims(file.id)).every(c => c.status === 'suggested')).toBe(true);
  });

  it('keeps extracted document values out of the queue, counts and stale review actions', async () => {
    const w = await world();
    const file = await w.upload('statement.pdf');
    const values = { identifier: 'INV-52', dateIssued: '2026-03-01', paymentDueDate: '2026-03-31', totalPaymentDue: '25.00 EUR' };
    const claims = Object.entries(values).map(([predicate, value]) => ({
      subject: 'document', predicate, object: { value }, quote: 'Source ' + value, confidence: 1,
    }));
    expect(await w.record(file, { entities: [], claims })).toMatchObject({ suggested: 0, dropped: 0 });
    const read = () => w.human.invoke<{ readings: DocumentReading[]; claims: GraphClaim[] }>('drive/file-graph', { fileId: file.id });
    const graph = await read();
    expect(graph.claims).toEqual([]);
    expect(graph.readings).toHaveLength(4);
    for (const [predicate, value] of Object.entries(values)) {
      expect(graph.readings).toContainEqual(expect.objectContaining({ predicate, value, quote: 'Source ' + value, versionId: file.versionId }));
    }
    expect(await w.human.invoke('drive/graph-suggestions', { limit: 1 })).toEqual({ claims: [] });
    await expect(w.reader.invoke('drive/file-graph', { fileId: file.id })).rejects.toMatchObject({ code: 'permission_denied' });
    const ids = graph.readings.map(r => r.id);
    expect((await w.decide(file.id, ids, 'accept')).changed).toBe(0);
    await expect(w.human.invoke('drive/decide-graph-claims', {
      fileId: file.id, claimIds: ids, expected: ids.map(() => '0'.repeat(64)), decision: 'reject',
    })).rejects.toMatchObject({ code: 'conflict' });
    expect(await read()).toEqual(graph);
    const mixed = await w.upload('mixed.pdf');
    await w.record(mixed, { entities: [{ ref: 'p', type: 'Person', name: 'Jun Field' }],
      claims: [...claims, { subject: 'p', predicate: 'email', object: { value: 'jun@example.org' } }] });
    const queue = await w.human.invoke<{ claims: GraphClaim[] }>('drive/graph-suggestions', { limit: 1 });
    expect(queue.claims.map(c => c.predicate)).toEqual(['email']);
    await w.upload('statement.pdf', 'replacement');
    expect((await read()).readings).toEqual([]);
  });

  it('separates existing open metadata from earlier decisions without rewriting evidence', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE TABLE graph_removals (entity_id PRIMARY KEY); CREATE TABLE graph_claims (id, subject_type, subject_id, file_id, predicate, object_kind, object_value, status, quote, version_id, decided_by);
        CREATE TABLE drive_files (id, name, state, current_version_id); CREATE TABLE drive_folders (id PRIMARY KEY, path, restricted DEFAULT 0);
        INSERT INTO drive_files VALUES ('doc','Receipt.pdf','live','v2');
        INSERT INTO graph_claims VALUES ('a','document','doc','doc','identifier','text','A','accepted','Number A','v1',NULL),
          ('b','document','doc','doc','identifier','text','B','rejected','Number B','v1',NULL),
          ('c','document','doc','doc','identifier','text','C','suggested','Number C','v2',NULL); ALTER TABLE graph_claims ADD COLUMN object_entity_id;`);
      const read = graphHandlers['drive/file-graph'];
      const ctx = {
        sql: { query: (sql: string, args: string[] = []) => db.prepare(sql).all(...args) },
        check: async () => ({ allowed: true }),
      } as unknown as Parameters<typeof read>[0];
      const result = await read(ctx, { fileId: 'doc' });
      expect(result.claims.map(c => [c.status, c.quote])).toEqual([['accepted', 'Number A'], ['rejected', 'Number B']]);
      expect(result.readings).toEqual([{ id: 'c', versionId: 'v2', predicate: 'identifier', value: 'C', quote: 'Number C' }]);
    } finally { db.close(); }
  });

  it('records what fits the vocabulary as suggestions and drops the rest', async () => {
    const w = await world();
    const file = await w.upload('factura.pdf');
    const result = await w.record(file, invoice);
    expect(result).toMatchObject({ suggested: 4, corroborated: 0, dropped: 3, entities: 2 });
    const list = await w.claims(file.id);
    expect(list.map(triple).sort()).toEqual([
      'Acme, S.L. es:nif B58818501',
      'Acme, S.L. vatID ESB58818501',
      'doc customer Canopy AB',
      'doc provider Acme, S.L.',
    ]);
    expect(list.every((c) => c.status === 'suggested' && c.validTime === '2026-10-01')).toBe(true);
    expect(list.find((c) => c.predicate === 'provider')).toMatchObject({ quote: 'Acme, S.L. — Factura', confidence: 0.95, extractedBy: 'test-model' });
  });

  it('drops a fact that only says the name again, and keeps an address that says more', async () => {
    const w = await world();
    const place = (address: string) => ({ entities: [{ ref: 'p', type: 'Place', name: 'Calle Mayor 3' }], claims: [{ subject: 'p', predicate: 'address', object: { value: address } }] });
    const echo = await w.upload('fuses.md');
    expect(await w.record(echo, place('CALLE MAYOR, 3.'))).toMatchObject({ suggested: 0, dropped: 1 });
    expect(await w.claims(echo.id)).toEqual([]);
    const fuller = await w.upload('deed.pdf');
    expect(await w.record(fuller, place('Calle Mayor 3, 29650 Mijas'))).toMatchObject({ suggested: 1, dropped: 0 });
  });

  it('refuses a reading of a version that is no longer current', async () => {
    const w = await world();
    const file = await w.upload('a.pdf');
    await w.upload('a.pdf', 'newer');
    await expect(w.record(file, invoice)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('matches an entity by its VAT id across documents, and by name otherwise', async () => {
    const w = await world();
    const a = await w.upload('a.pdf'), b = await w.upload('b.pdf');
    await w.record(a, invoice);
    const second = await w.record(b, {
      entities: [{ ref: 'x', type: 'Organization', name: 'ACME Servicios' }, { ref: 'y', type: 'Organization', name: 'canopy ab' }],
      claims: [
        { subject: 'x', predicate: 'vatID', object: { value: 'ESB58818501' } },
        { subject: 'document', predicate: 'provider', object: { ref: 'x' } },
        { subject: 'document', predicate: 'customer', object: { ref: 'y' } },
      ],
    });
    expect(second.entities).toBe(0);
    const ids = (await w.claims(b.id)).flatMap((c) => (c.object.kind === 'entity' ? [c.object.entity.name] : []));
    expect(ids.sort()).toEqual(['Acme, S.L.', 'Canopy AB']);
  });

  it('adds a mention for an entity the document names without a stronger tie', async () => {
    const w = await world();
    const file = await w.upload('minutes.pdf');
    await w.record(file, {
      entities: [{ ref: 'p', type: 'Person', name: 'Ana López' }, { ref: 'o', type: 'Organization', name: 'Acme' }],
      claims: [{ subject: 'p', predicate: 'worksFor', object: { ref: 'o' }, confidence: 0.7 }],
    });
    const claims = await w.claims(file.id);
    expect(claims.map(triple)).toEqual(['Ana López worksFor Acme']);
    const entityId = claims[0]!.subject.kind === 'entity' && claims[0]!.subject.entity.id;
    const profile = await w.human.invoke<{ appearances: GraphClaim[] }>('drive/graph-entity', { entityId, profile: true });
    expect(profile.appearances.map(triple)).toEqual(['doc mentions Ana López']);
  });

  it('accepting makes facts and real entities; the same statement elsewhere is corroboration, not a question', async () => {
    const w = await world();
    const a = await w.upload('a.pdf'), b = await w.upload('b.pdf');
    await w.record(a, invoice);
    const vat = (await w.claims(a.id)).find((c) => c.predicate === 'vatID')!;
    const accepted = await w.decide(a.id, [vat.id], 'accept');
    expect(accepted.changed).toBe(1);
    const after = accepted.claims.find((c) => c.id === vat.id)!;
    expect(after.status).toBe('accepted');
    expect(after.subject.kind === 'entity' && after.subject.entity.status).toBe('accepted');

    const again = await w.record(b, { entities: [{ ref: 'x', type: 'Organization', name: 'Acme' }], claims: [{ subject: 'x', predicate: 'vatID', object: { value: 'ESB58818501' } }] });
    expect(again).toMatchObject({ corroborated: 1 });
    expect((await w.claims(b.id)).find((c) => c.predicate === 'vatID')).toMatchObject({ status: 'accepted', decidedBy: 'auto:corroborates' });
  });

  it('does not ask again about a statement someone rejected', async () => {
    const w = await world();
    const a = await w.upload('a.pdf'), b = await w.upload('b.pdf');
    await w.record(a, invoice);
    const nif = (await w.claims(a.id)).find((c) => c.predicate === 'es:nif')!;
    await w.decide(a.id, [nif.id], 'reject');
    await w.record(b, { entities: [{ ref: 'x', type: 'Organization', name: 'Acme' }], claims: [{ subject: 'x', predicate: 'es:nif', object: { value: 'B58818501' } }] });
    expect((await w.claims(b.id)).find((c) => c.predicate === 'es:nif')).toMatchObject({ status: 'rejected', decidedBy: 'auto:rejected-before' });
  });

  it('a newer one-value claim says what it replaces, and supersedes it once accepted', async () => {
    const w = await world();
    const a = await w.upload('a.pdf'), b = await w.upload('b.pdf');
    const person = (address: string) => ({ entities: [{ ref: 'p', type: 'Person', name: 'Ana López' }], claims: [{ subject: 'p', predicate: 'address', object: { value: address } }] });
    await w.record(a, person('Calle Mayor 1, Madrid'));
    const old = (await w.claims(a.id)).find((c) => c.predicate === 'address')!;
    await w.decide(a.id, [old.id], 'accept');
    await w.record(b, person('Gran Vía 2, Madrid'));
    const fresh = (await w.claims(b.id)).find((c) => c.predicate === 'address')!;
    expect(fresh.replaces).toEqual(['Calle Mayor 1, Madrid']);
    await w.human.invoke('drive/decide-graph-claims', { ...guarded(b.id, [fresh]), replaceCurrent: true });
    // History, not deleted: no longer listed with the file's live claims.
    expect((await w.claims(a.id)).find((c) => c.id === old.id)).toBeUndefined();
    const entityId = old.subject.kind === 'entity' && old.subject.entity.id;
    const profile = await w.human.invoke<{claims: GraphClaim[]}>('drive/graph-entity', { entityId, profile: true });
    expect(profile.claims.find(c => c.id === old.id)?.status).toBe('superseded');
    expect(profile.claims.find(c => c.id === fresh.id)?.status).toBe('accepted');
  });

  it('a new version supersedes the open suggestions of the old one and keeps decisions', async () => {
    const w = await world();
    const v1 = await w.upload('a.pdf');
    await w.record(v1, invoice);
    const first = await w.claims(v1.id);
    const provider = first.find((c) => c.predicate === 'provider')!;
    await w.decide(v1.id, [provider.id], 'accept');
    const v2 = await w.upload('a.pdf', 'v2');
    await w.record(v2, { entities: [{ ref: 'e', type: 'Person', name: 'Bo' }], claims: [] });
    const now = await w.claims(v1.id);
    expect(now.filter((c) => c.status === 'suggested').map(triple)).toEqual([]);
    expect(now.find((c) => c.id === provider.id)?.status).toBe('accepted');
  });

  it('lists open suggestions by review priority, only from live files; a folder guest cannot ask', async () => {
    const w = await world();
    const gone = await w.upload('gone.pdf');
    const open = await w.upload('open.pdf', 'x', w.shared.id);
    await w.record(gone, { entities: [{ ref: 'a', type: 'Organization', name: 'Hidden Co' }], claims: [{ subject: 'document', predicate: 'provider', object: { ref: 'a' }, confidence: 0.99 }] });
    await w.record(open, {
      entities: [{ ref: 'b', type: 'Organization', name: 'Visible Co' }],
      claims: [{ subject: 'document', predicate: 'provider', object: { ref: 'b' }, confidence: 0.6 }, { subject: 'b', predicate: 'email', object: { value: 'hi@visible.co' }, confidence: 0.8 }],
    });
    const list = async () => (await w.human.invoke<{ claims: GraphClaim[] }>('drive/graph-suggestions', {})).claims;
    expect((await list())[0]?.predicate).toBe('email');
    await w.human.invoke('drive/trash-file', { fileId: gone.id });
    expect((await list()).map(triple)).toEqual(['Visible Co email hi@visible.co', 'doc provider Visible Co']);
    // Like search: asking across the space takes membership, not one shared folder.
    await expect(w.reader.invoke('drive/graph-suggestions', {})).rejects.toMatchObject({ code: 'permission_denied' });
    // The file it can read, it can read the graph of.
    expect((await w.reader.invoke<{ claims: GraphClaim[]; canWrite: boolean }>('drive/file-graph', { fileId: open.id })).canWrite).toBe(false);
  });

  it('an entity shows what live documents say about it and what it connects to through them', async () => {
    const w = await world();
    const inv = await w.upload('invoice.pdf');
    const memo = await w.upload('memo.pdf');
    await w.record(inv, invoice);
    await w.record(memo, {
      entities: [{ ref: 'p', type: 'Person', name: 'Ana López' }, { ref: 'o', type: 'Organization', name: 'Acme SL' }],
      claims: [{ subject: 'p', predicate: 'worksFor', object: { ref: 'o' } }],
    });
    await w.decide(inv.id, (await w.claims(inv.id)).map((c) => c.id), 'accept');
    await w.decide(memo.id, (await w.claims(memo.id)).map((c) => c.id), 'accept');
    const provider = (await w.claims(inv.id)).find((c) => c.predicate === 'provider')!;
    const acmeId = provider.object.kind === 'entity' ? provider.object.entity.id : '';
    const worksFor = (await w.claims(memo.id)).find((c) => c.predicate === 'worksFor')!;
    const anaId = worksFor.subject.kind === 'entity' ? worksFor.subject.entity.id : '';
    type View = { claims: GraphClaim[]; connections: { entity: { name: string }; depth: number; via: string[] }[] };
    const view = (entityId: string) => w.human.invoke<View>('drive/graph-entity', { entityId });

    const full = await view(acmeId);
    // Ana works there; Canopy AB is two hops away, through the invoice Acme issued to it.
    expect(full.connections.map((c) => [c.entity.name, c.depth, c.via])).toEqual([['Ana López', 1, ['worksFor']], ['Canopy AB', 2, ['provider', 'customer']]]);

    // A trashed memo takes what it said with it.
    await w.human.invoke('drive/trash-file', { fileId: memo.id });
    const after = await view(acmeId);
    expect(after.connections.map((c) => c.entity.name)).toEqual(['Canopy AB']);
    expect(after.claims.every((c) => c.fileId === inv.id)).toBe(true);
    await expect(view(anaId)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('merging entities', () => {
  type Summary = { entity: { id: string; name: string; type: string; status: string }; documents: number };
  type View = { entity: { id: string; name: string; status: string }; claims: GraphClaim[] };
  type Merged = { entity: { id: string; name: string; status: string }; merged: number; moved: number; superseded: number };
  const org = (ref: string, name: string) => ({ ref, type: 'Organization', name });

  async function setup() {
    const w = await world();
    const list = async () => (await w.human.invoke<{ entities: Summary[]; canMerge: boolean }>('drive/graph-entities', {}));
    const idOf = async (name: string) => (await list()).entities.find((e) => e.entity.name === name)!.entity.id;
    const view = (entityId: string) => w.human.invoke<View>('drive/graph-entity', { entityId });
    const merge = (entityId: string, mergeIds: string[]) => w.human.invoke<Merged>('drive/merge-graph-entities', { entityId, mergeIds });
    const acceptAll = async (fileId: string) => w.decide(fileId, (await w.claims(fileId)).filter((c) => c.status === 'suggested').map((c) => c.id), 'accept');
    return { ...w, list, idOf, view, merge, acceptAll };
  }

  it.each(['source', 'keeper'])('refuses a confirmed merge after a concurrent writer moved the %s', async (side) => {
    const w = await setup();
    const other = await w.secondWriter();
    const ids: string[] = [];
    for (const name of ['North Press', 'South Press', 'West Press']) {
      const file = await w.upload(name);
      await w.record(file, { entities: [org('x', name)], claims: [{ subject: 'document', predicate: 'provider', object: { ref: 'x' } }] });
      ids.push(await w.idOf(name));
    }
    const a = ids[0]!, b = ids[1]!, c = ids[2]!;
    const confirmed = { entityId: a, mergeIds: [b], strictIds: true };
    const moved = side === 'source' ? b : a;
    const untouched = side === 'source' ? a : b;
    const before = await w.view(untouched);
    const claim = (await w.view(moved)).claims[0]!;
    const decision = guarded(claim.fileId, await w.claims(claim.fileId));
    await other.invoke('drive/merge-graph-entities', { entityId: c, mergeIds: [moved], strictIds: true });
    const combined = await w.view(c);
    await expect(w.human.invoke('drive/merge-graph-entities', confirmed)).rejects.toMatchObject({ code: 'conflict' });
    await expect(w.human.invoke('drive/decide-graph-claims', decision)).rejects.toMatchObject({ code: 'conflict' });
    expect(await w.view(untouched)).toEqual(before);
    expect(await w.view(c)).toEqual(combined);
  });

  it('lists the entities the caller’s documents name, with how many documents', async () => {
    const w = await setup();
    const a = await w.upload('a.pdf'), b = await w.upload('b.pdf');
    await w.record(a, invoice);
    await w.record(b, { entities: [org('x', 'Acme, S.L.')], claims: [{ subject: 'document', predicate: 'provider', object: { ref: 'x' } }] });
    const got = await w.list();
    expect(got.canMerge).toBe(true);
    expect(got.entities.map((e) => [e.entity.name, e.documents])).toEqual([['Acme, S.L.', 2], ['Canopy AB', 1]]);
    // Like suggestions: a folder guest cannot list the space.
    await expect(w.reader.invoke('drive/graph-entities', {})).rejects.toMatchObject({ code: 'permission_denied' });
  });

  it('moves everything said about the merged entity, and its name finds the one kept from then on', async () => {
    const w = await setup();
    const a = await w.upload('a.pdf'), b = await w.upload('b.pdf');
    await w.record(a, invoice);
    await w.acceptAll(a.id);
    await w.record(b, {
      entities: [org('x', 'ACME Servicios'), { ref: 'p', type: 'Person', name: 'Ana López' }],
      claims: [{ subject: 'document', predicate: 'customer', object: { ref: 'x' } }, { subject: 'p', predicate: 'worksFor', object: { ref: 'x' } }],
    });
    const acme = await w.idOf('Acme, S.L.'), servicios = await w.idOf('ACME Servicios');
    const result = await w.merge(acme, [servicios]);
    expect(result).toMatchObject({ entity: { id: acme, name: 'Acme, S.L.', status: 'accepted' }, merged: 1, moved: 2, superseded: 0 });

    expect((await w.list()).entities.map((e) => e.entity.name)).toEqual(['Acme, S.L.', 'Canopy AB', 'Ana López']);
    expect((await w.claims(b.id)).map(triple).sort()).toEqual(['Ana López worksFor Acme, S.L.', 'doc customer Acme, S.L.']);
    // An old link lands on the one kept.
    expect((await w.view(servicios)).entity.id).toBe(acme);

    // The next document naming the merged one does not bring the duplicate back.
    const c = await w.upload('c.pdf');
    const again = await w.record(c, { entities: [org('y', 'Acme Servicios')], claims: [{ subject: 'document', predicate: 'provider', object: { ref: 'y' } }] });
    expect(again.entities).toBe(0);
    expect((await w.claims(c.id)).map(triple)).toEqual(['doc provider Acme, S.L.']);
  });

  it('settles what the merge made odd: an entity related to itself, a statement twice, a question already answered', async () => {
    const w = await setup();
    const a = await w.upload('a.pdf'), b = await w.upload('b.pdf');
    await w.record(a, { entities: [org('o', 'Acme')], claims: [{ subject: 'o', predicate: 'telephone', object: { value: '+34 600 123 456' } }] });
    await w.acceptAll(a.id);
    await w.record(b, {
      entities: [org('g', 'Acme Group'), org('o', 'Acme')],
      claims: [
        { subject: 'o', predicate: 'parentOrganization', object: { ref: 'g' } },
        { subject: 'g', predicate: 'telephone', object: { value: '+34 600 123 456' } },
      ],
    });
    const acme = await w.idOf('Acme'), group = await w.idOf('Acme Group');
    const result = await w.merge(acme, [group]);
    // "Acme is part of Acme", and b's two mentions now name one entity.
    expect(result.superseded).toBe(2);
    const now = await w.claims(b.id);
    expect(now.map(triple).sort()).toEqual(['Acme telephone +34600123456']);
    // The same phone was already accepted from a: corroboration, not a question.
    expect(now.find((c) => c.predicate === 'telephone')).toMatchObject({ status: 'accepted', decidedBy: 'auto:corroborates' });
  });

  it('keeps the latest of two accepted one-value facts, the other as history', async () => {
    const w = await setup();
    const a = await w.upload('a.pdf'), b = await w.upload('b.pdf');
    await w.record(a, { validTime: '2026-01-01', entities: [org('o', 'Acme')], claims: [{ subject: 'o', predicate: 'address', object: { value: 'Calle Mayor 1, Madrid' } }] });
    await w.record(b, { validTime: '2026-06-01', entities: [org('o', 'Acme Iberia')], claims: [{ subject: 'o', predicate: 'address', object: { value: 'Gran Vía 2, Madrid' } }] });
    await w.acceptAll(a.id); await w.acceptAll(b.id);
    const acme = await w.idOf('Acme');
    await w.merge(acme, [await w.idOf('Acme Iberia')]);
    const facts = (await w.view(acme)).claims.filter((c) => c.predicate === 'address');
    expect(facts.map((c) => [c.object.kind === 'value' && c.object.display, c.status])).toEqual([['Gran Vía 2, Madrid', 'accepted']]);
  });

  it('refuses two accepted VAT numbers, two kinds, nothing to merge, and a caller who cannot write the space', async () => {
    const w = await setup();
    const a = await w.upload('a.pdf'), b = await w.upload('b.pdf', 'x', w.shared.id);
    await w.record(a, { entities: [org('o', 'Acme'), { ref: 'p', type: 'Person', name: 'Ana López' }], claims: [{ subject: 'o', predicate: 'vatID', object: { value: 'ESB58818501' } }, { subject: 'p', predicate: 'worksFor', object: { ref: 'o' } }] });
    await w.record(b, { entities: [org('o', 'Acme Iberia')], claims: [{ subject: 'o', predicate: 'vatID', object: { value: 'ESA58818501' } }] });
    const acme = await w.idOf('Acme'), iberia = await w.idOf('Acme Iberia'), ana = await w.idOf('Ana López');

    // Two VAT numbers someone accepted are two companies.
    await w.acceptAll(a.id); await w.acceptAll(b.id);
    await expect(w.merge(acme, [iberia])).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('have different VAT number') });
    await expect(w.merge(acme, [ana])).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(w.merge(acme, [acme])).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(w.merge(acme, ['nope'])).rejects.toMatchObject({ code: 'not_found' });
    await expect(w.reader.invoke('drive/merge-graph-entities', { entityId: iberia, mergeIds: [acme] })).rejects.toMatchObject({ code: 'permission_denied' });
    // Refused means untouched.
    expect((await w.list()).entities).toHaveLength(3);
  });
});

describe('address spellings', () => {
  const operation = 'drive/manage-address-aliases';
  const first = 'Calle del Albar 18 12345 Monteclaro', second = 'CL Albar 18 12345 Monteclaro';
  const preferred = 'Calle Álbar 18, 12345 Monteclaro';
  async function setup() {
    const w = await world();
    const add = async (name:string, value:string, shared=false, date='2025-01-01') => {
      const file = await w.upload(ulid()+'.txt','x',shared ? w.shared.id : ROOT_FOLDER_ID);
      await w.record(file,{validTime:date,entities:[{ref:'p',type:'Person',name}],
        claims:[{subject:'p',predicate:'address',object:{value}}]});
      return (await w.claims(file.id))[0]!;
    };
    const accepted = async (c:GraphClaim) => {
      await w.human.invoke('drive/decide-graph-claims',guarded(c.fileId,[c]));
      return (await w.claims(c.fileId))[0]!;
    };
    const a = await accepted(await add('Alba Fern',first,true));
    const b = await add('Alba Fern',second);
    const link = {edit:{action:'link',anchor:a.id,revision:a.addressGroup!.revision,preferred,
      sources:[{id:b.id,expected:b.reviewToken!,revision:b.addressGroup!.revision}]}};
    const run = (input:unknown) => w.human.invoke<{changeId:string;revision:string}>(operation,input);
    return {...w,add,accepted,a,b,link,run};
  }
  it('blocks earlier for a pending equivalent spelling, including a link to the current group', async () => {
    const w = await setup();
    await expect(w.run({ edit: { ...w.link.edit, earlier: true } })).rejects.toMatchObject({ code: 'conflict' });
    const waiting = await w.add('Alba Fern', second);
    await w.run(w.link);
    const [linked] = await w.claims(w.b.fileId);
    await w.human.invoke('drive/correct-graph-fact', {
      fileId: w.b.fileId, edit: { action: 'source', claimId: linked!.id, expected: linked!.editToken },
    });
    const pending = (await w.claims(waiting.fileId))[0]!;
    expect(pending).toMatchObject({ status: 'suggested', matchesCurrent: true, replaces: [] });
    expect(reviewOptions(pending).earlier).toBe(false);
    await expect(w.human.invoke('drive/decide-graph-claims', {
      ...guarded(pending.fileId, [pending]), decision: 'earlier',
    })).rejects.toMatchObject({ code: 'conflict' });
    const revision = pending.addressGroup!.revision;
    await expect(w.run({ edit: { action: 'link', anchor: pending.id, revision, preferred, earlier: true,
      sources: [{ id: pending.id, expected: pending.reviewToken, revision }] } })).rejects.toMatchObject({ code: 'conflict' });
    expect((await w.claims(waiting.fileId))[0]?.status).toBe('suggested');
  });

  it.each([true, false])('checks unreadable accepted addresses against the linked group (matches %s)', async matches => {
    const w = await setup();
    const accepted = await w.accepted(await w.add('Elm Dale', first));
    const hidden = await w.add('Elm Dale', first);
    if (!matches) w.database().prepare('UPDATE graph_claims SET object_value=? WHERE id=?').run('Juniper Road 72', hidden.id);
    await w.human.invoke('drive/trash-file', { fileId: hidden.fileId });
    const waiting = await w.add('Elm Dale', second);
    await w.run(w.link);
    const [result] = await w.claims(waiting.fileId);
    expect(result?.subject).toEqual(accepted.subject);
    expect(result?.status).toBe(matches ? 'accepted' : 'suggested');
  });

  it('corrects and adds linked spellings with undo but rejects an unrelated address', async () => {
    const w = await setup();
    await w.run(w.link);
    const original = (await w.claims(w.b.fileId))[0]!;
    const subject = { kind: 'existing', id: original.subject.kind === 'entity' ? original.subject.entity.id : '' };
    const fact = (value: string) => ({
      subject, predicate: 'address', object: { kind: 'value', value }, validTime: '2024-03-15',
    });
    const correct = (fileId: string, edit: unknown) =>
      w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId, edit });
    const change = { action: 'change', claimId: original.id, versionId: original.versionId, expected: original.editToken };
    const unrelated = fact('Juniper Road 72');
    await expect(correct(original.fileId, { ...change, fact: unrelated })).rejects.toMatchObject({ code: 'conflict' });
    const changed = await correct(original.fileId, { ...change, fact: fact(second) });
    const current = async () => (await w.claims(original.fileId)).find(c => c.status === 'accepted');
    expect(await current()).toMatchObject({ validTime: '2024-03-15', addressGroup: { preferred } });
    await correct(original.fileId, { action: 'undo', groupId: changed.undoId });
    expect(await current()).toMatchObject({ id: original.id, validTime: original.validTime, addressGroup: { preferred } });

    const third = await w.upload('third.txt');
    const add = { action: 'add', versionId: third.versionId };
    await expect(correct(third.id, { ...add, fact: unrelated })).rejects.toMatchObject({ code: 'conflict' });
    for (const spelling of [first, second]) {
      const result = await correct(third.id, { ...add, fact: fact(spelling) });
      expect(await w.claims(third.id)).toMatchObject([{ status: 'accepted', addressGroup: { preferred } }]);
      await correct(third.id, { action: 'undo', groupId: result.undoId });
      expect(await w.claims(third.id)).toEqual([]);
    }
    expect(await current()).toMatchObject({ id: original.id, addressGroup: { preferred } });
  });

  it('uses any surviving readable spelling, across people and after trash and physical deletion',async()=>{
    const w = await setup();
    const other = await w.accepted(await w.add('Jun Brook',first));
    const waiting = await w.add('Jun Brook',second);
    await expect(w.reader.invoke(operation,w.link)).rejects.toMatchObject({code:'permission_denied'});
    await expect(w.run({edit:{...w.link.edit,sources:[{...w.link.edit.sources[0],expected:'stale'}]}})).rejects.toMatchObject({code:'conflict'});
    await w.run(w.link);
    expect((await w.claims(waiting.fileId))[0]).toMatchObject({status:'accepted',decidedBy:'auto:corroborates',subject:other.subject});
    expect((await w.claims(w.a.fileId))[0]?.addressGroup?.preferred).toBe(preferred);
    const restricted = await w.reader.invoke<{claims:GraphClaim[]}>('drive/file-graph',{fileId:w.a.fileId});
    expect(restricted.claims[0]?.addressGroup?.spellings).toEqual([first]);
    expect(JSON.stringify(restricted)).not.toContain(second);
    await w.human.invoke('drive/trash-file',{fileId:w.a.fileId});
    expect((await w.claims(other.fileId))[0]?.addressGroup?.preferred).toBe(preferred);
    const db = w.database();
    db.prepare('DELETE FROM graph_claims WHERE file_id=?').run(w.a.fileId);
    db.prepare('DELETE FROM drive_file_versions WHERE file_id=?').run(w.a.fileId);
    db.prepare('DELETE FROM drive_files WHERE id=?').run(w.a.fileId);
    expect((await w.claims(other.fileId))[0]?.addressGroup?.preferred).toBe(preferred);
    expect(await w.add('Jun Brook',second)).toMatchObject({status:'accepted',addressGroup:{preferred}});
    expect(await w.add('Sage Lake',second)).toMatchObject({status:'suggested',addressGroup:{preferred}});
  });
  it('preserves both accepted spellings through a merge and repeated extraction of a new version',async()=>{
    const w=await setup();
    await w.run(w.link);
    const duplicate=await w.accepted(await w.add('A Fern',second));
    const id=(c:GraphClaim)=>c.subject.kind==='entity'?c.subject.entity.id:'';
    await w.human.invoke('drive/merge-graph-entities',{entityId:id(w.a),mergeIds:[id(duplicate)]});
    for(const c of [w.a,w.b,duplicate]) expect((await w.claims(c.fileId))[0]).toMatchObject({status:'accepted',addressGroup:{preferred}});
    const file=await w.upload(w.a.fileName!,'revised',w.shared.id);
    for(let i=0;i<2;i++) await w.record(file,{entities:[{ref:'p',type:'Person',name:'Alba Fern'}],
      claims:[{subject:'p',predicate:'address',object:{value:second}}]});
    const rows=(await w.claims(file.id)).filter(c=>c.versionId===file.versionId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({status:'accepted',addressGroup:{preferred}});
  });
  it('corroborates a returning address when a merged suggestion uses a linked spelling', async () => {
    const w = await setup();
    await w.run(w.link);
    const past = await w.add('Willow Reed', first, false, '2020-01-01');
    await w.human.invoke('drive/decide-graph-claims', { ...guarded(past.fileId, [past]), decision: 'earlier' });
    const current = await w.accepted(await w.add('Willow Reed', first, false, '2024-01-01'));
    const copy = await w.add('W. Reed', second, false, '2019-01-01');
    expect(copy.status).toBe('suggested');
    if (current.subject.kind !== 'entity' || copy.subject.kind !== 'entity') throw Error('missing person');
    await w.human.invoke('drive/merge-graph-entities', {
      entityId: current.subject.entity.id, mergeIds: [copy.subject.entity.id],
    });
    expect((await w.claims(copy.fileId))[0]).toMatchObject({
      status: 'accepted', decidedBy: 'auto:corroborates', subject: current.subject,
    });
    expect((await w.claims(current.fileId))[0]?.status).toBe('accepted');
    expect((await w.claims(past.fileId))[0]?.decidedBy).toMatch(/^earlier:/);
  });

  it('uses the newest human date across linked historical spellings without a current address',async()=>{
    const w=await setup();
    const a=await w.add('Wren Holt','Calle del Prado 9',false,'2020-01-01');
    const b=await w.add('Wren Holt','C/ Prado 9',false,'2021-01-01');
    await w.run({edit:{action:'link',earlier:true,anchor:a.id,revision:a.addressGroup!.revision,
      preferred:'Calle Prado 9',sources:[a,b].map(c=>({id:c.id,expected:c.reviewToken,revision:c.addressGroup!.revision}))}});
    expect(await w.add('Wren Holt','Calle del Prado 9',false,'2021-01-01')).toMatchObject({decidedBy:'auto:earlier'});
    expect(await w.add('Wren Holt','C/ Prado 9',false,'2021-01-02')).toMatchObject({status:'suggested'});
  });
  it('links earlier variants without replacing current or suppressing a later move back',async()=>{
    const w=await setup();
    const old=await w.add('Alba Fern','Calle del Prado 9',false,'2020-01-01');
    const copy=await w.add('Alba Fern','C/ Prado 9',false,'2021-01-01');
    await w.run({edit:{action:'link',earlier:true,anchor:old.id,revision:old.addressGroup!.revision,
      preferred:'Calle Prado 9',sources:[old,copy].map(c=>({id:c.id,expected:c.reviewToken,revision:c.addressGroup!.revision}))}});
    expect((await w.claims(w.a.fileId))[0]?.status).toBe('accepted');
    expect((await w.claims(copy.fileId))[0]?.status).toBe('superseded');
    expect(await w.add('Alba Fern','C/ Prado 9',false,'2018-01-01')).toMatchObject({decidedBy:'auto:earlier'});
    expect(await w.add('Alba Fern','C/ Prado 9',false,'2026-01-01')).toMatchObject({status:'suggested'});
  });
  it('never copies a private spelling to a public label',async()=>{
    const w=await setup();
    await w.run({edit:{...w.link.edit,preferred:second}});
    const fileId=w.a.fileId;
    const restricted=await w.reader.invoke<{claims:GraphClaim[]}>('drive/file-graph',{fileId});
    expect(JSON.stringify(restricted)).not.toContain(second);
    expect(restricted.claims[0]?.addressGroup?.preferred).toBe(first);
  });
  it('requires explicit number differences and refuses stale undo after a later label edit',async()=>{
    const w=await setup();
    const edit={...w.link.edit,preferred:'Calle del Albar 19 12345 Monteclaro'};
    await expect(w.run({edit})).rejects.toMatchObject({code:'conflict'});
    expect((await w.claims(w.b.fileId))[0]?.status).toBe('suggested');
    const link=await w.run({edit:{...edit,confirmDifferences:true}});
    const row=(await w.claims(w.a.fileId))[0]!;
    await w.run({edit:{action:'label',anchor:row.id,revision:row.addressGroup!.revision,preferred,sources:[]}});
    await expect(w.run({edit:{action:'undo',...link}})).rejects.toMatchObject({code:'conflict'});
  });
  it('undoes a label chosen from a different source spelling', async () => {
    const w = await setup();
    await w.run(w.link);
    const row = (await w.claims(w.a.fileId))[0]!;
    const label = await w.run({ edit: { action: 'label', anchor: row.id, revision: row.addressGroup!.revision,
      preferred: second, sources: [] } });
    expect((await w.claims(row.fileId))[0]?.addressGroup?.preferred).toBe(second);
    await w.run({ edit: { action: 'undo', ...label } });
    expect((await w.claims(row.fileId))[0]?.addressGroup?.preferred).toBe(preferred);
  });
  it('lets the editor undo unlinking another writer’s spelling from a third anchor', async () => {
    const w = await setup();
    await w.run(w.link);
    const third = 'C/ Albar 18 12345 Monteclaro';
    const c = await w.add('Alba Fern', third);
    const row = (await w.claims(w.a.fileId))[0]!;
    await w.run({ edit: { action: 'link', anchor: row.id, revision: row.addressGroup!.revision, preferred,
      sources: [{ id: c.id, expected: c.reviewToken, revision: c.addressGroup!.revision }] } });
    const editor = await w.secondWriter();
    const b = (await w.claims(w.b.fileId))[0]!;
    const split = await editor.invoke<{changeId:string;revision:string}>(operation, { edit: { action: 'unlink',
      anchor: b.id, revision: b.addressGroup!.revision, spelling: third, sources: [] } });
    expect((await w.claims(c.fileId))[0]?.addressGroup?.spellings).toEqual([third]);
    await expect(w.run({ edit: { action: 'undo', ...split } })).rejects.toMatchObject({code:'conflict'});
    await editor.invoke(operation, { edit: { action: 'undo', ...split } });
    expect((await w.claims(c.fileId))[0]?.addressGroup?.spellings).toHaveLength(3);
  });
  it('does not retire live evidence when a newer trashed row uses the same literal during a merge', async () => {
    const w = await setup();
    await w.run(w.link);
    const duplicate = await w.accepted(await w.add('A Fern',first));
    const gone = await w.add('Alba Fern',first,false,'2027-01-01');
    await w.human.invoke('drive/trash-file',{fileId:gone.fileId});
    const id = (c:GraphClaim) => c.subject.kind === 'entity' ? c.subject.entity.id : '';
    await w.human.invoke('drive/merge-graph-entities',{entityId:id(w.a),mergeIds:[id(duplicate)]});
    for (const c of [w.a,w.b,duplicate]) expect((await w.claims(c.fileId))[0]?.status).toBe('accepted');
  });
  it('blocks readable outside spellings and labels before linking, ignoring unavailable sources', async () => {
    const w = await setup();
    await w.run(w.link);
    const b = await w.accepted(await w.add('Sky Shore', 'Lane Birch 18 12345'));
    const c = await w.add('Sky Shore', 'Birch Lane 18 12345');
    const link = (label: string) => w.run({ edit: {
      action: 'link', anchor: b.id, revision: b.addressGroup!.revision, preferred: label,
      sources: [{ id: c.id, expected: c.reviewToken, revision: c.addressGroup!.revision }],
    } });
    for (const label of [first, second, preferred]) {
      await expect(link(label)).rejects.toMatchObject({ code: 'conflict' });
      expect((await w.claims(c.fileId))[0]).toMatchObject({ status: 'suggested', addressGroup: c.addressGroup });
    }
    await w.human.invoke('drive/trash-file', { fileId: w.a.fileId });
    await link(preferred);
    expect((await w.claims(c.fileId))[0]).toMatchObject({ status: 'accepted', addressGroup: { preferred } });
  });

  it('links separated accepted spellings again with fresh profile credentials', async () => {
    const w = await setup();
    await w.run(w.link);
    const entityId = w.a.subject.kind === 'entity' ? w.a.subject.entity.id : '';
    const profile = async () => (await w.human.invoke<{claims: GraphClaim[]}>(
      'drive/graph-entity', { entityId, profile: true })).claims;
    const joined = (await profile())[0]!;
    await w.run({edit:{action:'unlink',anchor:joined.id,revision:joined.addressGroup!.revision,spelling:second,sources:[]}});
    const rows = await profile();
    expect(rows).toHaveLength(2);
    const anchor = rows[0]!;
    const sources = rows.map(c => ({id:c.id,expected:c.reviewToken,revision:c.addressGroup!.revision}));
    const edit = {action:'link',anchor:anchor.id,revision:anchor.addressGroup!.revision,preferred,sources};
    await expect(w.run({edit:{...edit,revision:joined.addressGroup!.revision}})).rejects.toMatchObject({code:'conflict'});
    await w.run({edit});
    for (const c of await profile()) expect(c).toMatchObject({status:'accepted',addressGroup:{preferred,spellings:[first,second].sort()}});
  });

  it('splits and restores a group without deleting original text, and undoes the original link',async()=>{
    const w = await setup();
    const link = await w.run(w.link);
    const row = (await w.claims(w.a.fileId))[0]!;
    expect(row.object).toMatchObject({value:first});
    const split = await w.run({edit:{action:'unlink',anchor:row.id,revision:row.addressGroup!.revision,spelling:second,sources:[]}});
    expect((await w.claims(w.b.fileId))[0]).toMatchObject({status:'accepted',addressGroup:{spellings:[second]}});
    await w.run({edit:{action:'undo',...split}});
    expect((await w.claims(w.b.fileId))[0]?.addressGroup?.preferred).toBe(preferred);
    await w.run({edit:{action:'undo',...link}});
    expect((await w.claims(w.b.fileId))[0]).toMatchObject({status:'suggested',addressGroup:{spellings:[second]}});
  });
});

it('assigns a title only to employment confirmed for that person and version, and keeps independent titles',async()=>{
  const w=await world();
  for(const [company,title] of [['Fern Studio','Curator'],['Juniper Works','Designer']] as const){
    const f=await w.upload(company+'.txt');
    await w.record(f,{entities:[{ref:'p',type:'Person',name:'Alba Fern'},{ref:'o',type:'Organization',name:company},
      {ref:'q',type:'Person',name:'Jun Brook'}],claims:[
      {subject:'p',predicate:'jobTitle',object:{value:title}},
      {subject:'p',predicate:'worksFor',object:{ref:'o'}},
      {subject:'q',predicate:'worksFor',object:{ref:'o'}}]});
    const rows=await w.claims(f.id);
    await w.human.invoke('drive/decide-graph-claims',guarded(f.id,rows));
    const accepted=await w.claims(f.id);
    const job=accepted.find(c=>c.predicate==='jobTitle')!;
    const assign=(name:string)=>w.human.invoke('drive/correct-graph-fact',{fileId:f.id,
      edit:{action:'employer',claimId:job.id,expected:job.editToken,evidence:accepted.find(c=>triple(c)===name+' worksFor '+company)!.id}});
    await expect(assign('Jun Brook')).rejects.toMatchObject({code:'conflict'});
    await assign('Alba Fern');
    expect((await w.claims(f.id)).find(c=>c.id===job.id)?.employer?.name).toBe(company);
  }
  expect(w.database().prepare("SELECT id FROM graph_claims WHERE status='accepted' AND predicate='jobTitle'").all()).toHaveLength(2);
});

it('refuses a second current job title when assigning or clearing the employer', async () => {
  const w = await world();
  async function create(title: string, shared = false) {
    const file = await w.upload(title + '.txt', 'x', shared ? w.shared.id : ROOT_FOLDER_ID);
    await w.record(file, { entities: [{ref:'p',type:'Person',name:'Alba Fern'}, {ref:'o',type:'Organization',name:'Fern Studio'}],
      claims: [{subject:'p',predicate:'jobTitle',object:{value:title}}, {subject:'p',predicate:'worksFor',object:{ref:'o'}}] });
    const pending = (await w.claims(file.id)).filter(c => c.status === 'suggested');
    await w.human.invoke('drive/decide-graph-claims', guarded(file.id,pending));
    return file.id;
  }
  async function assign(fileId: string, clear = false, replaceTitles?: {id:string;expected:string}[]) {
    const rows = await w.claims(fileId);
    const title = rows.find(c => c.predicate === 'jobTitle')!;
    return w.human.invoke<{undoId:string}>('drive/correct-graph-fact', {fileId, edit: {action:'employer',claimId:title.id,
      expected:title.editToken,replaceTitles,evidence:clear ? null : rows.find(c => c.predicate === 'worksFor')!.id}});
  }
  const first = await create('Curator');
  await assign(first);
  const next = await create('Director', true);
  await w.allowWrite(next);
  const rows = await w.claims(next);
  const role = rows.find(c => c.predicate === 'jobTitle')!;
  const input = {fileId: next, edit: {action:'employer',claimId:role.id,expected:role.editToken,
    evidence:rows.find(c=>c.predicate==='worksFor')!.id}};
  const unavailable = {code:'conflict',message:'A competing title has evidence you cannot read or that is no longer available. This assignment cannot be saved.'};
  await expect(w.reader.invoke('drive/correct-graph-fact',input)).rejects.toMatchObject(unavailable);
  await expect(assign(next)).rejects.toMatchObject({code:'conflict'});
  await expect(assign(first,true)).rejects.toMatchObject({code:'conflict'});
  expect((await w.claims(first)).find(c => c.predicate === 'jobTitle')?.employer?.name).toBe('Fern Studio');
  expect((await w.claims(next)).find(c => c.predicate === 'jobTitle')?.employer).toBeUndefined();
  const prior = (await w.claims(first)).find(c => c.predicate === 'jobTitle')!;
  await expect(assign(next,false,[{id:prior.id,expected:'stale'}])).rejects.toMatchObject({code:'conflict'});
  const promotion = await assign(next,false,[{id:prior.id,expected:prior.editToken!}]);
  expect(w.database().prepare('SELECT status FROM graph_claims WHERE id=?').get(prior.id)).toMatchObject({status:'superseded'});
  expect((await w.claims(next)).find(c => c.predicate === 'jobTitle')?.employer?.name).toBe('Fern Studio');
  const previousLink=(await w.claims(first)).find(c=>c.predicate==='worksFor')!;
  const removed = await w.human.invoke<{undoId:string}>('drive/correct-graph-fact',{fileId:first,edit:{
    action:'source',claimId:previousLink.id,expected:previousLink.editToken}});
  const undo = () => w.human.invoke('drive/correct-graph-fact',{fileId:next,edit:{action:'undo',groupId:promotion.undoId}});
  await expect(undo()).rejects.toMatchObject({code:'conflict'});
  await w.human.invoke('drive/correct-graph-fact',{fileId:first,edit:{action:'undo',groupId:removed.undoId}});
  await undo();
  expect((await w.claims(first)).find(c=>c.id===prior.id)).toMatchObject({status:'accepted',employer:{name:'Fern Studio'}});
  await w.human.invoke('drive/trash-file',{fileId:first});
  await expect(w.human.invoke('drive/correct-graph-fact',input)).rejects.toMatchObject(unavailable);
  expect((await w.claims(next)).find(c=>c.predicate==='jobTitle')?.employer).toBeUndefined();
});

it.each(['Person','Organization','Person with both assigned'])('keeps job assignments when the losing %s has duplicate evidence', async scenario => {
  const type = scenario === 'Organization' ? 'Organization' : 'Person';
  const w = await world();
  const f = await w.upload('staff.txt');
  const person = type === 'Person';
  await w.record(f, {entities:[
    {ref:'p',type:'Person',name:'Alba Fern'}, {ref:'o',type:'Organization',name:'Fern Studio'},
    {ref:'copy',type,name:person?'A. Fern':'Fern Studios'}],
    claims:[
      {subject:'p',predicate:'worksFor',object:{ref:'o'}},
      {subject:person?'copy':'p',predicate:'worksFor',object:{ref:person?'o':'copy'}},
      {subject:'p',predicate:'jobTitle',object:{value:'Curator'}},
      ...(person?[{subject:'copy',predicate:'jobTitle',object:{value:'Curator'}}]:[]),
    ]});
  await w.decide(f.id,(await w.claims(f.id)).map(c=>c.id),'accept');
  const rows = await w.claims(f.id);
  const links = rows.filter(c=>c.predicate==='worksFor').sort((a,b)=>a.id.localeCompare(b.id));
  const evidence = links[1]!;
  const id = (n: GraphClaim['subject'])=>n.kind==='entity'?n.entity.id:'';
  const job = rows.find(c=>c.predicate==='jobTitle' && id(c.subject)===id(evidence.subject))!;
  await w.human.invoke('drive/correct-graph-fact',{fileId:f.id,edit:{action:'employer',
    claimId:job.id,expected:job.editToken,evidence:evidence.id}});
  if (scenario === 'Person with both assigned') {
    const other = rows.find(c=>c.predicate==='jobTitle' && c.id!==job.id)!;
    await w.human.invoke('drive/correct-graph-fact',{fileId:f.id,edit:{action:'employer',
      claimId:other.id,expected:other.editToken,evidence:links[0]!.id}});
  }
  // Force the assigned title and its employment evidence to lose both duplicate ties.
  w.database().prepare("UPDATE graph_claims SET ingest_time='2021-01-01' WHERE id IN (?,?)").run(job.id,evidence.id);
  w.database().prepare("UPDATE graph_claims SET ingest_time='2020-01-01' WHERE id NOT IN (?,?)").run(job.id,evidence.id);
  const endpoint = (c:GraphClaim)=>id(person?c.subject:c.object);
  await w.human.invoke('drive/merge-graph-entities',{entityId:endpoint(links[0]!),mergeIds:[endpoint(evidence)]});
  const retained = (await w.claims(f.id)).filter(c=>c.status==='accepted');
  expect(retained.filter(c=>c.predicate==='worksFor')).toHaveLength(1);
  const titles = retained.filter(c=>c.predicate==='jobTitle');
  expect(titles.filter(c=>c.employer).map(c=>c.employer?.id)).toEqual([id(links[0]!.object)]);
  expect(titles.filter(c=>!c.employer)).toHaveLength(scenario==='Person' ? 1 : 0);
});

it('preserves assigned titles on correction and on employment date changes, including undo', async () => {
  const w = await world();
  const file = await w.upload('staff.txt');
  const entities = [{ref:'p',type:'Person',name:'Alba Fern'}, {ref:'o',type:'Organization',name:'Fern Studio'}];
  await w.record(file,{entities,claims:[
    {subject:'p',predicate:'jobTitle',object:{value:'Curater'}},
    {subject:'p',predicate:'worksFor',object:{ref:'o'}}]});
  await w.decide(file.id,(await w.claims(file.id)).map(c=>c.id),'accept');
  const current = async (predicate:string) =>
    (await w.claims(file.id)).find(c=>c.predicate===predicate && c.status==='accepted')!;
  const job = await current('jobTitle'), employment = await current('worksFor');
  const operation = 'drive/correct-graph-fact';
  await w.human.invoke(operation,{fileId:file.id,edit:{action:'employer',claimId:job.id,
    expected:job.editToken,evidence:employment.id}});
  const other = await w.upload('independent.txt');
  await w.record(other,{entities,claims:[{subject:'p',predicate:'jobTitle',object:{value:'Designer'}}]});
  await w.decide(other.id,[(await w.claims(other.id))[0]!.id],'accept');
  const existing = (node:GraphClaim['subject'])=>({kind:'existing',id:node.kind==='entity'?node.entity.id:''});
  for (const predicate of ['jobTitle','worksFor']) {
    const row = await current(predicate);
    const result = await w.human.invoke<{undoId:string}>(operation,{fileId:file.id,edit:{
      action:'change',claimId:row.id,versionId:row.versionId,expected:row.editToken,
      fact:{subject:existing(row.subject),predicate,validTime:'2025-03-01',
        object:predicate==='jobTitle'?{kind:'value',value:'Curator'}:existing(row.object)}}});
    expect((await current('jobTitle')).employer?.name).toBe('Fern Studio');
    expect((await current(predicate)).id).not.toBe(row.id);
    await w.human.invoke(operation,{fileId:file.id,edit:{action:'undo',groupId:result.undoId}});
    expect(await current('jobTitle')).toMatchObject({id:job.id,employer:{name:'Fern Studio'}});
    expect((await current('worksFor')).id).toBe(employment.id);
  }
  expect((await w.claims(other.id))[0]).toMatchObject({status:'accepted',object:{value:'Designer'}});
});

describe('employment across sources', () => {
  const title = (name:string, job:string, employer?:string) => ({
    entities:[{ref:'p',type:'Person',name},...(employer?[{ref:'o',type:'Organization',name:employer}]:[])],
    claims:[{subject:'p',predicate:'jobTitle',object:{value:job}},
      ...(employer?[{subject:'p',predicate:'worksFor',object:{ref:'o'}}]:[])],
  });
  async function setup() {
    const w=await world();
    const add=async (fileName:string,employer:string) => {
      const file=await w.upload(fileName);
      await w.record(file,title('Alba Fern','Curator',employer));
      const rows=await w.claims(file.id);
      await w.decide(file.id,rows.filter(c=>c.status==='suggested').map(c=>c.id),'accept');
      const current=await w.claims(file.id);
      const job=current.find(c=>c.predicate==='jobTitle')!;
      await w.human.invoke('drive/correct-graph-fact',{fileId:file.id,edit:{action:'employer',
        claimId:job.id,expected:job.editToken,evidence:current.find(c=>c.predicate==='worksFor')!.id}});
      return (await w.claims(file.id)).find(c=>c.id===job.id)!;
    };
    return {...w,add,job:await add('team.txt','Fern Studio')};
  }
  it('keeps unassigned title history separate from a current title at an employer', async () => {
    const w = await setup();
    const add = async (validTime: string) => {
      const file = await w.upload(ulid() + '.txt');
      await w.record(file, { ...title('Alba Fern', 'Designer', ''), validTime });
      return (await w.claims(file.id))[0]!;
    };
    const past = await add('2022-01-01');
    expect(past.replaces).toEqual([]);
    await w.human.invoke('drive/decide-graph-claims', { ...guarded(past.fileId, [past]), decision: 'earlier' });
    expect((await add('2022-01-01')).decidedBy).toBe('auto:earlier');
    expect((await add('2022-01-02')).status).toBe('suggested');
    expect((await w.claims(w.job.fileId)).find(c => c.id === w.job.id)?.status).toBe('accepted');
  });
  it.each(['reassign', 'replace'] as const)('restores a previously inactive assignment after %s', async action => {
    const w = await world();
    const first = await w.upload('exhibition.txt');
    const data = title('Alba Fern','Curator','Fern Studio');
    data.entities.push({ref:'j',type:'Organization',name:'Juniper Works'});
    data.claims.push({subject:'p',predicate:'worksFor',object:{ref:'j'}});
    await w.record(first,data);
    await w.decide(first.id,(await w.claims(first.id)).map(c=>c.id),'accept');
    const job = async (fileId:string) => (await w.claims(fileId)).find(c=>c.predicate==='jobTitle')!;
    const link = async (fileId:string, name:string) => (await w.claims(fileId)).find(c=>triple(c).endsWith(name))!;
    const edit = (fileId:string, change:unknown) =>
      w.human.invoke<{undoId:string}>('drive/correct-graph-fact',{fileId,edit:change});
    const assign = async (fileId:string, evidence:string|null, replace?:GraphClaim) => {
      const row = await job(fileId);
      return edit(fileId,{action:'employer',claimId:row.id,expected:row.editToken,evidence,
        replaceTitles:replace ? [{id:replace.id,expected:replace.editToken}] : undefined});
    };
    const studio = await link(first.id,'Fern Studio');
    await assign(first.id,studio.id);
    let target = first.id;
    if (action === 'replace') {
      const second = await w.upload('roles.txt');
      await w.record(second,title('Alba Fern','Director','Juniper Works'));
      await w.decide(second.id,[(await job(second.id)).id],'accept');
      target = second.id;
      await assign(target,(await link(target,'Juniper Works')).id);
    }
    const removed = await edit(first.id,{action:'source',claimId:studio.id,expected:studio.editToken});
    const dormant = await job(first.id);
    expect(dormant.employer).toBeUndefined();
    const change = action === 'replace'
      ? await assign(target,null,dormant)
      : await assign(target,(await link(target,'Juniper Works')).id);
    await edit(target,{action:'undo',groupId:change.undoId});
    expect((await job(first.id)).status).toBe('accepted');
    expect((await job(first.id)).employer).toBeUndefined();
    if (action === 'replace') expect((await job(target)).employer?.name).toBe('Juniper Works');
    await edit(first.id,{action:'undo',groupId:removed.undoId});
    expect((await job(first.id)).employer?.name).toBe('Fern Studio');
  });

  it('resolves an older assigned title through a newer corrected employment date and undo',async()=>{
    const w=await setup();
    const f=await w.upload('team.txt','again');
    const data=title('Alba Fern','Curator','Fern Studio');
    await w.record(f,{...data,claims:data.claims.slice(1)});
    const link=(await w.claims(f.id)).find(c=>c.versionId===f.versionId)!;
    const existing=(node:GraphClaim['subject'])=>({kind:'existing',id:node.kind==='entity'?node.entity.id:''});
    const result=await w.human.invoke<{undoId:string}>('drive/correct-graph-fact',{fileId:f.id,edit:{
      action:'change',claimId:link.id,expected:link.editToken,versionId:f.versionId,
      fact:{subject:existing(link.subject),predicate:'worksFor',object:existing(link.object),validTime:'2025-01-03'}}});
    const company=async()=>(await w.claims(f.id)).find(c=>c.id===w.job.id)?.employer?.name;
    expect(await company()).toBe('Fern Studio');
    await w.human.invoke('drive/correct-graph-fact',{fileId:f.id,edit:{action:'undo',groupId:result.undoId}});
    expect(await company()).toBe('Fern Studio');
  });
  it('leaves repeated titles pending during extraction and merge if another unassigned title is current',async()=>{
    const w=await setup();
    const other=await w.upload('design.txt');
    await w.record(other,title('Alba Fern','Designer'));
    await w.decide(other.id,[(await w.claims(other.id))[0]!.id],'accept');
    const f=await w.upload('team.txt','again');
    await w.record(f,title('Alba Fern','Curator'));
    expect((await w.claims(f.id)).find(c=>c.versionId===f.versionId)?.status).toBe('suggested');
    const copy=await w.upload('copy.txt');
    await w.record(copy,title('A Fern','Curator'));
    const id=(c:GraphClaim)=>c.subject.kind==='entity'?c.subject.entity.id:'';
    await w.human.invoke('drive/merge-graph-entities',{entityId:id(w.job),mergeIds:[id((await w.claims(copy.id))[0]!)]});
    expect((await w.claims(copy.id))[0]?.status).toBe('suggested');
    expect((await w.claims(other.id))[0]?.status).toBe('accepted');
  });
  it('rejects a title at one company without rejecting the same title at another',async()=>{
    const w=await setup();
    const job=await w.add('second.txt','Juniper Works');
    await w.human.invoke('drive/correct-graph-fact',{fileId:job.fileId,edit:{action:'false',claimId:job.id,expected:job.editToken}});
    expect((await w.claims(job.fileId)).find(c=>c.id===job.id)?.status).toBe('rejected');
    expect((await w.claims(w.job.fileId)).find(c=>c.id===w.job.id)?.status).toBe('accepted');
  });

  it.each(['source', 'false', 'change', 'employer', 'add', 'earlier'] as const)(
    'limits %s and undo to the reviewed employer and source versions', async action => {
      const w = await setup();
      const second = await w.add('second.txt', 'Juniper Works');
      const revised = await w.upload('team.txt', 'another version');
      const data = title('Alba Fern', 'Curator', 'Fern Studio');
      await w.record(revised, { ...data, claims: data.claims.slice(1) });
      const file = await w.upload('independent.txt');
      await w.record(file, { ...title('Alba Fern', 'Designer'), validTime: '2025-01-01' });
      await w.decide(file.id, [(await w.claims(file.id))[0]!.id], 'accept');
      const independent = (await w.claims(file.id))[0]!;
      const job = (await w.claims(w.job.fileId)).find(c => c.id === w.job.id)!;
      const subject = { kind: 'existing', id: job.subject.kind === 'entity' ? job.subject.entity.id : '' };
      const fact = { subject, predicate: 'jobTitle', object: {kind:'value', value:'Director'}, validTime:'2025-01-01' };
      const correct = (fileId:string, edit:unknown) =>
        w.human.invoke<{undoId:string}>('drive/correct-graph-fact', {fileId,edit});
      const earlier = await w.upload('past.txt');
      await w.record(earlier, { ...title('Alba Fern', 'Curator'), validTime: '2020-01-01' });
      const proposal = (await w.claims(earlier.id))[0]!;
      expect(proposal.replaces).toEqual(['Designer']);
      if (action === 'earlier') {
        await w.human.invoke('drive/decide-graph-claims', {...guarded(earlier.id,[proposal]),decision:'earlier'});
        const past = (await w.claims(earlier.id)).find(c => c.id === proposal.id)!;
        expect(past.status).toBe('superseded');
        await correct(earlier.id, {action:'undoEarlier', claimId:past.id,expected:past.editToken});
        expect((await w.claims(earlier.id))[0]?.status).toBe('suggested');
      } else {
        const input = {action,claimId:job.id,expected:job.editToken};
        const edit = action === 'change' ? {...input,versionId:job.versionId,fact}
          : action === 'employer' ? {...input,evidence:null,replaceTitles:[{id:independent.id,expected:independent.editToken}]}
          : action === 'add' ? {action, versionId:revised.versionId, fact:{...fact,object:{kind:'value',value:'Designer'}}}
          : input;
        const result = await correct(job.fileId, edit);
        expect((await w.claims(second.fileId)).find(c=>c.id===second.id)).toMatchObject({status:'accepted',employer:{name:'Juniper Works'}});
        await correct(job.fileId,{action:'undo',groupId:result.undoId});
      }
      expect((await w.claims(job.fileId)).find(c=>c.id===job.id)).toMatchObject({status:'accepted',employer:{name:'Fern Studio'}});
      expect((await w.claims(second.fileId)).find(c=>c.id===second.id)).toMatchObject({status:'accepted',employer:{name:'Juniper Works'}});
      expect((await w.claims(file.id))[0]).toMatchObject({status:'accepted',object:{value:'Designer'}});
    });

  it.each(['source', 'false', 'change', 'remove', 'restore', 'undo source', 'undo date', 'merge'] as const)(
    'checks resulting title contexts when changing employment via %s', async action => {
      const w = await world();
      const f = await w.upload('catalogue.txt');
      await w.record(f, title('Alba Fern', 'Curator', 'Fern Studio'));
      await w.decide(f.id, (await w.claims(f.id)).map(c => c.id), 'accept');
      const current = async (predicate: string) =>
        (await w.claims(f.id)).find(c => c.predicate === predicate && c.status === 'accepted')!;
      const job = await current('jobTitle');
      const link = await current('worksFor');
      const id = (node: GraphClaim['subject']) => node.kind === 'entity' ? node.entity.id : '';
      const entityId = id(link.object);
      const correct = (fileId: string, edit: unknown) =>
        w.human.invoke<{undoId: string}>('drive/correct-graph-fact', {fileId, edit});
      const undo = (groupId: string) => correct(f.id, {action:'undo',groupId});
      const assign = (row: GraphClaim, evidence: string) => correct(row.fileId, {
        action:'employer',claimId:row.id,expected:row.editToken,evidence,
      });
      const change = (object: unknown) => correct(f.id, {
        action:'change',claimId:link.id,expected:link.editToken,versionId:f.versionId,
        fact:{subject:{kind:'existing',id:id(link.subject)},predicate:'worksFor',object,validTime:'2025-03-01'},
      });
      if (action === 'undo date') {
        const date = await change({kind:'existing',id:entityId});
        const receipt = await assign(job,(await current('worksFor')).id);
        await undo(date.undoId);
        expect((await current('worksFor')).id).toBe(link.id);
        expect((await current('jobTitle')).employer?.id).toBe(entityId);
        await undo(receipt.undoId);
        expect((await current('jobTitle')).employer).toBeUndefined();
        return;
      }
      await assign(job,link.id);
      const remove = async () => {
        const profile = await w.human.invoke<{removalToken:string}>('drive/graph-entity',{entityId,profile:true});
        return w.human.invoke<{undoId:string}>('drive/remove-graph-entity',{entityId,expected:profile.removalToken});
      };
      if (action === 'restore') {
        const receipt = await remove();
        expect((await current('jobTitle')).employer).toBeUndefined();
        await w.human.invoke('drive/remove-graph-entity',{entityId,expected:receipt.undoId,undo:true});
      } else {
        const other = await w.upload('annual.txt');
        const data = title('Alba Fern','Director','Juniper Works');
        data.entities.push({ref:'second',type:'Organization',name:'Fern Studio'});
        data.claims.push({subject:'p',predicate:'worksFor',object:{ref:'second'}});
        await w.record(other,data);
        await w.decide(other.id,(await w.claims(other.id)).filter(c=>c.status==='suggested').map(c=>c.id),'accept');
        const rows = await w.claims(other.id);
        const director = rows.find(c => c.predicate === 'jobTitle')!;
        const juniper = rows.find(c => triple(c).endsWith('Juniper Works'))!;
        const conflict = {code:'conflict',message:expect.stringMatching(/title/i)};
        if (action === 'undo source' || action === 'merge') {
          await assign(director,juniper.id);
          if (action === 'merge') {
            await expect(w.human.invoke('drive/merge-graph-entities',{entityId,mergeIds:[id(juniper.object)]}))
              .rejects.toMatchObject(conflict);
          } else {
            const receipt = await correct(f.id,{action:'source',claimId:link.id,expected:link.editToken});
            const currentDirector = (await w.claims(other.id)).find(c=>c.id===director.id)!;
            const moved = await assign(currentDirector,rows.find(c=>id(c.object)===entityId)!.id);
            await expect(undo(receipt.undoId)).rejects.toMatchObject(conflict);
            expect((await current('jobTitle')).employer).toBeUndefined();
            await correct(other.id,{action:'undo',groupId:moved.undoId});
            await undo(receipt.undoId);
          }
          expect((await w.claims(other.id)).find(c=>c.id===director.id)?.employer?.id).toBe(id(juniper.object));
        } else {
          const attempt = action === 'remove' ? remove() : action === 'change'
            ? change({kind:'existing',id:id(juniper.object)})
            : correct(f.id,{action,claimId:link.id,expected:link.editToken});
          await expect(attempt).rejects.toMatchObject(conflict);
          expect((await w.claims(other.id)).find(c=>c.id===director.id)?.employer).toBeUndefined();
        }
      }
      expect((await current('worksFor')).id).toBe(link.id);
      expect((await current('jobTitle')).employer?.id).toBe(entityId);
    });

  it.each(['import','correct and undo','reject','replace','assign','merge','restore person'] as const)(
    'allows %s with two existing current titles when no conflict grows', async action => {
      const w = await world();
      const f = await w.upload('programme.txt');
      await w.record(f,title('Alba Fern','Curator','Fern Studio'));
      await w.decide(f.id,(await w.claims(f.id)).map(c=>c.id),'accept');
      const other = await w.upload('roster.txt');
      await w.record(other,title('Alba Fern','Designer'));
      // Reproduce pre-migration data which a guarded decision would now refuse.
      w.database().prepare("UPDATE graph_claims SET status='accepted' WHERE file_id=? AND predicate='jobTitle'").run(other.id);
      const rows = await w.claims(f.id);
      const job = rows.find(c=>c.predicate==='jobTitle')!;
      const link = rows.find(c=>c.predicate==='worksFor')!;
      const id = (node:GraphClaim['subject']) => node.kind==='entity' ? node.entity.id : '';
      const correct = (edit:unknown) => w.human.invoke<{undoId:string}>('drive/correct-graph-fact',{fileId:f.id,edit});
      const current = async () => (await w.human.invoke<{claims:GraphClaim[]}>('drive/graph-entity',
        {entityId:id(job.subject),profile:true})).claims.filter(c=>c.predicate==='jobTitle' && c.status==='accepted');
      expect(await current()).toHaveLength(2);
      if (action === 'restore person') {
        const entityId = id(job.subject);
        const view = await w.human.invoke<{removalToken:string}>('drive/graph-entity',{entityId,profile:true});
        const receipt = await w.human.invoke<{undoId:string}>('drive/remove-graph-entity',{entityId,expected:view.removalToken});
        await w.human.invoke('drive/remove-graph-entity',{entityId,expected:receipt.undoId,undo:true});
        expect((await current()).every(c=>!c.employer)).toBe(true);
      } else if (action === 'correct and undo') {
        await expect(correct({action:'add',versionId:f.versionId,fact:{
          subject:{kind:'existing',id:id(job.subject)},predicate:'jobTitle',
          object:{kind:'value',value:'Director'},validTime:null,
        }})).rejects.toMatchObject({code:'conflict'});
        expect(await current()).toHaveLength(2);
        const change = await correct({action:'change',claimId:link.id,expected:link.editToken,versionId:f.versionId,
          fact:{subject:{kind:'existing',id:id(link.subject)},predicate:'worksFor',
            object:{kind:'existing',id:id(link.object)},validTime:'2025-01-03'}});
        await correct({action:'undo',groupId:change.undoId});
        expect((await w.claims(f.id)).find(c=>c.id===link.id)?.status).toBe('accepted');
      } else if (action === 'assign' || action === 'reject') {
        await correct({action:action==='assign'?'employer':'false',claimId:job.id,expected:job.editToken,
          ...(action==='assign'?{evidence:link.id}:{})});
        if (action==='assign') expect((await current()).find(c=>c.id===job.id)?.employer?.id).toBe(id(link.object));
        else expect((await w.claims(f.id)).find(c=>c.id===job.id)?.status).toBe('rejected');
      } else if (action === 'merge') {
        const copies = [];
        for (const name of ['A Fern','Alba F']) {
          const doc = await w.upload(name+'.txt');
          await w.record(doc,title(name,'Curator'));
          copies.push(id((await w.claims(doc.id))[0]!.subject));
        }
        await w.human.invoke('drive/merge-graph-entities',{entityId:id(job.subject),mergeIds:copies});
      } else {
        const doc = await w.upload('report.txt');
        if (action === 'replace') {
          await w.record(doc,title('Alba Fern','Director'));
          const pending = (await w.claims(doc.id))[0]!;
          await w.human.invoke('drive/decide-graph-claims',{...guarded(doc.id,[pending]),replaceCurrent:true});
          expect(await current()).toMatchObject([{id:pending.id}]);
        } else {
          const data = title('Alba Fern','Curator','Fern Studio');
          await w.record(doc,{...data,claims:[...data.claims,{subject:'p',predicate:'email',object:{value:'team@example.org'}}]});
          const imported = await w.claims(doc.id);
          expect(imported.find(c=>c.predicate==='worksFor')?.status).toBe('accepted');
          expect(imported.find(c=>c.predicate==='email')?.status).toBe('suggested');
          expect(imported.find(c=>c.predicate==='jobTitle')?.status).toBe('accepted');
        }
      }
      expect(new Set((await current()).map(c=>triple(c))).size).toBe(['reject','replace'].includes(action)?1:2);
    });

  it('leaves automatic employment pending if it would reactivate competing titles, without losing other facts', async () => {
    const w=await setup();
    // A previous decision removed the only employment evidence in the first
    // file. Another document now holds a different title for the same employer.
    w.database().prepare("UPDATE graph_claims SET status='superseded' WHERE file_id=? AND predicate='worksFor'").run(w.job.fileId);
    const pending = [];
    for (const name of ['direct.txt','safe.txt']) {
      const doc = await w.upload(name);
      const data = title('Alba Fern','Curator','Fern Studio');
      await w.record(doc,{...data,claims:data.claims.slice(1)});
      pending.push(doc);
    }
    const second=await w.upload('promotion.txt');
    await w.record(second,title('Alba Fern','Director','Fern Studio'));
    const rows=await w.claims(second.id);
    // Seed the accepted assignment without replacing the dormant one.
    w.database().prepare("UPDATE graph_claims SET status='accepted' WHERE file_id=?").run(second.id);
    const link=rows.find(c=>c.predicate==='worksFor')!;
    const role=rows.find(c=>c.predicate==='jobTitle')!;
    const live=(await w.claims(second.id)).find(c=>c.id===role.id)!;
    await w.human.invoke('drive/correct-graph-fact',{fileId:second.id,edit:{action:'employer',
      claimId:role.id,expected:live.editToken,evidence:link.id}});
    const file=await w.upload('team.txt','revision');
    const data=title('Alba Fern','Curator','Fern Studio');
    await w.record(file,{...data,claims:[data.claims[1]!,{subject:'p',predicate:'email',object:{value:'studio@example.org'}}]});
    const added=(await w.claims(file.id)).filter(c=>c.versionId===file.versionId);
    expect(added.find(c=>c.predicate==='worksFor')?.status).toBe('suggested');
    expect(added.find(c=>c.predicate==='email')?.status).toBe('suggested');
    const chosen = pending[0]!;
    await w.decide(chosen.id,[(await w.claims(chosen.id))[0]!.id],'accept');
    expect((await w.claims(chosen.id))[0]?.status).toBe('accepted');
    expect((await w.claims(pending[1]!.id))[0]?.decidedBy).toBe('auto:matched');
    const unsafe = (await w.claims(file.id)).find(c=>c.versionId===file.versionId && c.predicate==='worksFor')!;
    expect(unsafe.status).toBe('suggested');
    expect(unsafe.matchUndoId).toBeUndefined();
    expect((await w.claims(file.id)).find(c=>c.id===w.job.id)?.employer).toBeUndefined();
  });

  it('keeps a removed person private during employer merge and restores both titles for correction', async () => {
    const w = await setup();
    const id = (n: GraphClaim['subject']) => n.kind === 'entity' ? n.entity.id : '';
    const entityId = id(w.job.subject);
    const keep = w.job.employer!.id;
    const second = await w.upload('office.txt');
    await w.record(second, title('Alba Fern', 'Director', 'Juniper Works'));
    await w.decide(second.id, (await w.claims(second.id)).map(c => c.id), 'accept');
    const rows = await w.claims(second.id);
    const director = rows.find(c => c.predicate === 'jobTitle')!;
    const link = rows.find(c => c.predicate === 'worksFor')!;
    await w.human.invoke('drive/correct-graph-fact', {fileId:second.id, edit:{
      action:'employer',claimId:director.id,expected:director.editToken,evidence:link.id,
    }});
    // Both companies remain independently readable while their employee is hidden.
    const book = await w.upload('directory.txt');
    await w.record(book, {
      entities:[{ref:'a',type:'Organization',name:'Fern Studio'},{ref:'b',type:'Organization',name:'Juniper Works'}],
      claims:['a','b'].map(subject => ({subject,predicate:'email',object:{value:subject+'@example.org'}})),
    });
    await w.decide(book.id,(await w.claims(book.id)).map(c=>c.id),'accept');
    const profile = () => w.human.invoke<{removalToken:string;claims:GraphClaim[]}>('drive/graph-entity',{entityId,profile:true});
    const {undoId} = await w.human.invoke<{undoId:string}>('drive/remove-graph-entity',{entityId,expected:(await profile()).removalToken});
    await w.human.invoke('drive/merge-graph-entities',{entityId:keep,mergeIds:[id(link.object)]});
    await expect(profile()).rejects.toMatchObject({code:'not_found'});
    await w.human.invoke('drive/remove-graph-entity',{entityId,expected:undoId,undo:true});
    const titles = async () => (await profile()).claims.filter(c => c.predicate === 'jobTitle' && c.status === 'accepted');
    const restored = await titles();
    expect(restored.map(c => c.employer?.id)).toEqual([keep,keep]);
    const old = restored.find(c=>c.id===w.job.id)!;
    await w.human.invoke('drive/correct-graph-fact',{fileId:old.fileId,edit:{
      action:'employer',claimId:old.id,expected:old.editToken,evidence:null,
    }});
    expect((await titles()).find(c=>c.id===old.id)?.employer).toBeUndefined();
    expect((await titles()).find(c=>c.id===director.id)?.employer?.id).toBe(keep);
  });

  it('requires clearing a title before undo removes its only manual employment evidence', async () => {
    const w = await world();
    const file = await w.upload('staff-card.txt');
    await w.record(file,title('Alba Fern','Curator'));
    await w.decide(file.id,[(await w.claims(file.id))[0]!.id],'accept');
    const job = (await w.claims(file.id))[0]!;
    const correct = (edit:unknown) => w.human.invoke<{undoId:string}>('drive/correct-graph-fact',{fileId:file.id,edit});
    const added = await correct({action:'add',versionId:file.versionId,fact:{
      subject:{kind:'existing',id:job.subject.kind==='entity'?job.subject.entity.id:''},predicate:'worksFor',
      object:{kind:'new',type:'Organization',name:'Fern Studio'},validTime:null,
    }});
    const link = (await w.claims(file.id)).find(c=>c.predicate==='worksFor')!;
    const assigned = await correct({action:'employer',claimId:job.id,expected:job.editToken,evidence:link.id});
    const undo = (groupId:string) => correct({action:'undo',groupId});
    await expect(undo(added.undoId)).rejects.toMatchObject({code:'conflict',message:expect.stringMatching(/Clear the title/)});
    expect((await w.claims(file.id)).find(c=>c.id===job.id)?.employer?.name).toBe('Fern Studio');
    await undo(assigned.undoId);
    await undo(added.undoId);
    expect(await w.claims(file.id)).toMatchObject([{id:job.id}]);
  });
});

describe('identifier holders', () => {
  const operation = 'drive/correct-graph-fact';
  const id = (c: GraphClaim) => (c.subject.kind === 'entity' ? c.subject.entity.id : '');
  const token = (c: GraphClaim) => ({ id: c.id, expected: c.editToken! });
  const value = 'ESDEMO8';
  const reading = (name: string, number = true) => ({
    entities: [{ ref: 'a', type: 'Organization', name }],
    claims: [
      ...(number ? [{ subject: 'a', predicate: 'vatID', object: { value } }] : []),
      { subject: 'a', predicate: 'address', object: { value: 'Bluebird Court' } },
    ],
  });
  async function setup() {
    const w = await world();
    const add = async (name: string, number = true, shared = false) => {
      const file = await w.upload(ulid() + '.txt', 'x', shared ? w.shared.id : ROOT_FOLDER_ID);
      await w.record(file, reading(name, number));
      return file;
    };
    const vat = async (fileId: string) => (await w.claims(fileId)).find((c) => c.predicate === 'vatID')!;
    const named = async (name: string) => id((await w.claims((await add(name, false)).id))[0]!);
    const a = await named('Copper Workshop'),
      b = await named('Lilac Press');
    const move = (rows: GraphClaim[], destination = b) => ({
      fileId: rows[0]!.fileId,
      edit: {
        action: 'moveIdentifier',
        destination,
        sources: rows.map((c) => ({ fileId: c.fileId, claims: [token(c)] })),
      },
    });
    return { ...w, add, vat, named, a, b, move };
  }

  it.each(['unclaimed', 'matching', 'conflicting'])(
    'checks every exclusive key with an organization number (%s) in either order',
    async (kind) => {
      const w = await setup();
      const vat = await w.vat((await w.add('Lilac Press')).id);
      await w.decide(vat.fileId, [vat.id], 'accept');
      const org = { subject: 'a', predicate: 'se:orgnr', object: { value: '0020000006' } };
      if (kind !== 'unclaimed') {
        const file = await w.upload(ulid() + '.txt', 'x', ROOT_FOLDER_ID);
        const data = reading(kind === 'matching' ? 'Copper Workshop' : 'Lilac Press', false);
        await w.record(file, { ...data, claims: [org] });
        const claim = (await w.claims(file.id)).find((c) => c.predicate === org.predicate)!;
        await w.decide(file.id, [claim.id], 'accept');
      }
      for (const first of [true, false]) {
        const file = await w.upload(ulid() + '.txt', 'x', w.shared.id);
        const data = reading('Copper Workshop');
        if (first) data.claims.unshift(org);
        else data.claims.push(org);
        await w.record(file, data);
        const rows = await w.claims(file.id);
        expect(rows.every((c) => id(c) === w.a)).toBe(true);
        const number = rows.find((c) => c.predicate === org.predicate)!;
        expect(number.status).toBe('suggested');
        if (kind === 'conflicting') expect(number.identifier?.state).toBe('check');
        const held = await w.vat(file.id);
        expect(held.status).toBe('suggested');
        expect(held.identifier).toMatchObject({ state: 'check', holders: [{ id: w.b }] });
        const shared = await w.reader.invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId: file.id });
        const masked = shared.claims.find((c) => c.predicate === 'vatID')!;
        expect(masked.status).toBe('suggested');
        expect(masked.identifier).toEqual({ state: 'check', holders: [], canReopen: false });
      }
    },
  );

  it('settles only with human proof and keeps a reopened document open through re-extraction and a new version', async () => {
    const w = await setup();
    const holder = await w.add('Lilac Press');
    const other = await w.add('Copper Workshop', true, true);
    const prior = await w.vat(other.id);
    expect(id(prior)).toBe(w.a);
    expect(prior.status).toBe('suggested');
    const h = await w.vat(holder.id);
    w.database().prepare("UPDATE graph_claims SET status='accepted',decided_by='auto:matched' WHERE id=?").run(h.id);
    expect((await w.vat(other.id)).identifier).toBeUndefined();
    w.database().prepare("UPDATE graph_claims SET status='suggested',decided_by=NULL WHERE id=?").run(h.id);
    await w.decide(holder.id, [h.id], 'accept');
    const settled = await w.vat(other.id);
    expect(settled.status).toBe('superseded');
    expect(settled.identifier).toMatchObject({ state: 'belongs', holders: [{ id: w.b }], canReopen: true });
    const hidden = await w.reader.invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId: other.id });
    const masked = hidden.claims.find((c) => c.predicate === 'vatID')!;
    expect(masked.identifier).toEqual({ state: 'check', holders: [], canReopen: false });
    expect(masked.decidedBy).toBeNull();
    expect(JSON.stringify(hidden).includes('Lilac Press')).toBe(false);
    expect(JSON.stringify(hidden).includes(w.b)).toBe(false);
    await w.human.invoke(operation, {
      fileId: other.id,
      edit: { action: 'reopenIdentifier', claimId: settled.id, expected: settled.editToken },
    });
    await w.record(other, reading('Copper Workshop'));
    expect((await w.vat(other.id)).status).toBe('suggested');
    const name = w.database().prepare('SELECT name FROM drive_files WHERE id=?').get(other.id)!.name as string;
    const next = await w.upload(name, 'updated', w.shared.id);
    await w.record(next, reading('Copper Workshop'));
    const fresh = await w.vat(next.id);
    expect(fresh.versionId).toBe(next.versionId);
    expect(fresh.status).toBe('suggested');
    expect(fresh.identifier?.state).toBe('check');
    await expect(w.decide(next.id, [fresh.id], 'accept')).rejects.toMatchObject({ code: 'conflict' });
  });

  it.each(['accept', 'reject'] as const)(
    'respects a later human %s after reopening and uploading twice',
    async (decision) => {
      const w = await setup();
      const name = ulid() + '.txt';
      const first = await w.upload(name);
      await w.record(first, reading('Copper Workshop'));
      const holder = await w.vat((await w.add('Lilac Press')).id);
      await w.decide(holder.fileId, [holder.id], 'accept');
      const history = await w.vat(first.id);
      await w.human.invoke(operation, {
        fileId: first.id,
        edit: { action: 'reopenIdentifier', claimId: history.id, expected: history.editToken },
      });
      const second = await w.upload(name, 'second');
      await w.record(second, reading('Copper Workshop'));
      const open = await w.vat(second.id);
      expect(open.status).toBe('suggested');
      if (decision === 'accept') {
        const current = await w.vat(holder.fileId);
        await w.human.invoke(operation, {
          fileId: current.fileId,
          edit: { action: 'source', claimId: current.id, expected: current.editToken },
        });
      }
      await w.decide(second.id, [open.id], decision);
      const third = await w.upload(name, 'third');
      await w.record(third, reading('Copper Workshop'));
      const repeated = (await w.claims(third.id)).find(
        (c) => c.versionId === third.versionId && c.predicate === 'vatID',
      )!;
      expect(repeated.status).toBe(decision === 'accept' ? 'accepted' : 'rejected');
      expect(repeated.identifier).toBeUndefined();
    },
  );

  it.each(['move', 'reject'])('does not flag resolved rows after a %s', async (action) => {
    const w = await setup();
    const holder = await w.vat((await w.add('Lilac Press')).id);
    await w.decide(holder.fileId, [holder.id], 'accept');
    const row = await w.vat((await w.add('Copper Workshop')).id);
    expect(row.identifier?.state).toBe('check');
    if (action === 'move') await w.human.invoke(operation, w.move([row]));
    else await w.decide(row.fileId, [row.id], 'reject');
    const original = (await w.claims(row.fileId)).find((c) => c.id === row.id)!;
    expect(original.status).toBe(action === 'move' ? 'superseded' : 'rejected');
    expect(original.identifier).toBeUndefined();
  });

  it('counts only human holders after moving one source and refuses undo after an independent confirmation', async () => {
    const w = await setup();
    const first = await w.vat((await w.add('Copper Workshop')).id);
    const copy = await w.vat((await w.add('Copper Workshop')).id);
    const extra = await w.vat((await w.add('Copper Workshop')).id);
    await w.decide(first.fileId, [first.id], 'accept');
    const { undoId } = await w.human.invoke<{ undoId: string }>(
      operation,
      w.move([await w.vat(first.fileId), await w.vat(extra.fileId)]),
    );
    expect((await w.vat(copy.fileId)).identifier?.state).toBe('check');
    expect((await w.vat(first.fileId)).identifier).toBeUndefined();
    const other = await w.add('Lilac Press', false);
    await w.human.invoke(operation, {
      fileId: other.id,
      edit: {
        action: 'add',
        versionId: other.versionId,
        fact: {
          subject: { kind: 'existing', id: w.b },
          predicate: 'vatID',
          object: { kind: 'value', value },
          validTime: null,
        },
      },
    });
    await expect(
      w.human.invoke(operation, { fileId: first.fileId, edit: { action: 'undo', groupId: undoId } }),
    ).rejects.toMatchObject({ code: 'conflict' });
    for (const row of [first, extra]) expect(id(await w.vat(row.fileId))).toBe(w.b);
  });

  it.each(['before', 'after', 'never'])(
    'undo reverses only the move promotion with another acceptance %s',
    async (when) => {
      const w = await setup();
      const source = await w.vat((await w.add('Copper Workshop')).id);
      const destination = await w.add('Lilac Press', false);
      const accept = async () => w.decide(destination.id, [(await w.claims(destination.id))[0]!.id], 'accept');
      const status = () => w.database().prepare('SELECT status FROM graph_entities WHERE id=?').get(w.b)!.status;
      if (when === 'before') await accept();
      const { undoId } = await w.human.invoke<{ undoId: string }>(operation, w.move([source]));
      expect(status()).toBe('accepted');
      if (when === 'after') await accept();
      await w.human.invoke(operation, { fileId: source.fileId, edit: { action: 'undo', groupId: undoId } });
      expect(status()).toBe(when === 'never' ? 'suggested' : 'accepted');
    },
  );

  it('answers every move identically when the proof is hidden even if the holder profile is readable', async () => {
    const w = await setup();
    const holder = await w.vat((await w.add('Lilac Press')).id);
    await w.decide(holder.fileId, [holder.id], 'accept');
    await w.add('Lilac Press', false, true);
    const other = id((await w.claims((await w.add('Maple Ink', false, true)).id))[0]!);
    const file = await w.add('Copper Workshop', true, true);
    await w.allowWrite(file.id);
    const read = await w.reader.invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId: file.id });
    const row = read.claims.find((c) => c.predicate === 'vatID')!;
    expect(row.editToken).toBeTruthy();
    expect(row.identifier).toEqual({ state: 'check', holders: [], canReopen: false });
    for (const dest of [w.b, other, 'missing']) {
      await expect(w.reader.invoke(operation, w.move([row], dest))).rejects.toMatchObject({
        code: 'conflict',
        message: 'The source or facts changed. Refresh and review the evidence again.',
      });
    }
    for (const destination of [w.b, other]) {
      const fact = { subject: { kind: 'existing', id: destination }, predicate: 'vatID', object: { kind: 'value', value }, validTime: null };
      for (const edit of [
        { action: 'change', claimId: row.id, expected: row.editToken, versionId: file.versionId, fact },
        { action: 'add', versionId: file.versionId, fact },
      ]) await expect(w.reader.invoke(operation, { fileId: file.id, edit })).rejects.toMatchObject({
        code: 'conflict', message: 'The source or facts changed. Refresh and review the evidence again.',
      });
    }
    await w.reader.invoke('drive/decide-graph-claims', { fileId: file.id, claimIds: [row.id], decision: 'reject' });
    expect((await w.vat(file.id)).status).toBe('rejected');
  });

  it.each([true, false])('prefers a confirmed organization number over a pending VAT match (VAT first %s)', async (first) => {
    const w = await setup();
    const org = { subject: 'a', predicate: 'se:orgnr', object: { value: '0020000006' } };
    const source = await w.upload(ulid() + '.txt');
    await w.record(source, { ...reading('Copper Workshop'), claims: [org] });
    await w.decide(source.id, [(await w.claims(source.id))[0]!.id], 'accept');
    const pending = await w.vat((await w.add('Lilac Press')).id);
    expect(id(pending)).toBe(w.b);
    expect(pending.status).toBe('suggested');

    const file = await w.upload(ulid() + '.txt');
    const data = reading('Topaz Studio');
    if (first) data.claims.push(org);
    else data.claims.unshift(org);
    await w.record(file, data);
    const rows = await w.claims(file.id);
    expect(rows.map(c => c.predicate).sort()).toEqual(['address', 'se:orgnr', 'vatID']);
    expect(rows.every(c => id(c) === w.a)).toBe(true);
    expect(rows.find(c => c.predicate === org.predicate)?.decidedBy).toBe('auto:corroborates');
    expect((await w.vat(pending.fileId)).status).toBe('suggested');
  });

  it.each([[true, false], [false, false], [true, true], [false, true]])(
    'keeps a new organization pending for different confirmed holders (VAT first %s, existing conflict %s)',
    async (first, legacy) => {
      const w = await setup();
      const a = await w.vat((await w.add('Copper Workshop')).id);
      await w.decide(a.fileId, [a.id], 'accept');
      const org = { subject: 'a', predicate: 'se:orgnr', object: { value: '0020000006' } };
      const b = await w.upload(ulid() + '.txt');
      await w.record(b, { ...reading('Lilac Press'), claims: [org] });
      await w.decide(b.id, [(await w.claims(b.id))[0]!.id], 'accept');
      if (legacy) {
        const second = await w.vat((await w.add('Lilac Press')).id);
        w.database().prepare("UPDATE graph_claims SET status='accepted',decided_by='reviewer' WHERE id=?").run(second.id);
      }
      const file = await w.upload(ulid() + '.txt');
      const data = reading('Topaz Studio');
      if (first) data.claims.push(org);
      else data.claims.unshift(org);
      await w.record(file, data);
      const rows = await w.claims(file.id);
      expect(rows.length).toBe(3);
      const pending = id(rows[0]!);
      expect([w.a, w.b]).not.toContain(pending);
      expect(rows.every((c) => id(c) === pending && c.status === 'suggested')).toBe(true);
      for (const c of rows.filter((c) => holderIdentifier(c.predicate)))
        expect(c.identifier?.state).toBe(legacy && c.predicate === 'vatID' ? 'conflict' : 'check');
    },
  );

  it.each([true, false])('merges automatic history while preserving explicit reopens (reopened %s)', async (reopen) => {
    const w = await setup();
    const separate = await w.vat((await w.add('Copper Workshop')).id);
    const shared = await w.upload(ulid() + '.txt');
    const data = reading('Copper Workshop');
    data.entities.push({ ref: 'b', type: 'Organization', name: 'Lilac Press' });
    data.claims.push({ subject: 'b', predicate: 'vatID', object: { value } });
    await w.record(shared, data);
    const holder = (await w.claims(shared.id)).find((c) => c.predicate === 'vatID' && id(c) === w.b)!;
    await w.decide(shared.id, [holder.id], 'accept');
    expect((await w.vat(separate.fileId)).identifier?.state).toBe('belongs');
    const duplicate = (await w.claims(shared.id)).find((c) => c.predicate === 'vatID' && id(c) === w.a)!;
    if (reopen)
      await w.human.invoke(operation, {
        fileId: shared.id,
        edit: { action: 'reopenIdentifier', claimId: duplicate.id, expected: duplicate.editToken },
      });
    await w.human.invoke('drive/merge-graph-entities', { entityId: w.b, mergeIds: [w.a] });
    const copy = await w.vat(separate.fileId);
    expect(copy.status).toBe('accepted');
    expect(copy.decidedBy).toBe('auto:corroborates');
    expect(copy.identifier).toBeUndefined();
    const sharedRows = (await w.claims(shared.id)).filter((c) => c.predicate === 'vatID');
    expect(sharedRows.filter((c) => c.status === 'accepted').map((c) => c.id)).toEqual([holder.id]);
    expect(sharedRows.filter((c) => c.status === 'suggested').map((c) => c.id)).toEqual(reopen ? [duplicate.id] : []);
  });

  it('keeps new facts on the named entity, supports a merged holder and ignores a removed holder', async () => {
    const w = await setup();
    const file = await w.add('Lilac Press');
    await w.decide(file.id, [(await w.vat(file.id)).id], 'accept');
    const keeper = await w.named('Violet Print');
    await w.human.invoke('drive/merge-graph-entities', { entityId: keeper, mergeIds: [w.b] });
    const other = await w.add('Copper Workshop');
    const rows = await w.claims(other.id);
    expect(rows.every((c) => id(c) === w.a)).toBe(true);
    expect((await w.vat(other.id)).identifier).toMatchObject({ state: 'check', holders: [{ id: keeper }] });
    expect(id(await w.vat((await w.add('Lilac Press')).id))).toBe(keeper);
    const { removalToken } = await w.human.invoke<{ removalToken: string }>('drive/graph-entity', {
      entityId: keeper,
      profile: true,
    });
    await w.human.invoke('drive/remove-graph-entity', { entityId: keeper, expected: removalToken });
    const later = await w.vat((await w.add('Copper Workshop')).id);
    expect(later.status).toBe('suggested');
    expect(later.identifier).toBeUndefined();
  });

  it('leaves two accepted holders untouched and reports a conflict', async () => {
    const w = await setup();
    const a = await w.vat((await w.add('Copper Workshop')).id);
    const b = await w.vat((await w.add('Lilac Press')).id);
    for (const c of [a, b])
      w.database().prepare("UPDATE graph_claims SET status='accepted',decided_by='reviewer' WHERE id=?").run(c.id);
    await w.add('Copper Workshop');
    for (const c of [a, b]) {
      const result = await w.vat(c.fileId);
      expect(result.status).toBe('accepted');
      expect(result.identifier?.state).toBe('conflict');
    }
  });

  it('guards every listed source and restores the group without moving an unlisted document', async () => {
    const w = await setup();
    const rows: GraphClaim[] = [];
    for (let i = 0; i < 4; i++) rows.push(await w.vat((await w.add('Copper Workshop', true, true)).id));
    const [a, b, c, d] = rows as [GraphClaim, GraphClaim, GraphClaim, GraphClaim];
    const dest = id((await w.claims((await w.add('Maple Ink', false, true)).id))[0]!);
    await w.allowWrite(a.fileId);
    await expect(w.reader.invoke(operation, w.move([a, b], dest))).rejects.toMatchObject({ code: 'permission_denied' });
    const stale = w.move([a, b, c]);
    stale.edit.sources[2]!.claims[0]!.expected = '0'.repeat(64);
    await expect(w.human.invoke(operation, stale)).rejects.toMatchObject({ code: 'conflict' });
    expect((await w.vat(a.fileId)).status).toBe('suggested');
    const { undoId } = await w.human.invoke<{ undoId: string }>(operation, w.move([a, b, c]));
    for (const row of [a, b, c]) {
      const moved = await w.vat(row.fileId);
      expect(id(moved)).toBe(w.b);
      expect(moved.status).toBe('accepted');
      expect(moved.versionId).toBe(row.versionId);
    }
    expect((await w.vat(d.fileId)).status).toBe('suggested');
    await w.human.invoke(operation, { fileId: a.fileId, edit: { action: 'undo', groupId: undoId } });
    for (const row of rows) expect((await w.vat(row.fileId)).id).toBe(row.id);
    await w.decide(a.fileId, [a.id], 'accept');
    const accepted = await Promise.all(rows.map((row) => w.vat(row.fileId)));
    const moved = await w.human.invoke<{ undoId: string }>(operation, w.move(accepted));
    await w.human.invoke(operation, { fileId: a.fileId, edit: { action: 'undo', groupId: moved.undoId } });
    for (const row of rows) expect((await w.vat(row.fileId)).status).toBe('accepted');
  });
  it('only treats the four personal and organization identifiers as exclusive', () => {
    for (const key of ['se:personnummer', 'es:nif', 'se:orgnr', 'vatID']) expect(holderIdentifier(key)).toBe(true);
    for (const key of ['iban', 'email', 'telephone']) expect(holderIdentifier(key)).toBe(false);
  });

  it('settles pending copies on a correction and rolls them back with it', async () => {
    const w = await setup();
    const waiting = await w.vat((await w.add('Copper Workshop')).id);
    const file = await w.add('Lilac Press', false);
    const original = (await w.claims(file.id)).find((c) => c.predicate === 'address')!;
    const { undoId } = await w.human.invoke<{ undoId: string }>(operation, {
      fileId: file.id,
      edit: {
        action: 'change',
        claimId: original.id,
        expected: original.editToken,
        versionId: file.versionId,
        fact: {
          subject: { kind: 'existing', id: w.b },
          predicate: 'vatID',
          object: { kind: 'value', value },
          validTime: null,
        },
      },
    });
    expect((await w.vat(waiting.fileId)).identifier?.state).toBe('belongs');
    await w.human.invoke(operation, { fileId: file.id, edit: { action: 'undo', groupId: undoId } });
    expect((await w.vat(waiting.fileId)).status).toBe('suggested');
    expect((await w.vat(waiting.fileId)).identifier).toBeUndefined();
  });

  it('does not send family members’ other facts to the holder and keeps automatic history reversible', async () => {
    const w = await setup();
    const person = async (name: string, number = true) => {
      const file = await w.upload(ulid() + '.txt', 'x', ROOT_FOLDER_ID);
      const data = reading(name, number);
      data.entities[0]!.type = 'Person';
      await w.record(file, data);
      return file;
    };
    const h = await w.vat((await person('Wren Finch')).id);
    await w.decide(h.fileId, [h.id], 'accept');
    const fresh = await person('Remy Finch');
    const history = await w.vat(fresh.id);
    expect(history.status).toBe('superseded');
    expect(history.identifier).toMatchObject({ state: 'belongs', canReopen: true, holders: [{ id: id(h) }] });
    expect(id(history)).not.toBe(id(h));
    expect((await w.claims(fresh.id)).every((c) => id(c) === id(history))).toBe(true);
    const known = await person('Robin Finch', false);
    const other = id((await w.claims(known.id))[0]!);
    const later = await person('Robin Finch');
    expect((await w.claims(later.id)).every((c) => id(c) === other)).toBe(true);
    expect((await w.vat(later.id)).identifier?.state).toBe('check');
  });
});

it.each([
  ['r moss', false],
  ['rina may moss', false],
  ['rina lake', false],
  ['moss rina', false],
  ['tess moss', true],
])('distinguishes existing family members conservatively: %s', (name, different) => {
  expect(distinctPeople('rina moss', name)).toBe(different);
});

describe('fact keys (same meaning)', () => {
  const title = (value: string, validTime: string | null) => ({
    validTime, entities: [{ ref: 'p', type: 'Person', name: 'Lars Field' }],
    claims: [{ subject: 'p', predicate: 'jobTitle', object: { value }, quote: 'en calidad de ' + value }],
  });
  async function setup(first: string | null = 'Administrador Unico', date = '2021-03-02') {
    const w = await world();
    const add = async (value: string, validTime: string | null) => {
      const file = await w.upload(ulid() + '.txt');
      await w.record(file, title(value, validTime));
      return (await w.claims(file.id)).find(c => c.predicate === 'jobTitle' && c.versionId === file.versionId)!;
    };
    const current = first ? await add(first, date) : undefined;
    if (current) await w.decide(current.fileId, [current.id], 'accept');
    const meaning = (id: string) => w.database().prepare('SELECT * FROM graph_claim_meaning WHERE claim_id=?').get(id);
    const person = () => (current ?? { subject: { kind: 'entity', entity: { id: '' } } }).subject as { entity: { id: string } };
    const profile = async (entityId = person().entity.id) =>
      (await w.human.invoke<{ claims: GraphClaim[] }>('drive/graph-entity', { entityId, profile: true })).claims.filter(c => c.predicate === 'jobTitle');
    const queue = async () => (await w.human.invoke<{ claims: GraphClaim[] }>('drive/graph-suggestions', {})).claims;
    return { ...w, add, current, meaning, profile, queue };
  }

  it('files a spelling-only variant of the current title as another source (Q1)', async () => {
    const w = await setup();
    const variant = await w.add('ADMINISTRADOR  ÚNICO.', '2025-06-30');
    // The reading keeps what the document said; the meaning row says which fact it counts as.
    expect(variant).toMatchObject({ status: 'accepted', decidedBy: 'auto:same', object: { value: 'ADMINISTRADOR ÚNICO.' },
      quote: 'en calidad de ADMINISTRADOR ÚNICO.' });
    expect(w.meaning(variant.id)).toMatchObject({ fact_key: 'administrador unico', fact_text: 'Administrador Unico', how: 'auto', alias_id: null });
    expect((await w.queue()).map(c => c.id)).not.toContain(variant.id);
    // Another wording is still a change, until a person says otherwise.
    const other = await w.add('Administrador', '2025-07-01');
    expect(other).toMatchObject({ status: 'suggested', replaces: ['Administrador Unico'] });
    expect(w.meaning(other.id)).toBeUndefined();
    const accepted = (await w.profile()).filter(c => c.status === 'accepted');
    expect(groupFacts(accepted)).toMatchObject([{ documents: 2 }]);
    // Every place that compares accepted values sees one value: the queue's CTE reads the view.
    expect(w.database().prepare(`SELECT COUNT(DISTINCT fact_value) AS n FROM graph_claim_facts
      WHERE predicate='jobTitle' AND status='accepted'`).get()).toEqual({ n: 1 });
  });

  it('files waiting spelling variants when the title is accepted, each undoable', async () => {
    const w = await setup(null);
    const first = await w.add('Administrador Unico', '2021-03-02');
    const waiting = await w.add('administrador-único', '2024-01-01');
    expect(waiting.status).toBe('suggested');
    await w.decide(first.fileId, [first.id], 'accept');
    const filed = (await w.claims(waiting.fileId)).find(c => c.id === waiting.id)!;
    expect(filed).toMatchObject({ status: 'accepted', decidedBy: 'auto:same' });
    expect(w.meaning(waiting.id)).toMatchObject({ fact_key: 'administrador unico', fact_text: 'Administrador Unico' });
    await w.human.invoke('drive/correct-graph-fact', { fileId: waiting.fileId, edit: { action: 'undo', groupId: filed.matchUndoId } });
    expect((await w.claims(waiting.fileId)).find(c => c.id === waiting.id)).toMatchObject({ status: 'suggested', decidedBy: null });
    expect(w.meaning(waiting.id)).toBeUndefined();
  });

  it('undoing an exact copy filed with a bound reading leaves it waiting and unbound', async () => {
    const w = await setup(null);
    const first = await w.add('Administrador Unico', '2021-03-02');
    // Two documents in the same spelling, filed when the title is accepted, then both sent back to waiting.
    const a = await w.add('ADMINISTRADOR ÚNICO', '2025-06-30');
    const b = await w.add('ADMINISTRADOR ÚNICO', '2025-07-01');
    await w.decide(first.fileId, [first.id], 'accept');
    for (const c of [a, b]) {
      const row = (await w.claims(c.fileId)).find(x => x.id === c.id)!;
      await w.human.invoke('drive/correct-graph-fact', { fileId: c.fileId, edit: { action: 'undo', groupId: row.matchUndoId } });
    }
    expect([w.meaning(a.id), w.meaning(b.id)]).toEqual([undefined, undefined]);
    // One is bound to the fact, the way a person's "Same meaning" leaves it, and a person accepts it;
    // the other is its exact copy and is filed with the same meaning.
    w.database().prepare(`INSERT INTO graph_claim_meaning (claim_id, fact_key, fact_text, alias_id, how, actor, recorded_at, change_id)
      VALUES (?, 'administrador unico', 'Administrador Unico', NULL, 'person', 'p', '2026-01-01', 'c')`).run(a.id);
    await w.decide(a.fileId, [a.id], 'accept');
    const copy = (await w.claims(b.fileId)).find(c => c.id === b.id)!;
    expect(copy).toMatchObject({ status: 'accepted', decidedBy: 'auto:same', matchUndoId: expect.any(String) });
    await w.human.invoke('drive/correct-graph-fact', { fileId: b.fileId, edit: { action: 'undo', groupId: copy.matchUndoId } });
    expect((await w.claims(b.fileId)).find(c => c.id === b.id)).toMatchObject({ status: 'suggested' });
    expect(w.meaning(b.id)).toBeUndefined();
  });

  it('"This is not true" rejects every spelling of the fact, and undo brings them back', async () => {
    const w = await setup();
    const variant = await w.add('ADMINISTRADOR ÚNICO.', '2025-06-30');
    expect(variant).toMatchObject({ status: 'accepted', decidedBy: 'auto:same' });
    const current = (await w.claims(w.current!.fileId)).find(c => c.id === w.current!.id)!;
    const { undoId } = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', {
      fileId: current.fileId, edit: { action: 'false', claimId: current.id, expected: current.editToken } });
    for (const c of [current, variant]) expect((await w.claims(c.fileId)).find(x => x.id === c.id)).toMatchObject({ status: 'rejected' });
    await w.human.invoke('drive/correct-graph-fact', { fileId: current.fileId, edit: { action: 'undo', groupId: undoId } });
    expect((await w.claims(variant.fileId)).find(x => x.id === variant.id)).toMatchObject({ status: 'accepted', decidedBy: 'auto:same' });
    expect(w.meaning(variant.id)).toMatchObject({ fact_key: 'administrador unico' });
  });

  it('files an older spelling of an earlier title as earlier, and a newer one as a change (Q7)', async () => {
    const w = await setup('CEO', '2024-01-01');
    const old = await w.add('Administrador Unico', '2021-03-02');
    await w.human.invoke('drive/decide-graph-claims', { fileId: old.fileId, claimIds: [old.id], expected: [old.reviewToken], decision: 'earlier' });
    const older = await w.add('ADMINISTRADOR ÚNICO', '2019-05-01');
    expect(older).toMatchObject({ status: 'superseded', decidedBy: 'auto:earlier' });
    expect(w.meaning(older.id)).toMatchObject({ fact_key: 'administrador unico', fact_text: 'Administrador Unico' });
    expect((await w.add('administrador unico', '2025-01-01')).status).toBe('suggested');
    // The current title is untouched.
    expect((await w.profile()).filter(c => c.status === 'accepted').map(c => c.object.kind === 'value' && c.object.value)).toEqual(['CEO']);
  });

  it('drops the meaning when a person corrects a bound reading, and undo brings it back', async () => {
    const w = await setup();
    const variant = await w.add('ADMINISTRADOR ÚNICO', '2025-06-30');
    const row = (await w.claims(variant.fileId)).find(c => c.id === variant.id)!;
    const { undoId } = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: variant.fileId, edit: {
      action: 'change', claimId: variant.id, expected: row.editToken, versionId: row.versionId,
      fact: { subject: { kind: 'existing', id: w.current!.subject.kind === 'entity' ? w.current!.subject.entity.id : '' },
        predicate: 'jobTitle', object: { kind: 'value', value: 'Administrador Unico' }, validTime: '2025-06-30' } } });
    expect(w.meaning(variant.id)).toBeUndefined();
    expect((await w.claims(variant.fileId)).filter(c => c.status === 'accepted').map(c => c.decidedBy)).not.toContain('auto:same');
    await w.human.invoke('drive/correct-graph-fact', { fileId: variant.fileId, edit: { action: 'undo', groupId: undoId } });
    expect((await w.claims(variant.fileId)).find(c => c.id === variant.id)).toMatchObject({ status: 'accepted', decidedBy: 'auto:same' });
    expect(w.meaning(variant.id)).toMatchObject({ fact_text: 'Administrador Unico', how: 'auto' });
  });

  it('adds a manual spelling variant as more evidence, not a competing title', async () => {
    const w = await setup();
    const file = await w.upload('note.txt');
    const id = w.current!.subject.kind === 'entity' ? w.current!.subject.entity.id : '';
    await w.human.invoke('drive/correct-graph-fact', { fileId: file.id, edit: { action: 'add', versionId: file.versionId,
      fact: { subject: { kind: 'existing', id }, predicate: 'jobTitle', object: { kind: 'value', value: 'administrador único' }, validTime: null } } });
    expect(groupFacts((await w.profile()).filter(c => c.status === 'accepted'))).toMatchObject([{ documents: 2 }]);
    // A different wording still refuses, as before.
    await expect(w.human.invoke('drive/correct-graph-fact', { fileId: file.id, edit: { action: 'add', versionId: file.versionId,
      fact: { subject: { kind: 'existing', id }, predicate: 'jobTitle', object: { kind: 'value', value: 'Administrador' }, validTime: null } } }))
      .rejects.toMatchObject({ code: 'conflict' });
  });
});

describe('same meaning', () => {
  const title = (value: string, validTime: string | null, predicate = 'jobTitle') => ({
    validTime, entities: [{ ref: 'p', type: 'Person', name: 'Lars Markus Field' }],
    claims: [{ subject: 'p', predicate, object: { value }, quote: 'en calidad de ' + value }],
  });
  async function setup(first: string | null = 'Administrador Unico', options: { folder?: string; predicate?: string } = {}) {
    const w = await world();
    const add = async (value: string, validTime: string | null, folder?: string, predicate = options.predicate ?? 'jobTitle') => {
      const file = await w.upload(ulid() + '.txt', 'x', folder);
      await w.record(file, title(value, validTime, predicate));
      return (await w.claims(file.id)).find(c => c.predicate === predicate && c.versionId === file.versionId)!;
    };
    const current = first ? await add(first, '2021-03-02', options.folder) : undefined;
    if (current) await w.decide(current.fileId, [current.id], 'accept');
    const db = w.database();
    const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    const meaning = (id: string) => db.prepare('SELECT * FROM graph_claim_meaning WHERE claim_id=?').get(id) as Record<string, unknown> | undefined;
    const claim = async (c: GraphClaim) => (await w.claims(c.fileId)).find(x => x.id === c.id)!;
    const entityId = () => (current!.subject as { entity: { id: string } }).entity.id;
    const profile = async (as = w.human) =>
      (await as.invoke<{ claims: GraphClaim[] }>('drive/graph-entity', { entityId: entityId(), profile: true })).claims.filter(c => c.predicate === (options.predicate ?? 'jobTitle'));
    const queue = async () => (await w.human.invoke<{ claims: GraphClaim[] }>('drive/graph-suggestions', {})).claims;
    const same = (c: GraphClaim, extra: object = {}, as = w.human) => as.invoke<{ changed: number; claims: GraphClaim[]; undoId?: string }>(
      'drive/decide-graph-claims', { fileId: c.fileId, claimIds: [c.id], expected: [c.reviewToken], decision: 'same', ...extra });
    return { ...w, add, current, db, count, meaning, claim, entityId, profile, queue, same };
  }

  it('undoing the waiting copy that a "same" filed leaves it waiting and unbound', async () => {
    const w = await setup();
    const suggestion = await w.add('Administrador', '2025-06-30');
    const copy = await w.add('Administrador', '2025-07-01');
    await w.same(suggestion);
    const filed = await w.claim(copy);
    expect(filed).toMatchObject({ status: 'accepted', decidedBy: 'auto:same', factValue: 'Administrador Unico', matchUndoId: expect.any(String) });
    await w.human.invoke('drive/correct-graph-fact', { fileId: copy.fileId, edit: { action: 'undo', groupId: filed.matchUndoId } });
    expect(w.meaning(copy.id)).toBeUndefined();
    // Waiting again, like an undone exact match: it matches the fact through the confirmed wording, and is bound to nothing.
    const waiting = await w.claim(copy);
    expect(waiting).toMatchObject({ status: 'suggested', decidedBy: null, matchesCurrent: true, replaces: [] });
    expect(waiting.factValue).toBeUndefined();
    // A person accepting it files it as a source of the fact, through the confirmed wording.
    await w.decide(copy.fileId, [copy.id], 'accept');
    const alias = w.db.prepare('SELECT id FROM graph_fact_aliases').get() as { id: string };
    expect(await w.claim(copy)).toMatchObject({ status: 'accepted', factValue: 'Administrador Unico' });
    expect(w.meaning(copy.id)).toMatchObject({ fact_key: 'administrador unico', alias_id: alias.id, how: 'person' });
  });

  it('"This is not true" on the fact also rejects the readings in a confirmed wording', async () => {
    const w = await setup();
    const wording = await w.add('Administrador', '2025-06-30');
    await w.same(wording);
    const current = await w.claim(w.current!);
    await w.human.invoke('drive/correct-graph-fact', { fileId: current.fileId, edit: { action: 'false', claimId: current.id, expected: current.editToken } });
    expect([(await w.claim(current)).status, (await w.claim(wording)).status]).toEqual(['rejected', 'rejected']);
  });

  it('keeps the current value and adds the document as a source (the trigger case)', async () => {
    const w = await setup();
    const suggestion = await w.add('Administrador', '2025-06-30');
    expect(suggestion).toMatchObject({ status: 'suggested', replaces: ['Administrador Unico'],
      sameMeaning: { allowed: true, hint: true, current: 'Administrador Unico' } });
    const answer = await w.same(suggestion);
    expect(answer.undoId).toMatch(/^[0-9A-Z]{26}$/);
    const kept = await w.claim(suggestion);
    // The reading keeps what the document said; only the decision columns change.
    expect(kept).toMatchObject({ status: 'accepted', object: { value: 'Administrador' }, quote: 'en calidad de Administrador',
      factValue: 'Administrador Unico' });
    expect(kept.decidedBy).toMatch(/^same:/);
    const alias = w.db.prepare('SELECT * FROM graph_fact_aliases').get() as Record<string, unknown>;
    expect(alias).toMatchObject({ subject_id: w.entityId(), predicate: 'jobTitle', employer_entity_id: null, fact_key: 'administrador unico',
      alias_key: 'administrador', alias_text: 'Administrador', source_claim_id: suggestion.id, change_id: answer.undoId, revoked_at: null });
    expect(w.meaning(suggestion.id)).toMatchObject({ fact_key: 'administrador unico', fact_text: 'Administrador Unico', alias_id: alias.id, how: 'person' });
    expect(w.db.prepare('SELECT action, group_id FROM graph_edits WHERE claim_id=?').all(suggestion.id)).toEqual([{ action: 'same', group_id: answer.undoId }]);
    // The current value is untouched, and it now has one more document and a wording.
    const current = (await w.profile()).find(c => c.id === w.current!.id)!;
    expect(current).toMatchObject({ status: 'accepted', decidedBy: w.current!.subject.kind && expect.any(String),
      aliases: [{ id: alias.id, text: 'Administrador', documents: 1, removable: true }] });
    expect(current.aliasRevision).toMatch(/^[0-9a-f]{64}$/);
    expect(groupFacts((await w.profile()).filter(c => c.status === 'accepted'))).toMatchObject([{ documents: 2 }]);
  });

  it('refuses without a current value, against two, outside job titles, on stale tokens and unreadable evidence, writing nothing', async () => {
    const none = await setup(null);
    const alone = await none.add('Administrador', '2025-06-30');
    expect(alone.sameMeaning).toBeUndefined();
    await expect(none.same(alone)).rejects.toMatchObject({ code: 'conflict' });

    const w = await setup();
    const suggestion = await w.add('Administrador', '2025-06-30');
    await expect(w.same(suggestion, { expected: undefined })).rejects.toMatchObject({ code: 'conflict' });
    await expect(w.same(suggestion, { expected: ['0'.repeat(64)] })).rejects.toMatchObject({ code: 'conflict' });
    await expect(w.same(suggestion, { sourceFiles: [w.current!.fileId] })).rejects.toMatchObject({ code: 'conflict' });
    // Somebody else's reader cannot change the document.
    await expect(w.same(suggestion, {}, w.reader)).rejects.toMatchObject({ code: 'permission_denied' });

    const addresses = await setup('Pine Road 1', { predicate: 'address' });
    const moved = await addresses.add('Birch Road 2', '2025-06-30');
    expect(moved.sameMeaning).toBeUndefined();
    await expect(addresses.same(moved)).rejects.toMatchObject({ code: 'conflict' });

    // A legacy conflict: two current titles. Resolve it first.
    const legacy = await w.add('Gerente', '2024-01-01');
    w.db.prepare("UPDATE graph_claims SET status='accepted', decided_by='legacy' WHERE id=?").run(legacy.id);
    const fresh = await w.claim(suggestion);
    expect(fresh.sameMeaning?.allowed).toBe(false);
    await expect(w.same(fresh)).rejects.toMatchObject({ code: 'conflict' });
    for (const table of ['graph_fact_aliases', 'graph_claim_meaning']) expect(w.count(table)).toBe(0);
    expect((await w.claim(suggestion)).status).toBe('suggested');
  });

  it('refuses when the current value is in a document the reviewer cannot read', async () => {
    const w = await setup();
    const suggestion = await w.add('Administrador', '2025-06-30', w.shared.id);
    await w.allowWrite(suggestion.fileId);
    const seen = (await w.reader.invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId: suggestion.fileId })).claims[0]!;
    expect(seen).toMatchObject({ replacementUnavailable: true });
    expect(seen.sameMeaning).toBeUndefined();
    await expect(w.same(seen, {}, w.reader)).rejects.toMatchObject({ code: 'conflict' });
    expect(w.count('graph_fact_aliases')).toBe(0);
  });

  it('files later documents and waiting suggestions through the alias, but not another form of the word', async () => {
    const w = await setup();
    const waiting = await w.add('administrador', '2024-02-01');
    const suggestion = await w.add('Administrador', '2025-06-30');
    await w.same(suggestion);
    expect(await w.claim(waiting)).toMatchObject({ status: 'accepted', decidedBy: 'auto:same', factValue: 'Administrador Unico' });
    const later = await w.add('ADMINISTRADOR', '2026-01-10');
    expect(later).toMatchObject({ status: 'accepted', decidedBy: 'auto:same' });
    expect(w.meaning(later.id)).toMatchObject({ how: 'auto', alias_id: w.meaning(suggestion.id)!.alias_id });
    expect((await w.queue()).map(c => c.id)).not.toContain(later.id);
    const other = await w.add('Administradora', '2026-02-01');
    // Not alike by the fixed rule (no word in common, more than two letters apart): offered, not highlighted.
    expect(other).toMatchObject({ status: 'suggested', sameMeaning: { allowed: true, hint: false } });
    // Bound sources are never competing titles, and the queue does not see the fact as in conflict.
    expect(w.db.prepare(`SELECT COUNT(DISTINCT fact_value) AS n FROM graph_claim_facts WHERE predicate='jobTitle' AND status='accepted'`).get()).toEqual({ n: 1 });
    expect(groupFacts((await w.profile()).filter(c => c.status === 'accepted'))).toMatchObject([{ documents: 4 }]);
  });

  it('undoes the decision with everything filed through its alias, and refuses once the document changed', async () => {
    const w = await setup();
    const suggestion = await w.add('Administrador', '2025-06-30');
    const { undoId } = await w.same(suggestion);
    const later = await w.add('ADMINISTRADOR', '2026-01-10');
    expect(later.status).toBe('accepted');
    await w.human.invoke('drive/correct-graph-fact', { fileId: suggestion.fileId, edit: { action: 'undo', groupId: undoId } });
    expect(await w.claim(suggestion)).toMatchObject({ status: 'suggested', decidedBy: null });
    expect(await w.claim(later)).toMatchObject({ status: 'suggested', decidedBy: null });
    expect(w.count('graph_claim_meaning')).toBe(0);
    expect(w.db.prepare('SELECT revoked_at IS NOT NULL AS revoked, revocation_id FROM graph_fact_aliases').get()).toEqual({ revoked: 1, revocation_id: undoId });
    expect((await w.add('Administrador', '2026-03-01')).status).toBe('suggested');

    const again = await w.claim(suggestion);
    const second = await w.same(again);
    await w.upload(again.fileName!, 'new text');
    await expect(w.human.invoke('drive/correct-graph-fact', { fileId: again.fileId, edit: { action: 'undo', groupId: second.undoId } }))
      .rejects.toMatchObject({ code: 'conflict' });
  });

  it('moves the whole fact to history on a change of title, and the value coming back revives its wordings', async () => {
    const w = await setup();
    const suggestion = await w.add('Administrador', '2025-06-30');
    await w.same(suggestion);
    const ceo = await w.add('CEO', '2026-01-01');
    expect(ceo.replaces).toEqual(['Administrador Unico']);
    await w.human.invoke('drive/decide-graph-claims', { ...guarded(ceo.fileId, [ceo]), replaceCurrent: true });
    const history = (await w.profile()).filter(c => c.status === 'superseded');
    expect(history.map(c => c.id).sort()).toEqual([w.current!.id, suggestion.id].sort());
    expect(history.find(c => c.id === w.current!.id)!.aliases).toMatchObject([{ text: 'Administrador' }]);
    // An older document gets the earlier fact's wording through an explicit earlier decision's date rules.
    const back = await w.add('Administrador Unico', '2026-06-01');
    await w.human.invoke('drive/decide-graph-claims', { ...guarded(back.fileId, [back]), replaceCurrent: true });
    expect((await w.profile()).find(c => c.id === back.id)!.aliases).toMatchObject([{ text: 'Administrador' }]);
    expect((await w.add('Administrador', '2026-07-01'))).toMatchObject({ status: 'accepted', decidedBy: 'auto:same' });
  });

  it('files an older wording of an earlier title as earlier (Q7), and the current alias wins over an exact earlier value', async () => {
    const w = await setup('CEO');
    w.db.prepare("UPDATE graph_claims SET valid_time='2024-01-01' WHERE id=?").run(w.current!.id);
    const old = await w.add('Administrador Unico', '2021-03-02');
    await w.human.invoke('drive/decide-graph-claims', { fileId: old.fileId, claimIds: [old.id], expected: [old.reviewToken], decision: 'earlier' });
    // A person says an older document's "Administrador" was the same as that earlier title, by hand on the row.
    const older = await w.add('Administrador', '2019-05-01');
    w.db.prepare(`INSERT INTO graph_fact_aliases (id,subject_type,subject_id,predicate,employer_entity_id,fact_key,alias_key,alias_text,
      source_claim_id,actor,created_at,change_id) VALUES ('a1','entity',?,'jobTitle',NULL,'administrador unico','administrador','Administrador',?,'p','2026-01-01','c1')`)
      .run(w.entityId(), older.id);
    expect(await w.add('ADMINISTRADOR', '2018-01-01')).toMatchObject({ status: 'superseded', decidedBy: 'auto:earlier' });
    const newer = await w.add('ADMINISTRADOR', '2025-01-01');
    expect(newer).toMatchObject({ status: 'suggested', replaces: ['CEO'] });
  });

  it('hides an alias carried only by an unreadable document, and keeps it per employer context (Q4)', async () => {
    const w = await setup('Administrador Unico', { folder: undefined });
    // The current value is readable to the reader; the wording only comes from a document they cannot open.
    const shared = await w.add('Administrador Unico', '2022-01-01', w.shared.id);
    expect(shared.status).toBe('accepted');
    const suggestion = await w.add('Administrador', '2025-06-30');
    await w.same(suggestion);
    const forReader = (await w.reader.invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId: shared.fileId })).claims[0]!;
    expect(forReader).toMatchObject({ id: shared.id, aliases: [] });
    expect((await w.profile()).find(c => c.id === shared.id)!.aliases).toMatchObject([{ text: 'Administrador' }]);
  });

  it('does not bind a reading accepted to replace the title through a wording the reviewer cannot see', async () => {
    const w = await setup(null);
    const current = await w.add('Administrador Unico', '2021-03-02', w.shared.id);
    await w.decide(current.fileId, [current.id], 'accept');
    const waiting = await w.add('Administrador', '2025-07-01', w.shared.id);
    // The wording is confirmed from a document only the owner can open; the copy the reader can open is sent back to waiting.
    const hiddenSource = await w.add('Administrador', '2025-06-30');
    await w.same(hiddenSource);
    await w.human.invoke('drive/correct-graph-fact', { fileId: waiting.fileId, edit: { action: 'undo', groupId: (await w.claim(waiting)).matchUndoId } });
    // That document stops being a source of the title; the wording it gave stays confirmed.
    const gone = await w.claim(hiddenSource);
    await w.human.invoke('drive/correct-graph-fact', { fileId: gone.fileId, edit: { action: 'source', claimId: gone.id, expected: gone.editToken } });
    const seen = (await w.reader.invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId: waiting.fileId })).claims[0]!;
    expect(seen).toMatchObject({ status: 'suggested', replaces: ['Administrador Unico'] });
    await w.allowWrite(waiting.fileId);
    await w.reader.invoke('drive/decide-graph-claims', { fileId: waiting.fileId, claimIds: [seen.id], decision: 'accept',
      replaceCurrent: true, expected: [seen.reviewToken] });
    expect(await w.claim(waiting)).toMatchObject({ status: 'accepted' });
    expect(w.meaning(waiting.id)).toBeUndefined();
    expect(w.db.prepare('SELECT status FROM graph_claims WHERE id=?').get(current.id)).toEqual({ status: 'superseded' });
  });

  it('keeps a wording another person confirmed too when the first undoes theirs', async () => {
    const w = await setup(null);
    const folder = async (name: string) => (await w.human.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name })).id;
    const [common, mine, theirs] = [await folder('Common'), await folder('Mine'), await folder('Theirs')];
    const current = await w.add('Administrador Unico', '2021-03-02', common);
    await w.decide(current.fileId, [current.id], 'accept');
    const [a, r] = [await w.memberOf(common, mine), await w.memberOf(common, theirs)];
    const first = await w.add('Administrador', '2025-06-30', mine);
    const second = await w.add('Administrador', '2025-07-01', theirs);
    const sameAs = async (as: typeof a, c: GraphClaim) => {
      const seen = (await as.invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId: c.fileId })).claims[0]!;
      return as.invoke<{ undoId: string }>('drive/decide-graph-claims', { fileId: c.fileId, claimIds: [c.id], expected: [seen.reviewToken], decision: 'same' });
    };
    const mineUndo = (await sameAs(a, first)).undoId;
    // The wording reached them only through a document they cannot open, so it was not filed for them.
    expect((await w.claim(second)).status).toBe('suggested');
    // While the owner has taken that document out as a source, the other person confirms the same wording;
    // the owner then puts it back, so both confirmations stand.
    const taken = await w.claim(first);
    const { undoId: putBack } = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', {
      fileId: taken.fileId, edit: { action: 'source', claimId: taken.id, expected: taken.editToken } });
    const theirsUndo = (await sameAs(r, second)).undoId;
    await w.human.invoke('drive/correct-graph-fact', { fileId: taken.fileId, edit: { action: 'undo', groupId: putBack } });
    expect(await w.claim(first)).toMatchObject({ status: 'accepted' });
    const alias = w.db.prepare('SELECT id FROM graph_fact_aliases').get() as { id: string };
    expect(w.meaning(second.id)).toMatchObject({ alias_id: alias.id, how: 'person' });
    await a.invoke('drive/correct-graph-fact', { fileId: first.fileId, edit: { action: 'undo', groupId: mineUndo } });
    // Their confirmation still carries the wording, and it is now theirs to undo.
    expect(w.db.prepare('SELECT revoked_at, change_id FROM graph_fact_aliases WHERE id=?').get(alias.id)).toEqual({ revoked_at: null, change_id: theirsUndo });
    expect(await w.add('Administrador', '2026-01-01', theirs)).toMatchObject({ status: 'accepted', decidedBy: 'auto:same' });
    await r.invoke('drive/correct-graph-fact', { fileId: second.fileId, edit: { action: 'undo', groupId: theirsUndo } });
    expect(w.db.prepare('SELECT revoked_at FROM graph_fact_aliases WHERE id=?').get(alias.id)).not.toEqual({ revoked_at: null });
  });

  it.each([['an assigned', 'employer-1', 'suggested'], ['the unassigned', null, 'accepted']])(
    'matches an alias kept in %s context only in that context (Q4)', async (_, employer, status) => {
      const w = await setup();
      w.db.prepare(`INSERT INTO graph_fact_aliases (id,subject_type,subject_id,predicate,employer_entity_id,fact_key,alias_key,alias_text,
        source_claim_id,actor,created_at,change_id) VALUES ('a1','entity',?,'jobTitle',?,'administrador unico','administrador','Administrador',?,'p','2026-01-01','c1')`)
        .run(w.entityId(), employer, w.current!.id);
      expect((await w.add('Administrador', '2026-01-01')).status).toBe(status);
    });
});

describe('same meaning across a merge', () => {
  async function setup() {
    const w = await world();
    const db = w.database();
    const add = async (person: string, value: string, validTime: string) => {
      const file = await w.upload(ulid() + '.txt');
      await w.record(file, { validTime, entities: [{ ref: 'p', type: 'Person', name: person }],
        claims: [{ subject: 'p', predicate: 'jobTitle', object: { value }, quote: value }] });
      return (await w.claims(file.id)).find(c => c.predicate === 'jobTitle')!;
    };
    const accept = (c: GraphClaim) => w.decide(c.fileId, [c.id], 'accept');
    const same = (c: GraphClaim) => w.human.invoke('drive/decide-graph-claims', { fileId: c.fileId, claimIds: [c.id], expected: [c.reviewToken], decision: 'same' });
    const id = (c: GraphClaim) => (c.subject as { entity: { id: string } }).entity.id;
    const merge = (into: GraphClaim, other: GraphClaim) => w.human.invoke('drive/merge-graph-entities', { entityId: id(into), mergeIds: [id(other)] });
    const aliases = () => db.prepare('SELECT id, subject_id, revoked_at, revoked_by FROM graph_fact_aliases ORDER BY created_at, id').all() as Record<string, unknown>[];
    const logged = () => JSON.parse((db.prepare('SELECT aliases FROM graph_merges').get() as { aliases: string }).aliases);
    const claim = async (c: GraphClaim) => (await w.claims(c.fileId)).find(x => x.id === c.id)!;
    // A person with a title and a confirmed second wording of it.
    const withWording = async (person: string) => {
      const current = await add(person, 'Administrador Unico', '2021-03-02');
      await accept(current);
      const wording = await add(person, 'Administrador', '2025-06-30');
      const { undoId } = await same(wording) as { undoId: string };
      return { current, wording, undoId };
    };
    return { ...w, db, add, accept, same, id, merge, aliases, logged, claim, withWording };
  }

  it('binds the other person’s reading of a confirmed wording and logs it, keeping its decision', async () => {
    const w = await setup();
    const a = await w.withWording('Lars Field');
    const b = await w.add('Lars M. Field', 'Administrador', '2024-01-01');
    await w.accept(b);
    const decidedBy = (await w.claim(b)).decidedBy;
    await w.merge(a.current, b);
    expect(await w.claim(b)).toMatchObject({ status: 'accepted', decidedBy, factValue: 'Administrador Unico' });
    expect(w.db.prepare('SELECT how, fact_key FROM graph_claim_meaning WHERE claim_id=?').get(b.id)).toEqual({ how: 'merge', fact_key: 'administrador unico' });
    expect(w.logged()).toMatchObject({ rekeyed: [], bound: [{ claimId: b.id, before: null }] });
  });

  it('keeps the wording a merged reading is bound through when the confirmation is undone', async () => {
    const w = await setup();
    const a = await w.withWording('Lars Field');
    const b = await w.add('Lars M. Field', 'Administrador', '2024-01-01');
    await w.accept(b);
    await w.merge(a.current, b);
    const [alias] = w.aliases();
    await w.human.invoke('drive/correct-graph-fact', { fileId: a.wording.fileId, edit: { action: 'undo', groupId: a.undoId } });
    expect(await w.claim(a.wording)).toMatchObject({ status: 'suggested' });
    // The merged reading still counts as the title through that wording, so the wording stays, visible and live.
    expect(w.aliases()).toEqual([expect.objectContaining({ id: alias!.id, revoked_at: null })]);
    expect(await w.claim(b)).toMatchObject({ status: 'accepted', factValue: 'Administrador Unico' });
    expect(w.db.prepare('SELECT how, alias_id FROM graph_claim_meaning WHERE claim_id=?').get(b.id)).toEqual({ how: 'merge', alias_id: alias!.id });
  });

  it('never leaves an accepted reading bound through a revoked wording, on any path', async () => {
    const w = await setup();
    const orphans = () => w.db.prepare(`SELECT c.id FROM graph_claims c JOIN graph_claim_meaning m ON m.claim_id = c.id
      JOIN graph_fact_aliases a ON a.id = m.alias_id WHERE c.status = 'accepted' AND a.revoked_at IS NOT NULL`).all();
    const edit = async (c: GraphClaim, action: 'source' | 'false') => {
      const now = await w.claim(c);
      return (await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: now.fileId, edit: { action, claimId: now.id, expected: now.editToken } })).undoId;
    };
    const undo = (c: GraphClaim, groupId: string) => w.human.invoke('drive/correct-graph-fact', { fileId: c.fileId, edit: { action: 'undo', groupId } });

    // Confirm, file a later copy, merge a person with the same wording (two rows collapse), undo with carriers left.
    const a = await w.withWording('Lars Field');
    expect(orphans()).toEqual([]);
    const copy = await w.add('Lars Field', 'Administrador', '2026-01-01');
    expect(copy).toMatchObject({ status: 'accepted', decidedBy: 'auto:same' });
    const b = await w.withWording('Lars M. Field');
    await w.merge(a.current, b.current);
    expect(w.aliases().filter(r => !r.revoked_at)).toHaveLength(1);
    expect(orphans()).toEqual([]);
    await undo(a.wording, a.undoId);
    expect(w.aliases().filter(r => !r.revoked_at)).toHaveLength(1);
    expect(orphans()).toEqual([]);

    // Another person: a fact taken as not true and back, a filed copy withdrawn, then the wording revoked.
    const c = await w.withWording('Cora Lind');
    const filed = await w.add('Cora Lind', 'Administrador', '2026-01-01');
    expect(filed).toMatchObject({ status: 'accepted', decidedBy: 'auto:same' });
    await undo(c.current, await edit(c.current, 'false'));
    expect(orphans()).toEqual([]);
    const withdrawn = await edit(filed, 'source');
    await undo(c.wording, c.undoId);
    expect(orphans()).toEqual([]);
    // Putting the withdrawn copy back would bind it through the wording that is gone: refused.
    await expect(undo(filed, withdrawn)).rejects.toMatchObject({ code: 'conflict' });
    expect(orphans()).toEqual([]);
  });

  it('re-keys the merged person’s wordings and files the kept person’s waiting suggestion as the same fact', async () => {
    const w = await setup();
    const waiting = await w.add('Lars Field', 'Administrador', '2024-01-01');
    expect(waiting.status).toBe('suggested');
    const b = await w.withWording('Lars M. Field');
    const [alias] = w.aliases();
    await w.merge(waiting, b.current);
    expect(w.aliases()).toEqual([expect.objectContaining({ id: alias!.id, subject_id: w.id(waiting), revoked_at: null })]);
    expect(w.logged().rekeyed).toEqual([{ id: alias!.id, subjectId: w.id(b.current), employer: null }]);
    // The merged person's own reading of that wording corroborates it; either way it is the same fact.
    expect(await w.claim(waiting)).toMatchObject({ status: 'accepted', factValue: 'Administrador Unico' });
    expect(w.db.prepare('SELECT alias_id FROM graph_claim_meaning WHERE claim_id=?').get(waiting.id)).toEqual({ alias_id: alias!.id });
  });

  it('collapses the same wording confirmed for both to the oldest', async () => {
    const w = await setup();
    const a = await w.withWording('Lars Field');
    const b = await w.withWording('Lars M. Field');
    const [older, newer] = w.aliases();
    await w.merge(b.current, a.current);
    const rows = w.aliases();
    expect(rows.filter(r => !r.revoked_at).map(r => r.id)).toEqual([older!.id]);
    expect(rows.find(r => r.id === newer!.id)!.revoked_by).toMatch(/^merge:/);
    expect(w.db.prepare('SELECT DISTINCT alias_id FROM graph_claim_meaning').all()).toEqual([{ alias_id: older!.id }]);
    expect(w.logged().rekeyed).toEqual(expect.arrayContaining([expect.objectContaining({ collapsedInto: older!.id })]));
  });

  it('still refuses two titles no confirmed wording links', async () => {
    const w = await setup();
    const a = await w.withWording('Lars Field');
    const b = await w.add('Lars M. Field', 'CEO', '2024-01-01');
    await w.accept(b);
    await expect(w.merge(a.current, b)).rejects.toMatchObject({ code: 'conflict' });
    expect(w.db.prepare('SELECT COUNT(*) AS n FROM graph_merges').get()).toEqual({ n: 0 });
  });
});
