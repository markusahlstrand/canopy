/// <reference types="node" />
/**
 * Removing Canopy's copy of a file the space's own storage holds (#512). The drive is the real
 * module on a real scope with the kernel's own attachments and text extraction, the connector is the
 * one `connectors.ts` wires, and the job and the routes are the app's. Only the bucket and the
 * platform's relay are fake.
 *
 * No connector can open a file again yet, so the first block is what is true today: nothing goes.
 * The rest turns the answer on for this file only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { defaultAttachmentExtractors } from '@substrat-run/attachment-extractors';
import { connectionId, domainEvent, errorCodeOf, FILE_SOURCE_MAX_FILE_BYTES, instant, moduleId, platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { isConnectorRefusal, PermissionDenied, ulid, type ScopedConnectionContext } from '@substrat-run/kernel';
import { COPY_REMOVAL_JOB, DRIVE_PERM, driveManifest, driveModule, ROOT_FOLDER_ID } from '@canopy/scope-drive';
import { ROLES } from '@canopy/scope-drive/provision';
import { DELETE_CONFIRMED, DELETE_UNDOABLE, type OldCopies } from '@canopy/scope-drive/spec/model';
import { ACCESS, BUCKET, ENDPOINT, FakeS3, SECRET } from '../../../packages/connectors/s3/test/fake-s3';
import { declareConnectors } from '@canopy/scope-drive/connectors';
import { CONNECTORS } from '../src/connector-list';
import { connectors } from '../src/connectors';
import { copyRemovalJob, hasCopyWork, type CopiesNext } from '../src/copy-removal';
import { mountFileContent, type FileContentRecord } from '../src/file-content';
import { mountSource } from '../src/source-routes';
import { uploadToFolder, type UploadTarget } from '../src/upload';

vi.setConfig({ testTimeout: 30_000 });
const PROVIDER = 'canopy.s3', DRIVE = moduleId.parse('@canopy/scope-drive'), MINUTE = 60_000;
const dirs: string[] = [];
/** The one switch: whether the storage can open a file again. */
const serving = (on: boolean) => declareConnectors(CONNECTORS.map((c) => (c.provider === PROVIDER ? { ...c, servesAgain: on } : c)));
beforeEach(() => serving(true));
afterEach(() => { serving(false); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const enc = (text: string) => new TextEncoder().encode(text);
interface Version { id: string; source: string; blob_ref: string; external_key: string | null; size: number; created_at: string }
interface Uploaded { id: string; current_version_id: string }

async function world(options: { backup?: string[]; provider?: string | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'copies-')); dirs.push(dir);
  const clock = { now: Date.parse('2026-12-19T10:00:00.000Z') };
  const host = new SqliteScopeHost({ dir, clock: () => instant.parse(new Date(clock.now).toISOString()), attachmentExtractors: defaultAttachmentExtractors() });
  host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  const me = principalId.parse(ulid()), landing = principalId.parse(ulid()), node = { tenantId: t, scopeId: s };
  await host.admin.createTenant(staff, { id: t, slug: 'copies', name: 'Copies' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionBlobStore(staff, { tenantId: t, vertical: 'drive', binding: 'BLOBS' });
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  await host.provisionScope(staff, { ...node, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  await host.admin.assignRole(staff, { principalId: me, roleKey: 'owner', node });
  for (const permission of [DRIVE_PERM.landSource, DRIVE_PERM.write]) await host.admin.grant(staff, { principalId: landing, permission, node, grantedBy: landing });
  const scope = await host.getScope(me, t, s), asConnection = await host.getScope(landing, t, s);
  const mine = await host.attachments(me, t, s), theirs = await host.attachments(landing, t, s);
  /** The scope's own database, for what no operation shows or a test must put there. */
  const db = (host as unknown as { scopeDbFor(t: string, s: string): DatabaseSync }).scopeDbFor(t, s);

  // ── the storage, and the platform's side of it ──
  const s3 = new FakeS3(), conn = connectionId.parse(ulid()), state = new Map<string, unknown>();
  let delivering: string | null = null;
  const def = connectors.definition(PROVIDER)!;
  const ctx = {
    connection: { id: conn, tenantId: t, provider: PROVIDER, vertical: 'drive', externalAccountRef: BUCKET, expiresAt: null },
    secret: { bucket: BUCKET, accessKeyId: ACCESS, secretAccessKey: SECRET, region: 'auto', endpoint: ENDPOINT },
    fetch: s3.fetch,
    state: {
      get: async (key: string) => structuredClone(state.get(key)),
      put: async (key: string, value: unknown) => { if (value === null) state.delete(key); else state.set(key, structuredClone(value)); },
      list: async (prefix = '') => [...state].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
    },
    scope: { ...node, operation: 'drive/land-source-change', options: {} as Record<string, unknown> },
    land: (input: unknown) => asConnection.invoke('drive/land-source-change', input),
    invoke: (operation: string, input?: unknown) => asConnection.invoke(operation, input),
    attachments: {
      upload: async (input: { entity: never; filename: string; contentType: string; body: Uint8Array | { stream: ReadableStream } }) => theirs.upload({
        ...input, visibility: 'internal', body: input.body instanceof Uint8Array ? input.body : new Uint8Array(await new Response(input.body.stream).arrayBuffer()) }),
      // As the platform admits it: a delivery reads the attachments of the file its event names only.
      open: async (id: string) => {
        const opened = delivering ? await mine.open(id) : await theirs.open(id);
        if (delivering && opened && opened.record.entity.entityId !== delivering) throw new PermissionDenied(`attachment ${id} belongs to another file`);
        return opened ? { record: opened.record, contentType: opened.contentType, body: opened.body } : null;
      },
    },
  } as unknown as ScopedConnectionContext;
  /** One platform call: its state writes stay only if it succeeds. */
  const call = async <T>(fn: () => Promise<T>) => {
    const before = structuredClone(state);
    try { return await fn(); } catch (e) { state.clear(); for (const [k, v] of before) state.set(k, v); throw e; }
  };
  const sweep = async () => { for (let i = 0; i < 30; i++) if (!((await call(async () => def.sweep!(ctx))) as { more?: boolean } | undefined)?.more) return; throw new Error('the sweep never ended'); };
  const settled = new Set<string>();
  const deliver = async () => {
    const { rows } = await host.admin.queryScope(staff, t, s, { sql: "SELECT id, entity_id, payload, type FROM _substrat_outbox WHERE type IN ('s3.files-requested', 's3.items-requested') ORDER BY id" });
    for (const [id, entityId, payload, type] of rows) {
      const event = domainEvent.parse({ id, type, schemaVersion: 1, occurredAt: new Date(clock.now).toISOString(), ...node, actor: me, entity: { entityType: type === 's3.files-requested' ? 'file' : 'folder', entityId }, piiClass: 'none', payload: JSON.parse(String(payload)) });
      if (settled.has(event.id)) continue;
      delivering = event.entity!.entityId;
      await call(async () => def.dispatch!(ctx, event)).then(() => settled.add(event.id), (e: unknown) => { if (isConnectorRefusal(e)) settled.add(event.id); }).finally(() => { delivering = null; });
    }
  };
  const provider = options.provider === undefined ? PROVIDER : options.provider;
  if (provider) {
    if (provider === PROVIDER) ctx.scope.options = await def.bind!(ctx, { folder: '', backup: options.backup ?? [] });
    await scope.invoke('drive/record-source', { provider, connectionId: conn, account: 'ACME', folder: '', canUpload: true });
  }

  // ── the app ──
  /** Fails the next step it names once, as a worker that stops there. */
  const stopAt: { remove?: 'before' | 'after'; upload?: boolean } = {};
  const logged: string[] = [];
  host.registerJob(DRIVE, COPY_REMOVAL_JOB, copyRemovalJob({
    scope: async () => scope,
    bytes: async () => ({
      upload: async (input) => { if (stopAt.upload) { delete stopAt.upload; throw new Error('stopped'); } return mine.upload({ ...input, visibility: 'internal' }); },
      remove: async (id) => {
        const at = stopAt.remove; delete stopAt.remove;
        if (at === 'before') throw new Error('stopped');
        await mine.remove(id);
        if (at === 'after') throw new Error('stopped');
      },
    }),
    log: (_event, fields) => logged.push(String(fields.error)),
  }));
  const job = async () => {
    if (hasCopyWork(await scope.invoke<CopiesNext>('drive/copies-next', {}))) await host.startJobRun(t, s, { moduleId: DRIVE, job: COPY_REMOVAL_JOB, instance: 'space', payload: node });
    await host.runDueJobs(t, s);
  };
  const app = new Hono();
  app.onError((e, c) => c.text(e.message, e instanceof HTTPException ? e.status : errorCodeOf(e) === 'conflict' ? 409 : errorCodeOf(e) === 'forbidden' ? 403 : 500));
  const boundAt = '2026-12-19T10:00:00.000Z';
  mountSource(app, async () => ({ scope, relay: () => ({ controlPlaneUrl: 'https://cp.example', platformSecret: 'x', ...node, fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname, body = JSON.parse(String(init?.body)) as { options: Record<string, unknown> };
    if (path.endsWith('/bind')) { ctx.scope.options = await def.bind!(ctx, body.options); return Response.json({ connectionId: conn, scopeId: s, options: ctx.scope.options, boundAt }); }
    if (path.endsWith('/bindings')) return Response.json({ bindings: [{ connectionId: conn, provider: PROVIDER, status: 'active', options: ctx.scope.options, boundAt, lastSyncedAt: boundAt, lastError: null }] });
    if (path.endsWith('/upsert')) return Response.json({ connectionId: conn, created: false, granted: [] });
    return Response.json({ bindings: [] });
  }) as unknown as typeof fetch }) }));
  mountFileContent(app, async () => ({
    getFile: (fileId: string, versionId?: string) => versionId ? scope.invoke<FileContentRecord>('drive/get-version', { fileId, versionId }) : scope.invoke<FileContentRecord>('drive/get-file', { fileId }),
    openAttachment: (id: string) => mine.openStream(id),
  }) as never);
  const ask = (method: string, path: string, body: unknown) => app.request(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const countOld = async (backup?: string[]) => (await (await ask('POST', '/api/source/copies/count', backup ? { backup } : {})).json() as { old: OldCopies | null }).old;

  const target: UploadTarget = { scope, afterWrite: async () => {}, store: async (fileId, name, mime, body) =>
    (await mine.upload({ entity: { entityType: 'file', entityId: fileId }, filename: name, contentType: mime, visibility: 'internal', body })).id };
  const upload = async (name: string, text: string, folderId: string = ROOT_FOLDER_ID) =>
    (await uploadToFolder(target, { folderId, name, mime: 'text/plain', body: async () => enc(text), existing: 'version' })).file as Uploaded;
  const flowsRan = () => db.exec('DELETE FROM drive_automation_queue');
  /** Sent, confirmed, listed and read: everything that happens to a file by itself before any copy goes. */
  const settle = async () => { for (let i = 0; i < 2; i++) { await deliver(); await sweep(); await host.runDueJobs(t, s); } flowsRan(); };
  /** The platform's minutes going by: each has a sync and a run of the space's jobs. */
  const minutes = async (n: number) => { for (let i = 0; i < n; i++) { clock.now += MINUTE; await sweep(); await job(); } };
  /** Long enough for everything that may go to have gone. */
  const wait = async () => { clock.now += 61 * MINUTE; await minutes(6); };
  const versions = async (fileId: string) => (await scope.invoke<{ entries: Version[] }>('drive/file-versions', { fileId })).entries.reverse();
  const sources = async (fileId: string) => (await versions(fileId)).map((v) => v.source);
  const bytes = async (attachmentId: string) => { const opened = await mine.open(attachmentId); return opened ? new Response(opened.body as BodyInit).text() : null; };
  const found = async (term: string) => (await scope.invoke<{ hits: { id: string; snippet: string | null }[] }>('drive/search', { term, via: 'content' })).hits;
  const text = async (fileId: string) => (await scope.invoke<{ text: string } | null>('drive/file-text-excerpt', { fileId }))?.text ?? null;
  const listed = async (folderId: string = ROOT_FOLDER_ID) => (await scope.invoke<{ entries: { id: string; name: string; current_version_id: string | null }[] }>('drive/list-folder', { folderId })).entries;
  const folderAt = async (path: string) => (await scope.invoke<{ id: string }>('drive/folder-by-path', { path })).id;
  /** Everything stored in the space, texts stored by themselves included. */
  const stored = () => Number((db.prepare('SELECT COUNT(*) AS n FROM _substrat_attachments').get() as { n: number }).n);
  /** Up to the moment a copy may go: confirmed by the storage, its text stored by itself. */
  const confirmedCopy = async (name = 'Scan.txt', content = 'a scanned orangutan') => {
    await sweep(); clock.now += MINUTE;
    const file = await upload(name, content);
    await settle();
    clock.now += 11 * MINUTE;
    await minutes(1); await host.runDueJobs(t, s); await sweep(); clock.now += MINUTE; await sweep();
    const [version] = await versions(file.id);
    return { file, version: version!, copy: version!.blob_ref };
  };
  const release = (attachmentId: string) => scope.invoke<{ released: boolean; kept?: string }>('drive/release-copy', { attachmentId });
  return { host, scope, asConnection, node, db, s3, ctx, conn, clock, state, sweep, deliver, job, settle, minutes, wait, stopAt, logged, app, ask, countOld, upload, flowsRan, versions, sources, bytes, found, text, listed, folderAt, stored, confirmedCopy, release };
}
type World = Awaited<ReturnType<typeof world>>;

describe('as merged: no connector can open a file again', () => {
  beforeEach(() => serving(false));

  it('declares exactly that, for every connector', () => {
    // Turning one on also needs a reader for content that is only at the source: see the docs.
    expect(CONNECTORS.filter((c) => c.servesAgain).map((c) => c.provider)).toEqual([]);
  });

  it('removes nothing, counts nothing, and can\'t be made to', async () => {
    const w = await world({ backup: ['Docs'] });
    w.s3.put('Docs/a.txt', 'backed up');
    await w.sweep(); w.clock.now += MINUTE;
    const file = await w.upload('Scan.txt', 'one');
    await w.settle();
    await w.upload('Scan.txt', 'two');
    await w.settle();
    const before = w.stored(), [first, second] = await w.versions(file.id);
    await w.wait(); await w.wait();
    expect(w.stored()).toBe(before);
    expect(await w.sources(file.id)).toEqual(['blob', 'blob']);
    expect(await w.countOld()).toBeNull();
    expect(await w.countOld([])).toBeNull();
    const none = { count: 0, bytes: 0, earlier: { count: 0, bytes: 0 } };
    expect((await w.ask('POST', '/api/source/copies/remove', none)).status).toBe(409);
    expect((await w.ask('PUT', '/api/source/backup', { backup: [], remove: none })).status).toBe(200);
    await w.wait();
    // Not even when each step is asked for by itself.
    for (const { blob_ref: attachmentId } of [first!, second!]) {
      await w.asConnection.invoke('drive/copy-checked', { attachmentId, answer: 'same' });
      expect(await w.release(attachmentId)).toMatchObject({ released: false });
    }
    expect(await w.asConnection.invoke('drive/copies-to-check', { limit: 50 })).toEqual({ copies: [] });
    expect(await w.scope.invoke('drive/copies-next', {})).toEqual({ texts: [], release: [], remove: [] });
    expect([await w.bytes(first!.blob_ref), await w.bytes(second!.blob_ref)]).toEqual(['one', 'two']);
    // It leaves no note either, so nothing is waiting for the day it is turned on.
    expect(w.db.prepare("SELECT key FROM drive_source_writes WHERE key LIKE 'copy:%'").all()).toEqual([]);
  });
});

describe('a file written in Canopy', () => {
  it('loses its copy once the storage has given the same content back, and not before', async () => {
    const w = await world();
    await w.sweep(); w.clock.now += MINUTE;
    const file = await w.upload('Scan.txt', 'a scanned orangutan'), [version] = await w.versions(file.id);
    // Not sent yet: however long that takes, it stays.
    await w.wait();
    expect(await w.bytes(version!.blob_ref)).toBe('a scanned orangutan');
    await w.settle();
    expect(await w.bytes(version!.blob_ref)).toBe('a scanned orangutan');
    const reads = () => w.s3.calls.filter((c) => c.method === 'GET' && c.key === 'Scan.txt').length, before = reads();
    await w.wait();
    expect(await w.bytes(version!.blob_ref)).toBeNull();
    expect(reads()).toBe(before + 1);
    expect(await w.versions(file.id)).toMatchObject([{ id: version!.id, source: 'external', external_key: 'Scan.txt', size: 19, blob_ref: version!.blob_ref }]);
    expect(w.s3.text('Scan.txt')).toBe('a scanned orangutan');
    expect((await w.app.request(`/api/files/${file.id}/content`)).status).toBe(501);
    // Done once: nothing is asked of the storage or the drive again.
    const calls = reads(); await w.wait();
    expect(reads()).toBe(calls);
    expect(await w.scope.invoke('drive/copies-next', {})).toEqual({ texts: [], release: [], remove: [] });
  });

  it('keeps its text, its facts with their source, its name, labels, links and access', async () => {
    const w = await world();
    const { file, version } = await w.confirmedCopy('Invoice.txt', 'Acme, S.L. billed one orangutan');
    const reader = principalId.parse(ulid());
    await w.host.admin.grant(platformActorId.parse(ulid()), { principalId: reader, permission: DRIVE_PERM.read, node: w.node, entity: { entityType: 'file', entityId: file.id }, grantedBy: reader });
    await w.scope.invoke('drive/update-file-details', { fileId: file.id, description: 'From the zoo', labels: ['zoo'], expectedRevision: 0 });
    await w.scope.invoke('drive/set-file-name', { fileId: file.id, name: 'Zoo invoice' });
    await w.scope.invoke('drive/add-comment', { fileId: file.id, body: 'paid' });
    await w.scope.invoke('drive/record-graph-suggestions', { fileId: file.id, versionId: version.id, extractedBy: 'test', entities: [{ ref: 'e1', type: 'Organization', name: 'Acme, S.L.' }],
      claims: [{ subject: 'document', predicate: 'provider', object: { ref: 'e1' }, quote: 'Acme, S.L. billed', confidence: 0.9 }] });
    const { claims } = await w.scope.invoke<{ claims: { id: string }[] }>('drive/file-graph', { fileId: file.id });
    await w.scope.invoke('drive/decide-graph-claims', { fileId: file.id, claimIds: claims.map((c) => c.id), decision: 'accept' });
    const snapshot = async () => {
      const theirs = await w.host.getScope(reader, w.node.tenantId, w.node.scopeId);
      const { extracted_at: _at, id: _id, ...state } = (await w.scope.invoke<{ id: string; extracted_at: string }>('drive/file-text', { fileId: file.id }))!;
      return {
        found: await w.found('orangutan'), text: await w.text(file.id), state,
        details: await w.scope.invoke<object>('drive/file-details', { fileId: file.id }), graph: await w.scope.invoke('drive/file-graph', { fileId: file.id }),
        memory: await w.scope.invoke('drive/find-in-memory', { query: 'Acme' }), comments: await w.scope.invoke('drive/list-comments', { fileId: file.id }),
        file: (await w.scope.invoke<{ file: unknown }>('drive/get-file', { fileId: file.id })).file, reader: (await theirs.invoke<{ file: unknown }>('drive/get-file', { fileId: file.id })).file,
      };
    };
    const before = await snapshot();
    expect(before.found).toMatchObject([{ id: file.id }]);
    expect(before.text).toBe('Acme, S.L. billed one orangutan');
    await w.job();
    expect(await w.bytes(version.blob_ref)).toBeNull();
    // All of it is the same; the details now say where the content is.
    expect(await snapshot()).toEqual({ ...before, details: { ...before.details, atSource: true } });
  });

  it('goes without a text where there is none to read', async () => {
    const w = await world(), { file, copy } = await w.confirmedCopy('Empty.txt', '');
    await w.wait();
    expect(await w.bytes(copy)).toBeNull();
    expect(await w.sources(file.id)).toEqual(['external']);
    expect(await w.text(file.id)).toBeNull();
    expect(w.stored()).toBe(0);
  });

  it('stays while it was refused by the storage', async () => {
    const w = await world();
    await w.sweep(); w.clock.now += MINUTE;
    w.s3.answer = (method) => (method === 'PUT' ? new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 }) : undefined);
    const file = await w.upload('Scan.txt', 'one');
    await w.settle(); await w.wait(); await w.wait();
    expect(await w.sources(file.id)).toEqual(['blob']);
    expect(await w.bytes((await w.versions(file.id))[0]!.blob_ref)).toBe('one');
  });

  it('stays in a backup folder', async () => {
    const w = await world({ backup: ['Docs'] });
    w.s3.put('Docs/', ''); w.s3.put('Docsier/', '');
    await w.sweep(); w.clock.now += MINUTE;
    const kept = await w.upload('In.txt', 'in', await w.folderAt('Docs')), gone = await w.upload('Out.txt', 'out', await w.folderAt('Docsier'));
    await w.settle(); await w.wait();
    expect([await w.sources(kept.id), await w.sources(gone.id)]).toEqual([['blob'], ['external']]);
    // One copy and one text: nothing is stored twice for the one that stays.
    expect(w.stored()).toBe(2);
  });

  it('stores no second text of what is backed up: landed there, or in a space that copies everything', async () => {
    const w = await world({ backup: [''] });
    await w.sweep(); w.clock.now += MINUTE;
    w.s3.put('Landed.txt', 'landed'); await w.upload('Sent.txt', 'sent');
    await w.settle();
    for (let i = 0; i < 40; i++) { await w.minutes(1); expect(w.stored()).toBe(2); }
    await w.wait(); await w.wait();
    expect(w.stored()).toBe(2);
  });

  it('stores no text before the storage has said that no backup folder holds the file', async () => {
    const w = await world();
    await w.sweep(); w.clock.now += MINUTE;
    const { blob_ref: attachmentId } = (await w.versions((await w.upload('Scan.txt', 'one')).id))[0]!;
    await w.settle(); w.clock.now += 11 * MINUTE;
    // The job runs before any sync: it stores nothing, and the file is still offered.
    await w.job();
    expect(w.stored()).toBe(1);
    expect(await w.asConnection.invoke('drive/copies-to-check', { limit: 5 })).toMatchObject({ copies: [{ attachmentId }] });
    await w.asConnection.invoke('drive/copy-checked', { attachmentId, answer: 'again' });
    expect(await w.scope.invoke('drive/copies-next', {})).toMatchObject({ texts: [{ attachmentId, text: 'one' }] });
  });

  it('gives up a text already stored once a backup folder holds the file', async () => {
    const w = await world(), { file, copy } = await w.confirmedCopy();
    expect(w.stored()).toBe(2);
    expect((await w.ask('PUT', '/api/source/backup', { backup: [''] })).status).toBe(200);
    await w.minutes(3);
    expect(await w.sources(file.id)).toEqual(['blob']);
    expect(await w.bytes(copy)).toBe('a scanned orangutan');
    expect(w.stored()).toBe(1);
    expect(await w.found('orangutan')).toMatchObject([{ id: file.id }]);
  });

  it('gives it up too when the storage only then says a backup folder holds it', async () => {
    const w = await world(), { copy } = await w.confirmedCopy();
    await w.asConnection.invoke('drive/copy-checked', { attachmentId: copy, answer: 'kept' });
    await w.job();
    expect([w.stored(), await w.bytes(copy)]).toEqual([1, 'a scanned orangutan']);
  });

  it('never goes in a space that is not connected, or is connected to something that can\'t serve it', async () => {
    for (const provider of [null, 'canopy.a3doc', 'canopy.qonto', 'canopy.unheard-of']) {
      const w = await world({ provider });
      const id = (await w.scope.invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name: 'A.txt' }).catch(() => null))?.id;
      const before = w.stored();
      for (let i = 0; i < 3; i++) { w.clock.now += 61 * MINUTE; await w.job(); }
      expect(w.stored()).toBe(before);
      expect(await w.scope.invoke('drive/old-copies', { keptIn: [], all: true })).toEqual({ old: null });
      if (id) expect(await w.sources(id)).toEqual([]);
    }
  });
});

