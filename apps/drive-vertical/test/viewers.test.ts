/// <reference types="node" />
/** Viewers of one's own through their routes, against the REAL drive module: whose they are, where the code lies, what is left. */
import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId, type PrincipalId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { driveManifest, driveModule } from '@canopy/scope-drive';
import { ROLES } from '../src/provision';
import { mountViewers, type InstalledRow } from '../src/viewer-routes';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const manifest = (id = 'shed-plans', more: object = {}) => ({
  id, name: 'Shed plans', version: '1', capabilities: [{ kind: 'item:read' }], contributes: { viewers: [{ id: 'plan', match: ['.shed'] }] }, ...more,
});
const code = (n = 1) => `export default () => ${n}`;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'viewers-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'v', name: 'V' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionBlobStore(staff, { tenantId: t, vertical: 'drive', binding: 'BLOBS' });
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  const people = new Map<string, PrincipalId>();
  for (const [name, role] of [['ada', 'owner'], ['eve', 'editor'], ['vic', 'viewer']] as const) {
    const p = principalId.parse(ulid());
    people.set(name, p);
    await host.admin.assignRole(staff, { principalId: p, roleKey: role, node: { tenantId: t, scopeId: s } });
  }
  const app = new Hono();
  app.onError((e, c) => c.json({ message: e.message }, e instanceof HTTPException ? e.status : ((e as { code?: string }).code === 'forbidden' || /permission|denied/i.test(e.message) ? 403 : 409)));
  const entity = (id: string) => ({ entityType: 'plugin_install', entityId: id });
  mountViewers(app, async (c) => {
    const who = people.get(c.req.header('x-who') ?? '');
    if (!who) return null;
    const scope = await host.getScope(who, t, s), files = await host.attachments(who, t, s);
    return {
      assistant: false,
      invoke: (operation, input) => scope.invoke(operation, input),
      store: async (id, name, body) => (await files.upload({ entity: entity(id), filename: name, contentType: 'application/octet-stream', visibility: 'internal', body })).id,
      stored: async (id) => (await files.list(entity(id))).map((a) => a.id),
      open: (ref) => files.openStream(ref),
      discard: (ref) => files.remove(ref),
      verify: async (token) => (token === 'signed' ? { kind: 'github', ref: 'ada/shed@main', resolved: 'abc' } : null),
    };
  });
  const as = (who: string) => {
    const call = (path: string, init: RequestInit = {}) => app.request(path, { ...init, headers: { 'x-who': who } });
    return {
      call,
      keep: (body: object) => call('/api/viewers', { method: 'PUT', body: JSON.stringify(body) }),
      list: async () => (await (await host.getScope(people.get(who)!, t, s)).invoke<{ plugins: (InstalledRow & { used_for_json: string; granted_capabilities: string; source_kind: string; source_ref: string })[] }>('drive/list-plugins', {})).plugins,
      invoke: async <T,>(op: string, input: object) => (await host.getScope(people.get(who)!, t, s)).invoke<T>(op, input),
      stored: async (id: string) => (await (await host.attachments(people.get(who)!, t, s)).list(entity(id))).length,
    };
  };
  return { as, host };
}
const read = [{ kind: 'item:read' }];

