/**
 * Automation as real kernel jobs across two spaces of one tenant: a source space (think Qonto)
 * whose flows copy into a target space (think a3doc). Registered on a host, kicked and driven by
 * `runDueJobs` exactly as the worker and the sweeper drive them. Only the model is fake.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { defaultAttachmentExtractors } from '@substrat-run/attachment-extractors';
import { MODEL_USAGE_KIND, moduleId, platformActorId, principalId, scopeId, tenantId, type ModelUsageLine, type PrincipalId, type ScopeId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { createModelHost, type ModelAttribution, type ModelHost } from '@substrat-run/vertical-host/model';
import { ROOT_FOLDER_ID, driveManifest, driveModule } from '@canopy/scope-drive';
import { ROLES } from '@canopy/scope-drive/provision';
import { legacyFlowDefinition, legacyToGraph, spacesOf, type FlowDelivery, type FlowGraph } from '@canopy/scope-drive/spec/model';
import * as directory from '../src/flow-directory';
import { modelLine } from './model-line';
import type { DirectorySql } from '../src/space-creation';
import { scriptedDecisionBinding } from '@substrat-run/vertical-host/model/testing';
import { NONE } from '../src/sorting';
import { readingPlain, typedUploads } from '../src/sealed-bytes';
import { AUTO_LABEL_JOB, autoLabelJob, type AutoLabelPayload } from '../src/document-ai';
import {
  AUTOMATION_JOB, automationJob, DISPATCH_INSTANCE, FLOW_BACKFILL_JOB, flowBackfillJob, FLOW_RUN_JOB, flowRunJob, parseAnswer,
  type AutomationDeps, type Node,
} from '../src/automation';

let dir: string;
let host: SqliteScopeHost;
const staff = platformActorId.parse(ulid());
const tenant = tenantId.parse(ulid());
const source = scopeId.parse(ulid()), target = scopeId.parse(ulid()), elsewhere = scopeId.parse(ulid());
const DRIVE = moduleId.parse(driveManifest.id);
/** Ada is one login: a different principal in each space, as K-22 has it. */
const ada = { [source]: principalId.parse(ulid()), [target]: principalId.parse(ulid()), [elsewhere]: principalId.parse(ulid()) } as Record<string, PrincipalId>;
const bob = principalId.parse(ulid());
const SLUGS: Record<string, ScopeId> = { qonto: source, a3docs: target, elsewhere };
let modelReply = '{"label":"Bank statement","description":"A statement."}';
let answer = 'yes';
/** Every line the fake model made, as the host made it, by the space it was charged to. */
const lines: ModelUsageLine[] = [];
const run = vi.fn(async (input: { system: string; attribution: ModelAttribution }) => {
  const line = await modelLine(input.attribution);
  lines.push(line);
  return { text: input.system.includes('yes/no') ? `{"answer":"${answer}"}` : modelReply, line };
});
/** Clef, as the platform's host calls it: every document is a bank statement, by 92 to 8. */
const sorting = scriptedDecisionBinding({ category: { option: 'bank-statement', probabilities: { 'bank-statement': 0.92, invoice: 0.05, [NONE]: 0.03 } } });
const attributionIn = (scope: string, operation: string) => ({ tenant, scope: scopeId.parse(scope), vertical: driveManifest.id, version: driveManifest.version, operation });
/** What the platform's drain would read from a space: its pending `model-usage` intents. */
const reportedIn = async (s: ScopeId) => (await host.listPlatformRequestHistory(tenant, s, { kind: MODEL_USAGE_KIND, status: 'pending', limit: 100 }))
  .map((request) => (request as { payload: unknown }).payload);

/** The install's flow directory, as the identity DO keeps it: the real functions over an in-memory database. */
const db = new DatabaseSync(':memory:');
const sql: DirectorySql = {
  exec: (query, ...values) => {
    const stmt = db.prepare(query);
    return stmt.columns().length ? stmt.all(...values) as Record<string, unknown>[] : (stmt.run(...values), []);
  },
};
const slugOf = (scope: string) => Object.entries(SLUGS).find(([, s]) => s === scope)?.[0] ?? null;

const deps: AutomationDeps = {
  directory: () => ({
    flowsWatching: async (scope) => directory.flowsWatching(sql, scope),
    recordOutcome: async (id, outcome) => directory.recordOutcome(sql, id, outcome),
    lastRun: async (id, scope) => directory.lastRun(sql, id, scope),
    markRan: async (id, scope, at) => directory.markRan(sql, id, scope, at),
    importFlow: async (input) => directory.importFlow(sql, input),
    slugOf: async (scope) => slugOf(scope),
  }),
  ownerScope: async (n) => host.getScope(ada[n.scopeId]!, tenant, scopeId.parse(n.scopeId)),
  ownerPrincipal: async (n) => ada[n.scopeId] ?? null,
  principalIn: async (n, sub) => (sub === 'ada' ? ada[n.scopeId] ?? null : sub === 'bob' && n.scopeId === source ? bob : null),
  scopeAs: (n, p) => host.getScope(principalId.parse(p), tenant, scopeId.parse(n.scopeId)),
  bytesAs: async (n, p) => {
    const a = await host.attachments(principalId.parse(p), tenant, scopeId.parse(n.scopeId));
    return { open: (ref) => a.open(ref), upload: (input) => typedUploads(a).upload({ ...input, visibility: 'internal', body: input.body as Uint8Array }) };
  },
  spaceBySlug: async (_t, slug) => SLUGS[slug] ?? null,
  queueLabel: async (n, p, file) => {
    await host.startJobRun(tenant, scopeId.parse(n.scopeId), { moduleId: DRIVE, job: AUTO_LABEL_JOB, instance: file.id,
      payload: { tenantId: n.tenantId, scopeId: n.scopeId, fileId: file.id, principal: p } satisfies AutoLabelPayload });
  },
  start: async (n, job, instance, payload) => { await host.startJobRun(tenant, scopeId.parse(n.scopeId), { moduleId: DRIVE, job, instance, payload }); },
  model: (n) => ({ host: { run, status: vi.fn() } as unknown as ModelHost, spec: 'cloudflare:@cf/test', attribution: attributionIn(n.scopeId, 'drive/flow-question') }),
  now: () => Date.now(),
};

