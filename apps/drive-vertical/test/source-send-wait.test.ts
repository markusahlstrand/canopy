/**
 * Uploads to a3doc while the space is signed out, end to end on a real scope: the drive asks, the
 * real connector answers, and a person signs in through the space's own route. Only a3doc and the
 * platform's relay are fake; the relay redelivers a request that failed, as the platform does.
 * a3doc has no delete, so every test counts the documents that reached it.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { connectionId, connectorCallRequest, domainEvent, instant, platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid, type ScopedConnectionContext } from '@substrat-run/kernel';
import { a3docConnectorDefinition, a3docFolderChecks, A3DOC_MFA_REDIRECTS, A3DOC_VERTICAL_PROVIDER } from '@canopy/connector-a3docs';
import { problemResponse } from '@substrat-run/vertical-host';
import { DRIVE_PERM, driveManifest, driveModule, FOLDER_NOTICE_REVISION_KEY, ROOT_FOLDER_ID } from '@canopy/scope-drive';
import { ROLES } from '@canopy/scope-drive/provision';
import { ADDRESS, COMPANY, CUSTOMER, FakeA3doc, PASSWORD, USER } from '../../../packages/connectors/a3docs/test/fake-a3doc';
import { FOLDER_CHECKED_OPERATION, withFolderChecks } from '../src/folder-checks';
import { mountSource } from '../src/source-routes';

// Some of these repeat a request as often as the platform does, a hundred times.
vi.setConfig({ testTimeout: 30_000 });
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** How often the hosted platform tries a request that fails before it gives up (`MAX_PLATFORM_REQUEST_ATTEMPTS`). */
const TRIES = 100;

