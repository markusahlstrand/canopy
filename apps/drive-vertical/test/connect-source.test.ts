/**
 * Connecting a space to its source through the app's own routes, on the real drive with the real
 * bucket connector. Only the bucket and the platform (`fake-platform.ts`) are fake.
 */
import { afterEach, expect, it } from 'vitest';
import { Hono } from 'hono';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { problemResponse } from '@substrat-run/vertical-host';
import { driveManifest, driveModule } from '@canopy/scope-drive';
import { ROLES } from '@canopy/scope-drive/provision';
import { ACCESS, BUCKET, ENDPOINT, FakeS3, SECRET } from '../../../packages/connectors/s3/test/fake-s3';
import type { Connect } from '../src/connect-routes';
import { connectors } from '../src/connectors';
import { mountSource, type DriveSource } from '../src/source-routes';
import { fakePlatform } from './fake-platform';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const KEY = { endpoint: ENDPOINT, bucket: BUCKET, accessKeyId: ACCESS, secretAccessKey: SECRET, region: 'auto' };
const ACCOUNT = `${new URL(ENDPOINT).host}/${BUCKET}`;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'connect-source-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'src', name: 'Source' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  const [owner, member] = await Promise.all(['owner', 'member'].map(async (roleKey) => {
    const id = principalId.parse(ulid());
    await host.admin.assignRole(staff, { principalId: id, roleKey, node: { tenantId: t, scopeId: s } });
    return host.getScope(id, t, s);
  })) as [Awaited<ReturnType<typeof host.getScope>>, Awaited<ReturnType<typeof host.getScope>>];
  const platform = fakePlatform({ host, tenantId: t, definition: (p) => connectors.definition(p), fetch: new FakeS3().fetch });
  const app = new Hono();
  app.onError((e, c) => problemResponse(c, e));
  mountSource(app, async (c) => ({ scope: c.req.header('x-member') ? member : owner, relay: platform.relay(s) }));
  const start = (body: unknown, headers: Record<string, string> = {}) => app.request('/api/source/connects', { method: 'POST', headers, body: JSON.stringify(body) });
  const connects = async () => (await (await app.request('/api/source/connects')).json() as { connects: Connect[] }).connects;
  /** Follow one to where it ends, as the page does. */
  const follow = async (id: string) => { await connects(); await platform.drain(s); const done = (await connects()).find((c) => c.id === id)!; await platform.drain(s); return done; };
  const connect = async (body: object, secret?: Record<string, string>) => {
    const asked = await (await start(body)).json() as Connect;
    if (secret) await platform.fill(s, asked.id, secret);
    return follow(asked.id);
  };
  const source = async () => (await owner.invoke<{ source: DriveSource | null }>('drive/get-source')).source;
  const held = async () => platform.held.get((await source())!.connectionId)!;
  return { app, platform, scope: s, start, connects, connect, source, held };
}
const S3 = { provider: 'canopy.s3', folder: '/Shared/ ', backup: ['Papers', ' Photos/2026 '] };

it('connects a bucket with what is typed into the platform’s form, and what is chosen here', async () => {
  const w = await world();
  const res = await w.start(S3);
  expect(res.status).toBe(201);
  const asked = await res.json() as Connect;
  expect(asked).toMatchObject({ state: 'form', formUrl: expect.stringContaining(`/connect-credential/`) });
  await w.platform.fill(w.scope, asked.id, KEY);
  expect((await w.connects())[0]).toMatchObject({ state: 'binding', formUrl: null });
  await w.platform.drain(w.scope);
  expect((await w.connects())[0]).toMatchObject({ state: 'done' });
  expect(await w.source()).toMatchObject({ provider: 'canopy.s3', account: ACCOUNT, folder: 'Shared', canUpload: true });
  expect((await w.held()).options).toMatchObject({ folder: 'Shared', backup: ['Papers', 'Photos/2026'] });
  expect(w.platform.calls.at(-1)).toMatchObject({ path: '/internal/connections/sync', body: { provider: 'canopy.s3' } });
  expect(JSON.stringify([w.platform.calls, await w.connects()])).not.toContain(SECRET);
});

it('copies nothing unless asked, and never everything by leaving it out', async () => {
  const w = await world();
  await w.connect({ provider: 'canopy.s3' }, KEY);
  expect((await w.held()).options).toMatchObject({ backup: [] });
  await w.connect({ provider: 'canopy.s3', stored: true, folder: '', backup: ['Papers'] });
  await w.connect({ provider: 'canopy.s3', stored: true, folder: 'Shared' });
  expect((await w.held()).options).toMatchObject({ folder: 'Shared', backup: ['Papers'] });
});

it('gives the bucket a new key in place, and leaves everything as it is when the key is refused', async () => {
  const w = await world();
  await w.connect(S3, KEY);
  const before = await w.source();
  expect(await w.connect({ ...S3, again: true }, KEY)).toMatchObject({ state: 'done' });
  expect((await w.source())!.connectionId).toBe(before!.connectionId);
  expect(await w.connect(S3, { ...KEY, secretAccessKey: 'wrong' })).toMatchObject({ state: 'failed', error: expect.stringContaining('nothing was saved') });
  expect((await w.source())!.connectionId).toBe(before!.connectionId);
  expect(w.platform.calls.some((c) => c.path === 'connection-unbind')).toBe(false);
});

it('replaces the source only once the new one is bound, and then lets the old one go', async () => {
  const w = await world();
  await w.connect(S3, KEY);
  const before = await w.source();
  expect(await w.connect({ provider: 'canopy.s3', folder: 'Other' }, KEY)).toMatchObject({ state: 'done' });
  expect((await w.source())!.connectionId).not.toBe(before!.connectionId);
  expect(w.platform.calls.filter((c) => c.path === 'connection-unbind').map((c) => c.body.connectionId)).toEqual([before!.connectionId]);
});

it('is for whoever manages the space, and refuses what no connector here is', async () => {
  const w = await world();
  expect((await w.start(S3, { 'x-member': '1' })).status).toBe(403);
  expect((await w.start({ provider: 'canopy.elsewhere' })).status).toBe(400);
  expect((await w.start({ provider: 'canopy.s3', stored: true })).status).toBe(409);
  expect(await w.platform.pending(w.scope)).toEqual([]);
});

it('gives up one under way when asked to', async () => {
  const w = await world();
  const asked = await (await w.start(S3)).json() as Connect;
  expect((await w.app.request(`/api/source/connects/${asked.id}`, { method: 'DELETE' })).status).toBe(204);
  expect(await w.connects()).toMatchObject([{ state: 'cancelled', formUrl: null }]);
});
