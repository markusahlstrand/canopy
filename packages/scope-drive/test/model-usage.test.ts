/**
 * Model usage reaches the platform ledger (`model-usage` intents).
 *
 * The lines are the real thing: made by the platform's model host over a fake Workers AI binding,
 * one text call and one speech-to-text call, and handed to the scope unchanged.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { MODEL_USAGE_KIND, platformActorId, principalId, scopeId, tenantId, type ModelUsageLine } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { createModelHost } from '@substrat-run/vertical-host/model';
import { driveManifest, driveModule } from '../src/index.js';
import { ROLES } from '../src/provision.js';
import { MODEL_USAGE_PENDING_MAX } from '../src/model-usage.js';

let dir: string;
let host: SqliteScopeHost;
const staff = platformActorId.parse(ulid());
const tenant = tenantId.parse(ulid());
const scope = scopeId.parse(ulid());
const otherScope = scopeId.parse(ulid());
const ada = principalId.parse(ulid());
const viewer = principalId.parse(ulid());
const as = (who: typeof ada) => host.getScope(who, tenant, scope);

/** The Workers AI binding, as far as the model host touches it: one canned answer per call. */
const binding = {
  run: async (_model: string, inputs: Record<string, unknown>) =>
    'audio' in inputs
      ? { text: 'hello from the recording', word_count: 4, words: [{ word: 'hello', start: 0, end: 1 }] }
      : { response: 'a short answer', usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } },
};
/** Each reading of the clock is a second later, so two calls are two lines (identical lines are one call retried). */
let tick = 0;
const models = createModelHost({ env: {}, aiBinding: binding, now: () => new Date(Date.UTC(2026, 0, 1) + ++tick * 1_000) });
const attribution = { tenant, scope, vertical: driveManifest.id, version: driveManifest.version, operation: 'drive/test' };

const textLine = async (): Promise<ModelUsageLine> =>
  (await models.run({ spec: 'cloudflare:@cf/meta/llama-3.1-8b-instruct', attribution, prompt: `hello ${ulid()}` })).line;
const speechLine = async (): Promise<ModelUsageLine> =>
  (await models.transcribe({ spec: 'cloudflare:@cf/openai/whisper', attribution, audio: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) })).line;

/** What the platform's drain would read: this scope's pending `model-usage` intents. */
const usage = async () => (await host.listPlatformRequestHistory(tenant, scope, { kind: MODEL_USAGE_KIND, status: 'pending', limit: 100 }))
  .map((request) => ({ id: request.id, payload: (request as { payload: unknown }).payload }));
