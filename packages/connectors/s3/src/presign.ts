/**
 * What the platform needs from this connector to send a file from the browser straight into the bucket
 * (substrat#4315, `docs/rfc/source-item-presign.md` §5, §18): where a binding is fenced
 * ({@link s3SourceRoot}), the key it signs uploads with, the bucket's limits, and the two read hooks
 * a `presign` role brings with it.
 *
 * **Two keys.** The platform signs every upload part with a key no app code is handed (`injectAs:
 * { as: 'sigv4' }`), and it never injects such a key into the connector's own requests. The sync, the
 * writes Canopy sends and read links are signed here, with the connection's ordinary key. One field
 * cannot be both, so the upload key has fields of its own ({@link S3_UPLOAD_KEY_FIELDS}). They are
 * optional: a connection made before them works as it did, and takes no browser upload until someone
 * types the upload key (the same key pair is fine, a key with only the upload rights is better).
 */
import {
  fileSourceRoot,
  presignSigV4,
  type FileSourceRoot,
  type ProviderUploadLimits,
  type SourcePresignAnswer,
  type SourcePresignRequest,
} from '@substrat-run/contracts';
import type { FetchLike } from '@substrat-run/kernel';
import { s3Address } from './client.js';
import { clientFor, s3Secret, type S3Options } from './connection.js';

/** The credential fields of the upload key, named in `presign.signing`. Never handed to this code. */
export const S3_UPLOAD_KEY_FIELDS = { accessKeyId: 'uploadAccessKeyId', secretAccessKey: 'uploadSecretAccessKey' } as const;

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

/**
 * S3's own limits (AWS's "Amazon S3 multipart upload limits"): a single PUT up to 5 GiB, parts of
 * 5 MiB to 5 GiB, at most 10 000 of them. `uniformParts`, because R2 refuses a multipart upload whose
 * parts (all but the last) differ in size; the platform plans them equal anyway.
 */
export const S3_UPLOAD_LIMITS: ProviderUploadLimits = {
  singlePutMaxBytes: 5 * GiB,
  partMinBytes: 5 * MiB,
  partMaxBytes: 5 * GiB,
  maxParts: 10_000,
  maxObjectBytes: 5 * 1024 * GiB,
  uniformParts: true,
};

/**
 * `false`: not every server this connector reaches honours `If-None-Match: *` on a PUT and on
 * CompleteMultipartUpload (a NAS, an older MinIO), and one that rejects the header would refuse every
 * upload. The platform then plans every file as parts and looks at the name once more just before it
 * completes; the connection's page states the moment that leaves.
 */
export const S3_CONDITIONAL_CREATE = false;

/**
 * The fence the platform keeps uploads (and read links) inside: the bucket and the bound prefix, with no
 * slash at either end. Undefined when the bucket or the prefix is outside the platform's grammar (a
 * legacy bucket name in capitals, say): such a binding stays bound and syncs as before, and takes no
 * upload, rather than having its next `bind` refused.
 */
export function s3SourceRoot(bucket: string, prefix: string): FileSourceRoot | undefined {
  const parsed = fileSourceRoot.safeParse({ bucket, prefix: prefix.replace(/^\/+|\/+$/g, '') });
  return parsed.success ? parsed.data : undefined;
}

/** A read link lives at most this long, whatever is asked (the platform caps it at five minutes too). */
const MAX_LINK_SECONDS = 300;

/**
 * Sign a read link for one object, path-style as the declaration says (`urlStyle: 'path'`), with the
 * type and disposition the platform chose bound into it. Signing needs no network, so `fetch` is not
 * used and `resolved` carries no size or ETag. Item ids are object keys (see `files.ts`).
 */
export async function signS3ReadLink(
  secret: Readonly<Record<string, string>>,
  request: SourcePresignRequest,
  now: () => Date = () => new Date(),
): Promise<SourcePresignAnswer> {
  const parsed = s3Secret.safeParse({ ...secret });
  if (!parsed.success) return { ok: false, refused: 'credential' };
  const config = parsed.data;
  const { scheme, host, endpointPath } = s3Address(config, { pathStyle: true });
  // The platform judges a link to be https; a plain-http endpoint (a test server) gets none.
  if (scheme !== 'https') return { ok: false, refused: 'unsupported' };
  const at = now();
  const expiresInSeconds = Math.max(1, Math.min(MAX_LINK_SECONDS, Math.floor(request.expiresInSeconds)));
  const signed = await presignSigV4({
    method: 'GET',
    host,
    path: `${endpointPath}/${config.bucket}/${request.itemId}`,
    query: [
      ['response-content-type', request.respond.contentType],
      ['response-content-disposition', request.respond.contentDisposition],
    ],
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    region: config.region,
    service: 's3',
    now: at.getTime(),
  }, { expiresInSeconds });
  return {
    ok: true,
    resolved: { itemId: request.itemId, path: request.itemId, size: null, contentType: null, etag: null },
    url: signed.url,
    expiresAt: new Date(at.getTime() + expiresInSeconds * 1000).toISOString(),
  };
}

/** Keys one sample lists: enough to step over a few folder markers. */
const SAMPLE_KEYS = 20;
/** Pages read before giving up on a sample: 20 keys a page, so a prefix of 1000 folder markers and no file. */
const SAMPLE_PAGES = 50;

/**
 * One file under the binding's prefix for the platform's header check, or `null` when there is none
 * yet. A zero-byte `name/` marker is a folder, not a file.
 */
export async function sampleS3Item(
  secret: Readonly<Record<string, string>>,
  options: Record<string, unknown>,
  fetch: FetchLike,
  config: S3Options = {},
): Promise<string | null> {
  const prefix = typeof options.prefix === 'string' ? options.prefix : '';
  // A refusal of the key is thrown as the sync throws it: "no sample" would read as "nothing here yet".
  const client = clientFor(fetch, s3Secret.parse({ ...secret }), config);
  // Folder markers can fill a page (`docs/00/` … `docs/19/` before `docs/z.pdf`): read on until a file, or the end.
  let continuationToken: string | undefined;
  for (let page = 0; page < SAMPLE_PAGES; page++) {
    const listed = await client.list({ prefix, maxKeys: SAMPLE_KEYS, ...(continuationToken ? { continuationToken } : {}) });
    const file = listed.objects.find((o) => !o.key.endsWith('/'));
    if (file) return file.key;
    if (!listed.truncated || !listed.nextContinuationToken) return null;
    continuationToken = listed.nextContinuationToken;
  }
  return null;
}
