/**
 * An S3 client without an SDK: the handful of calls a file source needs (ListObjectsV2, HEAD, GET,
 * PUT, CopyObject, DELETE), signed with SigV4 over the `fetch` it is handed.
 *
 * Addressing: with no `endpoint` it talks to AWS, virtual-hosted (`<bucket>.s3.<region>.amazonaws.com`),
 * except for a bucket with a dot in its name, which breaks the wildcard certificate and goes
 * path-style. A custom `endpoint` (R2, MinIO, Wasabi, B2) is always path-style
 * (`<endpoint>/<bucket>/<key>`), which every one of them serves.
 *
 * A proxy in front of the storage may turn a HEAD into a GET, and drop or change `Range` and
 * `If-Match` on a read. The signature covers the method and the signed headers, so the storage then
 * refuses the request. Reads therefore send those two unsigned, which SigV4 allows, and never count
 * on their being honoured; an object whose HEAD is refused is asked about with a GET.
 */
import { EGRESS_HEADER } from '@substrat-run/contracts';
import type { FetchLike } from '@substrat-run/kernel';
import { EMPTY_SHA256, encodePath, encodeRfc3986, sha256Hex, signRequest, type S3Credentials } from './sigv4.js';

export interface S3Config extends S3Credentials {
  bucket: string;
  /** `https://<account>.r2.cloudflarestorage.com`, `http://localhost:9000`, … Unset = AWS. */
  endpoint?: string;
}

export interface S3Object {
  key: string;
  size: number;
  /** Without the quotes S3 wraps it in. */
  etag: string;
  /** ISO 8601; `null` when the listing gives no readable date. */
  lastModified: string | null;
}

export interface S3Head {
  size: number;
  etag: string;
  lastModified: string | null;
  contentType: string | null;
  /** The `x-amz-meta-*` headers asked for, by the name after the prefix. */
  meta: Record<string, string>;
}

/** S3 answering with an error: a definite answer about the request (bad key, no bucket, denied). */
export class S3Error extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'S3Error';
  }
}

/**
 * The platform refused the call before it left: the host is not among the ones this app declares
 * (`substrat.outbound`). The storage was never asked, so this is neither an {@link S3Error} nor a
 * word about the key. It carries no `status`: the platform reads one off a throw as the provider's
 * own answer, and a 403 as final.
 */
export class EgressRefusedError extends Error {
  constructor(readonly host: string, answered: number) {
    super(answered === 403
      ? `Canopy may not connect to ${host} yet. The request was stopped before it left Canopy, so the storage was never asked.`
      : `Canopy’s platform held back the request to ${host} (${answered}), so the storage was never asked.`);
    this.name = 'EgressRefusedError';
  }
}

/**
 * An answer S3 does not give: a proxy, tunnel, firewall or login page in front of the storage, or
 * an endpoint that is not an S3 address. Like {@link EgressRefusedError} it says nothing about the
 * key, and carries the HTTP status as `answered` so the platform does not take it for the storage's.
 */
export class NotStorageError extends Error {
  constructor(readonly answered: number, message = unreachableText(answered) ?? `The answer (${answered}) did not come from the storage but from something in front of it, such as a proxy, tunnel or firewall. Check that, and that the endpoint is the S3 address. This says nothing about the key.`) {
    super(message);
    this.name = 'NotStorageError';
  }
}

/**
 * The statuses a gateway or tunnel answers when it cannot reach what sits behind it: 502 and 504 from
 * any proxy, 521–523 and 530 from Cloudflare (origin down, refused, unreachable, or the tunnel gone).
 */
const UNREACHABLE = new Set([502, 504, 521, 522, 523, 530]);
/** Plain words for those answers, or null for any other status. */
export function unreachableText(status: number): string | null {
  return UNREACHABLE.has(status)
    ? `The storage cannot be reached (its address answered ${status}). The tunnel, or the NAS or server in front of it, is probably down. Nothing is wrong with the key.`
    : null;
}

