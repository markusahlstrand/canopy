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
import { checkedStart, checkedUpload, decodeBase64, mountUploadFolderLinks, mountUploadLinks, uploadToFolder, uploadTokenHash, uploadTypeOf, MAX_INLINE_UPLOAD_BYTES, UPLOAD_FOLDER_LINK_TTL_MS, UPLOAD_LINK_TTL_MS, type UploadTarget } from '../src/upload';
import {
  claimUploadFolderLink, claimUploadLink, createUploadFolderLink, createUploadLink, endUploadFolderLink, MAX_LIVE_UPLOAD_FOLDER_LINKS, MAX_LIVE_UPLOAD_LINKS, peekUploadFolderLink, peekUploadLink,
} from '../src/upload-links';
import type { DirectorySql } from '../src/space-creation';
import { typedUploads } from '../src/sealed-bytes';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const PDF = new TextEncoder().encode('%PDF-1.7\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n');
const AGE = new TextEncoder().encode('age-encryption.org/v1\n-> X25519 abcdefgh\n--- mac\nciphertext');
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
      return (await typedUploads(bytes).upload({ entity: { entityType: 'file', entityId: fileId }, filename: name, contentType: mime, visibility: 'internal', body })).id;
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
    saveUploadFolderLink: async (link) => createUploadFolderLink(links, { ...link, now: clock() }),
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
  const targetFor = async (sub: string, scope: string) => {
    const principal = bound.get(`${scope}|${sub}`);
    if (!principal) return null;
    return { scope: await host.getScope(principalId.parse(principal), t, scopeId.parse(scope)), ...(await targetAs(principal, scope)) };
  };
  mountUploadLinks(app, async () => ({
    peek: async (hash) => peekUploadLink(links, hash, clock()),
    claim: async (hash) => claimUploadLink(links, hash, clock()),
    targetFor,
    now: clock,
  }));
  mountUploadFolderLinks(app, async () => ({
    peek: async (hash) => peekUploadFolderLink(links, hash, clock()),
    claim: async (hash) => claimUploadFolderLink(links, hash, clock()),
    end: async (hash) => endUploadFolderLink(links, hash),
    targetFor,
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

  it('takes any type, and stores one it does not know, or whose bytes are something else, as plain bytes', async () => {
    const w = await world();
    const t = (s: string) => new TextEncoder().encode(s);
    const files: [string, Uint8Array][] = [
      ['page.html', t('<script>1</script>')], ['logo.svg', t('<svg onload="1"/>')], ['bench.c2d', new Uint8Array([0, 1, 2])], ['bench.nc', t('G0 X0 Y0')],
      ['bankid.key', t('-----BEGIN PRIVATE KEY-----')], ['Makefile', t('all:')], ['fake.pdf', t('<script>1</script>')],
    ];
    for (const [name, bytes] of files) {
      expect(await w.tool('ada', 'drive_upload-file', { space: 'files', folderId: w.inFiles.id, name, contentBase64: b64(bytes) }), name).toMatchObject({ value: { created: true } });
      expect(w.stored, name).toHaveBeenLastCalledWith(w.spaces.files, name, 'application/octet-stream', expect.anything());
    }
  });

  it('takes only a known type where a document can not be deleted again', async () => {
    const w = await world();
    const args = { space: 'gestoria', folderId: w.emitidas };
    const call = (name: string, contentBase64: string) => w.tool('ada', 'drive_upload-file', { ...args, name, contentBase64 });
    expect((await call('run.exe', b64(PDF))).text).toContain("'.exe' can't be uploaded");
    expect((await call('fake.pdf', b64(new TextEncoder().encode('not a pdf')))).text).toContain('not a .pdf file');
    expect((await w.tool('ada', 'drive_create-upload-link', { ...args, name: 'page.html' })).text).toContain("'.html' can't be uploaded");
    expect(w.stored).not.toHaveBeenCalled();
    expect(await w.sends('gestoria')).toBe(0);
  });

  it('refuses bad or oversized input', async () => {
    const w = await world();
    const call = (name: string, contentBase64: string) => w.tool('ada', 'drive_upload-file', { space: 'files', folderId: w.inFiles.id, name, contentBase64 });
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

  it('takes a large file of any type, told by how it starts', async () => {
    const w = await world();
    for (const [name, start] of [['disk.dmg', [0x78, 0x01]], ['a.pdf', [0x6e, 0x6f]]] as const) {
      const link = await linkFor(w, 'ada', { ...plain, folderId: w.inFiles.id, name });
      expect((await send(w, link.value.url, 26 * MB, { start: new Uint8Array(start) }).answer).status, name).toBe(201);
      expect(w.stored, name).toHaveBeenLastCalledWith(w.spaces.files, name, 'application/octet-stream', `stream of ${26 * MB}`);
    }
  });

  it('stores nothing of a large file that is not what it says, where that matters', async () => {
    const w = await world();
    const mint = async (name: string) => (await linkFor(w, 'ada', { ...plain, folderId: w.inFiles.id, name })).value.url as string;
    const known = async (name: string) => (await linkFor(w, 'ada', { name })).value.url as string;
    const text = new TextEncoder().encode('no pdf');
    const wrong = send(w, await known('a.pdf'), 26 * MB, { start: text });
    expect((await wrong.answer).status).toBe(415);
    // And the rest of it is not waited for.
    expect(wrong.cancel).toHaveBeenCalledTimes(1);
    expect(wrong.read.mock.calls.length).toBeLessThan(3);
    expect((await send(w, await known('a.xlsx'), 26 * MB, { start: text, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }).answer).status).toBe(415);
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

describe('drive_create-upload-folder-link', () => {
  type World = Awaited<ReturnType<typeof world>>;
  const linkFor = (w: World, sub = 'ada', over: Record<string, unknown> = {}) =>
    w.tool(sub, 'drive_create-upload-folder-link', { space: 'files', folderId: w.inFiles.id, ...over });
  const send = (w: World, link: { url: string; token: string }, path: string, body: Uint8Array = PDF, headers: Record<string, string> = {}) =>
    w.app.request(new URL(link.url).pathname + path, { method: 'PUT', headers: { 'x-upload-link': link.token, 'content-type': 'application/octet-stream', ...headers }, body });
  const paths = async (w: World) => {
    const { entries } = await (await w.as('files')).invoke<{ entries: { folder_path: string; name: string }[] }>('drive/list-subtree-files', { folderId: ROOT_FOLDER_ID });
    return entries.map((e) => `${e.folder_path}/${e.name}`).sort();
  };

  it('takes many files, in the folder and beneath it, and makes the folders on the way', async () => {
    const w = await world();
    const { value: link } = await linkFor(w, 'ada', { maxFiles: 10 });
    expect(link).toMatchObject({ url: 'https://canopy.test/api/upload-folder/', header: 'x-upload-link', token: expect.stringMatching(/^canopy_upf_/), filesLeft: 10 });
    // Only the hash is kept.
    expect([...w.links.exec('SELECT token_hash FROM canopy_upload_folder_links')]).toEqual([{ token_hash: await uploadTokenHash(link.token) }]);

    const first = await send(w, link, 'a.pdf');
    expect(first.status).toBe(201);
    expect(await first.json()).toMatchObject({ created: true, filesLeft: 9 });
    // Two at once into a folder that is not there yet make one folder.
    const both = await Promise.all([send(w, link, 'Bilar/Yaris/ITV%202026.pdf'), send(w, link, 'Bilar/Yaris/Fo%CC%88rsa%CC%88kring.pdf')]);
    expect(both.map((r) => r.status)).toEqual([201, 201]);
    expect(await paths(w)).toEqual(['Invoices/Bilar/Yaris/Försäkring.pdf', 'Invoices/Bilar/Yaris/ITV 2026.pdf', 'Invoices/a.pdf']);
    expect(await w.arrivals('files')).toHaveLength(3);

    // A name that is taken returns what is there.
    const again = await send(w, link, 'a.pdf');
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ created: false });
    expect(await w.files('files')).toBe(3);
  });

  it('makes folders in a space kept in a bucket too', async () => {
    const w = await world();
    await (await w.as('files')).invoke('drive/record-source', { provider: 'canopy.s3', connectionId: 's', account: 'bucket', folder: '', canUpload: true });
    const { value: link } = await linkFor(w, 'ada', { folderId: ROOT_FOLDER_ID });
    const res = await send(w, link, 'Huset/Avtal/Endesa.pdf');
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ source: { provider: 'canopy.s3', sent: true } });
    expect(await paths(w)).toContain('Huset/Avtal/Endesa.pdf');
  });

  it('takes a large file as it arrives, told by how it starts', async () => {
    const w = await world();
    const { value: link } = await linkFor(w);
    const size = 26 * 1024 * 1024;
    const large = (path: string, start: string) => {
      const cancel = vi.fn();
      let at = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (at >= size) return controller.close();
          const chunk = new Uint8Array(1024 * 1024).fill(0x20);
          if (at === 0) chunk.set(new TextEncoder().encode(start));
          at += chunk.length;
          controller.enqueue(chunk);
        },
        cancel,
      }, { highWaterMark: 0 });
      const headers = { 'x-upload-link': link.token, 'content-length': String(size) };
      return { cancel, answer: w.app.request(new Request(link.url + path, { method: 'PUT', headers, body, duplex: 'half' } as RequestInit)) };
    };
    expect((await large('Ritningar/plan.dwg', 'AC1032').answer).status).toBe(201);
    expect(w.stored).toHaveBeenCalledWith(w.spaces.files, 'plan.dwg', 'image/vnd.dwg', `stream of ${size}`);
    expect((await large('Ritningar/other.dwg', 'nope').answer).status).toBe(201);
    expect(w.stored).toHaveBeenLastCalledWith(w.spaces.files, 'other.dwg', 'application/octet-stream', `stream of ${size}`);
    expect(await paths(w)).toEqual(['Invoices/Ritningar/other.dwg', 'Invoices/Ritningar/plan.dwg']);
  });

  it('never leaves the folder, whatever the address says', async () => {
    const w = await world();
    const { value: link } = await linkFor(w);
    // Dot segments are gone from an address before it is routed: these are other routes, and not there.
    for (const path of ['../a.pdf', '%2E%2E/a.pdf', 'x/%2e%2e/%2e%2e/a.pdf']) expect((await send(w, link, path)).status, path).toBe(404);
    for (const path of ['', 'x/', '/a.pdf', 'a%2Fb.pdf', 'a%5Cb.pdf', '%20a.pdf', '%E0%A4%A.pdf', `${'x/'.repeat(21)}a.pdf`]) {
      expect((await send(w, link, path)).status, path).toBe(400);
    }
    expect(await w.files('files')).toBe(0);
    expect(w.stored).not.toHaveBeenCalled();
  });

  it('takes no more files than it was made for, and none once ended or expired', async () => {
    const w = await world();
    const { value: one } = await linkFor(w, 'ada', { maxFiles: 1 });
    expect((await send(w, one, 'a.pdf')).status).toBe(201);
    expect((await send(w, one, 'b.pdf')).status).toBe(410);

    const { value: ended } = await linkFor(w);
    expect((await w.app.request(new URL(ended.endUrl).pathname, { method: 'DELETE', headers: { 'x-upload-link': ended.token } })).status).toBe(204);
    expect((await send(w, ended, 'c.pdf')).status).toBe(410);

    const { value: old } = await linkFor(w);
    w.advance(UPLOAD_FOLDER_LINK_TTL_MS + 1);
    expect((await send(w, old, 'd.pdf')).status).toBe(410);
    expect(await w.files('files')).toBe(1);
  });

  it('is refused to a viewer, where documents cannot be deleted, and to someone removed or demoted since', async () => {
    const w = await world();
    expect((await linkFor(w, 'vic')).text).toContain('owner or editor');
    expect((await linkFor(w, 'ada', { space: 'gestoria', folderId: w.emitidas })).text).toContain('drive_create-upload-link');
    expect((await linkFor(w, 'ada', { space: 'bank', folderId: ROOT_FOLDER_ID })).isError).toBe(true);

    const { value: link } = await linkFor(w, 'eve');
    // Now only a viewer there.
    const editor = w.bound.get(`${w.spaces.files}|eve`)!;
    w.bound.set(`${w.spaces.files}|eve`, w.bound.get(`${w.spaces.files}|vic`)!);
    expect((await send(w, link, 'New/a.pdf')).status).toBe(403);
    w.bound.delete(`${w.spaces.files}|eve`);
    expect((await send(w, link, 'a.pdf')).status).toBe(403);
    w.bound.set(`${w.spaces.files}|eve`, editor);
    expect((await send(w, link, 'a.pdf')).status).toBe(201);
    expect(await paths(w)).toEqual(['Invoices/a.pdf']);
  });

  it('checks each file, without counting one it refuses', async () => {
    const w = await world();
    const { value: link } = await linkFor(w, 'ada', { maxFiles: 1 });
    expect((await send(w, link, 'a.pdf', new Uint8Array())).status).toBe(400);
    expect((await send(w, link, 'a.pdf', PDF, { 'content-length': String(96 * 1024 * 1024) })).status).toBe(413);
    expect((await w.app.request('/api/upload-folder/a.pdf', { method: 'PUT', body: PDF })).status).toBe(401);
    expect((await send(w, { ...link, token: 'canopy_upf_nope' }, 'a.pdf')).status).toBe(410);
    // Any type is taken, and what the request calls it is never what it is stored as.
    expect((await send(w, link, 'page.html', new TextEncoder().encode('<p>hi</p>'), { 'content-type': 'text/html' })).status).toBe(201);
    expect(w.stored).toHaveBeenLastCalledWith(w.spaces.files, 'page.html', 'application/octet-stream', expect.anything());
  });
});

