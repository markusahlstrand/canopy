import { describe, expect, it } from 'vitest';
import { attachmentRecord, connectionId, domainEvent, scopeId, tenantId, type FileSourceChange } from '@substrat-run/contracts';
import { isConnectorRefusal, ulid, type ScopedConnectionContext } from '@substrat-run/kernel';
import { createS3Client, NotStorageError } from '../src/client.js';
import { S3_FILES_EVENT, S3_ITEMS_EVENT } from '../src/files.js';
import { s3ConnectorDefinition, S3_VERTICAL_PROVIDER } from '../src/vertical.js';
import { ACCESS, BUCKET, ENDPOINT, FakeS3, SECRET } from './fake-s3.js';

type Call = { method: string; key: string; list: boolean; copy: boolean };
const loginPage = () => new Response('<!doctype html><title>Sign in</title>', { status: 200, headers: { etag: '"page"' } });
const tunnelDown = () => new Response(null, { status: 404 });

/** A bucket with something in front of it, which answers the calls it picks. */
function world() {
  const s3 = new FakeS3();
  const def = s3ConnectorDefinition({ journalOperation: 'journal' });
  let state = new Map<string, unknown>();
  const journal = new Map<string, unknown>(), landed: FileSourceChange[] = [];
  let front: (call: Call) => Response | undefined | Promise<Response | undefined> = () => undefined;
  const calls: Call[] = [];
  const t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  const ctx = {
    connection: { id: connectionId.parse(ulid()), tenantId: t, provider: S3_VERTICAL_PROVIDER, vertical: 'drive', externalAccountRef: null, expiresAt: null },
    secret: { bucket: BUCKET, accessKeyId: ACCESS, secretAccessKey: SECRET, region: 'auto', endpoint: ENDPOINT },
    fetch: async (url: string, init: { method?: string; headers?: Record<string, string> } = {}) => {
      const u = new URL(url);
      const call = { method: init.method ?? 'GET', key: decodeURIComponent(u.pathname.split('/').slice(2).join('/')), list: u.searchParams.has('list-type'), copy: !!init.headers?.['x-amz-copy-source'] };
      calls.push(call);
      return (await front(call)) ?? s3.fetch(url, init);
    },
    state: {
      get: async (key: string) => structuredClone(state.get(key)),
      put: async (key: string, value: unknown) => { if (value === null) state.delete(key); else state.set(key, structuredClone(value)); },
      list: async (prefix = '') => [...state].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
    },
    scope: { tenantId: t, scopeId: s, operation: 'drive/land-source-change', options: { prefix: '', backup: [''] } },
    land: async (input: unknown) => { landed.push(input as FileSourceChange); return { entity: { entityType: 'file', entityId: 'f' } }; },
    invoke: async (_op: string, { key, value }: { key: string; value?: unknown }) => {
      if (value !== undefined) journal.set(key, structuredClone(value));
      return { value: structuredClone(journal.get(key) ?? null) };
    },
    attachments: {
      upload: async (input: { filename: string }) => record(ulid(), input.filename, 1),
      open: async (id: string) => ({ record: record(id, `${id}.pdf`, id.length), contentType: 'application/pdf', body: new TextEncoder().encode(id) }),
    },
  } as unknown as ScopedConnectionContext;
  const record = (id: string, filename: string, size: number) => attachmentRecord.parse({ id, entity: { entityType: 'file', entityId: 'f' }, filename, contentType: 'application/pdf', size, sha256: 'a'.repeat(64), visibility: 'internal', createdBy: 'author', createdAt: '2026-10-31T09:00:00.000Z' });
  const event = (type: string, payload: unknown) => domainEvent.parse({ id: ulid(), type, schemaVersion: 1, occurredAt: '2026-10-31T09:00:00.000Z', tenantId: t, scopeId: s, actor: ulid(), entity: { entityType: 'file', entityId: 'f' }, piiClass: 'none', payload });
  const sweep = async () => { for (let i = 0; i < 20; i++) if (!(await def.sweep!(ctx))?.more) return; };
  /** As the platform delivers: a failed call keeps no state. Answers the error, or undefined. */
  const deliver = async (e: ReturnType<typeof event>) => {
    const before = structuredClone(state);
    calls.length = 0;
    try { await def.dispatch!(ctx, e); return undefined; } catch (error) { state = before; return error as Error; }
  };
  const items = (request: unknown) => event(S3_ITEMS_EVENT, { request });
  return {
    s3, ctx, calls, landed, sweep, deliver, items,
    move: (from: string, to: string, kind = 'file') => items({ op: 'move', kind, from, to }),
    upload: (conflict: string, name = 'up.pdf') => event(S3_FILES_EVENT, { conflict, files: [{ attachmentId: 'att', name, size: 3 }] }),
    front: (f: typeof front) => { front = f; },
    keys: () => [...s3.objects.keys()].sort(),
  };
}
const retried = (e: Error | undefined) => { expect(e).toBeInstanceOf(Error); expect(isConnectorRefusal(e)).toBe(false); expect(e).not.toHaveProperty('status'); };

