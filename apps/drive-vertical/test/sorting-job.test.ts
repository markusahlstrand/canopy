/** Sorting a space and finding missing categories, as real kernel jobs behind their routes. Only the models are fake. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { defaultAttachmentExtractors } from '@substrat-run/attachment-extractors';
import { moduleId, platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { createModelHost, type ModelHost } from '@substrat-run/vertical-host/model';
import { scriptedDecisionBinding } from '@substrat-run/vertical-host/model/testing';
import { ROOT_FOLDER_ID, driveManifest, driveModule } from '@canopy/scope-drive';
import { ROLES } from '@canopy/scope-drive/provision';
import { NONE, SORT_INSTANCE, SORT_JOB, sortJob, SUGGEST_JOB, suggestJob, type SortDeps, type SpacePayload } from '../src/sorting';
import { mountSorting, type CategorySuggestions } from '../src/sorting-routes';
import type { SpaceCategory } from '../src/space-settings';
import { modelLine } from './model-line';

let dir: string;
let host: SqliteScopeHost;
const staff = platformActorId.parse(ulid()), tenant = tenantId.parse(ulid()), scope = scopeId.parse(ulid()), ada = principalId.parse(ulid());
const DRIVE = moduleId.parse(driveManifest.id);
const attribution = { tenant, scope, vertical: driveManifest.id, version: driveManifest.version, operation: 'drive/sort-documents' };
let categories: SpaceCategory[] = [];
let refused: string[] = [];
let on = true;
let onAsk: (text: string) => void = () => {};
/** Clef stands in: a document is what it says it is, and one that says "maybe" is a coin toss. */
const clef = scriptedDecisionBinding(({ state }) => {
  const { text } = state as { text: string };
  onAsk(text);
  const offered = categories.map((c) => c.id);
  const is = offered.find((id) => text.includes(id)) ?? NONE;
  if (!text.includes('maybe')) return { category: { option: is } };
  const rest = [...offered, NONE].filter((o) => o !== is);
  return { category: { option: is, probabilities: Object.fromEntries([[is, 0.45], ...rest.map((o) => [o, 0.55 / rest.length])]) } };
});
let reply = '{"categories":[]}';
const write = vi.fn(async (_: { prompt: string }) => ({ text: reply, line: await modelLine(attribution) }));

const ofAda = () => host.getScope(ada, tenant, scope);
async function store(name: string, text: string, label?: string) {
  const stub = await ofAda();
  const { id } = await stub.invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name });
  const attachment = await (await host.attachments(ada, tenant, scope)).upload({
    entity: { entityType: 'file', entityId: id }, filename: name, contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode(text),
  });
  await stub.invoke('drive/record-version', { fileId: id, location: { source: 'blob', blobRef: attachment.id } });
  if (label) await stub.invoke('drive/update-file-details', { fileId: id, description: '', labels: [label], expectedRevision: 0 });
  return id;
}
const categoryOf = async (fileId: string) => (await (await ofAda()).invoke<{ category: { id: string | null; source: string } | null }>('drive/file-details', { fileId })).category;
const start = async (job: string, instance: string) => {
  await host.startJobRun(tenant, scope, { moduleId: DRIVE, job, instance, payload: { tenantId: tenant, scopeId: scope, principal: ada } satisfies SpacePayload });
};
const app = new Hono();
mountSorting(app, async () => ({
  scope: await ofAda() as never,
  unavailable: async () => (on ? null : 'Turn on Summaries first'),
  categories: async () => categories,
  refused: async () => refused,
  sort: () => start(SORT_JOB, SORT_INSTANCE),
  sorting: async () => (await host.jobRuns(tenant, scope, { moduleId: DRIVE, job: SORT_JOB, status: 'running' })).length > 0,
  suggested: async (key) => (await host.jobRuns(tenant, scope, { moduleId: DRIVE, job: SUGGEST_JOB, instance: key, limit: 1 }))[0],
  suggest: (key) => start(SUGGEST_JOB, key),
  now: () => Date.now(),
}));
const post = (path: string) => app.request('/api/' + path, { method: 'POST' });
const suggestions = async () => (await post('category-suggestions')).json() as Promise<CategorySuggestions>;
const drive = async () => { for (let i = 0; i < 4; i++) await host.runDueJobs(tenant, scope); };

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'canopy-sorting-'));
  host = new SqliteScopeHost({ dir, attachmentExtractors: defaultAttachmentExtractors() });
  host.registerModule(driveModule);
  const deps: Omit<SortDeps, 'model'> = {
    scopeFor: () => ofAda(), enabled: async () => on, categories: async () => categories,
  };
  host.registerJob(DRIVE, SORT_JOB, sortJob({ ...deps, model: () => ({ host: createModelHost({ env: {}, aiBinding: clef }), spec: 'cloudflare:@cf/cloudflare/clef-2', attribution }) }));
  host.registerJob(DRIVE, SUGGEST_JOB, suggestJob({ ...deps, refused: async () => refused, model: () => ({ host: { run: write } as unknown as ModelHost, spec: 'cloudflare:@cf/test', attribution }) }));
  await host.admin.createTenant(staff, { id: tenant, slug: 'sorting', name: 'Sorting' });
  await host.admin.grantEntitlement(staff, tenant, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: tenant, scopeId: scope, vertical: 'drive' });
  await host.provisionBlobStore(staff, { tenantId: tenant, vertical: 'drive', binding: 'BLOBS' });
  await host.admin.activateScope(staff, tenant, scope);
  for (const role of ROLES) await host.admin.defineRole(staff, tenant, role);
  await host.admin.assignRole(staff, { principalId: ada, roleKey: 'owner', node: { tenantId: tenant, scopeId: scope } });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => { write.mockClear(); onAsk = () => {}; });

