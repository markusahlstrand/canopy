/**
 * A space as the app runs it, against every kind of source: the drive is the real module on a real
 * scope, the writers are the app's own, and the S3 space has the connector exactly as
 * `connectors.ts` wires it. Only the bucket and the platform's relay are fake.
 */
import { afterEach, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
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
import { uploadToFolder, type UploadTarget } from '../src/upload';
import { mountWebdav } from '../src/webdav';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

export const DRIVE = moduleId.parse('@canopy/scope-drive');
export const enc = (text: string) => new TextEncoder().encode(text);
export const KINDS = ['ordinary', 'a3doc', 'qonto', 's3'] as const;
export type Kind = (typeof KINDS)[number];
export const PROVIDERS = { a3doc: 'canopy.a3doc', qonto: 'canopy.qonto', s3: 'canopy.s3' } as const;

export interface Send { state: string; error: string | null; attempts: number; provider?: string }
export interface Listed { id: string; name: string; current_version_id: string | null }

/** One install: a `desk` whose flows copy into the space under test, and that space. */
export async function world(kind: Kind, options: { folder?: string; backup?: string[] } = {}) {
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
  /** The renames, moves, deletes and new folders asked of the bucket. */
  const asks = async () => (await host.admin.queryScope(staff, t, s, { sql: "SELECT id, entity_id, payload FROM _substrat_outbox WHERE type = 's3.items-requested' ORDER BY id" })).rows
    .map(([id, entityId, payload]) => domainEvent.parse({ id, type: 's3.items-requested', schemaVersion: 1, occurredAt: new Date(clock.now).toISOString(), tenantId: t, scopeId: s, actor: me, entity: { entityType: 'folder', entityId }, piiClass: 'none', payload: JSON.parse(String(payload)) }));
  const count = async (sql: string) => Number((await host.admin.queryScope(staff, t, s, { sql })).rows[0]![0]);
  /** Someone else here, with a role of their own on the space or a folder of it. */
  const person = async (roleKey?: string) => {
    const id = principalId.parse(ulid());
    if (roleKey) await host.admin.assignRole(staff, { principalId: id, roleKey, node: { tenantId: t, scopeId: s } });
    const grant = (permission: typeof DRIVE_PERM.read, entityType: 'folder' | 'file', entityId: string) =>
      host.admin.grant(staff, { principalId: id, permission, node: { tenantId: t, scopeId: s }, entity: { entityType, entityId }, grantedBy: me });
    return { id, grant, scope: await host.getScope(id, t, s) };
  };
  /** The connector's notes as they were before it wrote down whose file an object is. */
  const forgetOwners = () => { for (const entry of state.values()) delete (entry as { file?: string }).file; };
  const settled = new Set<string>();
  const dispatch = async (event: DomainEvent) => {
    delivering = event.entity!.entityId;
    try { await call(async () => def.dispatch!(ctx, event)); } finally { delivering = null; }
  };
  /** Deliver what is out, as the relay does: a refusal is final, anything else stays out for the next round. */
  const deliver = async () => {
    for (const event of [...(await requests()), ...(await asks())].sort((a, b) => (a.id < b.id ? -1 : 1))) {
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
  const target: UploadTarget = { scope, store, read: async () => null, afterWrite: async () => {} };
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
    await uploadToFolder({ scope: there, read: async () => null, afterWrite: async () => {}, store: async (fileId, filename, contentType, body) =>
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
  const downloads = () => s3.calls.filter((c) => c.method === 'GET' && c.key && !c.look).length;
  const puts = () => s3.calls.filter((c) => c.method === 'PUT').length;
  /** Deliver and sync, twice: the second pass must find nothing left to do. */
  const settle = async () => { await deliver(); await sweep(); await deliver(); await sweep(); };
  /** Write to the space's own database: rows as an earlier version of the app left them. */
  const raw = (sql: string, ...values: string[]) => {
    const file = readdirSync(dir, { recursive: true, encoding: 'utf8' }).find((name) => name.includes(s) && /\.(db|sqlite)$/.test(name))!;
    const own = new DatabaseSync(join(dir, file));
    try { own.prepare(sql).run(...values); } finally { own.close(); }
  };
  /** Make a folder one only the space's owners see: nobody can through the drive yet. */
  const restrict = (folderId: string) => (host as unknown as { scopeDbFor(t: string, s: string): DatabaseSync }).scopeDbFor(t, s)
    .prepare('UPDATE drive_folders SET restricted = 1 WHERE id = ?').run(folderId);
  /** Read the space's own database, for what no operation shows. */
  const rows = <T>(sql: string, values: string[] = []) => (host as unknown as { scopeDbFor(t: string, s: string): DatabaseSync }).scopeDbFor(t, s)
    .prepare(sql).all(...values) as T[];
  return { raw, rows, restrict, forgetOwners, scope, s3, ctx, conn, clock, connect, upload, save, dav, flowCopy, list, send, versions, text, folderAt, downloads, puts, sweep, deliver, settle, requests, asks, count, person, dispatch, target, store, between };
}

