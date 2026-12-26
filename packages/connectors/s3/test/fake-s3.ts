import { createHash, createHmac } from 'node:crypto';

/** An in-memory S3 behind `fetch`, path-style at {@link ENDPOINT}: just the calls the connector makes. */
export const ENDPOINT = 'http://s3.test';
export const BUCKET = 'family';
export const ACCESS = 'AKIDTEST';
export const SECRET = 'secret-test';

interface Obj { body: Uint8Array; etag: string; modified: string; meta: Record<string, string>; contentType: string }

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export class FakeS3 {
  /** The one bucket this server has. */
  bucket = BUCKET;
  objects = new Map<string, Obj>();
  calls: { method: string; key: string | null; look?: true }[] = [];
  /** Answer 403 to everything: a wrong key. */
  deny = false;
  /** One-shot faults: the first matching request fails as a lost connection. */
  faults: ((method: string, key: string | null) => boolean)[] = [];
  /** Whether a PUT honours `If-Match`; false ignores it. */
  ifMatch = true;
  /** What becomes of a condition on a copy or a DELETE: not every server honours it there. */
  conditions: 'honour' | 'ignore' | 'reject' = 'honour';
  /** A listing from before, given until it is cleared, as a server that caches its folders does; `heads` too. */
  cached: { objects: Map<string, Obj>; heads: boolean } | null = null;
  /** No rights per key: a change is refused with a bare 500, for the methods named. */
  failing: string[] = [];
  /** Objects are files on a disk: a key can't be both an object and a folder. */
  onDisk = false;
  /**
   * rclone `serve s3` before 1.76: a `name/` marker is written as an empty file `name` (HEAD and GET of
   * `name/` answer for it), and `If-None-Match` on a PUT is ignored. Set with {@link onDisk}.
   */
  foldersAsFiles = false;
  /** rclone `serve s3` 1.76: a folder's `name/` marker is listed only while nothing else is in the folder. */
  markersWhileEmpty = false;
  /** What a write under a file answers, with {@link onDisk}: rclone before 1.76 says 500, 1.76 says 400. */
  underFile: 400 | 500 = 500;

  /**
   * rclone `serve s3` as measured: before 1.76 a marker is saved as an empty file and `If-Match` on a
   * DELETE is ignored (it deletes whatever is there); 1.76 keeps directories and honours it.
   */
  rclone(version: '1.75' | '1.76') {
    this.onDisk = true;
    this.foldersAsFiles = version === '1.75';
    this.markersWhileEmpty = version === '1.76';
    this.conditions = version === '1.75' ? 'ignore' : 'honour';
    this.underFile = version === '1.75' ? 500 : 400;
    return this;
  }
  /** Names are told apart without regard to case. */
  foldsCase = false;
  /** Milliseconds its clock is ahead of the real one, and whether dates are real at all. */
  ahead = 0;
  realDates = false;
  /** Whether any answer carries an ETag. */
  etags = true;
  /** Keys served packed: as `fetch` gives them, unpacked bytes under the packed object's headers. */
  packed = new Map<string, string>();
  /**
   * A proxy in front, which fetches what it can cache itself: a HEAD or GET for a key that matches
   * reaches the storage as a GET without `Range` or any condition. The storage checks signatures, so
   * a HEAD, or a GET that signed one of those headers, is refused. `age`: it answers from its cache.
   * `packs`: it packs what it sends on and marks the ETag with it, without S3's request id; the bytes
   * are as `fetch` unpacks them. `signs`: it also changes a header that has to be signed, so that no read gets through.
   */
  proxy: { files: RegExp; age?: number; packs?: true; signs?: true | undefined } | null = null;
  /** Every Host the requests were addressed to. */
  hosts: string[] = [];
  /** The proxy dropped the sign that a read is only a look at the object. */
  private looking = false;
  private n = 0;

  put(key: string, content: string | Uint8Array, meta: Record<string, string> = {}) {
    const body = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    this.objects.set(key, { body, etag: `etag-${++this.n}`, modified: this.realDates ? new Date(Date.now() + this.ahead).toISOString() : new Date(Date.UTC(2026, 9, 1, 0, 0, this.n)).toISOString(), meta, contentType: 'application/octet-stream' });
  }

  /** Answer from what is there now until {@link cached} is cleared. */
  cache(heads = false) { this.cached = { objects: new Map(this.objects), heads }; }
  /** The server starts again, and one that keeps `x-amz-meta-*` in memory has lost it. */
  restart() { for (const o of this.objects.values()) o.meta = {}; }
  /** As `put`, uploaded in parts: its ETag is not its content's, and a copy gets another. */
  putInParts(key: string, content: string) { this.put(key, content); this.objects.get(key)!.etag += '-2'; }
  private named(key: string) {
    return this.foldsCase ? [...this.objects.keys()].find((k) => k.toLowerCase() === key.toLowerCase()) ?? key : key;
  }

  text(key: string) {
    const o = this.objects.get(key);
    return o ? new TextDecoder().decode(o.body) : undefined;
  }

  /** SigV4 as the storage works it out, from the method and headers that reached it. */
  private signed(method: string, input: string, headers: Record<string, string>): boolean {
    const [, scope, names = '', signature] = /Credential=[^/]+\/([^,]+), SignedHeaders=([^,]+), Signature=(\w+)/.exec(headers.authorization ?? '') ?? [];
    if (!scope) return false;
    const [, host = '', path = '/', query = ''] = /^https?:\/\/([^/]+)([^?]*)\??(.*)$/.exec(input) ?? [];
    const sent: Record<string, string | undefined> = { ...headers, host };
    const request = [method, path, query.split('&').sort().join('&'), ...names.split(';').map((n) => `${n}:${sent[n] ?? ''}`), '', names, headers['x-amz-content-sha256']].join('\n');
    const toSign = ['AWS4-HMAC-SHA256', headers['x-amz-date'], scope, createHash('sha256').update(request).digest('hex')].join('\n');
    const key = scope.split('/').reduce<string | Buffer>((k, part) => createHmac('sha256', k).update(part).digest(), `AWS4${SECRET}`);
    return createHmac('sha256', key).update(toSign).digest('hex') === signature;
  }

  fetch = async (input: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<Response> => {
    const asked = init.method ?? 'GET';
    if (!this.proxy || !['HEAD', 'GET'].includes(asked) || !this.proxy.files.test(new URL(input).pathname)) return this.origin(input, init);
    this.looking = asked === 'HEAD' || !!init.headers?.range;
    const { range: _r, 'if-match': _m, 'if-none-match': _n, ...headers } = init.headers ?? {};
    const answer = await this.origin(input, { method: 'GET', headers: this.proxy.signs ? { ...headers, 'x-amz-date': 'changed' } : headers });
    this.looking = false;
    const out = new Headers(answer.headers);
    if (this.proxy.age && answer.ok) out.set('age', String(this.proxy.age));
    const own = out.get('etag');
    if (this.proxy.packs && answer.ok && own) {
      out.set('etag', own.replace(/"$/, '-gzip"')); out.set('content-encoding', 'gzip');
      for (const name of ['content-length', 'content-range', 'x-amz-request-id']) out.delete(name);
    }
    return new Response(asked === 'HEAD' ? null : answer.body, { status: answer.status, headers: out });
  };

  private origin = async (input: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<Response> => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    const headers = init.headers ?? {};
    const [, bucket, ...rest] = url.pathname.split('/');
    const asked = rest.length ? rest.map(decodeURIComponent).join('/') : null;
    const key = asked && this.named(this.foldersAsFiles ? asked.replace(/\/$/, '') : asked);
    this.calls.push({ method, key: key || null, ...(headers.range || this.looking ? { look: true as const } : {}) });
    this.hosts.push(url.host);
    const fault = this.faults.findIndex((f) => f(method, key || null));
    if (fault >= 0) {
      this.faults.splice(fault, 1);
      throw new Error('connection reset');
    }
    if (!headers.authorization?.includes(`Credential=${ACCESS}/`)) return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
    if (this.deny) return new Response(method === 'HEAD' ? null : '<Error><Code>InvalidAccessKeyId</Code><Message>no such key</Message></Error>', { status: 403 });
    if (!this.signed(method, input, headers)) return new Response(method === 'HEAD' ? null : '<Error><Code>SignatureDoesNotMatch</Code></Error>', { status: 403 });
    if (decodeURIComponent(bucket ?? '') !== this.bucket) return new Response('<Error><Code>NoSuchBucket</Code></Error>', { status: 404 });

    if (!key) return this.list(url.searchParams);
    if (this.failing.includes(method)) return new Response(null, { status: 500 });
    const obj = (method === 'HEAD' && this.cached?.heads ? this.cached.objects : this.objects).get(key);
    if (method === 'HEAD' || method === 'GET') {
      if (!obj) return new Response(method === 'GET' ? '<Error><Code>NoSuchKey</Code></Error>' : null, { status: 404 });
      if (headers['if-match'] && headers['if-match'] !== `"${obj.etag}"`) return new Response(null, { status: 412 });
      const h: Record<string, string> = { ...(this.etags ? { etag: `"${obj.etag}"` } : {}), 'content-length': String(obj.body.length), 'last-modified': new Date(obj.modified).toUTCString(), 'content-type': obj.contentType };
      for (const [k, v] of Object.entries(obj.meta)) h[`x-amz-meta-${k}`] = v;
      const unpacked = method === 'GET' ? this.packed.get(key) : undefined;
      if (unpacked !== undefined) return new Response(unpacked, { status: 200, headers: { ...h, 'content-encoding': 'gzip' } });
      if (method === 'GET' && headers.range === 'bytes=0-0') {
        if (!obj.body.length) return new Response('<Error><Code>InvalidRange</Code></Error>', { status: 416 });
        return new Response(obj.body.slice(0, 1), { status: 206, headers: { ...h, 'content-length': '1', 'content-range': `bytes 0-0/${obj.body.length}` } });
      }
      return new Response(method === 'GET' ? obj.body : null, { status: 200, headers: h });
    }
    const condition = (held: boolean) => {
      if (held || this.conditions === 'ignore') return this.conditions === 'reject' ? new Response('<Error><Code>NotImplemented</Code></Error>', { status: 501 }) : undefined;
      return new Response(`<Error><Code>${this.conditions === 'reject' ? 'NotImplemented' : 'PreconditionFailed'}</Code></Error>`, { status: this.conditions === 'reject' ? 501 : 412 });
    };
    if (method === 'DELETE') {
      const refused = headers['if-match'] ? condition(!obj || headers['if-match'] === `"${obj.etag}"`) : undefined;
      if (refused) return refused;
      this.objects.delete(key);
      return new Response(null, { status: 204 });
    }
    if (method === 'PUT') {
      if (this.onDisk && [...this.objects.keys()].some((k) => k.startsWith(`${key}/`) || (!k.endsWith('/') && key.startsWith(`${k}/`)))) {
        return this.underFile === 400 ? new Response('<Error><Code>InvalidRequest</Code></Error>', { status: 400 }) : new Response(null, { status: 500 });
      }
      const source = headers['x-amz-copy-source'];
      if (source) {
        const from = source.split('/').slice(2).map(decodeURIComponent).join('/');
        const src = this.objects.get(from);
        if (!src) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
        const refused = headers['if-none-match'] ? condition(!obj) : undefined;
        if (refused) return refused;
        // A single-part object keeps its ETag (its MD5) through a copy; one uploaded in parts does not.
        const etag = src.etag.includes('-', 5) ? `etag-${++this.n}` : src.etag;
        this.objects.set(key, { ...src, etag, ...(this.realDates ? { modified: new Date(Date.now() + this.ahead).toISOString() } : {}) });
        return new Response(`<CopyObjectResult>${this.etags ? `<ETag>&quot;${etag}&quot;</ETag>` : ''}</CopyObjectResult>`, { status: 200 });
      }
      if (headers['if-none-match'] === '*' && obj && !this.foldersAsFiles) return new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412 });
      if (this.ifMatch && headers['if-match'] && headers['if-match'] !== `"${obj?.etag}"`) return new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412 });
      const meta: Record<string, string> = {};
      for (const [k, v] of Object.entries(headers)) if (k.startsWith('x-amz-meta-')) meta[k.slice(11)] = v;
      this.put(key, new Uint8Array(init.body as Uint8Array), meta);
      return new Response(null, { status: 200, headers: this.etags ? { etag: `"${this.objects.get(key)!.etag}"` } : {} });
    }
    return new Response(null, { status: 405 });
  };

  private list(q: URLSearchParams): Response {
    const prefix = q.get('prefix') ?? '';
    const after = q.get('continuation-token') ?? q.get('start-after') ?? '';
    const max = Number(q.get('max-keys') ?? 1000);
    const delimiter = q.get('delimiter');
    // With a delimiter, everything below the next one collapses into its common prefix, as S3 does.
    const entries = new Map<string, boolean>();
    const objects = this.cached?.objects ?? this.objects;
    const shown = (k: string) => !(this.markersWhileEmpty && k.endsWith('/') && [...objects.keys()].some((o) => o !== k && o.startsWith(k)));
    for (const k of [...objects.keys()].filter((k) => k.startsWith(prefix) && shown(k)).sort()) {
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
