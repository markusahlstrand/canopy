/**
 * Connecting a space or an inbox (`src/connects.ts`), with the platform's half answered by hand: the
 * form a credential is typed into, and the bind. Every account here is invented.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { connectionId, instant, platformActorId, principalId, scopeId, tenantId, type PlatformRequest } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { driveManifest, driveModule } from '../src/index.js';
import { ROLES } from '../src/provision.js';
import type { ConnectView, DriveSource } from '../spec/model.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
type Advanced = { connects: ConnectView[]; connected: string[] };

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'connects-')); dirs.push(dir);
  const clock = { now: Date.parse('2026-12-22T10:00:00.000Z') };
  const host = new SqliteScopeHost({ dir, clock: () => instant.parse(new Date(clock.now).toISOString()) }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'c', name: 'Connects' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  const person = async (roleKey: string) => {
    const who = principalId.parse(ulid());
    await host.admin.assignRole(staff, { principalId: who, roleKey, node: { tenantId: t, scopeId: s } });
    return host.getScope(who, t, s);
  };
  const maya = await person('owner');
  const pending = async (kind?: string) => ((await host.listPlatformRequests(t, s)) as PlatformRequest[]).filter((r) => !kind || r.kind === kind);
  const settle = (id: string, outcome: object) => host.settlePlatformRequest(t, s, id as never, outcome as never);
  const start = (input: object) => maya.invoke<ConnectView>('drive/start-connect', input);
  const advance = () => maya.invoke<Advanced>('drive/advance-connects');
  const state = async (id: string) => (await advance()).connects.find((c) => c.id === id);
  /** The person sent the form, and the platform stored what was typed. */
  const typed = async (id: string, connection: string = connectionId.parse(ulid())) => { await settle(id, { status: 'done', result: { connectionId: connection, created: true, storedAt: 'now' } }); return connection; };
  const bindAsked = async () => (await pending('connection-bind'))[0]! as PlatformRequest & { payload: { connectionId: string; options: Record<string, unknown> } };
  const bound = async (options: object) => { const { id, payload } = await bindAsked(); await settle(id, { status: 'done', result: { connectionId: payload.connectionId, scopeId: s, options, boundAt: instant.parse('2026-12-22T10:00:00.000Z') } }); };
  const connect = async (input: object, options: object, connection?: string) => {
    const { id } = await start(input);
    const conn = await typed(id, connection); await advance(); await bound(options);
    return { id, conn, answer: await advance() };
  };
  const source = async () => (await maya.invoke<{ source: DriveSource | null }>('drive/get-source')).source;
  const sources = async () => (await maya.invoke<{ sources: { id: string; connection_id: string; state: string }[] }>('drive/message-sources', {})).sources;
  return { clock, person, maya, pending, settle, start, advance, state, typed, bindAsked, bound, connect, source, sources };
}
const NAS = { kind: 'files', provider: 'canopy.s3', label: 'S3', options: { folder: 'Shared', backup: ['Papers'] } };
const NAS_FOUND = { folder: 'Shared', prefix: 'Shared/', canUpload: true, backup: ['Papers'], account: 'nas.example.com/family' };
const FEED = { kind: 'messages', provider: 'canopy.feed', label: 'Feed', options: { backfillFrom: '2026-11-22T10:00:00.000Z' } };