describe('a login page answering 200', () => {
  it.each(['fail', 'rename', 'replace'])('to an upload (%s) is retried, and the retry writes the file once', async (conflict) => {
    const w = world(), e = w.upload(conflict);
    w.front((c) => (c.method === 'PUT' ? loginPage() : undefined));
    retried(await w.deliver(e));
    expect(w.keys()).toEqual([]);
    w.front(() => undefined);
    expect(await w.deliver(e)).toBeUndefined();
    expect(w.keys()).toEqual(['up.pdf']);
  });

  it('to a replace leaves the old file as the known one, even when it has the new one’s size', async () => {
    const w = world();
    w.s3.put('up.pdf', 'old');
    await w.sweep();
    w.front((c) => (c.method === 'PUT' ? loginPage() : undefined));
    retried(await w.deliver(w.upload('replace')));
  });

  it('to a delete, of a file or a whole folder, is retried and changes nothing; a new folder asks nothing of the storage', async () => {
    const w = world();
    w.s3.put('a.txt', 'a'); w.s3.put('f/b.txt', 'b');
    await w.sweep();
    w.landed.length = 0;
    w.front((c) => (c.method === 'PUT' || c.method === 'DELETE' ? loginPage() : undefined));
    expect(await w.deliver(w.items({ op: 'mkdir', path: 'new' }))).toBeUndefined();
    w.landed.length = 0;
    retried(await w.deliver(w.items({ op: 'delete', items: [{ kind: 'file', path: 'a.txt' }] })));
    retried(await w.deliver(w.items({ op: 'delete', items: [{ kind: 'folder', path: 'f' }] })));
    expect(w.landed).toEqual([]);
    expect(w.keys()).toEqual(['a.txt', 'f/b.txt']);
  });

  it.each([['file', 'a.txt', 'b.txt', 'a.txt', 'b.txt'], ['folder', 'f', 'g', 'f/x.txt', 'g/x.txt']])('to only the copy in a %s move keeps the original, and the retry moves it', async (kind, from, to, original, moved) => {
    const w = world(), e = w.move(from, to, kind);
    w.s3.put(original, 'content');
    await w.sweep();
    w.front((c) => (c.copy ? loginPage() : undefined));
    retried(await w.deliver(e));
    expect(w.keys()).toEqual([original]);
    expect(w.calls.some((c) => c.method === 'DELETE')).toBe(false);
    w.front(() => undefined);
    expect(await w.deliver(e)).toBeUndefined();
    expect(w.s3.text(moved)).toBe('content');
    expect(w.keys()).toEqual([moved]);
  });

  it('to only the delete in a move is retried, and finishes without a second copy', async () => {
    const w = world(), e = w.move('a.txt', 'b.txt');
    w.s3.put('a.txt', 'a');
    w.front((c) => (c.method === 'DELETE' ? loginPage() : undefined));
    retried(await w.deliver(e));
    expect(w.keys()).toEqual(['a.txt', 'b.txt']);
    w.front(() => undefined);
    expect(await w.deliver(e)).toBeUndefined();
    expect(w.keys()).toEqual(['b.txt']);
    expect(w.calls.some((c) => c.copy)).toBe(false);
  });

  it('to a download is never landed as the file’s content', async () => {
    const w = world();
    w.s3.put('a.txt', 'a');
    w.front((c) => (c.method === 'GET' && !c.list ? loginPage() : undefined));
    await expect(w.sweep()).rejects.toBeInstanceOf(NotStorageError);
    expect(w.landed.some((c) => c.change === 'content')).toBe(false);
  });
});

describe('a tunnel that is down', () => {
  it.each(['a.txt', 'b.txt'])('for %s during a move is retried, and the move finishes', async (down) => {
    const w = world(), e = w.move('a.txt', 'b.txt');
    w.s3.put('a.txt', 'a');
    // The listing names its key in the query, so it is told by order: source first, target second.
    let lists = 0;
    w.front((c) => (c.list ? (lists++ === (down === 'a.txt' ? 0 : 1) ? tunnelDown() : undefined) : c.key === down && c.method === 'HEAD' ? tunnelDown() : undefined));
    retried(await w.deliver(e));
    expect(w.keys()).toEqual(['a.txt']);
    w.front(() => undefined);
    expect(await w.deliver(e)).toBeUndefined();
    expect(w.keys()).toEqual(['b.txt']);
  });

  it('when asked whose a taken name is neither refuses the upload nor writes it twice', async () => {
    for (const conflict of ['fail', 'rename']) for (const front of [tunnelDown, loginPage]) {
      const w = world(), e = w.upload(conflict);
      w.front(async (c) => { if (c.method === 'PUT' && c.key === 'up.pdf' && !w.s3.objects.size) { w.s3.put('up.pdf', 'att', { 'canopy-write': `${e.id}:att` }); throw new Error('connection reset'); } return undefined; });
      retried(await w.deliver(e));
      w.front((c) => (c.method === 'HEAD' ? front() : undefined));
      retried(await w.deliver(e));
      w.front(() => undefined);
      expect(await w.deliver(e)).toBeUndefined();
      expect(w.keys()).toEqual(['up.pdf']);
    }
  });
});