describe('a viewer of one’s own', () => {
  it('is kept with its code in the store, fetched by its fingerprint and taken away with its bytes', async () => {
    const { as } = await world();
    const ada = as('ada');
    const large = `${code()} // ${'å'.repeat(400_000)}`;
    const kept = await ada.keep({ manifest: manifest(), source: large, acceptCapabilities: read });
    expect(kept.status).toBe(200);
    const { id, source_sha256: sha, updated_at } = await kept.json() as InstalledRow;
    expect(sha).toBe(createHash('sha256').update(large).digest('hex'));

    const got = await ada.call(`/api/plugins/${id}/code/${sha}`);
    expect(await got.text()).toBe(large);
    // Its address never answers anything else, and the page it lies beside cannot run it.
    expect(got.headers.get('cache-control')).toContain('immutable');
    expect(got.headers.get('content-type')).toContain('text/plain');
    expect(got.headers.get('x-content-type-options')).toBe('nosniff');

    // A new version takes the place of the old one, and what it is used for stays.
    await ada.invoke('drive/use-viewer', { id, kinds: ['.shed'] });
    expect((await ada.keep({ manifest: manifest(), source: code(2), acceptCapabilities: read, expectedRevision: null })).status).toBe(409);
    expect((await ada.keep({ manifest: manifest(), source: code(2), acceptCapabilities: read, expectedRevision: updated_at })).status).toBe(200);
    expect(await ada.stored(id)).toBe(1);
    const [row] = await ada.list();
    expect(row).toMatchObject({ id, used_for_json: '[".shed"]' });
    expect((await ada.call(`/api/plugins/${id}/code/${sha}`)).status).toBe(404);
    expect(await (await ada.call(`/api/plugins/${id}/code/${row!.source_sha256}`)).text()).toBe(code(2));

    expect((await ada.call(`/api/plugins/${id}`, { method: 'DELETE' })).status).toBe(200);
    expect(await ada.list()).toEqual([]);
    expect(await ada.stored(id)).toBe(0);
  });

  it('may save only when it was let, and that can be taken back', async () => {
    const { as } = await world();
    const ada = as('ada');
    const asks = manifest('shed-plans', { capabilities: [{ kind: 'item:read' }, { kind: 'item:write' }] });
    const granted = async () => (JSON.parse((await ada.list())[0]!.granted_capabilities) as { kind: string }[]).map((c) => c.kind);
    // Everything else it asks for must be agreed to.
    expect((await ada.keep({ manifest: manifest('other', { capabilities: [{ kind: 'item:read' }, { kind: 'net:fetch', hosts: ['a.example'] }] }), source: code(), acceptCapabilities: read })).status).toBe(409);
    expect((await ada.keep({ manifest: manifest(), source: code(), acceptCapabilities: asks.capabilities })).status).toBe(409);
    const { id, updated_at } = await (await ada.keep({ manifest: asks, source: code(), acceptCapabilities: read })).json() as InstalledRow;
    expect(await granted()).toEqual(['item:read']);
    await ada.invoke('drive/use-viewer', { id, kinds: ['.shed'], maySave: true });
    expect(await granted()).toEqual(['item:read', 'item:write']);
    // Choosing what it is used for says nothing about saving.
    await ada.invoke('drive/use-viewer', { id, kinds: [] });
    expect(await granted()).toEqual(['item:read', 'item:write']);
    await ada.invoke('drive/use-viewer', { id, kinds: [], maySave: false });
    expect(await granted()).toEqual(['item:read']);
    await ada.keep({ manifest: manifest(), source: code(2), acceptCapabilities: read, expectedRevision: updated_at });
    await expect(ada.invoke('drive/use-viewer', { id, kinds: [], maySave: true })).rejects.toThrow('does not ask to save');
  });

  it('is its owner’s alone, and takes the right to add files', async () => {
    const { as } = await world();
    const { id, source_sha256 } = await (await as('ada').keep({ manifest: manifest(), source: code(), acceptCapabilities: read })).json() as InstalledRow;
    expect((await as('eve').call(`/api/plugins/${id}/code/${source_sha256}`)).status).toBe(404);
    expect((await as('eve').call(`/api/plugins/${id}`, { method: 'DELETE' })).ok).toBe(false);
    await expect(as('eve').invoke('drive/use-viewer', { id, kinds: ['.pdf'] })).rejects.toThrow();
    // The same viewer of hers is one more, and neither touches the other.
    expect((await as('eve').keep({ manifest: manifest(), source: code(3), acceptCapabilities: read })).status).toBe(200);
    expect(await (await as('ada').call(`/api/plugins/${id}/code/${source_sha256}`)).text()).toBe(code());
    expect((await as('vic').keep({ manifest: manifest(), source: code(), acceptCapabilities: read })).ok).toBe(false);
    expect((await as('nobody').call('/api/viewers', { method: 'PUT', body: '{}' })).status).toBe(401);
  });

  it('asks for what it may do, is no larger than allowed, and leaves nothing when refused', async () => {
    const { as } = await world();
    const ada = as('ada');
    const reaching = manifest('far', { capabilities: [{ kind: 'item:read' }, { kind: 'net:fetch', hosts: ['cdn.example.com'] }] });
    expect((await ada.keep({ manifest: reaching, source: code(), acceptCapabilities: read })).status).toBe(409);
    expect((await ada.keep({ manifest: { ...manifest(), contributes: {} }, source: code(), acceptCapabilities: read })).ok).toBe(false);
    expect((await ada.keep({ manifest: manifest(), source: 'x'.repeat(5_000_001), acceptCapabilities: read })).status).toBe(413);
    expect((await ada.keep({ manifest: manifest(), source: ' ', acceptCapabilities: read })).status).toBe(400);
    expect((await ada.call('/api/viewers', { method: 'PUT', body: 'not json' })).status).toBe(400);
    expect(await ada.list()).toEqual([]);
  });

  it('names the site it came from only when the server read it there', async () => {
    const { as } = await world();
    const ada = as('ada');
    const claimed = { kind: 'github', ref: 'known/good@main', resolved: 'x' };
    await ada.keep({ manifest: manifest('a1'), source: code(), acceptCapabilities: read, provenance: claimed });
    await ada.keep({ manifest: manifest('a2'), source: code(), acceptCapabilities: read, provenance: claimed, importToken: 'signed' });
    await ada.keep({ manifest: manifest('a3'), source: code(), acceptCapabilities: read, provenance: { kind: 'zip', ref: 'shed.zip', resolved: '' } });
    expect((await ada.list()).map((r) => [r.source_kind, r.source_ref])).toEqual([['inline', 'A file you chose'], ['github', 'ada/shed@main'], ['zip', 'shed.zip']]);
  });

  it('is the only one used for a kind of file', async () => {
    const { as } = await world();
    const ada = as('ada');
    const ids: string[] = [];
    for (const id of ['a1', 'a2']) ids.push(((await (await ada.keep({ manifest: manifest(id), source: code(), acceptCapabilities: read })).json()) as InstalledRow).id);
    await ada.invoke('drive/use-viewer', { id: ids[0], kinds: ['.pdf', '.md'] });
    await ada.invoke('drive/use-viewer', { id: ids[1], kinds: ['.pdf', 'image/heic'] });
    expect((await ada.list()).map((r) => r.used_for_json)).toEqual(['[".md"]', '[".pdf","image/heic"]']);
    await expect(ada.invoke('drive/use-viewer', { id: ids[1], kinds: ['*'] })).rejects.toThrow();
  });

  it('saved by version 1 with its code in the row is fetched the same way', async () => {
    const { as } = await world();
    const ada = as('ada');
    const { id } = await ada.invoke<{ id: string }>('drive/save-plugin', { manifest: manifest(), source: code(7), expectedRevision: null });
    const [row] = await ada.list();
    expect(await (await ada.call(`/api/plugins/${id}/code/${row!.source_sha256}`)).text()).toBe(code(7));
  });
});