describe('everything is asked again at the moment of the removal', () => {
  const insertVersion = (w: World, fileId: string, blob: string) => w.db.prepare("INSERT INTO drive_file_versions (id, file_id, source, blob_ref, mime, size, created_at, created_by) VALUES (?, ?, 'blob', ?, 'text/plain', 1, ?, 'x')")
    .run(ulid(), fileId, blob, new Date(w.clock.now - 60 * MINUTE).toISOString());
  const run = (w: World, jobName: string, payload: unknown, instance = 'x') => w.db.prepare("INSERT INTO _substrat_job_runs SELECT ?, module_id, ?, ?, ?, subject_id, 'running', " +
    (w.db.prepare("SELECT name FROM pragma_table_info('_substrat_job_runs')").all() as { name: string }[]).slice(7).map((c) => c.name).join(', ') + ' FROM _substrat_job_runs LIMIT 1').run(ulid(), jobName, instance, JSON.stringify(payload));
  const delivery = (w: World, fileId: string, state: string) => w.db.prepare("INSERT INTO drive_flow_deliveries (flow_id, file_id, version_id, state, created_at, updated_at) VALUES ('f', ?, 'v', ?, 'now', 'now')").run(fileId, state);

  it('goes when nothing changed', async () => {
    const w = await world(), { copy } = await w.confirmedCopy();
    expect(await w.release(copy)).toEqual({ released: true });
  });

  const changes: [string, RegExp, (w: World, fileId: string, copy: string) => unknown][] = [
    ['a person keeps the version', /keeps this version/, async (w, fileId) => w.scope.invoke('drive/keep-version', { fileId, versionId: (await w.versions(fileId))[0]!.id, keep: true })],
    ['a newer version is waiting to be sent', /waiting to be sent/, (w) => w.upload('Scan.txt', 'newer')],
    ['its own send is out again', /waiting to be sent/, (w, fileId, copy) => w.db.prepare('INSERT INTO drive_source_pending (file_id, attachment_id) VALUES (?, ?)').run(fileId, copy)],
    ['its send failed', /failed to/, (w, fileId, copy) => w.db.prepare("INSERT INTO drive_source_pending (file_id, attachment_id, last_error) VALUES (?, ?, 'no')").run(fileId, copy)],
    ['another file\'s version points at the same bytes', /something else points/, async (w, _f, copy) => insertVersion(w, (await w.upload('Other.txt', 'o')).id, copy)],
    ['the storage\'s word is ten minutes old', /confirmed it just now/, (w) => { w.clock.now += 10 * MINUTE; }],
    ['the backup folders are changing', /agreed|confirmed/, (w) => w.scope.invoke('drive/recheck-copies', {})],
    ['its delete is on its way', /being changed/, (w, fileId) => w.scope.invoke('drive/trash-file', { fileId, confirm: DELETE_CONFIRMED })],
    ['its delete failed', /being changed/, async (w, fileId) => {
      await w.scope.invoke('drive/trash-file', { fileId, confirm: DELETE_CONFIRMED });
      w.s3.answer = (method) => (method === 'DELETE' ? new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 }) : undefined);
      await w.deliver();
      w.clock.now += 21 * MINUTE;
    }],
    ['its delete can still be undone', /being changed/, (w, fileId) => w.scope.invoke('drive/trash-file', { fileId, confirm: DELETE_UNDOABLE })],
    ['it is being renamed', /being changed/, (w, fileId) => w.scope.invoke('drive/rename-file', { fileId, name: 'Other.txt' })],
    ['it was moved to another folder', /agreed/, async (w, fileId) => {
      w.s3.put('Docs/', ''); await w.sweep();
      await w.scope.invoke('drive/move-file', { fileId, folderId: await w.folderAt('Docs') });
      await w.deliver();
    }],
    ['the file is in the trash', /trash/, (w, fileId) => w.db.prepare("UPDATE drive_files SET state = 'trashed' WHERE id = ?").run(fileId)],
    ['the storage no longer has it as this file', /not confirmed the file/, (w, fileId) => w.db.prepare("UPDATE drive_source_items SET status = 'removed' WHERE entity_id = ?").run(fileId)],
    ['the space is connected to another storage', /not confirmed the file/, (w) => w.db.prepare("UPDATE drive_source SET connection_id = 'other'").run()],
    ['the space is disconnected', /can't open/, (w) => w.db.prepare('DELETE FROM drive_source').run()],
    ['the storage can\'t open it again after all', /can't open/, () => serving(false)],
    ['its text waits to be read', /text has not been read/, (w, _f, copy) => w.db.prepare("UPDATE _substrat_search__attachment_text SET status = 'pending' WHERE attachment_id = ?").run(copy)],
    ['its text could not be read', /text has not been read/, (w, _f, copy) => {
      w.db.prepare("UPDATE _substrat_search__attachment_text SET status = 'pending' WHERE attachment_id = ?").run(copy);
      w.db.prepare("UPDATE _substrat_job_runs SET status = 'failed', last_error = 'no' WHERE instance = ?").run(copy);
    }],
    ['its text is being read', /text is being read/, (w, _f, copy) => run(w, 'attachment-text', {}, copy)],
    ['flows have not seen it', /flows have not seen/, (w, fileId) => w.db.prepare("INSERT INTO drive_automation_queue (file_id, trigger, queued_at) VALUES (?, 'arrived', 'now')").run(fileId)],
    ['a flow is dispatching', /still reading/, (w) => run(w, 'automation', {})],
    ['labels are being suggested', /still reading/, (w, fileId) => run(w, 'auto-label', { fileId })],
    ['Memory is reading it', /still reading/, (w, fileId) => run(w, 'extract-entities', { fileId })],
    ['a flow waits for a person', /flow is not done/, (w, fileId) => delivery(w, fileId, 'proposed')],
    ['a flow is copying it', /flow is not done/, (w, fileId) => delivery(w, fileId, 'running')],
    ['a flow failed and can be tried again', /flow is not done/, (w, fileId) => delivery(w, fileId, 'failed')],
    ['the text stored by itself is gone', /text is not stored/, (w) => w.db.prepare("DELETE FROM _substrat_attachments WHERE filename = 'Scan.txt.txt'").run()],
  ];
  it.each(changes)('stays when %s', async (_what, why, change) => {
    const w = await world(), { file, copy } = await w.confirmedCopy();
    expect(await w.scope.invoke('drive/copies-next', {})).toMatchObject({ release: [copy] });
    await change(w, file.id, copy);
    const answer = await w.release(copy);
    expect(answer.released).toBe(false);
    expect(answer.kept).toMatch(why);
    expect((w.db.prepare('SELECT source FROM drive_file_versions WHERE blob_ref = ?').all(copy) as { source: string }[]).every((v) => v.source === 'blob')).toBe(true);
    expect(await w.bytes(copy)).toBe('a scanned orangutan');
  });

  it('goes after its delete was undone', async () => {
    const w = await world(), { file, copy } = await w.confirmedCopy();
    const { change } = await w.scope.invoke<{ change: { id: string } }>('drive/trash-file', { fileId: file.id, confirm: DELETE_UNDOABLE });
    await w.scope.invoke('drive/answer-source-change', { changeId: change.id, answer: 'dismiss' });
    expect(await w.release(copy)).toEqual({ released: true });
  });

  it('goes from a new folder the storage was asked to make too, also where it had one by that name', async () => {
    const w = await world();
    await w.sweep(); w.clock.now += MINUTE;
    w.s3.put('Trip/theirs.txt', 'theirs');
    const { id } = await w.scope.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Trip' });
    const file = await w.upload('Scan.txt', 'one', id);
    await w.settle();
    // What is said about the folder waits for a person, and holds up nothing in it.
    expect((await w.scope.invoke<{ changes: { made: boolean }[] }>('drive/source-changes', {})).changes).toMatchObject([{ made: true }]);
    await w.wait();
    expect(await w.sources(file.id)).toEqual(['external']);
  });

  it('is not held up by a run about another file, or a delivery that is done', async () => {
    const w = await world(), { file, copy } = await w.confirmedCopy();
    run(w, 'extract-entities', { fileId: 'another' });
    delivery(w, file.id, 'done');
    expect(await w.release(copy)).toEqual({ released: true });
  });

  it('is asked of a person with manage only', async () => {
    const w = await world(), { copy } = await w.confirmedCopy();
    await expect(w.asConnection.invoke('drive/release-copy', { attachmentId: copy })).rejects.toThrow();
    await expect(w.asConnection.invoke('drive/confirm-old-copies', { keptIn: [], seen: { count: 0, bytes: 0, earlier: { count: 0, bytes: 0 } } })).rejects.toThrow();
  });
});