const scopeOf = (s: ScopeId) => host.getScope(ada[s]!, tenant, s);
const node = (s: ScopeId): Node => ({ tenantId: tenant, scopeId: s });

async function folder(s: ScopeId, name: string, parentId = ROOT_FOLDER_ID): Promise<string> {
  return (await (await scopeOf(s)).invoke<{ id: string }>('drive/create-folder', { parentId, name })).id;
}

async function upload(s: ScopeId, folderId: string, name: string, text: string, as = ada[s]!): Promise<{ id: string; versionId: string }> {
  const stub = await host.getScope(as, tenant, s);
  const file = await stub.invoke<{ id: string }>('drive/ensure-file', { folderId, name });
  const attachment = await typedUploads(await host.attachments(as, tenant, s)).upload({
    entity: { entityType: 'file', entityId: file.id }, filename: name, contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode(text),
  });
  const written = await stub.invoke<{ current_version_id: string }>('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: attachment.id } });
  return { id: file.id, versionId: written.current_version_id };
}

/** What the worker does after a write and the sweeper on its pass: kick the dispatcher, then drive. */
async function settle(...spaces: ScopeId[]) {
  for (let round = 0; round < 4; round++) {
    for (const s of spaces) {
      await deps.start(node(s), AUTOMATION_JOB, DISPATCH_INSTANCE, node(s) as unknown as Record<string, unknown>);
      await host.runDueJobs(tenant, s);
    }
  }
}

/** Save a flow as the routes do: its spaces read off the graph, by scope id. */
function saveGraph(name: string, graph: FlowGraph, sub = 'ada') {
  const { watch, write } = spacesOf(graph);
  const saved = directory.saveFlow(sql, {
    id: ulid(), name, enabled: true, graph, author: sub, authorSub: sub, now: new Date().toISOString(),
    scopes: { watch: watch.map((slug) => SLUGS[slug]!), write: write.map((slug) => SLUGS[slug]!) },
  }, true);
  if ('error' in saved) throw new Error(saved.error);
  return saved;
}

/** A straight flow, in the shape flows had before graphs: its conditions in a row, then its actions. */
function saveFlow(s: ScopeId, name: string, definition: Record<string, unknown>, sub = 'ada') {
  return saveGraph(name, legacyToGraph(legacyFlowDefinition.parse(definition), slugOf(s)!), sub);
}

const stored = (id: string) => directory.getFlow(sql, id)!.flow;

const deliveries = async (s: ScopeId, flowId: string) =>
  (await (await scopeOf(s)).invoke<{ deliveries: FlowDelivery[] }>('drive/flow-deliveries', { flowId })).deliveries;
const filesIn = async (s: ScopeId, folderId: string) =>
  (await (await scopeOf(s)).invoke<{ entries: { id: string; name: string }[] }>('drive/list-folder', { folderId })).entries;

let statements: string, bancos: string, inbox: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'canopy-automation-'));
  host = new SqliteScopeHost({ dir, attachmentExtractors: readingPlain(defaultAttachmentExtractors()) });
  host.registerModule(driveModule);
  host.registerJob(DRIVE, AUTOMATION_JOB, automationJob(deps));
  host.registerJob(DRIVE, FLOW_RUN_JOB, flowRunJob(deps));
  host.registerJob(DRIVE, FLOW_BACKFILL_JOB, flowBackfillJob(deps));
  host.registerJob(DRIVE, AUTO_LABEL_JOB, autoLabelJob({
    scopeFor: (p) => host.getScope(principalId.parse(p.principal), tenantId.parse(p.tenantId), scopeId.parse(p.scopeId)),
    enabled: async () => true,
    categories: async () => [{ id: 'bank-statement', name: 'Bank statement' }, { id: 'invoice', name: 'Invoice' }],
    now: () => Date.now(),
    model: (n) => ({ host: { run, status: vi.fn() } as unknown as ModelHost, spec: 'cloudflare:@cf/test', attribution: attributionIn(n.scopeId, 'drive/flow-question') }),
    sorter: (n) => ({
      host: createModelHost({ env: {}, aiBinding: sorting, record: (line) => void lines.push(line) }),
      spec: 'cloudflare:@cf/cloudflare/clef-2', attribution: attributionIn(n.scopeId, 'drive/auto-label'),
    }),
  }));
  await host.admin.createTenant(staff, { id: tenant, slug: 'flows', name: 'Flows' });
  await host.admin.grantEntitlement(staff, tenant, driveManifest.entitlementKey as string);
  await host.provisionBlobStore(staff, { tenantId: tenant, vertical: 'drive', binding: 'BLOBS' });
  for (const role of ROLES) await host.admin.defineRole(staff, tenant, role);
  for (const s of [source, target, elsewhere]) {
    await host.provisionScope(staff, { tenantId: tenant, scopeId: s, vertical: 'drive' });
    await host.admin.activateScope(staff, tenant, s);
    await host.admin.assignRole(staff, { principalId: ada[s]!, roleKey: 'owner', node: { tenantId: tenant, scopeId: s } });
  }
  await host.admin.assignRole(staff, { principalId: bob, roleKey: 'owner', node: { tenantId: tenant, scopeId: source } });
  statements = await folder(source, 'Statements');
  inbox = await folder(source, 'Inbox');
  bancos = await folder(target, 'Bancos');
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('flows across spaces', () => {
  it('copies a statement that arrives in a folder into another space, once, and never back', async () => {
    const flow = await saveFlow(source, 'Statements to a3doc', {
      trigger: { on: 'arrived' }, mode: 'auto',
      conditions: [{ field: 'folder', op: 'under', path: 'Statements' }],
      actions: [{ type: 'copy', space: 'a3docs', folderId: bancos, alsoIn: [] }],
    });
    // A flow in the target that would send everything straight back: it must never see the copy.
    const back = await saveFlow(target, 'Echo', { trigger: { on: 'arrived' }, mode: 'auto', actions: [{ type: 'copy', space: 'qonto', folderId: inbox, alsoIn: [] }] });
    const file = await upload(source, statements, 'Statement 2026-10.txt', 'Account statement October 2026');
    await upload(source, inbox, 'Other.txt', 'not a statement');
    await settle(source, target);

    const copied = await filesIn(target, bancos);
    expect(copied.map((f) => f.name)).toEqual(['Statement 2026-10.txt']);
    const details = await (await scopeOf(target)).invoke<{ origin: { flowId: string; sourceFileId: string } }>('drive/file-details', { fileId: copied[0]!.id });
    expect(details.origin).toMatchObject({ flowId: flow.id, sourceFileId: file.id, sourceScope: source });
    const [delivery] = await deliveries(source, flow.id);
    expect(delivery).toMatchObject({ fileId: file.id, versionId: file.versionId, state: 'done', detail: { path: ['trigger', 'check-1', 'action-1'], done: { 'action-1': { space: 'a3docs', fileId: copied[0]!.id } } } });
    expect(await deliveries(target, back.id)).toEqual([]);
    expect((await filesIn(source, inbox)).map((f) => f.name)).toEqual(['Other.txt']);

    // Offered again (a later sweep, a backfill): nothing new is made.
    await deps.start(node(source), FLOW_BACKFILL_JOB, flow.id, { ...node(source), flowId: flow.id });
    await settle(source, target);
    expect((await filesIn(target, bancos)).length).toBe(1);
    directory.deleteFlow(sql, flow.id);
    directory.deleteFlow(sql, back.id);
  });

  it('proposes a match in ask mode, and acts once it is approved', async () => {
    const flow = await saveFlow(source, 'Ask first', {
      trigger: { on: 'arrived' }, mode: 'ask',
      conditions: [{ field: 'name', op: 'matches', value: 'Invoice *' }],
      actions: [{ type: 'copy', space: 'a3docs', folderId: bancos, alsoIn: [] }],
    });
    const file = await upload(source, inbox, 'Invoice 7.txt', 'Invoice 7 from ACME');
    await settle(source);
    expect(await deliveries(source, flow.id)).toMatchObject([{ fileId: file.id, state: 'proposed' }]);
    expect((await filesIn(target, bancos)).map((f) => f.name)).not.toContain('Invoice 7.txt');

    await (await scopeOf(source)).invoke('drive/record-flow-delivery', { flowId: flow.id, fileId: file.id, versionId: file.versionId, state: 'approved', expect: ['proposed'] });
    await deps.start(node(source), FLOW_RUN_JOB, `${flow.id}:${file.id}:${file.versionId}`, { ...node(source), flowId: flow.id, fileId: file.id, versionId: file.versionId, approved: true });
    await settle(source, target);
    expect(await deliveries(source, flow.id)).toMatchObject([{ state: 'done' }]);
    expect((await filesIn(target, bancos)).map((f) => f.name)).toContain('Invoice 7.txt');
    directory.deleteFlow(sql, flow.id);
  });

  it('fires on the category Document AI chose, and on a yes to its question', async () => {
    modelReply = '{"label":"Bank statement","description":"A statement."}';
    const flow = await saveFlow(source, 'By category', {
      trigger: { on: 'classified' }, mode: 'auto',
      conditions: [{ field: 'category', values: ['bank-statement'], minConfidence: 0.8 }, { field: 'ask', question: 'Is this a monthly statement?' }],
      actions: [{ type: 'label', value: 'Sent to gestoría' }],
    });
    const file = await upload(source, inbox, 'scan-0091.txt', 'BBVA extracto mensual octubre');
    await settle(source);
    const details = await (await scopeOf(source)).invoke<{ labels: string[]; category: { id: string; source: string; confidence: number } }>('drive/file-details', { fileId: file.id });
    expect(details.category).toMatchObject({ id: 'bank-statement', source: 'ai', confidence: 0.92 });
    expect(details.labels).toEqual(expect.arrayContaining(['Bank statement', 'Sent to gestoría']));
    expect(await deliveries(source, flow.id)).toMatchObject([{ fileId: file.id, state: 'done' }]);
    expect(run.mock.calls.some(([input]) => (input as { system: string }).system.includes('yes/no'))).toBe(true);
    directory.deleteFlow(sql, flow.id);
  });

  it('answers at once that a file is encrypted, asks no model, and still copies one as it is', async () => {
    const asks = await saveFlow(source, 'Asks', {
      trigger: { on: 'arrived' }, mode: 'auto',
      conditions: [{ field: 'name', op: 'contains', value: 'sealed-' }, { field: 'ask', question: 'Is this an invoice?' }],
      actions: [{ type: 'label', value: 'Invoice' }],
    });
    const copies = await saveFlow(source, 'Copies', {
      trigger: { on: 'arrived' }, mode: 'auto', conditions: [{ field: 'name', op: 'contains', value: 'sealed-' }],
      actions: [{ type: 'copy', space: 'a3docs', folderId: bancos, alsoIn: [] }],
    });
    run.mockClear();
    const file = await upload(source, inbox, 'sealed-1.pdf.age', 'age-encryption.org/v1\n-> X25519 abc\nciphertext');
    const note = await upload(source, inbox, 'sealed-2.locked', '{"format":"canopy-locked","cipher":{"iv":"aXY="},"data":"Y3Q="}');
    await settle(source, target);
    const answered = await deliveries(source, asks.id);
    expect(answered.map((d) => d.fileId).sort()).toEqual([file.id, note.id].sort());
    for (const d of answered) expect(d).toMatchObject({ state: 'skipped', attempts: 0, detail: { reason: expect.stringContaining('encrypted') } });
    expect(run).not.toHaveBeenCalled();
    expect(stored(asks.id)).toMatchObject({ failures: 0, enabled: true });
    expect(await deliveries(source, copies.id)).toMatchObject([{ state: 'done' }, { state: 'done' }]);
    const copied = (await filesIn(target, bancos)).find((f) => f.name === 'sealed-1.pdf.age')!;
    expect((await (await scopeOf(target)).invoke<{ version: { mime: string } }>('drive/get-file', { fileId: copied.id })).version.mime).toBe('application/vnd.age');
    // Once the flow asks nothing, running it again does what it was held back from.
    const graph = legacyToGraph(legacyFlowDefinition.parse({
      trigger: { on: 'arrived' }, mode: 'auto', conditions: [{ field: 'name', op: 'contains', value: 'sealed-' }], actions: [{ type: 'label', value: 'Kept safe' }],
    }), slugOf(source)!);
    sql.exec('UPDATE canopy_flows SET graph_json = ? WHERE id = ?', JSON.stringify(graph), asks.id);
    await deps.start(node(source), FLOW_BACKFILL_JOB, asks.id, { ...node(source), flowId: asks.id });
    await settle(source, target);
    expect(await deliveries(source, asks.id)).toMatchObject([{ state: 'done' }, { state: 'done' }]);
    directory.deleteFlow(sql, asks.id);
    directory.deleteFlow(sql, copies.id);
  });

  it('fails a delivery with the reason when its author cannot write there, and keeps nothing half-made', async () => {
    // Bob is in the source space only: his flow cannot copy into a3docs.
    const flow = await saveFlow(source, "Bob's", {
      trigger: { on: 'arrived' }, mode: 'auto',
      conditions: [{ field: 'name', op: 'contains', value: 'bob-only' }],
      actions: [{ type: 'copy', space: 'a3docs', folderId: bancos, alsoIn: [] }],
    }, 'bob');
    await upload(source, inbox, 'bob-only.txt', 'x');
    await settle(source, target);
    const [delivery] = await deliveries(source, flow.id);
    expect(delivery).toMatchObject({ state: 'failed', detail: { error: expect.stringContaining('not a member') } });
    expect(stored(flow.id).failures).toBe(1);
    directory.deleteFlow(sql, flow.id);
  });

  it('copies into an a3doc space and sends the copy on to a3doc, in the categories asked', async () => {
    const fiscal = await folder(target, 'Fiscal');
    await (await scopeOf(target)).invoke('drive/record-source', { provider: 'canopy.a3doc', connectionId: 'c', account: 'ACME', folder: 'F', canUpload: true });
    const flow = await saveFlow(source, 'To a3doc', {
      trigger: { on: 'arrived' }, mode: 'auto',
      conditions: [{ field: 'name', op: 'contains', value: 'Extracto' }],
      actions: [{ type: 'copy', space: 'a3docs', folderId: bancos, alsoIn: [fiscal] }],
    });
    const file = await upload(source, statements, 'Extracto 11.txt', 'Extracto noviembre');
    await settle(source, target);
    const [delivery] = await deliveries(source, flow.id);
    expect(delivery).toMatchObject({ fileId: file.id, state: 'done', detail: { done: { 'action-1': { sent: true } } } });
    directory.deleteFlow(sql, flow.id);
    const sent = await host.admin.queryScope(staff, tenant, target, { sql: "SELECT payload FROM _substrat_outbox WHERE type = 'a3doc.files-requested' ORDER BY id DESC LIMIT 1" });
    expect(JSON.parse(String(sent.rows[0]![0]))).toMatchObject({ directory: 'Bancos', alsoIn: ['Fiscal'], files: [{ name: 'Extracto 11.txt' }] });
  });

  it('copies each new version into the same file when a flow acts on every version', async () => {
    const archive = await folder(elsewhere, 'Archive');
    const flow = await saveFlow(source, 'Every version', {
      trigger: { on: 'arrived' }, mode: 'auto', versions: 'every',
      conditions: [{ field: 'name', op: 'contains', value: 'Ledger' }],
      actions: [{ type: 'copy', space: 'elsewhere', folderId: archive, alsoIn: [] }],
    });
    const first = await upload(source, statements, 'Ledger.txt', 'one');
    await settle(source, elsewhere);
    const second = await upload(source, statements, 'Ledger.txt', 'two');
    await settle(source, elsewhere);
    const copies = await filesIn(elsewhere, archive);
    expect(copies.map((f) => f.name)).toEqual(['Ledger.txt']);
    const details = await (await scopeOf(elsewhere)).invoke<{ origin: { sourceVersionId: string } }>('drive/file-details', { fileId: copies[0]!.id });
    expect(details.origin.sourceVersionId).toBe(second.versionId);
    const done = (await deliveries(source, flow.id)).filter((d) => d.state === 'done').map((d) => d.versionId).sort();
    expect(done).toEqual([first.versionId, second.versionId].sort());
    directory.deleteFlow(sql, flow.id);
  });

  it('runs a scheduled flow over what arrived since it last ran', async () => {
    const flow = await saveFlow(elsewhere, 'Daily', {
      trigger: { on: 'schedule', every: 'day' }, mode: 'auto', actions: [{ type: 'label', value: 'Seen' }],
    });
    const file = await upload(elsewhere, ROOT_FOLDER_ID, 'note.txt', 'hello');
    await settle(elsewhere);
    expect(await deliveries(elsewhere, flow.id)).toMatchObject([{ fileId: file.id, state: 'done' }]);
    expect(directory.lastRun(sql, flow.id, elsewhere)).not.toBeNull();
    // It ran here, not in a space it does not watch.
    expect(directory.lastRun(sql, flow.id, source)).toBeNull();
    directory.deleteFlow(sql, flow.id);
  });
});

