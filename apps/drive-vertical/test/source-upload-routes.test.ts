/**
 * The worker's side of uploads from the browser (`source-upload-routes.ts`), against a fake platform:
 * what reaches the browser for each refusal, the switch being off, and the poll after a completion.
 */
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { SOURCE_UPLOAD_RELAY_PREFIX, scopeId, substratError, tenantId } from '@substrat-run/contracts';
import { mountSourceUploadRoutes, SOURCE_UPLOAD_OPERATIONS, switchAwareFetch } from '../src/source-upload-routes.js';

const T = tenantId.parse('01J00000000000000000000001'), S = scopeId.parse('01J00000000000000000000002');
const PROOF = { proof: 'sbsu_x', sessionId: 'session-1', step: 'start', provider: 'canopy.s3', connectionId: 'c1', entity: { entityType: 'folder', entityId: 'f1' }, expiresAt: '2026-12-26T10:01:00Z' };
const TARGET = { directory: 'Films', name: 'film.mp4', size: 10, contentType: 'video/mp4', conflict: 'fail' };

type Answer = { status: number; body?: unknown };

function world(options: { platform?: (path: string, body: unknown) => Answer; controlPlane?: boolean; refuse?: unknown } = {}) {
  const invoked: { operation: string; input: unknown }[] = [];
  const asked: { path: string; body: unknown }[] = [];
  const deferred: Promise<unknown>[] = [];
  const platform = options.platform ?? ((path) => (path.endsWith('/start') ? { status: 200, body: { sessionId: 'session-1', plan: { kind: 'single' }, expiresAt: '2026-12-26T11:00:00Z' } }
    : path.endsWith('/complete') ? { status: 200, body: { itemId: 'Films/film.mp4' } } : { status: 200, body: { bindings: [] } }));
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    asked.push({ path: url.pathname, body });
    const answer = platform(url.pathname, body);
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const app = new Hono();
  mountSourceUploadRoutes(app, {
    person: async () => ({
      tenantId: T, scopeId: S, sessionId: 'browser',
      invoke: async <O,>(operation: string, input: unknown) => {
        invoked.push({ operation, input });
        if (options.refuse) throw options.refuse;
        if (operation === 'drive/get-source') return { source: { provider: 'canopy.s3' } } as O;
        const step = operation.replace('drive/source-upload-', '');
        return { ...PROOF, step, ...(step === 'start' ? { target: TARGET } : {}) } as O;
      },
    }),
    controlPlaneUrl: () => (options.controlPlane === false ? undefined : 'https://platform.test'),
    defer: async (_c, work) => { deferred.push(work); },
    fetchImpl,
  });
  const post = (step: string, body: unknown, headers: Record<string, string> = {}) => app.request(`/api/files/upload/${step}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...headers }, body: JSON.stringify(body),
  });
  return { post, invoked, asked, deferred };
}

describe('the five steps', () => {
  it('runs the drive\'s operation for each step as the person, and hands its proof to the platform, never to the browser', async () => {
    const w = world();
    const res = await w.post('start', { folderId: 'f1', name: 'film.mp4', size: 10, contentType: 'video/mp4' });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body).toEqual({ sessionId: 'session-1', plan: { kind: 'single' }, expiresAt: '2026-12-26T11:00:00Z' });
    expect(JSON.stringify(body)).not.toContain('sbsu_');
    expect(w.invoked[0]).toEqual({ operation: SOURCE_UPLOAD_OPERATIONS.start, input: { folderId: 'f1', name: 'film.mp4', size: 10, contentType: 'video/mp4' } });
    expect(w.asked[0]).toMatchObject({ path: `${SOURCE_UPLOAD_RELAY_PREFIX}start`, body: { proof: 'sbsu_x', target: TARGET, tenantId: T, scopeId: S } });
    for (const step of ['parts', 'status', 'abort'] as const) {
      await w.post(step, { sessionId: 'session-1', ...(step === 'parts' ? { parts: [{ number: 1 }] } : {}) });
      expect(w.invoked.at(-1)).toEqual({ operation: SOURCE_UPLOAD_OPERATIONS[step], input: { sessionId: 'session-1' } });
    }
  });

  it('refuses a token, another site, and nothing is minted for either', async () => {
    const w = world();
    expect((await w.post('start', {}, { authorization: 'Bearer agent' })).status).toBe(403);
    expect((await w.post('start', {}, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect(w.invoked).toEqual([]);
  });
});

describe('what the browser is told', () => {
  it('a name taken in the folder, in the drive\'s own words and reason', async () => {
    const w = world({ refuse: substratError('conflict', "This folder already has a file named 'film.mp4'.", { reason: 'source_item_exists' }) });
    const res = await w.post('start', { folderId: 'f1', name: 'film.mp4', size: 10 });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'conflict', reason: 'source_item_exists' });
  });

  it('the platform\'s refusals by their code and reason alone: a folder connected to read, a size over the cap, a cap on starts', async () => {
    for (const [status, problem] of [
      [403, { code: 'forbidden', reason: 'source_write_refused', detail: 'binding is read' }],
      [400, { code: 'validation_failed', reason: 'source_upload_too_large' }],
      [409, { code: 'conflict', reason: 'source_item_exists' }],
    ] as const) {
      const w = world({ platform: () => ({ status, body: { type: 'about:blank', title: 'refused', status, ...problem } }) });
      const res = await w.post('start', { folderId: 'f1', name: 'film.mp4', size: 10 });
      expect(res.status).toBe(status);
      const body = await res.json() as Record<string, unknown>;
      expect(body).toMatchObject({ code: problem.code, reason: problem.reason });
      // Never the platform's own text.
      expect(JSON.stringify(body)).not.toContain('binding is read');
    }
  });

  it('a platform whose switch is off answers a bare 404: the browser is told not_found, and uploads the ordinary way', async () => {
    const w = world({ platform: () => ({ status: 404 }) });
    const res = await w.post('start', { folderId: 'f1', name: 'film.mp4', size: 10 });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'not_found' });
  });

  it('a 404 that names its own code keeps it, and any other route is left alone', async () => {
    const base = (async () => new Response(JSON.stringify({ code: 'conflict' }), { status: 404 })) as typeof fetch;
    const fetch = switchAwareFetch(base);
    expect(await (await fetch(`https://platform.test${SOURCE_UPLOAD_RELAY_PREFIX}start`)).json()).toEqual({ code: 'conflict' });
    const bare = switchAwareFetch((async () => new Response('', { status: 404 })) as typeof fetch);
    expect((await bare('https://platform.test/internal/connections/sync')).status).toBe(404);
    expect(await (await bare('https://platform.test/internal/connections/sync')).text()).toBe('');
  });

  it('with no platform at all (a local worker), the same not_found', async () => {
    const w = world({ controlPlane: false });
    const res = await w.post('start', { folderId: 'f1', name: 'film.mp4', size: 10 });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'not_found' });
  });
});

describe('after a completion', () => {
  it('polls the space\'s own source at once, so the folder check the completion asked for runs now', async () => {
    const w = world();
    const res = await w.post('complete', { sessionId: 'session-1' });
    expect(await res.json()).toEqual({ itemId: 'Films/film.mp4' });
    expect(w.deferred).toHaveLength(1);
    await Promise.all(w.deferred);
    expect(w.asked.map((a) => a.path)).toEqual([`${SOURCE_UPLOAD_RELAY_PREFIX}complete`, '/internal/connections/sync']);
    expect(w.asked[1]!.body).toMatchObject({ provider: 'canopy.s3', tenantId: T, scopeId: S });
  });

  it('polls nothing when the completion was refused: the parts are not all there yet', async () => {
    const w = world({ platform: () => ({ status: 409, body: { code: 'conflict', reason: 'source_upload_incomplete' } }) });
    const res = await w.post('complete', { sessionId: 'session-1' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'source_upload_incomplete' });
    expect(w.deferred).toEqual([]);
  });
});
