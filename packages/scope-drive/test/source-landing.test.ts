import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { FILE_SOURCE_MAX_FILE_BYTES, platformActorId, principalId, scopeId, tenantId, type FileSourceChange } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { driveManifest, driveModule, DRIVE_PERM, ROOT_FOLDER_ID } from '../src/index.js';
import { ROLES } from '../src/provision.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'source-landing-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  const owner = principalId.parse(ulid()), source = principalId.parse(ulid()), editor = principalId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'source', name: 'Source' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  await host.provisionBlobStore(staff, { tenantId: t, vertical: 'drive', binding: 'BLOBS' });
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  for (const p of [owner, source]) await host.admin.assignRole(staff, { principalId: p, roleKey: 'owner', node: { tenantId: t, scopeId: s } });
  await host.admin.assignRole(staff, { principalId: editor, roleKey: 'editor', node: { tenantId: t, scopeId: s } });
  await host.admin.grant(staff, { principalId: source, permission: DRIVE_PERM.landSource, node: { tenantId: t, scopeId: s }, grantedBy: source });
  const stub = await host.getScope(source, t, s), human = await host.getScope(owner, t, s), member = await host.getScope(editor, t, s);
  const land = <O = { entity: { entityType: string; entityId: string } }>(input: FileSourceChange) => stub.invoke<O>('drive/land-source-change', input);
  const bytes = await host.attachments(source, t, s);
  const connect = (canUpload = true, connectionId = 'connection', provider = 'canopy.a3doc') =>
    human.invoke('drive/record-source', { provider, connectionId, account: 'ACME', folder: 'Facturas', canUpload });
  const upsert = (itemId: string, path: string, kind: 'file' | 'folder' = 'file') => ({
    connectionId: 'connection', itemId, kind, path, name: path.split('/').at(-1)!, change: 'upsert' as const,
    previousPath: null, size: 5, contentType: 'text/plain', lastModifiedAt: null, webUrl: null, content: kind === 'file' ? 'follows' as const : null,
  });
  /** How many events of `type` the scope has emitted. */
  const emitted = async (type: string) => (await host.admin.queryScope(staff, t, s, { sql: `SELECT COUNT(*) FROM _substrat_outbox WHERE type = '${type}'` })).rows[0]![0];
  /** The payload of the newest event of `type`. */
  const lastPayload = async (type: string) => JSON.parse(String((await host.admin.queryScope(staff, t, s, { sql: `SELECT payload FROM _substrat_outbox WHERE type = '${type}' ORDER BY id DESC LIMIT 1` })).rows[0]![0])) as unknown;
  /** Make a folder one only the space's owners see, as the migration's column records it (nobody can through the drive yet). */
  const restrict = (folderId: string) => (host as unknown as { scopeDbFor(t: string, s: string): { prepare(sql: string): { run(...a: string[]): unknown } } })
    .scopeDbFor(t, s).prepare('UPDATE drive_folders SET restricted = 1 WHERE id = ?').run(folderId);
  /** Put a file somewhere here without asking the storage, as a change that outlived its move leaves it. */
  const placeHere = (fileId: string, folderId: string) => (host as unknown as { scopeDbFor(t: string, s: string): { prepare(sql: string): { run(...a: string[]): unknown } } })
    .scopeDbFor(t, s).prepare('UPDATE drive_files SET folder_id = ? WHERE id = ?').run(folderId, fileId);
  return { land, upsert, bytes, stub, human, member, connect, emitted, lastPayload, restrict, placeHere };
}

it('keeps item and version identity on redelivery and appends changed content', async () => {
  const w = await world();
  const input = w.upsert('doc@1', 'Invoice.txt');
  const first = await w.land(input);
  expect(await w.land(input)).toEqual(first);
  const attachment = await w.bytes.upload({ entity: first.entity, filename: input.name, contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode('first') });
  const content = { ...input, change: 'content' as const, attachment, replaces: null };
  await w.land(content);
  const get = () => w.stub.invoke<{ file: { id: string; current_version_id: string }; version: { blob_ref: string } }>('drive/get-file', { fileId: first.entity.entityId });
  const one = await get();
  await w.land(content);
  expect(await get()).toEqual(one);
  const second = await w.bytes.upload({ entity: first.entity, filename: input.name, contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode('second') });
  await w.land({ ...content, attachment: second, replaces: attachment.id });
  expect((await get()).version.blob_ref).toBe(second.id);
  expect((await get()).file.current_version_id).not.toBe(one.file.current_version_id);
  await expect(w.land({ ...content, replaces: null })).rejects.toThrow('stale source content');
  await w.land({ ...input, path: 'Renamed.txt', name: 'Renamed.txt', content: 'unchanged', previousPath: input.path });
  expect((await get()).file.id).toBe(first.entity.entityId);
});

it('says what a file shows now, and takes `replaces` by content: an id a retry left behind still names it', async () => {
  const w = await world();
  const input = w.upsert('doc', 'Invoice.txt');
  const { entity } = await w.land(input);
  const put = (text: string, by = w.bytes) => by.upload({ entity, filename: input.name, contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode(text) });
  const content = (attachment: Awaited<ReturnType<typeof put>>, replaces: string | null) => w.land({ ...input, change: 'content' as const, attachment, replaces });
  const current = async () => (await w.land<{ current: unknown }>(input)).current;
  expect(await current()).toBeNull();
  const first = await put('first'), again = await put('first');
  await content(first, null);
  // The connector's call failed, and its retry landed the same bytes as another attachment.
  await content(again, null);
  expect(await current()).toEqual({ attachmentId: first.id, landed: true });
  const second = await put('second');
  await content(second, again.id);
  expect(await current()).toEqual({ attachmentId: second.id, landed: true });
  // An older content is still stale, whichever of its ids names it, and so is one never landed.
  for (const stale of [first.id, again.id, null, (await put('third')).id]) await expect(content(await put('late'), stale)).rejects.toThrow('stale source content');
  // A person's version is not this connection's, and nothing the source knew replaces it.
  const mine = await put('mine');
  await w.human.invoke('drive/record-version', { fileId: entity.entityId, location: { source: 'blob', blobRef: mine.id } });
  expect(await current()).toEqual({ attachmentId: mine.id, landed: false });
  await expect(content(await put('fourth'), second.id)).rejects.toThrow('stale source content');
});