const send = async (line: ModelUsageLine, who = ada) => (await as(who)).invoke<{ recorded: boolean }>('drive/record-model-usage', { line });

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'canopy-model-usage-'));
  host = new SqliteScopeHost({ dir });
  host.registerModule(driveModule);
  await host.admin.createTenant(staff, { id: tenant, slug: 'usage', name: 'Usage' });
  await host.admin.grantEntitlement(staff, tenant, driveManifest.entitlementKey as string);
  for (const id of [scope, otherScope]) await host.provisionScope(staff, { tenantId: tenant, scopeId: id, vertical: 'drive' });
  await host.admin.activateScope(staff, tenant, scope);
  for (const role of ROLES) await host.admin.defineRole(staff, tenant, role);
  await host.admin.assignRole(staff, { principalId: ada, roleKey: 'owner', node: { tenantId: tenant, scopeId: scope } });
  await host.admin.assignRole(staff, { principalId: viewer, roleKey: 'viewer', node: { tenantId: tenant, scopeId: scope } });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('model usage', () => {
  it('raises one model-usage intent for a text call, carrying the line unchanged', async () => {
    const before = (await usage()).length;
    const line = await textLine();
    expect(await send(line)).toEqual({ recorded: true });
    const now = await usage();
    expect(now).toHaveLength(before + 1);
    // Newest first; the intent for this call is the only new one.
    expect(now[0]!.payload).toEqual(line);
  });

  it('raises one model-usage intent for a speech-to-text call, carrying the line unchanged', async () => {
    const before = (await usage()).length;
    const line = await speechLine();
    expect(line.unit).toBe('audio-byte');
    expect(await send(line)).toEqual({ recorded: true });
    const now = await usage();
    expect(now).toHaveLength(before + 1);
    // Newest first; the intent for this call is the only new one.
    expect(now[0]!.payload).toEqual(line);
  });

  it('does not report the same call twice when the report is retried', async () => {
    const line = await textLine();
    const before = (await usage()).length;
    expect(await send(line)).toEqual({ recorded: true });
    expect(await send(line)).toEqual({ recorded: false });
    expect(await send(line, viewer)).toEqual({ recorded: false });
    expect(await usage()).toHaveLength(before + 1);
  });

  it('lets a viewer report a call made on their behalf, and refuses someone with no part in the space', async () => {
    expect(await send(await textLine(), viewer)).toEqual({ recorded: true });
    await expect(send(await textLine(), principalId.parse(ulid()))).rejects.toThrow();
  });

  it('refuses a line that names another space, and a line that is not one', async () => {
    const line = await textLine();
    await expect(send({ ...line, attribution: { ...line.attribution, scope: otherScope } })).rejects.toThrow(/another tenant or space/);
    await expect(send({ ...line, inputTokens: -1 })).rejects.toThrow();
    await expect(send({ ...line, reported: false })).rejects.toThrow();
  });

  it('stays under the pending cap in a burst, and raises the rest once the platform has drained', async () => {
    const lines: ModelUsageLine[] = [];
    for (let i = 0; i < MODEL_USAGE_PENDING_MAX + 10; i++) lines.push(await textLine());
    for (const line of lines) await send(line);
    // Never more than the room, and nothing refused: the call that paid for a line is never failed by the cap.
    expect((await usage()).length).toBeLessThanOrEqual(MODEL_USAGE_PENDING_MAX);
    // The platform drains: its journal marks them done.
    for (const request of await usage()) await host.settlePlatformRequest(tenant, scope, request.id as never, { status: 'done' });
    // The next report raises what waited, oldest first.
    await send(await textLine());
    expect((await usage()).length).toBeGreaterThan(0);
    for (let i = 0; i < 3; i++) await send(await textLine());
    const raised = new Set((await usage()).map((request) => JSON.stringify(request.payload)));
    expect(raised.size).toBe((await usage()).length);
  });

  it('raises the end of a burst with no further model call, once the platform has drained', async () => {
    const owner = await as(ada);
    for (const request of await usage()) await host.settlePlatformRequest(tenant, scope, request.id as never, { status: 'done' });
    const lines: ModelUsageLine[] = [];
    for (let i = 0; i < MODEL_USAGE_PENDING_MAX + 6; i++) lines.push(await textLine());
    for (const line of lines) await send(line);
    expect((await usage()).length).toBe(MODEL_USAGE_PENDING_MAX);
    // Nothing to raise while the platform has not drained.
    expect(await owner.invoke('drive/release-model-usage', {})).toEqual({ raised: 0, waiting: 6 });
    for (const request of await usage()) await host.settlePlatformRequest(tenant, scope, request.id as never, { status: 'done' });
    // The space is quiet: the sweeper's call alone raises the rest.
    expect(await owner.invoke('drive/release-model-usage', {})).toEqual({ raised: 6, waiting: 0 });
    expect((await usage()).map((request) => request.payload)).toEqual(expect.arrayContaining(lines.slice(-6)));
    expect(await owner.invoke('drive/release-model-usage', {})).toEqual({ raised: 0, waiting: 0 });
  });

  it('is for owners only: a viewer cannot release', async () => {
    await expect((await as(viewer)).invoke('drive/release-model-usage', {})).rejects.toThrow();
  });
});