describe('upload checks', () => {
  it('knows mail, drawings and older office files by their bytes', () => {
    const t = (s: string) => new TextEncoder().encode(s);
    expect(checkedUpload('plan.dwg', t('AC1032\0\0'))).toBe('image/vnd.dwg');
    expect(checkedUpload('m.eml', t('Received: from a\r\nSubject: hi\r\n\r\nHello'))).toBe('message/rfc822');
    // A message in Latin-1 is mail all the same.
    expect(checkedUpload('m.eml', new Uint8Array([...t('Subject: '), 0xe5, 0x0d, 0x0a]))).toBe('message/rfc822');
    expect(checkedUpload('m.ifc', t('ISO-10303-21;\nHEADER;'))).toBe('application/x-step');
    expect(checkedUpload('c.rtf', t('{\\rtf1 }'))).toBe('application/rtf');
    expect(checkedUpload('v.opus', t('OggS'))).toBe('audio/ogg');
    expect(checkedUpload('m.skp', new Uint8Array([0xff, 0xfe, 0xff, 0x0e, 0x53, 0, 0x6b, 0, 0x65, 0]))).toBe('application/vnd.sketchup.skp');
    expect(checkedUpload('b.epub', zipOf([{ name: 'mimetype', data: 'application/epub+zip' }]))).toBe('application/epub+zip');
    expect(checkedUpload('b.pages', zipOf([{ name: 'Index/Document.iwa', data: 'x' }]))).toBe('application/vnd.apple.pages');
    for (const name of ['a.dwg', 'a.eml', 'a.ifc', 'a.rtf', 'a.opus', 'a.skp', 'a.epub', 'a.pages', 'a.ppt']) {
      expect(checkedUpload(name, t('<!doctype html><script>1</script>')), name).toBe('application/octet-stream');
      expect(() => checkedUpload(name, t('<!doctype html><script>1</script>'), true), name).toThrow('are not a');
    }
    expect(() => uploadTypeOf('a.zip')).toThrow("can't be uploaded");
  });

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
    expect(() => checkedUpload('a.csv', new Uint8Array([0x61, 0x00, 0x62]), true)).toThrow('not a .csv file');
    // A ZIP that is only a ZIP is an archive, whatever it is named.
    const notes = zipOf([{ name: 'notes.txt', data: 'hello' }]);
    expect(() => checkedUpload('invoice.docx', notes, true)).toThrow('not a .docx file');
    expect(() => checkedUpload('invoice.odt', notes, true)).toThrow('not a .odt file');
    // An OpenDocument package must name its own type, not another's.
    expect(() => checkedUpload('a.ods', odt, true)).toThrow('not a .ods file');
    // The signature alone is not a package.
    expect(() => checkedUpload('a.docx', new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1]), true)).toThrow('not a .docx file');
    // Only the table's own extensions, never inherited names.
    for (const name of ['invoice.constructor', 'a.__proto__', 'a.toString', 'a.hasOwnProperty']) {
      expect(() => uploadTypeOf(name), name).toThrow("can't be uploaded");
      expect(checkedUpload(name, PDF), name).toBe('application/octet-stream');
    }
    expect(() => checkedUpload('a.pdf', new Uint8Array())).toThrow('empty');
    expect(() => checkedUpload('noextension', PDF, true)).toThrow("can't be uploaded");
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

