/**
 * Does each drive handler honour the entity check its operation DECLARED? (#44)
 *
 * Every one of the drive's six operations narrows: `permission: { key, entity,
 * idFrom }`. Nothing verified that the handler behind the declaration actually
 * checks against THAT entity. A handler calling `ctx.check(DRIVE_PERM.read)`
 * beside a declaration of `entity: 'file'` typechecks perfectly and fails open —
 * and in a sharing app, which is the whole of canopy, "fails open" means every
 * member of a space passes against every file in it.
 *
 * The kit generates the behavioural pair that separates the two, from the
 * declaration itself, so a seventh operation is covered the day it is written.
 * What it cannot drive it names, and the list is asserted — losing coverage turns
 * CI red and shows up in the diff rather than going quiet.
 *
 * This is the half of S3 that tests CANOPY. The suites next door in
 * `kernel-contract.test.ts` test the adapter canopy runs on, which is a different
 * claim with a different owner; the header there says so.
 */
import { afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { entityCheckConformanceSuite, type EntityCheckFixture } from '@substrat-run/contract-tests';
import { permissionKey, platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { DRIVE_PERM, driveManifest, driveModule, ROOT_FOLDER_ID } from '../src/index.js';
import { driveOperations } from '../spec/model.js';
import { ROLES } from '../src/provision.js';

const staff = platformActorId.parse(ulid());

/** Every case gets its own store; the kit gives the fixture no `cleanup` hook. */
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/**
 * A world nobody else has touched, per case — the kit calls this once for each
 * half of each pair, because the operation under test may well delete the thing
 * it is handed.
 */
async function makeFixture(): Promise<EntityCheckFixture> {
  const dir = mkdtempSync(join(tmpdir(), 'canopy-entity-check-'));
  dirs.push(dir);
  const host = new SqliteScopeHost({ dir });
  host.registerModule(driveModule);

  const tenant = tenantId.parse(ulid());
  const scope = scopeId.parse(ulid());
  /** Builds the world each case is handed. Never the probe. */
  const owner = principalId.parse(ulid());
  /**
   * Holds NOTHING scope-wide, and deliberately holds no role either.
   *
   * Canopy's `member` carries `drive:read` across the whole space — membership
   * is the grant, which is the drive's own design. A member probe would pass
   * case 2 on every read operation for a reason that has nothing to do with the
   * narrowing under test, and the pair would report conformance it never showed.
   */
  const probe = principalId.parse(ulid());

  await host.admin.createTenant(staff, {
    id: tenant,
    slug: `conf-${tenant.slice(-6).toLowerCase()}`,
    name: 'Conformance',
  });
  await host.admin.grantEntitlement(staff, tenant, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: tenant, scopeId: scope, vertical: 'drive' });
  await host.provisionBlobStore(staff, { tenantId: tenant, vertical: 'drive', binding: 'BLOBS' });
  await host.admin.activateScope(staff, tenant, scope);
  for (const role of ROLES) await host.admin.defineRole(staff, tenant, role);

  // The owner's bootstrap grant, as `provision.ts` gives it in a real install:
  // write and manage on the ROOT folder, reaching everything beneath through the
  // declared parent edge.
  for (const permission of [DRIVE_PERM.read, DRIVE_PERM.write, DRIVE_PERM.manage]) {
    await host.admin.grant(staff, {
      principalId: owner,
      permission,
      node: { tenantId: tenant, scopeId: scope },
      entity: { entityType: 'folder', entityId: ROOT_FOLDER_ID },
      grantedBy: owner,
    });
  }

  const asOwner = async <T>(operation: string, input: Record<string, unknown>): Promise<T> =>
    (await host.getScope(owner, tenant, scope)).invoke<T>(operation, input);

  return {
    /**
     * Built through the drive's own write operations rather than by reaching into
     * its tables: a row inserted behind the module's back can be shaped in a way
     * the handlers never produce, and then the pair measures the fixture.
     */
    createEntity: async (entityType: string): Promise<string> => {
      const name = `probe-${ulid().slice(-10)}`;
      if (entityType === 'folder') {
        return (await asOwner<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name })).id;
      }
      if (entityType === 'file') {
        return (await asOwner<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name })).id;
      }
      throw new Error(`the drive declares no entity '${entityType}' this fixture knows how to create`);
    },

    /**
     * The ADMIN grant, never `drive/`'s own sharing path — setting a test up with
     * the operation it is testing proves only that it agrees with itself.
     */
    grantOnEntity: async (permission, entity) => {
      await host.admin.grant(staff, {
        principalId: probe,
        permission: permissionKey.parse(permission),
        node: { tenantId: tenant, scopeId: scope },
        entity,
        grantedBy: owner,
      });
    },

    invoke: async (operation, input) => {
      if (operation === 'drive/delete-comment') {
        const comment = await asOwner<{ id: string }>('drive/add-comment', { fileId: input.fileId, body: 'fixture' });
        // In both halves the probe may moderate this file; the pair then isolates
        // the separate read check declared by delete-comment, rather than ownership.
        await host.admin.grant(staff, { principalId: probe, permission: DRIVE_PERM.manage,
          node: { tenantId: tenant, scopeId: scope }, entity: { entityType: 'file', entityId: input.fileId as string }, grantedBy: owner });
        input = { ...input, commentId: comment.id };
      }
      if (operation === 'drive/get-version' || operation === 'drive/restore-version' || operation === 'drive/keep-version') {
        // The kit supplies the file identity; its version must be made by the owner
        // before the probe can exercise read authority on that same file.
        const attachment = await (await host.attachments(owner, tenant, scope)).upload({
          entity: { entityType: 'file', entityId: input.fileId as string },
          filename: 'fixture', contentType: 'text/plain', visibility: 'internal', body: new Uint8Array([65]),
        });
        const file = await asOwner<{ current_version_id: string }>('drive/record-version', {
          fileId: input.fileId, location: { source: 'blob', blobRef: attachment.id },
        });
        input = { ...input, versionId: file.current_version_id };
      }
      return (await host.getScope(probe, tenant, scope)).invoke(operation, input);
    },
  };
}

