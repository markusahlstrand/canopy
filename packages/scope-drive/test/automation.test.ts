import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { driveManifest, driveModule, DRIVE_PERM, ROOT_FOLDER_ID } from '../src/index.js';
import { ROLES } from '../src/provision.js';
import { DatabaseSync } from 'node:sqlite';
import {
  conditionHolds, globMatches,
  type AutomationItem, type FileFactsRow, type FlowDelivery, type LegacyFlow,
} from '../spec/model.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'automation-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  const owner = principalId.parse(ulid()), source = principalId.parse(ulid()), editor = principalId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'auto', name: 'Auto' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  await host.provisionBlobStore(staff, { tenantId: t, vertical: 'drive', binding: 'BLOBS' });
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  for (const p of [owner, source]) await host.admin.assignRole(staff, { principalId: p, roleKey: 'owner', node: { tenantId: t, scopeId: s } });
  await host.admin.assignRole(staff, { principalId: editor, roleKey: 'editor', node: { tenantId: t, scopeId: s } });
  await host.admin.grant(staff, { principalId: source, permission: DRIVE_PERM.landSource, node: { tenantId: t, scopeId: s }, grantedBy: source });
  const human = await host.getScope(owner, t, s), member = await host.getScope(editor, t, s), connector = await host.getScope(source, t, s);
  const bytes = await host.attachments(owner, t, s), connectorBytes = await host.attachments(source, t, s);
  const upload = async (name: string, text: string, folderId = ROOT_FOLDER_ID) => {
    const file = await human.invoke<{ id: string }>('drive/ensure-file', { folderId, name });
    const a = await bytes.upload({ entity: { entityType: 'file', entityId: file.id }, filename: name, contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode(text) });
    const written = await human.invoke<{ id: string; current_version_id: string }>('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: a.id } });
    return { id: file.id, versionId: written.current_version_id };
  };
  const claim = async () => (await human.invoke<{ items: AutomationItem[] }>('drive/automation-claim', {})).items;
  const emitted = async (type: string) => (await host.admin.queryScope(staff, t, s, { sql: `SELECT COUNT(*) FROM _substrat_outbox WHERE type = '${type}'` })).rows[0]![0];
  const lastPayload = async (type: string) => JSON.parse(String((await host.admin.queryScope(staff, t, s, { sql: `SELECT payload FROM _substrat_outbox WHERE type = '${type}' ORDER BY id DESC LIMIT 1` })).rows[0]![0])) as Record<string, unknown>;
  /** A flow row as a space kept it before flows moved out: only old installs still have them. */
  const legacyRow = (id: string, definition: unknown) => {
    const db = new DatabaseSync(join(dir, `${t}__${s}.sqlite`));
    db.prepare(`INSERT INTO drive_flows (id, name, enabled, definition_json, author, author_sub, created_at, updated_at, last_run_at, failures, paused_reason)
      VALUES (?, 'Statements', 1, ?, ?, 'sub-1', '2026-11-14T00:00:00Z', '2026-11-14T00:00:00Z', NULL, 0, NULL)`).run(id, JSON.stringify(definition), owner);
    db.close();
  };
  /** An empty folder deleted, as `removeFolders` leaves it once the storage it is on has confirmed. */
  const dropFolder = (id: string) => {
    const db = new DatabaseSync(join(dir, `${t}__${s}.sqlite`));
    db.prepare('DELETE FROM drive_folders WHERE id = ?').run(id);
    db.close();
  };
  return { dropFolder, host, human, member, connector, bytes, connectorBytes, upload, claim, emitted, lastPayload, legacyRow, owner, t, s };
}

const definition = {
  trigger: { on: 'arrived' },
  conditions: [{ field: 'folder', op: 'under', path: 'Statements' }],
  actions: [{ type: 'copy', space: 'other', folderId: 'f1', alsoIn: [] }],
  mode: 'ask', versions: 'first',
};

