/// <reference types="node" />
/**
 * Uploads through the assistant's MCP endpoint and upload links, against the REAL drive module
 * (`SqliteScopeHost`): the permission checks, the duplicate rule, the a3doc send and the `arrived`
 * queue are the kernel's and the module's own, not fakes of them.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId, type ScopeId } from '@substrat-run/contracts';
import { ulid, type ScopeStub } from '@substrat-run/kernel';
import { driveManifest, driveModule, ROOT_FOLDER_ID } from '@canopy/scope-drive';
import { driveOperations } from '@canopy/scope-drive/spec/model';
import { ROLES } from '../src/provision';
import { assistantAccess, mountAssistantMcp, MAX_MCP_BODY_BYTES, type AssistantDirectory } from '../src/assistant-mcp';
import { checkedUpload, decodeBase64, mountUploadLinks, uploadToFolder, uploadTokenHash, uploadTypeOf, MAX_INLINE_UPLOAD_BYTES, UPLOAD_LINK_TTL_MS, type UploadTarget } from '../src/upload';
import { claimUploadLink, createUploadLink, MAX_LIVE_UPLOAD_LINKS, peekUploadLink } from '../src/upload-links';
import type { DirectorySql } from '../src/space-creation';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const PDF = new TextEncoder().encode('%PDF-1.7\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n');
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

/** A ZIP of stored (uncompressed) entries: local headers, central directory, end record. CRCs are left 0. */
function zipOf(entries: { name: string; data: string }[]): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [], central: Uint8Array[] = [];
  let offset = 0;
  const header = (size: number, write: (v: DataView, bytes: Uint8Array) => void) => {
    const bytes = new Uint8Array(size); write(new DataView(bytes.buffer), bytes); return bytes;
  };
  for (const entry of entries) {
    const name = enc.encode(entry.name), data = enc.encode(entry.data);
    const local = header(30 + name.length, (v, b) => {
      v.setUint32(0, 0x04034b50, true); v.setUint16(8, 0, true); v.setUint32(18, data.length, true); v.setUint32(22, data.length, true);
      v.setUint16(26, name.length, true); b.set(name, 30);
    });
    central.push(header(46 + name.length, (v, b) => {
      v.setUint32(0, 0x02014b50, true); v.setUint16(10, 0, true); v.setUint32(20, data.length, true); v.setUint32(24, data.length, true);
      v.setUint16(28, name.length, true); v.setUint32(42, offset, true); b.set(name, 46);
    }));
    parts.push(local, data);
    offset += local.length + data.length;
  }
  const size = central.reduce((n, c) => n + c.length, 0);
  const end = header(22, (v) => {
    v.setUint32(0, 0x06054b50, true); v.setUint16(8, entries.length, true); v.setUint16(10, entries.length, true);
    v.setUint32(12, size, true); v.setUint32(16, offset, true);
  });
  const all = [...parts, ...central, end];
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of all) { out.set(p, at); at += p.length; }
  return out;
}

function linkDb(): DirectorySql {
  const db = new DatabaseSync(':memory:');
  return { exec: (query, ...values) => { const stmt = db.prepare(query); return stmt.columns().length ? stmt.all(...values) : (stmt.run(...values), []); } };
}

/**
 * One install with three spaces: `files` (plain storage), `gestoria` (a3doc, takes uploads) and
 * `bank` (a Qonto mirror). Ada owns all three; in `files` Eve is an editor and Vic a viewer.
 * Mallory is signed in and in no space at all.
 */
