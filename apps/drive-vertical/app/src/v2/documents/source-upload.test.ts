// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { createSourceUploadQueue, SourceUploadError, type PutRequest, type SourcePut } from '@substrat-run/app-client/source-upload';
import { discard, explain, remember, resumeFor, sourceSteps, unfinished, uploadDirect } from './source-upload';

type Step = 'start' | 'parts' | 'status' | 'complete' | 'abort';
type Answer = { status: number; body: unknown };
const ok = (body: unknown): Answer => ({ status: 200, body });
const problem = (status: number, code: string, reason?: string, detail = 'refused'): Answer => ({
  status,
  body: { type: 'about:blank', title: 'refused', status, detail, code, ...(reason ? { reason } : {}) },
});

/** The drive's five routes, answered by `answer`; every call is kept. */
function routes(answer: (step: Step, body: Record<string, unknown>) => Answer) {
  const calls: { step: Step; body: Record<string, unknown>; init: RequestInit }[] = [];
  const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const step = String(url).split('/').pop() as Step;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ step, body, init: init! });
    const a = answer(step, body);
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { 'content-type': a.status >= 400 ? 'application/problem+json' : 'application/json' } });
  }) as typeof fetch;
  return { fetchImpl, calls, steps: (s: Step) => calls.filter((c) => c.step === s) };
}
const link = (number: number) => ({ number, url: `https://storage.test/b/key?partNumber=${number}`, expiresAt: new Date(Date.now() + 300_000).toISOString(), headers: {} });
const fast = () => createSourceUploadQueue({ defaults: { backoffMs: 1, maxBackoffMs: 2 } });
const film = (bytes = 4) => new File([new Uint8Array(bytes)], 'film.mp4', { type: 'video/mp4', lastModified: 1_700_000_000_000 });
const where = { space: 'family', folderId: 'f1', path: 'Films' };

afterEach(() => localStorage.clear());