describe('the automation queue', () => {
  it('queues each uploaded version with the person who wrote it, and drains in order', async () => {
    const w = await world();
    const a = await w.upload('a.txt', 'one');
    const b = await w.upload('b.txt', 'two');
    const items = await w.claim();
    expect(items.map((i) => [i.fileId, i.versionId, i.trigger, i.actor])).toEqual([
      [a.id, a.versionId, 'arrived', w.owner],
      [b.id, b.versionId, 'arrived', w.owner],
    ]);
    expect(items[0]!.file).toMatchObject({ name: 'a.txt', folderPath: '', versionId: a.versionId, copiedByFlow: false });
    expect(await w.human.invoke('drive/automation-pending')).toEqual({ queued: 2, legacyFlows: 0 });
    expect(await w.human.invoke('drive/automation-ack', { upTo: items[0]!.seq })).toEqual({ dropped: 1 });
    expect((await w.claim()).map((i) => i.fileId)).toEqual([b.id]);
  });

  it('queues a version a connector syncs in, with no person behind it', async () => {
    const w = await world();
    const upsert = { connectionId: 'c', itemId: 'tx-1', kind: 'file' as const, path: 'Statement.pdf', name: 'Statement.pdf', change: 'upsert' as const,
      previousPath: null, size: 3, contentType: 'application/pdf', lastModifiedAt: null, webUrl: null, content: 'follows' as const };
    const landed = await w.connector.invoke<{ entity: { entityType: string; entityId: string } }>('drive/land-source-change', upsert);
    const att = await w.connectorBytes.upload({ entity: landed.entity, filename: 'Statement.pdf', contentType: 'application/pdf', visibility: 'internal', body: new Uint8Array([1, 2, 3]) });
    await w.connector.invoke('drive/land-source-change', { ...upsert, change: 'content', attachment: att, replaces: null });
    const items = await w.claim();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ fileId: landed.entity.entityId, trigger: 'arrived', actor: null });
  });

  it('is only for managers', async () => {
    const w = await world();
    await expect(w.member.invoke('drive/automation-claim', {})).rejects.toThrow();
    await expect(w.member.invoke('drive/legacy-flows')).rejects.toThrow();
    await expect(w.member.invoke('drive/flow-deliveries', {})).rejects.toThrow();
  });
});

describe('categories', () => {
  it('lets a person overrule the AI, and never the other way round', async () => {
    const w = await world();
    const a = await w.upload('a.txt', 'one');
    await w.human.invoke('drive/automation-ack', { upTo: 1_000 });
    const ai = await w.human.invoke<{ changed: boolean }>('drive/set-file-category', { fileId: a.id, category: 'bank-statement', source: 'ai', confidence: 0.9, expectedVersionId: a.versionId });
    expect(ai.changed).toBe(true);
    expect((await w.claim()).map((i) => i.trigger)).toEqual(['classified']);
    // The same answer again is no change, and queues nothing.
    expect((await w.human.invoke<{ changed: boolean }>('drive/set-file-category', { fileId: a.id, category: 'bank-statement', source: 'ai', confidence: 0.9 })).changed).toBe(false);
    await w.human.invoke('drive/set-file-category', { fileId: a.id, category: 'invoice', source: 'person' });
    const after = await w.human.invoke<{ changed: boolean }>('drive/set-file-category', { fileId: a.id, category: 'receipt', source: 'ai', confidence: 1 });
    expect(after.changed).toBe(false);
    const details = await w.human.invoke<{ category: { id: string; source: string; confidence: number | null } }>('drive/file-details', { fileId: a.id });
    expect(details.category).toMatchObject({ id: 'invoice', source: 'person', confidence: null });
    // Clearing hands the file back to the AI.
    await w.human.invoke('drive/set-file-category', { fileId: a.id, category: null, source: 'person' });
    expect((await w.human.invoke<{ changed: boolean }>('drive/set-file-category', { fileId: a.id, category: 'receipt', source: 'ai', confidence: 1 })).changed).toBe(true);
    expect(await w.emitted('drive.file-classified')).toBe(4);
  });

  it('shows flows the AI\u2019s category only for the version it read; a person\u2019s stands', async () => {
    const w = await world();
    const a = await w.upload('a.txt', 'one');
    await w.human.invoke('drive/set-file-category', { fileId: a.id, category: 'bank-statement', source: 'ai', confidence: 0.9, expectedVersionId: a.versionId });
    expect((await w.human.invoke<FileFactsRow>('drive/file-facts', { fileId: a.id })).category).toMatchObject({ id: 'bank-statement' });
    const again = await w.upload('a.txt', 'two');
    expect(again.versionId).not.toBe(a.versionId);
    expect((await w.human.invoke<FileFactsRow>('drive/file-facts', { fileId: a.id })).category).toBeNull();
    await w.human.invoke('drive/set-file-category', { fileId: a.id, category: 'invoice', source: 'person' });
    await w.upload('a.txt', 'three');
    expect((await w.human.invoke<FileFactsRow>('drive/file-facts', { fileId: a.id })).category).toMatchObject({ id: 'invoice', source: 'person' });
    // Saving the description hands back the automation fields too, so the panel keeps them.
    const saved = await w.human.invoke<{ category: unknown }>('drive/update-file-details', { fileId: a.id, description: 'd', labels: [], expectedRevision: 0 });
    expect(saved.category).toMatchObject({ id: 'invoice' });
  });

  it('refuses an AI answer about a version that has been replaced', async () => {
    const w = await world();
    const a = await w.upload('a.txt', 'one');
    await expect(w.human.invoke('drive/set-file-category', { fileId: a.id, category: 'x', source: 'ai', confidence: 1, expectedVersionId: 'old' })).rejects.toThrow('older version');
  });
});