describe('branching flows', () => {
  it('sends a document down Yes or No, asking the model only on its own path', async () => {
    const triage = await folder(elsewhere, 'Triage');
    const flow = saveGraph('Triage', {
      versions: 'first',
      nodes: [
        { id: 't', type: 'trigger', on: 'arrived', spaces: ['qonto'] },
        { id: 'is-invoice', type: 'check', condition: { field: 'name', op: 'contains', value: 'Factura' } },
        { id: 'monthly', type: 'check', condition: { field: 'ask', question: 'Is this a monthly invoice?' } },
        { id: 'to-a3doc', type: 'copy', space: 'a3docs', folderId: bancos, alsoIn: [] },
        { id: 'one-off', type: 'label', value: 'One-off' },
        { id: 'to-triage', type: 'copy', space: 'elsewhere', folderId: triage, alsoIn: [] },
      ],
      edges: [
        { from: 't', to: 'is-invoice', branch: 'next' },
        { from: 'is-invoice', to: 'monthly', branch: 'yes' },
        { from: 'is-invoice', to: 'to-triage', branch: 'no' },
        { from: 'monthly', to: 'to-a3doc', branch: 'yes' },
        { from: 'monthly', to: 'one-off', branch: 'no' },
      ],
    });
    run.mockClear();
    answer = 'no';
    const invoice = await upload(source, inbox, 'Factura 12.txt', 'Factura de diciembre');
    const other = await upload(source, inbox, 'Receipt 3.txt', 'Taxi');
    await settle(source, target, elsewhere);
    answer = 'yes';
    const byFile = new Map((await deliveries(source, flow.id)).map((d) => [d.fileId, d]));
    expect(byFile.get(invoice.id)).toMatchObject({ state: 'done', detail: { path: ['t', 'is-invoice', 'monthly', 'one-off'], answers: { monthly: false } } });
    expect(byFile.get(other.id)).toMatchObject({ state: 'done', detail: { path: ['t', 'is-invoice', 'to-triage'] } });
    // The question was asked for the invoice only.
    expect(run.mock.calls.filter(([input]) => (input as { system: string }).system.includes('yes/no'))).toHaveLength(1);
    // Every call the model made was reported to the space it was charged to, once, as made.
    for (const s of [source, target, elsewhere]) {
      const made = lines.filter((line) => line.attribution.scope === s);
      const heard = await reportedIn(s);
      expect(heard).toHaveLength(made.length);
      expect(heard).toEqual(expect.arrayContaining(made));
    }
    expect(lines.length).toBeGreaterThan(0);
    expect((await filesIn(elsewhere, triage)).map((f) => f.name)).toEqual(['Receipt 3.txt']);
    expect((await filesIn(target, bancos)).map((f) => f.name)).not.toContain('Factura 12.txt');
    directory.deleteFlow(sql, flow.id);
  });

  it('acts before a wait at once, and after it only once a person approves', async () => {
    const flow = saveGraph('Label, then ask', {
      versions: 'first',
      nodes: [
        { id: 't', type: 'trigger', on: 'arrived', spaces: ['qonto'] },
        { id: 'is-contract', type: 'check', condition: { field: 'name', op: 'contains', value: 'Contract' } },
        { id: 'mark', type: 'label', value: 'Contract' },
        { id: 'wait', type: 'approval' },
        { id: 'file-it', type: 'copy', space: 'a3docs', folderId: bancos, alsoIn: [] },
      ],
      edges: [
        { from: 't', to: 'is-contract', branch: 'next' },
        { from: 'is-contract', to: 'mark', branch: 'yes' },
        { from: 'mark', to: 'wait', branch: 'next' },
        { from: 'wait', to: 'file-it', branch: 'next' },
      ],
    });
    const file = await upload(source, inbox, 'Contract ACME.txt', 'Contract');
    await settle(source, target);
    const [proposed] = await deliveries(source, flow.id);
    expect(proposed).toMatchObject({ state: 'proposed', detail: { at: 'wait', done: { mark: { label: 'Contract' } } } });
    expect((await (await scopeOf(source)).invoke<{ labels: string[] }>('drive/file-details', { fileId: file.id })).labels).toContain('Contract');
    expect((await filesIn(target, bancos)).map((f) => f.name)).not.toContain('Contract ACME.txt');

    await (await scopeOf(source)).invoke('drive/record-flow-delivery', { flowId: flow.id, fileId: file.id, versionId: file.versionId, state: 'approved', expect: ['proposed'] });
    await deps.start(node(source), FLOW_RUN_JOB, `${flow.id}:${file.id}:${file.versionId}`, { ...node(source), flowId: flow.id, fileId: file.id, versionId: file.versionId, approved: true });
    await settle(source, target);
    const [done] = await deliveries(source, flow.id);
    expect(done).toMatchObject({ state: 'done', detail: { approved: true, done: { mark: { label: 'Contract' }, 'file-it': { space: 'a3docs' } } } });
    expect((await filesIn(target, bancos)).map((f) => f.name)).toContain('Contract ACME.txt');
    directory.deleteFlow(sql, flow.id);
  });

  it('keeps what it had done when a question added later meets an encrypted file', async () => {
    const mark = { id: 'mark', type: 'label', value: 'Kept apart' } as const, start = { id: 't', type: 'trigger', on: 'arrived', spaces: ['qonto' as string] } satisfies FlowGraph['nodes'][number];
    const named = { id: 'named', type: 'check', condition: { field: 'name', op: 'contains', value: 'vault-' } } as const;
    const before = [{ from: 't', to: 'named', branch: 'next' }, { from: 'named', to: 'mark', branch: 'yes' }, { from: 'mark', to: 'wait', branch: 'next' }] satisfies FlowGraph['edges'];
    const flow = saveGraph('Label, wait, then ask', { versions: 'first', nodes: [start, named, mark, { id: 'wait', type: 'approval' }, { id: 'after', type: 'label', value: 'Approved' }],
      edges: [...before, { from: 'wait', to: 'after', branch: 'next' }] });
    const file = await upload(source, inbox, 'vault-1.age', 'age-encryption.org/v1\n-> X25519 abc\nciphertext');
    await settle(source, target);
    const done = { mark: { label: 'Kept apart' } };
    expect(await deliveries(source, flow.id)).toMatchObject([{ state: 'proposed', detail: { done } }]);
    const asking = { ...flow.graph, nodes: [...flow.graph.nodes, { id: 'ask', type: 'check', condition: { field: 'ask', question: 'Is this an invoice?' } }],
      edges: [...before, { from: 'wait', to: 'ask', branch: 'next' }, { from: 'ask', to: 'after', branch: 'yes' }] };
    sql.exec('UPDATE canopy_flows SET graph_json = ? WHERE id = ?', JSON.stringify(asking), flow.id);
    await (await scopeOf(source)).invoke('drive/record-flow-delivery', { flowId: flow.id, fileId: file.id, versionId: file.versionId, state: 'approved', expect: ['proposed'] });
    await deps.start(node(source), FLOW_RUN_JOB, `${flow.id}:${file.id}:${file.versionId}`, { ...node(source), flowId: flow.id, fileId: file.id, versionId: file.versionId, approved: true });
    await settle(source, target);
    expect(await deliveries(source, flow.id)).toMatchObject([{ state: 'skipped', detail: { reason: expect.stringContaining('encrypted'), done } }]);
    directory.deleteFlow(sql, flow.id);
  });

  it('watches several spaces, and keeps what it did in the space of each document', async () => {
    const flow = saveGraph('Everywhere', {
      versions: 'first',
      nodes: [
        { id: 't', type: 'trigger', on: 'arrived', spaces: ['qonto', 'elsewhere'] },
        { id: 'tag', type: 'check', condition: { field: 'name', op: 'contains', value: 'multi-space' } },
        { id: 'seen', type: 'label', value: 'Seen everywhere' },
      ],
      edges: [{ from: 't', to: 'tag', branch: 'next' }, { from: 'tag', to: 'seen', branch: 'yes' }],
    });
    const here = await upload(source, inbox, 'multi-space a.txt', 'a');
    const there = await upload(elsewhere, ROOT_FOLDER_ID, 'multi-space b.txt', 'b');
    await upload(target, bancos, 'multi-space c.txt', 'c');
    await settle(source, elsewhere, target);
    expect((await deliveries(source, flow.id)).map((d) => d.fileId)).toEqual([here.id]);
    expect((await deliveries(elsewhere, flow.id)).map((d) => d.fileId)).toEqual([there.id]);
    expect(await deliveries(target, flow.id)).toEqual([]);
    directory.deleteFlow(sql, flow.id);
  });
});