describe('the folder-link store', () => {
  const link = (over: Record<string, unknown> = {}) => ({ tokenHash: 'h1', sub: 'ada', scopeId: 's', folderId: 'f', filesLeft: 2, now: 0, ...over });
  it('counts its files down, ends, expires, and caps the live ones per login', () => {
    const sql = linkDb();
    expect(createUploadFolderLink(sql, link())).toEqual({ ok: true, expiresAt: UPLOAD_FOLDER_LINK_TTL_MS });
    expect([1, 2, 3].map((at) => claimUploadFolderLink(sql, 'h1', at))).toEqual([1, 0, null]);
    createUploadFolderLink(sql, link({ tokenHash: 'h2' }));
    expect(peekUploadFolderLink(sql, 'h2', UPLOAD_FOLDER_LINK_TTL_MS)).toBeNull();
    endUploadFolderLink(sql, 'h2');
    expect(claimUploadFolderLink(sql, 'h2', 1)).toBeNull();
    for (let i = 0; i < MAX_LIVE_UPLOAD_FOLDER_LINKS; i++) expect(createUploadFolderLink(sql, link({ tokenHash: `n${i}` }))).toMatchObject({ ok: true });
    expect(createUploadFolderLink(sql, link({ tokenHash: 'over' }))).toEqual({ error: 'limit' });
    expect(createUploadFolderLink(sql, link({ tokenHash: 'bob', sub: 'bob' }))).toMatchObject({ ok: true });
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

  it('neither reads nor writes a file encrypted with a password', async () => {
    const w = await world();
    const ada = await w.as('files');
    const file = await ada.invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name: 'Diary.locked' });
    const target = await w.targetAs(w.bound.get(`${w.spaces.files}|ada`)!, w.spaces.files!);
    const blobRef = await target.store(file.id, 'Diary.locked', 'text/plain', new TextEncoder().encode('{"format":"canopy-locked"}'));
    const { current_version_id } = await ada.invoke<{ current_version_id: string }>('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef } });
    expect((await w.tool('ada', 'drive_read-text', { space: 'files', fileId: file.id })).text).toContain('encrypted with a password');
    expect((await w.tool('ada', 'drive_save-text', { space: 'files', fileId: file.id, expectedVersion: current_version_id, text: 'open' })).text).toContain('encrypted with a password');
  });

  it('says so where a file has no text to read or change', async () => {
    const w = await world();
    const { value } = await w.tool('ada', 'drive_upload-file', { space: 'files', folderId: ROOT_FOLDER_ID, name: 'Scan.pdf', contentBase64: b64(PDF) });
    expect((await w.tool('ada', 'drive_read-text', { space: 'files', fileId: value.file.id })).text).toContain('No text has been read');
    expect((await w.tool('ada', 'drive_save-text', { space: 'files', fileId: value.file.id, expectedVersion: value.file.currentVersionId, text: 'x' })).isError).toBe(true);
    expect(await w.versions('files', value.file.id)).toBe(1);
  });
});

describe('encrypted files', () => {
  const typeOf = async (w: Awaited<ReturnType<typeof world>>, fileId: string) =>
    (await (await w.as('files')).invoke<{ version: { mime: string } }>('drive/get-file', { fileId })).version.mime;

  it('takes an age file as one, whatever its name, and says so when asked what is in it', async () => {
    const w = await world();
    for (const name of ['Report.pdf.age', 'Report.pdf', 'Report.bin']) {
      const { value } = await w.tool('ada', 'drive_upload-file', { space: 'files', folderId: w.inFiles.id, name, contentBase64: b64(AGE) });
      expect(await typeOf(w, value.file.id), name).toBe('application/vnd.age');
      expect((await w.tool('ada', 'drive_read-text', { space: 'files', fileId: value.file.id })).text).toContain('This file is encrypted');
      expect((await w.tool('ada', 'drive_save-text', { space: 'files', fileId: value.file.id, expectedVersion: value.file.currentVersionId, text: 'open' })).text).toContain('This file is encrypted');
    }
  });

  it('is no known type where only those are taken', () => {
    for (const name of ['Report.pdf', 'Report.txt']) {
      for (const check of [checkedUpload, checkedStart]) expect(() => check(name, AGE, true), name).toThrow(expect.objectContaining({ status: 415 }));
    }
  });

  it('refuses .age for a file that is not encrypted, and leaves no empty file behind', async () => {
    const w = await world();
    const before = await w.files('files');
    const refused = await w.tool('ada', 'drive_upload-file', { space: 'files', folderId: w.inFiles.id, name: 'Report.pdf.age', contentBase64: b64(PDF) });
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining('is not encrypted') });
    const link = (await w.tool('ada', 'drive_create-upload-link', { space: 'files', folderId: w.inFiles.id, name: 'Report.pdf.age' })).value;
    const put = await w.put(link.url, PDF);
    expect(put.status).toBe(422);
    expect(await put.text()).toContain('is not encrypted');
    expect(await w.files('files')).toBe(before);
  });

  it('refuses it from the app too, before a file is made, and tells a viewer only that they may not write', async () => {
    const w = await world();
    const before = await w.files('files');
    const as = async (sub: string): Promise<UploadTarget> => ({ scope: await w.as('files', sub), ...(await w.targetAs(w.bound.get(`${w.spaces.files}|${sub}`)!, w.spaces.files!)) }) as UploadTarget;
    const input = { folderId: w.inFiles.id, name: 'Report.age', mime: 'application/octet-stream', body: async () => PDF, existing: 'version' as const };
    await expect(uploadToFolder(await as('ada'), input)).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(uploadToFolder(await as('ada'), { ...input, name: ' Report.age ' })).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(uploadToFolder(await as('vic'), input)).rejects.toMatchObject({ code: 'permission_denied' });
    expect(await w.files('files')).toBe(before);
    const kept = await uploadToFolder(await as('ada'), { ...input, body: async () => AGE });
    expect(await typeOf(w, kept.file.id)).toBe('application/vnd.age');
    // A new version of it has to be encrypted as well, here under a name that does not say it is.
    const plain = await uploadToFolder(await as('ada'), { ...input, name: 'Named.pdf', body: async () => AGE });
    await expect(uploadToFolder(await as('ada'), { ...input, name: 'Named.pdf', body: async () => PDF })).rejects.toMatchObject({ code: 'validation_failed' });
    expect(await w.versions('files', plain.file.id)).toBe(1);
  });

  it('lets go of a large one that is not stored', async () => {
    const w = await world();
    const target = { scope: await w.as('files', 'ada'), ...(await w.targetAs(w.bound.get(`${w.spaces.files}|ada`)!, w.spaces.files!)) } as UploadTarget;
    const input = { folderId: w.inFiles.id, name: 'Large.age', mime: 'application/octet-stream' };
    await uploadToFolder(target, { ...input, body: async () => AGE, existing: 'version' });
    const large = () => {
      const cancel = vi.fn();
      const stream = new ReadableStream<Uint8Array>({ pull: (to) => to.enqueue(AGE), cancel }, { highWaterMark: 0 });
      return { cancel, body: async () => ({ stream, length: 50_000_000 }) as never };
    };
    const kept = large();
    expect(await uploadToFolder(target, { ...input, body: kept.body, existing: 'keep' })).toMatchObject({ wrote: false });
    expect(kept.cancel).toHaveBeenCalledTimes(1);
    const refused = large();
    await expect(uploadToFolder(target, { ...input, body: refused.body, existing: 'refuse' })).rejects.toMatchObject({ status: 409 });
    expect(refused.cancel).toHaveBeenCalledTimes(1);
    // The file could not be made at all.
    const failed = large();
    const scope = { invoke: (op: string, ...rest: unknown[]) => (op === 'drive/ensure-file' ? Promise.reject(new Error('no')) : (target.scope.invoke as (...all: unknown[]) => Promise<unknown>)(op, ...rest)) } as unknown as UploadTarget['scope'];
    await expect(uploadToFolder({ ...target, scope }, { ...input, body: failed.body, existing: 'version' })).rejects.toThrow('no');
    expect(failed.cancel).toHaveBeenCalledTimes(1);
  });
});