interface Send { state: string; error: string | null; attempts: number }

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'source-send-')); dirs.push(dir);
  const clock = { now: Date.parse('2026-12-16T10:00:00.000Z') };
  const host = new SqliteScopeHost({ dir, clock: () => instant.parse(new Date(clock.now).toISOString()) }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  const [owner, other, connection] = [ulid(), ulid(), ulid()].map((id) => principalId.parse(id)) as [ReturnType<typeof principalId.parse>, ReturnType<typeof principalId.parse>, ReturnType<typeof principalId.parse>];
  await host.admin.createTenant(staff, { id: t, slug: 'a3docs', name: 'a3docs' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  await host.provisionBlobStore(staff, { tenantId: t, vertical: 'drive', binding: 'BLOBS' });
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  for (const p of [owner, other, connection]) await host.admin.assignRole(staff, { principalId: p, roleKey: 'owner', node: { tenantId: t, scopeId: s } });
  await host.admin.grant(staff, { principalId: connection, permission: DRIVE_PERM.landSource, node: { tenantId: t, scopeId: s }, grantedBy: connection });
  const human = await host.getScope(owner, t, s), second = await host.getScope(other, t, s), asConnection = await host.getScope(connection, t, s);
  const bytes = await host.attachments(connection, t, s), personal = await host.attachments(owner, t, s);

  const a3 = new FakeA3doc();
  const conn = connectionId.parse(ulid());
  const state = new Map<string, unknown>();
  const stateOf = (held: Map<string, unknown>): ScopedConnectionContext['state'] => ({
    get: async (key) => structuredClone(held.get(key)),
    put: async (key, value) => { if (value === null) held.delete(key); else held.set(key, structuredClone(value)); },
    list: async (prefix = '') => [...held].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
  });
  const config = { addressProvider: ADDRESS, journalOperation: 'drive/source-write-journal', now: () => new Date(clock.now),
    showRefused: { operation: FOLDER_CHECKED_OPERATION, rootFolderId: ROOT_FOLDER_ID, revisionKey: FOLDER_NOTICE_REVISION_KEY } };
  const def = withFolderChecks(a3docConnectorDefinition(config), a3docFolderChecks(config)); // as `connectors.ts` wires it
  let loseFolderCheck = false;
  const loseNextFolderCheck = () => { loseFolderCheck = true; };
  const platform: { busy: boolean; loseWaitingOutcome: boolean; afterBind?: () => Promise<void> } = { busy: false, loseWaitingOutcome: false };
  const ctx: ScopedConnectionContext = {
    connection: { id: conn, tenantId: t, provider: A3DOC_VERTICAL_PROVIDER, vertical: 'drive', externalAccountRef: COMPANY, expiresAt: null },
    secret: {}, fetch: a3.fetch,
    state: stateOf(state),
    scope: { tenantId: t, scopeId: s, operation: 'drive/land-source-change', options: {} },
    land: async <O>(input: unknown) => asConnection.invoke<O>('drive/land-source-change', input),
    invoke: async <O>(operation: string, input?: unknown) => {
      if (operation === FOLDER_CHECKED_OPERATION && loseFolderCheck) {
        loseFolderCheck = false;
        throw new Error('the folder check answer did not reach the drive');
      }
      const { key, value } = (input ?? {}) as { key?: string; value?: { waiting?: boolean } };
      if (operation === 'drive/source-write-journal' && key?.startsWith('a3doc:failed:') && value?.waiting && platform.loseWaitingOutcome) {
        platform.loseWaitingOutcome = false;
        throw new Error('the send outcome did not reach the drive');
      }
      return asConnection.invoke<O>(operation, input);
    },
    attachments: {
      upload: async (input) => bytes.upload({ ...input, body: input.body instanceof Uint8Array ? input.body : new Uint8Array(await new Response(input.body.stream as ReadableStream).arrayBuffer()) }),
      open: async (id) => {
        const opened = await bytes.open(id);
        return opened ? { record: opened.record, contentType: opened.contentType, body: opened.body } : null;
      },
    },
  } as ScopedConnectionContext;
  /** One platform call: its state writes stay only if it succeeds. */
  const call = async <T>(fn: () => Promise<T>) => {
    const before = structuredClone(state);
    try { return await fn(); } catch (e) { state.clear(); for (const [k, v] of before) state.set(k, v); throw e; }
  };
  let forget = false;
  /** The next sweep fails after all of its work: what it landed stays, what it meant to remember is lost. */
  const forgetNextSweep = () => { forget = true; };
  /** The platform's 15-minute call, which reads a3doc only when something is due. */
  const poll = () => call(async () => {
    const result = await def.sweep!(ctx);
    if (forget) { forget = false; throw new Error('the call died'); }
    return result;
  });
  /** A call that reads: asked for first, as Sync now asks, so a test of what a sync does needs no day to pass. */
  const sweep = async () => { await human.invoke('drive/source-access', { read: true }); return poll(); };

  const requests = async () => (await host.admin.queryScope(staff, t, s, { sql: "SELECT id, entity_type, entity_id, payload FROM _substrat_outbox WHERE type = 'a3doc.files-requested' ORDER BY id" })).rows
    .map(([id, entityType, entityId, payload]) => domainEvent.parse({ id, type: 'a3doc.files-requested', schemaVersion: 1, occurredAt: new Date(clock.now).toISOString(), tenantId: t, scopeId: s, actor: owner, entity: { entityType, entityId }, piiClass: 'none', payload: JSON.parse(String(payload)) }));
  const settled = new Set<string>(), tries = new Map<string, number>();
  const deliveryOf = (eventId: string) => ({ tries: tries.get(eventId) ?? 0, settled: settled.has(eventId) });
  const dispatch = (event: Awaited<ReturnType<typeof requests>>[number]) => call(() => def.dispatch!(ctx, event));
  /** Deliver what is out, as the platform does: a request that fails is tried again, {@link TRIES} times in all, then given up. */
  const deliver = async (rounds = 1) => {
    for (let i = 0; i < rounds; i++) {
      for (const event of await requests()) {
        if (settled.has(event.id)) continue;
        const n = (tries.get(event.id) ?? 0) + 1; tries.set(event.id, n);
        await dispatch(event).then(() => settled.add(event.id), () => { if (n >= TRIES) settled.add(event.id); });
      }
    }
  };

  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/bindings')) return Response.json({ bindings: [{
      connectionId: conn, provider: A3DOC_VERTICAL_PROVIDER, options: ctx.scope.options, boundAt: new Date(clock.now).toISOString(),
      status: 'active', lastSyncedAt: null, lastError: null,
    }] });
    if (path.endsWith('/sync')) return Response.json({ bindings: [] });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  /** What the platform does a moment after the drive asked: bind the stored login, or let a connection go. */
  const drain = async () => {
    for (const asked of await host.listPlatformRequests(t, s) as { id: string; kind: string; payload: { options?: Record<string, unknown> } }[]) {
      const settle = (outcome: object) => host.settlePlatformRequest(t, s, asked.id as never, outcome as never);
      if (asked.kind !== 'connection-bind') { if (asked.kind === 'connection-unbind') await settle({ status: 'done', result: {} }); continue; }
      if (platform.busy) { await settle({ status: 'failed', lastError: 'another call is writing this scope; bind again shortly' }); continue; }
      // As the platform does it: a bind is told nothing of the state kept so far, only what it writes is kept.
      const written = new Map<string, unknown>();
      try {
        ctx.scope.options = await def.bind!({ ...ctx, state: stateOf(written), land: () => Promise.reject(new Error('a bind lands nothing')) }, { ...ctx.scope.options, ...asked.payload.options });
      } catch (e) { await settle({ status: 'failed', lastError: (e as Error).message }); continue; }
      for (const [key, value] of written) if (value === null) state.delete(key); else state.set(key, value);
      // Bound for real, and not only asked for a code.
      if (!ctx.scope.options.codeUrl) await platform.afterBind?.();
      await settle({ status: 'done', result: { connectionId: conn, scopeId: s, options: ctx.scope.options, boundAt: new Date(clock.now).toISOString() } });
    }
  };
  /**
   * One step of connecting, as the settings page takes it and follows it: the login, typed into the
   * platform's form, or a3doc's code for the one under way (`attempt`). 202 asks for that code.
   */
  const routes = (scope: typeof human) => {
    const app = new Hono();
    app.onError((e, c) => problemResponse(c, e));
    mountSource(app, async () => ({ scope, relay: () => ({ controlPlaneUrl: 'https://cp.test', tenantId: t, scopeId: s, fetchImpl }) }));
    const post = (path: string, body: object) => app.request('/api/source/connects' + path, { method: 'POST', body: JSON.stringify(body) });
    return async ({ mfaAddress, attempt, folder = 'Facturas', ...typed }: Record<string, unknown>) => {
      let id = String(attempt);
      if (mfaAddress !== undefined) {
        const answered = await post(`/${id}/code`, { provider: A3DOC_VERTICAL_PROVIDER, address: mfaAddress });
        if (!answered.ok) return answered;
      } else {
        const { source } = await human.invoke<{ source: unknown }>('drive/get-source');
        const asked = await post('', { provider: A3DOC_VERTICAL_PROVIDER, folder, again: !!source });
        if (!asked.ok) return asked;
        ({ id } = await asked.json() as { id: string });
        (ctx as { secret: unknown }).secret = JSON.parse(JSON.stringify({ companyCode: COMPANY, user: USER, password: PASSWORD, customerId: CUSTOMER, ...typed }));
        await host.settlePlatformRequest(t, s, id as never, { status: 'done', result: { connectionId: conn, created: false } } as never);
        await app.request('/api/source/connects');
      }
      await drain();
      const { connects } = await (await app.request('/api/source/connects')).json() as { connects: { id: string; state: string; error: string | null; codeUrl: string | null }[] };
      const mine = connects.find((c) => c.id === id)!;
      return mine.state === 'code' ? Response.json({ mfa: { url: mine.codeUrl, attempt: id } }, { status: 202 }) : mine.state === 'done' ? Response.json({ connectionId: conn }) : Response.json({ error: mine.error }, { status: 409 });
    };
  };
  const connect = routes(human), connectAsOther = routes(second);
  const begin = async (as = connect) => {
    const res = await as({});
    expect(res.status).toBe(202);
    const { mfa } = await res.json() as { mfa: { attempt: string } };
    a3.completion = `challenge-${ulid()}`;
    return { attempt: mfa.attempt, mfaAddress: `${A3DOC_MFA_REDIRECTS.successRedirectUrl}?mfaCompletionId=${a3.completion}` };
  };
  /** The whole sign-in, as the settings page does it. */
  const signIn = async () => { const res = await connect(await begin()); expect(await res.text()).toContain('connectionId'); };
  const changeAccount = async () => {
    const newConnection = connectionId.parse(ulid()), account = 'another-test-account';
    Object.assign(ctx.connection, { id: newConnection, externalAccountRef: account });
    state.clear();
    await human.invoke('drive/record-source', { provider: A3DOC_VERTICAL_PROVIDER, connectionId: newConnection, account, folder: 'Facturas', canUpload: true,
      uploadCustomerMark: ctx.scope.options.uploadCustomerMark });
  };

  const upload = async (name: string, text = name) => {
    const file = await human.invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name });
    const a = await bytes.upload({ entity: { entityType: 'file', entityId: file.id }, filename: name, contentType: 'application/pdf', visibility: 'internal', body: new TextEncoder().encode(text) });
    await human.invoke('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: a.id } });
    await human.invoke('drive/send-source-file', { fileId: file.id });
    return file.id;
  };
  const send = async (fileId: string) => (await human.invoke<{ send: Send | null }>('drive/file-details', { fileId })).send;
  const waiting = async () => (await human.invoke<{ waiting?: number }>('drive/get-source')).waiting ?? 0;
  const count = (method: string) => a3.calls.filter((c) => c.method === method).length;
  /** Everything the scope keeps, to look for secrets in. */
  const kept = async () => JSON.stringify([
    (await host.admin.queryScope(staff, t, s, { sql: 'SELECT key, value FROM drive_source_writes' })).rows,
    (await host.admin.queryScope(staff, t, s, { sql: 'SELECT type, payload FROM _substrat_outbox' })).rows, [...state]]);
  await connect({}); // first connected while a3doc asked for no code
  a3.calls.length = 0;
  /** The newest text of the file at this name, as the space shows it, and how many versions it has. */
  const shown = async (name: string) => {
    const { rows } = await host.admin.queryScope(staff, t, s, { sql: `SELECT v.blob_ref, (SELECT COUNT(*) FROM drive_file_versions WHERE file_id = f.id) FROM drive_files f JOIN drive_file_versions v ON v.id = f.current_version_id WHERE f.name = '${name}'` });
    const opened = await bytes.open(String(rows[0]![0]) as Parameters<typeof bytes.open>[0]);
    return { text: await new Response(opened!.body as BodyInit).text(), versions: Number(rows[0]![1]) };
  };
  /** Every version's text, oldest first. */
  const history = async (name: string) => {
    const { rows } = await host.admin.queryScope(staff, t, s, { sql: `SELECT v.blob_ref FROM drive_files f JOIN drive_file_versions v ON v.file_id = f.id WHERE f.name = '${name}' ORDER BY v.rowid` });
    return Promise.all(rows.map(async ([ref]) => new Response((await bytes.open(String(ref) as Parameters<typeof bytes.open>[0]))!.body as BodyInit).text()));
  };
  const idOf = async (table: string, name: string) => String((await host.admin.queryScope(staff, t, s, { sql: `SELECT id FROM ${table} WHERE name = '${name}'` })).rows[0]![0]);
  const folder = (name: string) => idOf('drive_folders', name);
  /** What the folder says about its last check. */
  const freshness = async (folderId: string) => {
    const { rows } = await host.admin.queryScope(staff, t, s, { sql: `SELECT checked_at, error,
      (SELECT value FROM drive_source_writes WHERE key = 'drive:folder-notice:' || f.id)
      FROM drive_folders f LEFT JOIN drive_source_refresh r ON r.folder_id = f.id WHERE f.id = '${folderId}'` });
    const row = rows[0];
    return row ? { state: row[1] ? 'failed' : row[0] ? 'checked' : 'unchecked', checkedAt: row[0], error: row[1], notice: row[2] ? JSON.parse(String(row[2])) : null } : null;
  };
  /** A version of a person's own: possible only while the space is disconnected. */
  const personWrites = async (name: string, text: string) => {
    const { source } = await human.invoke<{ source: Record<string, unknown> }>('drive/get-source');
    await human.invoke('drive/clear-source', {});
    const entityId = await idOf('drive_files', name);
    const a = await personal.upload({ entity: { entityType: 'file', entityId }, filename: name, contentType: 'application/pdf', visibility: 'internal', body: new TextEncoder().encode(text) });
    await human.invoke('drive/record-version', { fileId: entityId, location: { source: 'blob', blobRef: a.id } });
    await human.invoke('drive/record-source', { provider: A3DOC_VERTICAL_PROVIDER, connectionId: conn, account: source.account, folder: source.folder, canUpload: true,
      uploadCustomerMark: ctx.scope.options.uploadCustomerMark });
  };
  return { poll, history, folder, freshness, personWrites, forgetNextSweep, loseNextFolderCheck, shown, a3, clock, platform, sweep, deliver, deliveryOf,
    dispatch, requests, connect, connectAsOther, begin, signIn, changeAccount, upload, send, waiting, count, human, asConnection, kept };
}

