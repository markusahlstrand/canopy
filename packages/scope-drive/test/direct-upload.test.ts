import { afterEach, describe, expect, it } from 'vitest';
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
  const started = async (over: object = {}, who = member) => {
    const { proof, provider, connectionId, sessionId, step, target } = await start(over, who);
    await host.sourceUploadRedeemLocal(s, { tenantId: t, scopeId: s, proof, provider, connectionId, sessionId, step, target });
    await host.sourceUploadSettleLocal(s, { sessionId, event: { kind: 'started', plan: { kind: 'multipart', partSize: 16 * 1024 ** 2, partCount: 64 } } });
    return { proof, sessionId };
  };
  /** The scope's own database, for what nobody can do through the drive yet (a restricted folder) or does only by a rebind (a folder gone). */
  const db = () => (host as unknown as { scopeDbFor(t: string, s: string): { prepare(sql: string): { run(...a: string[]): unknown; all(...a: string[]): unknown[] } } }).scopeDbFor(t, s);
  const restrict = (folderId: string, on = 1) => db().prepare('UPDATE drive_folders SET restricted = ? WHERE id = ?').run(String(on), folderId);
  /** The step the browser asks for, as the person it asks for. */
  const step = (name: 'parts' | 'status' | 'complete' | 'abort', sessionId: string, who = member) => who.invoke<SourceUploadProof>(DIRECT_UPLOAD_STEPS[name], { sessionId });
  const files = async (folderId: string = ROOT_FOLDER_ID) => (await human.invoke<{ entries: { id: string; name: string; current_version_id: string | null }[] }>('drive/list-file-entries', { folderId })).entries;
  return { human, member, reader, connector, land, folderAt, finished, start, started, files, db, restrict, step };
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

it('refuses a name the storage holds decomposed, sent composed', async () => {
  const w = await world(), nfd = 'Résumé.mp4'.normalize('NFD');
  await w.land(nfd, nfd);
  await expect(w.start({ name: 'Résumé.mp4'.normalize('NFC') })).rejects.toThrow('already has a file');
});

it('refuses a name with half of a character or something unseen in it, and keeps emoji whole', async () => {
  const w = await world();
  for (const name of ['\ud83dFilm.mp4', 'Film\udc00.mp4', 'Fi\u0000lm.mp4', 'Film\u0007.mp4', 'Film\u202e4pm.exe', 'Fi\u200blm.mp4', 'Film\u2028.mp4', 'Film\u2029.mp4', 'Fi\ufefflm.mp4']) {
    await expect(w.start({ name }), JSON.stringify(name)).rejects.toThrow('unseen characters');
  }
  for (const name of ['👩\u200d💻 Film.mp4', '❤\ufe0f.mp4', '😀.mp4']) {
    expect((await w.start({ name })).target!.name, JSON.stringify(name)).toBe(name);
  }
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
  await w.step('complete', (await w.started({ folderId: films })).sessionId);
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
  await w.step('complete', (await w.started()).sessionId);
  expect(await w.finished('Film.mp4')).toEqual({ ok: true });
  expect((await w.files(films)).map((f) => f.id)).toEqual([old]);
  expect(await w.files()).toEqual([]);
  // The sync gives the new object an id of its own.
  await w.land('Film.mp4//2', 'Film.mp4', { content: 'too-large' });
  expect((await w.files()).map((f) => f.name)).toEqual(['Film.mp4']);
});

it('leaves a finished upload to the sync where its name was taken meanwhile', async () => {
  const w = await world();
  await w.step('complete', (await w.started()).sessionId);
  const { id } = await w.member.invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name: 'Film.mp4' });
  expect(await w.finished('Film.mp4')).toEqual({ ok: true });
  expect((await w.files()).map((f) => f.id)).toEqual([id]);
});