it('a file the storage renamed to .age did not arrive as one: its plain version is not restored', async () => {
  const w = await world();
  const input = w.upsert('doc', 'plans.sketch');
  const { entity } = await w.land(input);
  const put = (contentType: string, text: string) => w.bytes.upload({ entity, filename: input.name, contentType, visibility: 'internal', body: new TextEncoder().encode(text) });
  const get = async () => (await w.stub.invoke<{ file: { current_version_id: string; original_name: string | null } }>('drive/get-file', { fileId: entity.entityId })).file;
  const plain = await put('application/octet-stream', 'plain');
  await w.land({ ...input, change: 'content', attachment: plain, replaces: null });
  const versionId = (await get()).current_version_id;
  await w.land({ ...input, change: 'content', attachment: await put('application/vnd.age', 'sealed'), replaces: plain.id });
  await w.land({ ...input, path: 'plans.age', name: 'plans.age', content: 'unchanged', previousPath: input.path });
  expect((await get()).original_name).toBe('plans.sketch');
  await expect(w.human.invoke('drive/restore-version', { fileId: entity.entityId, versionId })).rejects.toMatchObject({ code: 'validation_failed', message: expect.stringContaining('is encrypted') });
  // Deleted there and back under the same name, one that always was .age still goes back to an older version; back under another name, it does not.
  for (const [itemId, name, back, restores] of [['old', 'Old.age', 'Old.age', true], ['lost', 'Lost.age', 'Lost.txt', false]] as const) {
    const held = w.upsert(itemId, name);
    const { entity: file } = await w.land(held);
    const save = (contentType: string, text: string) => w.bytes.upload({ entity: file, filename: name, contentType, visibility: 'internal', body: new TextEncoder().encode(text) });
    const now = async () => (await w.stub.invoke<{ file: { current_version_id: string } }>('drive/get-file', { fileId: file.entityId })).file.current_version_id;
    const older = await save('application/octet-stream', 'older');
    await w.land({ ...held, change: 'content', attachment: older, replaces: null });
    const olderId = await now();
    await w.land({ ...held, change: 'content', attachment: await save('application/vnd.age', 'newer'), replaces: older.id });
    await w.land({ ...held, change: 'delete', reason: 'deleted' });
    await w.land({ ...held, path: back, name: back, content: 'unchanged' });
    if (back !== name) await w.land({ ...held, content: 'unchanged', previousPath: back });
    const restored = w.human.invoke('drive/restore-version', { fileId: file.entityId, versionId: olderId });
    if (restores) await restored; else await expect(restored).rejects.toMatchObject({ code: 'validation_failed' });
  }
  // Any other rename there is not remembered, as before.
  const other = w.upsert('other', 'Tax.txt');
  const { entity: tax } = await w.land(other);
  await w.land({ ...other, path: 'Tax 2026.txt', name: 'Tax 2026.txt', content: 'unchanged', previousPath: other.path });
  expect((await w.stub.invoke<{ file: { original_name: string | null } }>('drive/get-file', { fileId: tax.entityId })).file.original_name).toBeNull();
});

it('deletes only the named item, frees its name, and restores its identity', async () => {
  const w = await world();
  const folder = await w.land(w.upsert('folder', 'Invoices', 'folder'));
  const input = w.upsert('first', 'Invoices/Tax.txt');
  const first = await w.land(input);
  const sibling = await w.land(w.upsert('second', 'Invoices/Other.txt'));
  const del = { ...input, change: 'delete' as const, reason: 'deleted' as const };
  await w.land(del); await w.land(del);
  const replacement = await w.land(w.upsert('third', 'Invoices/Tax.txt'));
  expect(replacement.entity.entityId).not.toBe(first.entity.entityId);
  await w.land({ ...w.upsert('folder', 'Invoices', 'folder'), change: 'delete', reason: 'moved-out' });
  expect(await w.stub.invoke('drive/get-file', { fileId: sibling.entity.entityId })).toBeTruthy();
  expect(await w.stub.invoke('drive/get-folder', { folderId: folder.entity.entityId })).toBeTruthy();
  await w.land({ ...w.upsert('third', 'Invoices/Tax.txt'), change: 'delete', reason: 'deleted' });
  expect(await w.land(input)).toEqual(first);
});

it('refuses landing by an ordinary owner and rejects path traversal and foreign attachments', async () => {
  const w = await world();
  await expect(w.human.invoke('drive/land-source-change', w.upsert('doc', 'Tax.txt'))).rejects.toThrow();
  await expect(w.land(w.upsert('doc', '../Tax.txt'))).rejects.toThrow('valid segments');
  const a = await w.land(w.upsert('a', 'A.txt'));
  await w.land(w.upsert('b', 'B.txt'));
  const attachment = await w.bytes.upload({ entity: a.entity, filename: 'A.txt', contentType: 'text/plain', visibility: 'internal', body: new Uint8Array([1]) });
  await expect(w.land({ ...w.upsert('b', 'B.txt'), change: 'content', attachment, replaces: null })).rejects.toThrow('another file');
});


it('adopts the upload echo without duplicating the local file or its version', async () => {
  const w = await world();
  const file = await w.stub.invoke<{ id: string }>('drive/ensure-file', { folderId: 'root', name: 'Upload.txt' });
  const attachment = await w.bytes.upload({ entity: { entityType: 'file', entityId: file.id }, filename: 'Upload.txt', contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode('upload') });
  await w.stub.invoke('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: attachment.id } });
  const first = await w.stub.invoke<{file: {current_version_id: string}}>('drive/get-file', {fileId: file.id});
  await w.connect();
  await w.stub.invoke('drive/send-source-file', { fileId: file.id });
  const echoed = await w.land(w.upsert('uploaded-doc', 'Upload.txt'));
  expect(echoed.entity.entityId).toBe(file.id);
  const copy = await w.bytes.upload({ entity: echoed.entity, filename: 'Upload.txt', contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode('upload') });
  await w.land({ ...w.upsert('uploaded-doc', 'Upload.txt'), change: 'content', attachment: copy, replaces: null });
  const after = await w.stub.invoke<{file: {current_version_id: string}}>('drive/get-file', {fileId: file.id});
  expect(after.file.current_version_id).toBe(first.file.current_version_id);
});

it('lets an item that took a file being sent by its name alone lose it again, until its content lands there', async () => {
  const w = await world();
  await w.connect();
  const file = await w.human.invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name: 'Scan.pdf' });
  const put = (text: string) => w.bytes.upload({ entity: { entityType: 'file', entityId: file.id }, filename: 'Scan.pdf', contentType: 'application/pdf', visibility: 'internal', body: new TextEncoder().encode(text) });
  await w.human.invoke('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: (await put('mine')).id } });
  await w.human.invoke('drive/send-source-file', { fileId: file.id });
  const entityOf = async (itemId: string, name: string) => (await w.land(w.upsert(itemId, name))).entity.entityId;
  const state = async () => (await w.human.invoke<{ file: { state: string; name: string } }>('drive/get-file', { fileId: file.id })).file;
  const stranger = { ...w.upsert('stranger', 'Scan.pdf') };

  expect(await entityOf('stranger', 'Scan.pdf')).toBe(file.id);
  await expect(w.land({ ...stranger, change: 'content', attachment: await put('theirs'), replaces: null })).rejects.toThrow('stale source content');
  for (const itemId of ['stranger', 'oversized']) {
    await expect(w.land({ ...w.upsert(itemId, 'Scan.pdf'), content: 'too-large' })).rejects.toThrow('source file name is occupied');
  }
  await w.human.invoke('drive/send-source-file', { fileId: file.id }); // asking again is still harmless
  // Deleted at the source, it takes nothing with it.
  const { connectionId, itemId, kind, path, name } = stranger;
  await w.land({ change: 'delete', connectionId, itemId, kind, path, name, reason: 'deleted' });
  expect(await state()).toMatchObject({ state: 'live', name: 'Scan.pdf' });
  // Renamed at the source, it is a file of its own.
  await entityOf('stranger', 'Scan.pdf');
  expect(await entityOf('stranger', 'Theirs.pdf')).not.toBe(file.id);
  expect(await state()).toMatchObject({ state: 'live', name: 'Scan.pdf' });

  // The next of that name takes the file over, and the one whose content lands keeps it.
  expect(await entityOf('another', 'Scan.pdf')).toBe(file.id);
  expect(await entityOf('echo', 'Scan.pdf')).toBe(file.id);
  await w.land({ ...w.upsert('echo', 'Scan.pdf'), change: 'content', attachment: await put('mine'), replaces: null });
  await expect(entityOf('another', 'Scan.pdf')).rejects.toThrow('source file name is occupied');
  await entityOf('echo', 'Renamed.pdf');
  expect(await state()).toMatchObject({ state: 'live', name: 'Renamed.pdf' });
});