async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'upload-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'up', name: 'Up' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionBlobStore(staff, { tenantId: t, vertical: 'drive', binding: 'BLOBS' });
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);

  const spaces: Record<string, ScopeId> = {};
  const bound = new Map<string, string>(); // `${scope}|${sub}` → principal
  const bind = async (slug: string, sub: string, role: string) => {
    const p = principalId.parse(ulid());
    await host.admin.assignRole(staff, { principalId: p, roleKey: role, node: { tenantId: t, scopeId: spaces[slug]! } });
    bound.set(`${spaces[slug]}|${sub}`, p);
  };
  for (const slug of ['files', 'gestoria', 'bank']) {
    const s = scopeId.parse(ulid());
    spaces[slug] = s;
    await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
    await host.admin.activateScope(staff, t, s);
    await bind(slug, 'ada', 'owner');
  }
  await bind('files', 'eve', 'editor');
  await bind('files', 'vic', 'viewer');
  const as = (slug: string, sub = 'ada') => host.getScope(principalId.parse(bound.get(`${spaces[slug]}|${sub}`)!), t, spaces[slug]!);

  // The a3doc tree: the folder a sales invoice goes in, and an accounting category for its month.
  const ada = await as('gestoria');
  const folder = async (parentId: string, name: string) => (await ada.invoke<{ id: string }>('drive/create-folder', { parentId, name })).id;
  const emitidas = await folder(await folder(ROOT_FOLDER_ID, 'Facturas a contabilizar'), 'Facturas emitidas');
  const month = await folder(await folder(await folder(await folder(ROOT_FOLDER_ID, 'CONTABILIDAD-ACCOUNTING'), 'DOC CONTABLE-DOC ACCOUNTING'), '2026'), '11');
  await ada.invoke('drive/record-source', { provider: 'canopy.a3doc', connectionId: 'c', account: 'ACME', folder: 'F', canUpload: true });
  await (await as('bank')).invoke('drive/record-source', { provider: 'canopy.qonto', connectionId: 'q', account: 'ACME', folder: '', canUpload: false });
  const inFiles = await (await as('files')).invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Invoices' });

  const afterWrite = vi.fn(async () => {});
  const stored = vi.fn();
  const targetAs = async (principal: string, scope: string): Promise<Omit<UploadTarget, 'scope'>> => ({
    store: async (fileId, name, mime, body) => {
      stored(scope, name, mime, 'byteLength' in body ? body.byteLength : `stream of ${body.length}`);
      const bytes = await host.attachments(principalId.parse(principal), t, scopeId.parse(scope));
      return (await bytes.upload({ entity: { entityType: 'file', entityId: fileId }, filename: name, contentType: mime, visibility: 'internal', body })).id;
    },
    read: async (attachment, max) => {
      const opened = await (await host.attachments(principalId.parse(principal), t, scopeId.parse(scope))).open(attachment);
      return opened && opened.body.byteLength <= max ? opened.body : null;
    },
    afterWrite,
  });
  const links = linkDb();
  let offset = 0;
  const clock = () => Date.now() + offset;
  const directory: AssistantDirectory = {
    listSites: async () => Object.entries(spaces).map(([slug, id]) => ({ slug, name: slug, scopeId: id })),
    resolveSiteScope: async (slug) => spaces[slug] ?? null,
    principalIn: async (scope, sub) => bound.get(`${scope}|${sub}`) ?? null,
    settings: async () => null,
    scopeAs: (principal, scope) => host.getScope(principalId.parse(principal), t, scopeId.parse(scope)),
    uploadsAs: targetAs,
    saveUploadLink: async (link) => createUploadLink(links, { ...link, now: clock() }),
  };

  const app = new Hono();
  app.onError((err, c) => (err instanceof HTTPException ? c.json({ detail: err.message }, err.status) : c.json({ detail: String(err) }, 500)));
  mountAssistantMcp(app, driveOperations, async (_c, headers) => {
    const sub = headers.get('authorization')?.replace(/^Bearer /, '');
    if (!sub) throw new HTTPException(401, { message: 'unauthorized' });
    return {
      access: assistantAccess(directory, sub, async () => new Response('{}'), 'https://canopy.test'),
      ids: { tenantId: t, scopeId: spaces.files! } as Pick<ScopeStub, 'tenantId' | 'scopeId'>,
    };
  });
  mountUploadLinks(app, async () => ({
    peek: async (hash) => peekUploadLink(links, hash, clock()),
    claim: async (hash) => claimUploadLink(links, hash, clock()),
    targetFor: async (sub, scope) => {
      const principal = bound.get(`${scope}|${sub}`);
      if (!principal) return null;
      return { scope: await host.getScope(principalId.parse(principal), t, scopeId.parse(scope)), ...(await targetAs(principal, scope)) };
    },
    now: clock,
  }));

  let id = 0;
  const tool = async (sub: string, name: string, args: Record<string, unknown>) => {
    const res = await app.request('/api/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${sub}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
    const body = await res.json() as { result: { content: { text: string }[]; isError?: boolean } };
    const text = body.result.content[0]!.text;
    return { isError: body.result.isError === true, text, value: body.result.isError ? null : JSON.parse(text) };
  };
  const put = (url: string, body: Uint8Array, headers: Record<string, string> = { 'content-type': 'application/pdf' }) =>
    app.request(new URL(url).pathname, { method: 'PUT', headers, body });

  const count = async (slug: string, sql: string) => Number((await host.admin.queryScope(staff, t, spaces[slug]!, { sql })).rows[0]![0]);
  const files = (slug: string) => count(slug, 'SELECT COUNT(*) FROM drive_files');
  const sends = (slug: string) => count(slug, "SELECT COUNT(*) FROM _substrat_outbox WHERE type = 'a3doc.files-requested'");
  const lastSend = async () => JSON.parse(String((await host.admin.queryScope(staff, t, spaces.gestoria!, { sql: "SELECT payload FROM _substrat_outbox WHERE type = 'a3doc.files-requested' ORDER BY id DESC LIMIT 1" })).rows[0]![0])) as Record<string, unknown>;
  const arrivals = async (slug: string) => (await (await as(slug)).invoke<{ items: { fileId: string; trigger: string; actor: string | null }[] }>('drive/automation-claim', {})).items;

  /** The version each file of this name has now: null for one nothing was written to. */
  const current = async (slug: string, name: string) => (await host.admin.queryScope(staff, t, spaces[slug]!, { sql: `SELECT current_version_id FROM drive_files WHERE name = '${name}'` })).rows.map((row) => row[0]);
  const versions = (slug: string, fileId: string) => count(slug, `SELECT COUNT(*) FROM drive_file_versions WHERE file_id = '${fileId}'`);
  return { app, tool, put, as, bind, bound, spaces, emitidas, month, inFiles, afterWrite, stored, files, sends, lastSend, arrivals, versions, current, targetAs, links, advance: (ms: number) => { offset += ms; } };
}

