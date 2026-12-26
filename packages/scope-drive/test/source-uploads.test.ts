/**
 * Uploads from the browser into the space's own bucket (`source-uploads.ts`): the five steps, each
 * checking `drive:write` on the folder through the drive's own check, against the kernel's real
 * `ctx.sourceItems` and the platform's own redemption (`sourceUploadRedeemLocal`), as a hosted
 * install runs them. The bytes and the storage are the platform's half, and not here.
 */
import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { errorCodeOf, platformActorId, principalId, scopeId, tenantId, type FileSourceChange } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { driveManifest, driveModule, DRIVE_PERM, ROOT_FOLDER_ID } from '../src/index.js';
import { ROLES } from '../src/provision.js';

type Proof = { proof: string; sessionId: string; step: string; provider: string; connectionId: string; entity: { entityType: string; entityId: string }; target?: { directory: string; name: string; size: number; contentType: string; conflict: string } };
type Folder = { id: string; path: string };

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const CONNECTION = 'connection-s3';

async function world({ provider = 'canopy.s3' as string | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'source-uploads-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  const owner = principalId.parse(ulid()), editor = principalId.parse(ulid()), viewer = principalId.parse(ulid()), sync = principalId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'uploads', name: 'Uploads' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.provisionBlobStore(staff, { tenantId: t, vertical: 'drive', binding: 'BLOBS' });
  await host.admin.activateScope(staff, t, s);
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  const node = { tenantId: t, scopeId: s };
  for (const [principalId, roleKey] of [[owner, 'owner'], [editor, 'editor'], [viewer, 'viewer'], [sync, 'owner']] as const) {
    await host.admin.assignRole(staff, { principalId, roleKey, node });
  }
  // The connection's own principal, which lands what the bucket holds.
  await host.admin.grant(staff, { principalId: sync, permission: DRIVE_PERM.landSource, node, grantedBy: sync });
  const ada = await host.getScope(owner, t, s), erik = await host.getScope(editor, t, s), vera = await host.getScope(viewer, t, s);
  const connector = await host.getScope(sync, t, s);
  // Folders and a file made before the space was connected, as a space that was connected later has them.
  const films = await ada.invoke<Folder>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Films' });
  const vault = await ada.invoke<Folder>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Vault' });
  const taken = await ada.invoke<{ id: string }>('drive/ensure-file', { folderId: films.id, name: 'taken.mp4' });
  const attachment = await (await host.attachments(owner, t, s)).upload({
    entity: { entityType: 'file', entityId: taken.id }, filename: 'taken.mp4', contentType: 'video/mp4', visibility: 'internal', body: new Uint8Array([1, 2, 3]),
  });
  await ada.invoke('drive/record-version', { fileId: taken.id, location: { source: 'blob', blobRef: attachment.id } });
  if (provider) await ada.invoke('drive/record-source', { provider, connectionId: CONNECTION, account: 'storage.example.com/bucket', folder: '', canUpload: true });
  const db = () => (host as unknown as { scopeDbFor(t: string, s: string): DatabaseSync }).scopeDbFor(t, s);
  const start = (who: typeof ada, input: Record<string, unknown>) => who.invoke<Proof>('drive/source-upload-start', input);
  const step = (who: typeof ada, name: 'parts' | 'status' | 'complete' | 'abort', sessionId: string) => who.invoke<Proof>(`drive/source-upload-${name}`, { sessionId });
  /** What the platform does with a proof: redeem it, in the scope that minted it. */
  const redeem = (p: Proof) => host.sourceUploadRedeemLocal(s, { tenantId: t, scopeId: s, proof: p.proof, provider: p.provider, connectionId: p.connectionId, sessionId: p.sessionId, step: p.step as never, ...(p.target ? { target: p.target as never } : {}) });
  /** And then, once the provider's upload exists, the session's plan. */
  const opened = (sessionId: string, partCount = 64) => host.sourceUploadSettleLocal(s, { sessionId, event: { kind: 'started', plan: { kind: 'multipart', partSize: 16 * 1024 ** 2, partCount } } });
  const land = (change: FileSourceChange) => connector.invoke<{ entity?: { entityId: string } }>('drive/land-source-change', change);
  const files = (folderId: string, name: string) => db().prepare('SELECT id, state FROM drive_files WHERE folder_id = ? AND name = ?').all(folderId, name) as { id: string; state: string }[];
  return { host, ada, erik, vera, connector, films, vault, db, start, step, redeem, opened, land, files };
}

const refusal = async (call: Promise<unknown>) => {
  try { await call; } catch (error) {
    return { code: errorCodeOf(error), reason: (error as { extensions?: { reason?: string } }).extensions?.reason, message: (error as Error).message };
  }
  throw new Error('expected a refusal');
};

const GiB = 1024 ** 3;

it('starts an upload into the folder\'s place in the bucket, never over a name there, for whoever may write the folder', async () => {
  const w = await world();
  const proof = await w.start(w.erik, { folderId: w.films.id, name: 'Holiday film.mp4', size: GiB, contentType: 'video/mp4' });
  expect(proof).toMatchObject({
    step: 'start', provider: 'canopy.s3', connectionId: CONNECTION, entity: { entityType: 'folder', entityId: w.films.id },
    target: { directory: 'Films', name: 'Holiday film.mp4', size: GiB, contentType: 'video/mp4', conflict: 'fail' },
  });
  expect(proof.proof).toMatch(/^sbsu_/);
  // The proof is what the platform redeems: the person, the folder and the target are bound to it.
  expect(await w.redeem(proof)).toMatchObject({ sessionId: proof.sessionId, step: 'start', entity: { entityType: 'folder', entityId: w.films.id }, size: GiB, conflict: 'fail' });
  // A browser that knows no type sends none.
  expect((await w.start(w.erik, { folderId: ROOT_FOLDER_ID, name: 'raw.bin', size: 10 })).target).toMatchObject({ directory: '', contentType: 'application/octet-stream' });
});

it('refuses each upload it cannot take, before anything is minted', async () => {
  const w = await world();
  // Someone who may only read the folder.
  expect(await refusal(w.start(w.vera, { folderId: w.films.id, name: 'a.mp4', size: 10 }))).toMatchObject({ code: 'permission_denied' });
  // A name a file in the folder holds, as it is or in another form of the same accents, or in the trash.
  expect(await refusal(w.start(w.erik, { folderId: w.films.id, name: 'taken.mp4', size: 10 }))).toMatchObject({ code: 'conflict', reason: 'source_item_exists', message: "This folder already has a file named 'taken.mp4'." });
  await w.ada.invoke('drive/ensure-file', { folderId: w.films.id, name: 'Caf\u00e9.mp4' });
  expect(await refusal(w.start(w.erik, { folderId: w.films.id, name: 'Cafe\u0301.mp4', size: 10 }))).toMatchObject({ reason: 'source_item_exists' });
  const [old] = w.files(w.films.id, 'taken.mp4');
  // A file in the trash keeps its name (a delete in a bucket space goes to the storage, so the row is set here).
  w.db().prepare("UPDATE drive_files SET state = 'trashed' WHERE id = ?").run(old!.id);
  expect(await refusal(w.start(w.erik, { folderId: w.films.id, name: 'taken.mp4', size: 10 }))).toMatchObject({ reason: 'source_item_exists', message: expect.stringContaining('in the trash') });
  // Over the platform's 50 GiB, which is the cap the drive declares.
  expect(await refusal(w.start(w.erik, { folderId: w.films.id, name: 'huge.mov', size: 51 * GiB }))).toMatchObject({ reason: 'source_upload_too_large' });
  // Active content is never put in anyone's storage through Canopy.
  expect(await refusal(w.start(w.erik, { folderId: w.films.id, name: 'page.html', size: 10, contentType: 'text/html' }))).toMatchObject({ reason: 'source_type_refused' });
  // A folder that is not there.
  expect(await refusal(w.start(w.ada, { folderId: 'nope', name: 'a.mp4', size: 10 }))).toMatchObject({ code: expect.stringMatching(/^(not_found|permission_denied)$/) });
  // Nothing of any of these was minted.
  expect(w.db().prepare('SELECT COUNT(*) AS n FROM _substrat_source_uploads').get()).toEqual({ n: 0 });
});

it('refuses a space with no bucket of its own, which uploads the ordinary way', async () => {
  for (const provider of [null, 'canopy.a3doc']) {
    const w = await world({ provider });
    expect(await refusal(w.start(w.ada, { folderId: w.films.id, name: 'a.mp4', size: 10 }))).toMatchObject({ code: 'conflict', reason: 'not_a_bucket_space' });
  }
});

it('a folder only the owners see: nobody else starts an upload into it, nor carries on one started before it was restricted', async () => {
  const w = await world();
  const before = await w.start(w.erik, { folderId: w.vault.id, name: 'deed.pdf', size: 100 * 1024 ** 2 });
  await w.redeem(before);
  await w.opened(before.sessionId, 7);
  // Restricting is not offered to people yet (`drive/restrict-folder`); the data says it, as restricted.test.ts sets it.
  w.db().prepare('UPDATE drive_folders SET restricted = 1 WHERE id = ?').run(w.vault.id);
  const erikRefused = await refusal(w.start(w.erik, { folderId: w.vault.id, name: 'other.pdf', size: 10 }));
  expect(erikRefused).toMatchObject({ code: 'permission_denied' });
  // The refusal reads as any other, and names nothing in the folder.
  expect(JSON.stringify(erikRefused)).not.toMatch(/Vault|deed/);
  for (const name of ['parts', 'status', 'complete', 'abort'] as const) {
    expect(await refusal(w.step(w.erik, name, before.sessionId))).toMatchObject({ code: 'permission_denied' });
  }
  // Only the one start proof exists: every refused step rolled its own back.
  expect(w.db().prepare('SELECT step FROM _substrat_source_upload_proofs ORDER BY minted_at').all()).toEqual([{ step: 'start' }]);
  // The owner sees it, and may end it.
  expect((await w.step(w.ada, 'abort', before.sessionId)).step).toBe('abort');
});

it('carries a session through its steps for the person who started it, and asks for the folder to be checked at the end', async () => {
  const w = await world();
  const start = await w.start(w.erik, { folderId: w.films.id, name: 'film.mp4', size: GiB });
  await w.redeem(start);
  await w.opened(start.sessionId);
  for (const name of ['parts', 'status'] as const) {
    const p = await w.step(w.erik, name, start.sessionId);
    expect(p).toMatchObject({ step: name, sessionId: start.sessionId, entity: { entityId: w.films.id } });
    expect(await w.redeem(p)).toMatchObject({ step: name });
  }
  // Someone else holding the same key may not carry on another person's upload.
  expect(await refusal(w.step(w.ada, 'parts', start.sessionId))).toMatchObject({ code: expect.stringMatching(/forbidden|permission_denied/) });
  expect(await w.connector.invoke('drive/source-folder-requests', { limit: 3 })).toEqual({ folders: [] });
  const complete = await w.step(w.erik, 'complete', start.sessionId);
  expect(await w.redeem(complete)).toMatchObject({ step: 'complete' });
  // The completion asked for a check of the folder: the next sweep, whoever polls, takes it.
  expect(await w.connector.invoke('drive/source-folder-requests', { limit: 3 })).toEqual({ folders: [{ folderId: w.films.id, path: 'Films' }] });
});

it('keeps the completion\'s ask when a check taken before it answers after it', async () => {
  const w = await world();
  const start = await w.start(w.erik, { folderId: w.films.id, name: 'film.mp4', size: GiB });
  await w.redeem(start);
  await w.opened(start.sessionId);
  // A check of the folder is under way when the upload completes.
  await w.ada.invoke('drive/request-folder-refresh', { folderId: w.films.id, force: true });
  expect((await w.connector.invoke<{ folders: unknown[] }>('drive/source-folder-requests', { limit: 3 })).folders).toHaveLength(1);
  await w.redeem(await w.step(w.erik, 'complete', start.sessionId));
  // The earlier check answers: it may have listed the folder before the object was there.
  await w.connector.invoke('drive/source-folder-checked', { folderId: w.films.id, changes: 0 });
  expect(await w.connector.invoke('drive/source-folder-requests', { limit: 3 })).toEqual({ folders: [{ folderId: w.films.id, path: 'Films' }] });
  // That second check answers, and nothing more is asked.
  await w.connector.invoke('drive/source-folder-checked', { folderId: w.films.id, changes: 1 });
  expect(await w.connector.invoke('drive/source-folder-requests', { limit: 3 })).toEqual({ folders: [] });
});

it('keeps the error of a check no connector took, which a poll settling the folder after does not clear', async () => {
  for (const provider of ['canopy.qonto', 'canopy.s3']) {
    const w = await world({ provider });
    await w.ada.invoke('drive/request-folder-refresh', { folderId: w.films.id, force: true });
    // A connector that never takes requests (Qonto) reports a refused item for the folder.
    await w.connector.invoke('drive/source-folder-checked', { folderId: w.films.id, changes: 0, error: '1 item was not updated. a.pdf: refused' });
    const { refresh } = await w.ada.invoke<{ refresh: { state: string; error: string | null } }>('drive/settle-folder-refresh', { folderId: w.films.id, outcome: 'checked' });
    expect(refresh, provider).toMatchObject({ state: 'failed', error: '1 item was not updated. a.pdf: refused' });
  }
});

it('closes a check a connector that takes no requests answered, as before uploads from the browser', async () => {
  const w = await world({ provider: 'canopy.qonto' });
  await w.ada.invoke('drive/request-folder-refresh', { folderId: w.films.id, force: true });
  await w.connector.invoke('drive/source-folder-checked', { folderId: w.films.id, changes: 2 });
  expect(w.db().prepare('SELECT pending, changes FROM drive_source_refresh WHERE folder_id = ?').get(w.films.id)).toEqual({ pending: 0, changes: 2 });
});

it('lands what was uploaded exactly once, however many times the folder check and the sync report it', async () => {
  const w = await world();
  const start = await w.start(w.erik, { folderId: w.films.id, name: 'film.mp4', size: GiB });
  await w.redeem(start);
  await w.opened(start.sessionId);
  await w.redeem(await w.step(w.erik, 'complete', start.sessionId));
  // The object the platform wrote, as the S3 connector reports it: its key is its item id. Over 50 MB,
  // its content stays in the bucket, as every such file of the bucket's does.
  const object: FileSourceChange = {
    change: 'upsert', connectionId: CONNECTION, itemId: 'Films/film.mp4', kind: 'file', path: 'Films/film.mp4', name: 'film.mp4',
    previousPath: null, size: GiB, contentType: 'video/mp4', lastModifiedAt: '2026-12-26T10:00:00.000Z', webUrl: null, content: 'too-large',
  };
  await w.land({ change: 'upsert', connectionId: CONNECTION, itemId: 'Films/', kind: 'folder', path: 'Films', name: 'Films', previousPath: null, size: null, contentType: null, lastModifiedAt: null, webUrl: null, content: null });
  // The folder check the completion asked for, the browser's own check, and the sync's next pass.
  const first = await w.land(object);
  await w.land(object);
  await w.land({ ...object, lastModifiedAt: '2026-12-26T10:00:01.000Z' });
  const landed = w.files(w.films.id, 'film.mp4');
  expect(landed).toEqual([{ id: first.entity!.entityId, state: 'live' }]);
  expect(w.db().prepare("SELECT COUNT(*) AS n FROM drive_source_items WHERE item_id = 'Films/film.mp4'").get()).toEqual({ n: 1 });
  // One file in the folder, as a person sees it.
  const listed = await w.erik.invoke<{ entries: { name: string }[] }>('drive/list-folder', { folderId: w.films.id });
  expect(listed.entries.filter((e) => e.name === 'film.mp4')).toHaveLength(1);
  // A second upload of that name is refused now: the file holds it.
  expect(await refusal(w.start(w.erik, { folderId: w.films.id, name: 'film.mp4', size: 10 }))).toMatchObject({ reason: 'source_item_exists' });
});