it('drops an existing provisional claim when the upload customer changes', async () => {
  const w = await world();
  const connect = (uploadCustomerMark: string) => w.human.invoke('drive/record-source', {
    provider: 'canopy.a3doc', connectionId: 'connection', account: 'ACME', folder: 'Facturas', canUpload: true, uploadCustomerMark,
  });
  await connect('a'.repeat(64));
  const file = await w.human.invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name: 'Scan.pdf' });
  const attachment = await w.bytes.upload({ entity: { entityType: 'file', entityId: file.id }, filename: 'Scan.pdf', contentType: 'application/pdf', visibility: 'internal', body: new TextEncoder().encode('mine') });
  await w.human.invoke('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: attachment.id } });
  await w.human.invoke('drive/send-source-file', { fileId: file.id });
  const claim = w.upsert('unrelated', 'Scan.pdf');
  expect((await w.land(claim)).entity.entityId).toBe(file.id);

  await connect('b'.repeat(64));
  await expect(w.land({ ...claim, change: 'content', attachment, replaces: null })).rejects.toThrow('source content has no live item');
  await w.land({ ...claim, change: 'delete', reason: 'deleted' });
  expect(await w.human.invoke('drive/get-file', { fileId: file.id })).toMatchObject({ file: { state: 'live', name: 'Scan.pdf' } });
  await expect(w.land(w.upsert('new-stranger', 'Scan.pdf'))).rejects.toThrow('source file name is occupied');

  await w.human.invoke('drive/retry-source-send', { fileId: file.id });
  const echo = w.upsert('echo', 'Scan.pdf');
  expect((await w.land(echo)).entity.entityId).toBe(file.id);
  await w.land({ ...echo, change: 'content', attachment, replaces: null });
  expect(await w.human.invoke('drive/file-details', { fileId: file.id })).toMatchObject({ send: null });
});

it('moves a renamed folder\'s descendants and leaves look-alike siblings alone', async () => {
  const w = await world();
  const top = await w.land(w.upsert('top', 'Año 🧾_%', 'folder'));
  const child = await w.land(w.upsert('child', 'Año 🧾_%/Q1', 'folder'));
  const deep = await w.land(w.upsert('deep', 'Año 🧾_%/Q1/Ene', 'folder'));
  const sibling = await w.land(w.upsert('sibling', 'Año 🧾_%x', 'folder'));
  await w.land({ ...w.upsert('top', '2026', 'folder'), previousPath: 'Año 🧾_%' });
  const pathOf = async (folderId: string) => (await w.stub.invoke<{ path: string }>('drive/get-folder', { folderId })).path;
  expect(await pathOf(top.entity.entityId)).toBe('2026');
  expect(await pathOf(child.entity.entityId)).toBe('2026/Q1');
  expect(await pathOf(deep.entity.entityId)).toBe('2026/Q1/Ene');
  expect(await pathOf(sibling.entity.entityId)).toBe('Año 🧾_%x');
});

