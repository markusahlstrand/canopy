/**
 * A `replace` never writes over content Canopy has neither written nor copied, or that changed since.
 * Every write here asks for `replace`, whatever is in the bucket: nothing but the connector decides.
 */
import { describe, expect, it } from 'vitest';
import { attachmentRecord, connectionId, domainEvent, FILE_SOURCE_MAX_FILE_BYTES, scopeId, tenantId, type FileSourceChange } from '@substrat-run/contracts';
import { isConnectorRefusal, PermissionDenied, ulid, type ScopedConnectionContext } from '@substrat-run/kernel';
import { S3_FILES_EVENT } from '../src/files.js';
import { s3ConnectorDefinition, S3_VERTICAL_PROVIDER } from '../src/vertical.js';
import { ACCESS, BUCKET, ENDPOINT, FakeS3, SECRET } from './fake-s3.js';

const enc = (text: string) => new TextEncoder().encode(text);

/** One file, `R.txt`, whose attachments Canopy holds in `files`; any other id is another file's. */
function world(backup: string[] = ['']) {
  const s3 = new FakeS3(), def = s3ConnectorDefinition({ journalOperation: 'journal' });
  let state = new Map<string, unknown>();
  const denied = new Map<string, Error>(), files = new Map<string, Uint8Array>(), calls: string[] = [], t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  let front: (method: string, n: number) => Response | void | Promise<Response | void> = () => undefined;
  const record = (id: string, size: number) => attachmentRecord.parse({ id, entity: { entityType: 'file', entityId: 'f' }, filename: 'R.txt', contentType: 'text/plain', size, sha256: 'a'.repeat(64), visibility: 'internal', createdBy: 'author', createdAt: '2026-10-31T09:00:00.000Z' });
  const ctx = {
    connection: { id: connectionId.parse(ulid()), tenantId: t, provider: S3_VERTICAL_PROVIDER, vertical: 'drive', externalAccountRef: null, expiresAt: null },
    secret: { bucket: BUCKET, accessKeyId: ACCESS, secretAccessKey: SECRET, region: 'auto', endpoint: ENDPOINT },
    fetch: async (url: string, init: { method?: string; headers?: Record<string, string> } = {}) => {
      const method = url.includes('list-type') ? 'LIST' : init.method ?? 'GET';
      calls.push(method === 'PUT' && init.headers?.['if-match'] ? 'PUT if-match' : method === 'PUT' && init.headers?.['if-none-match'] ? 'PUT new' : method);
      return (await front(calls.at(-1)!, calls.length)) ?? s3.fetch(url, init);
    },
    state: {
      get: async (key: string) => structuredClone(state.get(key)),
      put: async (key: string, value: unknown) => { if (value === null) state.delete(key); else state.set(key, structuredClone(value)); },
      list: async (prefix = '') => [...state].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
    },
    scope: { tenantId: t, scopeId: s, operation: 'drive/land-source-change', options: { prefix: '', backup } },
    land: async (_change: FileSourceChange) => ({ entity: { entityType: 'file', entityId: 'f' } }),
    invoke: async () => ({ value: null }),
    attachments: {
      upload: async ({ body }: { body: Uint8Array | { stream: ReadableStream } }) => {
        const id = ulid(), bytes = body instanceof Uint8Array ? body : new Uint8Array(await new Response(body.stream).arrayBuffer());
        files.set(id, bytes);
        return record(id, bytes.length);
      },
      open: async (id: string) => { if (denied.has(id)) throw denied.get(id); const body = files.get(id); return body ? { record: record(id, body.length), contentType: 'text/plain', body } : null; },
    },
  } as unknown as ScopedConnectionContext;
  const save = (text: string) => {
    const id = ulid(); files.set(id, enc(text));
    return domainEvent.parse({ id: ulid(), type: S3_FILES_EVENT, schemaVersion: 1, occurredAt: '2026-10-31T09:00:00.000Z', tenantId: t, scopeId: s, actor: ulid(), entity: { entityType: 'file', entityId: 'f' }, piiClass: 'none', payload: { conflict: 'replace', files: [{ attachmentId: id, name: 'R.txt', size: enc(text).length }] } });
  };
  /** As the platform delivers: a failed call keeps no state. */
  const deliver = async (event: ReturnType<typeof save>) => {
    const before = structuredClone(state); calls.length = 0;
    try { await def.dispatch!(ctx, event); return 'written'; }
    catch (error) { state = before; return isConnectorRefusal(error) ? `refused: ${String(error.message)}` : 'retry'; }
  };
  return {
    s3, calls, files, denied, save, deliver, write: (text: string) => deliver(save(text)), text: () => s3.text('R.txt'),
    sweep: async () => { for (let i = 0; i < 20; i++) if (!(await def.sweep!(ctx))?.more) return; },
    forget: () => state.clear(), forgetOwners: () => { for (const entry of state.values()) delete (entry as { file?: string }).file; }, front: (f: typeof front) => { front = f; },
  };
}
const REFUSED = expect.stringMatching(/^refused: 'R\.txt' already exists in the bucket/);

