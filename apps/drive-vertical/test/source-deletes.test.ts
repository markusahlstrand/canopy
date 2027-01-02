/**
 * A delete in a space connected to its own storage is for good, so nothing makes one without a
 * person's yes. Asked here the way each caller without a person asks: the assistant over the real
 * `/api/mcp`, WebDAV, and the API by itself. The drive is the real one.
 */
import { Hono } from 'hono';
import { expect, it, describe, vi } from 'vitest';
import { CHANGE_GIVEN_UP_MS, ROOT_FOLDER_ID } from '@canopy/scope-drive';
import { mountApi } from '@canopy/scope-drive/routes';
import { DELETE_CONFIRMED, DELETE_UNDOABLE, driveOperations, type SourceChange } from '@canopy/scope-drive/spec/model';
import type { ScopeStub } from '@substrat-run/kernel';
import { assistantAccess, mountAssistantMcp } from '../src/assistant-mcp';
import { world } from './source-world';

vi.setConfig({ testTimeout: 30_000 });

async function connected(kind: 's3' | 'ordinary' = 's3') {
  const w = await world(kind, { backup: [''] });
  if (kind === 's3') {
    for (const [key, text] of Object.entries({ 'a.txt': 'a', 'b.txt': 'b', 'Docs/c.txt': 'c' })) w.s3.put(key, text);
    await w.connect(); await w.sweep();
  }
  const ids = { tenantId: 't', scopeId: 's' } as unknown as Pick<ScopeStub, 'tenantId' | 'scopeId'>;
  const app = new Hono();
  mountAssistantMcp(app, driveOperations, async () => ({
    access: assistantAccess({
      listSites: async () => [{ slug: 'home', name: 'Home', scopeId: 's' }],
      resolveSiteScope: async (slug) => (slug === 'home' ? 's' : null),
      principalIn: async () => 'ada', settings: async () => null, scopeAs: async () => w.scope,
      uploadsAs: async () => { throw new Error('unexpected upload'); }, saveUploadLink: async () => ({ error: 'limit' }), inboxAccess: async () => null, inboxOf: async () => null, saveUploadFolderLink: async () => ({ error: 'limit' }),
    }, 'ada', async () => new Response('{}')), ids,
  }));
  mountApi(app, async () => w.scope, { mcp: false });
  const rpc = async (method: string, params: object) => (await (await app.request('https://drive.example/api/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ada' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })).json()) as any;
  const tool = async (name: string, args: object) => {
    const { result, error } = await rpc('tools/call', { name: `drive_${name}`, arguments: { space: 'home', ...args } });
    return { isError: !!error || result.isError === true, text: error ? JSON.stringify(error) : result.content[0].text as string };
  };
  const file = async (name: string) => (await w.list(ROOT_FOLDER_ID)).find((f) => f.name === name)!;
  const changes = async () => (await w.scope.invoke<{ changes: SourceChange[] }>('drive/source-changes', {})).changes;
  const keys = () => [...w.s3.objects.keys()].sort();
  return { w, app, rpc, tool, file, changes, keys };
}
const REFUSED = /Nothing was deleted.*a person has to do it in Canopy/;
const ALL = ['Docs/c.txt', 'a.txt', 'b.txt'];

