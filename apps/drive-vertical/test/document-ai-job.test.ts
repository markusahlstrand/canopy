/**
 * Document AI as a real kernel job: registered on a host, started per file, driven by
 * `runDueJobs` — the same calls the worker and the sweeper make. Only the model is fake.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { defaultAttachmentExtractors } from '@substrat-run/attachment-extractors';
import { MODEL_USAGE_KIND, moduleId, platformActorId, principalId, scopeId, tenantId, type ModelUsageLine } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import type { ModelHost } from '@substrat-run/vertical-host/model';
import { DRIVE_PERM, ROOT_FOLDER_ID, driveManifest, driveModule } from '@canopy/scope-drive';
import { ROLES } from '@canopy/scope-drive/provision';
import { AUTO_LABEL_JOB, autoLabelJob, type AutoLabelPayload } from '../src/document-ai';
import { modelLine } from './model-line';
import { processingList, type RunRecord } from '../src/processing-routes';

let dir: string;
let host: SqliteScopeHost;
const staff = platformActorId.parse(ulid());
const tenant = tenantId.parse(ulid());
const scope = scopeId.parse(ulid());
const ada = principalId.parse(ulid());
const DRIVE = moduleId.parse(driveManifest.id);
/** Every line the fake model made, as the host made it. */
const lines: ModelUsageLine[] = [];
const attribution = { tenant, scope, vertical: driveManifest.id, version: driveManifest.version, operation: 'drive/auto-label' };
const run = vi.fn(async () => {
  const line = await modelLine(attribution);
  lines.push(line);
  return { text: '{"label":"Invoice","description":"An invoice from ACME Ltd for 120 EUR."}', line };
});
/** What the platform's drain would read: the scope's pending `model-usage` intents. */
const reported = async () => (await host.listPlatformRequestHistory(tenant, scope, { kind: MODEL_USAGE_KIND, status: 'pending', limit: 100 }))
  .map((request) => (request as { payload: unknown }).payload);

async function upload(name: string, text: string): Promise<{ id: string }> {
  const stub = await host.getScope(ada, tenant, scope);
  const file = await stub.invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name });
  const attachment = await (await host.attachments(ada, tenant, scope)).upload({
    entity: { entityType: 'file', entityId: file.id }, filename: name, contentType: 'text/plain', visibility: 'internal',
    body: new TextEncoder().encode(text),
  });
  await stub.invoke('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: attachment.id } });
  return file;
}

