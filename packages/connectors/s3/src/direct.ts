/**
 * What goes between a browser and the storage with no byte of it through Canopy.
 *
 * - **An upload** is the platform's: it plans the parts, signs each link with the connection's upload key
 *   and lands the file. This connector only says what the storage takes ({@link S3_DIRECT_UPLOAD}) and
 *   which folder it may write in (`fileSourceRoot`, from `bindS3Context`).
 * - **A read link** is signed here, with the connection's ordinary key.
 *
 * An item is named by its key without the binding's prefix, here and in what the platform lands. The ids
 * this connector lands are whole keys and may outlive a move, so the drive puts the two together
 * (`source-landing.ts`), and names a file to read by where it is now.
 */
import {
  presignSigV4, sourceItemIdRefusal,
  type SourcePresignAnswer, type SourcePresignRequest, type SourceUploadDeclaration,
} from '@substrat-run/contracts';
import type { SourcePresignContext, SourcePresignSampleContext } from '@substrat-run/vertical-host/connectors';
import { clientFor, nowOf, s3Secret, type S3Options, type S3Secret } from './connection.js';

const MiB = 1024 ** 2, GiB = 1024 ** 3;

/**
 * S3's own limits, which every storage this reaches keeps to. `conditionalCreate` is false because not
 * all of them honour `If-None-Match`, and one that ignores it would write over a file that is there: the
 * platform then looks at the name itself, right before it finishes the upload.
 */
export const S3_DIRECT_UPLOAD: SourceUploadDeclaration = {
  limits: { singlePutMaxBytes: 5 * GiB, partMinBytes: 5 * MiB, partMaxBytes: 5 * GiB, maxParts: 10_000, maxObjectBytes: 5 * 1024 * GiB, uniformParts: false },
  conditionalCreate: false,
};

const prefixOf = (ctx: SourcePresignContext): string | null => {
  const prefix = ctx.scope.options.prefix;
  return typeof prefix === 'string' ? prefix : null;
};

/** The storage's host, where a link can be made for it: https on its own port, and no path of its own. */
const linkHost = (secret: S3Secret): string | null => /^https:\/\/([^/:]+)(?::443)?\/*$/i.exec(secret.endpoint ?? '')?.[1]?.toLowerCase() ?? null;

/** Sign a link that reads one file, for as long as asked. Nothing is asked of the storage. */
export async function signS3Read(ctx: SourcePresignContext, request: SourcePresignRequest, options: S3Options = {}): Promise<SourcePresignAnswer> {
  const parsed = s3Secret.safeParse({ ...ctx.secret });
  if (!parsed.success) return { ok: false, refused: 'credential' };
  const secret = parsed.data, prefix = prefixOf(ctx), host = linkHost(secret);
  if (prefix === null || host === null) return { ok: false, refused: 'unsupported' };
  if (sourceItemIdRefusal(request.itemId) !== null) return { ok: false, refused: 'gone' };
  const key = `${prefix}${request.itemId}`, now = nowOf(options).getTime();
  const { url } = await presignSigV4({
    method: 'GET', host, path: `/${secret.bucket}/${key}`, region: secret.region, service: 's3', now,
    query: [['response-content-type', request.respond.contentType], ['response-content-disposition', request.respond.contentDisposition]],
    credentials: { accessKeyId: secret.accessKeyId, secretAccessKey: secret.secretAccessKey },
  }, { expiresInSeconds: request.expiresInSeconds });
  // SigV4 counts in whole seconds.
  const expiresAt = new Date((Math.floor(now / 1000) + request.expiresInSeconds) * 1000).toISOString();
  return { ok: true, resolved: { itemId: request.itemId, path: key, size: null, contentType: null, etag: null }, url, expiresAt };
}

/** How many pages of keys are looked through for a file to try, at most: past the folder markers a tree lists first. */
const SAMPLE_PAGES = 50;

/** Any one file of the binding, for the platform to try a link on. Null when there is none to try. */
export async function sampleS3Item(ctx: SourcePresignSampleContext, options: S3Options = {}): Promise<string | null> {
  const prefix = prefixOf(ctx);
  if (prefix === null) return null;
  const client = clientFor(ctx.fetch, s3Secret.parse({ ...ctx.secret }), options);
  let continuationToken: string | undefined;
  for (let page = 0; page < SAMPLE_PAGES; page++) {
    const listed = await client.list({ prefix, maxKeys: 20, ...(continuationToken ? { continuationToken } : {}) });
    const ids = listed.objects.filter((o) => !o.key.endsWith('/') && o.size > 0).map((o) => o.key.slice(prefix.length));
    const id = ids.find((one) => sourceItemIdRefusal(one) === null);
    if (id) return id;
    if (!listed.truncated || !listed.nextContinuationToken) return null;
    continuationToken = listed.nextContinuationToken;
  }
  return null;
}