describe('what the storage must answer', () => {
  const login = () => new Response('<html>Sign in</html>', { status: 200, headers: { 'content-type': 'text/html' } });
  /** Landed and settled, right before the storage is first asked. */
  async function unconfirmed(w: World) {
    await w.sweep(); w.clock.now += MINUTE;
    const file = await w.upload('Scan.txt', 'one');
    await w.settle();
    w.clock.now += 11 * MINUTE;
    return { file, copy: (await w.versions(file.id))[0]!.blob_ref };
  }
  const object = (w: World) => w.s3.objects.get('Scan.txt')!;

  it.each<[string, (w: World) => void]>([
    ['other bytes of the same size, while its listing is minutes old', (w) => { w.s3.cache(true); w.s3.put('Scan.txt', 'two'); }],
    ['the same, from a server that ignores conditions and gives no ETag', (w) => { w.s3.etags = false; w.s3.ifMatch = false; w.s3.cache(true); w.s3.put('Scan.txt', 'two', { ...object(w).meta }); }],
    ['other bytes under the same size, date and ETag, changed behind the server\'s back', (w) => { object(w).body = enc('two'); }],
    ['nothing, though the listing still shows it', (w) => { w.s3.cache(true); w.s3.objects.delete('Scan.txt'); }],
    ['a login page', (w) => { w.s3.answer = (method, key) => (method === 'GET' && key === 'Scan.txt' ? login() : undefined); }],
    ['a plain 500', (w) => { w.s3.answer = (method, key) => (method === 'GET' && key === 'Scan.txt' ? new Response('', { status: 500 }) : undefined); }],
    ['nothing at all', (w) => { const real = w.s3.fetch; (w.ctx as { fetch: unknown }).fetch = (async (url: string, init: { method?: string }) => { if (new URL(url).pathname.endsWith('/Scan.txt')) throw new Error('connection reset'); return real(url, init); }); }],
  ])('keeps the copy when it answers %s', async (_what, change) => {
    const w = await world(), { file, copy } = await unconfirmed(w);
    change(w);
    for (let i = 0; i < 8; i++) { w.clock.now += 11 * MINUTE; await w.sweep().catch(() => undefined); await w.job(); }
    expect(await w.bytes(copy)).toBe('one');
    expect((await w.sources(file.id))[0]).toBe('blob');
  });

  it('lets it go on a server that gives no ETag and has forgotten what was written with the object', async () => {
    const w = await world();
    w.s3.etags = false; w.s3.ifMatch = false;
    const { copy } = await unconfirmed(w);
    w.s3.restart();
    await w.minutes(5);
    expect(await w.bytes(copy)).toBeNull();
  });

  it('syncs on when a check fails', async () => {
    const w = await world(), { copy } = await unconfirmed(w);
    w.s3.answer = (method, key) => (method === 'GET' && key === 'Scan.txt' ? new Response('', { status: 500 }) : undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await w.minutes(3);
    w.s3.put('New.txt', 'new');
    await w.minutes(1);
    expect((await w.listed()).map((f) => f.name).sort()).toEqual(['New.txt', 'Scan.txt']);
    expect(error).toHaveBeenCalledWith('drive.copies.check-failed', expect.anything());
    error.mockRestore();
    // And once the storage answers again, the copy goes.
    w.s3.answer = undefined;
    await w.wait();
    expect(await w.bytes(copy)).toBeNull();
  });
});

describe('stopped half way', () => {
  it.each(['before', 'after'] as const)('carries on when it stopped just %s the bytes were removed', async (at) => {
    const w = await world(), { file, copy } = await w.confirmedCopy();
    w.stopAt.remove = at;
    await w.job();
    expect(w.logged).toEqual(['stopped']);
    expect(await w.sources(file.id)).toEqual(['external']);
    expect(await w.found('orangutan')).toHaveLength(1);
    await w.minutes(1);
    expect(await w.bytes(copy)).toBeNull();
    expect(await w.scope.invoke('drive/copies-next', {})).toEqual({ texts: [], release: [], remove: [] });
    expect(await w.found('orangutan')).toHaveLength(1);
  });

  it('keeps the copy until its text is stored', async () => {
    const w = await world();
    await w.sweep(); w.clock.now += MINUTE;
    const file = await w.upload('Scan.txt', 'a scanned orangutan');
    await w.settle();
    w.stopAt.upload = true;
    w.clock.now += 11 * MINUTE;
    await w.minutes(1);
    expect(w.logged).toEqual(['stopped']);
    await w.wait();
    expect(await w.sources(file.id)).toEqual(['external']);
    expect(await w.text(file.id)).toBe('a scanned orangutan');
  });

  it('does a few at a time', async () => {
    const w = await world();
    await w.sweep(); w.clock.now += MINUTE;
    for (let i = 0; i < 12; i++) await w.upload(`F${i}.txt`, `file ${i}`);
    await w.settle();
    const left = () => Number((w.db.prepare("SELECT COUNT(*) AS n FROM drive_file_versions WHERE source = 'blob'").get() as { n: number }).n);
    w.clock.now += 11 * MINUTE;
    let before = left();
    for (let i = 0; i < 30 && before; i++) { await w.minutes(1); const now = left(); expect(before - now).toBeLessThanOrEqual(10); before = now; }
    expect(before).toBe(0);
    expect(w.s3.objects.size).toBe(12);
    expect(await w.found('file')).toHaveLength(12);
  });
});

describe('copies from before', () => {
  /** A space as it is today: one file of three versions, one of one, one still waiting. */
  async function before() {
    serving(false);
    const w = await world();
    await w.sweep(); w.clock.now += MINUTE;
    const many = await w.upload('Many.txt', 'first');
    for (const text of ['second', 'orangutan']) { await w.settle(); w.clock.now += MINUTE; await w.upload('Many.txt', text); }
    const one = await w.upload('One.txt', 'one');
    await w.settle();
    const waiting = await w.upload('Waiting.txt', 'waiting');
    serving(true);
    await w.wait();
    return { w, many, one, waiting };
  }
  const expected = { count: 4, bytes: 5 + 6 + 9 + 3, earlier: { count: 2, bytes: 11 } };

  it('are counted first, and go only once a person agreed to that count', async () => {
    const { w, many, one, waiting } = await before(), all = w.stored();
    expect(await w.countOld()).toEqual(expected);
    await w.wait();
    expect(w.stored()).toBe(all);
    // A count that is not what is there any more is not an agreement.
    for (const seen of [{ ...expected, count: 3 }, { ...expected, bytes: 1 }, { ...expected, earlier: { count: 0, bytes: 0 } }]) expect((await w.ask('POST', '/api/source/copies/remove', seen)).status).toBe(409);
    expect((await w.ask('POST', '/api/source/copies/remove', {})).status).toBe(400);
    await w.wait();
    expect(w.stored()).toBe(all);
    const ids = (await w.versions(many.id)).map((v) => v.blob_ref);
    expect(await (await w.ask('POST', '/api/source/copies/remove', expected)).json()).toEqual({ confirmed: 4 });
    expect(await w.countOld()).toMatchObject({ count: 0 });
    await w.wait(); await w.wait();
    expect(await w.sources(many.id)).toEqual(['removed', 'removed', 'external']);
    expect(await Promise.all(ids.map(w.bytes))).toEqual([null, null, null]);
    expect(await w.sources(one.id)).toEqual(['external']);
    expect(await w.sources(waiting.id)).toEqual(['blob']);
    expect(await w.found('orangutan')).toMatchObject([{ id: many.id }]);
  });

  /** One old file, shown and held by the storage, whose copy a person agreed to remove. */
  async function agreedShown() {
    serving(false);
    const w = await world();
    await w.sweep(); w.clock.now += MINUTE;
    const file = await w.upload('Scan.txt', 'the old content');
    await w.settle();
    serving(true);
    w.clock.now += 11 * MINUTE; await w.sweep();
    const seen = await w.countOld(), copy = (await w.versions(file.id))[0]!.blob_ref;
    expect(seen).toEqual({ count: 1, bytes: 15, earlier: { count: 0, bytes: 0 } });
    expect((await w.ask('POST', '/api/source/copies/remove', seen)).status).toBe(200);
    w.clock.now += MINUTE;
    return { w, file, copy };
  }
  it.each<[string, (w: World) => Promise<unknown>]>([
    ['the file was changed in the storage', async (w) => { w.s3.put('Scan.txt', 'new from there!'); await w.sweep(); }],
    ['a newer version was saved in Canopy', async (w) => { await w.upload('Scan.txt', 'new from here!!'); await w.settle(); }],
  ])('stay, and are counted again as earlier versions, when %s after a person agreed', async (_how, change) => {
    const { w, file, copy } = await agreedShown();
    await change(w);
    await w.wait(); await w.wait();
    expect(await w.bytes(copy)).toBe('the old content');
    expect((await w.sources(file.id))[0]).toBe('blob');
    expect(await w.release(copy)).toMatchObject({ released: false, kept: expect.stringMatching(/agreed/) });
    const again = { count: 1, bytes: 15, earlier: { count: 1, bytes: 15 } };
    expect(await w.countOld()).toEqual(again);
    // Agreed to as what it is now, it goes.
    await w.ask('POST', '/api/source/copies/remove', again);
    await w.wait(); await w.wait();
    expect(await w.bytes(copy)).toBeNull();
  });

  it('are counted with one read of the versions, however many there are', async () => {
    serving(false);
    const w = await world();
    await w.sweep(); w.clock.now += MINUTE;
    for (let i = 0; i < 8; i++) await w.upload(`F${i}.txt`, `file ${i}`);
    await w.settle();
    serving(true);
    w.clock.now += MINUTE;
    const reads = async (work: () => Promise<unknown>) => {
      let n = 0;
      const prepare = w.db.prepare.bind(w.db);
      w.db.prepare = (sql: string) => { if (/FROM drive_file_versions WHERE blob_ref|FROM drive_source_pending$/.test(sql)) n++; return prepare(sql); };
      try { await work(); } finally { w.db.prepare = prepare; }
      return n;
    };
    expect(await reads(async () => expect(await w.countOld()).toMatchObject({ count: 8 }))).toBe(2);
    expect(await reads(async () => w.ask('POST', '/api/source/copies/remove', await w.countOld()))).toBe(4);
    w.clock.now += 11 * MINUTE;
    expect(await reads(async () => w.scope.invoke('drive/copies-next', {}))).toBe(2);
  });

  it('leave a version in the history that says its content is gone', async () => {
    const { w, many } = await before();
    await w.ask('POST', '/api/source/copies/remove', expected);
    await w.wait(); await w.wait();
    const [first] = await w.versions(many.id);
    expect(first).toMatchObject({ source: 'removed', size: 5 });
    expect((await w.app.request(`/api/files/${many.id}/versions/${first!.id}/content`)).status).toBe(410);
    await expect(w.scope.invoke('drive/restore-version', { fileId: many.id, versionId: first!.id })).rejects.toThrow(/stored versions/);
    await expect(w.scope.invoke('drive/keep-version', { fileId: many.id, versionId: first!.id, keep: true })).rejects.toThrow(/stored versions/);
    await expect(w.scope.invoke('drive/record-version', { fileId: many.id, location: { source: 'blob', blobRef: first!.blob_ref } })).rejects.toThrow();
  });

  it.each<[string, (w: World) => unknown]>([
    ['saved over in Canopy', (w) => w.upload('Scan.txt', 'newer')],
    ['replaced in the storage', (w) => { w.s3.put('Scan.txt', 'theirs'); }],
  ])('leave no text behind: one stored by itself goes once the file is %s', async (_what, replace) => {
    const w = await world(), { file, copy } = await w.confirmedCopy();
    expect(w.stored()).toBe(2);
    await replace(w);
    await w.settle(); await w.job();
    const texts = () => (w.db.prepare("SELECT COUNT(*) AS n FROM _substrat_attachments WHERE filename = 'Scan.txt.txt'").get() as { n: number }).n;
    expect(texts()).toBe(0);
    expect(await w.bytes(copy)).toBe('a scanned orangutan');
    const old = (await w.countOld())!;
    expect(old.earlier.count).toBe(1);
    expect((await w.ask('POST', '/api/source/copies/remove', old)).status).toBe(200);
    for (let i = 0; i < 3 && (await w.bytes(copy)) !== null; i++) await w.wait();
    expect((await w.sources(file.id))[0]).toBe('removed');
    expect(await w.bytes(copy)).toBeNull();
  });

  it('takes a text stored by itself along when an earlier version is released', async () => {
    const w = await world(), { file, copy } = await w.confirmedCopy();
    // Another version is shown, and nothing was said about this one's text.
    const other = (await w.versions((await w.upload('Other.txt', 'o')).id))[0]!.id;
    w.db.prepare('UPDATE drive_files SET current_version_id = ? WHERE id = ?').run(other, file.id);
    w.db.prepare("UPDATE drive_source_writes SET value = json_set(value, '$.agreed', ?) WHERE key = ?").run(w.conn, `copy:of:${copy}`);
    expect(await w.release(copy)).toEqual({ released: true });
    const { remove } = await w.scope.invoke<CopiesNext>('drive/copies-next', {});
    expect(remove).toHaveLength(2);
    expect(remove).toContain(copy);
  });

  it('keep a version a person keeps, also when they say so after agreeing', async () => {
    const { w, many } = await before(), [first] = await w.versions(many.id);
    await w.ask('POST', '/api/source/copies/remove', expected);
    await w.scope.invoke('drive/keep-version', { fileId: many.id, versionId: first!.id, keep: true });
    await w.wait(); await w.wait();
    expect(await w.sources(many.id)).toEqual(['blob', 'removed', 'external']);
    expect(await w.bytes(first!.blob_ref)).toBe('first');
  });

  it('go all together or not at all where a restored version shares its bytes', async () => {
    const { w, many } = await before(), [first] = await w.versions(many.id);
    w.clock.now += MINUTE;
    await w.scope.invoke('drive/restore-version', { fileId: many.id, versionId: first!.id });
    await w.settle(); await w.wait();
    // Old content, though it is shown again: nobody has agreed to it.
    expect(await w.bytes(first!.blob_ref)).toBe('first');
    expect(await w.sources(many.id)).toEqual(['blob', 'blob', 'blob', 'blob']);
    await w.ask('POST', '/api/source/copies/remove', await w.countOld());
    await w.wait(); await w.wait();
    expect(await w.sources(many.id)).toEqual(['removed', 'removed', 'removed', 'external']);
    expect(w.s3.text('Many.txt')).toBe('first');
  });
});

describe('a folder\'s backup', () => {
  async function backedUp() {
    const w = await world({ backup: ['Docs'] });
    w.s3.put('Docs/Theirs.txt', 'their walrus');
    await w.sweep(); w.clock.now += MINUTE;
    const docs = await w.folderAt('Docs'), mine = await w.upload('Mine.txt', 'my orangutan', docs);
    await w.settle(); await w.wait();
    const theirs = (await w.listed(docs)).find((f) => f.name === 'Theirs.txt')!;
    return { w, docs, mine, theirs };
  }
  const backup = (w: World, folders: string[], remove?: OldCopies | null) => w.ask('PUT', '/api/source/backup', { backup: folders, ...(remove ? { remove } : {}) });

  it('turned off: its copies are counted, also new ones, and go once agreed; turned on: they come back', async () => {
    const { w, mine, theirs } = await backedUp();
    expect(await w.countOld()).toMatchObject({ count: 0 });
    const seen = await w.countOld([]);
    expect(seen).toEqual({ count: 2, bytes: 24, earlier: { count: 0, bytes: 0 } });
    expect((await backup(w, [], seen)).status).toBe(200);
    await w.wait(); await w.wait();
    expect([await w.sources(mine.id), await w.sources(theirs.id)]).toEqual([['external'], ['external']]);
    expect(await w.found('orangutan')).toHaveLength(1);

    expect((await backup(w, ['Docs'])).status).toBe(200);
    await w.sweep(); await w.sweep(); await w.host.runDueJobs(w.node.tenantId, w.node.scopeId);
    for (const [file, text] of [[mine, 'my orangutan'], [theirs, 'their walrus']] as const) {
      const versions = await w.versions(file.id);
      expect(versions).toMatchObject([{ source: 'blob', external_key: null }]);
      expect(await w.bytes(versions[0]!.blob_ref)).toBe(text);
    }
    await w.wait(); await w.wait();
    expect([await w.sources(mine.id), await w.sources(theirs.id)]).toEqual([['blob'], ['blob']]);
    expect(await w.found('orangutan')).toHaveLength(1);
    expect(await w.found('walrus')).toHaveLength(1);
  });

  it.each(['file', 'folder'] as const)('moved out of, as a %s: the copy it kept is an old one, and stays until agreed to', async (kind) => {
    const w = await world({ backup: ['Docs'] });
    w.s3.put('Docs/Sub/', ''); w.s3.put('Out/', '');
    await w.sweep(); w.clock.now += MINUTE;
    const sub = await w.folderAt('Docs/Sub'), out = await w.folderAt('Out'), file = await w.upload('Kept.txt', 'kept', sub);
    await w.settle(); await w.wait();
    if (kind === 'file') await w.scope.invoke('drive/move-file', { fileId: file.id, folderId: out });
    else await w.scope.invoke('drive/move-folder', { folderId: sub, parentId: out });
    await w.deliver(); await w.wait(); await w.wait();
    expect(w.s3.text(kind === 'file' ? 'Out/Kept.txt' : 'Out/Sub/Kept.txt')).toBe('kept');
    expect(await w.sources(file.id)).toEqual(['blob']);
    const old = await w.countOld();
    expect(old).toEqual({ count: 1, bytes: 4, earlier: { count: 0, bytes: 0 } });
    expect((await w.ask('POST', '/api/source/copies/remove', old)).status).toBe(200);
    await w.wait();
    expect(await w.sources(file.id)).toEqual(['external']);
  });

  it('turned off without agreeing: every copy stays, and is counted as an old one', async () => {
    const { w, mine, theirs } = await backedUp();
    await backup(w, []);
    await w.wait(); await w.wait();
    expect([await w.sources(mine.id), await w.sources(theirs.id)]).toEqual([['blob'], ['blob']]);
    expect(await w.countOld()).toMatchObject({ count: 2 });
  });

  it('turned off with a count that changed: the folder stops, the copies stay', async () => {
    const { w, mine } = await backedUp();
    expect((await backup(w, [], { count: 1, bytes: 1, earlier: { count: 0, bytes: 0 } })).status).toBe(200);
    await w.wait(); await w.wait();
    expect(await w.sources(mine.id)).toEqual(['blob']);
  });

  it('dropped by connecting again: nothing it holds goes by itself', async () => {
    const { w, docs } = await backedUp();
    // Newer than anything else, and never asked about yet.
    const file = await w.upload('Newest.txt', 'newest', docs);
    await w.settle();
    w.clock.now += MINUTE;
    const again = await w.ask('PUT', '/api/source', { provider: PROVIDER, bucket: BUCKET, accessKeyId: ACCESS, secretAccessKey: SECRET, endpoint: ENDPOINT, folder: '', backup: [] });
    expect(again.status).toBe(200);
    await w.wait(); await w.wait();
    expect(await w.sources(file.id)).toEqual(['blob']);
    expect(await w.countOld()).toMatchObject({ count: 3 });
  });

  it('turned on again before its copies went: they stay, agreed or not', async () => {
    const { w, mine } = await backedUp();
    await backup(w, [], await w.countOld([]));
    await backup(w, ['Docs']);
    await w.wait(); await w.wait();
    expect(await w.sources(mine.id)).toEqual(['blob']);
    expect(await w.bytes((await w.versions(mine.id))[0]!.blob_ref)).toBe('my orangutan');
  });
});

describe('after its copy went', () => {
  async function gone(setup?: (w: World) => void) {
    const w = await world();
    setup?.(w);
    const { file, copy } = await w.confirmedCopy();
    await w.job();
    expect(await w.bytes(copy)).toBeNull();
    w.clock.now += MINUTE;
    return { w, file, copy };
  }

  it.each<[string, ((w: World) => void) | undefined, ((w: World) => void) | undefined]>([
    ['by its ETag', undefined, undefined],
    ['by its hash, on a server with no ETag that forgot the write', (w) => { w.s3.etags = false; w.s3.ifMatch = false; }, (w) => w.s3.restart()],
  ])('a save still knows the storage\'s file as this one\'s, %s', async (_how, setup, after) => {
    const { w, file } = await gone(setup);
    after?.(w);
    expect((await w.upload('Scan.txt', 'a newer walrus')).id).toBe(file.id);
    await w.settle();
    expect(w.s3.text('Scan.txt')).toBe('a newer walrus');
    expect(await w.sources(file.id)).toEqual(['removed', 'blob']);
    await w.wait();
    expect(await w.sources(file.id)).toEqual(['removed', 'external']);
    expect(await w.found('orangutan')).toEqual([]);
    expect(await w.found('walrus')).toHaveLength(1);
    // The earlier one's text went with it: only the newest one's is left.
    await w.wait();
    expect(w.stored()).toBe(1);
  });

  it('a save never goes over content changed in the storage since', async () => {
    const { w, file } = await gone((x) => { x.s3.etags = false; x.s3.ifMatch = false; });
    w.s3.put('Scan.txt', 'theirs, now');
    await w.upload('Scan.txt', 'mine');
    await w.settle(); await w.wait();
    expect(w.s3.text('Scan.txt')).toBe('theirs, now');
    const mine = (await w.versions(file.id)).at(-1)!;
    expect(mine.source).toBe('blob');
    expect(await w.bytes(mine.blob_ref)).toBe('mine');
  });

  it('a change in the storage is listed as before, and the old content is said to be gone', async () => {
    const { w, file } = await gone();
    w.s3.put('Scan.txt', 'theirs, now');
    await w.sweep();
    expect(await w.sources(file.id)).toEqual(['removed']);
    expect(await w.listed()).toMatchObject([{ id: file.id, current_version_id: null }]);
    expect(await w.found('orangutan')).toEqual([]);
  });

  it.each([[[] as string[]], [['']]])('a file too large to copy that replaces it there is not shown as the old one, and a small one is read again (backup: %j)', async (backup) => {
    const { w, file } = await gone();
    w.s3.put('Scan.txt', new Uint8Array(FILE_SOURCE_MAX_FILE_BYTES + 1));
    await w.sweep();
    expect(await w.versions(file.id)).toMatchObject([{ source: 'removed', external_key: null, etag: null }]);
    expect(await w.listed()).toMatchObject([{ id: file.id, current_version_id: null }]);
    expect(await w.found('orangutan')).toEqual([]);
    expect(await w.scope.invoke('drive/file-details', { fileId: file.id })).toMatchObject({ atSource: true });
    expect((await w.ask('PUT', '/api/source/backup', { backup })).status).toBe(200);
    w.s3.put('Scan.txt', 'small again');
    await w.sweep(); await w.sweep();
    expect(await w.sources(file.id)).toEqual(backup.length ? ['removed', 'blob'] : ['removed']);
    if (backup.length) expect(await w.bytes((await w.versions(file.id))[1]!.blob_ref)).toBe('small again');
  });

  it('a file deleted in the storage is trashed here', async () => {
    const { w, file } = await gone();
    w.s3.objects.delete('Scan.txt');
    await w.sweep();
    expect(await w.listed()).toEqual([]);
    expect(w.db.prepare('SELECT source FROM drive_file_versions WHERE file_id = ?').all(file.id)).toMatchObject([{ source: 'removed' }]);
  });

  it('a delete from Canopy says nothing is kept, and the trash holds nothing of it', async () => {
    const { w, file } = await gone();
    await w.upload('Kept.txt', 'kept'); await w.settle();
    expect(await w.scope.invoke('drive/folder-contents', { folderId: ROOT_FOLDER_ID })).toMatchObject({ files: 2, copies: 1 });
    for (const { id } of await w.listed()) await w.scope.invoke('drive/trash-file', { fileId: id, confirm: DELETE_CONFIRMED });
    await w.deliver();
    expect([...w.s3.objects.keys()]).toEqual([]);
    expect(await w.listed()).toEqual([]);
    const { entries } = await w.scope.invoke<{ entries: { id: string; name: string }[] }>('drive/list-trash', {});
    expect(entries.map((f) => f.name)).toEqual([expect.stringMatching(/^Kept/)]);
    expect(w.db.prepare('SELECT source FROM drive_file_versions WHERE file_id = ?').all(file.id)).toMatchObject([{ source: 'removed' }]);
  });

  it('a rename keeps it as it is, and a move into a backup folder brings its copy back', async () => {
    const w = await world({ backup: ['Docs'] });
    w.s3.put('Docs/', '');
    const { file, version } = await w.confirmedCopy();
    await w.wait();
    await w.scope.invoke('drive/rename-file', { fileId: file.id, name: 'Other.txt' });
    await w.deliver(); await w.sweep(); await w.sweep();
    expect(w.s3.text('Other.txt')).toBe('a scanned orangutan');
    expect(await w.versions(file.id)).toMatchObject([{ id: version.id, source: 'external' }]);
    expect(await w.found('orangutan')).toMatchObject([{ id: file.id }]);
    await w.scope.invoke('drive/move-file', { fileId: file.id, folderId: await w.folderAt('Docs') });
    await w.deliver(); await w.sweep(); await w.sweep();
    const [back] = await w.versions(file.id);
    expect(back).toMatchObject({ id: version.id, source: 'blob' });
    expect(await w.bytes(back!.blob_ref)).toBe('a scanned orangutan');
  });

  it('the sync lands nothing again', async () => {
    const { w, file } = await gone();
    const version = (await w.versions(file.id))[0]!;
    w.state.delete('s3:pass');
    for (let i = 0; i < 4; i++) await w.sweep();
    expect(await w.versions(file.id)).toEqual([version]);
    expect(w.s3.calls.filter((c) => c.method === 'GET' && c.key === 'Scan.txt')).toHaveLength(1);
  });
});
