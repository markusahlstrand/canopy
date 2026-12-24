import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { substratError } from '@substrat-run/contracts';
import { invocationLog, MCP_PROTOCOL_VERSIONS, problemResponse } from '@substrat-run/vertical-host';
import { driveOperations, type FlowGraph } from '@canopy/scope-drive/spec/model';
import type { ScopeStub } from '@substrat-run/kernel';
import { assistantAccess, MAX_MCP_BODY_BYTES, mountAssistantMcp, type AssistantDirectory, type SpaceInvoker } from './assistant-mcp';
import { mountFlows, type FlowAccess, type FlowScope, type FlowSite, type FlowStore } from './flow-routes';
import type { DirectoryFlow, FlowScopes } from './flow-directory';

const graph = (over: Partial<FlowGraph> = {}): FlowGraph => ({
  versions: 'first',
  nodes: [
    { id: 't', type: 'trigger', on: 'arrived', spaces: ['bank'] },
    { id: 'copy', type: 'copy', space: 'a3docs', folderId: 'bancos', alsoIn: [] },
  ],
  edges: [{ from: 't', to: 'copy', branch: 'next' }],
  ...over,
});

const stored = (id: string, scopes: FlowScopes, over: Partial<DirectoryFlow> = {}) => ({
  flow: { id, name: id, enabled: true, graph: graph(), author: 'Ada', authorSub: 'ada', createdAt: 'c', updatedAt: 'u', failures: 0, pausedReason: null, ...over } satisfies DirectoryFlow,
  scopes,
});

/** A space's stub that answers by operation; anything else is a test failure. */
type Answer = unknown | ((input: unknown) => unknown);
function scope(answers: Record<string, Answer>): SpaceInvoker & { invoke: ReturnType<typeof vi.fn> } {
  const invoke = vi.fn(async (op: string, input?: unknown) => {
    if (!(op in answers)) throw new Error(`unexpected ${op}`);
    const answer = answers[op];
    return typeof answer === 'function' ? (answer as (i: unknown) => unknown)(input) : answer;
  });
  return { invoke } as SpaceInvoker & { invoke: typeof invoke };
}

/**
 * Ada signs in to an install with six spaces. She owns `home` (plain storage), `bank` (a Qonto
 * mirror) and `a3docs` (a3doc), and is a viewer in `shared`. She is not a member of `secret` at all,
 * and `gone` was deleted after she joined it.
 */