describe('flows a space kept before flows moved out', () => {
  it('moves them to the install as graphs, under the same id, keeping their history', async () => {
    const id = ulid();
    const old = {
      trigger: { on: 'arrived' }, conditions: [{ field: 'name', op: 'contains', value: 'Legacy' }],
      actions: [{ type: 'label', value: 'Moved' }], mode: 'auto', versions: 'first',
    };
    const before = await upload(source, inbox, 'Legacy 1.txt', 'one');
    await settle(source);
    const scopeDb = new DatabaseSync(join(dir, `${tenant}__${source}.sqlite`));
    scopeDb.prepare(`INSERT INTO drive_flows (id, name, enabled, definition_json, author, author_sub, created_at, updated_at, last_run_at, failures, paused_reason)
      VALUES (?, 'Old one', 1, ?, ?, 'ada', '2026-11-14T00:00:00Z', '2026-11-14T00:00:00Z', NULL, 2, NULL)`).run(id, JSON.stringify(old), ada[source]!);
    scopeDb.prepare(`INSERT INTO drive_flow_deliveries (flow_id, file_id, version_id, state, detail_json, attempts, created_at, updated_at)
      VALUES (?, ?, ?, 'done', '{}', 1, '2026-11-14T00:00:00Z', '2026-11-14T00:00:00Z')`).run(id, before.id, before.versionId);
    scopeDb.close();

    const after = await upload(source, inbox, 'Legacy 2.txt', 'two');
    await settle(source);
    const moved = directory.getFlow(sql, id)!;
    expect(moved.flow).toMatchObject({ name: 'Old one', enabled: true, authorSub: 'ada', failures: 0 });
    expect(moved.scopes).toEqual({ watch: [source], write: [] });
    expect(moved.flow.graph.nodes[0]).toMatchObject({ type: 'trigger', spaces: ['qonto'] });
    expect((await (await scopeOf(source)).invoke<{ flows: unknown[] }>('drive/legacy-flows')).flows).toEqual([]);
    const states = new Map((await deliveries(source, id)).map((d) => [d.fileId, d.state]));
    expect(states.get(before.id)).toBe('done');
    expect(states.get(after.id)).toBe('done');
    directory.deleteFlow(sql, id);
  });
});