/** The codes that say the credential or the bucket is wrong, not that the request was unlucky. */
export const CREDENTIAL_CODES = new Set([
  'AccessDenied',
  'InvalidAccessKeyId',
  'SignatureDoesNotMatch',
  'NoSuchBucket',
  'InvalidBucketName',
  'AuthorizationHeaderMalformed',
  'PermanentRedirect',
  'InvalidToken',
  'ExpiredToken',
]);

export interface ListInput {
  prefix?: string;
  /** Resume strictly after this key: a cursor that survives a lost continuation token. */
  startAfter?: string;
  continuationToken?: string;
  maxKeys?: number;
  delimiter?: string;
}

export interface ListResult {
  objects: S3Object[];
  prefixes: string[];
  truncated: boolean;
  nextContinuationToken?: string;
}

/**
 * Any 2xx can be a login page's, so a write resolves only on a sign that the storage answered: a
 * `CopyObjectResult`, an ETag and no body for a PUT, a 204 for a DELETE. An answer without its sign
 * is not refused for that: the bucket is asked, and only what it does not confirm is a
 * {@link NotStorageError}, which is retried.
 */
export interface S3Client {
  list(input: ListInput): Promise<ListResult>;
  /**
   * `metaKeys`: the `x-amz-meta-*` names to read back (a response's headers can only be asked by name).
   * A refused HEAD says nothing about the object, so a GET of its first byte is asked instead. `null`
   * is only ever an answer of "not there"; when neither can tell, this throws.
   */
  head(key: string, metaKeys?: string[]): Promise<S3Head | null>;
  /**
   * `ifMatch`: only the object with this ETag. Changed since (412) reads as `null`, as gone does: an
   * object that grew after its listing is never buffered past the size the listing was checked at.
   * `size` and `lastModified`: what the listing said. With `size`, an answer that is not confirmed as
   * that object ({@link isListed}) is never returned: it throws a {@link NotStorageError}.
   */
  get(key: string, ifMatch?: string, size?: number, lastModified?: string | null): Promise<Uint8Array | null>;
  /**
   * `ifNoneMatch` makes it create-only; a taken key throws an {@link S3Error} with status 412.
   * `ifMatch`: only over the object with this ETag, on a server that honours it on a PUT. Not all do.
   */
  put(key: string, body: Uint8Array, opts?: { contentType?: string; ifNoneMatch?: boolean; ifMatch?: string; meta?: Record<string, string> }): Promise<{ etag: string | null }>;
  /**
   * `size`: the source's, to find the copy by when the answer does not say that it was made.
   * `ifNoneMatch` makes it create-only, on a server that honours it on a copy. Not all do.
   * Answers the copy's ETag, which is not the source's for one uploaded in parts, where it is given.
   */
  copy(from: string, to: string, size: number, opts?: { ifNoneMatch?: boolean }): Promise<string | null>;
  /** `ifMatch`: only the object with this ETag, on a server that honours it on a DELETE. Not all do. */
  delete(key: string, ifMatch?: string): Promise<void>;
}

const unquote = (etag: string) => etag.replace(/^(W\/)?"|"$/g, '');

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
    e[0] === '#' ? String.fromCodePoint(e[1]?.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENTITIES[e.toLowerCase()]!,
  );
}

/** The text of every `<tag>` directly inside `xml`, in order. S3's XML has no attributes we read. */
function all(xml: string, tag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g');
  for (let m = re.exec(xml); m; m = re.exec(xml)) out.push(m[1]!);
  return out;
}
const one = (xml: string, tag: string) => all(xml, tag)[0];

const isoOrNull = (date: string | null | undefined) => {
  const at = Date.parse(date ?? '');
  return Number.isNaN(at) ? null : new Date(at).toISOString();
};