it('holds uploads while signed out, and sends each once by itself after the sign-in', async () => {
  const w = await world();
  const queued = await w.upload('Before.pdf'); // asked for while signed in, not delivered yet
  w.a3.mfa = 2; w.a3.token = null;
  await expect(w.sweep()).resolves.toMatchObject({ landed: 0, more: false });
  const asked = w.a3.calls.length;
  const later = await w.upload('While.pdf');
  await w.deliver(12);

  for (const event of await w.requests()) expect(w.deliveryOf(event.id)).toEqual({ tries: 1, settled: true });
  for (const id of [queued, later]) expect(await w.send(id)).toMatchObject({ state: 'waiting', attempts: 0, error: expect.stringContaining('Sign in again') });
  expect(await w.waiting()).toBe(2);
  expect(w.a3.calls).toHaveLength(asked); // a3doc is not asked at all meanwhile
  expect(w.a3.docs).toEqual([]);

  await w.signIn();
  expect(await w.send(queued)).toMatchObject({ state: 'sending' });
  expect(await w.waiting()).toBe(0);
  await w.deliver(3);
  await w.sweep();
  await w.deliver(3);
  expect(w.a3.titlesIn(20)).toEqual(['Before.pdf', 'While.pdf']);
  expect(await w.send(queued)).toBeNull(); // its echo came back
  // Signing in again sends nothing again.
  await w.signIn();
  await w.deliver(3);
  expect(w.count('Upload')).toBe(2);
});

it('sends what the previous release had already given up on, and leaves other failures to a person', async () => {
  const w = await world();
  const old = await w.upload('Given up.pdf'), refused = await w.upload('Refused.pdf');
  const [first, second] = await w.requests();
  // What the connector before this one recorded, try after try.
  for (let i = 0; i < 8; i++) await w.asConnection.invoke('drive/source-write-journal', { key: `a3doc:failed:${old}`, value: { error: 'a3doc requires this user to confirm sign-in with MFA, which Canopy cannot do yet.', eventId: first!.id } });
  await w.asConnection.invoke('drive/source-write-journal', { key: `a3doc:failed:${refused}`, value: { error: "a3doc can't create folders", eventId: second!.id } });
  expect(await w.send(old)).toMatchObject({ state: 'waiting' });
  expect(await w.send(refused)).toMatchObject({ state: 'failed' });

  w.a3.mfa = 2; w.a3.token = null;
  await w.signIn();
  // The platform may still redeliver the old request, before or after the new one.
  await w.dispatch(first!);
  const released = (await w.requests()).at(-1)!;
  expect(released.payload).toMatchObject({ retryOf: first!.id });
  await w.dispatch(released);
  await w.dispatch(first!);
  await w.dispatch(released);
  expect(w.a3.titlesIn(20)).toEqual(['Given up.pdf']);
  expect(await w.send(refused)).toMatchObject({ state: 'failed', error: "a3doc can't create folders" });
});

it('an upload a3doc never answered is looked for before it is sent again', async () => {
  for (const arrived of [true, false]) {
    const w = await world();
    const id = await w.upload('Lost.pdf');
    w.a3.lostAnswers.push((method) => method === 'Upload');
    await w.deliver();
    if (!arrived) w.a3.docs.length = 0; // it never got there
    w.a3.mfa = 2; w.a3.token = null;
    await w.deliver();
    expect(await w.send(id)).toMatchObject({ state: 'waiting', attempts: 1 });

    await w.signIn();
    await w.deliver();
    if (!arrived) {
      // Too soon to know: the request may still be on its way.
      expect(w.a3.docs).toEqual([]);
      expect(await w.send(id)).toMatchObject({ state: 'failed', error: expect.stringContaining('whether it arrived') });
      w.clock.now += 3 * 60_000;
      await w.deliver();
    }
    expect(w.a3.titlesIn(20), String(arrived)).toEqual(['Lost.pdf']);
    expect(w.count('Upload')).toBe(arrived ? 1 : 2);
  }
});

it('files an upload once when it reaches a3doc only after its request is tried again', async () => {
  const w = await world();
  const id = await w.upload('Slow.pdf');
  w.a3.lostAnswers.push((method) => method === 'Upload');
  await w.deliver();
  const [onItsWay] = w.a3.docs.splice(0);
  w.clock.now += 5_000;
  await w.deliver(); // the same request again, and a3doc does not have the document yet
  expect(w.a3.docs).toEqual([]);
  expect(await w.send(id)).toMatchObject({ state: 'failed', error: expect.stringContaining('whether it arrived') });

  w.a3.docs.push(onItsWay!);
  w.clock.now += 60_000;
  await w.deliver(2);
  expect(await w.send(id)).toMatchObject({ state: 'sending', error: null });
  await w.sweep();
  expect(await w.send(id)).toBeNull(); // adopted: the document that arrived is this file
  w.clock.now += 10 * 60_000;
  await w.deliver(2);
  expect(await w.requests()).toHaveLength(1);
  expect(w.a3.titlesIn(20)).toEqual(['Slow.pdf']);
  expect(w.count('Upload')).toBe(1);
});

it('sends an upload that never arrived again after the wait, however fast the platform repeats the request', async () => {
  const w = await world();
  await w.upload('Gone.pdf');
  w.a3.lostAnswers.push((method) => method === 'Upload');
  await w.deliver();
  w.a3.docs.length = 0;
  const lost = w.clock.now;
  // Two seconds apart is the fastest the hosted platform goes; the request must not run out of tries.
  for (let i = 2; i < TRIES && w.count('Upload') === 1; i++) { w.clock.now += 2_000; await w.deliver(); }
  expect(w.clock.now - lost).toBe(150_000);
  await w.deliver(2);
  expect(await w.requests()).toHaveLength(1);
  expect(w.a3.titlesIn(20)).toEqual(['Gone.pdf']);
  expect(w.count('Upload')).toBe(2);
});

it('finds an unanswered upload the gestoría has refiled while the space was signed out', async () => {
  const w = await world();
  await w.upload('Moved.pdf');
  w.a3.lostAnswers.push((method) => method === 'Upload');
  await w.deliver();
  w.a3.edit(w.a3.docs[0]!, { ContainersId: [21], DateModified: '17/12/2026 09:00:00' });
  w.a3.mfa = 2; w.a3.token = null;
  await w.deliver();
  w.clock.now += 2 * 24 * 60 * 60_000;
  await w.signIn();
  await w.deliver(2);
  expect(w.count('Upload')).toBe(1);
});

it('reconciles an unanswered upload after two separate sign-in waits', async () => {
  const w = await world();
  const id = await w.upload('Unanswered.pdf');
  const [original] = await w.requests();
  w.a3.lostAnswers.push((method) => method === 'Upload');
  await w.deliver();
  expect(w.a3.titlesIn(20)).toEqual(['Unanswered.pdf']);

  w.a3.mfa = 2; w.a3.token = null;
  await w.deliver();
  await w.signIn();
  const firstRetry = (await w.requests()).at(-1)!;
  expect(firstRetry.payload).toMatchObject({ retryOf: original!.id });

  w.a3.token = null;
  w.a3.refresh = { errorCode: 4 };
  await expect(w.sweep()).resolves.toMatchObject({ landed: 0, more: false });
  await w.deliver();
  expect(await w.send(id)).toMatchObject({ state: 'waiting' });

  await w.signIn();
  const secondRetry = (await w.requests()).at(-1)!;
  expect(secondRetry.id).not.toBe(firstRetry.id);
  expect(secondRetry.payload).toMatchObject({ retryOf: original!.id });
  await w.deliver();
  await w.sweep();
  expect(w.count('Upload')).toBe(1);
  expect(await w.send(id)).toBeNull();
});