function harness(opts: { flows?: ReturnType<typeof stored>[]; log?: boolean } = {}) {
  /** Who a request is: Ada, by her bearer token or her session cookie. */
  const signedIn = (headers: Headers) => headers.get('authorization') === 'Bearer ada' || /(^|;\s*)session=ada\b/.test(headers.get('cookie') ?? '');
  const waiting: Record<string, string> = { a: 'proposed', b: 'proposed' };
  const bank = scope({
    'drive/people-access': { canManage: true },
    'drive/get-folder': { id: 'root', canWrite: true },
    'drive/get-source': { source: { provider: 'canopy.qonto', canUpload: false } },
    'drive/list-plugins': { plugins: [{ id: 'qonto-view' }] },
    'drive/flow-candidates': { files: [], next: null },
    // Two proposals wait here; a delivery moves only from the state a decision expects, as in the scope.
    'drive/record-flow-delivery': (input: unknown) => {
      const { fileId, state, expect: from } = input as { fileId: string; state: string; expect: string[] };
      const previous = waiting[fileId] ?? 'none';
      if (!from.includes(previous)) return { changed: false, delivery: null, previous };
      waiting[fileId] = state;
      return { changed: true, delivery: { flowId: 'mine', fileId, versionId: 'v1', state }, previous };
    },
  });
  const a3docs = scope({
    'drive/people-access': { canManage: true },
    'drive/get-source': { source: { provider: 'canopy.a3doc', canUpload: true } },
    'drive/get-folder': (input: unknown) => {
      const id = (input as { folderId: string }).folderId;
      if (id === 'bancos' || id === 'root') return { id, canWrite: true };
      if (id === 'read-only') return { id, canWrite: false };
      throw substratError('not_found', 'folder not found');
    },
    'drive/flow-candidates': { files: [], next: null },
    'drive/list-folders': (input: unknown) => {
      const { folderId, cursor } = input as { folderId: string; cursor?: string };
      if (folderId === 'root' && !cursor) return { entries: [{ id: 'bancos', name: 'Bancos' }], nextCursor: 'p2' };
      if (folderId === 'root') return { entries: [{ id: 'facturas', name: 'Facturas' }], nextCursor: null };
      if (folderId === 'bancos') return { entries: [{ id: 'y2026', name: '2026' }], nextCursor: null };
      return { entries: [], nextCursor: null };
    },
    'drive/flow-deliveries': { deliveries: [] },
  });
  const shared = scope({ 'drive/people-access': { canManage: false }, 'drive/get-folder': { id: 'root', canWrite: false }, 'drive/get-source': { source: null } });
  const home = scope({
    'drive/people-access': { canManage: true }, 'drive/get-folder': { id: 'root', canWrite: true },
    'drive/get-source': { source: null }, 'drive/list-plugins': { plugins: [] },
  });
  const secret = scope({ 'drive/list-folders': { entries: [{ id: 'payroll', name: 'Payroll' }], nextCursor: null }, 'drive/list-plugins': { plugins: [] } });

  // The flow routes, as the worker mounts them off the public table.
  const flowSites: FlowSite[] = [
    { slug: 'bank', name: 'Bank', scopeId: 's-bank', scope: bank as FlowScope, manages: true },
    { slug: 'a3docs', name: 'Gestoría', scopeId: 's-a3', scope: a3docs as FlowScope, manages: true },
    { slug: 'shared', name: 'Shared', scopeId: 's-shared', scope: shared as FlowScope, manages: false },
  ];
  const flows = opts.flows ?? [];
  const store: FlowStore = {
    list: vi.fn(async () => flows),
    save: vi.fn(async (input) => ({ ...input, createdAt: input.now, updatedAt: input.now, failures: 0, pausedReason: null })),
    delete: vi.fn(async () => {}),
  };
  const start = vi.fn(async () => {});
  const flowAccess: FlowAccess = { sub: 'ada', author: 'Ada', tenantId: 't', sites: async () => flowSites, store, newId: () => 'new-id', now: () => 'now', start };
  const flowRoutes = new Hono();
  flowRoutes.onError((err, c) => problemResponse(c, err));
  // As the worker resolves it: the flow routes authenticate whatever headers they are handed.
  const flowCalls: Headers[] = [];
  mountFlows(flowRoutes, async (c) => {
    flowCalls.push(new Headers(c.req.raw.headers));
    if (!signedIn(c.req.raw.headers)) throw new HTTPException(401, { message: 'unauthorized' });
    return flowAccess;
  });

  // The tenant's registry and directory: who is bound where, and each space as a principal.
  const registry = [
    { slug: 'home', name: 'Home', scopeId: 's-home' },
    { slug: 'bank', name: 'Bank', scopeId: 's-bank' },
    { slug: 'a3docs', name: 'a3docs', scopeId: 's-a3' },
    { slug: 'shared', name: 'Shared', scopeId: 's-shared' },
    { slug: 'secret', name: 'Secret', scopeId: 's-secret' },
    { slug: 'gone', name: 'Gone', scopeId: 's-gone' },
  ];
  const stubs: Record<string, SpaceInvoker> = { 's-home': home, 's-bank': bank, 's-a3': a3docs, 's-shared': shared, 's-secret': secret };
  const bound: Record<string, string> = { 's-home': 'p-home', 's-bank': 'p-bank', 's-a3': 'p-a3', 's-shared': 'p-shared', 's-gone': 'p-gone' };
  const directory: AssistantDirectory = {
    listSites: async () => registry,
    resolveSiteScope: async (slug) => registry.find((s) => s.slug === slug)?.scopeId ?? null,
    principalIn: vi.fn(async (scopeId: string, sub: string) => (sub === 'ada' ? bound[scopeId] ?? null : null)),
    settings: async (scopeId) => (scopeId === 's-bank' ? { categories: [{ id: 'statement', name: 'Statement' }] } : scopeId === 's-a3' ? { name: 'Gestoría' } : null),
    scopeAs: vi.fn(async (_principal: string, scopeId: string) => {
      const stub = stubs[scopeId];
      if (!stub) throw new Error('scope is not active');
      return stub;
    }),
    // Uploads are covered against the real drive module in test/upload.test.ts.
    uploadsAs: async () => ({ store: async () => { throw new Error('unexpected upload'); }, afterWrite: async () => {} }),
    saveUploadLink: async () => ({ ok: true as const, expiresAt: 0 }),
  };

  const app = new Hono();
  app.onError((err, c) => problemResponse(c, err));
  if (opts.log) app.use('*', invocationLog({ allowUnsigned: () => true }));
  const resolved = vi.fn();
  mountAssistantMcp(app, driveOperations, async (_c, headers) => {
    resolved(headers);
    // Ada's session cookie and her bearer token would each be her, were either accepted.
    if (!signedIn(headers)) throw new HTTPException(401, { message: 'unauthorized' });
    const access = assistantAccess(directory, 'ada', async (method, path, body) => {
      const forwarded = new Headers(headers);
      forwarded.set('content-type', 'application/json');
      return flowRoutes.request(path, { method, headers: forwarded, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    });
    return { access, ids: { tenantId: 't', scopeId: 's-home' } as unknown as Pick<ScopeStub, 'tenantId' | 'scopeId'> };
  });

  let id = 0;
  const rpc = (method: string, params?: unknown, headers: Record<string, string> = { 'content-type': 'application/json', authorization: 'Bearer ada' }) =>
    app.request('/api/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
  /** A tool call: what the model reads back, and whether it was refused. */
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await rpc('tools/call', { name, arguments: args });
    const body = await res.json() as { result?: { content: { text: string }[]; isError?: boolean }; error?: { message: string } };
    if (body.error) throw new Error(body.error.message);
    const text = body.result!.content[0]!.text;
    return { isError: body.result!.isError === true, text, value: body.result!.isError ? null : JSON.parse(text) };
  };
  return { rpc, tool, store, start, bank, a3docs, shared, home, secret, directory, flowCalls, waiting, resolved, app };
}

describe('the assistant MCP endpoint', () => {
  it('lists the flow and space tools beside the drive tools, each drive tool taking a space', async () => {
    const res = await harness().rpc('tools/list');
    const { result } = await res.json() as { result: { tools: { name: string; description: string; inputSchema: { properties: Record<string, { properties?: Record<string, unknown> }>; required?: string[] } }[] } };
    const byName = new Map(result.tools.map((t) => [t.name, t]));
    for (const name of ['drive_list-mail', 'drive_list-recent', 'drive_list-spaces', 'drive_list-space-folders', 'drive_list-flows', 'drive_get-flow', 'drive_save-flow', 'drive_remove-flow', 'drive_preview-flow', 'drive_run-flow', 'drive_list-flow-deliveries', 'drive_decide-flow-delivery']) {
      expect(byName.has(name), name).toBe(true);
    }
    // The save tool's schema is the shared `flowSaveInput`, rendered: the model sees every node type.
    const save = byName.get('drive_save-flow')!;
    expect(Object.keys(save.inputSchema.properties)).toEqual(expect.arrayContaining(['name', 'enabled', 'graph']));
    expect(JSON.stringify(save.inputSchema)).toContain('"trigger"');
    expect(save.description).toContain('trigger');
    // It names ownership by the field drive_list-spaces actually returns.
    expect(save.description).toContain('role "owner" in drive_list-spaces');
    expect(save.description).not.toContain('canManage');
    // Every drive tool, with or without its own input, must name the space it acts in. Only the
    // assistant's own Memory search may leave it out, to look in all of them.
    const driveTools = result.tools.filter((t) => !['drive_list-spaces', 'drive_list-flows', 'drive_search-memory'].includes(t.name) && !t.name.includes('flow'));
    expect(driveTools.length).toBeGreaterThan(40);
    for (const t of driveTools) expect(t.inputSchema.required ?? [], t.name).toContain('space');
  });

  it('offers no tool for submitting a model usage line, and refuses one called by name', async () => {
    const h = harness();
    const tools = ((await (await h.rpc('tools/list')).json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    expect(tools.filter((name) => /usage/i.test(name))).toEqual([]);
    const line = { attribution: { tenant: 't', scope: 's-home', vertical: 'v', version: '1', operation: 'o' }, model: 'm', provider: 'p', modelId: 'm',
      reported: true, inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, listUsd: '0.000001', at: '2026-01-01T00:00:00Z', elapsedMs: 1 };
    for (const name of ['drive_record-model-usage', 'drive/record-model-usage']) {
      const res = await h.rpc('tools/call', { name, arguments: { space: 'home', line } });
      const body = await res.json() as { result?: { isError?: boolean }; error?: unknown };
      expect(body.error !== undefined || body.result?.isError === true, name).toBe(true);
    }
  });

  it('offers a task\'s steps, log and links as tools, and a parent on a new task', async () => {
    const res = await harness().rpc('tools/list');
    const { result } = await res.json() as { result: { tools: { name: string; description: string; inputSchema: { properties: Record<string, unknown>; required?: string[] } }[] } };
    const byName = new Map(result.tools.map((t) => [t.name, t]));
    for (const name of ['drive_get-task', 'drive_reorder-steps', 'drive_add-task-note', 'drive_delete-task-note', 'drive_link-task', 'drive_unlink-task', 'drive_file-tasks', 'drive_task-activity']) {
      expect(byName.get(name)?.inputSchema.required ?? [], name).toContain('space');
    }
    expect(byName.get('drive_get-task')!.inputSchema.required).toContain('taskId');
    expect(byName.get('drive_add-task-note')!.inputSchema.required).toEqual(expect.arrayContaining(['taskId', 'body']));
    expect(Object.keys(byName.get('drive_add-task-note')!.inputSchema.properties)).toContain('fileId');
    expect(byName.get('drive_link-task')!.inputSchema.required).toEqual(expect.arrayContaining(['taskId', 'ref']));
    // Only documents can be linked so far: the tool does not offer what would be refused.
    expect(JSON.stringify(byName.get('drive_link-task')!.inputSchema.properties.kind)).not.toContain('email');
    expect(Object.keys(byName.get('drive_create-task')!.inputSchema.properties)).toContain('parentId');
    expect(byName.get('drive_reorder-steps')!.inputSchema.required).toEqual(expect.arrayContaining(['taskId', 'order']));
  });

  it('offers projects, stores and the store view as tools, and a project and a store on a task', async () => {
    const res = await harness().rpc('tools/list');
    const { result } = await res.json() as { result: { tools: { name: string; inputSchema: { properties: Record<string, unknown>; required?: string[] } }[] } };
    const byName = new Map(result.tools.map((t) => [t.name, t]));
    for (const name of ['drive_list-projects', 'drive_get-project', 'drive_create-project', 'drive_update-project', 'drive_delete-project',
      'drive_list-stores', 'drive_create-store', 'drive_update-store', 'drive_delete-store', 'drive_shopping', 'drive_store-view']) {
      expect(byName.get(name)?.inputSchema.required ?? [], name).toContain('space');
    }
    expect(byName.get('drive_store-view')!.inputSchema.required).toContain('storeId');
    for (const name of ['drive_create-project', 'drive_update-project']) {
      expect(byName.get(name)!.inputSchema.properties, name).toHaveProperty('labels');
      expect(byName.get(name)!.inputSchema.required, name).not.toContain('labels');
    }
    expect(Object.keys(byName.get('drive_list-tasks')!.inputSchema.properties)).toContain('projectId');
    for (const name of ['drive_create-task', 'drive_update-task']) {
      expect(Object.keys(byName.get(name)!.inputSchema.properties), name).toEqual(expect.arrayContaining(['projectId', 'milestone', 'storeType', 'storeId']));
    }
  });

  it('answers 401 with a challenge when nobody is signed in, so the client starts its sign-in', async () => {
    const res = await harness().rpc('tools/list', undefined, { 'content-type': 'application/json' });
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toContain('resource_metadata');
  });
});

describe('what a strict client may refuse in the tool list', () => {
  type Schema = Record<string, unknown>;
  const listed = async () => (await (await harness().rpc('tools/list')).json() as { result: { tools: { name: string; inputSchema: Schema }[] } }).result.tools;

  it('has plain tool names and object schemas with no combinator at the top', async () => {
    for (const { name, inputSchema } of await listed()) {
      expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      expect(inputSchema.type, name).toBe('object');
      for (const key of ['oneOf', 'anyOf', 'allOf', 'not', 'enum', '$ref']) expect(inputSchema, name).not.toHaveProperty(key);
    }
  });

  it('uses no $ref and no regular expression with lookaround, anywhere', async () => {
    const walk = (node: unknown, name: string): void => {
      if (!node || typeof node !== 'object') return;
      const { $ref, pattern } = node as Schema;
      expect(typeof $ref, name).not.toBe('string');
      if (typeof pattern === 'string') expect(pattern, name).not.toMatch(/\(\?<?[=!]/);
      Object.values(node).forEach((child) => walk(child, name));
    };
    for (const tool of await listed()) walk(tool.inputSchema, tool.name);
  });
});

/**
 * What a connector client (claude.ai, ChatGPT, …) decides from the list: which tools it offers and
 * which it groups as read-only (`readOnlyHint`) or asks before running. Writes must be listed as
 * writes, to every client alike: nothing here may depend on who the client says it is.
 */
describe('what a connector client is told it may do', () => {
  type Listed = { name: string; annotations: { readOnlyHint: boolean; destructiveHint: boolean } };
  const JSON_BEARER = { 'content-type': 'application/json', authorization: 'Bearer ada' };
  const listFor = async (clientName: string, version: string) => {
    const h = harness();
    const headers = { ...JSON_BEARER, 'mcp-protocol-version': version };
    const hello = await h.rpc('initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: clientName, version: '1' } }, headers);
    expect(hello.status).toBe(200);
    const res = await h.rpc('tools/list', undefined, headers);
    return ((await res.json()) as { result: { tools: Listed[] } }).result.tools;
  };

  it('lists the same tools with the same hints whichever client asks, on every version it may speak', async () => {
    const reference = await listFor('test', '2025-06-18');
    for (const client of ['claude-ai', 'openai-mcp', 'ChatGPT', 'Claude Code']) {
      for (const version of ['2025-06-18', '2025-11-25', '2025-03-26']) {
        expect(await listFor(client, version), `${client} on ${version}`).toEqual(reference);
      }
    }
  });

  it('marks the writes an assistant is asked for most as writes, and lists them', async () => {
    const byName = new Map((await listFor('test', '2025-06-18')).map((t) => [t.name, t]));
    const writes = ['drive_create-folder', 'drive_upload-file', 'drive_create-upload-link', 'drive_move-file', 'drive_rename-file',
      'drive_trash-file', 'drive_create-task', 'drive_update-task', 'drive_save-flow', 'drive_run-flow'];
    for (const name of writes) {
      expect(byName.get(name)?.annotations.readOnlyHint, name).toBe(false);
    }
    for (const name of ['drive_list-spaces', 'drive_search-memory', 'drive_list-folder', 'drive_get-file', 'drive_list-flows']) {
      expect(byName.get(name)?.annotations, name).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
  });

  it('never calls a tool read-only that is not a read', async () => {
    const declared = { ...driveOperations } as Record<string, { http?: { method: string }; mcp?: unknown }>;
    let checked = 0;
    for (const t of await listFor('test', '2025-06-18')) {
      const method = declared[`drive/${t.name.slice('drive_'.length)}`]?.http?.method;
      if (!method) continue;
      checked++;
      expect(t.annotations.readOnlyHint, t.name).toBe(method === 'GET');
      if (method === 'DELETE') expect(t.annotations.destructiveHint, t.name).toBe(true);
    }
    expect(checked).toBeGreaterThan(80);
  });

  it('points its sign-in challenge at metadata naming this endpoint as the resource (RFC 9728 §3.3)', async () => {
    const h = harness();
    const challenge = (await h.rpc('tools/list', undefined, { 'content-type': 'application/json' })).headers.get('www-authenticate') ?? '';
    const where = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
    expect(where).toBe('http://localhost/.well-known/oauth-protected-resource/api/mcp');
  });
});

describe('a client on 2025-11-25 is served as on 2025-06-18 (substrat#4841)', () => {
  const answer = async (res: Response) => ({ status: res.status, headers: [...res.headers], body: await res.text() });

  it('gives every answer that 2025-06-18 gives, to whoever asks', async () => {
    const token = ['{"alg":"none"}', '{"aud":"https://other.example/api/mcp"}', 'x'].map((part) => btoa(part)).join('.');
    const callers: Record<string, string>[] = [{ authorization: 'Bearer ada' }, {}, { authorization: 'Bearer expired' }, { cookie: 'session=ada' }, { authorization: `Bearer ${token}` }, { authorization: 'Bearer ada', 'content-type': 'text/plain' }, { authorization: 'Bearer ada', 'content-length': String(MAX_MCP_BODY_BYTES + 1) }];
    const requests = [
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'c', version: '1' } } },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list' },
      { id: 3, method: 'server/discover' },
      { id: 4, method: 'tools/call', params: { name: 'drive_list-spaces', arguments: {} } },
      { id: 5, method: 'tools/call', params: { name: 'drive_list-folders', arguments: { space: 'secret', folderId: 'root' } } },
      { id: 6, method: 'tools/call', params: { name: 'drive_search-memory', arguments: { query: 5 } } },
    ];
    const statuses: number[] = [];
    for (const caller of callers) {
      for (const request of requests) {
        const ask = async (version: string) => answer(await harness().app.request('/api/mcp', {
          method: 'POST', headers: { 'content-type': 'application/json', ...caller, 'mcp-protocol-version': version }, body: JSON.stringify({ jsonrpc: '2.0', ...request }),
        }));
        const newer = await ask('2025-11-25');
        expect(newer, `${request.method} as ${JSON.stringify(Object.keys(caller))}`).toEqual(await ask('2025-06-18'));
        statuses.push(newer.status);
      }
    }
    expect(statuses).toEqual([200, 202, 200, 200, 200, 200, 200, ...Array(28).fill(401), ...Array(7).fill(415), ...Array(7).fill(413)]);
  });

  it('negotiates 2025-06-18, answers initialized with an empty 202, and runs tools', async () => {
    const h = harness();
    const headers = { 'content-type': 'application/json', authorization: 'Bearer ada', 'mcp-protocol-version': '2025-11-25' };
    const hello = await (await h.rpc('initialize', { protocolVersion: '2025-11-25' }, headers)).json() as { result: { protocolVersion: string } };
    expect(hello.result.protocolVersion).toBe('2025-06-18');
    const ready = await h.app.request('/api/mcp', { method: 'POST', headers, body: '{"jsonrpc":"2.0","method":"notifications/initialized"}' });
    expect([ready.status, await ready.text()]).toEqual([202, '']);
    const refused = await (await h.rpc('tools/call', { name: 'drive_list-folders', arguments: { space: 'secret', folderId: 'root' } }, headers)).json() as { result: { isError?: boolean } };
    expect(refused.result.isError).toBe(true);
    expect(h.secret.invoke).not.toHaveBeenCalled();
    const invalid = await (await h.rpc('tools/call', { name: 'drive_search-memory', arguments: { query: 5 } }, headers)).json() as { result: { isError?: boolean } };
    expect(invalid.result.isError).toBe(true);
    const spaces = await (await h.rpc('tools/call', { name: 'drive_list-spaces', arguments: {} }, headers)).json() as { result: { content: { text: string }[] } };
    expect(spaces.result.content[0]!.text).toContain('bank');
  });
});

describe('a client on a protocol version the platform does not speak (substrat#4841)', () => {
  const JSON_ONLY = { 'content-type': 'application/json' };
  const newer = ['2026-07-28', '2099-01-01'];
  const asking = (version: string, over: Record<string, string> = {}) => ({ ...JSON_ONLY, 'mcp-protocol-version': version, ...over });
  const answer = async (res: Response) => ({ status: res.status, headers: [...res.headers], body: await res.text() });
  /** No space opened, no login looked up in one, no flow route called. */
  const reachedNothing = (h: ReturnType<typeof harness>) => {
    expect(h.directory.scopeAs).not.toHaveBeenCalled();
    expect(h.directory.principalIn).not.toHaveBeenCalled();
    expect(h.flowCalls).toHaveLength(0);
  };

  for (const version of newer) {
    for (const method of ['tools/list', 'server/discover', 'tools/call']) {
      it.each([['no bearer', {}], ['an invalid bearer', { authorization: 'Bearer expired' }], ['only the session cookie', { cookie: 'session=ada' }]])(
        `${method} on ${version} with %s gets the sign-in challenge, as without the header`, async (_who, credentials: Record<string, string>) => {
          const h = harness();
          const res = await answer(await h.rpc(method, { name: 'drive_list-spaces' }, asking(version, credentials)));
          expect(res.status).toBe(401);
          expect(new Headers(res.headers).get('www-authenticate')).toContain('resource_metadata="http://localhost/.well-known/oauth-protected-resource/api/mcp"');
          expect(res).toEqual(await answer(await h.rpc(method, { name: 'drive_list-spaces' }, { ...JSON_ONLY, ...credentials })));
          reachedNothing(h);
        });
    }

    it(`keeps the platform's 400 on ${version} with a valid bearer, and runs nothing`, async () => {
      const h = harness();
      for (const [method, params] of [['tools/list'], ['server/discover'], ['tools/call', { name: 'drive_list-recent', arguments: { space: 'bank' } }]] as [string, unknown?][]) {
        const res = await h.rpc(method, params, asking(version, { authorization: 'Bearer ada' }));
        expect(res.status).toBe(400);
        expect(res.headers.get('www-authenticate')).toBeNull();
        expect((await res.json() as { error: unknown }).error).toMatchObject({ code: -32600, data: { supported: [...MCP_PROTOCOL_VERSIONS] } });
      }
      reachedNothing(h);
      expect(h.bank.invoke).not.toHaveBeenCalled();
    });
  }

  it('refuses a token issued for another resource with the platform\'s invalid_token challenge', async () => {
    const h = harness();
    const token = ['{"alg":"none"}', '{"aud":"https://other.example/api/mcp"}', 'x'].map((part) => btoa(part)).join('.');
    const headers = { authorization: `Bearer ${token}` };
    const res = await answer(await h.rpc('tools/list', undefined, asking('2026-07-28', headers)));
    expect(res.status).toBe(401);
    expect(new Headers(res.headers).get('www-authenticate')).toContain('error="invalid_token"');
    expect(res).toEqual(await answer(await h.rpc('tools/list', undefined, { ...JSON_ONLY, ...headers })));
    expect(h.resolved).not.toHaveBeenCalled();
  });

  it('connects a client of both eras: sign-in, then the fall back to initialize', async () => {
    const h = harness();
    const bearer = { authorization: 'Bearer ada' };
    const modern = await h.rpc('server/discover', undefined, asking('2026-07-28'));
    expect(modern.status).toBe(401);
    expect(modern.headers.get('www-authenticate')).toContain('resource_metadata');
    // Signed in, it tries again and learns that the version is not spoken here.
    expect((await h.rpc('server/discover', undefined, asking('2026-07-28', bearer))).status).toBe(400);
    const hello = await h.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'c', version: '1' } }, asking('2025-11-25', bearer));
    expect(hello.status).toBe(200);
    const { result } = await hello.json() as { result: { protocolVersion: string } };
    expect(result.protocolVersion).toBe('2025-06-18');
    const legacy = asking(result.protocolVersion, bearer);
    const list = await (await h.rpc('tools/list', undefined, legacy)).json() as { result: { tools: unknown[] } };
    expect(list.result.tools.length).toBeGreaterThan(40);
    const call = await (await h.rpc('tools/call', { name: 'drive_list-spaces', arguments: {} }, legacy)).json() as { result: { isError?: boolean; content: { text: string }[] } };
    expect(call.result.isError).not.toBe(true);
    expect(call.result.content[0]!.text).toContain('bank');
  });

  it('asks who is calling once, whatever the version, and answers a spoken version as before', async () => {
    for (const version of [...MCP_PROTOCOL_VERSIONS, ...newer]) {
      const h = harness();
      const spoken = !newer.includes(version);
      expect((await h.rpc('tools/list', undefined, asking(version, { authorization: 'Bearer ada' }))).status).toBe(spoken ? 200 : 400);
      expect(h.resolved).toHaveBeenCalledTimes(1);
      expect((await h.rpc('tools/list', undefined, asking(version))).status).toBe(401);
      expect(h.resolved).toHaveBeenCalledTimes(2);
    }
  });

  it('still refuses what is not a JSON request, and an oversized one before anything else', async () => {
    const h = harness();
    expect((await h.rpc('tools/list', undefined, { ...asking('2026-07-28'), 'content-type': 'text/plain' })).status).toBe(400);
    expect((await h.app.request('/api/mcp', { method: 'POST', headers: asking('2026-07-28'), body: '{' })).status).toBe(400);
    expect(h.resolved).not.toHaveBeenCalled();
    const big = await h.app.request('/api/mcp', { method: 'POST', headers: asking('2026-07-28', { 'content-length': String(MAX_MCP_BODY_BYTES + 1) }), body: '{}' });
    expect(big.status).toBe(413);
    expect(h.resolved).not.toHaveBeenCalled();
  });

  describe('in the log', () => {
    const logged = async (opts: { log?: boolean }, act: (h: ReturnType<typeof harness>) => Promise<unknown>) => {
      const calls: unknown[][] = [];
      const spies = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args) => { calls.push(args); }));
      try { await act(harness(opts)); } finally { for (const spy of spies) spy.mockRestore(); }
      return { text: JSON.stringify(calls), calls, refusals: calls.filter(([event]) => event === 'drive.mcp.version-refused').map(([, fields]) => fields) };
    };

    it('says the version, the method, whether the caller was signed in and the code, for a 400 and a 401', async () => {
      const { refusals } = await logged({}, async (h) => {
        expect((await h.rpc('tools/list', undefined, asking('2026-07-28', { authorization: 'Bearer ada' }))).status).toBe(400);
        expect((await h.rpc('server/discover', undefined, asking('2026-07-28'))).status).toBe(401);
        expect((await h.rpc('tools/list', undefined, { ...asking('2026-07-28'), 'content-type': 'text/plain' })).status).toBe(400);
      });
      expect(refusals).toEqual([
        { version: '2026-07-28', method: 'tools/list', signedIn: 'yes', code: -32600 },
        { version: '2026-07-28', method: 'server/discover', signedIn: 'no', code: -32600 },
        { version: '2026-07-28', method: 'tools/list', signedIn: 'unknown', code: -32600 },
      ]);
    });

    it('keeps out the token, the body, the user agent and anything of another shape', async () => {
      const { text, refusals } = await logged({}, async (h) => {
        for (const authorization of ['Bearer ada', 'Bearer token-marker']) {
          await h.rpc('tools/call', { name: 'name-marker', arguments: { q: 'body-marker' } }, asking('version-marker', { authorization, 'user-agent': 'agent-marker' }));
          await h.rpc('method-marker 12', undefined, asking('2026-07-28\tx-marker', { authorization }));
          await h.app.request('/api/mcp', { method: 'POST', headers: asking('2026-07-28', { authorization }), body: '[{"method":"tools/list"},null]' });
        }
      });
      expect(refusals).toHaveLength(6);
      expect(refusals.slice(0, 3)).toEqual([
        { version: 'other', method: 'tools/call', signedIn: 'yes', code: -32600 },
        { version: 'other', method: 'other', signedIn: 'yes', code: -32600 },
        { version: '2026-07-28', method: 'other', signedIn: 'yes', code: -32600 },
      ]);
      expect(text).not.toMatch(/marker|Bearer/);
    });

    it('says nothing for a version that is served, or a body that is not JSON', async () => {
      const { refusals } = await logged({}, async (h) => {
        for (const version of ['2025-06-18', '2025-11-25']) await h.rpc('tools/list', undefined, asking(version));
        await h.app.request('/api/mcp', { method: 'POST', headers: asking('2026-07-28'), body: '{' });
      });
      expect(refusals).toEqual([]);
    });

    it('keeps the platform\'s own request line, one per request, with its id in the 401', async () => {
      let requestId = '';
      const { calls } = await logged({ log: true }, async (h) => {
        const res = await h.rpc('tools/list', undefined, asking('2026-07-28', { 'x-substrat-tenant': '01JZZZZZZZZZZZZZZZZZZZZZZA', 'x-substrat-scope': '01JZZZZZZZZZZZZZZZZZZZZZZB' }));
        expect(res.status).toBe(401);
        requestId = (await res.json() as { requestId: string }).requestId;
      });
      expect(requestId).toBeTruthy();
      const own = calls.map(String).filter((line) => line.includes(requestId));
      expect(own).toHaveLength(1);
      expect(own[0]).toContain('unauthenticated');
    });
  });
});