describe('flows', () => {
  it('hands its space-local flows to the runner, and forgets one with or without its history', async () => {
    const w = await world();
    w.legacyRow('old-1', definition);
    expect((await w.human.invoke<{ legacyFlows: number }>('drive/automation-pending')).legacyFlows).toBe(1);
    const { flows } = await w.human.invoke<{ flows: LegacyFlow[] }>('drive/legacy-flows');
    expect(flows).toEqual([expect.objectContaining({ id: 'old-1', name: 'Statements', enabled: true, authorSub: 'sub-1', definition })]);
    const a = await w.upload('a.txt', 'one');
    await w.human.invoke('drive/record-flow-delivery', { flowId: 'old-1', fileId: a.id, versionId: a.versionId, state: 'proposed' });
    // Moved out: the row goes, its history stays.
    await w.human.invoke('drive/delete-flow', { id: 'old-1', deliveries: false });
    expect((await w.human.invoke<{ flows: LegacyFlow[] }>('drive/legacy-flows')).flows).toEqual([]);
    expect((await w.human.invoke<{ deliveries: FlowDelivery[] }>('drive/flow-deliveries', { flowId: 'old-1' })).deliveries).toHaveLength(1);
    // Deleted: its history here goes too.
    await w.human.invoke('drive/delete-flow', { id: 'old-1' });
    expect((await w.human.invoke<{ deliveries: FlowDelivery[] }>('drive/flow-deliveries', { flowId: 'old-1' })).deliveries).toEqual([]);
  });

  it('moves a delivery only from the states it expects', async () => {
    const w = await world();
    const a = await w.upload('a.txt', 'one');
    type Recorded = { delivery: FlowDelivery | null; changed: boolean; previous: string };
    const record = (state: string, expect?: string[], detail?: Record<string, unknown>) =>
      w.human.invoke<Recorded>('drive/record-flow-delivery', { flowId: 'flow-1', fileId: a.id, versionId: a.versionId, state, ...(expect ? { expect } : {}), ...(detail ? { detail } : {}) });
    expect((await record('proposed', ['none'])).changed).toBe(true);
    expect((await record('proposed', ['none'])).changed).toBe(false);
    const approved = await record('approved', ['proposed']);
    expect(approved).toMatchObject({ changed: true, previous: 'proposed', delivery: { state: 'approved', fileName: 'a.txt' } });
    expect((await record('approved', ['proposed'])).changed).toBe(false);
    expect((await record('running', ['approved'])).delivery!.attempts).toBe(1);
    const failed = await record('failed', undefined, { error: 'boom' });
    expect(failed.delivery).toMatchObject({ state: 'failed', detail: { error: 'boom' } });
    const deliveries = await w.human.invoke<{ deliveries: FlowDelivery[] }>('drive/flow-deliveries', { flowId: 'flow-1' });
    expect(deliveries.deliveries).toHaveLength(1);
  });

  it('lists candidates after a time', async () => {
    const w = await world();
    const a = await w.upload('a.txt', 'one');
    const all = await w.human.invoke<{ files: FileFactsRow[] }>('drive/flow-candidates', { since: null });
    expect(all.files.map((f) => f.fileId)).toEqual([a.id]);
    const later = await w.human.invoke<{ files: FileFactsRow[] }>('drive/flow-candidates', { since: new Date(Date.now() + 60_000).toISOString() });
    expect(later.files).toEqual([]);
  });

  it('says which folders a file is in by id, as they are now, and never the top one', async () => {
    const w = await world();
    const folder = async (name: string, parentId = ROOT_FOLDER_ID) => (await w.human.invoke<{ id: string }>('drive/create-folder', { parentId, name })).id;
    const finance = await folder('Finance'), qonto = await folder('Qonto', finance), year = await folder('2026', qonto), other = await folder('Other');
    const top = await w.upload('top.txt', 'a'), a = await w.upload('a.txt', 'b', year);
    const facts = (fileId: string) => w.human.invoke<FileFactsRow>('drive/file-facts', { fileId });
    const holds = async (folderId: string, below = true) => conditionHolds({ field: 'in-folder', space: 'auto', folderId, below }, await facts(a.id));

    expect((await facts(top.id)).folderIds).toEqual([]);
    expect((await facts(a.id)).folderIds.toSorted()).toEqual([finance, qonto, year].toSorted());
    // The queue and the candidates answer the same as one file does.
    const queued = (await w.claim()).map((i) => i.file!), { files } = await w.human.invoke<{ files: FileFactsRow[] }>('drive/flow-candidates', { since: null });
    for (const list of [queued, files]) expect(list.find((f) => f.fileId === a.id)!.folderIds).toEqual((await facts(a.id)).folderIds);

    // Renamed, moved, and a folder above it renamed.
    await w.human.invoke('drive/rename-folder', { folderId: qonto, name: 'Bank papers' });
    expect(await holds(qonto)).toBe(true);
    await w.human.invoke('drive/move-folder', { folderId: qonto, parentId: other });
    expect([await holds(qonto), await holds(other), await holds(finance)]).toEqual([true, true, false]);
    await w.human.invoke('drive/rename-folder', { folderId: other, name: 'Archive' });
    expect(await facts(a.id)).toMatchObject({ folderPath: 'Archive/Bank papers/2026' });
    expect([await holds(qonto), await holds(qonto, false), await holds(year, false)]).toEqual([true, false, true]);

    // Moved out, the file is in it no more.
    await w.human.invoke('drive/move-file', { fileId: a.id, folderId: finance });
    expect(await holds(qonto)).toBe(false);
  });

  it('is in no folder that was deleted, wherever its files went', async () => {
    const w = await world();
    const { id: folderId } = await w.human.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Invoices' });
    const a = await w.upload('a.txt', 'x', folderId), b = await w.upload('b.txt', 'y');
    const inIt = async (fileId: string) => conditionHolds({ field: 'in-folder', space: 'auto', folderId, below: true }, await w.human.invoke<FileFactsRow>('drive/file-facts', { fileId }));
    expect([await inIt(a.id), await inIt(b.id)]).toEqual([true, false]);

    await w.human.invoke('drive/move-file', { fileId: a.id, folderId: ROOT_FOLDER_ID });
    w.dropFolder(folderId);
    await expect(w.human.invoke('drive/get-folder', { folderId })).rejects.toMatchObject({ code: 'not_found' });
    expect([await inIt(a.id), await inIt(b.id)]).toEqual([false, false]);
  });

  it('leaves out a folder above that whoever asks may not see', async () => {
    const w = await world();
    const folder = async (name: string, parentId = ROOT_FOLDER_ID) => (await w.human.invoke<{ id: string }>('drive/create-folder', { parentId, name })).id;
    const hidden = await folder('Private'), shared = await folder('Shared', hidden);
    const a = await w.upload('a.txt', 'x', shared);
    // This one reads the inner folder only, and has no role in the space.
    const guest = principalId.parse(ulid());
    await w.host.admin.grant(platformActorId.parse(ulid()), {
      principalId: guest, permission: DRIVE_PERM.read, node: { tenantId: w.t, scopeId: w.s }, entity: { entityType: 'folder', entityId: shared }, grantedBy: w.owner,
    });
    const facts = await (await w.host.getScope(guest, w.t, w.s)).invoke<FileFactsRow>('drive/file-facts', { fileId: a.id });
    expect(facts.folderIds).toEqual([shared]);
    expect(conditionHolds({ field: 'in-folder', space: 'auto', folderId: hidden, below: true }, facts)).toBe(false);
  });

  it('marks a file a flow copied in, so it is known as a copy', async () => {
    const w = await world();
    const file = await w.human.invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name: 'copy.txt' });
    await w.human.invoke('drive/record-file-origin', { fileId: file.id, flowId: 'f', sourceScope: 's', sourceFileId: 'x', sourceVersionId: 'v' });
    const att = await w.bytes.upload({ entity: { entityType: 'file', entityId: file.id }, filename: 'copy.txt', contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode('x') });
    await w.human.invoke('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: att.id } });
    const [item] = await w.claim();
    expect(item!.file!.copiedByFlow).toBe(true);
    expect((await w.human.invoke<{ origin: { flowId: string } }>('drive/file-details', { fileId: file.id })).origin).toMatchObject({ flowId: 'f', sourceFileId: 'x', sourceVersionId: 'v' });
    // The same flow copying a later version moves its mark; another flow can't claim the file.
    await w.human.invoke('drive/record-file-origin', { fileId: file.id, flowId: 'f', sourceScope: 's', sourceFileId: 'x', sourceVersionId: 'v2' });
    await w.human.invoke('drive/record-file-origin', { fileId: file.id, flowId: 'g', sourceScope: 's', sourceFileId: 'y', sourceVersionId: 'v3' });
    expect((await w.human.invoke<{ origin: { flowId: string } }>('drive/file-details', { fileId: file.id })).origin).toMatchObject({ flowId: 'f', sourceFileId: 'x', sourceVersionId: 'v2' });
  });
});

