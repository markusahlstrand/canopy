/// <reference types="node" />
/** Viewers through the real `/api/mcp` and the app's own routes, against the real drive module: who may give network access. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid, type ScopeStub } from '@substrat-run/kernel';
import { problemResponse } from '@substrat-run/vertical-host';
import { driveManifest, driveModule } from '@canopy/scope-drive';
import { ROLES } from '@canopy/scope-drive/provision';
import { driveOperations } from '@canopy/scope-drive/spec/model';
import { calledByAssistant } from '../src/assistant-caller';
import { assistantAccess, mountAssistantMcp, type AssistantDirectory } from '../src/assistant-mcp';
import { mountViewers } from '../src/viewer-routes';

const read = [{ kind: 'item:read' }];
const reach = [...read, { kind: 'net:fetch', hosts: ['cdn.example.com'] }];
const manifest = (id: string, capabilities: object[] = read) => ({ id, name: 'Plans', version: '1', capabilities, contributes: { viewers: [{ id: 'plan', match: ['.plan'] }] } });
type Row = { id: string; plugin_id: string; updated_at: string; enabled: number; granted_capabilities: string };

/** The issuer's answer as the platform gives it: the session cookie first, else the bearer token. */
const subjectOf = async (headers: Headers) =>
  /(^|;\s*)session=ada\b/.test(headers.get('cookie') ?? '') || headers.get('authorization') === 'Bearer ada' ? { sub: 'ada' } : null;