it('sends a file whose request ended only after the sign-in was recorded', async () => {
  const w = await world();
  const id = await w.upload('Late.pdf');
  const [event] = await w.requests();
  w.a3.mfa = 2; w.a3.token = null;
  await w.signIn();
  // A call that started before the sign-in says now that it found none.
  await w.asConnection.invoke('drive/source-write-journal', { key: `a3doc:failed:${id}`, value: { error: 'a3doc requires this user to confirm sign-in with MFA.', eventId: event!.id, waiting: true } });
  expect(await w.human.invoke('drive/get-source')).not.toHaveProperty('signIn');
  await w.sweep(); // a3doc answers, so the file goes
  const released = (await w.requests()).at(-1)!;
  expect(released.id).not.toBe(event!.id);
  await w.dispatch(released);
  await w.dispatch(event!);
  expect(w.a3.titlesIn(20)).toEqual(['Late.pdf']);
});

it('sends at once after a sign-in what a3doc refused because the session had ended', async () => {
  const w = await world();
  const id = await w.upload('Refused.pdf');
  w.a3.mfa = 2; w.a3.token = null;
  await w.deliver(); // a3doc answers the upload itself with "no such session"
  expect(w.count('Upload')).toBe(1);
  await w.signIn();
  await w.deliver();
  expect(w.a3.titlesIn(20)).toEqual(['Refused.pdf']);
  expect(await w.send(id)).toMatchObject({ state: 'sending', error: null });
});

it('calls a login error that may pass by itself a failure, with Retry, not a wait', async () => {
  const w = await world();
  const id = await w.upload('Hiccup.pdf');
  w.a3.token = null;
  w.a3.loginError = { errorCode: 1, errorMessage: 'Error interno.' };
  await w.deliver(TRIES + 1); // until the platform gives up
  expect(await w.send(id)).toMatchObject({ state: 'failed', attempts: TRIES, error: expect.stringContaining('LoginMfaBegin failed: error 1') });
  expect(await w.waiting()).toBe(0);
  w.a3.loginError = null;
  await w.human.invoke('drive/retry-source-send', { fileId: id });
  await w.deliver();
  expect(w.a3.titlesIn(20)).toEqual(['Hiccup.pdf']);
});

it.each([4, 5, 8])('holds an upload while a3doc refuses the login with error %i, and sends it once after a sign-in', async (errorCode) => {
  const w = await world();
  const id = await w.upload('Held.pdf');
  w.a3.token = null;
  w.a3.loginError = { errorCode, errorMessage: 'Login rechazado.' };
  await w.deliver(3);
  expect(await w.send(id)).toMatchObject({ state: 'waiting', attempts: 0 });
  expect(await w.waiting()).toBe(1);
  expect(w.a3.docs).toEqual([]);

  w.a3.loginError = null; w.a3.mfa = 2;
  await w.signIn();
  expect(await w.send(id)).toMatchObject({ state: 'sending', error: null });
  await w.deliver(3);
  await w.sweep();
  await w.deliver(3);
  expect(w.a3.titlesIn(20)).toEqual(['Held.pdf']);
  expect(await w.waiting()).toBe(0);
});

it('signs in on a bind that is given no connector state, as the platform gives none', async () => {
  const bind = {
    role: 'bind', provider: A3DOC_VERTICAL_PROVIDER, scopeId: ulid(), options: { folder: 'Facturas' },
    connection: { id: ulid(), tenantId: ulid(), provider: A3DOC_VERTICAL_PROVIDER, vertical: 'drive', externalAccountRef: COMPANY, expiresAt: null, secret: { password: 'x' } },
  };
  expect(connectorCallRequest.safeParse(bind).error).toBeUndefined();
  expect(connectorCallRequest.safeParse({ ...bind, state: [] }).success).toBe(false);

  // A second sign-in too, with a session and a renewal of the first one kept from before.
  const w = await world();
  w.a3.mfa = 2; w.a3.token = null;
  await w.signIn();
  w.a3.token = null; // the session ends, and the next call renews it
  await w.sweep();
  await w.signIn();
  expect(await w.human.invoke('drive/get-source')).not.toHaveProperty('signIn');
  await w.upload('After.pdf');
  await w.deliver();
  expect(w.a3.titlesIn(20)).toEqual(['After.pdf']);
});

it('leaves the space as it was when a sign-in could not be bound, and takes a new one', async () => {
  const w = await world();
  const id = await w.upload('Busy.pdf');
  w.a3.mfa = 2; w.a3.token = null;
  await w.deliver();
  const begun = await w.begin();
  w.platform.busy = true;
  expect((await w.connect(begun)).status).toBe(409);
  expect(await w.send(id)).toMatchObject({ state: 'waiting' });
  w.platform.busy = false;
  await w.signIn();
  await w.deliver(2);
  expect(w.a3.titlesIn(20)).toEqual(['Busy.pdf']);
});

it('sends what an earlier release gave up on once the login works again, with nobody signing in', async () => {
  const w = await world();
  const id = await w.upload('Blocked.pdf');
  const [event] = await w.requests();
  await w.asConnection.invoke('drive/source-write-journal', { key: `a3doc:failed:${id}`, value: { error: 'a3doc LoginMfaBegin failed: error 5 (Usuario bloqueado)', eventId: event!.id } });
  expect(await w.send(id)).toMatchObject({ state: 'waiting' });
  await w.sweep(); // unblocked since: a3doc answers
  expect(await w.send(id)).toMatchObject({ state: 'sending' });
  await w.deliver(2);
  expect(w.a3.titlesIn(20)).toEqual(['Blocked.pdf']);
});

it('does not send waiting files to another folder by itself', async () => {
  const w = await world();
  const id = await w.upload('Elsewhere.pdf');
  w.a3.mfa = 2; w.a3.token = null;
  await w.deliver();
  expect((await w.connect(await w.begin((b) => w.connect({ ...b, folder: 'Fiscal' })))).status).toBe(200);
  await w.deliver(2);
  expect(w.a3.docs).toEqual([]);
  expect(await w.send(id)).toMatchObject({ state: 'failed', error: expect.stringContaining('another a3doc account or folder') });
});

it.each([['explicit', 'B00000001'], ['sampled', undefined]] as const)('requires Retry when the effective %s upload customer changes', async (_, customerId) => {
  const w = await world();
  const id = await w.upload('Customer.pdf');
  const [original] = await w.requests();
  const sampled = w.a3.add([21], 'Sample', 'existing');
  sampled.CustomerId = 'B00000002';
  w.a3.mfa = 2; w.a3.token = null;
  await expect(w.sweep()).resolves.toMatchObject({ landed: 0, more: false });
  await w.deliver();
  expect(await w.send(id)).toMatchObject({ state: 'waiting' });

  w.platform.afterBind = async () => {
    // The connector is using the new customer, but Drive still records the original one.
    await w.sweep();
    expect(await w.requests()).toHaveLength(1);
    await expect(w.dispatch(original!)).rejects.toThrow('changing the a3doc destination');
  };
  const reconnect = (body: Record<string, unknown>) => w.connect({ ...body, customerId });
  const response = await reconnect(await w.begin(reconnect));
  expect(response.status).toBe(200);
  expect(await response.json()).not.toHaveProperty('uploadCustomerMark');
  await w.deliver(2);
  expect(w.count('Upload')).toBe(0);
  expect(await w.send(id)).toMatchObject({ state: 'failed', error: expect.stringContaining('upload customer changed') });

  await w.human.invoke('drive/retry-source-send', { fileId: id });
  await w.deliver();
  expect(w.a3.docs.find(doc => doc.Title === 'Customer')?.CustomerId).toBe(customerId ?? sampled.CustomerId);
  expect(w.count('Upload')).toBe(1);
});

it('releases waiting sends when the sampled customer matches the previous explicit customer', async () => {
  const w = await world();
  await w.upload('Same customer.pdf');
  w.a3.add([21], 'Sample', 'existing');
  w.a3.mfa = 2; w.a3.token = null;
  await expect(w.sweep()).resolves.toMatchObject({ landed: 0, more: false });
  await w.deliver();
  const reconnect = (body: Record<string, unknown>) => w.connect({ ...body, customerId: undefined });
  expect((await reconnect(await w.begin(reconnect))).status).toBe(200);
  await w.deliver();
  expect(w.a3.docs.find(doc => doc.Title === 'Same customer')?.CustomerId).toBe(CUSTOMER);
  expect(w.count('Upload')).toBe(1);
});