describe('the assistant, in a space connected to its own storage', () => {
  it('deletes no file and no folder, whatever it adds to the call, and is told who can', async () => {
    const { w, tool, file, keys } = await connected();
    const { id } = await file('a.txt'), docs = await w.folderAt('Docs');
    const items = [{ path: 'a.txt', kind: 'file' }];
    for (const extra of [{}, { confirm: DELETE_CONFIRMED }, { confirm: DELETE_UNDOABLE }]) {
      for (const [name, args] of [['trash-file', { fileId: id }], ['delete-folder', { folderId: docs }], ['request-s3-change', { folderId: ROOT_FOLDER_ID, request: { op: 'delete', items } }]] as const) {
        const { isError, text } = await tool(name, { ...args, ...extra });
        expect(isError, name).toBe(true);
        expect(text, name).toMatch(REFUSED);
      }
    }
    expect(await w.asks()).toEqual([]);
    await w.deliver();
    expect(keys()).toEqual(ALL);
    expect((await file('a.txt')).id).toBe(id);
  });

  it('does not try a person’s failed delete again, and leaves it for a person to', async () => {
    const { w, tool, file, changes, keys } = await connected();
    const docs = await w.folderAt('Docs');
    await w.scope.invoke('drive/trash-file', { fileId: (await file('a.txt')).id, confirm: DELETE_CONFIRMED });
    await w.scope.invoke('drive/delete-folder', { folderId: docs, confirm: DELETE_CONFIRMED });
    w.clock.now += CHANGE_GIVEN_UP_MS + 1;
    const failed = await changes();
    expect(failed.map((c) => [c.op, c.kind, c.state])).toEqual([['delete', 'file', 'failed'], ['delete', 'folder', 'failed']]);
    const asked = (await w.asks()).length;
    const { seen } = await w.scope.invoke<{ seen: string }>('drive/folder-contents', { folderId: docs });
    for (const { id } of failed) for (const extra of [{}, { confirm: DELETE_CONFIRMED }, { confirm: DELETE_CONFIRMED, seen }, { confirm: DELETE_UNDOABLE }]) {
      expect((await tool('answer-source-change', { changeId: id, answer: 'retry', ...extra })).text).toMatch(REFUSED);
    }
    expect(await changes()).toEqual(failed);
    expect(await w.asks()).toHaveLength(asked);
    await w.deliver();
    expect(keys()).toEqual(ALL);
  });

  it('still renames, moves and makes folders, and tries those again', async () => {
    const { w, tool, file, changes, keys } = await connected();
    const { id } = await file('a.txt');
    expect((await tool('rename-file', { fileId: id, name: 'z.txt' })).isError).toBe(false);
    w.clock.now += CHANGE_GIVEN_UP_MS + 1;
    expect((await tool('answer-source-change', { changeId: (await changes())[0]!.id, answer: 'retry' })).isError).toBe(false);
    expect((await tool('move-file', { fileId: (await file('b.txt')).id, folderId: await w.folderAt('Docs') })).isError).toBe(false);
    expect((await tool('create-folder', { parentId: ROOT_FOLDER_ID, name: 'New' })).isError).toBe(false);
    await w.deliver();
    expect(keys()).toEqual(['Docs/b.txt', 'Docs/c.txt', 'z.txt']);
  });

  it('is told so by the tools, which offer no way to confirm', async () => {
    const { rpc } = await connected();
    const { result } = await rpc('tools/list', {});
    const tools = new Map((result.tools as any[]).map((t) => [t.name, t]));
    for (const name of ['drive_trash-file', 'drive_delete-folder', 'drive_request-s3-change', 'drive_answer-source-change']) {
      expect(tools.get(name).description, name).toMatch(/refused.*a person has to/);
    }
    for (const tool of tools.values()) expect(Object.keys(tool.inputSchema.properties ?? {}), tool.name).not.toContain('confirm');
  });
});

it('keeps the undoable trash for the assistant in a space of Canopy’s own', async () => {
  const { w, tool, file } = await connected('ordinary');
  const { id } = await w.scope.invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name: 'note.txt' });
  expect((await tool('trash-file', { fileId: id })).isError).toBe(false);
  expect(await file('note.txt')).toBeUndefined();
  expect((await tool('restore-file', { fileId: id })).isError).toBe(false);
  expect((await file('note.txt')).id).toBe(id);
});

it('asks nothing of the storage for a plain trash, as v1 sends one before it knows the space is connected', async () => {
  const { w, file, keys } = await connected();
  const { id } = await file('a.txt');
  await expect(w.scope.invoke('drive/trash-file', { fileId: id })).rejects.toThrow(REFUSED);
  expect(await w.asks()).toEqual([]);
  await w.deliver();
  expect(keys()).toEqual(ALL);
  expect((await file('a.txt')).id).toBe(id);
});

it('refuses any caller of the API that does not say a person confirmed, and takes the app’s yes', async () => {
  const { w, app, file, keys } = await connected();
  const { id } = await file('a.txt'), docs = await w.folderAt('Docs');
  const send = (path: string) => app.request('https://drive.example/api' + path, { method: 'DELETE' });
  for (const path of [`/files/${id}`, `/folders/${docs}`]) {
    const refused = await send(path);
    expect(refused.status).toBe(403);
    expect(await refused.text()).toMatch(REFUSED);
    expect((await send(`${path}?confirm=yes`)).status).toBe(400);
  }
  expect(await w.asks()).toEqual([]);
  for (const path of [`/files/${id}`, `/folders/${docs}`]) expect((await send(`${path}?confirm=${DELETE_CONFIRMED}`)).status).toBe(200);
  await w.deliver();
  expect(keys()).toEqual(['b.txt']);
});