it('sends a connected upload once and refuses to replace it', async () => {
  const w = await world();
  const file = await w.stub.invoke<{ id: string }>('drive/ensure-file', { folderId: 'root', name: 'Draft.txt' });
  const entity = { entityType: 'file', entityId: file.id };
  const upload = (text: string) => w.bytes.upload({ entity, filename: 'Draft.txt', contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode(text) });
  const one = await upload('one');
  await w.stub.invoke('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: one.id } });
  await expect(w.stub.invoke('drive/send-source-file', { fileId: file.id })).rejects.toThrow('not connected');
  await w.connect();
  await w.stub.invoke('drive/send-source-file', { fileId: file.id });
  await w.stub.invoke('drive/send-source-file', { fileId: file.id });
  const two = await upload('two');
  await expect(w.stub.invoke('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: two.id } })).rejects.toThrow("can't replace a document");
});

it('files a connected upload in other folders too, by their paths, without its own folder', async () => {
  const w = await world();
  const facturas = await w.human.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Facturas' });
  const fiscal = await w.human.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Fiscal' });
  const file = await w.stub.invoke<{ id: string }>('drive/ensure-file', { folderId: facturas.id, name: 'Recibo.txt' });
  const one = await w.bytes.upload({ entity: { entityType: 'file', entityId: file.id }, filename: 'Recibo.txt', contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode('one') });
  await w.stub.invoke('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: one.id } });
  await w.connect();
  await expect(w.stub.invoke('drive/send-source-file', { fileId: file.id, alsoIn: ['no-such-folder'] })).rejects.toThrow('folder not found');
  expect(await w.emitted('a3doc.files-requested')).toBe(0);
  const sent = await w.stub.invoke('drive/send-source-file', { fileId: file.id, alsoIn: [facturas.id, fiscal.id, fiscal.id, ROOT_FOLDER_ID] });
  expect(sent).toMatchObject({ directory: 'Facturas', alsoIn: ['Fiscal', ''] });
  expect(await w.emitted('a3doc.files-requested')).toBe(1);
  expect(await w.lastPayload('a3doc.files-requested')).toMatchObject({ directory: 'Facturas', alsoIn: ['Fiscal', ''] });
});

it('refuses tree changes in a connected space and uploads its a3doc user may not make', async () => {
  const w = await world();
  const folder = await w.stub.invoke<{ id: string }>('drive/create-folder', { parentId: 'root', name: 'Local' });
  const file = await w.stub.invoke<{ id: string }>('drive/ensure-file', { folderId: 'root', name: 'Local.txt' });
  await w.connect(false);
  expect((await w.human.invoke<{ source: { canUpload: boolean } }>('drive/get-source')).source.canUpload).toBe(false);
  const refused = [
    ['drive/create-folder', { parentId: 'root', name: 'New' }, 'create folders'],
    ['drive/rename-folder', { folderId: folder.id, name: 'Renamed' }, 'rename folders'],
    ['drive/move-folder', { folderId: folder.id, parentId: 'root' }, 'move folders'],
    ['drive/rename-file', { fileId: file.id, name: 'Renamed.txt' }, 'rename documents'],
    ['drive/move-file', { fileId: file.id, folderId: folder.id }, 'move documents'],
    ['drive/trash-file', { fileId: file.id }, 'delete documents'],
    ['drive/ensure-file', { folderId: 'root', name: 'Upload.txt' }, "can't upload"],
  ] as const;
  for (const [operation, input, reason] of refused) await expect(w.human.invoke(operation, input), operation).rejects.toThrow(reason);
  // The existing file is still found by name, so an upload of the same name reaches the replace refusal.
  expect((await w.human.invoke<{ id: string }>('drive/ensure-file', { folderId: 'root', name: 'Local.txt' })).id).toBe(file.id);
  await w.human.invoke('drive/clear-source');
  expect(await w.human.invoke('drive/get-source')).toEqual({ source: null });
  await w.human.invoke('drive/rename-file', { fileId: file.id, name: 'Renamed.txt' });
});

it('keeps identities for the same connection and releases them for another', async () => {
  const w = await world();
  await w.connect();
  const first = await w.land(w.upsert('doc', 'Tax.txt'));
  await w.human.invoke('drive/clear-source');
  await w.connect();
  expect(await w.land(w.upsert('doc', 'Tax.txt'))).toEqual(first);
  await w.connect(true, 'other-connection');
  // The old file is an ordinary file now, so the new account's document of that name cannot take it over.
  await expect(w.land({ ...w.upsert('doc', 'Tax.txt'), connectionId: 'other-connection' })).rejects.toThrow('occupied');
  expect(await w.stub.invoke('drive/get-file', { fileId: first.entity.entityId })).toBeTruthy();
});

it('lets only a manager connect a space, and any member read what it is connected to', async () => {
  const w = await world();
  expect(await w.human.invoke('drive/source-access', {})).toMatchObject({ source: null });
  for (const operation of ['drive/source-access', 'drive/clear-source'] as const) await expect(w.member.invoke(operation, {}), operation).rejects.toThrow(/denied|forbidden|permission/i);
  await expect(w.member.invoke('drive/record-source', { provider: 'canopy.a3doc', connectionId: 'c', account: 'A', folder: '', canUpload: true })).rejects.toThrow();
  await w.connect();
  expect(await w.member.invoke('drive/get-source')).toMatchObject({ source: { account: 'ACME', folder: 'Facturas', canUpload: true } });
});

it('keeps the user a source signs in as, and none for a login recorded without one', async () => {
  const w = await world();
  await w.human.invoke('drive/record-source', { provider: 'canopy.a3doc', connectionId: 'c', account: 'ACME', user: 'gestor@acme', folder: '', canUpload: true });
  expect(await w.member.invoke('drive/get-source')).toMatchObject({ source: { account: 'ACME', user: 'gestor@acme' } });
  await w.human.invoke('drive/record-source', { provider: 'canopy.a3doc', connectionId: 'c', account: 'ACME', folder: '', canUpload: true });
  expect((await w.member.invoke<{ source: { user?: string } }>('drive/get-source')).source).not.toHaveProperty('user');
});

it('adopts a folder made here when the source reports it, but never one another item holds', async () => {
  const w = await world();
  const made = await w.human.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Made here' });
  const landed = await w.land(w.upsert('made-here/', 'Made here', 'folder'));
  expect(landed.entity.entityId).toBe(made.id);
  expect(await w.land(w.upsert('made-here/', 'Made here', 'folder'))).toEqual(landed);
  await expect(w.land(w.upsert('other/', 'Made here', 'folder'))).rejects.toThrow('source folder path is occupied');
});

it('sends a file to the bucket, follows its newest version, and adopts the echo of its own attachment', async () => {
  const w = await world();
  await w.connect(true, 'connection', 'canopy.s3');
  const file = await w.stub.invoke<{ id: string }>('drive/ensure-file', { folderId: 'root', name: 'Scan.txt' });
  const entity = { entityType: 'file', entityId: file.id };
  const upload = (text: string) => w.bytes.upload({ entity, filename: 'Scan.txt', contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode(text) });
  const one = await upload('one');
  await w.stub.invoke('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: one.id } });
  expect(await w.stub.invoke('drive/send-s3-file', { fileId: file.id })).toMatchObject({ directory: '', conflict: 'replace', files: [{ attachmentId: one.id, name: 'Scan.txt' }] });
  const two = await upload('two');
  await w.stub.invoke('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: two.id } });
  expect(await w.stub.invoke('drive/send-s3-file', { fileId: file.id })).toMatchObject({ files: [{ attachmentId: two.id }] });
  const before = await w.stub.invoke<{ file: { current_version_id: string } }>('drive/get-file', { fileId: file.id });
  // The connector lands the drive's own attachment as the content: no new version.
  const echoed = await w.land(w.upsert('Scan.txt', 'Scan.txt'));
  expect(echoed.entity.entityId).toBe(file.id);
  await w.land({ ...w.upsert('Scan.txt', 'Scan.txt'), change: 'content', attachment: two, replaces: two.id });
  const after = await w.stub.invoke<{ file: { current_version_id: string } }>('drive/get-file', { fileId: file.id });
  expect(after.file.current_version_id).toBe(before.file.current_version_id);
});

it('lands an oversized S3 object that replaced a sent file before its first sync', async () => {
  const w = await world();
  await w.connect(true, 'connection', 'canopy.s3');
  const file = await w.stub.invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name: 'Pending.txt' });
  const attachment = await w.bytes.upload({ entity: { entityType: 'file', entityId: file.id }, filename: 'Pending.txt', contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode('mine') });
  const original = await w.stub.invoke<{ current_version_id: string }>('drive/record-version',
    { fileId: file.id, location: { source: 'blob', blobRef: attachment.id } });
  await w.stub.invoke('drive/send-s3-file', { fileId: file.id });
  // It arrived: one that never did would outlive the object.
  await w.stub.invoke('drive/source-write-journal', { key: `s3:send:${file.id}`, value: { attachmentId: attachment.id, error: null } });

  const oversized = { ...w.upsert('Pending.txt', 'Pending.txt'), size: FILE_SOURCE_MAX_FILE_BYTES + 1, content: 'too-large' as const };
  expect((await w.land(oversized)).entity.entityId).toBe(file.id);
  expect((await w.land(oversized)).entity.entityId).toBe(file.id);
  expect(await w.stub.invoke('drive/get-file', { fileId: file.id })).toMatchObject({ file: { current_version_id: original.current_version_id } });
  await w.land({ ...oversized, change: 'delete', reason: 'deleted' });
  await expect(w.stub.invoke('drive/get-file', { fileId: file.id })).rejects.toThrow('file not found');
});

it('keeps an S3 change request from a folder only owners see, and from paths the storage would tidy', async () => {
  const w = await world();
  await w.connect(true, 'connection', 'canopy.s3');
  await w.land(w.upsert('Archive', 'Archive', 'folder'));
  const vault = (await w.land(w.upsert('Vault', 'Archive/Vault', 'folder'))).entity;
  w.restrict(vault.entityId);
  const ask = (who: typeof w.human, request: object) => who.invoke('drive/request-s3-change', { folderId: ROOT_FOLDER_ID, request, confirm: 'delete-for-good' });
  // An editor who does not see Vault: not it, not below it, and not a folder whose delete would take it.
  for (const request of [
    { op: 'delete', items: [{ kind: 'folder', path: 'Archive' }] },
    { op: 'delete', items: [{ kind: 'folder', path: 'Archive/Vault' }] },
    { op: 'delete', items: [{ kind: 'file', path: 'Archive/Vault/deed.txt' }] },
    { op: 'mkdir', path: 'Archive/Vault/New' },
    { op: 'move', kind: 'file', from: 'Archive/Vault/deed.txt', to: 'deed.txt' },
  ]) await expect(ask(w.member, request), JSON.stringify(request)).rejects.toThrow('outside the folder');
  // The storage tidies each level, so `Archive /Vault` would be Vault there: refused as written, for everyone.
  for (const who of [w.member, w.human]) {
    await expect(ask(who, { op: 'mkdir', path: 'Archive /Vault/New' })).rejects.toThrow('is not a valid path');
    await expect(ask(who, { op: 'move', kind: 'file', from: 'a.txt', to: 'Archive/ Vault/a.txt' })).rejects.toThrow('is not a valid path');
  }
  // A folder made here and not yet at the storage is "only here" to someone who does not see
  // the folder inside it that the storage already has.
  const shed = await w.human.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Shed' });
  const safe = (await w.land(w.upsert('Safe', 'Shed/Safe', 'folder'))).entity;
  w.restrict(safe.entityId);
  const here = async (who: typeof w.human) => (await who.invoke<{ here: boolean }>('drive/folder-contents', { folderId: shed.id })).here;
  expect(await here(w.human)).toBe(false);
  expect(await here(w.member)).toBe(true);
  // Restricted folders do not nest, asked of the storage either: not Vault, nor a folder holding it.
  for (const from of ['Archive/Vault', 'Archive']) {
    await expect(ask(w.human, { op: 'move', kind: 'folder', from, to: `Shed/Safe/${from.split('/').at(-1)}` })).rejects.toThrow('cannot go inside another one');
  }
  expect(await ask(w.human, { op: 'move', kind: 'folder', from: 'Archive/Vault', to: 'Vault' })).toMatchObject({ id: ROOT_FOLDER_ID });
  // A change the owner asked for inside Vault is listed for the owner, and for nobody who does not see it.
  // Its own folder, so no request above holds its path.
  const cellar = (await w.land(w.upsert('Cellar', 'Cellar', 'folder'))).entity;
  w.restrict(cellar.entityId);
  await w.human.invoke('drive/rename-folder', { folderId: cellar.entityId, name: 'Strongroom' });
  const changes = async (who: typeof w.human) => JSON.stringify(await who.invoke('drive/source-changes', {}));
  expect(await changes(w.human)).toContain('Strongroom');
  for (const secret of [cellar.entityId, 'Cellar', 'Strongroom']) expect(await changes(w.member)).not.toContain(secret);
  // A move out of a hidden folder, whose file has left it since: listed without naming where it came from.
  const attic = (await w.land(w.upsert('Attic', 'Attic', 'folder'))).entity;
  const note = (await w.land(w.upsert('Attic/note.txt', 'Attic/note.txt'))).entity;
  w.restrict(attic.entityId);
  await w.human.invoke('drive/move-file', { fileId: note.entityId, folderId: ROOT_FOLDER_ID });
  w.placeHere(note.entityId, ROOT_FOLDER_ID);
  const moved = JSON.stringify(await w.member.invoke('drive/source-changes', {}));
  expect(moved).toContain(note.entityId);
  expect(moved).not.toContain(attic.entityId);
  expect(await changes(w.human)).toContain(attic.entityId);
  // Moving Archive is not deleting it, and the owner sees Vault.
  expect(await ask(w.member, { op: 'mkdir', path: 'Archive/Other' })).toMatchObject({ id: ROOT_FOLDER_ID });
  expect(await ask(w.human, { op: 'mkdir', path: 'Archive/Vault/New' })).toMatchObject({ id: ROOT_FOLDER_ID });
});

it('bounds an S3 change request by the folder it was made in', async () => {
  const w = await world();
  const box = await w.human.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Box' });
  const move0 = { op: 'move', kind: 'file', from: 'Box/a.txt', to: 'Box/b.txt' };
  await expect(w.human.invoke('drive/request-s3-change', { folderId: box.id, request: move0 })).rejects.toThrow('not connected to a source');
  await w.connect(true, 'connection', 'canopy.s3');
  // A new folder is here at once, and goes on to the bucket by the same event.
  const made = await w.human.invoke<{ change: { state: string } }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Later' });
  expect(made.change.state).toBe('sending');
  expect(await w.lastPayload('s3.items-requested')).toMatchObject({ request: { op: 'mkdir', path: 'Later' } });
  expect(await w.human.invoke('drive/folder-by-path', { path: 'Later' })).not.toBeNull();
  // The drive's other operations change nothing here until the bucket has.
  const shelf = (await w.land(w.upsert('Shelf', 'Shelf', 'folder'))).entity;
  const asked = await w.human.invoke<{ change: { state: string } }>('drive/rename-folder', { folderId: shelf.entityId, name: 'Shelves' });
  expect(asked.change.state).toBe('sending');
  expect(await w.human.invoke('drive/folder-by-path', { path: 'Shelves' })).toBeNull();
  // A path something is being changed at is not changed a second way.
  await expect(w.human.invoke('drive/request-s3-change', { folderId: ROOT_FOLDER_ID, request: { op: 'mkdir', path: 'Shelf/Sub' } })).rejects.toThrow('being changed');
  const move = { op: 'move', kind: 'file', from: 'Box/a.txt', to: 'Box/b.txt' };
  expect(await w.human.invoke('drive/request-s3-change', { folderId: box.id, request: move })).toMatchObject({ id: box.id, request: move });
  await expect(w.human.invoke('drive/request-s3-change', { folderId: box.id, request: { ...move, to: 'Elsewhere/b.txt' } })).rejects.toThrow('outside the folder');
  await expect(w.human.invoke('drive/request-s3-change', { folderId: box.id, request: { op: 'delete', items: [{ kind: 'folder', path: 'Boxed' }] } })).rejects.toThrow('outside the folder');
  expect(await w.human.invoke('drive/request-s3-change', { folderId: ROOT_FOLDER_ID, request: { op: 'mkdir', path: 'Anywhere' } })).toMatchObject({ id: ROOT_FOLDER_ID });
  // A move onto a path the space already holds would wedge the sync: refused before it leaves.
  await expect(w.human.invoke('drive/request-s3-change', { folderId: ROOT_FOLDER_ID, request: { op: 'move', kind: 'folder', from: 'Other', to: 'Box' } })).rejects.toThrow("'Box' already exists in this space");
});

it('resends to the bucket after a send that failed for good, without a new version', async () => {
  const w = await world();
  await w.connect(true, 'connection', 'canopy.s3');
  const file = await w.stub.invoke<{ id: string }>('drive/ensure-file', { folderId: 'root', name: 'Taken.txt' });
  const one = await w.bytes.upload({ entity: { entityType: 'file', entityId: file.id }, filename: 'Taken.txt', contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode('one') });
  await w.stub.invoke('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: one.id } });
  await w.stub.invoke('drive/send-s3-file', { fileId: file.id, conflict: 'fail' });
  // Say the connector refused that one ('fail' found the name taken): the same version goes again.
  expect(await w.stub.invoke('drive/send-s3-file', { fileId: file.id, conflict: 'replace' })).toMatchObject({ conflict: 'replace', files: [{ attachmentId: one.id }] });
  // The version asked for itself, then the two explicit sends.
  expect(await w.emitted('s3.files-requested')).toBe(3);
});

const report = { connectionId: 'connection', folder: 'Facturas', at: '2026-11-06T22:00:00.000Z', complete: true, total: 4, read: 4, skipped: 4, skippedContainers: [99], files: 0 };

it('adopts a fresh S3 send while a stopped a3doc request stays fenced off', async () => {
  const w = await world();
  await w.connect();
  const file = await w.human.invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name: 'Pending.txt' });
  const attachment = await w.bytes.upload({ entity: { entityType: 'file', entityId: file.id }, filename: 'Pending.txt', contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode('mine') });
  await w.human.invoke('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: attachment.id } });
  await w.human.invoke('drive/send-source-file', { fileId: file.id });
  const key = `a3doc:failed:${file.id}`;
  const original = await w.stub.invoke<{ value: { requestId: string } }>('drive/source-write-journal', { key });
  await w.connect(true, 'bucket', 'canopy.s3');
  await w.human.invoke('drive/send-s3-file', { fileId: file.id });

  expect(await w.stub.invoke('drive/source-write-journal', { key })).toMatchObject({ value: { requestId: null, destination: null } });
  await w.stub.invoke('drive/source-write-journal', { key, value: { eventId: 'old-event', requestId: original.value.requestId, error: 'late a3doc wait', waiting: true } });
  expect(await w.human.invoke('drive/file-details', { fileId: file.id })).toMatchObject({ send: { state: 'sending' } });
  await expect(w.land(w.upsert('old-a3doc', 'Pending.txt'))).rejects.toThrow('source file name is occupied');
  const bucketEcho = { ...w.upsert('pending-key', 'Pending.txt'), connectionId: 'bucket' };
  expect((await w.land(bucketEcho)).entity.entityId).toBe(file.id);
  await w.land({ ...bucketEcho, change: 'content', attachment, replaces: null });
  expect(await w.human.invoke('drive/file-details', { fileId: file.id })).toMatchObject({ send: null });
});

it('keeps a connector sync report any member can read, until the source changes', async () => {
  const w = await world();
  await w.connect();
  // Through the real operation: its key rule is what a connector's write has to pass.
  await w.stub.invoke('drive/source-write-journal', { key: 'a3doc:sync-report', value: report });
  expect(await w.member.invoke('drive/get-source')).toMatchObject({ report });
  await w.connect();
  expect(await w.member.invoke('drive/get-source')).toMatchObject({ report });
  await w.connect(true, 'another-connection');
  expect(await w.member.invoke('drive/get-source')).not.toHaveProperty('report');
  await w.stub.invoke('drive/source-write-journal', { key: 'a3doc:sync-report', value: { ...report, connectionId: 'another-connection' } });
  expect(await w.member.invoke('drive/get-source')).toHaveProperty('report');
  await w.stub.invoke('drive/source-write-journal', { key: 'a3doc:sync-report', value: report });
  await w.human.invoke('drive/clear-source');
  expect(await w.member.invoke('drive/get-source')).toEqual({ source: null });
});

it('says when the source needs a person to sign in, until someone connects it again', async () => {
  const w = await world();
  await w.connect();
  const mark = { connectionId: 'connection', mark: 'abc', reason: 'mfa', since: '2026-12-16T10:00:00.000Z', tries: 1, needed: true };
  const tell = (value: unknown) => w.stub.invoke('drive/source-write-journal', { key: 'a3doc:sign-in', value });
  await tell(mark);
  // Any member is told why nothing syncs, and nothing of the sign-in itself.
  expect(await w.member.invoke('drive/get-source')).toMatchObject({ signIn: { reason: 'mfa', since: mark.since } });
  expect((await w.member.invoke<{ signIn: object }>('drive/get-source')).signIn).toEqual({ reason: 'mfa', since: mark.since });
  for (const other of [{ ...mark, needed: false }, { ...mark, connectionId: 'another-connection' }, { needed: true }, null]) {
    await tell(other);
    expect(await w.member.invoke('drive/get-source')).not.toHaveProperty('signIn');
  }
  await tell(mark);
  await w.connect();
  expect(await w.member.invoke('drive/get-source')).not.toHaveProperty('signIn');
  await tell(mark);
  await w.human.invoke('drive/clear-source');
  expect(await w.member.invoke('drive/get-source')).toEqual({ source: null });
  await expect(w.member.invoke('drive/source-write-journal', { key: 'a3doc:sign-in', value: mark })).rejects.toThrow();
});

it('still answers with the source when the stored report does not parse', async () => {
  const w = await world();
  await w.connect();
  await w.stub.invoke('drive/source-write-journal', { key: 'a3doc:sync-report', value: { total: 'many' } });
  const answer = await w.member.invoke<{ source: { account: string } }>('drive/get-source');
  expect(answer.source.account).toBe('ACME');
  expect(answer).not.toHaveProperty('report');
});

it('ignores a report from a sweep that finished after the source changed', async () => {
  const w = await world();
  await w.connect();
  await w.human.invoke('drive/record-source', { provider: 'canopy.a3doc', connectionId: 'connection', account: 'ACME', folder: 'Nóminas', canUpload: true });
  await w.stub.invoke('drive/source-write-journal', { key: 'a3doc:sync-report', value: report });
  expect(await w.member.invoke('drive/get-source')).not.toHaveProperty('report');
  await w.human.invoke('drive/record-source', { provider: 'canopy.a3doc', connectionId: 'another-connection', account: 'ACME', folder: 'Facturas', canUpload: true });
  await w.stub.invoke('drive/source-write-journal', { key: 'a3doc:sync-report', value: report });
  expect(await w.member.invoke('drive/get-source')).not.toHaveProperty('report');
});

it('reads a report as the same folder however the source spelled it', async () => {
  const w = await world();
  await w.human.invoke('drive/record-source', { provider: 'canopy.a3doc', connectionId: 'connection', account: 'ACME', folder: '/Facturas/ ', canUpload: true });
  await w.stub.invoke('drive/source-write-journal', { key: 'a3doc:sync-report', value: report });
  expect(await w.member.invoke('drive/get-source')).toMatchObject({ report });
  // Re-recorded in another spelling, it is still the folder the report describes.
  await w.human.invoke('drive/record-source', { provider: 'canopy.a3doc', connectionId: 'connection', account: 'ACME', folder: 'Facturas', canUpload: true });
  expect(await w.member.invoke('drive/get-source')).toMatchObject({ report });
});

it('dates a landed file by when the source last changed it, through its content and later edits', async () => {
  const w = await world();
  const input = { ...w.upsert('doc@1', 'Invoice.txt'), lastModifiedAt: '2024-03-05T10:00:00.000Z' };
  const { entity } = await w.land(input);
  const updated = async () => (await w.stub.invoke<{ file: { updated_at: string } }>('drive/get-file', { fileId: entity.entityId })).file.updated_at;
  expect(await updated()).toBe('2024-03-05T10:00:00.000Z');
  const attachment = await w.bytes.upload({ entity, filename: input.name, contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode('first') });
  await w.land({ ...input, change: 'content', attachment, replaces: null });
  expect(await updated()).toBe('2024-03-05T10:00:00.000Z');
  // A file landed before dates were kept gets its date from a re-send with the content unchanged.
  await w.land({ ...input, content: 'unchanged', lastModifiedAt: '2024-06-01T08:30:00.000Z' });
  expect(await updated()).toBe('2024-06-01T08:30:00.000Z');
  // A date that cannot be read is no date: the landing time, never a stored garbage string.
  await w.land({ ...input, content: 'follows', lastModifiedAt: 'not a date' });
  expect(Number.isNaN(Date.parse(await updated()))).toBe(false);
  expect(await updated()).not.toBe('2024-06-01T08:30:00.000Z');
});

it('marks a listed folder empty when no live file sits at or below it', async () => {
  const w = await world();
  const a = (await w.land(w.upsert('c1', 'A', 'folder'))).entity.entityId;
  await w.land(w.upsert('c2', 'A/B', 'folder'));
  await w.land(w.upsert('c3', 'A/Empty', 'folder'));
  await w.land(w.upsert('c4', 'A/Empty/Deeper', 'folder'));
  await w.land(w.upsert('c5', 'A/B%', 'folder'));
  await w.land(w.upsert('c6', 'A/Trashed', 'folder'));
  // Shares Empty's name as a prefix, but is a sibling: its file is not Empty's.
  await w.land(w.upsert('c7', 'A/Empty x', 'folder'));
  await w.land(w.upsert('f1', 'A/B/deep.txt'));
  await w.land(w.upsert('f4', 'A/Empty x/note.txt'));
  await w.land(w.upsert('f2', 'A/B%/x.txt'));
  const gone = w.upsert('f3', 'A/Trashed/gone.txt');
  await w.land(gone);
  await w.land({ connectionId: 'connection', itemId: 'f3', kind: 'file', path: gone.path, name: gone.name, change: 'delete', reason: 'deleted' });
  type Folders = { entries: { name: string; empty: boolean }[] };
  const marks = async (folderId: string) => Object.fromEntries((await w.human.invoke<Folders>('drive/list-folders', { folderId })).entries.map((f) => [f.name, f.empty]));
  // A holds a file only two levels down; Empty holds only an empty folder; Trashed only a removed file.
  expect(await marks(ROOT_FOLDER_ID)).toEqual({ A: false });
  expect(await marks(a)).toEqual({ B: false, 'B%': false, Empty: true, 'Empty x': false, Trashed: true });
});

it('lists every live file at or below a folder, with its folder path and labels', async () => {
  const w = await world();
  const a = (await w.land(w.upsert('c1', 'A', 'folder'))).entity.entityId;
  await w.land(w.upsert('c2', 'A/B', 'folder'));
  await w.land(w.upsert('c3', 'A%', 'folder'));
  const top = (await w.land(w.upsert('f0', 'top.txt'))).entity.entityId;
  const inA = (await w.land(w.upsert('f1', 'A/one.txt'))).entity.entityId;
  const inB = (await w.land(w.upsert('f2', 'A/B/two.txt'))).entity.entityId;
  await w.land(w.upsert('f3', 'A%/other.txt'));
  const gone = w.upsert('f4', 'A/gone.txt');
  await w.land(gone);
  await w.land({ connectionId: 'connection', itemId: 'f4', kind: 'file', path: gone.path, name: gone.name, change: 'delete', reason: 'deleted' });
  await w.human.invoke('drive/update-file-details', { fileId: inB, description: '', labels: ['tax', '2024'], expectedRevision: 0 });
  type Listing = { entries: { id: string; name: string; folder_path: string; labels: string[] }[]; next: string | null };
  const list = (folderId: string, more: object = {}) => w.human.invoke<Listing>('drive/list-subtree-files', { folderId, ...more });

  const below = await list(a);
  expect(below.entries.map((f) => [f.name, f.folder_path, f.labels])).toEqual([['one.txt', 'A', []], ['two.txt', 'A/B', ['tax', '2024']]]);
  expect(below.next).toBeNull();
  expect((await list(ROOT_FOLDER_ID)).entries.map((f) => f.id)).toEqual(expect.arrayContaining([top, inA, inB]));
  expect((await list(ROOT_FOLDER_ID)).entries).toHaveLength(4);

  // What a metadata view groups on: the category and who chose it, and the version's type.
  await w.human.invoke('drive/set-file-category', { fileId: inA, category: 'receipt', source: 'ai', confidence: 0.8 });
  await w.human.invoke('drive/set-file-category', { fileId: inB, category: 'tax', source: 'person' });
  type Grouped = { entries: { id: string; category: string | null; category_source: string | null; mime: string | null }[] };
  const grouped = Object.fromEntries((await w.human.invoke<Grouped>('drive/list-subtree-files', { folderId: ROOT_FOLDER_ID })).entries
    .map((f) => [f.id, [f.category, f.category_source]]));
  expect([grouped[top], grouped[inA], grouped[inB]]).toEqual([[null, null], ['receipt', 'ai'], ['tax', 'person']]);
  await w.human.invoke('drive/set-file-category', { fileId: inA, category: null });
  const cleared = (await w.human.invoke<Grouped>('drive/list-subtree-files', { folderId: a })).entries.find((f) => f.id === inA)!;
  expect([cleared.category, cleared.category_source]).toEqual([null, null]);
  expect(cleared).toHaveProperty('mime');

  const first = await list(a, { limit: 1 });
  expect(first.entries.map((f) => f.id)).toEqual([inA]);
  expect((await list(a, { after: first.next!, limit: 1 })).entries.map((f) => f.id)).toEqual([inB]);
  await expect(list('01J00000000000000000000000')).rejects.toThrow();
});

it('makes a missing folder path where a flow files by month, which a3doc takes up when it lands', async () => {
  const w = await world();
  // A plain space: made level by level, and found again the second time.
  const made = await w.human.invoke<{ id: string; path: string }>('drive/ensure-folder-path', { parentId: ROOT_FOLDER_ID, path: 'DOC/2026/09' });
  expect(made.path).toBe('DOC/2026/09');
  expect((await w.human.invoke<{ id: string }>('drive/ensure-folder-path', { parentId: ROOT_FOLDER_ID, path: ' DOC / 2026 / 09 ' })).id).toBe(made.id);
  await expect(w.human.invoke('drive/ensure-folder-path', { parentId: ROOT_FOLDER_ID, path: 'DOC/../x' })).rejects.toThrow('not a folder name');

  // An a3doc space that can upload makes it too; its own folder at that path adopts it.
  await w.connect(true);
  const month = await w.human.invoke<{ id: string }>('drive/ensure-folder-path', { parentId: made.id, path: '10' });
  await w.land(w.upsert('c1', 'DOC', 'folder'));
  await w.land(w.upsert('c2', 'DOC/2026', 'folder'));
  const landed = await w.land(w.upsert('c3', 'DOC/2026/09/10', 'folder'));
  expect(landed.entity.entityId).toBe(month.id);
  // A plain create is still refused there, and in a space that can't upload, so is this.
  await expect(w.human.invoke('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Other' })).rejects.toThrow("a3doc can't create folders");
  await w.connect(false);
  await expect(w.human.invoke('drive/ensure-folder-path', { parentId: ROOT_FOLDER_ID, path: 'DOC/2026/11' })).rejects.toThrow("a3doc can't create folders");
  // What is already there is still found.
  expect((await w.human.invoke<{ id: string }>('drive/ensure-folder-path', { parentId: ROOT_FOLDER_ID, path: 'DOC/2026/09' })).id).toBe(made.id);
});

it('refuses to make folders in a Qonto space', async () => {
  const w = await world();
  await w.connect(false, 'connection', 'canopy.qonto');
  await expect(w.human.invoke('drive/ensure-folder-path', { parentId: ROOT_FOLDER_ID, path: 'X/2026' })).rejects.toThrow('Qonto');
});

it('lists a file whose bytes stay at the source, and stops showing a copy the source has moved past', async () => {
  const w = await world();
  const get = (fileId: string) => w.stub.invoke<{ file: { id: string; current_version_id: string | null }; version: { blob_ref: string } | null }>('drive/get-file', { fileId });
  const listed = await w.land({ ...w.upsert('nas/plan.txt', 'plan.txt'), content: null });
  expect(await get(listed.entity.entityId)).toMatchObject({ file: { current_version_id: null }, version: null });
  // Backed up: the copy lands as its content.
  const input = w.upsert('nas/plan.txt', 'plan.txt');
  await w.land(input);
  const attachment = await w.bytes.upload({ entity: listed.entity, filename: 'plan.txt', contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode('v1') });
  await w.land({ ...input, change: 'content', attachment, replaces: null });
  const copied = await get(listed.entity.entityId);
  expect(copied.version?.blob_ref).toBe(attachment.id);
  // Edited at the source outside a backup folder: the copy is history, no longer the content, and
  // a mirror reading changes hears of it.
  const written = Number(await w.emitted('drive.file-written'));
  await w.land({ ...input, content: null });
  expect(Number(await w.emitted('drive.file-written'))).toBe(written + 1);
  expect(await w.lastPayload('drive.file-written')).toEqual({ id: listed.entity.entityId, folder_id: expect.any(String), current_version_id: null });
  expect(await get(listed.entity.entityId)).toMatchObject({ file: { id: listed.entity.entityId, current_version_id: null }, version: null });
});

it('lets a connector nobody declared bring files, and takes nothing and changes nothing for it', async () => {
  const w = await world();
  const { entity } = await w.land(w.upsert('doc', 'Tax.txt'));
  // The binding says it takes uploads; only a declaration can.
  await w.connect(true, 'connection', 'canopy.invented');
  const fileId = entity.entityId, root = ROOT_FOLDER_ID;
  const here = /^This space mirrors a connected source, so/;
  const refused = async (operation: string, input: unknown) => {
    const error = await w.human.invoke(operation, input).then(() => null, (e: Error) => e);
    expect(error?.message, operation).toMatch(here);
  };
  await refused('drive/ensure-file', { folderId: root, name: 'New.txt' });
  await refused('drive/create-folder', { parentId: root, name: 'New' });
  await refused('drive/ensure-folder-path', { parentId: root, path: 'A/B' });
  await refused('drive/rename-file', { fileId, name: 'Other.txt' });
  await refused('drive/trash-file', { fileId });
  // The source itself still lands.
  await w.land(w.upsert('second', 'Second.txt'));
});

it('lists the size the source gave for a file whose content stays there, and the version’s once it has one', async () => {
  const w = await world();
  const list = async () => (await w.human.invoke<{ entries: { name: string; size: number | null }[] }>('drive/list-folder', { folderId: ROOT_FOLDER_ID, by: 'size', order: 'desc' })).entries.map((f) => [f.name, f.size]);
  const big = { ...w.upsert('nas/film.mov', 'film.mov'), size: 9_000_000_000, content: null };
  await w.land(big);
  const plan = { ...w.upsert('nas/plan.txt', 'plan.txt'), size: 40 };
  const { entity } = await w.land(plan);
  expect(await list()).toEqual([['film.mov', 9_000_000_000], ['plan.txt', 40]]);
  const attachment = await w.bytes.upload({ entity, filename: plan.name, contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode('first') });
  await w.land({ ...plan, change: 'content' as const, attachment, replaces: null });
  expect(await list()).toEqual([['film.mov', 9_000_000_000], ['plan.txt', 5]]);
  // A report without a size, as of a move, keeps the one it has.
  await w.land({ ...big, size: null });
  expect((await list())[0]).toEqual(['film.mov', 9_000_000_000]);
});