describe('what a replace writes over', () => {
  it('content the sync copied, in one HEAD and one PUT', async () => {
    const w = world(); w.s3.put('R.txt', 'theirs'); await w.sweep();
    expect(await w.write('mine')).toBe('written');
    expect(w.text()).toBe('mine');
    expect(w.calls).toEqual(['HEAD', 'PUT if-match']);
  });

  it.each([['inside', ['']], ['outside', ['Other']]])('its own last write, before and after a sync, %s the backup folders', async (_where, backup) => {
    const w = world(backup);
    expect(await w.write('one')).toBe('written');
    expect(w.calls).toEqual(['HEAD', 'PUT new']);
    expect(await w.write('two')).toBe('written');
    expect(w.calls).toEqual(['HEAD', 'PUT if-match']);
    await w.sweep();
    expect(await w.write('three')).toBe('written');
    expect(w.calls).toEqual(['HEAD', 'PUT if-match']);
    expect(w.text()).toBe('three');
  });

  it('its own write whose note was lost, by comparing the content', async () => {
    const w = world(['Other']);
    await w.write('one'); w.forget();
    expect(await w.write('two')).toBe('written');
    // The same after the sync has only listed it.
    w.forget(); await w.sweep();
    expect(await w.write('three')).toBe('written');
    expect(w.text()).toBe('three');
  });
});

describe('what a replace refuses', () => {
  it('an object nobody here has seen, one only listed, and one too large to copy', async () => {
    const w = world(['Other']); w.s3.put('R.txt', 'theirs');
    expect(await w.write('mine')).toEqual(REFUSED);
    await w.sweep();
    expect(await w.write('mine')).toEqual(REFUSED);
    expect(w.text()).toBe('theirs');
    const large = world(); large.s3.put('R.txt', 'small'); await large.sweep();
    large.s3.put('R.txt', new Uint8Array(FILE_SOURCE_MAX_FILE_BYTES + 1)); await large.sweep();
    expect(await large.write('mine')).toEqual(REFUSED);
  });

  it('an object listed as changed whose new content could not be read', async () => {
    const w = world(); w.s3.put('R.txt', 'old'); await w.sweep();
    w.s3.put('R.txt', 'new');
    const there = w.s3.objects.get('R.txt')!;
    // Gone for the moment it is read, and back as it was.
    w.front((method) => { if (method === 'GET') { w.s3.objects.delete('R.txt'); w.front(() => { w.s3.objects.set('R.txt', there); w.front(() => undefined); }); } });
    await w.sweep().catch(() => undefined);
    w.front(() => undefined); w.s3.objects.set('R.txt', there);
    expect(await w.write('mine')).toEqual(REFUSED);
    expect(w.text()).toBe('new');
    await w.sweep();
    expect(await w.write('mine')).toBe('written');
  });

  it.each([['copied', async (w: ReturnType<typeof world>) => { w.s3.put('R.txt', 'old'); await w.sweep(); }], ['written', async (w: ReturnType<typeof world>) => { await w.write('old'); }]])('content edited in the bucket after Canopy had %s it, even at the same size', async (_how, known) => {
    const w = world(); await known(w);
    w.s3.put('R.txt', 'new');
    expect(await w.write('mine')).toEqual(REFUSED);
    expect(w.text()).toBe('new');
  });

  it('an edit that left Canopy\'s write tag in place, and a tag of another file', async () => {
    const w = world(['Other']); await w.write('old');
    const { meta } = w.s3.objects.get('R.txt')!;
    w.s3.put('R.txt', 'new', meta);
    expect(await w.write('mine')).toEqual(REFUSED);
    await w.sweep();
    expect(await w.write('mine')).toEqual(REFUSED);
    w.s3.put('R.txt', 'new', { 'canopy-write': `${ulid()}:${ulid()}` });
    expect(await w.write('mine')).toEqual(REFUSED);
    expect(w.text()).toBe('new');
  });
});