const ids: Record<string, string> = {};
describe('sorting a space', () => {
  it('puts each document where it fits, and leaves the unsure, the odd and a person’s own choice', async () => {
    categories = [{ id: 'invoice', name: 'Invoice' }, { id: 'letter', name: 'Letter', hint: 'To somebody' }];
    ids.bill = await store('Bill.txt', 'an invoice for water');
    ids.unsure = await store('Unsure.txt', 'maybe an invoice');
    ids.odd = await store('Plan.txt', 'a drawing of the ground floor');
    ids.mine = await store('Mine.txt', 'an invoice, which I keep with the letters');
    ids.locked = await store('Diary.txt.locked', 'an invoice in cipher');
    // More than one page of them.
    for (let i = 0; i < 25; i++) ids['l' + i] = await store(`Letter ${i}.txt`, 'a letter');
    await (await ofAda()).invoke('drive/set-file-category', { fileId: ids.mine, category: 'letter', source: 'person' });
    await drive();
    expect((await post('sort')).status).toBe(202);
    await drive();
    expect(await categoryOf(ids.bill!)).toMatchObject({ id: 'invoice', source: 'ai', confidence: 1 });
    expect((await categoryOf(ids.unsure!))?.id).toBeNull();
    expect((await categoryOf(ids.odd!))?.id).toBeNull();
    expect(await categoryOf(ids.mine!)).toMatchObject({ id: 'letter', source: 'person' });
    expect((await categoryOf(ids.l24!))?.id).toBe('letter');
    // Neither the locked one nor the person's own was shown to the model.
    expect(clef.calls).toHaveLength(28);
    expect(await host.jobRuns(tenant, scope, { moduleId: DRIVE, job: SORT_JOB })).toMatchObject([{ status: 'done', counters: { sorted: 28, left: 2 }, cursor: { outcome: 'sorted' } }]);
    const first = clef.calls[0] as unknown as { input: { questions: { category: { criteria: Record<string, string> } } } };
    expect(first.input.questions.category.criteria).toMatchObject({ invoice: 'Invoice', letter: 'Letter: To somebody', [NONE]: expect.any(String) });
  }, 30_000);

  it('starts over when the categories change while it runs', async () => {
    let seen = 0;
    onAsk = () => { if (++seen === 22) categories = [...categories, { id: 'drawing', name: 'Drawing' }]; };
    await post('sort');
    await drive();
    expect((await categoryOf(ids.odd!))?.id).toBe('drawing');
  }, 30_000);

  it('asks for a category to sort into, and for reading to be on', async () => {
    const kept = categories;
    categories = [];
    expect((await post('sort')).status).toBe(409);
    categories = kept;
    on = false;
    expect(await (await post('sort')).text()).toContain('Turn on Summaries');
    on = true;
  });
});

describe('the categories that are missing', () => {
  it('are asked for once, name the documents, and stay away once refused', async () => {
    expect(await suggestions()).toEqual({ suggestions: [], looking: false });
    for (let i = 1; i <= 3; i++) await store(`Pump manual ${i}.txt`, 'how to run a pump', i % 2 ? 'Manual' : 'Installation manual');
    await store('Poem.txt', 'roses', 'Poem');
    await drive();
    reply = '{"categories":[{"name":"Manuals","hint":"How to use or install something.","documents":[1,2,3]},{"name":"Letters","hint":"x","documents":[1,2,3]},{"name":"Poem","hint":"x","documents":[4]}]}';
    expect(await suggestions()).toEqual({ suggestions: [], looking: true });
    await drive();
    const found = { suggestions: [{ name: 'Manuals', hint: 'How to use or install something.', count: 3, examples: ['Pump manual 1.txt', 'Pump manual 2.txt', 'Pump manual 3.txt'] }], looking: false };
    expect(await suggestions()).toEqual(found);
    expect(await suggestions()).toEqual(found);
    expect(write).toHaveBeenCalledOnce();
    // Tags and names, and what they have already. Never the text.
    const { prompt } = write.mock.calls[0]![0];
    expect(prompt).toContain('2. Installation manual | Pump manual 2.txt');
    expect(prompt).toContain('- Letter (To somebody)');
    expect(prompt).not.toContain('how to run');

    refused = ['Manual'];
    expect(await suggestions()).toEqual({ suggestions: [], looking: false });
    expect(write).toHaveBeenCalledOnce();
  });
  it('are not looked for where reading is off', async () => {
    on = false;
    refused = [];
    expect(await suggestions()).toEqual({ suggestions: [], looking: false });
    on = true;
  });
});