describe('a space', () => {
  it('is connected once the form is sent and the platform has bound it', async () => {
    const w = await world();
    const asked = await w.start(NAS);
    expect(asked).toMatchObject({ state: 'form', form: true, provider: 'canopy.s3', error: null });
    const [form] = await w.pending('connect-credential');
    expect(form).toMatchObject({ id: asked.id, payload: { provider: 'canopy.s3', owner: 'scope', ttlSeconds: 1800 } });
    // Nothing happens while the person types.
    expect((await w.state(asked.id))!.state).toBe('form');
    const conn = await w.typed(asked.id);
    expect((await w.state(asked.id))!.state).toBe('binding');
    expect((await w.bindAsked()).payload).toEqual({ connectionId: conn, options: { folder: 'Shared', backup: ['Papers'] } });
    expect(await w.source()).toBeNull();
    await w.bound(NAS_FOUND);
    expect(await w.advance()).toMatchObject({ connects: [{ id: asked.id, state: 'done' }], connected: ['canopy.s3'] });
    expect(await w.source()).toMatchObject({ provider: 'canopy.s3', connectionId: conn, account: 'nas.example.com/family', folder: 'Shared', canUpload: true });
    // Said once: a page that asks again starts no second sync.
    expect((await w.advance()).connected).toEqual([]);
  });

  it('keeps what it has until the new account works, then lets the old one go', async () => {
    const w = await world();
    const first = await w.connect(NAS, NAS_FOUND);
    const next = await w.start({ kind: 'files', provider: 'canopy.qonto', label: 'Qonto', options: {} });
    const conn = await w.typed(next.id); await w.advance();
    await w.settle((await w.bindAsked()).id, { status: 'failed', lastError: 'connection bind failed (422): the canopy.qonto connector refused the binding: Qonto refused this key.' });
    expect(await w.state(next.id)).toMatchObject({ state: 'failed', error: 'Qonto refused this key.' });
    expect(await w.source()).toMatchObject({ connectionId: first.conn });
    expect(await w.pending('connection-unbind')).toEqual([]);

    const again = await w.connect({ kind: 'files', provider: 'canopy.qonto', label: 'Qonto', options: {} }, { folder: '', canUpload: false, account: 'example-1234' }, conn);
    expect(await w.source()).toMatchObject({ provider: 'canopy.qonto', connectionId: again.conn, account: 'example-1234', canUpload: false });
    expect((await w.pending('connection-unbind')).map((r) => r.payload)).toEqual([{ connectionId: first.conn }]);
  });

  it('gives a new account a key of its own, and the same account again the key it has', async () => {
    const w = await world();
    await w.connect(NAS, NAS_FOUND);
    const refs = async () => ((await w.pending('connect-credential'))[0]!.payload as { externalAccountRef: string }).externalAccountRef;
    const a = await w.start(NAS); const other = await refs(); await w.settle(a.id, { status: 'failed', lastError: 'expired' }); await w.advance();
    const b = await w.start({ ...NAS, again: true }); const same = await refs(); await w.settle(b.id, { status: 'failed', lastError: 'expired' }); await w.advance();
    await w.start({ ...NAS, again: true });
    expect(other).not.toBe(same);
    expect(await refs()).toBe(same);
  });

  it('uses the account a connection from before was keyed on', async () => {
    const w = await world();
    await w.maya.invoke('drive/record-source', { provider: 'canopy.a3doc', connectionId: connectionId.parse(ulid()), account: 'ACME', folder: '', canUpload: true });
    await w.start({ kind: 'files', provider: 'canopy.a3doc', label: 'a3doc', again: true });
    expect((await w.pending('connect-credential'))[0]!.payload).toMatchObject({ externalAccountRef: 'ACME' });
  });

  it('asks for the code when the provider wants one, and finishes with it', async () => {
    const w = await world();
    const { id } = await w.start({ kind: 'files', provider: 'canopy.a3doc', label: 'a3doc', options: { folder: 'Invoices' } });
    await w.typed(id); await w.advance(); await w.bound({ folder: 'Invoices', codeUrl: 'https://login.example.com/mfa' });
    expect(await w.state(id)).toMatchObject({ state: 'code', codeUrl: 'https://login.example.com/mfa' });
    expect(await w.source()).toBeNull();
    await w.maya.invoke('drive/answer-connect-code', { id, completion: 'the-id' });
    expect((await w.bindAsked()).payload.options).toEqual({ folder: 'Invoices', codeCompletion: 'the-id' });
    await expect(w.maya.invoke('drive/answer-connect-code', { id, completion: 'the-id' })).rejects.toMatchObject({ code: 'conflict' });
    await w.bound({ folder: 'Invoices', canUpload: true, account: 'ACME', user: 'ana', codeUrl: null });
    expect(await w.state(id)).toMatchObject({ state: 'done', codeUrl: null });
    expect(await w.source()).toMatchObject({ account: 'ACME', user: 'ana', folder: 'Invoices' });
  });

  it('binds the stored credential again without asking for it', async () => {
    const w = await world();
    const { conn } = await w.connect(NAS, NAS_FOUND);
    const again = await w.start({ ...NAS, credential: 'stored', options: { folder: 'Shared', backup: [] } });
    expect(again).toMatchObject({ state: 'binding', form: false });
    expect((await w.bindAsked()).payload).toEqual({ connectionId: conn, options: { folder: 'Shared', backup: [] } });
    await w.bound({ ...NAS_FOUND, backup: [] });
    expect((await w.state(again.id))!.state).toBe('done');
    await expect(w.start({ ...NAS, provider: 'canopy.qonto', credential: 'stored' })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('says when the form was refused or left open, and what the platform is still trying', async () => {
    const w = await world();
    const a = await w.start(NAS); await w.settle(a.id, { status: 'failed', lastError: 'not stored: the check of the credential typed into the form failed' });
    expect((await w.state(a.id))!.error).toMatch(/refused, so nothing was saved/);
    const b = await w.start(NAS); await w.settle(b.id, { status: 'failed', lastError: 'the credential request expired before the form was sent' });
    expect((await w.state(b.id))!.error).toMatch(/open too long/);
    const c = await w.start(NAS); await w.typed(c.id); await w.advance();
    await w.settle((await w.bindAsked()).id, { status: 'pending', lastError: 'connection bind failed (503): try later' });
    expect(await w.state(c.id)).toMatchObject({ state: 'binding', error: 'try later' });
  });

  it('gives up one under way when another is started or it is cancelled, and lets go of what was stored', async () => {
    const w = await world();
    const a = await w.start({ kind: 'files', provider: 'canopy.a3doc', label: 'a3doc' });
    const conn = await w.typed(a.id); await w.advance(); await w.bound({ codeUrl: 'https://login.example.com/mfa' }); await w.advance();
    const b = await w.start(NAS);
    expect((await w.pending('connection-unbind')).map((r) => r.payload)).toEqual([{ connectionId: conn }]);
    await w.maya.invoke('drive/cancel-connect', { id: b.id });
    expect((await w.advance()).connects.map((c) => c.state)).toEqual(['cancelled', 'cancelled']);
    w.clock.now += 11 * 60_000;
    expect((await w.advance()).connects).toEqual([]);
  });

  it('disconnects in one step', async () => {
    const w = await world();
    const { conn } = await w.connect(NAS, NAS_FOUND);
    await w.maya.invoke('drive/disconnect-source');
    expect(await w.source()).toBeNull();
    expect((await w.pending('connection-unbind')).map((r) => r.payload)).toEqual([{ connectionId: conn }]);
  });

  it('is for those who manage it, and one person never sees another’s', async () => {
    const w = await world();
    const { id } = await w.start(NAS);
    const editor = await w.person('member');
    for (const [operation, input] of [['drive/start-connect', NAS], ['drive/advance-connects', undefined], ['drive/disconnect-source', undefined], ['drive/change-mail-address', { action: 'request' }]] as const) {
      await expect(editor.invoke(operation, input), operation).rejects.toThrow();
    }
    const other = await w.person('owner');
    expect((await other.invoke<Advanced>('drive/advance-connects')).connects).toEqual([]);
    await expect(other.invoke('drive/cancel-connect', { id })).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('an inbox', () => {
  it('adds a source when the form is sent, and each account its own', async () => {
    const w = await world();
    const a = await w.connect(FEED, { backfillFrom: 'x', account: 'https://a.example.com/feed' });
    const b = await w.connect(FEED, { backfillFrom: 'x', account: 'https://b.example.com/feed' });
    expect(a.answer.connected).toEqual(['canopy.feed']);
    expect((await w.sources()).map((s) => [s.connection_id, s.state]).sort()).toEqual([[a.conn, 'active'], [b.conn, 'active']].sort());
  });

  it('refuses the same account twice, and takes the second away again', async () => {
    const w = await world();
    const a = await w.connect(FEED, { account: 'https://a.example.com/feed' });
    const b = await w.connect(FEED, { account: 'https://a.example.com/feed', accountLabel: 'Example news' });
    expect(b.answer.connects.find((c) => c.id === b.id)).toMatchObject({ state: 'failed', sourceId: null, error: expect.stringMatching(/^Example news is already connected/) });
    expect((await w.sources()).filter((s) => s.state === 'active').map((s) => s.connection_id)).toEqual([a.conn]);
    expect((await w.pending('connection-unbind')).map((r) => r.payload)).toEqual([{ connectionId: b.conn }]);
  });

  it('renews a source in place, and leaves it alone when that fails', async () => {
    const w = await world();
    const a = await w.connect(FEED, { account: 'https://a.example.com/feed' });
    const [held] = await w.sources();
    const renew = { ...FEED, sourceId: held!.id, again: true };
    const c = await w.start(renew); await w.typed(c.id, a.conn); await w.advance();
    await w.settle((await w.bindAsked()).id, { status: 'failed', lastError: 'no' });
    expect(await w.state(c.id)).toMatchObject({ state: 'failed', sourceId: held!.id });
    expect((await w.sources())[0]).toMatchObject({ id: held!.id, state: 'active' });
    const d = await w.connect(renew, { account: 'https://a.example.com/feed' }, a.conn);
    expect(d.answer.connects[0]).toMatchObject({ state: 'done', sourceId: held!.id });
    expect(await w.sources()).toHaveLength(1);
    const other = await w.person('owner');
    await expect(other.invoke('drive/start-connect', renew)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('lets the connection go when a source is disconnected', async () => {
    const w = await world();
    const a = await w.connect(FEED, { account: 'https://a.example.com/feed' });
    await w.maya.invoke('drive/remove-message-source', { sourceId: (await w.sources())[0]!.id });
    expect((await w.pending('connection-unbind')).map((r) => r.payload)).toEqual([{ connectionId: a.conn }]);
  });
});

it('asks for a mail address, and says how that went without ever naming it', async () => {
  const w = await world();
  const access = () => w.maya.invoke('drive/mail-access');
  expect(await access()).toMatchObject({ pending: false, error: null });
  const { id } = await w.maya.invoke<{ id: string }>('drive/change-mail-address', { action: 'request', allowlist: ['@example.com'] });
  expect(await access()).toMatchObject({ pending: true });
  await w.settle(id, { status: 'failed', lastError: 'mail-in address failed (409): A preview has no address.' });
  expect(await access()).toMatchObject({ pending: false, error: 'A preview has no address.' });
  await w.connect(NAS, NAS_FOUND);
  await expect(w.maya.invoke('drive/change-mail-address', { action: 'rotate' })).rejects.toMatchObject({ code: 'conflict' });
});