describe('the five steps', () => {
  it('post JSON to the drive\'s own routes with the cookie, and only the folder and the file\'s facts', async () => {
    const r = routes((step) => (step === 'start' ? ok({ sessionId: 's1', plan: { kind: 'single' } }) : ok({})));
    const steps = sourceSteps('f1', 'family', r.fetchImpl);
    const signal = new AbortController().signal;
    await steps.start({ name: 'film.mp4', size: 4, type: 'video/mp4', lastModified: 1 }, { signal });
    await steps.abort('s1', { signal });
    expect(r.calls[0]).toMatchObject({ step: 'start', body: { folderId: 'f1', name: 'film.mp4', size: 4, contentType: 'video/mp4' } });
    // Every step names the space, as the ordinary upload does: the worker picks the space from it.
    for (const call of r.calls) expect(call.init).toMatchObject({ method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-site': 'family' } });
    expect(r.calls[1]!.body).toEqual({ sessionId: 's1' });
  });
});

describe('what the person is told', () => {
  const refused = (code: string, reason?: string, message = 'refused') => new SourceUploadError('refused', message, { code, reason });
  const size = { size: 3 * 1024 ** 3 };
  it.each([
    ['a taken name', refused('conflict', 'source_item_exists', "This folder already has a file named 'film.mp4'."), "This folder already has a file named 'film.mp4'."],
    ['a folder connected to read only', refused('forbidden', 'source_write_refused'), 'connected to read only'],
    ['a folder the person may not write to', refused('permission_denied'), 'You may not upload into this folder.'],
    ['a file over the storage\'s cap', refused('validation_failed', 'source_upload_too_large'), 'more than this storage takes'],
    ['a file over the platform\'s ceiling', new SourceUploadError('too-large', 'too large'), 'more than a file may be'],
    ['too many open at once', refused('rate_limited'), 'Too many uploads are open at once'],
    ['a session that ended, the file perhaps landed after all', refused('conflict', 'source_upload_expired'), 'If the file is not in the folder, upload it again.'],
  ])('%s', (_, error, words) => {
    const told = explain(error, size);
    expect(told.kind).toBe('failed');
    expect(told.kind === 'failed' && told.message).toContain(words);
  });

  it('a taken name in the drive\'s own words, which travel as the step\'s error', () => {
    const step = new Error("This folder already has a file named 'film.mp4', and it is in the trash.");
    const told = explain(new SourceUploadError('refused', 'source_item_exists', { code: 'conflict', reason: 'source_item_exists', cause: step }), size);
    expect(told.kind === 'failed' && told.message).toBe(step.message);
  });

  it('the platform\'s switch off, no platform, or a space whose storage is no bucket: the ordinary upload', () => {
    expect(explain(refused('not_found'), size)).toEqual({ kind: 'ordinary' });
    expect(explain(refused('conflict', 'not_a_bucket_space'), size)).toEqual({ kind: 'ordinary' });
    // A folder that is gone is not the switch.
    expect(explain(refused('not_found', 'folder_gone'), size).kind).toBe('failed');
  });

  it('a storage whose CORS rule leaves this site out', () => {
    const told = explain(new SourceUploadError('failed', 'dropped', { resumable: true, sessionId: 's1' }), size, true);
    expect(told.kind === 'failed' && told.message).toContain('CORS rule must allow this site');
  });
});

describe('one file', () => {
  it('goes straight to the storage, and nothing is kept once it has landed', async () => {
    const r = routes((step) =>
      step === 'start' ? ok({ sessionId: 's1', plan: { kind: 'single' } })
        : step === 'parts' ? ok({ links: [link(1)] })
        : step === 'complete' ? ok({ itemId: 'Films/film.mp4' }) : ok({}),
    );
    const sent: PutRequest[] = [];
    const put: SourcePut = async (request) => {
      sent.push(request);
      request.onProgress(request.body.size);
      return { status: 200, etag: '"e1"' };
    };
    const progress: number[] = [];
    const queue = fast();
    const outcome = await uploadDirect({ ...where, file: film(), fetchImpl: r.fetchImpl, put, queue, onProgress: (loaded) => progress.push(loaded) });
    expect(outcome).toEqual({ kind: 'done', itemId: 'Films/film.mp4', resumed: false });
    // The page's queue lets go of the file once it has ended.
    expect(queue.uploads).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(progress.at(-1)).toBe(4);
    expect(unfinished('family')).toEqual([]);
  });

  it('where the platform answers 404, nothing is sent and the panel uploads the ordinary way', async () => {
    const r = routes(() => problem(404, 'not_found'));
    const put: SourcePut = async () => { throw new Error('nothing may be sent'); };
    expect(await uploadDirect({ ...where, file: film(), fetchImpl: r.fetchImpl, put, queue: fast() })).toEqual({ kind: 'ordinary' });
    expect(r.calls.map((c) => c.step)).toEqual(['start']);
  });

  it('a name taken in the folder ends it before a byte is sent, with nothing to resume', async () => {
    const r = routes(() => problem(409, 'conflict', 'source_item_exists', "This folder already has a file named 'film.mp4'."));
    const outcome = await uploadDirect({ ...where, file: film(), fetchImpl: r.fetchImpl, put: async () => ({ status: 200, etag: null }), queue: fast() });
    // In the drive's own words, which the route carries as the problem's detail.
    expect(outcome).toEqual({ kind: 'failed', final: true, resumable: false, message: "This folder already has a file named 'film.mp4'." });
    expect(unfinished('family')).toEqual([]);
  });

  it('a storage that refuses the page outright is told as its CORS rule, and the upload can be carried on', async () => {
    const r = routes((step) =>
      step === 'start' ? ok({ sessionId: 's1', plan: { kind: 'single' } }) : step === 'parts' ? ok({ links: [link(1)] }) : step === 'status' ? ok({ kind: 'single', present: false }) : ok({}),
    );
    const put: SourcePut = async () => { throw new TypeError('Failed to fetch'); };
    const outcome = await uploadDirect({ ...where, file: film(), fetchImpl: r.fetchImpl, put, queue: fast() });
    expect(outcome.kind === 'failed' && outcome.message).toContain('CORS');
    expect(r.steps('abort')).toEqual([]);
  });

  it('interrupted, it is carried on when the same file is picked again, without sending the part the storage has', async () => {
    const plan = { kind: 'multipart', partSize: 2, partCount: 2 };
    const r = routes((step, body) =>
      step === 'start' ? ok({ sessionId: 's1', plan })
        : step === 'parts' ? ok({ links: (body.parts as { number: number }[]).map((p) => link(p.number)) })
        : step === 'status' ? ok({ kind: 'multipart', received: [{ number: 1, size: 2 }], missing: [2] })
        : step === 'complete' ? ok({ itemId: 'Films/film.mp4' }) : ok({}),
    );
    const part = (request: PutRequest) => Number(new URL(request.url).searchParams.get('partNumber'));
    // The line drops for part 2, every time, on the first go.
    const first: SourcePut = async (request) => {
      if (part(request) === 2) throw new TypeError('network');
      return { status: 200, etag: '"p1"' };
    };
    const file = film();
    const stopped = await uploadDirect({ ...where, file, fetchImpl: r.fetchImpl, put: first, queue: fast() });
    expect(stopped).toMatchObject({ kind: 'failed', resumable: true });
    expect(stopped.kind === 'failed' && stopped.message).toContain('Pick the same file again');
    expect(resumeFor('family', 'f1', file)?.sessionId).toBe('s1');
    // Another file of the same name is not the same file.
    expect(resumeFor('family', 'f1', new File([new Uint8Array(4)], 'film.mp4', { lastModified: 1 }))).toBeUndefined();

    const sent: number[] = [];
    const second: SourcePut = async (request) => {
      sent.push(part(request));
      return { status: 200, etag: '"p2"' };
    };
    const carried = await uploadDirect({ ...where, file, fetchImpl: r.fetchImpl, put: second, queue: fast() });
    expect(carried).toEqual({ kind: 'done', itemId: 'Films/film.mp4', resumed: true });
    expect(sent).toEqual([2]);
    expect(r.steps('start')).toHaveLength(1);
    expect(unfinished('family')).toEqual([]);
  });

  it('cancelled, the session is aborted at the storage and not offered again', async () => {
    const r = routes((step) => (step === 'start' ? ok({ sessionId: 's1', plan: { kind: 'single' } }) : step === 'parts' ? ok({ links: [link(1)] }) : ok({})));
    const put: SourcePut = (request) =>
      new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    const outcome = uploadDirect({
      ...where, file: film(), fetchImpl: r.fetchImpl, put, queue: fast(),
      onProgress: () => {},
      onQueued: (upload) => setTimeout(() => upload.cancel(), 20),
    });
    expect(await outcome).toEqual({ kind: 'cancelled' });
    expect(r.steps('abort')).toHaveLength(1);
    expect(unfinished('family')).toEqual([]);
  });
});

describe('after a reload', () => {
  it('lists what stopped in this folder only, and discarding one aborts it and forgets it', async () => {
    const session = { sessionId: 's9', plan: { kind: 'single' as const }, file: { name: 'a.mov', size: 9, lastModified: 1 } };
    remember({ ...where, session });
    remember({ ...where, folderId: 'f2', session: { ...session, sessionId: 's10' } });
    expect(unfinished('family', 'f1').map((u) => u.session.sessionId)).toEqual(['s9']);
    expect(unfinished('other')).toEqual([]);
    const r = routes(() => ok({}));
    await discard(unfinished('family', 'f1')[0]!, r.fetchImpl);
    expect(r.calls).toMatchObject([{ step: 'abort', body: { sessionId: 's9' }, init: { headers: { 'x-site': 'family' } } }]);
    expect(unfinished('family').map((u) => u.session.sessionId)).toEqual(['s10']);
  });

  it('keeps what it could not discard, to be discarded again', async () => {
    const session = { sessionId: 's9', plan: { kind: 'single' as const }, file: { name: 'a.mov', size: 9, lastModified: 1 } };
    remember({ ...where, session });
    // The storage cannot be reached, and the abort is not confirmed within the time given.
    const down = routes(() => problem(503, 'unavailable', 'source_unreachable'));
    await expect(discard(unfinished('family', 'f1')[0]!, down.fetchImpl, 200)).rejects.toThrow();
    expect(unfinished('family', 'f1').map((u) => u.session.sessionId)).toEqual(['s9']);
    // A session the platform no longer knows has ended all the same.
    const gone = routes(() => problem(409, 'conflict', 'source_upload_expired'));
    await discard(unfinished('family', 'f1')[0]!, gone.fetchImpl);
    expect(unfinished('family')).toEqual([]);
  });

  it('a session past its expiry is not offered', () => {
    remember({ ...where, session: { sessionId: 'old', plan: { kind: 'single' }, file: { name: 'a', size: 1, lastModified: 1 }, expiresAt: '2020-01-01T00:00:00Z' } });
    expect(unfinished('family')).toEqual([]);
  });
});
