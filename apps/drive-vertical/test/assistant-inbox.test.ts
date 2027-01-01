/// <reference types="node" />
/** A person's inbox through the real `/api/mcp`, against the real drive module: what each of their choices opens, and that nothing else is. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid, type ScopeStub } from '@substrat-run/kernel';
import { mcpToolName, mcpToolsOf, problemResponse } from '@substrat-run/vertical-host';
import { driveManifest, driveModule } from '@canopy/scope-drive';
import { ROLES } from '@canopy/scope-drive/provision';
import { driveOperations, MESSAGE_PROVIDERS } from '@canopy/scope-drive/spec/model';
import { calledByAssistant } from '../src/assistant-caller';
import { assistantAccess, assistantCatalog, mountAssistantMcp, type AssistantDirectory } from '../src/assistant-mcp';
import { APP_ONLY, assertInboxTool, INBOX_ACTS, INBOX_READS, inboxAccess, keepFromTokens, readInboxAccess, writeInboxAccess, type InboxAccessLevel } from '../src/inbox-assistants';
import { mountMessages } from '../src/message-routes';
import type { DirectorySql } from '../src/space-creation';

/**
 * Tools that do nothing in an inbox: it holds conversations, and these are about a space's documents, people,
 * tasks and the like. A new tool must be put here or in one of the lists of `inbox-assistants.ts`.
 */
const NOT_IN_AN_INBOX = `
  drive/add-message-source drive/add-comment drive/add-task-note drive/answer-source-change drive/calendar drive/changes drive/correct-graph-fact
  drive/create-contact drive/create-event drive/create-folder drive/create-project drive/create-store drive/create-task drive/create-task-list
  drive/create-upload-folder-link drive/create-upload-link drive/decide-graph-claims drive/delete-comment drive/delete-contact drive/delete-event
  drive/delete-folder drive/delete-project drive/delete-store drive/delete-task drive/delete-task-list drive/delete-task-note drive/ensure-file drive/ensure-folder-path
  drive/file-details drive/file-graph drive/file-tasks drive/file-text drive/file-versions drive/folder-by-path drive/folder-contents drive/get-contact
  drive/get-file drive/get-folder drive/get-project drive/get-source drive/get-task drive/get-version drive/graph-entities drive/graph-entity
  drive/graph-suggestions drive/keep-version drive/link-task drive/list-comments drive/list-contacts drive/list-folder drive/list-folder-shares
  drive/list-folders drive/list-mail drive/list-people drive/list-plugins drive/list-projects drive/list-recent drive/list-shared-folders
  drive/list-space-folders drive/list-stores drive/list-subtree-files drive/list-suggestions drive/list-tasks drive/list-trash drive/manage-address-aliases
  drive/merge-graph-entities drive/move-file drive/move-folder drive/people-access drive/plugin-source drive/read-text drive/record-version
  drive/remove-graph-entity drive/remove-plugin drive/rename-file drive/rename-folder drive/reorder-steps drive/request-s3-change drive/restore-file
  drive/restore-version drive/restrict-folder drive/retry-source-send drive/save-plugin drive/save-text drive/search drive/search-memory
  drive/send-s3-file drive/send-source-file drive/set-file-category drive/set-file-name drive/share-folder drive/shopping drive/snooze-suggestion
  drive/source-changes drive/store-view drive/task-activity drive/toggle-plugin drive/trash-file drive/unlink-task drive/unshare-folder
  drive/update-contact drive/update-event drive/update-file-details drive/update-project drive/update-store drive/update-task drive/update-task-list
  drive/update-task-settings drive/upload-file drive/use-viewer
`.trim().split(/\s+/);
/** Tools that take no space. Flows name theirs, and an inbox is not one a flow can use (`listSites`). */
const TAKE_NO_SPACE = `drive/list-spaces drive/list-flows drive/get-flow drive/save-flow drive/remove-flow drive/preview-flow drive/run-flow drive/list-flow-deliveries drive/decide-flow-delivery`.split(' ');

const tools = mcpToolsOf(assistantCatalog(driveOperations) as Parameters<typeof mcpToolsOf>[0]).map((t) => t.operation);