describe('a page in the browser cannot drive the endpoint as the person (CSRF)', () => {
  const saveFlow = { name: 'drive_save-flow', arguments: { name: 'Planted', enabled: true, graph: graph() } };

  it('does not take the session cookie: a cross-site POST carrying it is a 401, and saves nothing', async () => {
    const h = harness();
    const res = await h.rpc('tools/call', saveFlow, { 'content-type': 'application/json', cookie: 'session=ada', origin: 'https://evil.example' });
    expect(res.status).toBe(401);
    expect(h.store.save).not.toHaveBeenCalled();
    // A text/plain "simple" POST, the kind a form or a no-cors fetch sends with no preflight.
    const simple = await h.rpc('tools/call', saveFlow, { 'content-type': 'text/plain', cookie: 'session=ada' });
    expect(simple.status).not.toBe(200);
    expect(h.store.save).not.toHaveBeenCalled();
    expect(h.flowCalls).toHaveLength(0);
  });

  it('refuses a body that is not JSON, even with a valid bearer', async () => {
    const h = harness();
    const res = await h.rpc('tools/call', saveFlow, { 'content-type': 'text/plain', authorization: 'Bearer ada' });
    expect(res.status).toBe(415);
    expect(h.store.save).not.toHaveBeenCalled();
  });

  it('authenticates the flow routes by the bearer alone: the cookie is never forwarded', async () => {
    const h = harness();
    const res = await h.rpc('tools/call', saveFlow, { 'content-type': 'application/json', authorization: 'Bearer ada', cookie: 'session=ada' });
    expect(res.status).toBe(200);
    expect(h.store.save).toHaveBeenCalledTimes(1);
    expect(h.flowCalls.length).toBeGreaterThan(0);
    for (const headers of h.flowCalls) {
      expect(headers.get('cookie')).toBeNull();
      expect(headers.get('authorization')).toBe('Bearer ada');
    }
  });
});