entityCheckConformanceSuite('@canopy/scope-drive', driveOperations, makeFixture, {
  /**
   * Only what the schema REQUIRES beyond the id the kit supplies. The three reads
   * take nothing else, so they have no entry.
   */
  inputs: {
    'drive/add-comment': { body: 'conformance' },
    'drive/delete-comment': { commentId: 'fixture-created-in-invoke' },
    'drive/get-version': { versionId: 'fixture-created-in-invoke' },
    'drive/restore-version': { versionId: 'fixture-created-in-invoke' },
    'drive/file-by-name': { name: 'conformance' },
    'drive/update-file-details': { description: 'test', labels: ['contract'], expectedRevision: 0 },
    'drive/keep-version': { versionId: 'fixture-created-in-invoke', keep: true },
    'drive/create-folder': { name: 'conformance' },
    // Refused for everyone until the last read is covered: the allowed half is a conflict.
    'drive/restrict-folder': { restricted: true },
    'drive/ensure-folder-path': { path: 'conformance/2026' },
    'drive/request-s3-change': { request: { op: 'mkdir', path: 'conformance' } },
    'drive/settle-folder-refresh': { outcome: 'checked' },
    'drive/ensure-file': { name: 'conformance' },
    // An ordinary space has no bucket: the allowed half is refused as a conflict, after the check.
    'drive/source-upload-start': { name: 'conformance.bin', size: 1 },
    'drive/set-file-category': { category: 'conformance', source: 'person' },
    'drive/set-file-name': { name: 'Conformance name.pdf', source: 'person' },
    // A version id that is not the file's: the allowed half is then refused as a conflict, after
    // the permission check the pair measures.
    'drive/record-graph-suggestions': { versionId: 'conformance', extractedBy: 'conformance', entities: [], claims: [] },
    'drive/correct-graph-fact': { edit: { action: 'undo', groupId: 'conformance' } },
    'drive/decide-graph-claims': { claimIds: ['conformance'], decision: 'reject' },
    'drive/record-file-origin': { flowId: 'conformance', sourceScope: 'conformance', sourceFileId: 'conformance', sourceVersionId: 'conformance' },
    // The `external` branch on purpose: a `blob` version names an attachment the
    // handler verifies, so driving that branch would mean uploading bytes to set
    // up a permission test. `external` needs no store and narrows identically.
    'drive/record-version': {
      location: { source: 'external', externalKey: 'conformance', mime: 'text/plain', size: 1 },
    },
    // `unsupported` rather than `indexed`: the pair measures the permission check,
    // and a status carrying no text is the branch with the least else going on.
    'drive/record-text': { versionId: 'conformance', status: 'unsupported' },
    'drive/list-extraction-candidates': { limit: 10, extractorRevision: 'pdf-v1' },
    // A rename needs a name, and it must not be the one the fixture already used:
    // the pair measures the permission check, so a conflict refusal on the ALLOWED
    // half would read as a failure of the check it is not testing.
    'drive/rename-file': { name: 'renamed-by-conformance' },
    'drive/rename-folder': { name: 'renamed-by-conformance' },
    /**
     * `drive:manage` rather than `drive:write`, and the reason is the kernel's grant bound
     * rather than a preference.
     *
     * `ctx.grant` re-checks that the caller holds what it is handing out, and the fixture
     * grants the probe exactly the permission under test — `drive:manage`, since that is what
     * these two declare. Asking them to share `drive:write` would fail the ALLOWED half for
     * lack of write, which would read as the permission check refusing when in fact the
     * delegation bound did.
     *
     * The grantee is a principal that exists nowhere: a grant needs no such thing, and using
     * the probe's own id would let "shared with themselves" hide a check that never ran.
     */
    'drive/share-folder': {
      principal: '01JCONFORMANCEGRANTEE0000',
      permission: 'drive:manage',
    },
    'drive/unshare-folder': {
      principal: '01JCONFORMANCEGRANTEE0000',
      permission: 'drive:manage',
    },
  },
  /**
   * Not listed here, and not in `uncovered` either: `drive/move-file` and
   * `drive/move-folder` declare `narrows`, so they are outside this partition altogether —
   * the kit only plans coverage for operations with a leading entity `permission`. Both
   * check write on TWO folders (destination and source), which one declared entity cannot
   * express, and `trash.test.ts` drives them by hand — including the refusal that matters:
   * write on the destination alone is not enough, because access follows a move and that
   * would be a way to reach content nobody shared.
   *
   * The kit drives an entity check by putting an id in the input. `drive/folder-by-path`
   * takes a PATH, so there is no id to put — it is declared `resolved` and the kit
   * reports it here rather than letting it pass as covered. `search.test.ts` drives it
   * by hand instead, including the refusal. `drive/resolve-files` takes MANY ids and
   * filters rather than refuses, so it is listed the same way; `name-reads.test.ts`
   * covers what it leaves out.
   */
  uncovered: {
    // An upload's later steps name its session, whose folder the kernel holds: source-uploads.test.ts
    // drives each by hand, for a person who may write the folder and for one who may not see it.
    ...Object.fromEntries(['parts', 'status', 'complete', 'abort'].map((step) => [`drive/source-upload-${step}`,
      "declares 'resolved' (the folder the upload session goes into, checked again at every step)"
      + ' — the entity id is not in the input, so the harness cannot reach the entity'])),
    // The change names its folder: apps/drive-vertical/test/source-changes.test.ts drives both by hand.
    'drive/answer-source-change':
      "declares 'resolved' (the file or folder the change is about; a retry is checked like the change itself)"
      + ' — the entity id is not in the input, so the harness cannot reach the entity',
    'drive/source-changes':
      "declares 'resolved' (each change by the file or folder it is about; a reason naming a folder the caller cannot read is left out)"
      + ' — the entity id is not in the input, so the harness cannot reach the entity',
    // messages.test.ts drives these by hand: the grant alone is not enough, the caller must also be
    // the person who connected the source, and a second person holding the same grant reads nothing.
    'drive/get-message-thread':
      "declares 'resolved' (only a thread from a source the caller connected: the grant on it AND being its owner)"
      + ' — the entity id is not in the input, so the harness cannot reach the entity',
    'drive/remove-message-source':
      "declares 'resolved' (only a source the caller connected: the grant on it AND being its owner)"
      + ' — the entity id is not in the input, so the harness cannot reach the entity',
    'drive/list-message-threads':
      "declares 'resolved' (sources the caller connected)"
      + ' — the entity id is not in the input, so the harness cannot reach the entity',
    'drive/message-sources':
      "declares 'resolved' (sources the caller connected)"
      + ' — the entity id is not in the input, so the harness cannot reach the entity',
    'drive/search-messages':
      "declares 'resolved' (sources the caller connected)"
      + ' — the entity id is not in the input, so the harness cannot reach the entity',
    // relevance.test.ts drives these, with the second person who must reach none of it.
    'drive/relevant-threads':
      "declares 'resolved' (sources the caller connected)"
      + ' — the entity id is not in the input, so the harness cannot reach the entity',
    'drive/vote-message-thread':
      "declares 'resolved' (only a thread from a source the caller connected: the grant on it AND being its owner)"
      + ' — the entity id is not in the input, so the harness cannot reach the entity',
    'drive/put-away-message-thread':
      "declares 'resolved' (only a thread from a source the caller connected: the grant on it AND being its owner)"
      + ' — the entity id is not in the input, so the harness cannot reach the entity',
    'drive/relevance-weights':
      "declares 'resolved' (sources the caller connected)"
      + ' — the entity id is not in the input, so the harness cannot reach the entity',
    'drive/set-relevance-weight':
      "declares 'resolved' (sources the caller connected)"
      + ' — the entity id is not in the input, so the harness cannot reach the entity',
    // mail-landing.test.ts exercises the folder discovery and per-part gate.
    'drive/list-mail':
      "declares 'resolved' (readable folder trees and independently checked message parts)"
      + ' — the entity id is not in the input, so the harness cannot reach the entity',
    'drive/list-recent':
      "declares 'resolved' (readable folder trees only)"
      + ' — the entity id is not in the input, so the harness cannot reach the entity',
    'drive/folder-by-path':
      "declares 'resolved' (addressed by path, not id — the handler resolves the row and checks it)"
      + ' — the entity id is not in the input, so the harness cannot reach the entity',
    'drive/resolve-files':
      "declares 'resolved' (many files at once — the handler checks each one and drops what the caller may not read)"
      + ' — the entity id is not in the input, so the harness cannot reach the entity',
  },
});