describe('drive_upload-file', () => {
  it('files a document for an owner, as a new version that arrives for flows', async () => {
    const w = await world();
    const up = await w.tool('ada', 'drive_upload-file', { space: 'files', folderId: w.inFiles.id, name: 'Invoice 7.pdf', contentBase64: b64(PDF) });
    expect(up.isError).toBe(false);
    expect(up.value).toMatchObject({ created: true, file: { name: 'Invoice 7.pdf', folderId: w.inFiles.id }, source: null });
    expect(up.value.file.currentVersionId).toEqual(expect.any(String));
    expect(w.stored).toHaveBeenCalledWith(w.spaces.files, 'Invoice 7.pdf', 'application/pdf', PDF.byteLength);
    // The same `arrived` an app upload queues, with the uploader as the actor, and the dispatcher kicked.
    expect(await w.arrivals('files')).toEqual([expect.objectContaining({ fileId: up.value.file.id, trigger: 'arrived', actor: w.bound.get(`${w.spaces.files}|ada`) })]);
    expect(w.afterWrite).toHaveBeenCalledTimes(1);
  });

  it('lets an editor upload, and denies a viewer before anything is written', async () => {
    const w = await world();
    expect((await w.tool('eve', 'drive_upload-file', { space: 'files', folderId: w.inFiles.id, name: 'a.pdf', contentBase64: b64(PDF) })).value).toMatchObject({ created: true });
    const before = await w.files('files');
    const denied = await w.tool('vic', 'drive_upload-file', { space: 'files', folderId: w.inFiles.id, name: 'b.pdf', contentBase64: b64(PDF) });
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain('owner or editor');
    expect(await w.files('files')).toBe(before);
    expect(w.stored).toHaveBeenCalledTimes(1);
    // A viewer asking for a name that exists is denied too, not handed the file.
    expect((await w.tool('vic', 'drive_upload-file', { space: 'files', folderId: w.inFiles.id, name: 'a.pdf', contentBase64: b64(PDF) })).isError).toBe(true);
  });

  it('is the kernel that refuses a viewer, even past the early check', async () => {
    const w = await world();
    // Straight at the module, as the shared upload path calls it: ensure-file checks drive:write itself.
    await expect((await w.as('files', 'vic')).invoke('drive/ensure-file', { folderId: w.inFiles.id, name: 'x.pdf' })).rejects.toThrow();
  });

  it('checks who may write before it decodes or looks at the bytes', async () => {
    const w = await world();
    // Bytes that would fail decoding: the refusal a viewer or non-member gets is about access, not about them.
    const viewer = await w.tool('vic', 'drive_upload-file', { space: 'files', folderId: w.inFiles.id, name: 'a.pdf', contentBase64: '***' });
    expect(viewer.isError).toBe(true);
    expect(viewer.text).toContain('owner or editor');
    const stranger = await w.tool('mallory', 'drive_upload-file', { space: 'files', folderId: w.inFiles.id, name: 'a.pdf', contentBase64: '***' });
    expect(stranger.text).toMatch(/no space 'files' that you can open/);
    // The same bytes from an owner are judged on what they are.
    expect((await w.tool('ada', 'drive_upload-file', { space: 'files', folderId: w.inFiles.id, name: 'a.pdf', contentBase64: '***' })).text).toContain('not valid base64');
  });

  it('refuses a space the login is not a member of', async () => {
    const w = await world();
    const refused = await w.tool('mallory', 'drive_upload-file', { space: 'files', folderId: w.inFiles.id, name: 'a.pdf', contentBase64: b64(PDF) });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.text).toMatch(/no space 'files' that you can open/);
    expect(w.stored).not.toHaveBeenCalled();
  });

  it('files an invoice in an a3doc folder and its accounting category, and a repeat returns it without sending it again', async () => {
    const w = await world();
    const args = { space: 'gestoria', folderId: w.emitidas, name: 'F-2026-0042.pdf', contentBase64: b64(PDF), alsoIn: [w.month] };
    const first = await w.tool('ada', 'drive_upload-file', args);
    expect(first.value).toMatchObject({
      created: true,
      source: { provider: 'canopy.a3doc', sent: true, alsoIn: ['CONTABILIDAD-ACCOUNTING/DOC CONTABLE-DOC ACCOUNTING/2026/11'] },
    });
    expect(await w.lastSend()).toMatchObject({ directory: 'Facturas a contabilizar/Facturas emitidas', alsoIn: ['CONTABILIDAD-ACCOUNTING/DOC CONTABLE-DOC ACCOUNTING/2026/11'] });
    expect(await w.sends('gestoria')).toBe(1);

    const again = await w.tool('ada', 'drive_upload-file', args);
    expect(again.value).toMatchObject({ created: false, file: { id: first.value.file.id, currentVersionId: first.value.file.currentVersionId }, source: null });
    // Nothing stored, no new version, and a3doc is not asked twice.
    expect(w.stored).toHaveBeenCalledTimes(1);
    expect(await w.sends('gestoria')).toBe(1);
    expect(await w.arrivals('gestoria')).toHaveLength(1);
  });

  it('lets only one of two uploads racing to a new name become its version; the other returns it', async () => {
    const w = await world();
    const scope = await w.as('files');
    const ada = w.bound.get(`${w.spaces.files}|ada`)!;
    const plain = { scope, ...(await w.targetAs(ada, w.spaces.files!)) };
    // The loser has seen the name empty and stored its bytes when the winner lands its whole upload.
    const loser: UploadTarget = {
      ...plain,
      store: async (fileId, name, mime, body) => {
        const id = await plain.store(fileId, name, mime, body);
        await uploadToFolder(plain, { folderId: w.inFiles.id, name, mime, body: async () => body, existing: 'keep' });
        return id;
      },
    };
    const lost = await uploadToFolder(loser, { folderId: w.inFiles.id, name: 'race.pdf', mime: 'application/pdf', body: async () => PDF, existing: 'keep' });
    expect(lost).toMatchObject({ created: false, wrote: false, source: null });
    expect(lost.file.current_version_id).toEqual(expect.any(String));
    expect(await w.versions('files', lost.file.id)).toBe(1);
    expect(await w.arrivals('files')).toHaveLength(1);

    // "New → …" (refuse) answers the loser with the usual 409.
    const refusing: UploadTarget = { ...loser };
    await expect(uploadToFolder(refusing, { folderId: w.inFiles.id, name: 'race-2.pdf', mime: 'application/pdf', body: async () => PDF, existing: 'refuse' }))
      .rejects.toThrow("already has a file named 'race-2.pdf'");

    // The app's drag-and-drop (version) keeps writing a new version, as for any existing file.
    const versioning: UploadTarget = { ...loser };
    const both = await uploadToFolder(versioning, { folderId: w.inFiles.id, name: 'race-3.pdf', mime: 'application/pdf', body: async () => PDF, existing: 'version' });
    expect(await w.versions('files', both.file.id)).toBe(2);
  });

  it('refuses alsoIn outside a3doc, and a category folder that is not there, before writing', async () => {
    const w = await world();
    const storage = await w.tool('ada', 'drive_upload-file', { space: 'files', folderId: w.inFiles.id, name: 'a.pdf', contentBase64: b64(PDF), alsoIn: [w.inFiles.id] });
    expect(storage).toMatchObject({ isError: true });
    expect(storage.text).toContain('files a document in one folder');
    const missing = await w.tool('ada', 'drive_upload-file', { space: 'gestoria', folderId: w.emitidas, name: 'a.pdf', contentBase64: b64(PDF), alsoIn: ['no-such-folder'] });
    expect(missing).toMatchObject({ isError: true });
    expect(missing.text).toContain("no category folder 'no-such-folder'");
    expect(w.stored).not.toHaveBeenCalled();
    expect(await w.sends('gestoria')).toBe(0);
  });

  it('keeps a Qonto space read-only', async () => {
    const w = await world();
    const refused = await w.tool('ada', 'drive_upload-file', { space: 'bank', folderId: ROOT_FOLDER_ID, name: 'receipt.pdf', contentBase64: b64(PDF) });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.text).toContain('mirrors a Qonto account, so nothing can be uploaded here');
    expect(await w.files('bank')).toBe(0);
  });

  it('refuses a type it does not take, bytes that are not what the name says, and bad or oversized input', async () => {
    const w = await world();
    const call = (name: string, contentBase64: string) => w.tool('ada', 'drive_upload-file', { space: 'files', folderId: w.inFiles.id, name, contentBase64 });
    expect((await call('run.exe', b64(PDF))).text).toContain("'.exe' can't be uploaded");
    expect((await call('page.html', b64(new TextEncoder().encode('<p>hi</p>')))).text).toContain("'.html' can't be uploaded");
    expect((await call('fake.pdf', b64(new TextEncoder().encode('not a pdf')))).text).toContain('not a .pdf file');
    expect((await call('a.pdf', '***')).text).toContain('not valid base64');
    expect((await call('a.pdf', 'A'.repeat(Math.ceil((MAX_INLINE_UPLOAD_BYTES + 3) / 3) * 4))).text).toContain('drive_create-upload-link');
    expect(w.stored).not.toHaveBeenCalled();
  });

  it('refuses an MCP request too large to hold before parsing it', async () => {
    const w = await world();
    const res = await w.app.request('/api/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ada', 'content-length': String(MAX_MCP_BODY_BYTES + 1) }, body: '{}' });
    expect(res.status).toBe(413);
  });
});