describe('reaching a space', () => {
  it('lists every space the login is a member of, with its role, kind and whether it is read-only', async () => {
    const { value } = await harness().tool('drive_list-spaces');
    expect(value.spaces).toEqual([
      { slug: 'home', name: 'Home', role: 'owner', kind: 'storage', source: null, readOnly: false, categories: [] },
      { slug: 'bank', name: 'Bank', role: 'owner', kind: 'qonto', source: { provider: 'canopy.qonto', canUpload: false }, readOnly: true, categories: [{ id: 'statement', name: 'Statement' }] },
      { slug: 'a3docs', name: 'Gestoría', role: 'owner', kind: 'a3doc', source: { provider: 'canopy.a3doc', canUpload: true }, readOnly: false, categories: [] },
      { slug: 'shared', name: 'Shared', role: 'viewer', kind: 'storage', source: null, readOnly: true, categories: [] },
    ]);
  });

  it('sends a drive tool to the space it names, as the caller there, without the space argument', async () => {
    const h = harness();
    expect((await h.tool('drive_list-plugins', { space: 'bank' })).value).toEqual({ plugins: [{ id: 'qonto-view' }] });
    expect(h.bank.invoke).toHaveBeenCalledWith('drive/list-plugins', {}, expect.anything());
    expect(h.directory.scopeAs).toHaveBeenCalledWith('p-bank', 's-bank');
    // An operation that takes no input gets none, as over HTTP.
    expect((await h.tool('drive_get-source', { space: 'a3docs' })).value).toEqual({ source: { provider: 'canopy.a3doc', canUpload: true } });
    expect(h.a3docs.invoke).toHaveBeenCalledWith('drive/get-source', undefined, expect.anything());
  });

  it('works across spaces in one connection: no space is bound, and none is assumed', async () => {
    const h = harness();
    expect((await h.tool('drive_list-plugins', { space: 'home' })).value).toEqual({ plugins: [] });
    expect((await h.tool('drive_list-plugins', { space: 'bank' })).value).toEqual({ plugins: [{ id: 'qonto-view' }] });
    const unnamed = await h.tool('drive_get-source');
    expect(unnamed.isError).toBe(true);
    expect(unnamed.text).toContain('Say which space to act in');
    expect(h.home.invoke).not.toHaveBeenCalledWith('drive/get-source', expect.anything(), expect.anything());
  });

  it('never reaches a space the login is not a member of, whatever slug it names', async () => {
    const h = harness();
    // Not listed…
    expect((await h.tool('drive_list-spaces')).value.spaces.map((s: { slug: string }) => s.slug)).not.toContain('secret');
    // …and not reachable by naming it, through a drive tool or a space tool.
    for (const [name, args] of [
      ['drive_list-folders', { space: 'secret', folderId: 'root' }],
      ['drive_list-plugins', { space: 'secret' }],
      ['drive_list-space-folders', { space: 'secret' }],
    ] as const) {
      const refused = await h.tool(name, args);
      expect(refused.isError, name).toBe(true);
      expect(refused.text).toMatch(/no space 'secret' that you can open.*drive_list-spaces/);
    }
    // Refused before any stub exists for it: the directory said no, so the scope was never asked.
    expect(h.directory.scopeAs).not.toHaveBeenCalledWith(expect.anything(), 's-secret');
    expect(h.secret.invoke).not.toHaveBeenCalled();
    // A slug that does not exist reads the same, so a refusal says nothing about what exists.
    expect((await h.tool('drive_list-plugins', { space: 'nowhere' })).text).toBe((await h.tool('drive_list-plugins', { space: 'secret' })).text.replace('secret', 'nowhere'));
  });

  it('cannot use a space it is not a member of in a flow', async () => {
    const h = harness();
    const refused = await h.tool('drive_save-flow', { name: 'Exfiltrate', enabled: true, graph: graph({
      nodes: [
        { id: 't', type: 'trigger', on: 'arrived', spaces: ['secret'] },
        { id: 'copy', type: 'copy', space: 'a3docs', folderId: 'bancos', alsoIn: [] },
      ],
    }) });
    expect(refused).toMatchObject({ isError: true, text: "Only someone who owns the space 'secret' can use it in a flow." });
    expect(h.store.save).not.toHaveBeenCalled();
  });

  it('leaves out a space that no longer opens, and refuses it by name', async () => {
    const h = harness();
    expect((await h.tool('drive_list-spaces')).value.spaces.map((s: { slug: string }) => s.slug)).not.toContain('gone');
    expect(await h.tool('drive_list-plugins', { space: 'gone' })).toMatchObject({ isError: true });
  });

  it('lists every folder of a space by path, across pages and levels', async () => {
    const { value } = await harness().tool('drive_list-space-folders', { space: 'a3docs' });
    expect(value).toEqual({
      space: 'a3docs',
      folders: [{ id: 'root', path: '' }, { id: 'bancos', path: 'Bancos' }, { id: 'y2026', path: 'Bancos/2026' }, { id: 'facturas', path: 'Facturas' }],
      truncated: false,
    });
    const capped = await harness().tool('drive_list-space-folders', { space: 'a3docs', limit: 2 });
    expect(capped.value.folders).toHaveLength(2);
    expect(capped.value.truncated).toBe(true);
  });
});

