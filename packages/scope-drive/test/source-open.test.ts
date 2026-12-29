import { afterEach, expect, it } from 'vitest';
import './connectors.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId, type SourceReadProof } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { driveManifest, driveModule, driveOperations, DRIVE_PERM, OPEN_FROM_SOURCE } from '../src/index.js';
import { ROLES } from '../src/provision.js';

const C = 'connection';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function world(provider = 'canopy.s3', folder = '') {
  const dir = mkdtempSync(join(tmpdir(), 'source-open-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  const [owner, source, viewer, stranger] = Array.from({ length: 4 }, () => principalId.parse(ulid())) as [never, never, never, never];
  await host.admin.createTenant(staff, { id: t, slug: 'open', name: 'Open' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  for (const [p, roleKey] of [[owner, 'owner'], [source, 'owner'], [viewer, 'viewer']] as const) {
    await host.admin.assignRole(staff, { principalId: p, roleKey, node: { tenantId: t, scopeId: s } });
  }
  await host.admin.grant(staff, { principalId: source, permission: DRIVE_PERM.landSource, node: { tenantId: t, scopeId: s }, grantedBy: source });
  const as = (p: never) => host.getScope(p, t, s);
  const human = await as(owner), reader = await as(viewer), outsider = await as(stranger), connector = await as(source);
  await human.invoke('drive/record-source', { provider, connectionId: C, account: 'nas/films', folder, canUpload: true });
  /** A file the connector found and did not copy. */
  const land = async (itemId: string, path: string, over: object = {}) => (await connector.invoke<{ entity?: { entityId: string } }>('drive/land-source-change', {
    change: 'upsert', connectionId: C, itemId, kind: 'file', path, name: path.split('/').at(-1)!, previousPath: null, size: 1024 ** 3, contentType: 'video/mp4', lastModifiedAt: null, webUrl: null, content: null, ...over,
  })).entity?.entityId ?? '';
  const landFolder = (itemId: string, path: string) => land(itemId, path, { kind: 'folder', size: null, contentType: null });
  const open = (entityId: string, who = reader, inline = true) => who.invoke<SourceReadProof>(OPEN_FROM_SOURCE, { entityId, inline });
  const redeem = (p: SourceReadProof) => host.sourceReadRedeemLocal(s, { tenantId: t, scopeId: s, proof: p.proof, provider: p.provider, connectionId: p.connectionId, itemId: p.itemId });
  return { human, reader, outsider, land, landFolder, open, redeem };
}

it('proves that a person who may read the file may, for one link', async () => {
  const w = await world();
  await w.landFolder('Padel/', 'Padel');
  const film = await w.land('Padel/Film.mp4', 'Padel/Film.mp4');
  const proof = await w.open(film);
  expect(proof).toMatchObject({ provider: 'canopy.s3', connectionId: C, itemId: 'Padel/Film.mp4', entity: { entityType: 'file', entityId: film }, audience: 'browser' });
  expect(await w.redeem(proof)).toMatchObject({ inline: true });
  await expect(w.redeem(proof)).rejects.toThrow('no live proof');
});

it('gives nothing to anyone else, nor for a file that is in the trash or not there', async () => {
  const w = await world(), film = await w.land('Film.mp4', 'Film.mp4');
  await expect(w.open(film, w.outsider)).rejects.toThrow(/denied|drive:read/i);
  await expect(w.open('gone')).rejects.toThrow();
  await w.land('Film.mp4', 'Film.mp4', { change: 'delete', reason: 'deleted' });
  await expect(w.open(film)).rejects.toThrow('file not found');
  await expect(w.open(film, w.human)).rejects.toThrow('file not found');
});

it('names a file by where it is in the connected folder, also once it has moved', async () => {
  const w = await world('canopy.s3', 'nas/family'), film = await w.land('nas/family/Film.mp4', 'Film.mp4');
  expect((await w.open(film)).itemId).toBe('Film.mp4');
  await w.landFolder('nas/family/Padel/', 'Padel');
  // Moved at the storage: it keeps the id it was first found under.
  await w.land('nas/family/Film.mp4', 'Padel/March.mp4', { previousPath: 'Film.mp4' });
  expect((await w.open(film)).itemId).toBe('Padel/March.mp4');
});

it('says what to do about a name no link can be made for', async () => {
  const w = await world();
  // Two characters for one letter, as a Mac may write it.
  const film = await w.land('Cafe\u0301.mp4', 'Cafe\u0301.mp4');
  await expect(w.open(film)).rejects.toThrow('Give it a simpler name');
});

it('is only for a source that opens its files', async () => {
  const w = await world('canopy.a3doc'), film = await w.land('9', 'Film.mp4');
  await expect(w.open(film)).rejects.toThrow("can't be opened from where it is kept");
});

it('is no tool of an assistant and has no address of its own', () => {
  const op = driveOperations[OPEN_FROM_SOURCE] as { mcp?: unknown; http?: unknown };
  expect(op.mcp).toBe(false);
  expect(op.http).toBeUndefined();
});