describe('filing by the folders a document came from', () => {
  it('copies into {year}/{month} below the chosen folder, making the folders once', async () => {
    const invoices = await folder(source, 'Client invoices');
    const y2026 = await folder(source, '2026', invoices);
    const sep = await folder(source, '09', y2026), oct = await folder(source, '10', y2026);
    const flow = saveGraph('By month', {
      versions: 'first',
      nodes: [
        { id: 't', type: 'trigger', on: 'arrived', spaces: ['qonto'] },
        { id: 'month', type: 'check', condition: { field: 'folder', op: 'matches', path: 'Client invoices/{year}/{month}' } },
        { id: 'file-it', type: 'copy', space: 'a3docs', folderId: bancos, alsoIn: [], subfolder: '{year}/{month}' },
      ],
      edges: [
        { from: 't', to: 'month', branch: 'next' },
        { from: 'month', to: 'file-it', branch: 'yes' },
      ],
    });
    const a = await upload(source, sep, '2026-09-03 Acme 1.txt', 'one');
    const b = await upload(source, sep, '2026-09-20 Acme 2.txt', 'two');
    const c = await upload(source, oct, '2026-10-01 Acme 3.txt', 'three');
    const loose = await upload(source, y2026, '2026 Acme 4.txt', 'not in a month');
    await settle(source, target);

    const t = await scopeOf(target);
    const at = async (path: string) => (await t.invoke<{ id: string } | null>('drive/folder-by-path', { path }))?.id;
    expect((await filesIn(target, (await at('Bancos/2026/09'))!)).map((f) => f.name).sort()).toEqual(['2026-09-03 Acme 1.txt', '2026-09-20 Acme 2.txt']);
    expect((await filesIn(target, (await at('Bancos/2026/10'))!)).map((f) => f.name)).toEqual(['2026-10-01 Acme 3.txt']);
    const byFile = new Map((await deliveries(source, flow.id)).map((d) => [d.fileId, d]));
    expect(byFile.get(a.id)).toMatchObject({ state: 'done', detail: { done: { 'file-it': { folder: 'Bancos/2026/09' } } } });
    expect(byFile.get(b.id)?.state).toBe('done');
    expect(byFile.get(c.id)).toMatchObject({ state: 'done', detail: { done: { 'file-it': { folder: 'Bancos/2026/10' } } } });
    // A level short: the pattern doesn't fit, so nothing reaches the copy.
    expect(byFile.get(loose.id)).toBeUndefined();
    directory.deleteFlow(sql, flow.id);
  });
});