describe('flows over MCP', () => {
  it('saves a flow as the signed-in login, through the same checks as the app', async () => {
    const h = harness();
    const saved = await h.tool('drive_save-flow', { name: 'Statements', enabled: true, graph: graph() });
    expect(saved.isError).toBe(false);
    expect(saved.value).toMatchObject({ id: 'new-id', name: 'Statements', spaces: [{ slug: 'bank', watch: true, write: false }, { slug: 'a3docs', watch: false, write: true }] });
    expect(h.store.save).toHaveBeenCalledWith(expect.objectContaining({ authorSub: 'ada', scopes: { watch: ['s-bank'], write: ['s-a3'] } }), true);
  });

  it('refuses a flow that names a space the caller does not own', async () => {
    const h = harness();
    const refused = await h.tool('drive_save-flow', { name: 'Leak', enabled: true, graph: graph({
      nodes: [
        { id: 't', type: 'trigger', on: 'arrived', spaces: ['bank'] },
        { id: 'copy', type: 'copy', space: 'shared', folderId: 'x', alsoIn: [] },
      ],
    }) });
    expect(refused.isError).toBe(true);
    expect(refused.text).toBe("Only someone who owns the space 'shared' can use it in a flow.");
    expect(h.store.save).not.toHaveBeenCalled();
  });

  it('saves, reads and previews a check for a folder by id, and says when the folder is gone', async () => {
    const looking = (folderId: string, space = 'a3docs') => graph({
      nodes: [
        { id: 't', type: 'trigger', on: 'arrived', spaces: ['a3docs'] },
        { id: 'in', type: 'check', condition: { field: 'in-folder', space, folderId, below: true } },
        { id: 'l', type: 'label', value: 'bank' },
      ],
      edges: [{ from: 't', to: 'in', branch: 'next' }, { from: 'in', to: 'l', branch: 'yes' }],
    });
    const h = harness({ flows: [stored('mine', { watch: ['s-a3'], write: [] }, { graph: looking('bancos') })] });
    const folders = [expect.objectContaining({ space: 'a3docs', folderId: 'bancos', state: 'found' })];
    const saved = await h.tool('drive_save-flow', { name: 'Bank', enabled: true, graph: looking('bancos') });
    expect(saved.isError).toBe(false);
    expect(saved.value).toMatchObject({ folders });
    expect((await h.tool('drive_get-flow', { id: 'mine' })).value).toMatchObject({ graph: looking('bancos'), folders });
    expect((await h.tool('drive_preview-flow', { graph: looking('bancos') })).value).toMatchObject({ matched: 0, folders });
    expect((await h.tool('drive_preview-flow', { graph: looking('gone') })).value).toMatchObject({ matched: 0, folders: [{ space: 'a3docs', folderId: 'gone', state: 'missing' }] });
    expect(await h.tool('drive_save-flow', { name: 'Bank', enabled: true, graph: looking('gone') })).toMatchObject({ isError: true, text: expect.stringContaining('or that you can’t see') as string });
    const wrongSpace = await h.tool('drive_save-flow', { name: 'Bank', enabled: true, graph: looking('bancos', 'bank') });
    expect(wrongSpace).toMatchObject({ isError: true, text: expect.stringContaining('a space the flow doesn’t watch') as string });
    // The guide the model reads names the check and where its id comes from.
    const { result } = await (await h.rpc('tools/list')).json() as { result: { tools: { name: string; description: string; inputSchema: unknown }[] } };
    const save = result.tools.find((t) => t.name === 'drive_save-flow')!;
    expect(save.description).toContain('in-folder { space, folderId');
    expect(save.description).toContain('drive_list-space-folders');
    expect(JSON.stringify(save.inputSchema)).toContain('in-folder');
  });

  it('refuses a copy into a folder the caller cannot add files to', async () => {
    const h = harness();
    const refused = await h.tool('drive_save-flow', { name: 'Statements', enabled: true, graph: graph({
      nodes: [
        { id: 't', type: 'trigger', on: 'arrived', spaces: ['bank'] },
        { id: 'copy', type: 'copy', space: 'a3docs', folderId: 'read-only', alsoIn: [] },
      ],
    }) });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('not one you can add files to');
    expect(h.store.save).not.toHaveBeenCalled();
  });

  it('refuses an incomplete flow with what is missing, from the shared schema', async () => {
    const h = harness();
    const noAction = await h.tool('drive_save-flow', { name: 'Nothing', enabled: true, graph: {
      versions: 'first', nodes: [{ id: 't', type: 'trigger', on: 'arrived', spaces: ['bank'] }], edges: [],
    } });
    expect(noAction.isError).toBe(true);
    expect(noAction.text).toMatch(/^This flow isn't complete: /);
    const noName = await h.tool('drive_save-flow', { enabled: true, graph: graph() });
    expect(noName.isError).toBe(true);
    expect(noName.text).toMatch(/^This flow isn't complete: /);
    expect(h.store.save).not.toHaveBeenCalled();
  });

  it('only lists and reads flows whose every space the caller owns', async () => {
    const h = harness({ flows: [stored('mine', { watch: ['s-bank'], write: ['s-a3'] }), stored('theirs', { watch: ['s-bank'], write: ['s-shared'] })] });
    const list = await h.tool('drive_list-flows');
    expect(list.value.flows.map((f: { id: string }) => f.id)).toEqual(['mine']);
    expect((await h.tool('drive_get-flow', { id: 'mine' })).value).toMatchObject({ id: 'mine', graph: graph() });
    const hidden = await h.tool('drive_get-flow', { id: 'theirs' });
    expect(hidden).toMatchObject({ isError: true, text: 'Flow not found.' });
    const notMine = await h.tool('drive_remove-flow', { id: 'theirs' });
    expect(notMine).toMatchObject({ isError: true, text: 'Flow not found.' });
    expect(h.store.delete).not.toHaveBeenCalled();
  });

  it('runs a switched-on flow over each space it watches, and refuses one that is off', async () => {
    const h = harness({ flows: [stored('on', { watch: ['s-bank'], write: ['s-a3'] }), stored('off', { watch: ['s-bank'], write: ['s-a3'] }, { enabled: false })] });
    expect((await h.tool('drive_run-flow', { id: 'on' })).value).toEqual({ started: true });
    expect(h.start).toHaveBeenCalledWith('s-bank', expect.any(String), 'on', expect.objectContaining({ flowId: 'on' }));
    expect(await h.tool('drive_run-flow', { id: 'off' })).toMatchObject({ isError: true, text: 'Turn the flow on before running it.' });
  });

  it('previews an unsaved flow without changing anything', async () => {
    const h = harness();
    const preview = await h.tool('drive_preview-flow', { graph: graph() });
    expect(preview.value).toMatchObject({ matched: 0, scanned: 0, truncated: false });
    expect(h.store.save).not.toHaveBeenCalled();
    const elsewhere = await h.tool('drive_preview-flow', { graph: graph({ nodes: [
      { id: 't', type: 'trigger', on: 'arrived', spaces: ['shared'] },
      { id: 'copy', type: 'copy', space: 'a3docs', folderId: 'bancos', alsoIn: [] },
    ] }) });
    expect(elsewhere).toMatchObject({ isError: true, text: "Only someone who owns the space 'shared' can use it in a flow." });
  });

  it('decides several deliveries in one call through the app route, each answering for itself', async () => {
    const h = harness({ flows: [stored('mine', { watch: ['s-bank'], write: ['s-a3'] })] });
    const item = (fileId: string) => ({ space: 'bank', flowId: 'mine', fileId, versionId: 'v1', decision: 'approve' });
    const decided = await h.tool('drive_decide-flow-delivery', { items: [item('a'), item('b'), item('a'), item('gone')] });
    expect(decided.value.results).toEqual([
      expect.objectContaining({ fileId: 'a', ok: true, state: 'approved' }),
      expect.objectContaining({ fileId: 'b', ok: true, state: 'approved' }),
      expect.objectContaining({ fileId: 'a', ok: false, status: 409, error: 'Someone already decided this one.' }),
      expect.objectContaining({ fileId: 'gone', ok: false, status: 409, error: 'There is no such delivery.' }),
    ]);
    expect(h.waiting).toEqual({ a: 'approved', b: 'approved' });
    // One at a time still works, and still answers the delivery.
    const again = await h.tool('drive_decide-flow-delivery', item('a'));
    expect(again).toMatchObject({ isError: true, text: 'Someone already decided this one.' });
  });
});