it('settles a replay after a rebind even when the sign-in wait could not be recorded', async () => {
  const w = await world();
  const id = await w.upload('Elsewhere.pdf');
  const [original] = await w.requests();
  w.a3.mfa = 2; w.a3.token = null;
  w.platform.loseWaitingOutcome = true;
  await w.deliver();
  expect(w.deliveryOf(original!.id)).toEqual({ tries: 1, settled: false });
  expect(await w.send(id)).toMatchObject({ state: 'sending' });

  w.platform.afterBind = async () => {
    await expect(w.dispatch(original!)).rejects.toThrow('changing the a3doc destination');
    expect(w.a3.docs).toEqual([]);
  };
  expect((await w.connect(await w.begin((b) => w.connect({ ...b, folder: 'Fiscal' })))).status).toBe(200);
  await w.deliver(2);
  expect(w.deliveryOf(original!.id)).toEqual({ tries: 2, settled: true });
  expect(w.a3.docs).toEqual([]);
  expect(await w.send(id)).toMatchObject({ state: 'failed', error: expect.stringContaining('another a3doc account or folder') });

  await w.human.invoke('drive/retry-source-send', { fileId: id });
  await w.deliver();
  expect(w.a3.titlesIn(10)).toEqual(['Elsewhere.pdf']);
});

it('keeps an undelivered send available for explicit retry after an account change', async () => {
  const w = await world();
  w.a3.add([21], 'Already synced', 'old account');
  await w.sweep();
  const id = await w.upload('Pending.pdf');
  await w.changeAccount();
  await w.deliver();
  expect(w.count('Upload')).toBe(0);
  expect(await w.send(id)).toMatchObject({ state: 'failed', error: expect.stringContaining('another a3doc account or folder') });
  await w.human.invoke('drive/retry-source-send', { fileId: id });
  await w.deliver();
  expect(w.a3.titlesIn(20)).toEqual(['Pending.pdf']);
});

it('keeps a stopped send independent of an identical document synced from another account', async () => {
  const w = await world();
  const old = w.a3.add([21], 'Already synced', 'old account');
  await w.sweep();
  const id = await w.upload('Pending.pdf', 'identical bytes');
  w.a3.remove(old); // The fake is shared; this document belongs to the account we are leaving.
  await w.changeAccount();
  const stranger = w.a3.add([20], 'Pending', 'identical bytes');
  await w.sweep().catch(error => { expect(error.message).toContain('source file name is occupied'); });
  expect(await w.send(id)).toMatchObject({ state: 'failed', error: expect.stringContaining('another a3doc account or folder') });
  w.a3.remove(stranger);
  w.clock.now += 2 * 24 * 60 * 60_000;
  await w.sweep();
  expect(await w.shown('Pending.pdf')).toEqual({ text: 'identical bytes', versions: 1 });
  expect(await w.send(id)).toMatchObject({ state: 'failed' });

  await w.human.invoke('drive/retry-source-send', { fileId: id });
  await w.deliver();
  await w.sweep();
  expect(await w.send(id)).toBeNull();
});

it('does not adopt an unanswered upload from the old folder when a person retries to the rebound folder', async () => {
  const w = await world();
  const id = await w.upload('Unanswered.pdf');
  w.a3.lostAnswers.push((method) => method === 'Upload');
  await w.deliver();
  expect(w.a3.titlesIn(20)).toEqual(['Unanswered.pdf']);
  w.a3.mfa = 2; w.a3.token = null;
  await w.deliver();
  expect(await w.send(id)).toMatchObject({ state: 'waiting' });

  expect((await w.connect(await w.begin((b) => w.connect({ ...b, folder: 'Fiscal' })))).status).toBe(200);
  await w.human.invoke('drive/retry-source-send', { fileId: id });
  const retry = (await w.requests()).at(-1)!;
  expect(retry.payload).not.toHaveProperty('retryOf');
  await w.deliver();
  expect(w.a3.titlesIn(20)).toEqual(['Unanswered.pdf']);
  expect(w.a3.titlesIn(10)).toEqual(['Unanswered.pdf']);
  expect(w.count('Upload')).toBe(2);
});

it('takes the pasted address once, from the person who started, while it is the one under way', async () => {
  const w = await world();
  w.a3.mfa = 2; w.a3.token = null;
  const over = async (res: Response, status: number) => expect(res.status).toBe(status);

  const started = await w.begin();
  const completed = w.count('LoginMfaComplete');
  // A wrong paste costs nothing; the attempt is still open after it.
  const wrong = await w.connect({ ...started, mfaAddress: 'challenge-123456' });
  expect(wrong.status).toBe(422);
  expect(await wrong.text()).toContain('not the address of a3doc’s last page');
  await over(await w.connect({ ...started, attempt: ulid() }), 404);
  await over(await w.connectAsOther(started), 404);
  expect(w.count('LoginMfaComplete')).toBe(completed);
  expect((await w.connect(started)).status).toBe(200);
  await over(await w.connect(started), 409);

  const replaced = await w.begin();
  await w.begin();
  await over(await w.connect(replaced), 409);
  expect(w.count('LoginMfaComplete')).toBe(completed + 1);

  const kept = await w.kept();
  for (const value of ['challenge-', 'mfaCompletionId', PASSWORD, btoa(PASSWORD), 'tok-secret']) expect(kept, value).not.toContain(value);
});

it('recovers when a failed sync forgot what it landed and the document changed again', async () => {
  const w = await world();
  const doc = w.a3.add([20], 'Invoice', 'one');
  await w.sweep();
  expect(await w.shown('Invoice.pdf')).toEqual({ text: 'one', versions: 1 });

  // Newest first, so this version lands and then the older document's lost answer fails the call.
  w.a3.add([20], 'Other', 'other');
  w.a3.edit(doc, { bytes: new TextEncoder().encode('two') });
  let downloads = 0;
  w.a3.lostAnswers.push((method) => method === 'Download' && ++downloads === 2);
  await expect(w.sweep()).rejects.toThrow();
  expect(await w.shown('Invoice.pdf')).toEqual({ text: 'two', versions: 2 });

  w.a3.edit(doc, { bytes: new TextEncoder().encode('three') });
  await w.sweep();
  expect(await w.shown('Invoice.pdf')).toEqual({ text: 'three', versions: 3 });
  expect(await w.shown('Other.pdf')).toEqual({ text: 'other', versions: 1 });
});

const bytesOf = (text: string) => new TextEncoder().encode(text);
const DAY = 25 * 60 * 60_000;

it('takes over a newer version a3doc has of a sent file before its first sync, and keeps the sent one', async () => {
  const w = await world();
  const id = await w.upload('Sent.pdf', 'as sent');
  await w.deliver();
  w.a3.edit(w.a3.docs[0]!, { bytes: bytesOf('corrected') });
  w.a3.add([20], 'Other', 'other');
  await w.sweep();
  expect(await w.shown('Sent.pdf')).toEqual({ text: 'corrected', versions: 2 });
  expect(await w.history('Sent.pdf')).toEqual(['as sent', 'corrected']);
  expect(await w.shown('Other.pdf')).toEqual({ text: 'other', versions: 1 });
  expect(await w.send(id)).toBeNull();
  expect((await w.freshness(ROOT_FOLDER_ID))?.notice ?? null).toBeNull();
  await w.sweep();
  expect(await w.shown('Sent.pdf')).toEqual({ text: 'corrected', versions: 2 });
});

it("takes it over too when the sync forgot the sent file's first landing", async () => {
  const w = await world();
  await w.upload('Sent.pdf', 'as sent');
  await w.deliver();
  w.forgetNextSweep();
  await expect(w.sweep()).rejects.toThrow();
  w.a3.edit(w.a3.docs[0]!, { bytes: bytesOf('corrected') });
  await w.sweep();
  expect(await w.history('Sent.pdf')).toEqual(['as sent', 'corrected']);
});

