/** Memory over `/api/mcp`, against the real drive module: what Claude reads when asked about a person. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid, type ScopeStub } from '@substrat-run/kernel';
import { driveManifest, driveModule, DRIVE_PERM, ROOT_FOLDER_ID } from '@canopy/scope-drive';
import { ROLES } from '@canopy/scope-drive/provision';
import { driveOperations, type GraphClaim } from '@canopy/scope-drive/spec/model';
import { assistantAccess, ASSISTANT_INSTRUCTIONS, mountAssistantMcp, type AssistantDirectory } from '../src/assistant-mcp';

const PERSONNUMMER = '811218-9876';
const READS = ['drive_graph-entities', 'drive_graph-entity', 'drive_file-graph', 'drive_graph-suggestions'];
const WRITES = ['drive_decide-graph-claims', 'drive_correct-graph-fact', 'drive_manage-address-aliases', 'drive_remove-graph-entity', 'drive_merge-graph-entities'];

/**
 * Four spaces. Ada owns `home` and `cabin` and was a member of `gone`, which no longer opens;
 * `secret` is Bo's alone. Cy may read one folder of `home` and nothing else.
 */
async function world(dir: string) {
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid());
  const people = { ada: principalId.parse(ulid()), bo: principalId.parse(ulid()), cy: principalId.parse(ulid()) };
  const scopes = { home: scopeId.parse(ulid()), cabin: scopeId.parse(ulid()), secret: scopeId.parse(ulid()) };
  const gone = scopeId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'g', name: 'G' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  for (const s of Object.values(scopes)) {
    await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
    await host.admin.activateScope(staff, t, s);
  }
  await host.provisionBlobStore(staff, { tenantId: t, vertical: 'drive', binding: 'BLOBS' });
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  const bound: Record<string, Partial<Record<keyof typeof people, string>>> = {
    [scopes.home]: { ada: people.ada, cy: people.cy }, [scopes.cabin]: { ada: people.ada }, [scopes.secret]: { bo: people.bo }, [gone]: { ada: people.ada },
  };
  for (const [who, s] of [[people.ada, scopes.home], [people.ada, scopes.cabin], [people.bo, scopes.secret]] as const)
    await host.admin.assignRole(staff, { principalId: who, roleKey: 'owner', node: { tenantId: t, scopeId: s } });

  const space = async (s: typeof scopes.home, owner: typeof people.ada) => {
    const human = await host.getScope(owner, t, s);
    const bytes = await host.attachments(owner, t, s);
    let n = 0;
    /** A document that says `claims` about `name`, decided as asked. */
    const says = async (name: string, claims: Record<string, string>, over: {
      type?: string; decision?: 'accept' | 'suggest'; date?: string; replace?: boolean; file?: string;
    } = {}) => {
      const file = over.file ?? `doc-${n++}.txt`;
      const { id } = await human.invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name: file });
      const a = await bytes.upload({ entity: { entityType: 'file', entityId: id }, filename: file, contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode('x') });
      const { current_version_id: versionId } = await human.invoke<{ current_version_id: string }>('drive/record-version', { fileId: id, location: { source: 'blob', blobRef: a.id } });
      await human.invoke('drive/record-graph-suggestions', { fileId: id, versionId, extractedBy: 'model', validTime: over.date ?? '2026-03-01',
        entities: [{ ref: 'e', type: over.type ?? 'Person', name }],
        claims: Object.entries(claims).map(([predicate, value]) => ({ subject: 'e', predicate, object: { value }, quote: `${name}: ${value}` })) });
      const read = async () => (await human.invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId: id })).claims;
      const open = (await read()).filter((c) => c.status === 'suggested');
      if (over.decision !== 'suggest' && open.length) await human.invoke('drive/decide-graph-claims', {
        fileId: id, claimIds: open.map((c) => c.id), decision: 'accept',
        ...(over.replace ? { replaceCurrent: true, expected: open.map((c) => c.reviewToken) } : {}) });
      const subject = (await read())[0]!.subject;
      return { fileId: id, versionId, entityId: subject.kind === 'entity' ? subject.entity.id : '' };
    };
    return { human, says };
  };
  const home = await space(scopes.home, people.ada);
  const cabin = await space(scopes.cabin, people.ada);
  const secret = await space(scopes.secret, people.bo);
  const shared = await home.human.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Shared' });
  await host.admin.grant(staff, { principalId: people.cy, permission: DRIVE_PERM.read, node: { tenantId: t, scopeId: scopes.home },
    entity: { entityType: 'folder', entityId: shared.id }, grantedBy: people.ada });

  const registry = [
    { slug: 'home', name: 'Home', scopeId: scopes.home as string }, { slug: 'cabin', name: 'Cabin', scopeId: scopes.cabin as string },
    { slug: 'secret', name: 'Secret', scopeId: scopes.secret as string }, { slug: 'gone', name: 'Old flat', scopeId: gone as string },
  ];
  const opened: string[] = [];
  const directory: AssistantDirectory = {
    listSites: async () => registry,
    resolveSiteScope: async (slug) => registry.find((s) => s.slug === slug)?.scopeId ?? null,
    principalIn: async (s, sub) => bound[s]?.[sub as keyof typeof people] ?? null,
    settings: async () => null,
    scopeAs: async (p, s) => { opened.push(s); return host.getScope(principalId.parse(p), t, scopeId.parse(s)); },
    uploadsAs: async () => { throw new Error('unexpected upload'); },
    saveUploadLink: async () => ({ error: 'limit' }), inboxAccess: async () => null, inboxOf: async () => null, saveUploadFolderLink: async () => ({ error: 'limit' }),
  };
  const app = new Hono();
  mountAssistantMcp(app, driveOperations, async (_c, headers) => ({
    access: assistantAccess(directory, headers.get('authorization')!.slice(7), async () => new Response('{}')),
    ids: { tenantId: t, scopeId: scopes.home } as Pick<ScopeStub, 'tenantId' | 'scopeId'>,
  }));
  const rpc = async (method: string, params: unknown = {}, who = 'ada') => (await app.request('https://drive.example/api/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${who}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })).json() as Promise<any>;
  const tool = async (name: string, args: object, who = 'ada') => {
    const { result } = await rpc('tools/call', { name, arguments: args }, who);
    const text = result.content[0].text as string;
    return { isError: result.isError === true, text, value: result.isError ? null : JSON.parse(text) };
  };
  const search = (query: string, args: object = {}, who = 'ada') => tool('drive_search-memory', { query, ...args }, who);
  return { home, cabin, secret, scopes, opened, rpc, tool, search };
}

let dir: string;
let w: Awaited<ReturnType<typeof world>>;
beforeAll(async () => { dir = mkdtempSync(join(tmpdir(), 'assistant-memory-')); w = await world(dir); }, 60_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const names = (found: { value: { matches: { name: string }[] } }) => found.value.matches.map((m) => m.name);

describe('the Memory tools', () => {
  it('are listed with when to use them, and all but the search need a space', async () => {
    const tools = new Map(((await w.rpc('tools/list')).result.tools as any[]).map((t) => [t.name, t]));
    for (const name of [...READS, ...WRITES]) {
      expect(tools.get(name)?.inputSchema.required, name).toContain('space');
      expect(tools.get(name).description, name).toMatch(/Memory/);
    }
    for (const name of WRITES) expect(tools.get(name).description, name).toMatch(/Only when the person asks/);
    const search = tools.get('drive_search-memory');
    expect(search.inputSchema.required).toEqual(['query']);
    expect(search.annotations.readOnlyHint).toBe(true);
    expect(search.description).toMatch(/^Start here/);
    expect(tools.has('drive_find-in-memory')).toBe(false);
  });

  it('come with instructions to look in Memory before the files', async () => {
    const init = await w.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    expect(init.result.instructions).toBe(ASSISTANT_INSTRUCTIONS);
    expect(init.result.instructions).toMatch(/drive_search-memory before searching files/);
    expect(init.result.instructions).toMatch(/`alsoWrittenAs`.*not other values/);
  });
});

describe('drive_search-memory', () => {
  it('finds a person\'s accepted address by name, part of it, and without accents, with its document', async () => {
    const doc = await w.home.says('Éna Bröök', { address: 'Elm Street 4, 12345 Fernby' }, { date: '2026-02-03', file: 'lease.txt' });
    for (const query of ['Éna Bröök', 'ena', 'BROOK', 'roo']) {
      const { value, text } = await w.search(query);
      expect(value.matches, query).toEqual([{
        space: { slug: 'home', name: 'Home' }, id: doc.entityId, type: 'Person', name: 'Éna Bröök',
        accepted: [{ status: 'accepted', predicate: 'address', value: 'Elm Street 4, 12345 Fernby', documents: 1,
          sources: [{ fileId: doc.fileId, name: 'lease.txt', documentDate: '2026-02-03', recordedAt: expect.any(String) }] }],
        suggested: [], earlier: [],
      }]);
      expect(text).not.toMatch(/token|revision|rank/i);
    }
    expect((await w.search('Nobody Here')).value.matches).toEqual([]);
  });

  it('finds a person by the name of one merged into them', async () => {
    const kept = await w.home.says('Mara Field', { address: 'Oak Road 1, 12345 Fernby' });
    const other = await w.home.says('Margareta Lindqvist', { email: 'mara@example.org' });
    expect((await w.tool('drive_merge-graph-entities', { space: 'home', entityId: kept.entityId, mergeIds: [other.entityId] })).isError).toBe(false);
    const { value } = await w.search('margareta');
    expect(value.matches).toMatchObject([{ id: kept.entityId, name: 'Mara Field', foundAs: 'Margareta Lindqvist' }]);
    expect(value.matches[0].accepted.map((f: any) => f.value)).toEqual(['mara@example.org', 'Oak Road 1, 12345 Fernby']);
  });

  it('marks a suggested and an earlier address as what they are', async () => {
    await w.home.says('Tove Marsh', { address: 'Birch Lane 2, 12345 Fernby' }, { date: '2021-01-01' });
    await w.home.says('Tove Marsh', { address: 'Cedar Way 8, 12345 Fernby' }, { date: '2025-01-01', replace: true });
    await w.home.says('Tove Marsh', { address: 'Pine Hill 5, 12345 Fernby' }, { date: '2026-01-01', decision: 'suggest' });
    const [tove] = (await w.search('tove')).value.matches;
    const said = (list: any[]) => list.map((f) => [f.status, f.value, f.sources[0].documentDate]);
    expect(said(tove.accepted)).toEqual([['accepted', 'Cedar Way 8, 12345 Fernby', '2025-01-01']]);
    expect(said(tove.suggested)).toEqual([['suggested: not confirmed', 'Pine Hill 5, 12345 Fernby', '2026-01-01']]);
    expect(said(tove.earlier)).toEqual([['earlier: no longer current', 'Birch Lane 2, 12345 Fernby', '2021-01-01']]);
  });

  it('takes a second wording as the same fact and lists it beside the value, with an undo', async () => {
    await w.home.says('Wilma Rask', { jobTitle: 'Administrador Unico' }, { date: '2021-03-02' });
    const later = await w.home.says('Wilma Rask', { jobTitle: 'Administrador' }, { date: '2025-06-30', decision: 'suggest' });
    const read = await w.tool('drive_file-graph', { space: 'home', fileId: later.fileId });
    const [title] = (read.value.claims as GraphClaim[]).filter((c) => c.predicate === 'jobTitle');
    expect(title!.sameMeaning).toMatchObject({ allowed: true, current: 'Administrador Unico' });
    const same = await w.tool('drive_decide-graph-claims', { space: 'home', fileId: later.fileId, claimIds: [title!.id], decision: 'same', expected: [title!.reviewToken] });
    expect(same.isError).toBe(false);
    expect(same.value.undoId).toEqual(expect.any(String));
    const [wilma] = (await w.search('wilma')).value.matches;
    expect(wilma.accepted.map((f: any) => [f.value, f.alsoWrittenAs])).toEqual([['Administrador Unico', ['Administrador']]]);
  });

  it('says a personal identification number is recorded, without the number', async () => {
    const doc = await w.home.says('Pim Holt', { 'se:personnummer': PERSONNUMMER, 'es:nif': '12345678Z', email: 'pim@example.org' });
    const { value, text } = await w.search('pim holt');
    expect(value.matches[0].accepted.find((f: any) => f.predicate === 'se:personnummer')).toMatchObject({ withheld: expect.stringContaining('drive_graph-entity') });
    expect(text).not.toMatch(/811218|9876|12345678/);
    expect(text).toContain('pim@example.org');
    expect((await w.tool('drive_graph-entity', { space: 'home', entityId: doc.entityId })).text).toContain(PERSONNUMMER);
  });

  it('shows neither the address nor the person when the document cannot be read', async () => {
    const doc = await w.home.says('Ulla Trask', { address: 'Willow End 9, 12345 Fernby' });
    expect(names(await w.search('ulla'))).toEqual(['Ulla Trask']);
    // Cy reads one folder of the space: the whole search is refused there, and says so without a hint.
    const all = await w.search('ulla', {}, 'cy');
    expect(all.value).toEqual({ matches: [], searched: [], notSearched: [{ space: 'home', name: 'Home', reason: expect.stringContaining('only part') }], more: [] });
    const named = await w.search('ulla', { space: 'home' }, 'cy');
    expect(named.isError).toBe(true);
    for (const [name, args] of [['drive_graph-entities', {}], ['drive_graph-entity', { entityId: doc.entityId }],
      ['drive_file-graph', { fileId: doc.fileId }], ['drive_graph-suggestions', {}]] as const) {
      const refused = await w.tool(name, { space: 'home', ...args }, 'cy');
      expect(refused.isError, name).toBe(true);
      expect(refused.text).not.toMatch(/Ulla|Willow/);
    }
    // Trashed, it is a document nobody can open.
    await w.home.human.invoke('drive/trash-file', { fileId: doc.fileId });
    const { value, text } = await w.search('ulla');
    expect(value).toMatchObject({ matches: [], more: [] });
    expect(text).not.toContain('Willow');
  });

  it('searches every space the login is a member of, says where each is from, and names one it could not', async () => {
    await w.home.says('Runa Vale', { email: 'runa@example.org' });
    const there = await w.cabin.says('Runa Vale', { address: 'Shore Path 3, 54321 Seaby' });
    await w.secret.says('Runa Vale', { address: 'Hidden Court 7, 99999 Nowhere' });
    w.opened.length = 0;
    const { value, text } = await w.search('runa');
    expect(value.matches.map((m: any) => m.space.slug)).toEqual(['home', 'cabin']);
    expect(value.searched).toEqual(['home', 'cabin']);
    expect(value.notSearched).toEqual([{ space: 'gone', name: 'Old flat', reason: expect.stringContaining('could not be opened') }]);
    expect(text).not.toMatch(/secret|Hidden Court/i);
    expect(w.opened).not.toContain(w.scopes.secret);
    expect((await w.search('runa', { space: 'cabin' })).value.matches).toMatchObject([{ id: there.entityId, space: { slug: 'cabin' } }]);
    const refused = await w.search('runa', { space: 'secret' });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.text).toMatch(/no space 'secret' that you can open/);
    expect(w.opened).not.toContain(w.scopes.secret);
  });

  it('returns everyone who shares a first name, and continues where a space was cut', async () => {
    for (const last of ['Ash', 'Beck', 'Cole']) await w.home.says(`Ingrid ${last}`, { email: `${last}@example.org` });
    await w.cabin.says('Ingrid Dahl', { email: 'dahl@example.org' });
    expect(names(await w.search('ingrid')).sort()).toEqual(['Ingrid Ash', 'Ingrid Beck', 'Ingrid Cole', 'Ingrid Dahl']);
    const first = await w.search('ingrid', { limit: 2 });
    expect(names(first)).toEqual(['Ingrid Ash', 'Ingrid Beck']);
    expect(first.value.more.map((m: any) => m.space)).toEqual(['home', 'cabin']);
    const rest = await Promise.all(first.value.more.map((m: object) => w.search('ingrid', { limit: 2, ...m })));
    expect(rest.flatMap(names)).toEqual(['Ingrid Cole', 'Ingrid Dahl']);
    expect(rest.every((r) => r.value.more.length === 0)).toBe(true);
    expect((await w.search('ingrid', { cursor: 'x' })).text).toMatch(/Pass the `space`/);
  });

  it('refuses a query with no name in it', async () => {
    expect((await w.search('?!', { space: 'home' })).isError).toBe(true);
  });
});

it('finds a person behind 550 companies, and the plain list says it was cut and goes on', async () => {
  const human = w.cabin.human;
  for (let made = 0; made < 550; made += 50) {
    const { fileId, versionId } = await w.cabin.says(`Company ${made}`, { email: `c${made}@example.org` }, { type: 'Organization' });
    const k = Array.from({ length: 49 }, (_, i) => made + i + 1);
    await human.invoke('drive/record-graph-suggestions', { fileId, versionId, extractedBy: 'model', validTime: null,
      entities: k.map((i) => ({ ref: `o${i}`, type: 'Organization', name: `Company ${i}` })),
      claims: k.map((i) => ({ subject: `o${i}`, predicate: 'email', object: { value: `c${i}@example.org` } })) });
  }
  await w.cabin.says('Zelda Quist', { address: 'Last House 1, 54321 Seaby' });
  expect((await w.search('zelda')).value.matches).toMatchObject([{ name: 'Zelda Quist', accepted: [{ value: 'Last House 1, 54321 Seaby' }] }]);

  const first = (await w.tool('drive_graph-entities', { space: 'cabin', limit: 500 })).value;
  expect(first).toMatchObject({ truncated: true, nextCursor: expect.any(String) });
  expect(JSON.stringify(first.entities)).not.toContain('Zelda');
  const second = (await w.tool('drive_graph-entities', { space: 'cabin', limit: 500, cursor: first.nextCursor })).value;
  expect(second.truncated).toBe(false);
  expect(second.nextCursor).toBeUndefined();
  expect(JSON.stringify(second.entities)).toContain('Zelda Quist');
  const ids = [...first.entities, ...second.entities].map((e: any) => e.entity.id);
  expect(new Set(ids).size).toBe(ids.length);
}, 60_000);