it('still refuses a move of a file that is not there, and never overwrites a taken name', async () => {
  const w = world();
  w.s3.put('a.txt', 'a'); w.s3.put('b.txt', 'b');
  expect(isConnectorRefusal(await w.deliver(w.move('gone.txt', 'c.txt')))).toBe(true);
  expect(isConnectorRefusal(await w.deliver(w.move('a.txt', 'b.txt')))).toBe(true);
  expect(isConnectorRefusal(await w.deliver(w.upload('fail', 'b.txt')))).toBe(true);
  expect([w.s3.text('a.txt'), w.s3.text('b.txt')]).toEqual(['a', 'b']);
  // A listing that lags behind a HEAD is asked again, not believed.
  w.front((c) => (c.list ? new Response('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>') : undefined));
  retried(await w.deliver(w.move('a.txt', 'b.txt')));
  expect([w.s3.text('a.txt'), w.s3.text('b.txt')]).toEqual(['a', 'b']);
});

describe('a server that answers correctly but says less than AWS', () => {
  it('has every write accepted without an ETag, a CopyObjectResult or a 204', async () => {
    const w = world();
    const bare = async (c: Call, url: string, init: never) => { const r = await w.s3.fetch(url, init); return r.ok && (c.method === 'PUT' || c.method === 'DELETE') ? new Response(null, { status: 200 }) : r; };
    const inner = w.ctx.fetch;
    Object.assign(w.ctx, { fetch: async (url: string, init: never) => { const { method = 'GET' } = (init ?? {}) as { method?: string }; return method === 'PUT' || method === 'DELETE' ? bare({ method } as Call, url, init) : inner(url, init); } });
    expect(await w.deliver(w.upload('fail'))).toBeUndefined();
    expect(await w.deliver(w.upload('replace'))).toBeUndefined();
    expect(await w.deliver(w.items({ op: 'mkdir', path: 'f' }))).toBeUndefined();
    expect(await w.deliver(w.move('up.pdf', 'f/up.pdf'))).toBeUndefined();
    expect(await w.deliver(w.move('f', 'g', 'folder'))).toBeUndefined();
    expect(w.keys()).toEqual(['g/up.pdf']);
    expect(await w.deliver(w.items({ op: 'delete', items: [{ kind: 'folder', path: 'g' }] }))).toBeUndefined();
    expect(w.keys()).toEqual([]);
  });

  it('may send a gzipped object, which arrives unpacked, or leave its ETag out', async () => {
    const answers = (etag?: string) => createS3Client({ config: { bucket: 'b', accessKeyId: 'k', secretAccessKey: 's', region: 'auto', endpoint: 'https://s3.example.com' }, fetch: (async () => new Response('unpacked', etag ? { headers: { etag } } : {})) as never });
    expect(await answers('W/"e"').get('a', 'e', 3)).toHaveLength(8);
    expect(await answers().get('a', 'e', 8)).toHaveLength(8);
    await expect(answers().get('a', 'e', 3)).rejects.toBeInstanceOf(NotStorageError);
  });
});

it('costs no extra request per upload on a server that answers like AWS, and stays inside one call for a move', async () => {
  const w = world();
  await w.deliver(w.upload('fail'));
  expect(w.calls).toHaveLength(1);
  await w.deliver(w.move('up.pdf', 'b.pdf'));
  expect(w.calls.map((c) => (c.list ? 'LIST' : c.method)).sort()).toEqual(['DELETE', 'HEAD', 'HEAD', 'HEAD', 'LIST', 'LIST', 'PUT']);
  for (let i = 0; i < 40; i++) w.s3.put(`f/${i}`, `${i}`);
  // The platform allows about 100 requests in a call. The copies are one call, the originals the next.
  expect(await w.deliver(w.move('f', 'g', 'folder'))).toBeUndefined();
  expect(w.calls).toHaveLength(43);
  expect(w.keys().filter((key) => key.startsWith('f/'))).toHaveLength(40);
  expect(await w.deliver(w.move('f', 'g', 'folder'))).toBeUndefined();
  expect(w.calls).toHaveLength(83);
  expect(w.keys().filter((key) => key.startsWith('f/'))).toHaveLength(0);
});
