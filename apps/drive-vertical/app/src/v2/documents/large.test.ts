import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { sourceUploadFingerprint } from '@substrat-run/app-client/source-upload';

const signedIn = vi.hoisted(() => ({ principal: 'person-b' as string | null }));
vi.mock('../../api', () => ({ whoami: async () => ({ principal: signedIn.principal }) }));
const { largeFailure, sendLarge } = await import('./large');

const KEY = 'canopy:large-uploads';
const to = { space: 'films', folderId: 'f1' };
const file = new File(['bytes'], 'Film.mp4', { lastModified: 1 });
let store: Map<string, string>;
let asked: { step: string; body: Record<string, unknown> }[];
/** What the upload route answers each step, in turn. */
let answers: Record<string, Response[]>;

const problem = (status: number, body: object) => new Response(JSON.stringify({ status, ...body }), { status, headers: { 'content-type': 'application/problem+json' } });
const keptOne = (person: string, sessionId: string, at: number, over: object = {}) => ({
  sessionId, file: sourceUploadFingerprint(file), plan: { kind: 'single' }, ...to, person, at, ...over,
});

beforeEach(() => {
  store = new Map();
  asked = [];
  answers = {};
  signedIn.principal = 'person-b';
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const step = url.split('/').at(-1)!;
    asked.push({ step, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    return answers[step]?.shift() ?? problem(500, { code: 'internal' });
  });
});
afterEach(() => vi.unstubAllGlobals());

const send = () => sendLarge(to, file, { signal: new AbortController().signal, onProgress: () => {} }).then(
  () => ({ said: undefined }),
  (error: { said?: string }) => ({ said: error.said }),
);

test('never goes on with an upload another person started on this browser', async () => {
  store.set(KEY, JSON.stringify([keptOne('person-a', 'theirs', Date.now())]));
  answers.start = [problem(409, { code: 'conflict', detail: 'This folder already has a file called Film.mp4.' })];
  await send();
  expect(asked.map((a) => a.step)).toEqual(['start']);
  expect(JSON.stringify(asked)).not.toContain('theirs');
});

test('at the limit of open uploads, calls off the person’s own oldest, never another person’s', async () => {
  const now = Date.now();
  store.set(KEY, JSON.stringify([keptOne('person-a', 'theirs', now - 5000, { file: { name: 'A.mp4', size: 1, lastModified: 1 } }), keptOne('person-b', 'mine', now - 1000, { file: { name: 'B.mp4', size: 1, lastModified: 1 } })]));
  answers.start = [problem(429, { code: 'rate_limited' }), problem(409, { code: 'conflict', detail: 'Stop here.' })];
  answers.abort = [new Response(JSON.stringify({ ok: true }), { status: 200 })];
  await send();
  expect(asked.filter((a) => a.step === 'abort').map((a) => a.body.sessionId)).toEqual(['mine']);
  expect(JSON.parse(store.get(KEY)!).map((k: { sessionId: string }) => k.sessionId)).toEqual(['theirs']);
});

test('says why Canopy will not go on with an upload, calls it off and forgets it', async () => {
  store.set(KEY, JSON.stringify([keptOne('person-b', 'mine', Date.now())]));
  const why = 'The folder this file was going to was renamed or moved while the file was being sent. Nothing was added: start the upload again.';
  answers.status = [problem(409, { code: 'conflict', detail: why })];
  answers.abort = [new Response(JSON.stringify({ ok: true }), { status: 200 })];
  expect(await send()).toEqual({ said: why });
  expect(asked.map((a) => a.step)).toEqual(['status', 'abort']);
  expect(JSON.parse(store.get(KEY)!)).toEqual([]);
});

test('keeps nothing where it is not known who is signed in', async () => {
  signedIn.principal = null;
  store.set(KEY, JSON.stringify([keptOne('person-b', 'mine', Date.now())]));
  answers.start = [problem(409, { code: 'conflict', detail: 'Stop here.' })];
  await send();
  expect(asked.map((a) => a.step)).toEqual(['start']);
});

test('calls off and forgets an upload the person may no longer add to the folder of, and says so', async () => {
  store.set(KEY, JSON.stringify([keptOne('person-b', 'mine', Date.now())]));
  answers.status = [problem(403, { code: 'forbidden', detail: 'denied: drive:write' })];
  answers.abort = [new Response(JSON.stringify({ ok: true }), { status: 200 })];
  const failed = await sendLarge(to, file, { signal: new AbortController().signal, onProgress: () => {} }).then(() => null, (error: unknown) => error);
  expect(largeFailure(failed, (failed as { said?: string }).said)).toEqual({ why: 'You may not add files here.', final: true });
  expect(asked.map((a) => a.step)).toEqual(['status', 'abort']);
  expect(JSON.parse(store.get(KEY)!)).toEqual([]);
});

test('a cancel while it is asked who is signed in ends the upload as cancelled, and asks nothing more', async () => {
  const calls = new AbortController();
  calls.abort();
  const failed = await sendLarge(to, file, { signal: calls.signal, onProgress: () => {} }).then(() => null, (error: unknown) => error);
  expect(failed).toMatchObject({ kind: 'cancelled' });
  expect(asked).toEqual([]);
});
