/// <reference types="node" />
/**
 * Every way a file is written in a space, against every kind of space: an ordinary one, and ones
 * connected to a3doc, Qonto and an S3 bucket. The drive is the real module on a real scope, the
 * writers are the app's own, and the S3 space has the connector exactly as `connectors.ts` wires
 * it. Only the bucket and the platform's relay are fake.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { connectionId, domainEvent, errorCodeOf, instant, moduleId, platformActorId, principalId, scopeId, tenantId, type DomainEvent, type PrincipalId, type ScopeId } from '@substrat-run/contracts';
import { isConnectorRefusal, PermissionDenied, ulid, type ScopedConnectionContext } from '@substrat-run/kernel';
import type { ModelHost } from '@substrat-run/vertical-host/model';
import { DRIVE_PERM, driveManifest, driveModule, ROOT_FOLDER_ID } from '@canopy/scope-drive';
import { ROLES } from '@canopy/scope-drive/provision';
import { legacyFlowDefinition, legacyToGraph, type FlowDelivery } from '@canopy/scope-drive/spec/model';
import { ACCESS, BUCKET, ENDPOINT, FakeS3, SECRET } from '../../../packages/connectors/s3/test/fake-s3';
import { AUTOMATION_JOB, automationJob, DISPATCH_INSTANCE, FLOW_RUN_JOB, flowRunJob, type AutomationDeps } from '../src/automation';
import { connectors } from '../src/connectors';
import * as directory from '../src/flow-directory';
import type { DirectorySql } from '../src/space-creation';
import { mountTextContent, type TextContentRecord } from '../src/text-content';
import { mountUploadLinks, uploadPreflight, uploadResult, uploadToFolder, type UploadTarget } from '../src/upload';
import { mountWebdav } from '../src/webdav';

vi.setConfig({ testTimeout: 30_000 });
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const DRIVE = moduleId.parse('@canopy/scope-drive');
const enc = (text: string) => new TextEncoder().encode(text);
const KINDS = ['ordinary', 'a3doc', 'qonto', 's3'] as const;
type Kind = (typeof KINDS)[number];
const PROVIDERS = { a3doc: 'canopy.a3doc', qonto: 'canopy.qonto', s3: 'canopy.s3' } as const;

interface Send { state: string; error: string | null; attempts: number; provider?: string }
interface Listed { id: string; name: string; current_version_id: string | null }

/** One install: a `desk` whose flows copy into the space under test, and that space. */
async function world(kind: Kind, options: { folder?: string; backup?: string[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'source-writes-')); dirs.push(dir);
  const clock = { now: Date.parse('2026-12-19T10:00:00.000Z') };
  const host = new SqliteScopeHost({ dir, clock: () => instant.parse(new Date(clock.now).toISOString()) });
  host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid());
  const [desk, s] = [scopeId.parse(ulid()), scopeId.parse(ulid())] as [ScopeId, ScopeId];
  const people = { [desk]: principalId.parse(ulid()), [s]: principalId.parse(ulid()) } as Record<string, PrincipalId>;
  const landing = principalId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'writes', name: 'Writes' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionBlobStore(staff, { tenantId: t, vertical: 'drive', binding: 'BLOBS' });
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  for (const id of [desk, s]) {
    await host.provisionScope(staff, { tenantId: t, scopeId: id, vertical: 'drive' });
    await host.admin.activateScope(staff, t, id);
    await host.admin.assignRole(staff, { principalId: people[id]!, roleKey: 'owner', node: { tenantId: t, scopeId: id } });
  }
  for (const permission of [DRIVE_PERM.landSource, DRIVE_PERM.write]) await host.admin.grant(staff, { principalId: landing, permission, node: { tenantId: t, scopeId: s }, grantedBy: landing });
  const me = people[s]!;
  const scope = await host.getScope(me, t, s), asConnection = await host.getScope(landing, t, s);
  const mine = await host.attachments(me, t, s), theirs = await host.attachments(landing, t, s);
  /** Runs once, between a writer storing its bytes and recording the version. */
  const between: { stored?: () => Promise<unknown>; ensuring?: () => Promise<unknown>; marking?: (fileId: string) => Promise<unknown> } = {};
  const stored = async <T>(value: T) => { const run = between.stored; delete between.stored; await run?.(); return value; };
  const store = async (fileId: string, name: string, mime: string, body: Uint8Array) =>
    stored((await mine.upload({ entity: { entityType: 'file', entityId: fileId }, filename: name, contentType: mime, visibility: 'internal', body })).id);

  // ── the bucket, and the platform's side of it ──
  const s3 = new FakeS3(), conn = connectionId.parse(ulid()), state = new Map<string, unknown>();
  let delivering: string | null = null;
  const def = connectors.definition('canopy.s3')!;
  const ctx = {
    connection: { id: conn, tenantId: t, provider: 'canopy.s3', vertical: 'drive', externalAccountRef: BUCKET, expiresAt: null },
    secret: { bucket: BUCKET, accessKeyId: ACCESS, secretAccessKey: SECRET, region: 'auto', endpoint: ENDPOINT },
    fetch: s3.fetch,
    state: {
      get: async (key: string) => structuredClone(state.get(key)),
      put: async (key: string, value: unknown) => { if (value === null) state.delete(key); else state.set(key, structuredClone(value)); },
      list: async (prefix = '') => [...state].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
    },
    scope: { tenantId: t, scopeId: s, operation: 'drive/land-source-change', options: {} as Record<string, unknown> },
    land: (input: unknown) => asConnection.invoke('drive/land-source-change', input),
    invoke: (operation: string, input?: unknown) => asConnection.invoke(operation, input),
    attachments: {
      upload: async (input: { entity: never; filename: string; contentType: string; body: Uint8Array | { stream: ReadableStream } }) => theirs.upload({
        ...input, visibility: 'internal', body: input.body instanceof Uint8Array ? input.body : new Uint8Array(await new Response(input.body.stream).arrayBuffer()) }),
      // As the platform admits it: a delivery reads the attachments of the file its event names, and no
      // others. The connection itself holds no grant to read.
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
  const requests = async () => (await host.admin.queryScope(staff, t, s, { sql: "SELECT id, entity_id, payload FROM _substrat_outbox WHERE type = 's3.files-requested' ORDER BY id" })).rows
    .map(([id, entityId, payload]) => domainEvent.parse({ id, type: 's3.files-requested', schemaVersion: 1, occurredAt: new Date(clock.now).toISOString(), tenantId: t, scopeId: s, actor: me, entity: { entityType: 'file', entityId }, piiClass: 'none', payload: JSON.parse(String(payload)) }));
  /** The connector's notes as they were before it wrote down whose file an object is. */
  const forgetOwners = () => { for (const entry of state.values()) delete (entry as { file?: string }).file; };
  const settled = new Set<string>();
  const dispatch = async (event: DomainEvent) => {
    delivering = event.entity!.entityId;
    try { await call(async () => def.dispatch!(ctx, event)); } finally { delivering = null; }
  };
  /** Deliver what is out, as the relay does: a refusal is final, anything else stays out for the next round. */
  const deliver = async () => {
    for (const event of await requests()) {
      if (settled.has(event.id)) continue;
      await dispatch(event).then(() => settled.add(event.id), (error: unknown) => { if (isConnectorRefusal(error)) settled.add(event.id); });
    }
  };
  const connect = async (folder = options.folder ?? '') => {
    if (kind === 'ordinary') return;
    if (kind === 's3') ctx.scope.options = await def.bind!(ctx, { folder, ...(options.backup ? { backup: options.backup } : {}) });
    await scope.invoke('drive/record-source', { provider: PROVIDERS[kind], connectionId: conn, account: 'ACME', folder, canUpload: kind !== 'qonto' });
  };

  // ── the writers ──
  const target: UploadTarget = { scope, store, afterWrite: async () => {} };
  const upload = (name: string, text: string, folderId = ROOT_FOLDER_ID, existing: 'version' | 'refuse' | 'keep' = 'version', alsoIn?: string[]) =>
    uploadToFolder(target, { folderId, name, mime: 'text/plain', body: async () => enc(text), existing, ...(alsoIn ? { alsoIn } : {}) });
  const app = new Hono();
  app.onError((e, c) => c.text(e.message, e instanceof HTTPException ? e.status : errorCodeOf(e) === 'conflict' ? 409 : errorCodeOf(e) === 'forbidden' ? 403 : 500));
  mountTextContent(app, async () => ({
    getFile: (fileId) => scope.invoke<TextContentRecord>('drive/get-file', { fileId }), upload: store,
    record: (fileId, blobRef, expectedCurrentVersion) => scope.invoke('drive/record-version', { fileId, expectedCurrentVersion, location: { source: 'blob', blobRef } }),
    afterWrite: async () => {},
  }));
  mountWebdav(app, async () => [{ slug: 'space', name: 'Space', scope: {
    invoke: async (operation, input) => { if (operation === 'drive/ensure-file') { const run = between.ensuring; delete between.ensuring; await run?.(); } return scope.invoke(operation, input); }, upload: store, open: async (ref) => mine.open(ref), afterWrite: async () => {},
  } }]);
  const save = (file: Listed, text: string) => app.request(`/api/files/${file.id}/content?expectedVersion=${file.current_version_id}`, { method: 'PUT', body: text });
  const dav = (path: string, method: string, body?: string, headers: Record<string, string> = {}) =>
    app.request(`https://canopy.test/dav/Space/${path.split('/').map(encodeURIComponent).join('/')}`, { method, body, headers: { authorization: `Basic ${btoa('me:pw')}`, ...headers } });

  const db = new DatabaseSync(':memory:');
  const sql: DirectorySql = { exec: (query, ...values) => { const stmt = db.prepare(query); return stmt.columns().length ? stmt.all(...values) as Record<string, unknown>[] : (stmt.run(...values), []); } };
  const slugs: Record<string, ScopeId> = { desk, space: s };
  const deps: AutomationDeps = {
    directory: () => ({
      flowsWatching: async (at) => directory.flowsWatching(sql, at), recordOutcome: async (id, outcome) => directory.recordOutcome(sql, id, outcome),
      lastRun: async (id, at) => directory.lastRun(sql, id, at), markRan: async (id, at, when) => directory.markRan(sql, id, at, when),
      importFlow: async (input) => directory.importFlow(sql, input), slugOf: async (at) => Object.keys(slugs).find((slug) => slugs[slug] === at) ?? null,
    }),
    ownerScope: (n) => host.getScope(people[n.scopeId]!, t, scopeId.parse(n.scopeId)),
    ownerPrincipal: async (n) => people[n.scopeId] ?? null, principalIn: async (n) => people[n.scopeId] ?? null,
    scopeAs: async (n, p) => {
      const as = await host.getScope(principalId.parse(p), t, scopeId.parse(n.scopeId)), invoke = as.invoke.bind(as);
      return Object.assign(Object.create(as) as typeof as, { invoke: async (operation: string, input?: unknown) => {
        if (operation === 'drive/record-file-origin') { const run = between.marking; delete between.marking; await run?.((input as { fileId: string }).fileId); }
        return invoke(operation, input);
      } });
    },
    bytesAs: async (n, p) => {
      const a = await host.attachments(principalId.parse(p), t, scopeId.parse(n.scopeId));
      return { open: (ref) => a.open(ref), upload: async (input) => stored(await a.upload({ ...input, visibility: 'internal', body: input.body as Uint8Array })) };
    },
    spaceBySlug: async (_t, slug) => slugs[slug] ?? null, queueLabel: async () => {},
    start: async (n, job, instance, payload) => { await host.startJobRun(t, scopeId.parse(n.scopeId), { moduleId: DRIVE, job, instance, payload }); },
    model: () => ({ host: { run: vi.fn(), status: vi.fn() } as unknown as ModelHost, spec: 'cloudflare:@cf/test', attribution: {} as never }),
    now: () => clock.now,
  };
  host.registerJob(DRIVE, AUTOMATION_JOB, automationJob(deps));
  host.registerJob(DRIVE, FLOW_RUN_JOB, flowRunJob(deps));
  /** A flow's copy of a new desk file into the space: what it says it did. */
  const flowCopy = async (name: string, text: string, folderId = ROOT_FOLDER_ID, alsoIn: string[] = [], flowId: string = ulid()) => {
    const prior = directory.getFlow(sql, flowId)?.flow;
    const flow = prior ?? directory.saveFlow(sql, {
      id: flowId, name: `Copy ${name}`, enabled: true, author: 'me', authorSub: 'me', now: new Date(clock.now).toISOString(), scopes: { watch: [desk], write: [s] },
      graph: { ...legacyToGraph(legacyFlowDefinition.parse({ trigger: { on: 'arrived' }, mode: 'auto', conditions: [{ field: 'name', op: 'contains', value: name }], actions: [{ type: 'copy', space: 'space', folderId, alsoIn }] }), 'desk'), versions: 'every' },
    }, true);
    if ('error' in flow) throw new Error(flow.error);
    const there = await host.getScope(people[desk]!, t, desk), bytes = await host.attachments(people[desk]!, t, desk);
    await uploadToFolder({ scope: there, afterWrite: async () => {}, store: async (fileId, filename, contentType, body) =>
      (await bytes.upload({ entity: { entityType: 'file', entityId: fileId }, filename, contentType, visibility: 'internal', body })).id },
    { folderId: ROOT_FOLDER_ID, name, mime: 'text/plain', body: async () => enc(text), existing: 'version' });
    for (let round = 0; round < 4; round++) {
      await deps.start({ tenantId: t, scopeId: desk }, AUTOMATION_JOB, DISPATCH_INSTANCE, { tenantId: t, scopeId: desk });
      await host.runDueJobs(t, desk);
      clock.now += 60 * 60_000;
    }
    return (await there.invoke<{ deliveries: FlowDelivery[] }>('drive/flow-deliveries', { flowId: flow.id })).deliveries[0];
  };

  const list = async (folderId: string = ROOT_FOLDER_ID) => (await scope.invoke<{ entries: Listed[] }>('drive/list-folder', { folderId })).entries;
  const send = async (fileId: string) => (await scope.invoke<{ send: Send | null }>('drive/file-details', { fileId })).send;
  const versions = async (fileId: string) => Number((await host.admin.queryScope(staff, t, s, { sql: `SELECT COUNT(*) FROM drive_file_versions WHERE file_id = '${fileId}'` })).rows[0]![0]);
  const text = async (fileId: string) => {
    const { version } = await scope.invoke<{ version: { blob_ref: string } | null }>('drive/get-file', { fileId });
    return version ? new Response((await mine.open(version.blob_ref))!.body as BodyInit).text() : null;
  };
  const folderAt = async (path: string) => (await scope.invoke<{ id: string }>('drive/folder-by-path', { path })).id;
  const downloads = () => s3.calls.filter((c) => c.method === 'GET' && c.key).length;
  const puts = () => s3.calls.filter((c) => c.method === 'PUT').length;
  /** Deliver and sync, twice: the second pass must find nothing left to do. */
  const settle = async () => { await deliver(); await sweep(); await deliver(); await sweep(); };
  return { forgetOwners, scope, s3, ctx, conn, clock, connect, upload, save, dav, flowCopy, list, send, versions, text, folderAt, downloads, puts, sweep, deliver, settle, requests, dispatch, target, store, between };
}

describe('a write in an S3 space reaches the bucket', () => {
  /**
   * The file is in the bucket once, adopted: the same row, no extra version, nothing downloaded back.
   * Canopy's own copy is looked at only where it is meant to stay (`copied`: a backup folder).
   */
  async function arrived(w: Awaited<ReturnType<typeof world>>, fileId: string, key: string, content: string, versions = 1, copied = true, asked = true) {
    // Asked for by the write itself: the sweep's recovery of files never sent must not be what saves it.
    if (asked) expect(await w.send(fileId)).toMatchObject({ state: 'sending', provider: 'canopy.s3' });
    await w.settle();
    expect(w.s3.text(key)).toBe(content);
    expect(w.downloads()).toBe(0);
    expect(await w.send(fileId)).toBeNull();
    if (copied) expect(await w.text(fileId)).toBe(content);
    expect(await w.versions(fileId)).toBe(versions);
  }

  it.each([['a backup folder', ['Docs'], true], ['a folder outside the backups', ['Other'], false]] as const)('uploads, then a new version, in %s', async (_where, backup, copied) => {
    const w = await world('s3', { backup: [...backup] });
    w.s3.put('Docs/', '');
    await w.connect(); await w.sweep();
    const docs = await w.folderAt('Docs');
    const first = await w.upload('Scan.txt', 'one', docs);
    expect(first.source).toEqual({ provider: 'canopy.s3', sent: true, alsoIn: [] });
    expect(await w.send(first.file.id)).toMatchObject({ state: 'sending', provider: 'canopy.s3' });
    await arrived(w, first.file.id, 'Docs/Scan.txt', 'one', 1, copied);
    const second = await w.upload('Scan.txt', 'two', docs);
    expect(second.file.id).toBe(first.file.id);
    await arrived(w, first.file.id, 'Docs/Scan.txt', 'two', 2, copied);
    expect(await w.list(docs)).toHaveLength(1);
  });

  it('writes below the bound folder of the bucket, in a folder below the root', async () => {
    const w = await world('s3', { folder: 'family' });
    w.s3.put('family/Papers/2026/old.txt', 'old');
    await w.connect(); await w.sweep();
    const before = w.downloads();
    const year = await w.folderAt('Papers/2026');
    const { file } = await w.upload('New.txt', 'new', year);
    await w.settle();
    expect(w.s3.text('family/Papers/2026/New.txt')).toBe('new');
    expect(w.downloads()).toBe(before);
    expect((await w.list(year)).map((f) => f.name).sort()).toEqual(['New.txt', 'old.txt']);
    expect(await w.send(file.id)).toBeNull();
  });

  it('keeps one file for a name with accents and spaces, however it is typed', async () => {
    const w = await world('s3');
    await w.connect(); await w.sweep();
    const name = 'Año nuevo – café & más.txt';
    const first = await w.upload(name.normalize('NFD'), 'one');
    await arrived(w, first.file.id, name.normalize('NFC'), 'one');
    const second = await w.upload(name.normalize('NFC'), 'two');
    const third = await w.upload(name.normalize('NFD'), 'three');
    expect([second.file.id, third.file.id]).toEqual([first.file.id, first.file.id]);
    await arrived(w, first.file.id, name.normalize('NFC'), 'three', 3);
    expect([...w.s3.objects.keys()]).toEqual([name.normalize('NFC')]);
    // One the bucket already holds decomposed keeps its key: the same object is written, not a twin.
    w.s3.put('Résumé.txt'.normalize('NFD'), 'theirs');
    await w.sweep();
    const held = (await w.list()).find((f) => f.name.startsWith('R'))!;
    expect((await w.upload('Résumé.txt'.normalize('NFC'), 'mine')).file.id).toBe(held.id);
    await w.settle();
    expect(w.s3.text('Résumé.txt'.normalize('NFD'))).toBe('mine');
    expect(w.s3.objects.size).toBe(2);
  });

  it('sends an online save', async () => {
    const w = await world('s3');
    await w.connect(); await w.sweep();
    const { file } = await w.upload('Notes.md', 'one');
    await w.settle();
    expect((await w.save(file, 'two')).status).toBe(201);
    await arrived(w, file.id, 'Notes.md', 'two', 2);
  });

  it('sends what WebDAV writes, with the empty file Finder makes first', async () => {
    const w = await world('s3');
    await w.connect(); await w.sweep();
    expect((await w.dav('Finder.txt', 'PUT', '')).status).toBe(201);
    expect((await w.dav('Finder.txt', 'PUT', 'real')).status).toBe(204);
    const [file] = await w.list();
    await arrived(w, file!.id, 'Finder.txt', 'real', 2);
    // Only the newest content was written: the empty one was replaced before it left.
    expect(w.puts()).toBe(1);
  });

  it('replaces its own first object when the second save comes before the sync has seen it', async () => {
    const w = await world('s3');
    await w.connect(); await w.sweep();
    const { file } = await w.upload('Quick.txt', 'one');
    await w.deliver();
    expect(w.s3.text('Quick.txt')).toBe('one');
    await w.upload('Quick.txt', 'two');
    await arrived(w, file.id, 'Quick.txt', 'two', 2);
  });

  it('sends a flow\'s copy, and a restored version', async () => {
    const w = await world('s3');
    await w.connect(); await w.sweep();
    expect(await w.flowCopy('Invoice.txt', 'copied')).toMatchObject({ state: 'done', detail: { done: { 'action-1': { sent: true } } } });
    const [file] = await w.list();
    await arrived(w, file!.id, 'Invoice.txt', 'copied');
    const original = file!.current_version_id;
    await w.upload('Invoice.txt', 'edited');
    await w.settle();
    await w.scope.invoke('drive/restore-version', { fileId: file!.id, versionId: original });
    await arrived(w, file!.id, 'Invoice.txt', 'copied', 3);
  });

  it.each([['a backup folder', undefined], ['a folder outside the backups', ['Other']]])('uploads a name again after its object was deleted in the bucket, in %s', async (_where, backup) => {
    const w = await world('s3', { backup });
    await w.connect(); await w.sweep();
    const { file: old } = await w.upload('Scan.txt', 'one');
    await w.settle();
    w.s3.objects.delete('Scan.txt');
    await w.sweep();
    expect(await w.list()).toEqual([]);
    const { file } = await w.upload('Scan.txt', 'two');
    expect(file.id).not.toBe(old.id);
    w.s3.put('Zebra.txt', 'after');
    await w.settle();
    // The same key is the new file's now, and what sorts after it still syncs.
    expect(w.s3.text('Scan.txt')).toBe('two');
    expect(await w.send(file.id)).toBeNull();
    expect((await w.list()).map((f) => f.name).sort()).toEqual(['Scan.txt', 'Zebra.txt']);
    // And it goes on being: a newer version, and then a removal, reach this file and not the old one.
    await w.upload('Scan.txt', 'three');
    await w.settle();
    expect(w.s3.text('Scan.txt')).toBe('three');
    w.s3.objects.delete('Scan.txt');
    await w.sweep();
    expect((await w.list()).map((f) => f.name)).toEqual(['Zebra.txt']);
  });

  it('writes nothing for a delivery that comes late: old bytes never replace newer ones', async () => {
    const w = await world('s3');
    await w.connect(); await w.sweep();
    const { file } = await w.upload('Late.txt', 'one');
    const [old] = await w.requests();
    await w.upload('Late.txt', 'two');
    await w.settle();
    const puts = w.puts();
    await w.dispatch(old!);
    for (const event of await w.requests()) await w.dispatch(event);
    expect(w.puts()).toBe(puts);
    await arrived(w, file.id, 'Late.txt', 'two', 2, true, false);
  });
});

describe('a space moved to another folder of the same bucket', () => {
  /** `Report.txt` is known in folder `a`; `b` has another file by that name, which this space never saw. */
  async function moved(how: 'again' | 'after a disconnect', known: 'synced' | 'sent') {
    const w = await world('s3', { folder: 'a' });
    if (known === 'synced') w.s3.put('a/Report.txt', 'in a');
    await w.connect(); await w.sweep();
    if (known === 'sent') { await w.upload('Report.txt', 'in a'); await w.deliver(); }
    w.s3.put('b/Report.txt', 'theirs');
    if (how === 'after a disconnect') await w.scope.invoke('drive/clear-source');
    await w.connect('b');
    return { w, file: (await w.list())[0]! };
  }

  it.each([['again', 'synced'], ['again', 'sent'], ['after a disconnect', 'synced'], ['after a disconnect', 'sent']] as const)('connected %s, a save of a file %s before overwrites nothing there', async (how, known) => {
    const { w, file } = await moved(how, known);
    expect((await w.save(file, 'mine')).status).toBe(201);
    await w.deliver();
    expect(w.s3.text('b/Report.txt')).toBe('theirs');
    expect(await w.send(file.id)).toMatchObject({ state: 'failed', error: expect.stringContaining('already exists') });
    // The name is shared from here on as for any taken name: theirs is shown, and the sync goes on.
    w.s3.put('b/Zebra.txt', 'after');
    await w.settle();
    expect(await w.text(file.id)).toBe('theirs');
    expect((await w.list()).map((f) => f.name).sort()).toEqual(['Report.txt', 'Zebra.txt']);
    expect(w.s3.text('a/Report.txt')).toBe('in a');
  });

  it.each([false, true])('moved into one of its own folders (disconnected first: %s), a save before the next sync overwrites nothing', async (disconnect) => {
    const w = await world('s3');
    w.s3.put('a/Report.txt', 'known');
    await w.connect(); await w.sweep();
    const [file] = await w.list(await w.folderAt('a'));
    // Until the sync has moved it to the root, the file's path names another object below the new folder.
    w.s3.put('a/a/Report.txt', 'theirs');
    if (disconnect) await w.scope.invoke('drive/clear-source');
    await w.connect('a');
    expect((await w.save(file!, 'mine')).status).toBe(201);
    await w.deliver();
    expect(w.s3.text('a/a/Report.txt')).toBe('theirs');
    expect(w.s3.text('a/Report.txt')).toBe('known');
  });

  it.each([false, true])('moved into one of its own folders, a root file does not overwrite the file of its name there (entries from before owners were noted: %s)', async (older) => {
    const w = await world('s3');
    w.s3.put('Report.txt', 'at the root');
    w.s3.put('a/Report.txt', 'in a');
    await w.connect(); await w.sweep();
    const [root] = await w.list();
    if (older) w.forgetOwners();
    await w.connect('a');
    // The sync can't settle this by itself: the name it would move the other file to is taken.
    await w.sweep().catch(() => undefined);
    expect((await w.save(root!, 'mine')).status).toBe(201);
    await w.deliver();
    expect(w.s3.text('a/Report.txt')).toBe('in a');
    expect(w.s3.text('Report.txt')).toBe('at the root');
    expect(await w.text(root!.id)).toBe('mine');
    expect(await w.send(root!.id)).toMatchObject({ state: 'failed', error: expect.stringContaining('already exists') });
  });

  it('writes the file there when the name is free, and then replaces its own', async () => {
    const { w, file } = await moved('again', 'synced');
    w.s3.objects.delete('b/Report.txt');
    for (const text of ['one', 'two']) {
      const [now] = await w.list();
      expect((await w.save(now!, text)).status).toBe(201);
      await w.settle();
      expect(w.s3.text('b/Report.txt')).toBe(text);
      expect(await w.send(file.id)).toBeNull();
    }
    expect(w.s3.text('a/Report.txt')).toBe('in a');
  });

  it('still replaces a file it knows when the space returns to its first folder', async () => {
    const { w, file } = await moved('again', 'synced');
    await w.connect('a');
    await w.save(file, 'mine');
    await w.settle();
    expect(w.s3.text('a/Report.txt')).toBe('mine');
    expect(w.s3.text('b/Report.txt')).toBe('theirs');
  });

  it('does not deliver a send meant for the old folder, not even when the same content is asked for again', async () => {
    const w = await world('s3', { folder: 'a' });
    w.s3.put('a/Report.txt', 'in a'); w.s3.put('b/Report.txt', 'theirs');
    await w.connect(); await w.sweep();
    const [file] = await w.list();
    await w.save(file!, 'mine');
    const { file: sent } = await w.scope.invoke<{ file: Listed }>('drive/get-file', { fileId: file!.id });
    await w.save(sent, 'newer');
    await w.connect('b');
    expect(await w.send(file!.id)).toBeNull();
    await w.scope.invoke('drive/restore-version', { fileId: file!.id, versionId: sent.current_version_id });
    expect(await w.send(file!.id)).toMatchObject({ state: 'sending' });
    await w.deliver();
    expect(w.s3.text('b/Report.txt')).toBe('theirs');
    expect(await w.send(file!.id)).toMatchObject({ state: 'failed', error: expect.stringContaining('already exists') });
  });

  it('holds a delivery while the binding and the drive name different folders', async () => {
    const w = await world('s3', { folder: 'a' });
    w.s3.put('a/Report.txt', 'in a'); w.s3.put('b/Report.txt', 'theirs');
    await w.connect(); await w.sweep();
    const [file] = await w.list();
    await w.save(file!, 'mine');
    const options = w.ctx.scope.options;
    Object.assign(w.ctx.scope, { options: { ...options, folder: 'b', prefix: 'b/' } });
    await w.deliver();
    expect(w.s3.text('b/Report.txt')).toBe('theirs');
    Object.assign(w.ctx.scope, { options });
    await w.settle();
    expect(w.s3.text('a/Report.txt')).toBe('mine');
  });
});

describe('a send that fails', () => {
  it('says the file is not on the storage, and a retry sends it once', async () => {
    const w = await world('s3');
    await w.connect(); await w.sweep();
    const { file } = await w.upload('Scan.txt', 'mine');
    w.s3.deny = true;
    await w.deliver();
    const failed = await w.send(file.id);
    expect(failed).toMatchObject({ state: 'failed', attempts: 1, provider: 'canopy.s3' });
    expect(failed!.error).toBeTruthy();
    expect(failed!.error).not.toMatch(/a3doc|qonto/i);
    w.s3.deny = false;
    await w.scope.invoke('drive/retry-source-send', { fileId: file.id });
    expect(await w.send(file.id)).toMatchObject({ state: 'sending', error: null });
    await w.settle();
    expect(w.s3.text('Scan.txt')).toBe('mine');
    expect(await w.send(file.id)).toBeNull();
    expect(await w.list()).toHaveLength(1);
    expect(await w.versions(file.id)).toBe(1);
    expect(w.downloads()).toBe(0);
  });

  it('never overwrites a file the space had not seen: both are kept and the sync goes on', async () => {
    const w = await world('s3');
    await w.connect(); await w.sweep();
    w.s3.put('Report.txt', 'theirs'); w.s3.put('Zebra.txt', 'after');
    const { file } = await w.upload('Report.txt', 'mine');
    await w.deliver();
    expect(w.s3.text('Report.txt')).toBe('theirs');
    expect(await w.send(file.id)).toMatchObject({ state: 'failed', error: expect.stringContaining('already exists') });
    expect(await w.send(file.id)).not.toHaveProperty('inHistory');
    await w.scope.invoke('drive/retry-source-send', { fileId: file.id });
    await w.deliver();
    expect(w.s3.text('Report.txt')).toBe('theirs');
    await w.sweep();
    // The storage's file is shown, the person's is a version of it, and nothing after it was held up.
    expect((await w.list()).map((f) => f.name).sort()).toEqual(['Report.txt', 'Zebra.txt']);
    expect(await w.text(file.id)).toBe('theirs');
    expect(await w.send(file.id)).toMatchObject({ state: 'failed', error: expect.stringContaining('version history'), inHistory: true });
    await expect(w.scope.invoke('drive/retry-source-send', { fileId: file.id })).rejects.toThrow('version history');
    await w.scope.invoke('drive/restore-version', { fileId: file.id, versionId: file.current_version_id });
    await w.settle();
    expect(w.s3.text('Report.txt')).toBe('mine');
    expect(await w.send(file.id)).toBeNull();
  });

  it('keeps the person\'s version when the taken name is outside the backups, and a retry still overwrites nothing', async () => {
    const w = await world('s3', { backup: ['Other'] });
    await w.connect(); await w.sweep();
    w.s3.put('Report.txt', 'theirs');
    const { file } = await w.upload('Report.txt', 'mine');
    await w.settle();
    expect(await w.text(file.id)).toBe('mine');
    expect(await w.send(file.id)).toMatchObject({ state: 'failed' });
    await w.scope.invoke('drive/retry-source-send', { fileId: file.id });
    await w.settle();
    expect(w.s3.text('Report.txt')).toBe('theirs');
    expect(await w.send(file.id)).toMatchObject({ state: 'failed' });
  });

  it.each([['a backup folder', undefined], ['a folder outside the backups', ['Other']]])('keeps an unsent version when the file that had its name is deleted in the bucket, in %s', async (_where, backup) => {
    const w = await world('s3', { backup });
    await w.connect(); await w.sweep();
    w.s3.put('Report.txt', 'theirs');
    const { file } = await w.upload('Report.txt', 'mine');
    await w.settle();
    expect(await w.text(file.id)).toBe(backup ? 'mine' : 'theirs');
    w.s3.objects.delete('Report.txt');
    await w.settle(); await w.settle();
    expect((await w.list()).map((f) => [f.id, f.name])).toEqual([[file.id, 'Report.txt']]);
    expect(await w.text(file.id)).toBe('mine');
    const send = await w.send(file.id);
    expect(send).toMatchObject({ state: 'failed' });
    expect(send).not.toMatchObject({ inHistory: true });
    await w.scope.invoke('drive/retry-source-send', { fileId: file.id });
    await w.settle();
    expect(w.s3.text('Report.txt')).toBe('mine');
    expect((await w.list()).map((f) => f.id)).toEqual([file.id]);
    expect(await w.send(file.id)).toBeNull();
  });

  it('keeps a known file\'s refused newer version when its object is deleted', async () => {
    const w = await world('s3', { backup: ['Other'] });
    await w.connect(); await w.sweep();
    const { file } = await w.upload('Plan.txt', 'one');
    await w.settle();
    w.s3.put('Plan.txt', 'edited there');
    await w.upload('Plan.txt', 'two');
    await w.settle();
    w.s3.objects.delete('Plan.txt');
    await w.settle();
    expect(await w.text(file.id)).toBe('two');
    await w.scope.invoke('drive/retry-source-send', { fileId: file.id });
    await w.settle();
    expect(w.s3.text('Plan.txt')).toBe('two');
    expect((await w.list()).map((f) => f.id)).toEqual([file.id]);
  });

  it('a version kept in the history stays marked while the bucket\'s file changes, and is shown again when that goes', async () => {
    const w = await world('s3');
    await w.connect(); await w.sweep();
    w.s3.put('Report.txt', 'theirs');
    const { file } = await w.upload('Report.txt', 'mine');
    await w.settle();
    w.s3.put('Report.txt', 'theirs, edited');
    await w.settle();
    expect(await w.text(file.id)).toBe('theirs, edited');
    expect(await w.send(file.id)).toMatchObject({ state: 'failed', inHistory: true });
    w.s3.objects.delete('Report.txt');
    await w.settle();
    expect(await w.text(file.id)).toBe('mine');
  });

  it('a flow does not put its next version over the file its first copy was refused for', async () => {
    const w = await world('s3'), flow = ulid();
    await w.connect(); await w.sweep();
    w.s3.put('Report.txt', 'theirs');
    await w.flowCopy('Report.txt', 'copy one', ROOT_FOLDER_ID, [], flow);
    await w.settle();
    await w.flowCopy('Report.txt', 'copy two', ROOT_FOLDER_ID, [], flow);
    await w.settle();
    expect(w.s3.text('Report.txt')).toBe('theirs');
    expect(w.s3.text('Report (2).txt')).toBe('copy two');
  });

  it('outside the backups, a version that arrived and was then edited in the bucket is no longer shown as current', async () => {
    const w = await world('s3', { backup: ['Other'] });
    await w.connect(); await w.sweep();
    const { file } = await w.upload('Plan.txt', 'mine');
    await w.deliver();
    w.s3.put('Plan.txt', 'edited there');
    await w.sweep();
    expect((await w.list())[0]).toMatchObject({ id: file.id, current_version_id: null });
    expect(await w.send(file.id)).toBeNull();
    expect(await w.versions(file.id)).toBe(1);
  });

  it.each(['a known file', 'a new file'])('the sync goes on when %s is edited in the bucket after a send, and again while it is read', async (which) => {
    const w = await world('s3');
    await w.connect(); await w.sweep();
    if (which === 'a known file') { await w.upload('Plan.txt', 'one'); await w.settle(); }
    const { file } = await w.upload('Plan.txt', 'mine');
    await w.deliver();
    w.s3.put('Plan.txt', 'edited there');
    w.s3.put('Zebra.txt', 'comes after');
    // It changes between the listing and the read, once.
    const real = w.s3.fetch;
    let changed = false;
    Object.assign(w.ctx, { fetch: async (url: string, init?: { method?: string }) => {
      if (!changed && (init?.method ?? 'GET') === 'GET' && url.includes('/Plan.txt')) { changed = true; w.s3.put('Plan.txt', 'edited again'); }
      return real(url, init as never);
    } });
    await w.sweep();
    expect(changed).toBe(true);
    await w.sweep(); await w.settle();
    expect(await w.text(file.id)).toBe('edited again');
    expect(await w.send(file.id)).toBeNull();
    expect(await w.versions(file.id)).toBe(which === 'a known file' ? 3 : 2);
    expect((await w.list()).map((f) => f.name).sort()).toEqual(['Plan.txt', 'Zebra.txt']);
    // And it is known again, so the next save goes out.
    await w.upload('Plan.txt', 'mine again'); await w.settle();
    expect(w.s3.text('Plan.txt')).toBe('mine again');
  });

  it('a version that did arrive goes to the trash with its object, even before a sync has seen it', async () => {
    const w = await world('s3');
    await w.connect(); await w.sweep();
    await w.upload('Plan.txt', 'one');
    await w.settle();
    await w.upload('Plan.txt', 'two');
    await w.deliver();
    w.s3.objects.delete('Plan.txt');
    await w.sweep();
    expect(await w.list()).toEqual([]);
  });

  it.each(['an online save', 'another upload'])('outside the backups, %s after the refusal overwrites nothing either', async (how) => {
    const w = await world('s3', { backup: ['Other'] });
    await w.connect(); await w.sweep();
    w.s3.put('Report.txt', 'theirs');
    const { file } = await w.upload('Report.txt', 'mine');
    await w.settle();
    for (const text of ['edited', 'edited again']) {
      const [now] = await w.list();
      if (how === 'an online save') expect((await w.save(now!, text)).status).toBe(201);
      else await w.upload('Report.txt', text);
      await w.settle();
      expect(w.s3.text('Report.txt')).toBe('theirs');
      expect(await w.text(file.id)).toBe(text);
      expect(await w.send(file.id)).toMatchObject({ state: 'failed', error: expect.stringContaining('already exists') });
    }
  });

  it.each([['a backup folder', undefined], ['a folder outside the backups', ['Other']]])('a second save after a sync that came before the first delivery overwrites nothing, in %s', async (_where, backup) => {
    const w = await world('s3', { backup });
    await w.connect(); await w.sweep();
    w.s3.put('Report.txt', 'theirs');
    const { file } = await w.upload('Report.txt', 'mine');
    await w.sweep().catch((error: Error) => expect(error.message).toContain('stale source content'));
    await w.upload('Report.txt', 'mine again');
    await w.settle();
    expect(w.s3.text('Report.txt')).toBe('theirs');
    expect(await w.send(file.id)).toMatchObject({ state: 'failed' });
    if (backup) return;
    // Theirs has been shown here now, so a save after that is an ordinary new version.
    expect(await w.text(file.id)).toBe('theirs');
    await w.upload('Report.txt', 'mine, knowing theirs');
    await w.settle();
    expect(w.s3.text('Report.txt')).toBe('mine, knowing theirs');
    expect(await w.send(file.id)).toBeNull();
  });

  it.each([['a backup folder', undefined], ['a folder outside the backups', ['Other']]])('a send under another name does not make the taken one this file\'s, in %s', async (_where, backup) => {
    const w = await world('s3', { backup });
    await w.connect(); await w.sweep();
    w.s3.put('Report.txt', 'theirs');
    const { file } = await w.upload('Report.txt', 'mine');
    await w.deliver();
    await w.scope.invoke('drive/send-s3-file', { fileId: file.id, conflict: 'rename' });
    await w.deliver();
    expect(w.s3.text('Report (1).txt')).toBe('mine');
    await w.upload('Report.txt', 'edited');
    await w.deliver();
    expect(w.s3.text('Report.txt')).toBe('theirs');
    w.s3.put('Zebra.txt', 'after');
    await w.settle();
    expect(w.s3.text('Report.txt')).toBe('theirs');
    expect((await w.list()).map((f) => f.name).sort()).toEqual(['Report (1).txt', 'Report.txt', 'Zebra.txt']);
  });

  it('a rename send whose name was free is confirmed by the sync, and the next save replaces it', async () => {
    const w = await world('s3');
    await w.connect(); await w.sweep();
    const { file } = await w.upload('Free.txt', 'one');
    await w.scope.invoke('drive/send-s3-file', { fileId: file.id, conflict: 'rename' });
    await w.settle();
    expect(await w.send(file.id)).toBeNull();
    await w.upload('Free.txt', 'two');
    await w.settle();
    expect(w.s3.text('Free.txt')).toBe('two');
  });

  it('a save right after this file\'s own renamed send replaces it', async () => {
    const w = await world('s3');
    await w.connect(); await w.sweep();
    const { file } = await w.upload('Free.txt', 'one');
    await w.scope.invoke('drive/send-s3-file', { fileId: file.id, conflict: 'rename' });
    await w.deliver();
    await w.upload('Free.txt', 'two');
    await w.settle();
    expect(w.s3.text('Free.txt')).toBe('two');
    expect(await w.send(file.id)).toBeNull();
  });

  it.each([['a backup folder', undefined], ['a folder outside the backups', ['Other']]])('never overwrites an edit made in the bucket since the last sync, in %s', async (_where, backup) => {
    const w = await world('s3', { backup });
    await w.connect(); await w.sweep();
    const { file } = await w.upload('Plan.txt', 'one');
    await w.settle();
    w.s3.put('Plan.txt', 'edited there');
    const [now] = await w.list();
    if (backup) await w.upload('Plan.txt', 'mine'); else expect((await w.save(now!, 'mine')).status).toBe(201);
    const [mine] = await w.list();
    // The drive does not know better and asks to replace: only the connector can stop it.
    expect((await w.requests()).map((event) => (event.payload as { conflict: string }).conflict)).toEqual(['replace', 'replace']);
    await w.deliver();
    expect(w.s3.text('Plan.txt')).toBe('edited there');
    expect(await w.send(file.id)).toMatchObject({ state: 'failed', error: expect.stringContaining('already exists') });
    await w.settle();
    if (backup) {
      expect(await w.text(file.id)).toBe('mine');
      expect(await w.send(file.id)).toMatchObject({ state: 'failed' });
      // Gone from the bucket, the name is free, and Retry sends it.
      w.s3.objects.delete('Plan.txt');
      await w.scope.invoke('drive/retry-source-send', { fileId: file.id });
      await w.settle();
      expect(w.s3.text('Plan.txt')).toBe('mine');
    } else {
      // Both are kept: theirs is shown, and restoring mine sends it.
      expect(await w.text(file.id)).toBe('edited there');
      expect(await w.send(file.id)).toMatchObject({ inHistory: true });
      await w.scope.invoke('drive/restore-version', { fileId: file.id, versionId: mine!.current_version_id });
      await w.settle();
      expect(w.s3.text('Plan.txt')).toBe('mine');
    }
  });

  it('an object that carries another file\'s write tag is refused, not asked about for ever', async () => {
    const w = await world('s3');
    await w.connect(); await w.sweep();
    const { file } = await w.upload('A.txt', 'same size 1');
    await w.settle();
    // Someone copies the object in the bucket, metadata and all.
    const { body, meta } = w.s3.objects.get('A.txt')!;
    w.s3.put('B.txt', body, meta);
    const other = await w.upload('B.txt', 'same size 2');
    await w.deliver();
    expect(w.s3.text('B.txt')).toBe('same size 1');
    expect(await w.send(other.file.id)).toMatchObject({ state: 'failed', error: expect.stringContaining('already exists') });
    expect(await w.send(file.id)).toBeNull();
  });

  it('a file only listed here is not written over by an upload or an explicit replace', async () => {
    const w = await world('s3', { backup: ['Other'] });
    w.s3.put('Deed.txt', 'the only copy');
    await w.connect(); await w.sweep();
    const { file } = await w.upload('Deed.txt', 'mine');
    await w.deliver();
    await w.scope.invoke('drive/send-s3-file', { fileId: file.id, conflict: 'replace' });
    await w.settle();
    expect(w.s3.text('Deed.txt')).toBe('the only copy');
    expect(await w.send(file.id)).toMatchObject({ state: 'failed' });
  });

  it('an ordinary save replaces a known file again after a create-only send of it was refused', async () => {
    const w = await world('s3');
    w.s3.put('Known.txt', 'one');
    await w.connect(); await w.sweep();
    const [file] = await w.list();
    await w.scope.invoke('drive/send-s3-file', { fileId: file!.id, conflict: 'fail' });
    await w.deliver();
    expect(await w.send(file!.id)).toMatchObject({ state: 'failed' });
    await w.save(file!, 'two');
    await w.settle();
    expect(w.s3.text('Known.txt')).toBe('two');
  });

  it('knows its own earlier version when only the sync says it arrived', async () => {
    const w = await world('s3');
    await w.connect(); await w.sweep();
    const { file } = await w.upload('Quick.txt', 'one');
    // The write and the connector's note of it went through; the word back to the drive did not.
    const invoke = w.ctx.invoke;
    Object.assign(w.ctx, { invoke: async (operation: string, input?: { value?: unknown }) => (input?.value === undefined ? invoke(operation, input) : undefined) });
    await w.deliver();
    Object.assign(w.ctx, { invoke });
    await w.upload('Quick.txt', 'two');
    await w.sweep(); await w.settle();
    expect(w.s3.text('Quick.txt')).toBe('two');
    expect(await w.send(file.id)).toBeNull();
  });

  it('forgets what was on its way when the space leaves the storage', async () => {
    const w = await world('s3');
    await w.connect(); await w.sweep();
    const { file } = await w.upload('Scan.txt', 'mine');
    await w.scope.invoke('drive/clear-source');
    expect(await w.send(file.id)).toBeNull();
    await w.deliver();
    expect(w.puts()).toBe(0);
  });
});

describe('a file the space cannot take from the bucket', () => {
  type W = Awaited<ReturnType<typeof world>>;
  const notices = async (w: W) => ((await w.scope.invoke<{ refused?: { path: string; notice: string }[] }>('drive/get-source')).refused ?? []).map(({ path, notice }) => [path, notice]);
  const names = async (w: W, folderId?: string) => (await w.list(folderId)).map((f) => f.name).sort();
  /** `Docs/Report.txt` as the sync landed it, then changed here by someone whose save has not gone out, and in the bucket. */
  async function conflicting() {
    const w = await world('s3');
    w.s3.put('Docs/Report.txt', 'one');
    await w.connect(); await w.sweep();
    const docs = await w.folderAt('Docs'), [file] = await w.list(docs);
    await w.upload('Report.txt', 'mine', docs);
    w.s3.put('Docs/Report.txt', 'theirs'); w.s3.put('Docs/Zebra.txt', 'after'); w.s3.put('Other/last.txt', 'last');
    return { w, docs, file: file! };
  }

  it('is noted on its folder and skipped: the rest lands, nothing is lost, and it is read once', async () => {
    const { w, docs, file } = await conflicting();
    const before = w.downloads();
    for (let i = 0; i < 3; i++) await w.sweep();
    expect(await names(w, docs)).toEqual(['Report.txt', 'Zebra.txt']);
    expect(await names(w, await w.folderAt('Other'))).toEqual(['last.txt']);
    expect(await w.text(file.id)).toBe('mine');
    expect(await notices(w)).toEqual([['Docs', expect.stringMatching(/^1 item was not updated\. Report\.txt: Canopy has a version that did not come from the storage/)]]);
    expect(w.downloads() - before).toBe(3);
    // The save still overwrites nothing. It is refused, which lets theirs land beside it.
    await w.settle();
    expect(w.s3.text('Docs/Report.txt')).toBe('theirs');
    expect(await w.text(file.id)).toBe('theirs');
    expect(await w.send(file.id)).toMatchObject({ state: 'failed', inHistory: true });
    expect(await notices(w)).toEqual([]);
    expect(w.downloads() - before).toBe(3);
  });

  it('is noted by a check of its folder too, and the next sweep keeps the note', async () => {
    const { w, docs, file } = await conflicting();
    const check = () => w.scope.invoke('drive/request-folder-refresh', { folderId: docs, force: true });
    await check(); await w.sweep();
    expect(await notices(w)).toEqual([['Docs', expect.stringContaining('1 item was not updated. Report.txt')]]);
    await w.sweep();
    await check(); await w.sweep();
    expect(await notices(w)).toHaveLength(1);
    expect(await w.text(file.id)).toBe('mine');
    // Gone from the bucket, there is nothing left to warn about, and the unsent version stays.
    w.s3.objects.delete('Docs/Report.txt');
    await check(); await w.sweep();
    expect(await notices(w)).toEqual([]);
    expect(await names(w, docs)).toEqual(['Report.txt', 'Zebra.txt']);
    expect(await w.text(file.id)).toBe('mine');
  });

  it('is told again when the drive forgot its warnings', async () => {
    const { w } = await conflicting();
    await w.sweep();
    await w.scope.invoke('drive/clear-source'); await w.connect();
    expect(await notices(w)).toEqual([]);
    await w.sweep();
    expect(await notices(w)).toHaveLength(1);
  });

  it.each([false, true])('a space moved into its own subfolder skips only the names taken at its old top (folders too: %s)', async (folders) => {
    const w = await world('s3');
    w.s3.put('Report.txt', 'at the root'); w.s3.put('a/Report.txt', 'in a'); w.s3.put('a/Zebra.txt', 'after');
    if (folders) { w.s3.put('Docs/x.txt', 'root x'); w.s3.put('a/Docs/y.txt', 'a y'); w.s3.put('a/Docs/z.txt', 'a z'); }
    await w.connect(); await w.sweep();
    const root = (await w.list()).find((f) => f.name === 'Report.txt')!;
    await w.connect('a');
    for (let i = 0; i < 3; i++) await w.sweep();
    expect(await names(w)).toEqual(expect.arrayContaining(['Report.txt', 'Zebra.txt']));
    expect(await w.text(root.id)).toBe('at the root');
    const [[path, notice]] = await notices(w) as [[string, string]];
    expect(path).toBe('');
    expect(notice).toContain('Report.txt: another file in Canopy has this name');
    if (folders) {
      expect(notice).toMatch(/^2 items were not updated/);
      expect(notice).toContain('Docs: another folder in Canopy has this name');
    }
    // Skipped is not deleted: the file is where it was, with its content.
    const inA = await w.list(await w.folderAt('a'));
    expect(await w.text(inA.find((f) => f.name === 'Report.txt')!.id)).toBe('in a');
    if (folders) expect(await names(w, await w.folderAt('a/Docs'))).toEqual(['y.txt', 'z.txt']);
  });

  it('fails the sync when very many are refused at once: that is not about the files', async () => {
    const w = await world('s3');
    for (let i = 0; i < 51; i++) { const n = String(i).padStart(2, '0'); w.s3.put(`f${n}.txt`, 'root'); w.s3.put(`a/f${n}.txt`, 'a'); }
    await w.connect(); await w.sweep();
    await w.connect('a');
    await expect(w.sweep()).rejects.toThrow('occupied');
  });
});

describe('a storage that lists no ETag', () => {
  it.each([['a backup folder', undefined], ['a folder outside the backups', ['Other']]])('a version that arrived stays the current one, in %s', async (_where, backup) => {
    const w = await world('s3', { backup });
    w.s3.etags = false;
    await w.connect(); await w.sweep();
    const { file } = await w.upload('Plan.txt', 'one');
    await w.settle();
    expect(await w.send(file.id)).toBeNull();
    expect(await w.text(file.id)).toBe('one');
    await w.upload('Plan.txt', 'two');
    await w.settle();
    expect(await w.send(file.id)).toBeNull();
    expect(await w.text(file.id)).toBe('two');
    expect(await w.versions(file.id)).toBe(2);
    expect(w.s3.text('Plan.txt')).toBe('two');
    // Each was read back once to be sure, and `one` once more before it was written over.
    expect(w.downloads()).toBe(3);
    await w.sweep();
    expect(w.downloads()).toBe(3);
  });

  it.each([['a backup folder', undefined, 'abc'], ['a folder outside the backups', ['Other'], null]])('an edit of the same size that kept the write tag is not taken for the version sent, in %s', async (_where, backup, shown) => {
    const w = await world('s3', { backup });
    w.s3.etags = false;
    await w.connect(); await w.sweep();
    const { file } = await w.upload('Plan.txt', 'one');
    await w.deliver();
    w.s3.put('Plan.txt', 'abc', w.s3.objects.get('Plan.txt')!.meta);
    await w.sweep();
    expect(await w.text(file.id)).toBe(shown);
  });

  it('a login page in place of a file is not stored, the copy held stays, and the next good answer lands', async () => {
    const w = await world('s3');
    w.s3.etags = false;
    w.s3.put('a.txt', 'one');
    await w.connect(); await w.sweep();
    const [file] = await w.list();
    w.s3.put('a.txt', 'two, longer'); w.s3.put('new.txt', 'new');
    let login = true;
    const real = w.s3.fetch;
    Object.assign(w.ctx, { fetch: async (url: string, init?: never) => (login && url.includes('.txt') ? new Response('<title>Sign in</title>', { headers: { 'content-type': 'text/html' } }) : real(url, init)) });
    await expect(w.sweep()).rejects.toMatchObject({ name: 'NotStorageError' });
    expect(await w.text(file!.id)).toBe('one');
    expect(await w.versions(file!.id)).toBe(1);
    login = false;
    await w.sweep();
    expect(await w.text(file!.id)).toBe('two, longer');
  });

  it('a gzipped file lands, once', async () => {
    const w = await world('s3');
    w.s3.etags = false;
    w.s3.put('log.txt', 'packed'); w.s3.packed.set('log.txt', 'the unpacked, longer text');
    await w.connect(); await w.sweep(); await w.sweep();
    expect(await w.text((await w.list())[0]!.id)).toBe('the unpacked, longer text');
    expect(w.downloads()).toBe(1);
  });
});

describe('a file whose content is only on the storage', () => {
  it('is never taken for an empty one by "New", the assistant, a flow or WebDAV', async () => {
    const w = await world('s3', { backup: ['Other'] });
    w.s3.put('Deed.txt', 'the only copy');
    await w.connect(); await w.sweep();
    const [deed] = await w.list();
    expect(deed!.current_version_id).toBeNull();
    await expect(w.upload('Deed.txt', '', ROOT_FOLDER_ID, 'refuse')).rejects.toThrow('already');
    await expect(w.upload('Deed.txt', 'assistant', ROOT_FOLDER_ID, 'keep')).rejects.toThrow('already exists here');
    expect((await w.dav('Deed.txt', 'PUT', 'saved blind')).status).toBe(409);
    expect((await w.dav('Deed.txt', 'COPY', undefined, { destination: 'https://canopy.test/dav/Space/Copy.txt' })).status).toBe(501);
    for (const method of ['GET', 'HEAD']) expect((await w.dav('Deed.txt', method)).status).toBe(501);
    expect(await w.flowCopy('Deed.txt', 'from a flow')).toMatchObject({ state: 'done', detail: { done: { 'action-1': { name: 'Deed (2).txt' } } } });
    await w.settle();
    expect(w.s3.text('Deed.txt')).toBe('the only copy');
    expect(w.s3.text('Deed (2).txt')).toBe('from a flow');
  });

  it('nor is one the sync has listed and not fetched yet', async () => {
    const w = await world('s3');
    w.s3.put('Deed.txt', 'the only copy');
    await w.connect();
    w.s3.faults.push((method, key) => method === 'GET' && key === 'Deed.txt');
    await expect(w.sweep()).rejects.toThrow('connection reset');
    expect((await w.list())[0]!.current_version_id).toBeNull();
    expect((await w.dav('Deed.txt', 'PUT', 'saved blind')).status).toBe(409);
    expect(await w.flowCopy('Deed.txt', 'from a flow')).toMatchObject({ state: 'done', detail: { done: { 'action-1': { name: 'Deed (2).txt' } } } });
    await w.settle();
    expect(w.s3.text('Deed.txt')).toBe('the only copy');
  });
});

describe('a file that stops being empty while bytes for it are stored', () => {
  it('keeps what got there first: a flow takes another name, and its retry does not claim that file', async () => {
    const w = await world('ordinary');
    w.between.stored = async () => { await w.upload('Invoice.txt', 'a person'); };
    const done = await w.flowCopy('Invoice.txt', 'from a flow');
    expect(done).toMatchObject({ state: 'done', detail: { done: { 'action-1': { name: 'Invoice (2).txt' } } } });
    const files = await w.list();
    expect(await Promise.all(files.map(async (f) => [f.name, await w.text(f.id)]))).toEqual(expect.arrayContaining([['Invoice.txt', 'a person'], ['Invoice (2).txt', 'from a flow']]));
    const first = files.find((f) => f.name === 'Invoice.txt')!;
    expect((await w.scope.invoke<{ origin: unknown }>('drive/file-details', { fileId: first.id })).origin).toBeNull();
    expect(await w.versions(first.id)).toBe(1);
  });

  it('a WebDAV copy to a free name does not replace a file made there meanwhile', async () => {
    const w = await world('ordinary');
    await w.upload('From.txt', 'copied');
    w.between.ensuring = async () => { await w.upload('To.txt', 'a person'); };
    expect((await w.dav('From.txt', 'COPY', undefined, { destination: 'https://canopy.test/dav/Space/To.txt' })).status).toBe(409);
    const to = (await w.list()).find((f) => f.name === 'To.txt')!;
    expect(await w.text(to.id)).toBe('a person');
    expect(await w.versions(to.id)).toBe(1);
  });

  it('a flow leaves an empty file to the flow that marked it first', async () => {
    const w = await world('ordinary');
    w.between.marking = (fileId) => w.scope.invoke('drive/record-file-origin', { fileId, flowId: 'other-flow', sourceScope: 'elsewhere', sourceFileId: 'f', sourceVersionId: 'v' });
    expect(await w.flowCopy('Invoice.txt', 'mine')).toMatchObject({ state: 'done', detail: { done: { 'action-1': { name: 'Invoice (2).txt' } } } });
    const first = (await w.list()).find((f) => f.name === 'Invoice.txt')!;
    expect(first.current_version_id).toBeNull();
    expect(await w.scope.invoke('drive/file-details', { fileId: first.id })).toMatchObject({ origin: { flowId: 'other-flow' } });
  });

  it('refuses a WebDAV save, and an ordinary empty file still takes one', async () => {
    const w = await world('ordinary');
    w.between.stored = async () => { await w.upload('Notes.txt', 'a person'); };
    expect((await w.dav('Notes.txt', 'PUT', 'blind')).status).toBe(409);
    expect(await w.text((await w.list())[0]!.id)).toBe('a person');
    await w.scope.invoke('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name: 'Empty.txt' });
    expect((await w.dav('Empty.txt', 'GET')).status).toBe(200);
    expect((await w.dav('Empty.txt', 'PUT', 'text')).status).toBe(204);
  });

  it('leaves the source of an overwriting MOVE where it is', async () => {
    const w = await world('ordinary');
    await w.upload('From.txt', 'moving');
    await w.scope.invoke('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name: 'To.txt' });
    w.between.stored = async () => { await w.upload('To.txt', 'a person'); };
    expect((await w.dav('From.txt', 'MOVE', undefined, { destination: 'https://canopy.test/dav/Space/To.txt' })).status).toBe(409);
    expect((await w.list()).map((f) => f.name).sort()).toEqual(['From.txt', 'To.txt']);
  });
});

describe('what a writer says about the send', () => {
  it('claims none for a version written before the space was connected', async () => {
    const w = await world('s3');
    const record = w.scope.invoke.bind(w.scope);
    const scope = { invoke: async <T,>(operation: string, input?: unknown) => {
      const answer = await record<T>(operation, input);
      if (operation === 'drive/record-version') { w.clock.now += 1000; await w.connect(); }
      return answer;
    } };
    const outcome = await uploadToFolder({ ...w.target, scope }, { folderId: ROOT_FOLDER_ID, name: 'Early.txt', mime: 'text/plain', body: async () => enc('x'), existing: 'version' });
    expect(outcome.source).toBeNull();
    expect(await w.requests()).toHaveLength(0);
  });

  it.each([['the send', 'drive/send-source-file', 'canopy.a3doc'], ['the lookup', 'drive/get-source', 'unknown']])('returns the saved file when %s fails', async (_what, failing, provider) => {
    const w = await world('a3doc');
    await w.connect();
    const invoke = w.scope.invoke.bind(w.scope), afterWrite = vi.fn(async () => {});
    let failed = false;
    const scope = { invoke: async <T,>(operation: string, input?: unknown) => {
      // Once the send has failed, nothing else about the source can be read either.
      if (operation === failing || (failed && operation === 'drive/get-source')) { failed = true; throw new Error('the first reason'); }
      return invoke<T>(operation, input);
    } };
    const outcome = await uploadToFolder({ ...w.target, scope, afterWrite }, { folderId: ROOT_FOLDER_ID, name: 'Kept.txt', mime: 'text/plain', body: async () => enc('x'), existing: 'version' });
    expect(outcome).toMatchObject({ wrote: true, source: { provider, sent: false, error: expect.objectContaining({ message: 'the first reason' }) } });
    expect(afterWrite).toHaveBeenCalledOnce();
  });

  it('refuses other folders before writing, where the space files a document in one', async () => {
    const w = await world('s3');
    const box = (await w.scope.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Box' })).id;
    await w.connect();
    await expect(w.upload('Scan.txt', 'x', ROOT_FOLDER_ID, 'version', [box])).rejects.toThrow('files a document in one folder');
    expect((await w.list()).map((f) => f.name)).not.toContain('Scan.txt');
  });
});

describe('an upload link', () => {
  it('still saves the file when the space stops filing in categories after the link was spent', async () => {
    const w = await world('a3doc');
    const { id: box } = await w.scope.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Box' }).catch(async () => ({ id: await w.folderAt('Box') }));
    await w.connect();
    const app = new Hono();
    mountUploadLinks(app, async () => ({
      now: () => w.clock.now, targetFor: async () => w.target,
      peek: async () => ({ sub: 'me', scopeId: 's', folderId: ROOT_FOLDER_ID, name: 'Scan.txt', alsoIn: [box], expiresAt: w.clock.now + 1000 }),
      claim: async () => { await w.scope.invoke('drive/clear-source'); return true; },
    }));
    const res = await app.request('/api/upload-links/canopy_up_x', { method: 'PUT', body: 'scanned' });
    expect(res.status).toBe(201);
    expect((await w.list()).map((f) => f.name)).toContain('Scan.txt');
  });
});

describe('a create-only send', () => {
  it('asked for while a replacing one is out is the only one delivered, and a retry keeps to it', async () => {
    const w = await world('s3');
    await w.connect(); await w.sweep();
    const { file } = await w.upload('Scan.txt', 'one');
    await w.settle();
    await w.upload('Scan.txt', 'two');
    await w.scope.invoke('drive/send-s3-file', { fileId: file.id, conflict: 'fail' });
    await w.deliver();
    // Canopy knows this object, so a replacing send would have gone through.
    expect(w.s3.text('Scan.txt')).toBe('one');
    expect(await w.send(file.id)).toMatchObject({ state: 'failed' });
    await w.scope.invoke('drive/retry-source-send', { fileId: file.id });
    expect(((await w.requests()).at(-1)!.payload as { conflict: string }).conflict).toBe('fail');
    await w.deliver();
    expect(w.s3.text('Scan.txt')).toBe('one');
  });

  it('someone asked for stays so, though the bucket holds an earlier one, and so does its retry', async () => {
    const w = await world('s3');
    await w.connect(); await w.sweep();
    const { file } = await w.upload('Scan.txt', 'mine');
    await w.deliver();
    w.s3.put('Scan.txt', 'changed there');
    await w.scope.invoke('drive/send-s3-file', { fileId: file.id, conflict: 'fail' });
    await w.deliver();
    expect(w.s3.text('Scan.txt')).toBe('changed there');
    expect(await w.send(file.id)).toMatchObject({ state: 'failed' });
    await w.scope.invoke('drive/retry-source-send', { fileId: file.id });
    await w.deliver();
    expect(w.s3.text('Scan.txt')).toBe('changed there');
  });
});

describe('a name the connector would write differently', () => {
  it('is refused for every send, so the bytes never reach the other object', async () => {
    const w = await world('s3');
    w.s3.put(' Note.txt', 'spaced'); w.s3.put('Note.txt', 'plain');
    await w.connect(); await w.sweep();
    const spaced = (await w.list()).find((f) => f.name === ' Note.txt')!;
    expect((await w.save(spaced, 'edited')).status).toBe(409);
    await expect(w.scope.invoke('drive/send-s3-file', { fileId: spaced.id })).rejects.toThrow('starts or ends with a space');
    await w.settle();
    expect([w.s3.text(' Note.txt'), w.s3.text('Note.txt')]).toEqual(['spaced', 'plain']);
  });
});

describe('files uploaded before the drive sent them', () => {
  it('one that can\'t be sent holds up neither the others nor the sync', async () => {
    const w = await world('s3');
    // Folders only a sync can name this way: first seen in the bucket, then left with the space.
    w.s3.put('\tDocs/x.txt', 'x'); w.s3.put('\u00a0More/x.txt', 'x');
    await w.connect(); await w.sweep();
    const folders = await Promise.all(['\tDocs', '\u00a0More'].map((path) => w.folderAt(path)));
    await w.scope.invoke('drive/clear-source');
    w.clock.now += 10_000;
    for (const [i, folder] of folders.entries()) for (let n = 0; n < 6; n++) await w.upload(`Stuck ${i} ${n}.txt`, 'x', folder);
    await w.upload('Fine.txt', 'mine');
    w.clock.now -= 5_000;
    await w.connect();
    w.clock.now += 10_000;
    await w.sweep(); await w.settle();
    expect(w.s3.text('Fine.txt')).toBe('mine');
  });

  it('the next sync sends those written since the space was connected, and only those', async () => {
    const w = await world('s3');
    const { file: before } = await w.upload('From before.txt', 'ordinary');
    // What the old upload left in a connected space: a version newer than the connection, with no
    // request behind it. Written while nothing was connected, with the clock ahead of the connection.
    w.clock.now += 10_000;
    const { file: stranded } = await w.upload('Stranded.txt', 'mine');
    w.clock.now -= 5_000;
    await w.connect();
    w.clock.now += 10_000;
    expect(await w.requests()).toHaveLength(0);
    await w.sweep(); await w.settle();
    expect(w.s3.text('Stranded.txt')).toBe('mine');
    expect(await w.send(stranded.id)).toBeNull();
    expect(w.s3.text('From before.txt')).toBeUndefined();
    expect(await w.send(before.id)).toBeNull();
    // Uploaded again under its name, the older one goes too.
    expect((await w.upload('From before.txt', 'again')).file.id).toBe(before.id);
    await w.settle();
    expect(w.s3.text('From before.txt')).toBe('again');
  });
});

describe('no message names a connector the space is not connected to', () => {
  const NAMES: Record<Kind, RegExp> = { ordinary: /a3doc|qonto|\bs3\b|bucket/i, a3doc: /qonto|\bs3\b|bucket/i, qonto: /a3doc|\bs3\b|bucket/i, s3: /a3doc|qonto/i };
  it.each(KINDS)('in an %s space, through every write path', async (kind) => {
    const w = await world(kind);
    const said: string[] = [];
    const say = (value: unknown) => said.push(value instanceof Error ? value.message : JSON.stringify(value) ?? '');
    const tried = async <T>(work: Promise<T>) => { try { const value = await work; say(value); return value; } catch (error) { say(error); return undefined; } };
    const box = (await w.scope.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Box' })).id;
    const { file: early } = await w.upload('Early.txt', 'one');
    w.clock.now += 1000;
    await w.connect();
    for (const existing of ['version', 'refuse', 'keep'] as const) for (const name of ['Early.txt', `New ${existing}.txt`]) {
      const outcome = await tried(w.upload(name, 'two', box === ROOT_FOLDER_ID ? box : ROOT_FOLDER_ID, existing, existing === 'version' && kind === 'a3doc' ? [box] : undefined));
      if (outcome) {
        const { source } = uploadResult(outcome);
        expect(source?.provider).toBe(kind === 'ordinary' || !outcome.wrote ? undefined : PROVIDERS[kind]);
        if (outcome.source?.error !== undefined) say(outcome.source.error);
        expect(outcome.source?.error).toBeUndefined();
      }
    }
    await tried(w.upload('Also.txt', 'x', ROOT_FOLDER_ID, 'version', [box]));
    await tried(uploadPreflight(w.scope, { folderId: ROOT_FOLDER_ID }));
    await tried(uploadPreflight(w.scope, { folderId: ROOT_FOLDER_ID, alsoIn: [box] }));
    const current = (await w.scope.invoke<{ file: Listed }>('drive/get-file', { fileId: early.id })).file;
    for (const response of [await w.save(current, 'saved'), await w.dav('Dav.txt', 'PUT', 'new'), await w.dav('Dav.txt', 'PUT', 'again'), await w.dav('Early.txt', 'PUT', 'again'),
      await w.dav('Early.txt', 'COPY', undefined, { destination: 'https://canopy.test/dav/Space/Dav.txt' })]) say(await response.text());
    await tried(w.scope.invoke('drive/restore-version', { fileId: early.id, versionId: early.current_version_id }));
    const copied = await w.flowCopy('Flow.txt', 'copied', ROOT_FOLDER_ID, [box]);
    say(copied);
    expect(copied!.state).toBe(kind === 'qonto' ? 'failed' : 'done');
    if (kind === 's3') { w.s3.deny = true; await w.deliver(); }
    for (const file of await w.list()) {
      say(await w.send(file.id));
      for (const operation of ['drive/retry-source-send', 'drive/send-source-file', 'drive/send-s3-file']) await tried(w.scope.invoke(operation, { fileId: file.id }));
    }
    const providerIds = /canopy\.(a3doc|qonto|s3)/g;
    for (const sentence of said) {
      for (const [, named] of sentence.matchAll(providerIds)) expect(named).toBe(kind);
      expect(sentence.replace(providerIds, '')).not.toMatch(NAMES[kind]);
    }
    expect(said.length).toBeGreaterThan(15);
  });
});