describe('drive_create-upload-link', () => {
  const linkFor = async (w: Awaited<ReturnType<typeof world>>, sub = 'ada', over: Record<string, unknown> = {}) =>
    w.tool(sub, 'drive_create-upload-link', { space: 'gestoria', folderId: w.emitidas, name: 'F-2026-0043.pdf', alsoIn: [w.month], ...over });

  it('takes the bytes once, filed as drive_upload-file would, including a3doc categories', async () => {
    const w = await world();
    const link = await linkFor(w);
    expect(link.value).toMatchObject({ method: 'PUT', contentType: 'application/pdf', url: expect.stringMatching(/^https:\/\/canopy\.test\/api\/upload-links\/canopy_up_/) });
    // Only the hash is kept.
    const token = link.value.url.split('/').pop()!;
    expect([...w.links.exec('SELECT token_hash FROM canopy_upload_links')]).toEqual([{ token_hash: await uploadTokenHash(token) }]);

    const res = await w.put(link.value.url, PDF);
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ created: true, source: { sent: true, alsoIn: ['CONTABILIDAD-ACCOUNTING/DOC CONTABLE-DOC ACCOUNTING/2026/11'] } });
    expect(await w.sends('gestoria')).toBe(1);
    expect(await w.arrivals('gestoria')).toHaveLength(1);

    // Used once: a second PUT, even of the same bytes, is refused.
    const second = await w.put(link.value.url, PDF);
    expect(second.status).toBe(410);
    expect(w.stored).toHaveBeenCalledTimes(1);
  });

  it('expires after ten minutes', async () => {
    const w = await world();
    const link = await linkFor(w);
    w.advance(10 * 60 * 1000 + 1);
    const res = await w.put(link.value.url, PDF);
    expect(res.status).toBe(410);
    expect(w.stored).not.toHaveBeenCalled();
    expect(await w.sends('gestoria')).toBe(0);
  });

  it('is refused to a viewer when asked for, and to someone removed from the space when used', async () => {
    const w = await world();
    const viewer = await linkFor(w, 'vic', { space: 'files', folderId: w.inFiles.id, alsoIn: undefined });
    expect(viewer).toMatchObject({ isError: true });
    expect(viewer.text).toContain('owner or editor');

    const eve = await linkFor(w, 'eve', { space: 'files', folderId: w.inFiles.id, alsoIn: undefined });
    w.bound.delete(`${w.spaces.files}|eve`);
    const res = await w.put(eve.value.url, PDF);
    expect(res.status).toBe(403);
    expect(w.stored).not.toHaveBeenCalled();
  });

  /** A PDF of `size` bytes, sent as a network does: some at a time, with `said` as its size. */
  const send = (w: Awaited<ReturnType<typeof world>>, url: string, size: number, { start = PDF, said = size, type = 'application/pdf' }: { start?: Uint8Array; said?: number | null; type?: string } = {}) => {
    let at = 0;
    const read = vi.fn();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        read();
        if (at >= size) return controller.close();
        const chunk = new Uint8Array(Math.min(1024 * 1024, size - at)).fill(0x20);
        if (at === 0) chunk.set(start);
        at += chunk.length;
        controller.enqueue(chunk);
      },
      cancel,
    }, { highWaterMark: 0 });
    const request = new Request(url, { method: 'PUT', headers: { 'content-type': type, ...(said === null ? {} : { 'content-length': String(said) }) }, body, duplex: 'half' } as RequestInit);
    return { answer: w.app.request(request), read, cancel };
  };
  const MB = 1024 * 1024;
  const plain = { space: 'files', alsoIn: undefined };

  it('takes a large file as it arrives, and keeps every byte of it', async () => {
    const w = await world();
    const link = await linkFor(w, 'ada', { ...plain, folderId: w.inFiles.id, name: 'Drawings.pdf' });
    expect(link.value.maxBytes).toBe(95 * MB);
    const res = await send(w, link.value.url, 30 * MB + 7).answer;
    expect(res.status).toBe(201);
    expect(w.stored).toHaveBeenCalledWith(w.spaces.files, 'Drawings.pdf', 'application/pdf', `stream of ${30 * MB + 7}`);
    const { file } = await res.json() as { file: { id: string } };
    expect(await (await w.as('files')).invoke('drive/get-file', { fileId: file.id })).toMatchObject({ version: { size: 30 * MB + 7, mime: 'application/pdf' } });
  });

  it('stores nothing of a large file that is not what it says', async () => {
    const w = await world();
    const mint = async (name: string) => (await linkFor(w, 'ada', { ...plain, folderId: w.inFiles.id, name })).value.url as string;
    const text = new TextEncoder().encode('no pdf');
    const wrong = send(w, await mint('a.pdf'), 26 * MB, { start: text });
    expect((await wrong.answer).status).toBe(415);
    // And the rest of it is not waited for.
    expect(wrong.cancel).toHaveBeenCalledTimes(1);
    expect(wrong.read.mock.calls.length).toBeLessThan(3);
    expect((await send(w, await mint('a.xlsx'), 26 * MB, { start: text, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }).answer).status).toBe(415);
    expect(w.stored).not.toHaveBeenCalled();
    // Of another size than it said: refused as it is stored, so no version names it.
    const short = await send(w, await mint('b.pdf'), 26 * MB, { said: 27 * MB }).answer;
    expect({ status: short.status, ...(await short.json() as object) }).toMatchObject({ status: 500, detail: expect.stringMatching(/bytes/) });
    expect(await w.current('files', 'b.pdf')).toEqual([null]);
    // A large one that gives no size is not read to its end.
    const silent = send(w, await mint('c.pdf'), 60 * MB, { said: null });
    expect((await silent.answer).status).toBe(413);
    expect(silent.read.mock.calls.length).toBeLessThan(30);
    expect(await count(w)).toBe(0);
  });
  const count = async (w: Awaited<ReturnType<typeof world>>) => (await w.arrivals('files')).length;

  it('goes by what the space can take on', async () => {
    const w = await world();
    const over = await linkFor(w, 'ada', { ...plain, folderId: w.inFiles.id });
    const refused = send(w, over.value.url, 96 * MB);
    expect((await refused.answer).status).toBe(413);
    expect(await (await send(w, over.value.url, 96 * MB).answer).json()).toMatchObject({ detail: 'A file may be up to 95 MB here.' });
    expect(refused.read.mock.calls.length).toBeLessThan(3);
    // One that is sent on to a source: Substrat sends no more than this.
    const on = await linkFor(w);
    expect(on.value.maxBytes).toBe(50 * MB);
    expect((await send(w, on.value.url, 51 * MB).answer).status).toBe(413);
    // Neither spent the link.
    expect((await w.put(on.value.url, PDF)).status).toBe(201);
  });

  it('checks the type and size, without spending the link on a mistake it can name first', async () => {
    const w = await world();
    const link = await linkFor(w);
    expect((await w.put(link.value.url, PDF, { 'content-type': 'image/png' })).status).toBe(415);
    expect((await w.put(link.value.url, PDF, { 'content-type': 'application/pdf', 'content-length': String(51 * 1024 * 1024) })).status).toBe(413);
    // Still usable.
    expect((await w.put(link.value.url, PDF)).status).toBe(201);
    // Bytes that are not a PDF are caught after reading, and that spends it.
    const other = await linkFor(w, 'ada', { name: 'other.pdf' });
    expect((await w.put(other.value.url, new TextEncoder().encode('nope'))).status).toBe(415);
  });

  it('answers with the existing file for a name already taken, without filing it again', async () => {
    const w = await world();
    await w.tool('ada', 'drive_upload-file', { space: 'gestoria', folderId: w.emitidas, name: 'F-2026-0043.pdf', contentBase64: b64(PDF) });
    const link = await linkFor(w);
    const res = await w.put(link.value.url, PDF);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ created: false });
    expect(await w.sends('gestoria')).toBe(1);
  });

  it('refuses an unknown token', async () => {
    const w = await world();
    expect((await w.put('https://canopy.test/api/upload-links/canopy_up_nope', PDF)).status).toBe(410);
  });
});