describe('the upload completes into the folder as it is at completion', () => {
  /** A folder renamed meanwhile, as the sync lands it, and another one made where it was, only the owners see. */
  const renamedAndReplaced = async (w: Awaited<ReturnType<typeof world>>) => {
    const films = await w.folderAt('Films');
    const upload = await w.started({ folderId: films });
    await w.land('Films/', 'Movies', { kind: 'folder', size: null, contentType: null, previousPath: 'Films' });
    const vault = (await w.land('Films-again/', 'Films', { kind: 'folder', size: null, contentType: null })).entity!.entityId;
    w.restrict(vault);
    return { films, vault, ...upload };
  };

  it('refuses to go on, or finish, once the folder was renamed or moved, and nothing lands in the folder now at its old place', async () => {
    const w = await world(), { films, vault, sessionId } = await renamedAndReplaced(w);
    for (const name of ['parts', 'status', 'complete'] as const) {
      await expect(w.step(name, sessionId)).rejects.toThrow('renamed or moved while the file was being sent');
    }
    // Were the storage to finish it anyway, the drive does not put it in either folder.
    expect(await w.finished('Films/Film.mp4')).toEqual({ ok: true });
    expect(await w.files(vault)).toEqual([]);
    expect(await w.files(films)).toEqual([]);
    // Calling it off is always allowed.
    expect(await w.step('abort', sessionId)).toMatchObject({ step: 'abort' });
  });

  it('refuses to finish once the folder is gone', async () => {
    const w = await world(), films = await w.folderAt('Films'), { sessionId } = await w.started({ folderId: films });
    w.db().prepare('DELETE FROM drive_folders WHERE id = ?').run(films);
    await expect(w.step('complete', sessionId)).rejects.toThrow('folder this file was going to is gone');
    expect(await w.finished('Films/Film.mp4')).toEqual({ ok: true });
    expect(await w.files()).toEqual([]);
  });

  it('refuses to finish once the person may no longer add files there', async () => {
    const w = await world(), films = await w.folderAt('Films'), { sessionId } = await w.started({ folderId: films });
    // Only the space's owners see it now, and the one sending it is an editor.
    w.restrict(films);
    await expect(w.step('complete', sessionId)).rejects.toThrow(/denied|drive:write/i);
  });

  it.each([[0, 1], [1, 0]])('refuses to finish once who may see the folder changed (restricted %i → %i), even for an owner', async (before, after) => {
    const w = await world(), films = await w.folderAt('Films');
    w.restrict(films, before);
    const { sessionId } = await w.started({ folderId: films }, w.human);
    w.restrict(films, after);
    await expect(w.step('complete', sessionId, w.human)).rejects.toThrow('Who may see the folder changed');
  });

  it('lands nothing once who may see the folder changed between the finish and the landing', async () => {
    const w = await world(), films = await w.folderAt('Films'), { sessionId } = await w.started({ folderId: films }, w.human);
    await w.step('complete', sessionId, w.human);
    w.restrict(films);
    expect(await w.finished('Films/Film.mp4')).toEqual({ ok: true });
    expect(await w.files(films)).toEqual([]);
  });

  it('lands a finished upload in the folder it was started in, found by its id, and only one that was finished here', async () => {
    const w = await world(), films = await w.folderAt('Films');
    // Nothing was started for it: the drive leaves it to the sync.
    expect(await w.finished('Films/Other.mp4')).toEqual({ ok: true });
    expect(await w.files(films)).toEqual([]);
    const { sessionId } = await w.started({ folderId: films });
    // Started but not finished: not yet.
    expect(await w.finished('Films/Film.mp4')).toEqual({ ok: true });
    expect(await w.files(films)).toEqual([]);
    await w.step('complete', sessionId);
    await w.finished('Films/Film.mp4');
    expect((await w.files(films)).map((f) => f.name)).toEqual(['Film.mp4']);
  });

  it('leaves one finished before a rename to the sync, and the sync still places it by path: the window left open', async () => {
    const w = await world(), films = await w.folderAt('Films'), { sessionId } = await w.started({ folderId: films });
    await w.step('complete', sessionId);
    // Renamed, and a folder only the owners see made at the old place, after the finish was let through.
    await w.land('Films/', 'Movies', { kind: 'folder', size: null, contentType: null, previousPath: 'Films' });
    const vault = (await w.land('Films-again/', 'Films', { kind: 'folder', size: null, contentType: null })).entity!.entityId;
    w.restrict(vault);
    // The platform's landing puts nothing anywhere.
    expect(await w.finished('Films/Film.mp4')).toEqual({ ok: true });
    expect(await w.files(vault)).toEqual([]);
    // The object is at its key in the bucket, which is now the other folder's: the connector's own pass lists
    // it there, as any object at that key. The drive does not stop that (said in the PR).
    await w.land('Films/Film.mp4', 'Films/Film.mp4', { size: GiB, content: 'too-large' });
    expect((await w.files(vault)).map((f) => f.name)).toEqual(['Film.mp4']);
    expect(await w.files(films)).toEqual([]);
  });

  it('starts again one begun before the drive kept uploads, and lands nothing for it but what the sync finds', async () => {
    const w = await world(), films = await w.folderAt('Films'), { sessionId } = await w.started({ folderId: films });
    w.db().prepare('DELETE FROM drive_direct_uploads WHERE session_id = ?').run(sessionId);
    await expect(w.step('parts', sessionId)).rejects.toThrow('If the file is not in the folder, start it again');
    await expect(w.step('complete', sessionId)).rejects.toThrow('can no longer go on');
    expect(await w.finished('Films/Film.mp4')).toEqual({ ok: true });
    expect(await w.files(films)).toEqual([]);
    expect(await w.step('abort', sessionId)).toMatchObject({ step: 'abort' });
  });

  it('forgets an upload 8 days after its start at the next landing, and keeps no person', async () => {
    const w = await world(), films = await w.folderAt('Films'), { sessionId } = await w.started({ folderId: films });
    const rows = () => w.db().prepare('SELECT * FROM drive_direct_uploads').all() as Record<string, unknown>[];
    expect(Object.keys(rows()[0]!).sort()).toEqual(['directory', 'finishing_at', 'folder_id', 'name', 'restricted_above', 'session_id', 'started_at']);
    w.db().prepare('UPDATE drive_direct_uploads SET started_at = ? WHERE session_id = ?').run(new Date(Date.now() - 9 * 24 * 3600_000).toISOString(), sessionId);
    await w.land('Other.txt', 'Other.txt');
    expect(rows()).toEqual([]);
  });
});
