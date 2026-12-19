/** An in-memory S3 behind `fetch`, path-style at {@link ENDPOINT}: just the calls the connector makes. */
export const ENDPOINT = 'http://s3.test';
export const BUCKET = 'family';
export const ACCESS = 'AKIDTEST';
export const SECRET = 'secret-test';

interface Obj { body: Uint8Array; etag: string; modified: string; meta: Record<string, string>; contentType: string }

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export class FakeS3 {
  objects = new Map<string, Obj>();
  calls: { method: string; key: string | null }[] = [];
  /** Answer 403 to everything: a wrong key. */
  deny = false;
  /** One-shot faults: the first matching request fails as a lost connection. */
  faults: ((method: string, key: string | null) => boolean)[] = [];
  /** Whether a PUT honours `If-Match`; false ignores it. */
  ifMatch = true;
  /** Whether any answer carries an ETag. */
  etags = true;
  /** Keys served packed: as `fetch` gives them, unpacked bytes under the packed object's headers. */
  packed = new Map<string, string>();
  /** Every Host the requests were addressed to. */
  hosts: string[] = [];
  /** Answers instead of the bucket, where it gives an answer: a plain 500, a login page. */
  answer: ((method: string, key: string | null) => Response | undefined) | undefined;
  /** What listings, and HEADs, still show while a cache in front of the folder is old. */
  cached: { list?: Map<string, Obj>; head?: Map<string, Obj> } = {};
  private n = 0;

  put(key: string, content: string | Uint8Array, meta: Record<string, string> = {}) {
    const body = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    this.objects.set(key, { body, etag: `etag-${++this.n}`, modified: new Date(Date.UTC(2026, 9, 1, 0, 0, this.n)).toISOString(), meta, contentType: 'application/octet-stream' });
  }

  text(key: string) {
    const o = this.objects.get(key);
    return o ? new TextDecoder().decode(o.body) : undefined;
  }

  fetch = async (input: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<Response> => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    const headers = init.headers ?? {};
    const [, bucket, ...rest] = url.pathname.split('/');
    const key = rest.length ? rest.map(decodeURIComponent).join('/') : null;
    this.calls.push({ method, key: key || null });
    this.hosts.push(url.host);
    const fault = this.faults.findIndex((f) => f(method, key || null));
    if (fault >= 0) {
      this.faults.splice(fault, 1);
      throw new Error('connection reset');
    }
    const instead = this.answer?.(method, key || null);
    if (instead) return instead;
    if (!headers.authorization?.includes(`Credential=${ACCESS}/`)) return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
    if (this.deny) return new Response('<Error><Code>InvalidAccessKeyId</Code><Message>no such key</Message></Error>', { status: 403 });
    if (decodeURIComponent(bucket ?? '') !== BUCKET) return new Response('<Error><Code>NoSuchBucket</Code></Error>', { status: 404 });

    if (!key) return this.list(url.searchParams);
    const obj = method === 'HEAD' && this.cached.head ? this.cached.head.get(key) : this.objects.get(key);
    if (method === 'HEAD' || method === 'GET') {
      if (!obj) return new Response(method === 'GET' ? '<Error><Code>NoSuchKey</Code></Error>' : null, { status: 404 });
      if (headers['if-match'] && headers['if-match'] !== `"${obj.etag}"`) return new Response(null, { status: 412 });
      const h: Record<string, string> = { ...(this.etags ? { etag: `"${obj.etag}"` } : {}), 'content-length': String(obj.body.length), 'last-modified': new Date(obj.modified).toUTCString(), 'content-type': obj.contentType };
      for (const [k, v] of Object.entries(obj.meta)) h[`x-amz-meta-${k}`] = v;
      const unpacked = method === 'GET' ? this.packed.get(key) : undefined;
      if (unpacked !== undefined) return new Response(unpacked, { status: 200, headers: { ...h, 'content-encoding': 'gzip' } });
      return new Response(method === 'GET' ? obj.body : null, { status: 200, headers: h });
    }
    if (method === 'DELETE') {
      this.objects.delete(key);
      return new Response(null, { status: 204 });
    }
    if (method === 'PUT') {
      const source = headers['x-amz-copy-source'];
      if (source) {
        const from = source.split('/').slice(2).map(decodeURIComponent).join('/');
        const src = this.objects.get(from);
        if (!src) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
        // A single-part object keeps its ETag (its MD5) through a copy.
        this.objects.set(key, { ...src });
        return new Response('<CopyObjectResult/>', { status: 200 });
      }
      if (headers['if-none-match'] === '*' && obj) return new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412 });
      if (this.ifMatch && headers['if-match'] && headers['if-match'] !== `"${obj?.etag}"`) return new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412 });
      const meta: Record<string, string> = {};
      for (const [k, v] of Object.entries(headers)) if (k.startsWith('x-amz-meta-')) meta[k.slice(11)] = v;
      this.put(key, new Uint8Array(init.body as Uint8Array), meta);
      return new Response(null, { status: 200, headers: this.etags ? { etag: `"${this.objects.get(key)!.etag}"` } : {} });
    }
    return new Response(null, { status: 405 });
  };

  /** What was written with each object is forgotten, as by a server that keeps it in memory only and started again. */
  forgetMeta() {
    for (const o of this.objects.values()) o.meta = {};
  }

  private list(q: URLSearchParams): Response {
    const prefix = q.get('prefix') ?? '', objects = this.cached.list ?? this.objects;
    const after = q.get('continuation-token') ?? q.get('start-after') ?? '';
    const max = Number(q.get('max-keys') ?? 1000);
    const delimiter = q.get('delimiter');
    // With a delimiter, everything below the next one collapses into its common prefix, as S3 does.
    const entries = new Map<string, boolean>();
    for (const k of [...objects.keys()].filter((k) => k.startsWith(prefix)).sort()) {
      const cut = delimiter ? k.indexOf(delimiter, prefix.length) : -1;
      if (cut >= 0) entries.set(k.slice(0, cut + 1), true);
      else entries.set(k, false);
    }
    const keys = [...entries.keys()].filter((k) => k > after).sort();
    const page = keys.slice(0, max);
    const truncated = keys.length > max;
    const contents = page.filter((k) => !entries.get(k)).map((k) => {
      const o = objects.get(k)!;
      return `<Contents><Key>${xml(k)}</Key><LastModified>${o.modified}</LastModified>${this.etags ? `<ETag>&quot;${o.etag}&quot;</ETag>` : ''}<Size>${o.body.length}</Size></Contents>`;
    });
    const prefixes = page.filter((k) => entries.get(k)).map((k) => `<CommonPrefixes><Prefix>${xml(k)}</Prefix></CommonPrefixes>`);
    const body = `<?xml version="1.0"?><ListBucketResult><IsTruncated>${truncated}</IsTruncated>${contents.join('')}${prefixes.join('')}${truncated ? `<NextContinuationToken>${xml(page.at(-1)!)}</NextContinuationToken>` : ''}</ListBucketResult>`;
    return new Response(body, { status: 200 });
  }
}