describe('a document in a folder only owners see', () => {
  // Carla may write here, but is not an owner and has no "Can see".
  it('is never copied for an author who may not see it, whenever they lost sight of it', async () => {
    const secret = await folder(source, 'Payroll');
    const open = await folder(source, 'Copies');
    const restrict = (on: number) => (host as unknown as { scopeDbFor(t: string, s: string): DatabaseSync }).scopeDbFor(tenant, source)
      .prepare('UPDATE drive_folders SET restricted = ? WHERE id = ?').run(on, secret);
    const editor = principalId.parse(ulid());
    await host.admin.assignRole(staff, { principalId: editor, roleKey: 'editor', node: { tenantId: tenant, scopeId: source } });
    const principalIn = deps.principalIn, open_ = deps.bytesAs;
    deps.principalIn = async (n, sub) => (sub === 'carla' ? editor : principalIn(n, sub));
    const opened = vi.fn();
    deps.bytesAs = async (n, p) => {
      const bytes = await open_(n, p);
      return { ...bytes, open: (ref) => { opened(); return bytes.open(ref); } };
    };
    const definition = { trigger: { on: 'arrived' }, mode: 'auto', conditions: [{ field: 'folder', op: 'under', path: 'Payroll' }],
      actions: [{ type: 'copy', space: 'qonto', folderId: open, alsoIn: [] }] };
    const flow = saveFlow(source, 'Carla copies', definition, 'carla');
    try {
      restrict(1);
      await upload(source, secret, 'salaries-hidden.txt', 'salaries');
      await settle(source);
      expect(await filesIn(source, open)).toEqual([]);
      expect(await deliveries(source, flow.id)).toEqual([]);

      // Sight is lost after the run loaded the document: between that and the copy.
      restrict(0);
      const scopeAs = deps.scopeAs;
      deps.scopeAs = async (n, p) => {
        const scope = await scopeAs(n, p);
        return { ...scope, invoke: async (op: string, input?: Record<string, unknown>) => {
          const got = await scope.invoke(op as never, input as never);
          if (op === 'drive/file-facts' && p === editor) restrict(1);
          return got;
        } } as typeof scope;
      };
      const late = await upload(source, secret, 'late-hidden.txt', 'salaries');
      await settle(source);
      deps.scopeAs = scopeAs;
      expect(await filesIn(source, open)).toEqual([]);
      expect(opened).not.toHaveBeenCalled();
      expect(await deliveries(source, flow.id)).toMatchObject([{ fileId: late.id, state: 'failed' }]);
      directory.deleteFlow(sql, flow.id);

      // An owner's flow copies it: the flow runs as whoever saved it.
      const owners = saveFlow(source, 'Ada copies', definition);
      await upload(source, secret, 'for-ada.txt', 'salaries');
      await settle(source);
      expect((await filesIn(source, open)).map((f) => f.name)).toEqual(['for-ada.txt']);
      directory.deleteFlow(sql, owners.id);
    } finally {
      deps.principalIn = principalIn;
      deps.bytesAs = open_;
    }
  });
});