it("does not put another document's content over a file of the same name that is being sent", async () => {
  const w = await world();
  const id = await w.upload('Invoice.pdf', 'mine');
  const theirs = w.a3.add([20], 'Invoice', 'theirs');
  w.a3.add([21], 'Other', 'other');
  await w.sweep();
  expect(await w.shown('Invoice.pdf')).toEqual({ text: 'mine', versions: 1 });
  expect(await w.shown('Other.pdf')).toEqual({ text: 'other', versions: 1 }); // the rest still landed
  expect(await w.freshness(ROOT_FOLDER_ID)).toMatchObject({ state: 'unchecked', checkedAt: null, error: null, notice: expect.stringContaining('1 item was not updated. Invoice.pdf: ') });
  expect(await w.send(id)).toMatchObject({ state: 'sending' });

  // Renamed in a3doc meanwhile, it is a file of its own: it must not take the person's along.
  w.a3.edit(theirs, { Title: 'Theirs' });
  await w.sweep();
  expect(await w.shown('Theirs.pdf')).toEqual({ text: 'theirs', versions: 1 });
  expect(await w.shown('Invoice.pdf')).toEqual({ text: 'mine', versions: 1 });
  expect(await w.freshness(ROOT_FOLDER_ID)).toMatchObject({ state: 'unchecked', checkedAt: null, error: null, notice: null });

  await w.deliver(2);
  await w.sweep();
  expect(await w.send(id)).toBeNull();
  expect(await w.history('Invoice.pdf')).toEqual(['mine']);
});

it('gives a document of the same name its own file once the sent one is back', async () => {
  const w = await world();
  const id = await w.upload('Invoice.pdf', 'mine');
  const theirs = w.a3.add([20], 'Invoice', 'theirs');
  await w.sweep();
  await w.deliver();
  // Edited after the upload, so it is read first and claims the name again.
  w.a3.edit(theirs, { bytes: bytesOf('theirs, later') });
  await w.sweep();
  expect(await w.send(id)).toBeNull();
  expect(await w.history('Invoice.pdf')).toEqual(['mine']);
  await w.sweep();
  expect(await w.shown(`Invoice (${theirs.Code}).pdf`)).toEqual({ text: 'theirs, later', versions: 1 });
  expect(await w.history('Invoice.pdf')).toEqual(['mine']);
  expect((await w.freshness(ROOT_FOLDER_ID))?.notice).toBeNull();
});

it('keeps a pending send when an oversized document with the same name is deleted', async () => {
  const w = await world();
  const id = await w.upload('Invoice.pdf', 'mine');
  const stranger = w.a3.add([20], 'Invoice', 'theirs');
  await w.sweep(); // The first refusal left a provisional claim on the pending file.
  const oversized = w.a3.add([20], 'Invoice', 'oversized', { sizeKb: 1024 * 1024 });
  await w.sweep();
  const warning = (await w.freshness(ROOT_FOLDER_ID))?.notice;

  w.a3.remove(stranger);
  w.a3.remove(oversized);
  await w.human.invoke('drive/request-folder-refresh', { folderId: ROOT_FOLDER_ID, force: true });
  await w.sweep();
  const { file } = await w.human.invoke<{ file: { state: string; name: string } }>('drive/get-file', { fileId: id });
  expect(file).toMatchObject({ state: 'live', name: 'Invoice.pdf' });
  expect(warning).toContain('Invoice.pdf: another file in Canopy has this name');
  expect(await w.send(id)).toMatchObject({ state: 'sending' });

  await w.deliver();
  await w.sweep();
  expect(await w.send(id)).toBeNull();
  expect(await w.shown('Invoice.pdf')).toEqual({ text: 'mine', versions: 1 });
});

it.each([false, true])('clears a refusal when a still-downloadable document leaves the bound tree (held: %s)', async (held) => {
  const w = await world();
  const name = 'Invoice.pdf';
  const doc = w.a3.add([20], 'Invoice', 'theirs', held ? {} : { sizeKb: 1024 * 1024 });
  let pending: string | undefined;
  if (held) {
    await w.sweep();
    await w.personWrites(name, 'by hand');
    w.a3.edit(doc, { bytes: bytesOf('theirs changed') });
  } else {
    pending = await w.upload(name, 'mine');
  }
  await w.sweep();
  expect(await w.freshness(ROOT_FOLDER_ID)).toMatchObject({ notice: expect.stringContaining(name) });

  w.a3.edit(doc, { ContainersId: [11] });
  const downloads = w.count('Download');
  w.clock.now += DAY;
  expect(await w.sweep()).toMatchObject({ more: false });
  expect(await w.freshness(ROOT_FOLDER_ID)).toMatchObject({ notice: null });
  expect(w.count('Download')).toBe(downloads);
  if (pending) {
    const { file } = await w.human.invoke<{ file: { state: string } }>('drive/get-file', { fileId: pending });
    expect(file.state).toBe('live');
    expect(await w.send(pending)).toMatchObject({ state: 'sending' });
  }
});

it("leaves a person's own version alone, says so on the folder, and tries again once a day", async () => {
  const w = await world();
  const doc = w.a3.add([21], 'Contract', 'one');
  await w.sweep();
  await w.personWrites('Contract.pdf', 'by hand');
  w.a3.edit(doc, { bytes: bytesOf('two') });
  w.a3.add([21], 'Other', 'other');
  await w.sweep();
  expect(await w.history('Contract.pdf')).toEqual(['one', 'by hand']);
  expect(await w.shown('Other.pdf')).toEqual({ text: 'other', versions: 1 });
  const folder = await w.folder('Recibidas');
  expect(await w.freshness(folder)).toMatchObject({ state: 'unchecked', checkedAt: null, error: null, notice: expect.stringContaining('Contract.pdf') });

  // Sweeps in between download nothing and announce nothing again.
  const downloads = w.count('Download'), told = (await w.freshness(folder))!.checkedAt;
  w.clock.now += 60_000;
  await w.sweep(); await w.sweep();
  expect(w.count('Download')).toBe(downloads);
  expect((await w.freshness(folder))!.checkedAt).toBe(told);

  // Opening the folder checks it again and still shows the refusal warning.
  await w.human.invoke('drive/request-folder-refresh', { folderId: folder, force: true });
  await w.sweep();
  expect(await w.freshness(folder)).toMatchObject({ state: 'checked', error: null, notice: expect.stringContaining('Contract.pdf') });
  expect(w.count('Download')).toBe(downloads);

  w.clock.now += DAY;
  await w.sweep();
  expect(w.count('Download')).toBe(downloads + 1);
  expect(await w.history('Contract.pdf')).toEqual(['one', 'by hand']);

  // Gone from a3doc, there is nothing left to say.
  w.a3.remove(doc);
  w.clock.now += DAY;
  await w.sweep();
  expect(await w.freshness(folder)).toMatchObject({ state: 'checked', error: null, notice: null });
});

it('a folder check lands the rest of the folder when one file is refused', async () => {
  const w = await world();
  const doc = w.a3.add([21], 'Contract', 'one');
  await w.sweep();
  await w.personWrites('Contract.pdf', 'by hand');
  w.a3.add([21], 'Before', 'before');
  w.a3.edit(doc, { bytes: bytesOf('two') });
  const folder = await w.folder('Recibidas');
  await w.human.invoke('drive/request-folder-refresh', { folderId: folder, force: true });
  await w.sweep();
  expect(await w.shown('Before.pdf')).toEqual({ text: 'before', versions: 1 });
  expect(await w.freshness(folder)).toMatchObject({ state: 'checked', error: null, notice: expect.stringContaining('Contract.pdf') });
});

it('retries showing and clearing a refusal when a folder check answer is lost', async () => {
  const w = await world();
  const doc = w.a3.add([21], 'Contract', 'one');
  await w.sweep();
  await w.personWrites('Contract.pdf', 'by hand');
  const folderId = await w.folder('Recibidas');
  const checkWithLostAnswer = async () => {
    await w.human.invoke('drive/request-folder-refresh', { folderId, force: true });
    w.loseNextFolderCheck();
    expect(await w.sweep()).toMatchObject({ more: true });
  };

  w.a3.edit(doc, { bytes: bytesOf('two') });
  await checkWithLostAnswer();
  expect((await w.freshness(folderId))?.notice).toBeNull();
  await w.sweep();
  expect(await w.freshness(folderId)).toMatchObject({ state: 'unchecked', checkedAt: null, error: null, notice: expect.stringContaining('Contract.pdf') });

  // The lost answer left the request taken. It can be taken again once the wait expires.
  w.clock.now += 3 * 60_000;
  await w.sweep();
  expect(await w.freshness(folderId)).toMatchObject({ state: 'checked', error: null, notice: expect.stringContaining('Contract.pdf') });

  w.a3.remove(doc);
  await checkWithLostAnswer();
  expect(await w.freshness(folderId)).toMatchObject({ state: 'checked', error: null, notice: expect.stringContaining('Contract.pdf') });
  await w.sweep();
  expect(await w.freshness(folderId)).toMatchObject({ state: 'checked', error: null, notice: null });
});

