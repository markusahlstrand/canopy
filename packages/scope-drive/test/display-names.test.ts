/**
 * Display names (`drive/set-file-name`): a better name to show beside a file's own. Document
 * AI suggests one for the version it read, a person pins one, and neither touches `name` —
 * what WebDAV and a connector see. Refusals are covered by the conformance kit.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid, type ScopeHost } from '@substrat-run/kernel';
import { ROOT_FOLDER_ID, driveManifest, driveModule } from '../src/index.js';
import { ROLES } from '../src/provision.js';
import { fileNameFor } from '../spec/model.js';

let dir: string;
let host: ScopeHost;

const staff = platformActorId.parse(ulid());
const tenant = tenantId.parse(ulid());
const scope = scopeId.parse(ulid());
const ada = principalId.parse(ulid());
const bjorn = principalId.parse(ulid());

interface FileRow {
  id: string; name: string; current_version_id: string | null;
  suggested_name: string | null; suggested_version_id: string | null; pinned_name: string | null; original_name: string | null;
}
interface Named { fileId: string; file: FileRow; changed: boolean }

const as = (who: typeof ada) => host.getScope(who, tenant, scope);

async function write(name: string, text: string, fileId?: string): Promise<FileRow> {
  const stub = await as(ada);
  const file = fileId ? { id: fileId } : await stub.invoke<FileRow>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name });
  const attachment = await (await host.attachments(ada, tenant, scope)).upload({
    entity: { entityType: 'file', entityId: file.id },
    filename: name,
    contentType: 'text/plain',
    visibility: 'internal',
    body: new TextEncoder().encode(text),
  });
  return stub.invoke<FileRow>('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: attachment.id } });
}

const name = (input: Record<string, unknown>) => as(ada).then((s) => s.invoke<Named>('drive/set-file-name', input));

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'canopy-drive-display-names-'));
  host = new SqliteScopeHost({ dir });
  host.registerModule(driveModule);
  await host.admin.createTenant(staff, { id: tenant, slug: 'display-names', name: 'Display names' });
  await host.admin.grantEntitlement(staff, tenant, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: tenant, scopeId: scope, vertical: 'drive' });
  await host.provisionBlobStore(staff, { tenantId: tenant, vertical: 'drive', binding: 'BLOBS' });
  await host.admin.activateScope(staff, tenant, scope);
  for (const role of ROLES) await host.admin.defineRole(staff, tenant, role);
  await host.admin.assignRole(staff, { principalId: ada, roleKey: 'owner', node: { tenantId: tenant, scopeId: scope } });
  await host.admin.assignRole(staff, { principalId: bjorn, roleKey: 'viewer', node: { tenantId: tenant, scopeId: scope } });
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('drive/set-file-name', () => {
  it('keeps a suggestion beside the file\'s own name, for the version the AI read', async () => {
    const file = await write('Scan_20261103_142233.pdf', 'Telia invoice November');
    const out = await name({ fileId: file.id, name: 'Telia invoice 2026-11.pdf', source: 'ai', expectedVersionId: file.current_version_id });
    expect(out.changed).toBe(true);
    expect(out.file).toMatchObject({
      name: 'Scan_20261103_142233.pdf', suggested_name: 'Telia invoice 2026-11.pdf',
      suggested_version_id: file.current_version_id, pinned_name: null, original_name: null,
    });
    // The listing carries it, so the table can show it without another read.
    const listed = await (await as(ada)).invoke<{ entries: FileRow[] }>('drive/list-folder', { folderId: ROOT_FOLDER_ID });
    expect(listed.entries.find((f) => f.id === file.id)?.suggested_name).toBe('Telia invoice 2026-11.pdf');
    // Asking again with the same answer is no change.
    expect((await name({ fileId: file.id, name: 'Telia invoice 2026-11.pdf', source: 'ai' })).changed).toBe(false);
  });

  it('refuses a suggestion about a version the file has moved on from', async () => {
    const first = await write('IMG_0001.txt', 'first');
    const second = await write('IMG_0001.txt', 'second', first.id);
    expect(second.current_version_id).not.toBe(first.current_version_id);
    await expect(name({ fileId: first.id, name: 'Old.txt', source: 'ai', expectedVersionId: first.current_version_id }))
      .rejects.toMatchObject({ code: 'conflict' });
  });

  it('lets a person pin a name the AI never replaces, and unpin it to see the suggestion again', async () => {
    const file = await write('DOC-2026-0001234.txt', 'Lease for the flat');
    await name({ fileId: file.id, name: 'Flat lease.txt', source: 'ai' });
    const pinned = await name({ fileId: file.id, name: 'Lease Calle Mayor.txt', source: 'person' });
    expect(pinned.file).toMatchObject({ pinned_name: 'Lease Calle Mayor.txt', suggested_name: 'Flat lease.txt', name: 'DOC-2026-0001234.txt' });
    // A later suggestion updates the suggestion, and the pin stands.
    const later = await name({ fileId: file.id, name: 'Apartment lease.txt', source: 'ai' });
    expect(later.file).toMatchObject({ pinned_name: 'Lease Calle Mayor.txt', suggested_name: 'Apartment lease.txt' });
    const unpinned = await name({ fileId: file.id, name: null, source: 'person' });
    expect(unpinned.file).toMatchObject({ pinned_name: null, suggested_name: 'Apartment lease.txt' });
  });

  it('pins the file\'s own name as "keep it" and refuses a name with a path in it', async () => {
    const file = await write('report.txt', 'quarterly report');
    expect((await name({ fileId: file.id, name: 'report.txt', source: 'person' })).file.pinned_name).toBe('report.txt');
    await expect(name({ fileId: file.id, name: 'a/b.txt', source: 'person' })).rejects.toThrow(/one path segment/);
  });

  it('is refused to someone who may only read the file', async () => {
    const file = await write('viewer.txt', 'read only');
    await expect((await as(bjorn)).invoke('drive/set-file-name', { fileId: file.id, name: 'Nope.txt', source: 'person' }))
      .rejects.toMatchObject({ code: 'permission_denied' });
  });

  it('finds a file by its suggested and pinned names', async () => {
    const file = await write('Scan_0042.txt', 'water bill');
    await name({ fileId: file.id, name: 'Canal Isabel water bill.txt', source: 'ai' });
    const stub = await as(ada);
    const bySuggestion = await stub.invoke<{ hits: { id: string; via: string }[] }>('drive/search', { term: 'Isabel', via: 'name' });
    expect(bySuggestion.hits.map((h) => h.id)).toContain(file.id);
    await name({ fileId: file.id, name: 'Agua piso.txt', source: 'person' });
    const byPin = await stub.invoke<{ hits: { id: string }[] }>('drive/search', { term: 'Agua', via: 'name' });
    expect(byPin.hits.map((h) => h.id)).toContain(file.id);
  });
});

describe('drive/rename-file and display names', () => {
  it('remembers the original name and pins what the person typed', async () => {
    const file = await write('20261129_093011.txt', 'notes from the meeting');
    await name({ fileId: file.id, name: 'Meeting notes.txt', source: 'ai' });
    const stub = await as(ada);
    const renamed = await stub.invoke<FileRow>('drive/rename-file', { fileId: file.id, name: 'Board meeting.txt' });
    expect(renamed).toMatchObject({ name: 'Board meeting.txt', original_name: '20261129_093011.txt', pinned_name: 'Board meeting.txt' });
    // A second rename keeps the first original.
    const again = await stub.invoke<FileRow>('drive/rename-file', { fileId: file.id, name: 'Board meeting Nov.txt' });
    expect(again.original_name).toBe('20261129_093011.txt');
    // Renamed back to where it started, there is no other original to remember.
    const back = await stub.invoke<FileRow>('drive/rename-file', { fileId: file.id, name: '20261129_093011.txt' });
    expect(back.original_name).toBeNull();
    // The change feed carries the names, so the offline mirror does too.
    const feed = await stub.invoke<{ changes: { entityId: string; file?: FileRow | null }[] }>('drive/changes', { limit: 100 });
    const last = feed.changes.filter((c) => c.entityId === file.id).at(-1);
    expect(last?.file).toMatchObject({ suggested_name: 'Meeting notes.txt', pinned_name: '20261129_093011.txt' });
  });
});

describe('fileNameFor', () => {
  it('is the better name as a file name, with the file\'s own extension', () => {
    expect(fileNameFor({ name: 'Scan_1.pdf' })).toBe('Scan_1.pdf');
    expect(fileNameFor({ name: 'Scan_1.pdf', suggested_name: 'Telia invoice.pdf' })).toBe('Telia invoice.pdf');
    expect(fileNameFor({ name: 'Scan_1.pdf', suggested_name: 'Telia invoice.pdf', pinned_name: 'Phone bill' })).toBe('Phone bill.pdf');
    expect(fileNameFor({ name: 'Scan_1.PDF', pinned_name: 'Phone bill.pdf' })).toBe('Phone bill.pdf');
    expect(fileNameFor({ name: 'README', pinned_name: 'Notes' })).toBe('Notes');
    // An extension of any length survives.
    expect(fileNameFor({ name: 'app.webmanifest', pinned_name: 'Application manifest' })).toBe('Application manifest.webmanifest');
  });

  it('ends in the extension of the bytes saved, when they are another version\'s', () => {
    // The current file is a .docx; the saved copy is an older PDF.
    const file = { name: 'report.docx', suggested_name: 'Quarterly report.docx' };
    expect(fileNameFor(file, 'report.pdf')).toBe('Quarterly report.pdf');
    expect(fileNameFor({ ...file, pinned_name: 'Q3' }, 'report.pdf')).toBe('Q3.pdf');
    expect(fileNameFor({ name: 'report.docx' }, 'report.pdf')).toBe('report.pdf');
    expect(fileNameFor(file, 'report.docx')).toBe('Quarterly report.docx');
  });
});