describe('a3doc send failures', () => {
  it('shows the failure on the file, and a retry carries the failed request and its categories', async () => {
    const w = await world();
    const fiscal = await w.human.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Fiscal' });
    const a = await w.upload('Recibo.txt', 'one');
    await w.human.invoke('drive/record-source', { provider: 'canopy.a3doc', connectionId: 'c', account: 'ACME', folder: 'F', canUpload: true });
    await w.human.invoke('drive/send-source-file', { fileId: a.id, alsoIn: [fiscal.id] });
    await expect(w.human.invoke('drive/retry-source-send', { fileId: a.id })).rejects.toThrow('still being sent');
    expect((await w.human.invoke<{ send: unknown }>('drive/file-details', { fileId: a.id })).send).toMatchObject({ state: 'sending', error: null });
    await w.connector.invoke('drive/source-write-journal', { key: `a3doc:failed:${a.id}`, value: { error: 'a3doc said no', eventId: 'evt-1' } });
    expect((await w.human.invoke<{ send: unknown }>('drive/file-details', { fileId: a.id })).send).toMatchObject({ state: 'failed', error: 'a3doc said no', attempts: 1 });
    // Kept by folder id, and resolved (and checked) again at the retry.
    const retried = await w.human.invoke('drive/retry-source-send', { fileId: a.id });
    expect(retried).toMatchObject({ retryOf: 'evt-1', alsoIn: ['Fiscal'] });
    expect(await w.emitted('a3doc.files-requested')).toBe(2);
    expect(await w.lastPayload('a3doc.files-requested')).toMatchObject({ retryOf: 'evt-1', alsoIn: ['Fiscal'] });
    expect((await w.human.invoke<{ send: unknown }>('drive/file-details', { fileId: a.id })).send).toMatchObject({ state: 'sending' });
  });

  it('closes the request a retry replaces, so a late redelivery of it can send nothing', async () => {
    const w = await world();
    const a = await w.upload('Recibo.txt', 'one');
    await w.human.invoke('drive/record-source', { provider: 'canopy.a3doc', connectionId: 'c', account: 'ACME', folder: 'F', canUpload: true });
    await w.human.invoke('drive/send-source-file', { fileId: a.id });
    const journal = (key: string, value?: unknown) => w.connector.invoke<{ value: unknown }>('drive/source-write-journal', { key, ...(value === undefined ? {} : { value }) });
    const attempted = { status: 'pending', startedAt: 'then', files: [{ attachmentId: 'x', name: 'Recibo.txt' }] };
    await journal('a3doc:write:evt-1', attempted);
    await journal(`a3doc:failed:${a.id}`, { error: 'a3doc said no', eventId: 'evt-1' });
    await w.human.invoke('drive/retry-source-send', { fileId: a.id });
    // The new request still reads what the old one did; the old one can write no more, nor speak for the file.
    expect((await journal('a3doc:write:evt-1')).value).toEqual({ ...attempted, superseded: true });
    await expect(journal('a3doc:write:evt-1', attempted)).rejects.toThrow('asked for again');
    await journal(`a3doc:failed:${a.id}`, { error: 'again no', eventId: 'evt-1' });
    expect((await w.human.invoke<{ send: unknown }>('drive/file-details', { fileId: a.id })).send).toMatchObject({ state: 'sending', error: null });
  });

  it('gives a dead session token one renewal, however often it is claimed', async () => {
    const w = await world();
    const claim = async (dead: string, id: string) => (await w.connector.invoke<{ value: { claim: string } }>('drive/source-write-journal', { key: 'a3doc:renewal', value: { mark: 'm', dead, claim: id, at: 'now' } })).value.claim;
    expect(await Promise.all([claim('one', 'a'), claim('one', 'b'), claim('one', 'c')])).toEqual(['a', 'a', 'a']);
    expect(await claim('two', 'd')).toBe('d');
    await expect(w.member.invoke('drive/source-write-journal', { key: 'a3doc:session' })).rejects.toThrow();
  });

  it('lets only the connector record a failure', async () => {
    const w = await world();
    await expect(w.member.invoke('drive/source-write-journal', { key: 'a3doc:failed:x', value: { error: 'e' } })).rejects.toThrow();
  });
});