describe('a folder chosen by id', () => {
  const inFolder = (folderId: string, on: 'yes' | 'no' = 'yes'): FlowGraph => ({
    versions: 'first',
    nodes: [
      { id: 't', type: 'trigger', on: 'arrived', spaces: ['qonto', 'elsewhere'] },
      { id: 'in', type: 'check', condition: { field: 'in-folder', space: 'qonto', folderId, below: true } },
      { id: 'mark', type: 'label', value: 'seen' },
    ],
    edges: [{ from: 't', to: 'in', branch: 'next' }, { from: 'in', to: 'mark', branch: on }],
  });
  const labelled = async (flowId: string, s = source) => (await deliveries(s, flowId)).filter((d) => d.state === 'done').map((d) => d.fileName).sort();

  it('keeps acting when the folder is renamed, moved, or below one that is renamed, where a path stops', async () => {
    const stub = await scopeOf(source);
    const top = await folder(source, 'Papers'), papers = await folder(source, 'Bank papers', top), year = await folder(source, '2027', papers), away = await folder(source, 'Away');
    const byId = saveGraph('By id', inFolder(papers));
    const byPath = saveFlow(source, 'By path', { trigger: { on: 'arrived' }, mode: 'auto', conditions: [{ field: 'folder', op: 'under', path: 'Papers/Bank papers' }], actions: [{ type: 'label', value: 'path' }] });

    await upload(source, year, 'one.txt', '1');
    await settle(source);
    expect([await labelled(byId.id), await labelled(byPath.id)]).toEqual([['one.txt'], ['one.txt']]);

    await stub.invoke('drive/rename-folder', { folderId: papers, name: 'Statements from the bank' });
    await upload(source, papers, 'two.txt', '2');
    await settle(source);
    await stub.invoke('drive/move-folder', { folderId: papers, parentId: away });
    await upload(source, year, 'three.txt', '3');
    await settle(source);
    await stub.invoke('drive/rename-folder', { folderId: away, name: 'Far away' });
    await upload(source, year, 'four.txt', '4');
    // Beside it, and in another space the flow watches too: neither is in it.
    await upload(source, top, 'beside.txt', '5');
    await upload(elsewhere, await folder(elsewhere, 'Bank papers'), 'elsewhere.txt', '6');
    await settle(source, elsewhere);
    expect(await labelled(byId.id)).toEqual(['four.txt', 'one.txt', 'three.txt', 'two.txt']);
    expect(await deliveries(elsewhere, byId.id)).toEqual([]);
    // The path is text, as it always was: it stopped at the first rename.
    expect(await labelled(byPath.id)).toEqual(['one.txt']);
    directory.deleteFlow(sql, byId.id); directory.deleteFlow(sql, byPath.id);
  });

  it('checks where the document is when the flow runs, not when it arrived', async () => {
    const chosen = await folder(source, 'Chosen'), before = await folder(source, 'Before');
    const flow = saveGraph('Where it is', inFolder(chosen));
    const file = await upload(source, before, 'moved in.txt', '1'), out = await upload(source, chosen, 'moved out.txt', '2');
    const stub = await scopeOf(source);
    await stub.invoke('drive/move-file', { fileId: file.id, folderId: chosen });
    await stub.invoke('drive/move-file', { fileId: out.id, folderId: before });
    await settle(source);
    expect(await labelled(flow.id)).toEqual(['moved in.txt']);
    directory.deleteFlow(sql, flow.id);
  });

  it('matches nothing when no such folder is there', async () => {
    const flow = saveGraph('Gone', inFolder(ulid()));
    await upload(source, inbox, 'anything.txt', '1');
    await settle(source);
    expect(await deliveries(source, flow.id)).toEqual([]);
    directory.deleteFlow(sql, flow.id);
  });
});

describe('parseAnswer', () => {
  it('reads yes or no, and nothing else', () => {
    expect(parseAnswer('{"answer": "YES"}')).toBe(true);
    expect(parseAnswer('no, it is not')).toBe(false);
    expect(parseAnswer('maybe')).toBeNull();
  });
});