const start = (file: { id: string }, _name?: string) => host.startJobRun(tenant, scope, {
  moduleId: DRIVE, job: AUTO_LABEL_JOB, instance: file.id,
  payload: { tenantId: tenant, scopeId: scope, fileId: file.id, principal: ada } satisfies AutoLabelPayload,
});

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'canopy-document-ai-'));
  host = new SqliteScopeHost({ dir, attachmentExtractors: defaultAttachmentExtractors() });
  host.registerModule(driveModule);
  host.registerJob(DRIVE, AUTO_LABEL_JOB, autoLabelJob({
    scopeFor: (p) => host.getScope(principalId.parse(p.principal), tenantId.parse(p.tenantId), scopeId.parse(p.scopeId)),
    enabled: async () => true,
    now: () => Date.now(),
    model: () => ({ host: { run, status: vi.fn() } as unknown as ModelHost, spec: 'cloudflare:@cf/test', attribution }),
  }));
  await host.admin.createTenant(staff, { id: tenant, slug: 'docai', name: 'Document AI' });
  await host.admin.grantEntitlement(staff, tenant, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: tenant, scopeId: scope, vertical: 'drive' });
  await host.provisionBlobStore(staff, { tenantId: tenant, vertical: 'drive', binding: 'BLOBS' });
  await host.admin.activateScope(staff, tenant, scope);
  for (const role of ROLES) await host.admin.defineRole(staff, tenant, role);
  await host.admin.assignRole(staff, { principalId: ada, roleKey: 'member', node: { tenantId: tenant, scopeId: scope } });
  await host.admin.grant(staff, {
    principalId: ada, permission: DRIVE_PERM.write, node: { tenantId: tenant, scopeId: scope },
    entity: { entityType: 'folder', entityId: ROOT_FOLDER_ID }, grantedBy: ada,
  });
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('Document AI on a kernel host', () => {
  it('labels an upload in the same drive that extracts its text, and joins a live run on a second save', async () => {
    const file = await upload('acme-0042.txt', 'ACME Ltd — invoice 0042 — total 120 EUR');
    const queued = await start(file, 'acme-0042.txt');
    // A second save before anything drove it joins the run rather than starting another.
    expect((await start(file, 'acme-0042.txt')).id).toBe(queued.id);

    // One drive, as after an upload: the kernel's extraction, then this run.
    await host.runDueJobs(tenant, scope);
    const details = await (await host.getScope(ada, tenant, scope)).invoke('drive/file-details', { fileId: file.id });
    expect(details).toMatchObject({ labels: ['Invoice'], description: 'An invoice from ACME Ltd for 120 EUR.' });
    expect(await host.jobRuns(tenant, scope, { moduleId: DRIVE, job: AUTO_LABEL_JOB, instance: file.id }))
      .toMatchObject([{ id: queued.id, status: 'done', counters: { labelled: 1 }, cursor: { round: 0, versionId: expect.any(String) } }]);
    expect(run).toHaveBeenCalledTimes(1);
    // The platform's ledger hears of it: one intent, carrying the line the model host made.
    expect(await reported()).toEqual(lines);
    expect(lines).toHaveLength(1);
  });

  it('finishes without a model call for a file with no text layer', async () => {
    const file = await upload('scan.txt', '   \n  ');
    await start(file, 'scan.txt');
    await host.runDueJobs(tenant, scope);
    expect(await host.jobRuns(tenant, scope, { moduleId: DRIVE, job: AUTO_LABEL_JOB, instance: file.id }))
      .toMatchObject([{ status: 'done', counters: { 'skipped:no-text': 1 } }]);
    expect(run).not.toHaveBeenCalled();

    // A skip before the model saw anything does not close the file: real text later gets a new run.
    await (await host.getScope(ada, tenant, scope)).invoke('drive/record-version', {
      fileId: file.id,
      location: { source: 'blob', blobRef: (await (await host.attachments(ada, tenant, scope)).upload({
        entity: { entityType: 'file', entityId: file.id }, filename: 'scan.txt', contentType: 'text/plain', visibility: 'internal',
        body: new TextEncoder().encode('Lease agreement between A and B'),
      })).id },
    });
    const again = await start(file, 'scan.txt');
    await host.runDueJobs(tenant, scope);
    expect((await host.jobRuns(tenant, scope, { moduleId: DRIVE, job: AUTO_LABEL_JOB, instance: file.id })).find((r) => r.id === again.id))
      .toMatchObject({ status: 'done', counters: { labelled: 1 } });
  });

  it('shows in the processing list while it waits, and how it ended once it is done', async () => {
    const list = async (who = ada) => processingList({
      scope: await host.getScope(who, tenant, scope), driveModuleId: DRIVE, now: () => Date.now(),
      runs: async (filter) => (await host.jobRuns(tenant, scope, filter)) as RunRecord[],
    });
    const file = await upload('lease.txt', 'Lease agreement between C and D');
    await start(file);
    const before = (await list()).runs.filter((r) => r.file?.id === file.id);
    expect(before.map((r) => [r.kind, r.state]).sort()).toEqual([['label', 'queued'], ['text', 'queued']]);
    expect(before.every((r) => r.file?.name === 'lease.txt')).toBe(true);
    // Someone outside the space sees none of it.
    expect((await list(principalId.parse(ulid()))).runs).toEqual([]);

    await host.runDueJobs(tenant, scope);
    const after = (await list()).runs.filter((r) => r.file?.id === file.id);
    expect(after.find((r) => r.kind === 'label')).toMatchObject({ state: 'done', outcome: 'labelled' });
    expect(after.find((r) => r.kind === 'text')).toMatchObject({ state: 'done' });
  });
});