export function parseListResult(xml: string): ListResult {
  const objects = all(xml, 'Contents').map((c) => ({
    key: decodeXml(one(c, 'Key') ?? ''),
    size: Number(one(c, 'Size') ?? 0),
    etag: unquote(decodeXml(one(c, 'ETag') ?? '')),
    lastModified: isoOrNull(one(c, 'LastModified')),
  }));
  const prefixes = all(xml, 'CommonPrefixes').map((p) => decodeXml(one(p, 'Prefix') ?? ''));
  const token = one(xml, 'NextContinuationToken');
  return { objects, prefixes, truncated: one(xml, 'IsTruncated') === 'true', ...(token ? { nextContinuationToken: decodeXml(token) } : {}) };
}

/** What a person can do about an S3 code. The code itself is always kept in the text. */
function explain(code: string, status: number, body: string): string {
  switch (code) {
    case 'InvalidAccessKeyId': return 'The storage does not know this access key ID';
    case 'SignatureDoesNotMatch': return 'The secret access key does not match the access key ID, or a proxy changed the request on its way';
    case 'AccessDenied': return 'The storage does not allow this key to do this in the bucket';
    case 'NoSuchBucket': return 'The storage has no bucket with this name';
    case 'AuthorizationHeaderMalformed':
    case 'PermanentRedirect': {
      const region = one(body, 'Region') ?? '';
      return /^[a-z0-9-]{1,64}$/.test(region) ? `The region is wrong: the storage expects ${region}` : 'The region or endpoint is not the one this bucket is in';
    }
    case 'RequestTimeTooSkewed': return 'The storage’s clock is too far from the real time, so it refuses every request';
    default: return `The storage answered ${status}`;
  }
}

/**
 * The error in an S3 answer's XML, or `null` when the body is not S3's. The server's own message is
 * left out: some repeat the key ID or the signature in it.
 */
function s3ErrorOf(status: number, body: string): S3Error | null {
  const code = /<Error[\s>]/.test(body) ? decodeXml(one(body, 'Code') ?? '').trim() : '';
  return /^[A-Za-z0-9._-]{1,64}$/.test(code) ? new S3Error(status, code, `${explain(code, status, body)} (${code}).`) : null;
}

/**
 * Where a bucket is addressed: the scheme, the host as `fetch` sends it, the path the endpoint itself
 * carries, and whether the bucket goes in the path. `options.pathStyle` forces it there, as a presigned
 * link declared `urlStyle: 'path'` needs.
 */
export function s3Address(config: Pick<S3Config, 'bucket' | 'endpoint' | 'region'>, options: { pathStyle?: boolean } = {}) {
  const custom = config.endpoint?.replace(/\/+$/, '');
  const pathStyle = options.pathStyle || !!custom || config.bucket.includes('.');
  const origin = custom ?? (pathStyle ? `https://s3.${config.region}.amazonaws.com` : `https://${config.bucket}.s3.${config.region}.amazonaws.com`);
  // `scheme://host[:port]` and whatever path the endpoint itself carries (`URL` is not assumed).
  const [, scheme = 'https', authority = '', endpointPath = ''] = /^(https?):\/\/([^/]+)(\/.*)?$/i.exec(origin) ?? [];
  // `fetch` sends the Host in lower case and without a default port, so the signed host must be too.
  const host = authority.toLowerCase().replace(scheme.toLowerCase() === 'https' ? /:443$/ : /:80$/, '');
  return { scheme: scheme.toLowerCase(), host, endpointPath: endpointPath.replace(/\/+$/, ''), pathStyle };
}