describe('an object held for another file of the space', () => {
  it.each([['its owner was noted', false], ['the note is from before owners were', true]])('is refused though its ETag matches, when %s', async (_how, older) => {
    const w = world(); await w.write('theirs');
    if (older) w.forgetOwners();
    for (const id of w.files.keys()) w.denied.set(id, new PermissionDenied('belongs to file/f'));
    const event = w.save('mine');
    expect(await w.deliver({ ...event, entity: { entityType: 'file', entityId: 'g' } })).toEqual(REFUSED);
    expect(w.text()).toBe('theirs');
  });

  it('but a note from before owners were still lets its own file through, also without a copy in Canopy', async () => {
    const w = world(); await w.write('one'); w.forgetOwners();
    expect(await w.write('two')).toBe('written');
    w.forgetOwners(); w.files.clear();
    expect(await w.write('three')).toBe('written');
  });
});

describe('an attachment that cannot be opened', () => {
  it.each([['a local host', new PermissionDenied('belongs to file/other')], ['a hosted one', Object.assign(new Error('app refused'), { status: 403 })]])('because it is another file\'s, on %s, proves nothing', async (_host, error) => {
    const w = world(), other = ulid(); w.denied.set(other, error);
    w.s3.put('R.txt', 'theirs', { 'canopy-write': `${ulid()}:${other}` });
    expect(await w.write('mine')).toEqual(REFUSED);
    expect(w.text()).toBe('theirs');
  });

  it('because the platform did not answer is asked for again', async () => {
    const w = world(); await w.write('one'); w.forget();
    const [first] = [...w.files.keys()]; w.denied.set(first!, new Error('timeout'));
    const event = w.save('two');
    expect(await w.deliver(event)).toBe('retry');
    w.denied.clear();
    expect(await w.deliver(event)).toBe('written');
  });

  it('because Canopy keeps no copy is refused only when the ETag is not known either', async () => {
    const w = world(['Other']); await w.write('one'); w.files.clear();
    expect(await w.write('two')).toBe('written');
    w.files.clear(); w.forget();
    expect(await w.write('three')).toEqual(REFUSED);
  });
});