/** Ada has an inbox with one conversation in it, and a space; Bo has an inbox of his own. */
async function world(dir: string) {
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid());
  const people = { ada: principalId.parse(ulid()), bo: principalId.parse(ulid()) };
  const scopes = { home: scopeId.parse(ulid()), 'inbox-ada': scopeId.parse(ulid()), 'inbox-bo': scopeId.parse(ulid()) };
  const owner = { home: people.ada, 'inbox-ada': people.ada, 'inbox-bo': people.bo };
  await host.admin.createTenant(staff, { id: t, slug: 'i', name: 'I' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  for (const [slug, s] of Object.entries(scopes)) {
    await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
    await host.admin.activateScope(staff, t, s);
    await host.admin.assignRole(staff, { principalId: owner[slug as keyof typeof owner], roleKey: 'owner', node: { tenantId: t, scopeId: s } });
  }
  const inbox = await host.getScope(people.ada, t, scopes['inbox-ada']);
  const source = await inbox.invoke<{ id: string }>('drive/add-message-source', { connectionId: 'c-ada', provider: MESSAGE_PROVIDERS[0] });

  const chosen = new Map<string, InboxAccessLevel>();
  const inboxOf = (sub: string) => (`inbox-${sub}` in scopes ? { slug: `inbox-${sub}`, scopeId: scopes[`inbox-${sub}` as keyof typeof scopes] as string } : null);
  const level = (sub: string) => chosen.get(sub) ?? 'read';
  const reached: string[] = [];
  const directory: AssistantDirectory = {
    listSites: async () => [{ slug: 'home', name: 'Home', scopeId: scopes.home }],
    resolveSiteScope: async (slug) => scopes[slug as keyof typeof scopes] ?? null,
    principalIn: async (s, sub) => (Object.entries(scopes).some(([slug, id]) => id === s && owner[slug as keyof typeof owner] === people[sub as keyof typeof people]) ? people[sub as keyof typeof people] : null),
    settings: async () => null,
    scopeAs: async (p, s) => {
      const stub = await host.getScope(principalId.parse(p), t, scopeId.parse(s));
      return { invoke: (async (operation: string, ...rest: [unknown?, never?]) => { if (s !== scopes.home) reached.push(operation); return stub.invoke(operation, ...rest); }) as typeof stub.invoke };
    },
    uploadsAs: async () => { throw new Error('unexpected upload'); },
    saveUploadLink: async () => { throw new Error('unexpected link'); }, saveUploadFolderLink: async () => { throw new Error('unexpected link'); },
    inboxAccess: async (s, sub) => (s === inboxOf(sub)?.scopeId ? level(sub) : Object.entries(scopes).some(([slug, id]) => id === s && slug.startsWith('inbox-')) ? 'off' : null),
    inboxOf: async (sub) => { const mine = inboxOf(sub); return mine && { slug: mine.slug, access: level(sub) }; },
  };

  const app = new Hono();
  app.onError((err, c) => problemResponse(c, err));
  /** As the platform's sign-in tells it: the session first, else the token. */
  const subject = async (headers: Headers) => /session=(\w+)/.exec(headers.get('cookie') ?? '')?.[1] ?? /^Bearer (\w+)$/.exec(headers.get('authorization') ?? '')?.[1] ?? null;
  app.use('/api/*', keepFromTokens({
    byToken: (c) => calledByAssistant(c.req.raw.headers, subject),
    intoInbox: async (c) => (c.req.header('x-site') ?? '').startsWith('inbox-'),
  }));
  mountMessages(app, {
    inbox: async (c) => { const sub = (await subject(c.req.raw.headers))!; const mine = inboxOf(sub)!; return { slug: mine.slug, scope: await host.getScope(people[sub as keyof typeof people], t, scopeId.parse(mine.scopeId)), relay: () => { throw new Error('no relay'); } }; },
    createInbox: async () => { throw new Error('unexpected'); },
    assistants: {
      read: async (c) => level((await subject(c.req.raw.headers))!),
      write: async (c, access) => void chosen.set((await subject(c.req.raw.headers))!, access),
    },
    now: () => Date.now(),
  });
  app.get('/api/messages/threads', (c) => c.json({ reached: true }));
  app.get('/api/files', (c) => c.json({ reached: true }));
  mountAssistantMcp(app, driveOperations, async (_c, headers) => ({
    access: assistantAccess(directory, (await subject(headers))!, async () => new Response('{}')),
    ids: { tenantId: t, scopeId: scopes.home } as Pick<ScopeStub, 'tenantId' | 'scopeId'>,
  }));
  const tool = async (operation: string, args: object = {}, who = 'ada') => {
    const res = await app.request('https://drive.example/api/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${who}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: mcpToolName(operation), arguments: args } }),
    });
    const { result } = await res.json() as { result: { isError?: boolean; content: { text: string }[] } };
    return { refused: result.isError === true, text: result.content[0]!.text };
  };
  const web = (method: string, path: string, headers: Record<string, string>, body?: object) =>
    app.request(`https://drive.example${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { tool, web, chosen, reached, inbox, source };
}

let dir: string;
let w: Awaited<ReturnType<typeof world>>;
beforeAll(async () => { dir = mkdtempSync(join(tmpdir(), 'assistant-inbox-')); w = await world(dir); }, 60_000);
beforeEach(() => { w.chosen.clear(); w.reached.length = 0; });
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const MINE = { space: 'inbox-ada' };
const WHERE = 'Settings → Connections';

it('has every tool in exactly one place, so a new one is refused in an inbox until somebody decides', () => {
  const placed = [...INBOX_READS, ...INBOX_ACTS, ...APP_ONLY, ...NOT_IN_AN_INBOX, ...TAKE_NO_SPACE];
  expect([...placed].sort()).toEqual([...new Set(placed)].sort());
  expect([...tools].sort()).toEqual([...placed].sort());
  for (const level of inboxAccess.options) for (const unknown of ['drive/added-later', undefined]) expect(() => assertInboxTool(unknown, level)).toThrow();
});

describe('an assistant given the address of the inbox', () => {
  it('reads it unless the person chose otherwise, and changes nothing', async () => {
    for (const read of ['drive/message-sources', 'drive/list-message-threads', 'drive/relevant-threads', 'drive/relevance-weights']) expect(await w.tool(read, MINE)).toMatchObject({ refused: false });
    expect((await w.tool('drive/search-messages', { ...MINE, term: 'boiler' })).refused).toBe(false);
    w.reached.length = 0;
    for (const act of INBOX_ACTS) {
      const { refused, text } = await w.tool(act, MINE);
      expect(refused).toBe(true);
      expect(text).toContain('may read the inbox but not change');
      expect(text).toContain(WHERE);
    }
    expect(w.reached).toEqual([]);
  });

  it('is refused everything when it is off, told where that is changed, and the inbox is never asked', async () => {
    w.chosen.set('ada', 'off');
    for (const operation of [...INBOX_READS, ...INBOX_ACTS]) {
      const { refused, text } = await w.tool(operation, MINE);
      expect(refused).toBe(true);
      expect(text).toContain('closed to assistants');
      expect(text).toContain(WHERE);
    }
    expect(w.reached).toEqual([]);
  });

  it('may put away and change weights when that was chosen', async () => {
    w.chosen.set('ada', 'act');
    for (const act of INBOX_ACTS) await w.tool(act, { ...MINE, threadId: 'none', sourceId: w.source.id, away: true });
    // The drive answers for itself what it makes of these; what matters is that it was asked.
    expect(w.reached).toEqual([...INBOX_ACTS]);
  });

  it.each(inboxAccess.options)('never disconnects a source, nor uses any other tool there: %s', async (level) => {
    w.chosen.set('ada', level);
    for (const space of ['inbox-ada', 'home']) expect((await w.tool('drive/remove-message-source', { space, sourceId: w.source.id })).text).toContain(WHERE);
    for (const operation of NOT_IN_AN_INBOX) expect({ operation, refused: (await w.tool(operation, { ...MINE, folderId: 'root', fileId: 'f', name: 'n.txt', contentBase64: 'eA==', query: 'x', text: 'x', expectedVersion: 'v' })).refused }).toEqual({ operation, refused: true });
    expect(w.reached).toEqual([]);
    const { sources } = await w.inbox.invoke<{ sources: { state: string }[] }>('drive/message-sources', {});
    expect(sources.map((s) => s.state)).toEqual(['active']);
  });

  it('is somebody else’s: it does not exist, whatever either chose', async () => {
    w.chosen.set('ada', 'act').set('bo', 'act');
    for (const operation of [...INBOX_READS, ...INBOX_ACTS]) expect((await w.tool(operation, MINE, 'bo')).text).toContain('There is no space');
    expect(w.reached).toEqual([]);
  });

  it('works in other spaces as before', async () => {
    w.chosen.set('ada', 'off');
    expect((await w.tool('drive/list-tasks', { space: 'home' })).refused).toBe(false);
    expect((await w.tool('drive/list-space-folders', { space: 'home' })).refused).toBe(false);
  });
});

it('finds the person’s own inbox with their spaces, and not when it is off', async () => {
  const found = async (who = 'ada') => JSON.parse((await w.tool('drive/list-spaces', {}, who)).text) as { spaces: { slug: string }[]; inbox: unknown };
  expect((await found()).inbox).toEqual({ space: 'inbox-ada', access: 'read' });
  expect((await found()).spaces.map((s) => s.slug)).toEqual(['home']);
  w.chosen.set('ada', 'off');
  expect((await found()).inbox).toEqual({ access: 'off' });
});

describe('the choice', () => {
  const COOKIE = { cookie: 'session=ada' }, TOKEN = { authorization: 'Bearer ada' };
  const path = '/api/messages/assistants';
  it('is made by the person in the app, for themselves', async () => {
    expect(await (await w.web('GET', path, COOKIE)).json()).toEqual({ access: 'read' });
    expect(await (await w.web('PUT', path, COOKIE, { access: 'act' })).json()).toEqual({ access: 'act' });
    expect(await (await w.web('GET', path, COOKIE)).json()).toEqual({ access: 'act' });
    expect(await (await w.web('GET', path, { cookie: 'session=bo' })).json()).toEqual({ access: 'read' });
    expect((await w.web('PUT', path, COOKIE, { access: 'everything' })).status).toBe(400);
    expect(w.chosen.get('ada')).toBe('act');
  });

  it('is never made with a token, which opens the inbox nowhere but at /api/mcp', async () => {
    w.chosen.set('ada', 'off');
    expect((await w.web('PUT', path, TOKEN, { access: 'act' })).status).toBe(403);
    expect((await w.web('PUT', path, { ...TOKEN, cookie: 'session=' }, { access: 'act' })).status).toBe(403);
    expect(w.chosen.get('ada')).toBe('off');
    expect((await w.web('DELETE', `/api/messages/sources/${w.source.id}`, TOKEN)).status).toBe(403);
    for (const level of inboxAccess.options) {
      w.chosen.set('ada', level);
      for (const at of ['/api/messages/threads', '/api/files']) expect((await w.web('GET', at, { ...TOKEN, 'x-site': 'inbox-ada' })).status).toBe(403);
    }
    // The app itself is not affected by the choice, and nor is a token in another space.
    w.chosen.set('ada', 'off');
    expect((await w.web('GET', '/api/messages/threads', { ...COOKIE, 'x-site': 'inbox-ada' })).status).toBe(200);
    expect((await w.web('GET', '/api/files', { ...TOKEN, 'x-site': 'home' })).status).toBe(200);
  });
});

it('is kept per person: read until they choose, and closed if what is kept is not understood', () => {
  const db = new DatabaseSync(':memory:');
  const sql: DirectorySql = { exec: (query, ...values) => { const stmt = db.prepare(query); return stmt.columns().length ? stmt.all(...values) : (stmt.run(...values), []); } };
  expect(readInboxAccess(sql, 'ada')).toBe('read');
  writeInboxAccess(sql, 'ada', 'act');
  writeInboxAccess(sql, 'ada', 'off');
  expect([readInboxAccess(sql, 'ada'), readInboxAccess(sql, 'bo')]).toEqual(['off', 'read']);
  db.exec("UPDATE canopy_inbox_assistants SET access = 'ask-first'");
  expect(readInboxAccess(sql, 'ada')).toBe('off');
});