export function createS3Client(opts: { config: S3Config; fetch: FetchLike; now?: () => Date }): S3Client {
  const { config } = opts;
  const now = () => (opts.now ? opts.now() : new Date());
  const { scheme, host, endpointPath, pathStyle } = s3Address(config);
  const site = `${scheme}://${host}`;
  /** The bucket's own path prefix on this origin. */
  const base = `${endpointPath}${pathStyle ? `/${encodeRfc3986(config.bucket)}` : ''}`;

  async function send(method: string, key: string | null, init: { query?: Record<string, string>; headers?: Record<string, string>; unsigned?: Record<string, string>; body?: Uint8Array } = {}) {
    const path = key === null ? `${base}/` : `${base}/${encodePath(key)}`;
    const query = init.query ?? {};
    const payloadHash = init.body ? await sha256Hex(init.body) : EMPTY_SHA256;
    const headers = await signRequest({ method, host, path: path || '/', query, headers: init.headers ?? {}, payloadHash, credentials: config, now: now() });
    const qs = Object.keys(query).length ? `?${Object.entries(query).map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join('&')}` : '';
    return opts.fetch(`${site}${path || '/'}${qs}`, { method, headers: { ...headers, ...init.unsigned }, ...(init.body ? { body: init.body } : {}) });
  }

  type Response = Awaited<ReturnType<FetchLike>>;
  const header = (res: Response, name: string) => res.headers?.get(name) ?? null;

  /** Why a request failed, read in the order that can tell: the platform's mark, then S3's XML. */
  async function failure(res: Response, method: string): Promise<Error> {
    // A HEAD has no body, and only the platform may set this header: it strips it from any other answer.
    const body = method === 'HEAD' ? '' : await res.text();
    if (header(res, EGRESS_HEADER) === 'refused') {
      const asked = host.replace(/:\d+$/, '');
      let refused = asked;
      try {
        const named = (JSON.parse(body) as { host?: unknown } | null)?.host;
        if (typeof named === 'string' && /^[a-z0-9.-]{1,253}$/i.test(named)) refused = named.toLowerCase();
      } catch { /* no body to name it: the host this client asks */ }
      // Another host than the one asked: the first one answered, with a redirect `fetch` followed.
      if (refused !== asked) return new NotStorageError(res.status, `${asked} sent Canopy on to ${refused}, so something in front of the storage, such as a login page, answered instead of it. This says nothing about the key.`);
      return new EgressRefusedError(asked, res.status);
    }
    if (method === 'HEAD') return new S3Error(res.status, `HTTP${res.status}`, unreachableText(res.status) ?? `The storage’s address answered ${res.status} without a reason.`);
    return s3ErrorOf(res.status, body)
      // A create-only write's 412 is the answer itself, whether or not a body explains it.
      ?? (res.status === 412 ? new S3Error(412, 'PreconditionFailed', 'The storage answered 412 (PreconditionFailed).') : new NotStorageError(res.status));
  }
  /** The ending a proxy that packs an answer may give its ETag: `"abc"` goes out as `"abc-gzip"`. */
  const PACKED = /--?(gzip|br|zstd|deflate)$/;
  /** Is the answer's ETag `etag`, the object's own, as it is or marked as packed on a packed answer? */
  function hasTag(res: Response, etag: string): boolean {
    const own = unquote(header(res, 'etag') ?? '');
    return own === etag || (!!header(res, 'content-encoding') && PACKED.test(own) && own.replace(PACKED, '') === etag);
  }
  /** Gone is S3's `NoSuchKey`, never a bare 404: a tunnel whose service is down answers that too. */
  const isGone = (e: Error) => e instanceof S3Error && e.code === 'NoSuchKey';

  /**
   * Is this 200 the listed object, and not a login page? One sign will do, since a server may leave any
   * header out. The size alone can't refuse: `fetch` unpacks a gzipped object, so its bytes outnumber
   * the listed ones. Then the ETag or the date says so, or else the headers of the packed answer do. A
   * login page may be packed too, so that alone is no sign.
   */
  function isListed(res: Response, length: number, object: { etag?: string; size: number; lastModified?: string | null }): boolean {
    if (length === object.size) return true;
    if (unquote(header(res, 'etag') ?? '') && object.etag) return hasTag(res, object.etag);
    // The header has whole seconds, the listing may have more.
    const at = Date.parse(header(res, 'last-modified') ?? '');
    if (object.lastModified && Math.abs(at - Date.parse(object.lastModified)) < 1000) return true;
    return !!header(res, 'content-encoding') && (header(res, 'content-length') === String(object.size) || !!header(res, 'x-amz-request-id'));
  }

  /** The object as S3 itself lists it, in one request: the key sorts before any other it begins. */
  const listed = async (key: string) => (await client.list({ prefix: key, maxKeys: 1 })).objects.find((o) => o.key === key);

  const metaOf = (res: Response, names: string[]) => {
    const meta: Record<string, string> = {};
    for (const name of names) {
      const value = header(res, `x-amz-meta-${name}`);
      if (value !== null) meta[name] = value;
    }
    return meta;
  };
  /** Leave a body unread: a proxy that dropped the `Range` sends the whole object. */
  const drop = (res: Response) => (res as { body?: { cancel?: () => Promise<void> } | null }).body?.cancel?.().catch(() => undefined);

  /** What a HEAD says, from a GET of as little as possible. */
  async function look(key: string, metaKeys: string[]): Promise<S3Head | null> {
    let res = await send('GET', key, { unsigned: { range: 'bytes=0-0' } });
    // An empty object has no first byte.
    if (res.status === 416) { await drop(res); res = await send('GET', key); }
    if (!res.ok) {
      const e = await failure(res, 'GET');
      if (isGone(e)) return null;
      throw e;
    }
    await drop(res);
    if (Number(header(res, 'age') ?? 0) > 0) {
      throw new NotStorageError(res.status, 'Something in front of the storage, such as a proxy, answered with an earlier copy of this file, so Canopy could not check it. Turn caching off there for the storage’s address.');
    }
    let etag = unquote(header(res, 'etag') ?? '');
    const lastModified = isoOrNull(header(res, 'last-modified')), packed = !!header(res, 'content-encoding');
    // An ETag that may be the packed answer's own: the listing has the object's.
    const told = packed && PACKED.test(etag) ? null : /\/(\d+)$/.exec(header(res, 'content-range') ?? '')?.[1]
      ?? (res.status === 206 || packed ? null : header(res, 'content-length'));
    let size = told === null ? NaN : Number(told);
    if (Number.isNaN(size)) {
      // Packed on its way: only the listing has the object's own size, and it must be of this version.
      const object = await listed(key);
      if (!object || (etag && object.etag && !hasTag(res, object.etag))) throw new NotStorageError(res.status, 'The storage gave two different answers about this file; trying again');
      size = object.size;
      if (object.etag) etag = object.etag;
    }
    return { size, etag, lastModified, contentType: header(res, 'content-type'), meta: metaOf(res, metaKeys) };
  }
  /** Learned from the first refused HEAD, so that the rest cost one request each. */
  let headRefused = false;

  const client: S3Client = {
    async list(input) {
      const query: Record<string, string> = { 'list-type': '2' };
      if (input.prefix) query.prefix = input.prefix;
      if (input.startAfter) query['start-after'] = input.startAfter;
      if (input.continuationToken) query['continuation-token'] = input.continuationToken;
      if (input.maxKeys) query['max-keys'] = String(input.maxKeys);
      if (input.delimiter) query.delimiter = input.delimiter;
      const res = await send('GET', null, { query });
      if (!res.ok) throw await failure(res, 'GET');
      const body = await res.text();
      // A login page answers 200 as well, and must not read as an empty bucket.
      if (!/<ListBucketResult[\s/>]/.test(body)) throw new NotStorageError(res.status);
      return parseListResult(body);
    },

    async head(key, metaKeys = []) {
      if (headRefused) return look(key, metaKeys);
      const res = await send('HEAD', key);
      if (res.status === 404) return null;
      if (!res.ok) {
        const e = await failure(res, 'HEAD');
        // The platform's own refusal, a busy storage and one that is down are no reason to ask more.
        if (!(e instanceof S3Error) || e.status >= 500 || e.status === 429) throw e;
        headRefused = true;
        return look(key, metaKeys);
      }
      return {
        size: Number(header(res, 'content-length') ?? 0),
        etag: unquote(header(res, 'etag') ?? ''),
        lastModified: isoOrNull(header(res, 'last-modified')),
        contentType: header(res, 'content-type'),
        meta: metaOf(res, metaKeys),
      };
    },

    async get(key, ifMatch, size, lastModified) {
      const res = await send('GET', key, ifMatch ? { unsigned: { 'if-match': `"${ifMatch}"` } } : {});
      if (res.status === 412) return null;
      if (!res.ok) {
        const e = await failure(res, 'GET');
        if (isGone(e)) return null;
        throw e;
      }
      // The condition may never have reached the storage, so the answer's own ETag has the last word.
      if (ifMatch && unquote(header(res, 'etag') ?? '') && !hasTag(res, ifMatch)) {
        await drop(res);
        // Changed since it was listed, or a login page with an ETag of its own.
        if (header(res, 'x-amz-request-id')) return null;
        const now = await listed(key);
        if (now?.etag && hasTag(res, now.etag)) return null;
        throw new NotStorageError(res.status);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (size !== undefined && !isListed(res, bytes.length, { etag: ifMatch, size, lastModified })) throw new NotStorageError(res.status);
      return bytes;
    },

    async put(key, body, o = {}) {
      const headers: Record<string, string> = {};
      if (o.contentType) headers['content-type'] = o.contentType;
      if (o.ifNoneMatch) headers['if-none-match'] = '*';
      if (o.ifMatch) headers['if-match'] = `"${o.ifMatch}"`;
      for (const [k, v] of Object.entries(o.meta ?? {})) headers[`x-amz-meta-${k}`] = v;
      const res = await send('PUT', key, { headers, body });
      if (!res.ok) throw await failure(res, 'PUT');
      const etag = unquote(header(res, 'etag') ?? '');
      if (etag && !(await res.text()).trim()) return { etag };
      // No sign of the storage. The metadata tells this write from what was there before; without
      // any, the key and size must do.
      const meta = Object.entries(o.meta ?? {});
      if (meta.length) {
        const head = await client.head(key, meta.map(([k]) => k));
        if (head && meta.every(([k, v]) => head.meta[k] === v)) return { etag: head.etag || null };
      } else {
        const object = await listed(key);
        if (object?.size === body.length) return { etag: object.etag || null };
      }
      throw new NotStorageError(res.status);
    },

    async copy(from, to, size, o = {}) {
      const res = await send('PUT', to, { headers: { 'x-amz-copy-source': `/${encodeRfc3986(config.bucket)}/${encodePath(from)}`, ...(o.ifNoneMatch ? { 'if-none-match': '*' } : {}) } });
      if (!res.ok) throw await failure(res, 'PUT');
      // CopyObject can answer 200 and still have failed: the error is in the body.
      const body = await res.text();
      if (/<Error[\s>]/.test(body)) throw s3ErrorOf(500, body) ?? new S3Error(500, 'InternalError', 'The storage could not copy the object (InternalError).');
      if (/<CopyObjectResult[\s/>]/.test(body)) return unquote((/<ETag>([^<]*)<\/ETag>/.exec(body)?.[1] ?? '').replace(/&quot;|&#34;/g, '"')) || null;
      const copy = await listed(to);
      if (copy?.size !== size) throw new NotStorageError(res.status);
      return copy.etag || null;
    },

    async delete(key, ifMatch) {
      const res = await send('DELETE', key, ifMatch ? { headers: { 'if-match': `"${ifMatch}"` } } : {});
      // S3 answers 204 for a key that was never there, so a repeat is harmless.
      if (res.status === 204) return;
      if (res.ok) {
        if ((await listed(key)) && (await client.head(key))) throw new NotStorageError(res.status);
        return;
      }
      const e = await failure(res, 'DELETE');
      if (!isGone(e)) throw e;
    },
  };
  return client;
}