describe('upload checks', () => {
  it('knows each accepted type by its bytes', () => {
    expect(checkedUpload('a.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe('image/png');
    expect(checkedUpload('a.JPG', new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    const docx = zipOf([{ name: '[Content_Types].xml', data: '<Types/>' }, { name: 'word/document.xml', data: '<w:document/>' }]);
    expect(checkedUpload('a.docx', docx)).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(checkedUpload('a.xlsx', docx)).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const odt = zipOf([{ name: 'mimetype', data: 'application/vnd.oasis.opendocument.text' }, { name: 'content.xml', data: '<office/>' }]);
    expect(checkedUpload('a.odt', odt)).toBe('application/vnd.oasis.opendocument.text');
    expect(checkedUpload('a.heic', new Uint8Array([0, 0, 0, 0x18, ...new TextEncoder().encode('ftypheic')]))).toBe('image/heic');
    expect(checkedUpload('factura.xsig', new TextEncoder().encode('<?xml version="1.0"?><fe:Facturae/>'))).toBe('application/xml');
    expect(() => checkedUpload('a.csv', new Uint8Array([0x61, 0x00, 0x62]))).toThrow('not a .csv file');
    // A ZIP that is only a ZIP is an archive, whatever it is named.
    const notes = zipOf([{ name: 'notes.txt', data: 'hello' }]);
    expect(() => checkedUpload('invoice.docx', notes)).toThrow('not a .docx file');
    expect(() => checkedUpload('invoice.odt', notes)).toThrow('not a .odt file');
    // An OpenDocument package must name its own type, not another's.
    expect(() => checkedUpload('a.ods', odt)).toThrow('not a .ods file');
    // The signature alone is not a package.
    expect(() => checkedUpload('a.docx', new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1]))).toThrow('not a .docx file');
    // Only the table's own extensions, never inherited names.
    for (const name of ['invoice.constructor', 'a.__proto__', 'a.toString', 'a.hasOwnProperty']) {
      expect(() => uploadTypeOf(name), name).toThrow("can't be uploaded");
    }
    expect(() => checkedUpload('a.pdf', new Uint8Array())).toThrow('empty');
    expect(() => checkedUpload('noextension', PDF)).toThrow("can't be uploaded");
  });

  it('decodes strict base64 only', () => {
    expect([...decodeBase64('aGk=')]).toEqual([0x68, 0x69]);
    expect(() => decodeBase64('aGk')).toThrow('not valid base64');
  });
});

describe('the upload-link store', () => {
  // Links made at `now` expire UPLOAD_LINK_TTL_MS later: TTL is the store's, from the clock it is handed.
  const TTL = UPLOAD_LINK_TTL_MS;
  const link = (over: Record<string, unknown> = {}) => ({ tokenHash: 'h1', sub: 'ada', scopeId: 's', folderId: 'f', name: 'a.pdf', alsoIn: ['c'], now: 0, ...over });

  it('claims a link once, and not after it expires', () => {
    const sql = linkDb();
    expect(createUploadLink(sql, link())).toEqual({ ok: true, expiresAt: TTL });
    createUploadLink(sql, link({ tokenHash: 'h2' }));
    expect(peekUploadLink(sql, 'h1', 10)).toEqual({ sub: 'ada', scopeId: 's', folderId: 'f', name: 'a.pdf', alsoIn: ['c'], expiresAt: TTL });
    expect(claimUploadLink(sql, 'h1', 10)).toBe(true);
    expect(claimUploadLink(sql, 'h1', 11)).toBe(false);
    expect(peekUploadLink(sql, 'h1', 11)).toBeNull();
    expect(claimUploadLink(sql, 'h2', TTL - 1)).toBe(true);
    createUploadLink(sql, link({ tokenHash: 'h3' }));
    expect(claimUploadLink(sql, 'h3', TTL)).toBe(false);
    expect(claimUploadLink(sql, 'unknown', 10)).toBe(false);
  });

  it('prunes spent and expired links, and caps the live ones per login', () => {
    const sql = linkDb();
    for (let i = 0; i < MAX_LIVE_UPLOAD_LINKS; i++) expect(createUploadLink(sql, link({ tokenHash: `h${i}` }))).toMatchObject({ ok: true });
    expect(createUploadLink(sql, link({ tokenHash: 'over' }))).toEqual({ error: 'limit' });
    // Another login has its own allowance.
    expect(createUploadLink(sql, link({ tokenHash: 'bob', sub: 'bob' }))).toMatchObject({ ok: true });
    claimUploadLink(sql, 'h0', 1);
    expect(createUploadLink(sql, link({ tokenHash: 'next', now: 2 }))).toMatchObject({ ok: true });
    // Once they have all expired, they are pruned on the next mint.
    expect(createUploadLink(sql, link({ tokenHash: 'later', now: TTL + 2 }))).toMatchObject({ ok: true });
    expect([...sql.exec('SELECT token_hash FROM canopy_upload_links ORDER BY token_hash')]).toEqual([{ token_hash: 'later' }]);
  });
});

describe('drive_read-text and drive_save-text', () => {
  const NOTE = '# House\r\n\r\n- Office Left Blind\r\n- Kitchen Lamp\r\n\r\nSist ändrat i går. 🏠\r\n';
  async function note(slug = 'files', name = 'House.md') {
    const w = await world();
    const { value } = await w.tool('ada', 'drive_upload-file', { space: slug, folderId: ROOT_FOLDER_ID, name, contentBase64: b64(new TextEncoder().encode(NOTE)) });
    const fileId = value.file.id as string;
    w.afterWrite.mockClear();
    const read = async (sub = 'ada', more: object = {}) => w.tool(sub, 'drive_read-text', { space: slug, fileId, ...more });
    const save = async (change: object, sub = 'ada') => w.tool(sub, 'drive_save-text', { space: slug, fileId, ...change });
    return { ...w, fileId, read, save };
  }

  it('gives a text file as it is, and saves a change to a part of it as a new version', async () => {
    const w = await note();
    const before = await w.read();
    expect(before.value).toMatchObject({ name: 'House.md', text: NOTE, exact: true, canSave: true, next: null, chars: NOTE.length });
    const saved = await w.save({ expectedVersion: before.value.versionId, edits: [
      { find: '- Kitchen Lamp', replace: '- Kitchen Lamp\r\n- Pool Pump ($&)' },
      { find: 'i går', replace: 'i dag' },
    ] });
    expect(saved.value).toMatchObject({ saved: true, versionId: expect.any(String) });
    expect(saved.value.versionId).not.toBe(before.value.versionId);
    const after = await w.read();
    expect(after.value).toMatchObject({ versionId: saved.value.versionId, text: NOTE.replace('- Kitchen Lamp', () => '- Kitchen Lamp\r\n- Pool Pump ($&)').replace('i går', 'i dag') });
    // The same document, its earlier version kept, and read for search and flows like any save.
    expect(await w.versions('files', w.fileId)).toBe(2);
    expect(w.afterWrite).toHaveBeenCalledTimes(1);
    // On top of the version it answered, without reading again.
    expect((await w.save({ expectedVersion: saved.value.versionId, text: 'All new\n' })).value.saved).toBe(true);
    expect((await w.read()).value.text).toBe('All new\n');
  });

  it('saves nothing over what somebody else has written since', async () => {
    const w = await note();
    const { versionId } = (await w.read()).value;
    await w.save({ expectedVersion: versionId, text: 'Theirs' }, 'eve');
    const late = await w.save({ expectedVersion: versionId, text: 'Mine' });
    expect(late.isError).toBe(true);
    expect(late.text).toContain('has changed since');
    expect((await w.read()).value.text).toBe('Theirs');
  });

  it('refuses a change that does not say exactly where, and writes nothing', async () => {
    const w = await note();
    const expectedVersion = (await w.read()).value.versionId;
    for (const [change, says] of [
      [{ edits: [{ find: 'Garage', replace: 'x' }] }, 'not in the document'],
      [{ edits: [{ find: 'House', replace: 'Home' }, { find: '- ', replace: '* ' }] }, 'Edit 2: the text to find is in the document more than once'],
      [{}, 'either `edits` or the whole `text`'],
      [{ text: 'a', edits: [{ find: 'House', replace: 'Home' }] }, 'either `edits` or the whole `text`'],
    ] as const) {
      const refused = await w.save({ expectedVersion, ...change });
      expect(refused.isError, says).toBe(true);
      expect(refused.text).toContain(says);
    }
    expect((await w.save({ expectedVersion, edits: [{ find: 'House', replace: 'House' }] })).value).toMatchObject({ saved: false, versionId: expectedVersion });
    expect(await w.versions('files', w.fileId)).toBe(1);
  });

  it('lets a viewer read and not save, and a stranger neither', async () => {
    const w = await note();
    const seen = await w.read('vic');
    expect(seen.value).toMatchObject({ text: NOTE, canSave: false });
    expect((await w.save({ expectedVersion: seen.value.versionId, text: 'x' }, 'vic')).isError).toBe(true);
    expect((await w.read('mallory')).isError).toBe(true);
    expect((await w.save({ expectedVersion: seen.value.versionId, text: 'x' }, 'mallory')).isError).toBe(true);
    expect(await w.versions('files', w.fileId)).toBe(1);
  });

  it('sends a change on to a connected bucket, and changes nothing where the source takes no new versions', async () => {
    const w = await note();
    const ada = await w.as('files');
    await ada.invoke('drive/record-source', { provider: 'canopy.s3', connectionId: 's', account: 'bucket', folder: '', canUpload: true });
    const saved = await w.save({ expectedVersion: (await w.read()).value.versionId, edits: [{ find: 'House', replace: 'Home' }] });
    expect(saved.value).toMatchObject({ saved: true });
    expect((await ada.invoke<{ send: { state: string } | null }>('drive/file-details', { fileId: w.fileId })).send).toMatchObject({ state: 'sending' });

    const a3 = await note('gestoria', 'Nota.txt');
    const refused = await a3.save({ expectedVersion: (await a3.read()).value.versionId, text: 'x' });
    expect(refused.isError).toBe(true);
    expect(await a3.versions('gestoria', a3.fileId)).toBe(1);
  });

  it('gives a long text in parts, and never half a character', async () => {
    const w = await note();
    const whole: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const part: { value: { text: string; next: number | null } } = await w.read('ada', { offset, maxChars: 7 });
      expect(part.value.text.length).toBeGreaterThan(0);
      expect(encodeURIComponent(part.value.text)).toBeTruthy();
      whole.push(part.value.text);
      offset = part.value.next;
    }
    expect(whole.join('')).toBe(NOTE);
    expect((await w.read('ada', { offset: 5, maxChars: 1 })).value.text).toHaveLength(1);
  });

  it('neither reads nor writes a file locked with a password', async () => {
    const w = await world();
    const ada = await w.as('files');
    const file = await ada.invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name: 'Diary.locked' });
    const target = await w.targetAs(w.bound.get(`${w.spaces.files}|ada`)!, w.spaces.files!);
    const blobRef = await target.store(file.id, 'Diary.locked', 'text/plain', new TextEncoder().encode('{"format":"canopy-locked"}'));
    const { current_version_id } = await ada.invoke<{ current_version_id: string }>('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef } });
    expect((await w.tool('ada', 'drive_read-text', { space: 'files', fileId: file.id })).text).toContain('locked with a password');
    expect((await w.tool('ada', 'drive_save-text', { space: 'files', fileId: file.id, expectedVersion: current_version_id, text: 'open' })).text).toContain('locked with a password');
  });

  it('says so where a file has no text to read or change', async () => {
    const w = await world();
    const { value } = await w.tool('ada', 'drive_upload-file', { space: 'files', folderId: ROOT_FOLDER_ID, name: 'Scan.pdf', contentBase64: b64(PDF) });
    expect((await w.tool('ada', 'drive_read-text', { space: 'files', fileId: value.file.id })).text).toContain('No text has been read');
    expect((await w.tool('ada', 'drive_save-text', { space: 'files', fileId: value.file.id, expectedVersion: value.file.currentVersionId, text: 'x' })).isError).toBe(true);
    expect(await w.versions('files', value.file.id)).toBe(1);
  });
});