describe('matching', () => {
  const facts = { name: 'Statement 2026-10.PDF', folderId: 'y', folderIds: ['y', 's'], folderPath: 'Statements/2026', labels: ['Bank'], category: { id: 'bank-statement', confidence: 0.8, source: 'ai' as const } };
  it('checks each kind of condition', () => {
    expect(conditionHolds({ field: 'folder', op: 'under', path: 'Statements' }, facts)).toBe(true);
    expect(conditionHolds({ field: 'folder', op: 'is', path: 'Statements' }, facts)).toBe(false);
    expect(conditionHolds({ field: 'folder', op: 'under', path: 'State' }, facts)).toBe(false);
    expect(conditionHolds({ field: 'folder', op: 'under', path: '' }, facts)).toBe(true);
    expect(conditionHolds({ field: 'name', op: 'contains', value: 'statement' }, facts)).toBe(true);
    expect(conditionHolds({ field: 'name', op: 'matches', value: 'Statement *.pdf' }, facts)).toBe(true);
    expect(conditionHolds({ field: 'extension', values: ['.pdf'] }, facts)).toBe(true);
    expect(conditionHolds({ field: 'label', value: 'bank' }, facts)).toBe(true);
    expect(conditionHolds({ field: 'category', values: ['bank-statement'], minConfidence: 0.9 }, facts)).toBe(false);
    expect(conditionHolds({ field: 'category', values: ['bank-statement'], minConfidence: 0.7 }, facts)).toBe(true);
    expect(conditionHolds({ field: 'category', values: ['bank-statement'], minConfidence: 0.99 }, { ...facts, category: { id: 'bank-statement', confidence: null, source: 'person' } })).toBe(true);
    expect(conditionHolds({ field: 'ask', question: 'Is it?' }, facts)).toBe('ask');
  });
  it('treats a pattern as literal except for * and ?', () => {
    expect(globMatches('a.b(1)*', 'A.B(1) copy')).toBe(true);
    expect(globMatches('a.b', 'axb')).toBe(false);
    expect(globMatches('*.PDF', 'statement.pdf')).toBe(true);
    expect(globMatches('st?t*', 'stat')).toBe(true);
    expect(globMatches('*a*a*a*a*a*a*a*a*b', 'a'.repeat(5_000))).toBe(false);
    expect(globMatches('', '')).toBe(true);
    expect(globMatches('**', 'x')).toBe(true);
  });
});