describe('a bucket that changes while it is written to', () => {
  it('an object that appears after the HEAD is not written over', async () => {
    const w = world(), event = w.save('mine');
    w.front((method) => { if (method === 'PUT new') { w.s3.put('R.txt', 'theirs'); w.front(() => undefined); } });
    expect(await w.deliver(event)).toBe('retry');
    expect(await w.deliver(event)).toEqual(REFUSED);
    expect(w.text()).toBe('theirs');
  });

  it('an edit after the HEAD is not written over where the server honours If-Match', async () => {
    const w = world(); await w.write('old');
    const event = w.save('mine');
    w.front((method) => { if (method === 'PUT if-match') { w.s3.put('R.txt', 'new'); w.front(() => undefined); } });
    expect(await w.deliver(event)).toBe('retry');
    expect(await w.deliver(event)).toEqual(REFUSED);
    expect(w.text()).toBe('new');
  });

  it('a write whose answer was lost is not repeated', async () => {
    const w = world(); await w.write('old');
    const event = w.save('mine');
    let lost = false;
    const real = w.s3.fetch;
    w.s3.fetch = async (url, init) => { const res = await real(url, init); if (init?.method === 'PUT' && !lost) { lost = true; throw new Error('connection reset'); } return res; };
    expect(await w.deliver(event)).toBe('retry');
    expect(await w.deliver(event)).toBe('written');
    expect(w.calls).toEqual(['HEAD']);
  });

  it('a conflict of two conditional writes is tried again', async () => {
    const w = world(); await w.write('old');
    const event = w.save('mine');
    w.front((method) => (method === 'PUT if-match' ? new Response('<Error><Code>ConditionalRequestConflict</Code></Error>', { status: 409 }) : undefined));
    expect(await w.deliver(event)).toBe('retry');
    expect(w.calls).not.toContain('PUT');
  });
});

describe('a server that does less than AWS', () => {
  const xml = (status: number, code: string) => () => new Response(`<Error><Code>${code}</Code></Error>`, { status });
  it.each([
    ['answers 501', xml(501, 'NotImplemented')], ['answers 400', xml(400, 'InvalidArgument')], ['answers 403', xml(403, 'SignatureDoesNotMatch')],
    ['answers 412 though nothing changed', xml(412, 'PreconditionFailed')], ['answers without S3\'s words', () => new Response('no', { status: 400 })],
  ])('that %s to If-Match still takes a save, and is still guarded', async (_what, answer) => {
    const w = world(); await w.write('old');
    w.front((method) => (method === 'PUT if-match' ? answer() : undefined));
    expect(await w.write('mine')).toBe('written');
    expect(w.calls).toEqual(['HEAD', 'PUT if-match', 'HEAD', 'PUT']);
    w.s3.put('R.txt', 'new');
    expect(await w.write('mine again')).toEqual(REFUSED);
    expect(w.text()).toBe('new');
  });

  it('that ignores If-Match still refuses what had changed by the HEAD', async () => {
    const w = world(); w.s3.ifMatch = false; await w.write('old');
    expect(await w.write('mine')).toBe('written');
    w.s3.put('R.txt', 'new');
    expect(await w.write('mine again')).toEqual(REFUSED);
  });

  it('that gives no ETag is compared by content, so even an edit of the same size and time is seen', async () => {
    const w = world(); w.s3.etags = false; w.s3.put('R.txt', 'old'); await w.sweep();
    expect(await w.write('one')).toBe('written');
    expect(await w.write('two')).toBe('written');
    await w.sweep();
    const { modified, meta } = w.s3.objects.get('R.txt')!;
    w.s3.put('R.txt', 'new', meta); w.s3.objects.get('R.txt')!.modified = modified;
    expect(await w.write('mine')).toEqual(REFUSED);
    expect(w.text()).toBe('new');
  });

  it('with a login page of the very size of the object is asked again', async () => {
    const w = world(); await w.write(''); w.forget();
    const event = w.save('mine');
    w.front((method) => (method === 'HEAD' ? new Response(null, { status: 200, headers: { etag: '"page"', 'content-length': '0' } }) : undefined));
    expect(await w.deliver(event)).toBe('retry');
    w.front(() => undefined);
    expect(await w.deliver(event)).toBe('written');
  });

  it('with a login page or a dead tunnel in front is asked again, never believed', async () => {
    for (const answer of [() => new Response('<!doctype html>', { status: 200, headers: { etag: '"page"' } }), () => new Response(null, { status: 404 })]) {
      const w = world(); await w.write('old');
      const event = w.save('mine');
      w.front((method) => (method === 'HEAD' ? answer() : undefined));
      expect(await w.deliver(event)).toBe('retry');
      expect(w.text()).toBe('old');
      w.front(() => undefined);
      expect(await w.deliver(event)).toBe('written');
    }
  });
});