it('keeps a failed folder check and its warning when the next ordinary page lands other files', async () => {
  const w = await world();
  const doc = w.a3.add([21], 'Contract', 'one');
  w.a3.add([20], 'Sibling', 'one');
  await w.sweep();
  await w.personWrites('Contract.pdf', 'by hand');
  w.a3.edit(doc, { bytes: bytesOf('two') });
  await w.sweep();
  const folderId = await w.folder('Recibidas');
  const sibling = ROOT_FOLDER_ID;
  await w.human.invoke('drive/request-folder-refresh', { folderId, force: true });
  await w.human.invoke('drive/request-folder-refresh', { folderId: sibling, force: true });
  w.a3.lostAnswers.push((method) => method === 'GetDocumentsExtended');
  expect(await w.sweep()).toMatchObject({ more: true });
  const failed = await w.freshness(folderId);
  expect(failed).toMatchObject({ state: 'failed', error: expect.stringContaining('answer was lost'), notice: expect.stringContaining('Contract.pdf') });
  expect(await w.freshness(sibling)).toMatchObject({ state: 'checked' });

  for (let i = 0; i < 25; i++) w.a3.add([20], `New ${i}`, 'another file');
  w.clock.now += 30_000;
  expect(await w.sweep()).toMatchObject({ more: true, landed: 25 });
  expect(await w.freshness(folderId)).toEqual(failed);
});

it('keeps the last refusal warning when the only requested folder check fails', async () => {
  const w = await world();
  await w.upload('Invoice.pdf', 'mine');
  w.a3.add([20], 'Invoice', 'theirs');
  await w.sweep();
  const { notice } = (await w.freshness(ROOT_FOLDER_ID))!;
  expect(notice).toContain('Invoice.pdf');

  await w.human.invoke('drive/request-folder-refresh', { folderId: ROOT_FOLDER_ID, force: true });
  w.a3.lostAnswers.push((method) => method === 'GetDocumentsExtended');
  await expect(w.sweep()).rejects.toThrow('answer was lost');
  const failed = await w.freshness(ROOT_FOLDER_ID);
  expect(failed).toMatchObject({ state: 'failed', error: expect.stringContaining('answer was lost'), notice });
  await w.sweep();
  expect(await w.freshness(ROOT_FOLDER_ID)).toEqual(failed);
});

it.each(['alias', 'reconnect', 'different folder'])('updates the refusal warning on the next sweep after rebinding (%s)', async (mode) => {
  const w = await world();
  await w.upload('Invoice.pdf', 'mine');
  w.a3.add([20], 'Invoice', 'theirs', { sizeKb: 1024 * 1024 });
  await w.sweep();
  const { notice } = (await w.freshness(ROOT_FOLDER_ID))!;
  expect(notice).toContain('Invoice.pdf');

  if (mode === 'reconnect') await w.human.invoke('drive/clear-source');
  const folder = mode === 'alias' ? 'Todos/Facturas' : mode === 'reconnect' ? 'Facturas' : 'Fiscal';
  expect((await w.connect({ folder })).status).toBe(200);
  expect(await w.freshness(ROOT_FOLDER_ID)).toMatchObject({ notice: null });
  await w.sweep();
  expect(await w.freshness(ROOT_FOLDER_ID)).toMatchObject({ notice: mode === 'different folder' ? null : notice });
});

it.each([false, true])('clears a refusal for a document seen only by a folder check during a paused full pass (edited: %s)', async (edited) => {
  const w = await world();
  const fileId = await w.upload('Pending.pdf', 'mine');
  const refused = w.a3.add([20], 'Pending', 'theirs');
  await w.sweep();
  expect(await w.freshness(ROOT_FOLDER_ID)).toMatchObject({ notice: expect.stringContaining('Pending.pdf') });

  // Newer documents fill an ordinary page, but the root folder check only lists its own files.
  for (let i = 0; i < 25; i++) w.a3.add([21], `New ${i}`, 'another file');
  w.clock.now += DAY;
  expect(await w.sweep()).toMatchObject({ more: true, landed: 26 });
  w.clock.now += 60_000;
  if (edited) w.a3.edit(refused, { bytes: bytesOf('theirs changed') });
  const downloads = w.count('Download');
  await w.human.invoke('drive/request-folder-refresh', { folderId: ROOT_FOLDER_ID, force: true });
  await w.sweep();
  expect(w.count('Download')).toBe(downloads + Number(edited));
  expect(await w.freshness(ROOT_FOLDER_ID)).toMatchObject({ notice: expect.stringContaining('Pending.pdf') });

  w.a3.remove(refused);
  expect(await w.sweep()).toMatchObject({ more: false });
  expect(await w.freshness(ROOT_FOLDER_ID)).toMatchObject({ state: 'checked', error: null, notice: null });
  expect(await w.send(fileId)).toMatchObject({ state: 'sending' });
});

it.each([false, true])('keeps a refusal when a folder check sees an edit that moves it ahead of the paused full pass (held: %s)', async (held) => {
  const w = await world();
  const doc = w.a3.add([20], 'Pending', 'theirs');
  if (held) {
    await w.sweep();
    await w.personWrites('Pending.pdf', 'by hand');
    w.a3.edit(doc, { bytes: bytesOf('theirs changed') });
  } else {
    await w.upload('Pending.pdf', 'mine');
  }
  await w.sweep();
  expect(await w.freshness(ROOT_FOLDER_ID)).toMatchObject({ notice: expect.stringContaining('Pending.pdf') });

  for (let i = 0; i < 25; i++) w.a3.add([21], `New ${i}`, 'another file');
  w.clock.now += DAY;
  expect(await w.sweep()).toMatchObject({ more: true });
  w.a3.edit(doc, { bytes: bytesOf('the latest edit') });
  await w.human.invoke('drive/request-folder-refresh', { folderId: ROOT_FOLDER_ID, force: true });
  await w.sweep();
  expect(await w.freshness(ROOT_FOLDER_ID)).toMatchObject({ notice: expect.stringContaining('Pending.pdf') });

  const downloads = w.count('Download');
  expect(await w.sweep()).toMatchObject({ more: false });
  expect(await w.freshness(ROOT_FOLDER_ID)).toMatchObject({ state: 'checked', notice: expect.stringContaining('Pending.pdf') });
  await w.sweep();
  expect(w.count('Download')).toBe(downloads);
});

it('keeps a held refusal when newer namesakes fill the root lookup', async () => {
  const w = await world();
  const invoice = w.a3.add([20], 'Invoice', 'original');
  await w.sweep();
  await w.personWrites('Invoice.pdf', 'by hand');
  w.a3.edit(invoice, { bytes: bytesOf('theirs changed') });
  await w.sweep();
  expect(await w.freshness(ROOT_FOLDER_ID)).toMatchObject({ notice: expect.stringContaining('Invoice.pdf') });

  const firstPage = Array.from({ length: 25 }, (_, i) => w.a3.add([21], `New ${i}`, 'another file'));
  for (let i = 0; i < 100; i++) w.a3.add([11], 'Invoice', 'outside the binding');
  w.clock.now += DAY;
  expect(await w.sweep()).toMatchObject({ more: true, landed: 26 });
  // Invoice is now before the cursor, and newer invoices outside Facturas fill the root lookup.
  w.a3.remove(firstPage[0]!);
  const calls = w.a3.calls.length;
  expect(await w.sweep()).toMatchObject({ more: false });
  expect(await w.freshness(ROOT_FOLDER_ID)).toMatchObject({ notice: expect.stringContaining('Invoice.pdf') });
  expect(await w.shown('Invoice.pdf')).toEqual({ text: 'by hand', versions: 2 });
  expect(w.a3.calls.slice(calls)).not.toContainEqual(expect.objectContaining({
    method: 'Download', body: expect.objectContaining({ documentId: invoice.Id }),
  }));
});

