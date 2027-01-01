/** Encrypted files (`spec/sealed.ts`): what is one, and that one stays one through versions and names. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { ROOT_FOLDER_ID, driveManifest, driveModule } from '../src/index.js';
import { ROLES } from '../src/provision.js';
import { AGE_TYPE, isSealed, LOCKED_TYPE, lockedEnvelope, notSealed, sealedEnding, sealedSql, startsAsAge } from '../spec/model.js';

const bytes = (text: string) => new TextEncoder().encode(text);

describe('what is encrypted', () => {
  const cases: [string, string | null, boolean][] = [
    ['Report.pdf.age', 'application/octet-stream', true],
    ['REPORT.AGE', null, true],
    ['Diary.locked', 'text/plain', true],
    ['Report.pdf', AGE_TYPE, true],
    ['Report.pdf', 'Application/VND.age; x=1', true],
    ['Diary', LOCKED_TYPE, true],
    ['Report.pdf', 'application/pdf', false],
    ['age', 'text/plain', false],
    ['My.locked.txt', 'text/plain', false],
    ['storage', null, false],
  ];
  it.each(cases)('%s of type %s: %s', (name, mime, sealed) => expect(isSealed(name, mime)).toBe(sealed));
  it('a query agrees', () => {
    const db = new DatabaseSync(':memory:');
    const ask = db.prepare(`SELECT ${sealedSql('n', 'm')} AS sealed FROM (SELECT ? AS n, ? AS m)`);
    for (const [name, mime, sealed] of cases) expect(!!(ask.get(name, mime) as { sealed: number }).sealed, name).toBe(sealed);
  });
  it('knows an age file by its first bytes', () => {
    expect(startsAsAge(bytes('age-encryption.org/v1\n-> X25519 abc'))).toBe(true);
    expect(startsAsAge(bytes('-----BEGIN AGE ENCRYPTED FILE-----\nabc'))).toBe(true);
    for (const text of ['', 'age', '%PDF-1.7', ' age-encryption.org/v1']) expect(startsAsAge(bytes(text)), text).toBe(false);
    expect(notSealed('Report.age', bytes('%PDF-1.7'))).toContain('is not encrypted');
    expect(notSealed('Report.age', bytes('age-encryption.org/v1\n'))).toBeNull();
    expect(notSealed('Report.pdf', bytes('%PDF-1.7'))).toBeNull();
  });
  it('knows a locked note by its envelope', () => {
    expect(lockedEnvelope('{"format":"canopy-locked","cipher":{"iv":"aXY="},"data":"Y3Q="}')).toBe(true);
    for (const text of ['', 'null', 'plain', '{"format":"canopy-locked"}']) expect(lockedEnvelope(text), text).toBe(false);
    expect([sealedEnding('a.LOCKED'), sealedEnding('a.Age'), sealedEnding('a.txt')]).toEqual(['.locked', '.age', null]);
  });
});

describe('an encrypted file stays one', () => {
  let dir: string, host: SqliteScopeHost;
  const staff = platformActorId.parse(ulid()), tenant = tenantId.parse(ulid()), scope = scopeId.parse(ulid()), ada = principalId.parse(ulid());
  const drive = () => host.getScope(ada, tenant, scope);

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'canopy-drive-sealed-'));
    host = new SqliteScopeHost({ dir });
    host.registerModule(driveModule);
    await host.admin.createTenant(staff, { id: tenant, slug: 'sealed', name: 'Sealed' });
    await host.admin.grantEntitlement(staff, tenant, driveManifest.entitlementKey as string);
    await host.provisionScope(staff, { tenantId: tenant, scopeId: scope, vertical: 'drive' });
    await host.provisionBlobStore(staff, { tenantId: tenant, vertical: 'drive', binding: 'BLOBS' });
    await host.admin.activateScope(staff, tenant, scope);
    for (const role of ROLES) await host.admin.defineRole(staff, tenant, role);
    await host.admin.assignRole(staff, { principalId: ada, roleKey: 'owner', node: { tenantId: tenant, scopeId: scope } });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const ensure = async (name: string) => (await (await drive()).invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name })).id;
  /** A version whose attachment has the type given, as the worker sets it from the bytes. */
  async function save(fileId: string, mime: string, body = 'x'): Promise<string> {
    const { id } = await (await host.attachments(ada, tenant, scope)).upload({
      entity: { entityType: 'file', entityId: fileId }, filename: 'f', contentType: mime, visibility: 'internal', body: bytes(body),
    });
    return (await (await drive()).invoke<{ current_version_id: string }>('drive/record-version', { fileId, location: { source: 'blob', blobRef: id } })).current_version_id;
  }
  const rename = async (fileId: string, name: string) => (await drive()).invoke('drive/rename-file', { fileId, name });
  const restore = async (fileId: string, versionId: string) => (await drive()).invoke('drive/restore-version', { fileId, versionId });

  it.each([['Report.age', AGE_TYPE], ['Note.locked', LOCKED_TYPE], ['Plainly named.pdf', AGE_TYPE]])('%s refuses what is not encrypted as its new version', async (name, type) => {
    const file = await ensure(name);
    const first = await save(file, type);
    await expect(save(file, 'text/plain')).rejects.toMatchObject({ code: 'validation_failed', message: expect.stringContaining('is encrypted, and what you are saving is not') });
    const { file: now } = await (await drive()).invoke<{ file: { current_version_id: string } }>('drive/get-file', { fileId: file });
    expect(now.current_version_id).toBe(first);
    expect(await save(file, type)).not.toBe(first);
  });

  it('a first .age has to be encrypted, unless there is nothing in it yet', async () => {
    const file = await ensure('First.age');
    await expect(save(file, 'application/pdf')).rejects.toMatchObject({ code: 'validation_failed' });
    await save(file, 'application/octet-stream', '');
    await expect(save(file, 'application/pdf')).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(save(file, 'application/octet-stream', '')).rejects.toMatchObject({ code: 'validation_failed' });
    await save(file, AGE_TYPE);
  });

  it('goes back to an older encrypted version, also one from before the types were told apart', async () => {
    const note = await ensure('Old.locked');
    const old = await save(note, 'text/plain');
    await save(note, LOCKED_TYPE);
    await restore(note, old);
    const file = await ensure('Turned.pdf');
    const plain = await save(file, 'application/pdf');
    await save(file, AGE_TYPE);
    await expect(restore(file, plain)).rejects.toMatchObject({ code: 'validation_failed' });
  });

  it.each([['plans.sketch', '.age', AGE_TYPE], ['plans.txt', '.locked', LOCKED_TYPE]])('%s can not get a plain version back by taking the name %s', async (name, ending, type) => {
    const file = await ensure(name);
    const plain = await save(file, 'application/octet-stream');
    const sealed = await save(file, type);
    await expect(restore(file, plain)).rejects.toMatchObject({ code: 'validation_failed' });
    await rename(file, `${name}${ending}`);
    await rename(file, `Renamed again${ending}`);
    await expect(restore(file, plain)).rejects.toMatchObject({ code: 'validation_failed' });
    const { file: now } = await (await drive()).invoke<{ file: { current_version_id: string } }>('drive/get-file', { fileId: file });
    expect(now.current_version_id).toBe(sealed);
  });

  it.each([['.age', AGE_TYPE], ['.locked', LOCKED_TYPE]])('a %s that lost its ending while it was empty did not arrive as one', async (ending, type) => {
    const file = await ensure(`draft${ending}`);
    await rename(file, 'draft.txt');
    const plain = await save(file, 'application/octet-stream');
    await save(file, type);
    await rename(file, `final${ending}`);
    await expect(restore(file, plain)).rejects.toMatchObject({ code: 'validation_failed' });
  });

  it('a file that arrived as .age goes back to a version only said to be octet-stream, also after a rename', async () => {
    const file = await ensure('Arrived.age');
    const blank = await save(file, 'application/octet-stream', '');
    await save(file, AGE_TYPE);
    await rename(file, 'Arrived and renamed.age');
    await restore(file, blank);
  });

  it('a folder list gives the type, in every order', async () => {
    const file = await ensure('Lease.pdf');
    await save(file, AGE_TYPE);
    for (const how of [{}, { names: 'better' }, { by: 'size' }]) {
      const { entries } = await (await drive()).invoke<{ entries: { id: string; mime: string | null }[] }>('drive/list-folder', { folderId: ROOT_FOLDER_ID, limit: 100, ...how });
      expect(entries.find((entry) => entry.id === file), JSON.stringify(how)).toMatchObject({ mime: AGE_TYPE });
    }
  });

  it('keeps its ending through a rename, and a plain file can not take .age', async () => {
    const file = await ensure('Kept.pdf.age');
    await save(file, AGE_TYPE);
    for (const name of ['Kept.pdf', 'Kept.pdf.locked', 'Kept.age.txt']) await expect(rename(file, name), name).rejects.toMatchObject({ code: 'validation_failed', message: expect.stringContaining('.age') });
    await rename(file, 'Moved.pdf.age');
    const note = await ensure('Kept.locked');
    await save(note, LOCKED_TYPE);
    await expect(rename(note, 'Kept.txt')).rejects.toMatchObject({ code: 'validation_failed', message: expect.stringContaining('.locked') });
    // True of a file that never was encrypted too.
    const never = await ensure('Never.locked');
    await save(never, 'text/plain');
    await expect(rename(never, 'Never.txt')).rejects.toMatchObject({ message: 'A name ending in .locked says that a file is encrypted, so this one has to keep that ending.' });
    const plain = await ensure('Plain.pdf');
    await save(plain, 'application/pdf');
    await expect(rename(plain, 'Plain.pdf.age')).rejects.toMatchObject({ code: 'validation_failed' });
    const unnamed = await ensure('Unnamed.pdf');
    await save(unnamed, AGE_TYPE);
    await expect(rename(unnamed, 'Unnamed.locked')).rejects.toMatchObject({ code: 'validation_failed' });
    await rename(unnamed, 'Unnamed.pdf.age');
    const { hits } = await (await drive()).invoke<{ hits: { id: string; mime: string | null }[] }>('drive/search', { term: 'Unnamed', via: 'name' });
    expect(hits).toMatchObject([{ id: unnamed, mime: AGE_TYPE }]);
  });

  it('says at once that there is no text to wait for', async () => {
    const file = await ensure('Waiting.age');
    await save(file, AGE_TYPE);
    expect(await (await drive()).invoke('drive/file-text', { fileId: file })).toMatchObject({ status: 'unsupported', detail: 'encrypted' });
    expect(await (await drive()).invoke('drive/file-text-excerpt', { fileId: file, maxChars: 100 })).toBeNull();
  });
});
