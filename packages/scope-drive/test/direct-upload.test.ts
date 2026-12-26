import { afterEach, expect, it } from 'vitest';
import './connectors.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId, type SourceUploadProof } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { driveManifest, driveModule, driveOperations, DIRECT_UPLOAD_STEPS, DRIVE_PERM, ROOT_FOLDER_ID } from '../src/index.js';
import { ROLES } from '../src/provision.js';

const GiB = 1024 ** 3, C = 'connection';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function world(provider = 'canopy.s3', folder = '') {
  const dir = mkdtempSync(join(tmpdir(), 'direct-upload-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  const [owner, source, editor, viewer] = Array.from({ length: 4 }, () => principalId.parse(ulid())) as [never, never, never, never];
  await host.admin.createTenant(staff, { id: t, slug: 'direct', name: 'Direct' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  await host.provisionBlobStore(staff, { tenantId: t, vertical: 'drive', binding: 'BLOBS' });
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  for (const [p, roleKey] of [[owner, 'owner'], [source, 'owner'], [editor, 'editor'], [viewer, 'viewer']] as const) {
    await host.admin.assignRole(staff, { principalId: p, roleKey, node: { tenantId: t, scopeId: s } });
  }
  await host.admin.grant(staff, { principalId: source, permission: DRIVE_PERM.landSource, node: { tenantId: t, scopeId: s }, grantedBy: source });
  const as = (p: never) => host.getScope(p, t, s);
  const human = await as(owner), member = await as(editor), reader = await as(viewer), connector = await as(source);
  if (provider) await human.invoke('drive/record-source', { provider, connectionId: C, account: 'nas/films', folder, canUpload: true });
  /** As the connector lands what a listing shows. */
  const land = (itemId: string, path: string, over: object = {}) => connector.invoke<{ entity?: { entityId: string }; ok?: boolean }>('drive/land-source-change', {
    change: 'upsert', connectionId: C, itemId, kind: 'file', path, name: path.split('/').at(-1)!, previousPath: null, size: 5, contentType: 'text/plain', lastModifiedAt: null, webUrl: null, content: null, ...over,
  });
  const folderAt = async (path: string) => (await land(`${folder ? `${folder}/` : ''}${path}/`, path, { kind: 'folder', size: null, contentType: null })).entity!.entityId;
  /** As the platform lands a finished upload. */
  const finished = (path: string, size = GiB) => land(path, path, { size, contentType: 'video/mp4', content: 'at-source' });
  const start = (over: object = {}, who = member) => who.invoke<SourceUploadProof>('drive/start-direct-upload', { folderId: ROOT_FOLDER_ID, name: 'Film.mp4', size: GiB, contentType: 'video/mp4', ...over });
  /** One the platform has taken up: its start redeemed and its parts planned, as it does before it answers the browser. */
  const started = async () => {
    const { proof, provider, connectionId, sessionId, step, target } = await start();
    await host.sourceUploadRedeemLocal(s, { tenantId: t, scopeId: s, proof, provider, connectionId, sessionId, step, target });
    await host.sourceUploadSettleLocal(s, { sessionId, event: { kind: 'started', plan: { kind: 'multipart', partSize: 16 * 1024 ** 2, partCount: 64 } } });
    return { proof, sessionId };
  };
  const files = async (folderId: string = ROOT_FOLDER_ID) => (await human.invoke<{ entries: { id: string; name: string; current_version_id: string | null }[] }>('drive/list-file-entries', { folderId })).entries;
  return { human, member, reader, connector, land, folderAt, finished, start, started, files };
}

it('proves a start for whoever may add files there, naming the folder and the storage, and nothing for others', async () => {
  const w = await world(), films = await w.folderAt('Films');
  expect(await w.start({ folderId: films })).toMatchObject({
    step: 'start', provider: 'canopy.s3', connectionId: C, entity: { entityType: 'folder', entityId: films },
    target: { directory: 'Films', name: 'Film.mp4', size: GiB, contentType: 'video/mp4', conflict: 'fail' },
  });
  await expect(w.start({}, w.reader)).rejects.toThrow(/denied|drive:write/i);
  await expect(w.start({ folderId: 'gone' })).rejects.toThrow();
  expect(await w.files(films)).toEqual([]);
});

it('gives each later step a proof of its own, to the person who started it alone', async () => {
  const w = await world(), { sessionId, proof } = await w.started();
  const seen = new Set([proof]);
  for (const step of ['parts', 'status', 'complete', 'abort'] as const) {
    const next = await w.member.invoke<SourceUploadProof>(DIRECT_UPLOAD_STEPS[step], { sessionId });
    expect(next).toMatchObject({ step, sessionId });
    seen.add(next.proof);
  }
  expect(seen.size).toBe(5);
  await expect(w.human.invoke('drive/direct-upload-parts', { sessionId })).rejects.toThrow();
  await expect(w.reader.invoke('drive/abort-direct-upload', { sessionId })).rejects.toThrow();
});

it('is no tool of an assistant and has no address of its own', () => {
  for (const name of Object.values(DIRECT_UPLOAD_STEPS)) {
    const op = driveOperations[name] as { mcp?: unknown; http?: unknown };
    expect(op.mcp, name).toBe(false);
    expect(op.http, name).toBeUndefined();
  }
});

it('refuses a name that is taken, in any way it can be, before anything is sent', async () => {
  const w = await world();
  await w.land('Film.mp4', 'Film.mp4');
  await w.land('café.mp4', 'café.mp4');
  await w.folderAt('Trips');
  await expect(w.start()).rejects.toThrow("already has a file called 'Film.mp4'");
  await expect(w.start({ name: 'café.mp4'.normalize('NFD') })).rejects.toThrow('already has a file');
  await expect(w.start({ name: 'Trips' })).rejects.toThrow("already has a folder called 'Trips'");
  const odd = await w.folderAt(' Odd');
  await expect(w.start({ folderId: odd })).rejects.toThrow('starts or ends with a space');
});

it('keeps a name composed, and stores what a browser could run as plain bytes', async () => {
  const w = await world();
  expect((await w.start({ name: 'café.mp4'.normalize('NFD') })).target!.name).toBe('café.mp4'.normalize('NFC'));
  for (const contentType of ['text/html', 'image/svg+xml', '']) {
    expect((await w.start({ name: `${contentType.replace(/\W/g, '')}.bin`, contentType })).target!.contentType).toBe('application/octet-stream');
  }
});

it('takes one only where the space has a storage that can be sent to', async () => {
  await expect((await world('')).start()).rejects.toThrow('keeps its files in Canopy');
  await expect((await world('canopy.a3doc')).start()).rejects.toThrow("can't be sent straight");
  await expect((await world('canopy.qonto')).start()).rejects.toThrow();
  const readOnly = await world();
  await readOnly.human.invoke('drive/record-source', { provider: 'canopy.s3', connectionId: C, account: 'nas/films', folder: '', canUpload: false });
  await expect(readOnly.start()).rejects.toThrow('takes no uploads');
});

it.each([['', ''], ['media/2026', 'media/2026/']])('lists a finished upload at once, and the sync finds the same file (bound folder: %j)', async (bound, prefix) => {
  const w = await world('canopy.s3', bound), films = await w.folderAt('Films');
  await w.finished('Films/Film.mp4');
  const [file] = await w.files(films);
  expect(file).toMatchObject({ name: 'Film.mp4', current_version_id: null });
  expect(await w.human.invoke('drive/file-details', { fileId: file!.id })).toMatchObject({ atSource: true });
  // The connector's own look at the folder names the object by its whole key, and says it is too large to copy.
  const seen = await w.land(`${prefix}Films/Film.mp4`, 'Films/Film.mp4', { size: GiB, content: 'too-large' });
  expect(seen.entity!.entityId).toBe(file!.id);
  expect(await w.files(films)).toHaveLength(1);
  // Finishing again changes nothing.
  await w.finished('Films/Film.mp4');
  expect(await w.files(films)).toHaveLength(1);
});

it('never moves another file back: one that was moved away keeps its id, and the new one waits for the sync', async () => {
  const w = await world(), films = await w.folderAt('Films');
  const old = (await w.land('Film.mp4', 'Film.mp4')).entity!.entityId;
  await w.land('Film.mp4', 'Films/Film.mp4', { previousPath: 'Film.mp4' });
  expect(await w.finished('Film.mp4')).toEqual({ ok: true });
  expect((await w.files(films)).map((f) => f.id)).toEqual([old]);
  expect(await w.files()).toEqual([]);
  // The sync gives the new object an id of its own.
  await w.land('Film.mp4//2', 'Film.mp4', { content: 'too-large' });
  expect((await w.files()).map((f) => f.name)).toEqual(['Film.mp4']);
});

it('leaves a finished upload to the sync where its folder went or its name was taken meanwhile', async () => {
  const w = await world();
  expect(await w.finished('Gone/Film.mp4')).toEqual({ ok: true });
  const { id } = await w.member.invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name: 'Film.mp4' });
  expect(await w.finished('Film.mp4')).toEqual({ ok: true });
  expect((await w.files()).map((f) => f.id)).toEqual([id]);
});