it('keeps a refusal when the title search in its own folder is capped', async () => {
  const w = await world();
  const pending = await w.upload('Invoice.pdf', 'mine');
  const invoice = w.a3.add([20], 'Invoice', 'theirs', { sizeKb: 1024 * 1024 });
  await w.sweep();
  expect(await w.freshness(ROOT_FOLDER_ID)).toMatchObject({ notice: expect.stringContaining('Invoice.pdf') });

  for (let i = 0; i < 100; i++) w.a3.add([20], 'Invoice', 'another type', { type: '.TXT' });
  const firstPage = Array.from({ length: 25 }, (_, i) => w.a3.add([20], `New ${i}`, 'another file'));
  w.clock.now += DAY;
  for (let i = 0; i < 5; i++) expect(await w.sweep()).toMatchObject({ more: true });
  // The PDF shifts into a page already read, and only the newer TXT files fit the title result.
  w.a3.remove(firstPage[0]!);
  const calls = w.a3.calls.length;
  expect(await w.sweep()).toMatchObject({ more: false });
  expect(await w.freshness(ROOT_FOLDER_ID)).toMatchObject({ notice: expect.stringContaining('Invoice.pdf') });
  expect(await w.shown('Invoice.pdf')).toEqual({ text: 'mine', versions: 1 });
  expect(await w.send(pending)).toMatchObject({ state: 'sending' });
  expect(w.a3.calls.slice(calls)).not.toContainEqual(expect.objectContaining({
    method: 'Download', body: expect.objectContaining({ documentId: invoice.Id }),
  }));
});

it('finishes verification across calls when several refusal lookups are capped', async () => {
  const w = await world();
  await w.upload('Invoice.pdf', 'mine');
  const refused = Array.from({ length: 6 }, () => w.a3.add([20], 'Invoice', 'theirs', { sizeKb: 1024 * 1024 }));
  await w.sweep();
  expect(await w.freshness(ROOT_FOLDER_ID)).toMatchObject({ notice: expect.stringContaining('6 items were not updated') });

  for (const doc of refused) w.a3.remove(doc);
  const namesakes = Array.from({ length: 101 }, () => w.a3.add([20], 'Invoice', 'another type', { type: '.TXT' }));
  w.clock.now += DAY;
  for (let i = 0; i < 4; i++) expect(await w.sweep()).toMatchObject({ more: true });
  // The last page queues six missing refusals. The call budget verifies five, then one.
  expect(await w.sweep()).toMatchObject({ more: true });
  expect(await w.sweep()).toMatchObject({ more: false });
  expect(await w.freshness(ROOT_FOLDER_ID)).toMatchObject({ notice: expect.stringContaining('6 items were not updated') });

  w.a3.add([20], 'New after verification', 'new');
  expect(await w.sweep()).toMatchObject({ landed: 1 });
  expect(await w.shown('New after verification.pdf')).toEqual({ text: 'new', versions: 1 });
  for (let i = 0; i < 3; i++) expect(await w.sweep()).toMatchObject({ more: true });
  expect(await w.sweep()).toMatchObject({ more: false });

  // A later full pass retries verification. The title lookup fits after two namesakes are removed.
  for (const doc of namesakes.slice(0, 2)) w.a3.remove(doc);
  w.clock.now += DAY;
  for (let i = 0; i < 5; i++) expect(await w.sweep()).toMatchObject({ more: true });
  expect(await w.sweep()).toMatchObject({ more: false });
  expect(await w.freshness(ROOT_FOLDER_ID)).toMatchObject({ notice: null });
});

it('still fails the sweep when more files are refused than can be about the files', async () => {
  const w = await world();
  for (let i = 0; i < 60; i++) await w.upload(`F${i}.pdf`, 'mine');
  for (let i = 0; i < 60; i++) w.a3.add([20], `F${i}`, 'theirs');
  await w.sweep();
  await w.sweep();
  await expect(w.sweep()).rejects.toThrow();
});

// ── the calls that read a3doc and the ones that do not ──

it('reads for a file on its way, lands it, and then leaves a3doc alone', async () => {
  const w = await world();
  w.a3.add([20], 'Invoice', 'one');
  await w.poll(); // never read before
  w.a3.calls.length = 0;
  await expect(w.poll()).resolves.toEqual({ landed: 0, more: false });
  expect(w.a3.calls).toEqual([]);

  const id = await w.upload('Sent.pdf', 'as sent');
  await w.deliver();
  w.a3.calls.length = 0;
  await w.poll();
  expect(w.count('ContainersTree')).toBe(1);
  expect(await w.send(id)).toBeNull();
  w.a3.calls.length = 0;
  await w.poll();
  expect(w.a3.calls).toEqual([]);
});

it('reads again after a failed read though the send that made it due has since failed', async () => {
  const w = await world();
  await w.poll();
  const id = await w.upload('Sent.pdf', 'as sent');
  w.a3.lostAnswers.push((method) => method === 'ContainersTree');
  await expect(w.poll()).rejects.toThrow('answer was lost');
  // The platform's tries end in a failure a person must retry: nothing is on its way any more.
  const [event] = await w.requests();
  await w.asConnection.invoke('drive/source-write-journal', { key: `a3doc:failed:${id}`, value: { error: 'a3doc is down', eventId: event!.id } });
  w.a3.calls.length = 0;
  await w.poll();
  expect(w.count('ContainersTree')).toBe(1);
  w.a3.calls.length = 0;
  await w.poll();
  expect(w.a3.calls).toEqual([]);
});

it('reads in full at once after a sign-in, and sends what waited', async () => {
  const w = await world();
  w.a3.add([20], 'Invoice', 'one');
  await w.poll();
  w.a3.mfa = 2; w.a3.token = null;
  const id = await w.upload('Held.pdf');
  await w.deliver();
  w.a3.calls.length = 0;
  // The file waits, so each call asks for a read, and each ends before a3doc hears of it.
  await w.poll(); await w.poll();
  expect(w.a3.calls.filter((c) => c.method === 'ContainersTree')).toHaveLength(0);
  const quiet = w.a3.calls.length;
  await w.poll();
  expect(w.a3.calls).toHaveLength(quiet);

  await w.signIn();
  await w.deliver();
  w.a3.calls.length = 0;
  await w.poll();
  expect(w.count('ContainersTree')).toBe(1);
  expect(await w.send(id)).toBeNull();
});

it('reads at once after a sign-in even with nothing waiting and a full read an hour old', async () => {
  const w = await world();
  await w.poll();
  w.a3.calls.length = 0;
  w.clock.now += 60 * 60_000;
  await w.poll();
  expect(w.a3.calls).toEqual([]);
  await w.connect({});
  w.a3.calls.length = 0;
  await w.poll();
  expect(w.count('ContainersTree')).toBe(1);
});

it('keeps calling a3doc while a renewal is pending, until it is a failure', async () => {
  const w = await world();
  w.a3.mfa = 2; w.a3.token = null;
  await w.signIn();
  await w.poll();
  // One renewal works; a session ended again right after it waits out the pause.
  w.a3.token = null;
  await w.sweep();
  w.a3.token = null;
  await expect(w.sweep()).resolves.toEqual({ landed: 0, more: false });
  w.clock.now += 2 * 60 * 60_000;
  // The pause is over by now, so have another renewal just made, as the same user in another space would.
  const { value } = await w.asConnection.invoke<{ value: { mark: string } }>('drive/source-write-journal', { key: 'a3doc:renewal' });
  await w.asConnection.invoke('drive/source-write-journal', { key: 'a3doc:renewal', value: { mark: value.mark, dead: 'another', claim: 'other', at: new Date(w.clock.now).toISOString() } });
  // Nobody asks again: the read is still owed.
  await expect(w.poll()).rejects.toThrow('renews it again');
});

it('reads to send files left waiting with no sign-in asked for', async () => {
  const w = await world();
  await w.poll();
  const id = await w.upload('Held.pdf');
  const [event] = await w.requests();
  await w.asConnection.invoke('drive/source-write-journal', { key: `a3doc:failed:${id}`, value: { error: 'waits', eventId: event!.id, waiting: true } });
  expect(await w.waiting()).toBe(1);
  w.a3.calls.length = 0;
  await w.poll();
  expect(w.count('ContainersTree')).toBe(1);
  expect(await w.waiting()).toBe(0);
});
