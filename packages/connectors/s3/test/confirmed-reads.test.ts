/** A download counts only when the answer is confirmed as the listed object, whatever the server leaves out. */
import { describe, expect, it } from 'vitest';
import { createS3Client, NotStorageError } from '../src/client.js';
import { ACCESS, BUCKET, ENDPOINT, SECRET } from './fake-s3.js';

const DATE = '2026-10-01T08:00:00.250Z', HTTP_DATE = new Date(DATE).toUTCString();
/** GET a listed 4-byte object whose answer is `body` with these headers. */
const get = (body: string, headers: Record<string, string>, etag?: string, size = 4) =>
  createS3Client({ config: { bucket: BUCKET, accessKeyId: ACCESS, secretAccessKey: SECRET, region: 'auto', endpoint: ENDPOINT }, fetch: (async () => new Response(body, { headers })) as never })
    .get('a.txt', etag, size, DATE);

describe.each([['no ETag in the listing', undefined], ['an ETag in the listing', 'tag']])('with %s', (_what, etag) => {
  it.each<[string, string, Record<string, string>]>([
    ['the listed size', 'text', {}],
    ['the listed date on a gzipped object', 'unpacked text', { 'last-modified': HTTP_DATE }],
    ['the packed length on a gzipped object', 'unpacked text', { 'content-encoding': 'gzip', 'content-length': '4' }],
    ['S3\u2019s request id on a gzipped object', 'unpacked text', { 'content-encoding': 'gzip', 'x-amz-request-id': 'r1' }],
  ])('%s confirms the answer', async (_sign, body, headers) => {
    expect(new TextDecoder().decode((await get(body, headers, etag))!)).toBe(body);
  });

  it.each<[string, Record<string, string>]>([
    ['plain', {}],
    ['with its own ETag and date', { etag: '"page"', 'last-modified': new Date('2026-12-01T00:00:00Z').toUTCString() }],
    ['gzipped', { 'content-encoding': 'gzip', 'content-length': '900' }],
  ])('a login page (%s) is never returned, not even for an empty object', async (_kind, headers) => {
    await expect(get('<title>Sign in</title>', headers, etag)).rejects.toBeInstanceOf(NotStorageError);
    await expect(get('<title>Sign in</title>', headers, etag, 0)).rejects.toBeInstanceOf(NotStorageError);
  });
});

it.each([['"tag-gzip"', 'gzip'], ['W/"tag-gzip"', 'gzip'], ['"tag-br"', 'br'], ['"tag-zstd"', 'zstd'], ['"tag--gzip"', 'gzip']])('an ETag a proxy marked as packed (%s) is still the listed one, with or without S3\u2019s request id', async (etag, encoding) => {
  for (const id of [{}, { 'x-amz-request-id': 'r1' }] as Record<string, string>[]) {
    for (const body of ['text', 'unpacked text']) expect(await get(body, { etag, 'content-encoding': encoding, ...id }, 'tag')).toHaveLength(body.length);
  }
});

it.each<[string, Record<string, string>]>([
  ['not packed', { etag: '"tag-gzip"' }],
  ['packed, of another version', { etag: '"other-gzip"', 'content-encoding': 'gzip' }],
  ['packed, with an ending no packing gives', { etag: '"tag-2"', 'content-encoding': 'gzip' }],
])('an ETag that only looks like the listed one is another: %s', async (_what, headers) => {
  expect(await get('text', { ...headers, 'x-amz-request-id': 'r1' }, 'tag')).toBeNull();
});

it('the listed ETag confirms a gzipped object, and another one refuses it', async () => {
  expect(await get('unpacked text', { etag: '"tag"' }, 'tag')).toHaveLength(13);
  await expect(get('unpacked text', { etag: '"other"', 'last-modified': HTTP_DATE }, 'tag')).rejects.toBeInstanceOf(NotStorageError);
});