async function world(dir: string) {
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid()), ada = principalId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'v', name: 'V' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionBlobStore(staff, { tenantId: t, vertical: 'drive', binding: 'BLOBS' });
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  await host.admin.assignRole(staff, { principalId: ada, roleKey: 'owner', node: { tenantId: t, scopeId: s } });
  const scope = await host.getScope(ada, t, s), files = await host.attachments(ada, t, s);
  const entity = (id: string) => ({ entityType: 'plugin_install', entityId: id });

  const app = new Hono();
  app.onError((err, c) => problemResponse(c, err));
  mountViewers(app, async (c) => {
    if (!await subjectOf(c.req.raw.headers)) return null;
    return {
      assistant: await calledByAssistant(c.req.raw.headers, subjectOf),
      invoke: (operation, input) => scope.invoke(operation, input),
      store: async (id, name, body) => (await files.upload({ entity: entity(id), filename: name, contentType: 'application/octet-stream', visibility: 'internal', body })).id,
      stored: async (id) => (await files.list(entity(id))).map((a) => a.id),
      open: (ref) => files.openStream(ref), discard: (ref) => files.remove(ref), verify: async () => null,
    };
  });
  const directory: AssistantDirectory = {
    listSites: async () => [{ slug: 'home', name: 'Home', scopeId: s }], resolveSiteScope: async (slug) => (slug === 'home' ? s : null),
    principalIn: async (_s, sub) => (sub === 'ada' ? ada : null), settings: async () => null, scopeAs: async () => scope,
    uploadsAs: async () => { throw new Error('unexpected upload'); },
    saveUploadLink: async () => ({ error: 'limit' }), inboxAccess: async () => null, inboxOf: async () => null, saveUploadFolderLink: async () => ({ error: 'limit' }),
  };
  mountAssistantMcp(app, driveOperations, async (_c, headers) => ({
    access: assistantAccess(directory, (await subjectOf(headers))!.sub, async () => new Response('{}')),
    ids: { tenantId: t, scopeId: s } as Pick<ScopeStub, 'tenantId' | 'scopeId'>,
  }));
  const tool = async (name: string, args: object) => {
    const res = await app.request('https://drive.example/api/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ada' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { space: 'home', ...args } } }),
    });
    const { result } = await res.json() as { result: { isError?: boolean; content: { text: string }[] } };
    return { refused: result.isError === true, text: result.content[0]!.text };
  };
  const put = (path: string, body: object, headers: Record<string, string>) => app.request(`https://drive.example${path}`, { method: 'PUT', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const rows = async () => (await scope.invoke<{ plugins: Row[] }>('drive/list-plugins', {})).plugins;
  return { tool, put, rows, scope };
}

let dir: string;
let w: Awaited<ReturnType<typeof world>>;
beforeAll(async () => { dir = mkdtempSync(join(tmpdir(), 'assistant-viewers-')); w = await world(dir); }, 60_000);
beforeEach(async () => { for (const { id } of await w.rows()) await w.scope.invoke('drive/remove-plugin', { id }); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const COOKIE = { cookie: 'session=ada' }, TOKEN = { authorization: 'Bearer ada' };

describe('who a request comes from', () => {
  it('is the app when it has the person’s session, and an assistant when only a token says who it is', async () => {
    const by = (headers: Record<string, string>) => calledByAssistant(new Headers(headers), subjectOf);
    expect(await by(COOKIE)).toBe(false);
    expect(await by(TOKEN)).toBe(true);
    // Signed in as a person is what counts, so a cookie that opens nothing does not make a token the app.
    expect(await by({ ...TOKEN, cookie: 'session=expired' })).toBe(true);
    expect(await by({ ...TOKEN, ...COOKIE })).toBe(false);
  });
});

describe('a viewer with network access, through an assistant', () => {
  it.each([
    ['plain', {}],
    ['for the whole space', { forSpace: true }],
    ['approving it itself', { acceptCapabilities: reach }],
    ['approving it itself for the whole space', { acceptCapabilities: reach, forSpace: true }],
  ])('is refused and says where to add it: %s', async (_name, more) => {
    const { refused, text } = await w.tool('drive_save-plugin', { manifest: manifest('far', reach), source: 'code', expectedRevision: null, ...more });
    expect(refused).toBe(true);
    expect(text).toContain('Settings → Viewers');
    expect(await w.rows()).toEqual([]);
  });

  it('is refused as an update too, of one without it and of one already approved', async () => {
    const plain = await w.scope.invoke<Row>('drive/save-plugin', { manifest: manifest('near'), source: 'code', expectedRevision: null });
    const approved = await w.scope.invoke<Row>('drive/save-plugin', { manifest: manifest('far', reach), source: 'code', expectedRevision: null, acceptCapabilities: reach });
    for (const [id, row] of [['near', plain], ['far', approved]] as const)
      expect((await w.tool('drive_save-plugin', { manifest: manifest(id, reach), source: 'other', expectedRevision: row.updated_at, acceptCapabilities: reach })).text).toContain('Settings → Viewers');
    // What was approved stays, and the assistant may still choose, turn off and turn on.
    expect((await w.tool('drive_use-viewer', { id: approved.id, kinds: ['.plan'] })).refused).toBe(false);
    for (const enabled of [false, true]) expect((await w.tool('drive_toggle-plugin', { id: approved.id, enabled })).refused).toBe(false);
    expect((await w.rows()).map((r) => [r.plugin_id, JSON.parse(r.granted_capabilities)])).toEqual([['far', reach], ['near', read]]);
  });

  it('is refused by the routes of the app as well when only a token is given', async () => {
    const body = { manifest: manifest('far', reach), source: 'code', expectedRevision: null, acceptCapabilities: reach };
    for (const path of ['/api/viewers', '/api/plugins']) {
      const res = await w.put(path, body, TOKEN);
      expect(res.status).toBe(403);
      expect(await res.text()).toContain('Settings → Viewers');
      expect(await w.rows()).toEqual([]);
      // The person, in the app: not without the approval, and then with it.
      expect((await w.put(path, { ...body, acceptCapabilities: undefined }, COOKIE)).status).toBe(409);
      expect((await w.put(path, body, COOKIE)).status).toBe(200);
      for (const row of await w.rows()) await w.scope.invoke('drive/remove-plugin', { id: row.id });
    }
  });
});

it('adds and updates a viewer without network access through an assistant as before', async () => {
  const added = await w.tool('drive_save-plugin', { manifest: manifest('near'), source: 'code', expectedRevision: null });
  expect(added.refused).toBe(false);
  const { updated_at } = JSON.parse(added.text) as Row;
  const saves = [...read, { kind: 'item:write' }];
  expect((await w.tool('drive_save-plugin', { manifest: manifest('near', saves), source: 'newer', expectedRevision: updated_at, acceptCapabilities: saves })).refused).toBe(false);
  expect((await w.tool('drive_save-plugin', { manifest: manifest('near-all'), source: 'code', expectedRevision: null, forSpace: true })).refused).toBe(false);
  expect(await w.rows()).toHaveLength(2);
});
