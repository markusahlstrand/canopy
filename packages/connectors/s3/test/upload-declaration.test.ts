/**
 * Browser uploads (substrat#4315): what the connector declares for the platform to sign and make them,
 * and that the connector's own calls keep their own key.
 */
import { describe, expect, it } from 'vitest';
import { defineConnectors } from '@substrat-run/vertical-host/connectors';
import { credentialBindingProblems, verticalConnectorDeclaration, planSourceUpload, sourceUploadKey } from '@substrat-run/contracts';
import { S3_VERTICAL_PROVIDER } from '../src/vertical.js';
import { S3_UPLOAD_KEY_FIELDS, S3_UPLOAD_LIMITS, s3SourceRoot, signS3ReadLink } from '../src/presign.js';
import { world } from './world.js';
import { ACCESS, BUCKET, SECRET } from './fake-s3.js';

const declaration = () => defineConnectors({ [S3_VERTICAL_PROVIDER]: world().def }).declarations()[0]!;

describe('the declaration', () => {
  it('passes the platform\'s own checks: presign with a held key, upload signed with another', () => {
    const d = verticalConnectorDeclaration.parse(declaration());
    expect(d.presign).toEqual({ scheme: 's3-sigv4', urlStyle: 'path', signing: { accessKeyId: 'uploadAccessKeyId', secretAccessKey: 'uploadSecretAccessKey', region: 'region' } });
    expect(d.upload).toEqual({ limits: S3_UPLOAD_LIMITS, conditionalCreate: false });
    // D-81 at push: every secret field names where it may go; the signed ones go nowhere.
    expect(credentialBindingProblems(d.provider, d.fields, [])).toEqual([]);
  });

  it('keeps the ordinary key the code holds, and adds the upload key as optional fields no code is handed', () => {
    const fields = Object.fromEntries(declaration().fields.map((f) => [f.key, f]));
    // What a connection made before this holds is unchanged: nothing to type again.
    for (const key of ['endpoint', 'bucket', 'accessKeyId', 'secretAccessKey', 'region']) expect(fields[key]?.injectAs).toBeUndefined();
    expect(fields.secretAccessKey).toMatchObject({ secret: true, sentTo: { hosts: [] } });
    expect(fields.endpoint).toMatchObject({ reaches: true });
    for (const key of Object.values(S3_UPLOAD_KEY_FIELDS)) {
      expect(fields[key]).toMatchObject({ secret: true, optional: true, sentTo: { hosts: [] }, injectAs: { as: 'sigv4' } });
    }
  });

  it('plans a 1 GB file in equal 16 MiB parts within S3\'s limits, and refuses one past the platform\'s ceiling', () => {
    const plan = planSourceUpload(1024 ** 3, S3_UPLOAD_LIMITS, undefined, { singlePut: false });
    expect(plan).toEqual({ plan: { kind: 'multipart', partSize: 16 * 1024 ** 2, partCount: 64 } });
    expect(planSourceUpload(51 * 1024 ** 3, S3_UPLOAD_LIMITS)).toEqual({ refused: 'too-large' });
  });
});

describe('bind', () => {
  it('stores the fence the platform keeps uploads in: the bucket and the prefix, with no slashes', async () => {
    const w = world();
    await w.bind('photos/2026');
    expect(w.ctx.scope.options).toMatchObject({ prefix: 'photos/2026/', fileSourceRoot: { bucket: BUCKET, prefix: 'photos/2026' } });
    await w.bind('');
    expect(w.ctx.scope.options.fileSourceRoot).toEqual({ bucket: BUCKET, prefix: '' });
    // The platform builds every key inside it, as the sync reads them.
    expect(sourceUploadKey({ prefix: 'photos/2026' }, 'Trips', 'film.mp4')).toBe('photos/2026/Trips/film.mp4');
  });

  it('a bucket outside the platform\'s grammar still binds and syncs, and takes no upload', async () => {
    const w = world();
    (w.ctx as { secret: Record<string, unknown> }).secret = { ...w.ctx.secret, bucket: 'Legacy_Bucket' };
    w.s3.bucket = 'Legacy_Bucket';
    w.s3.put('a.txt', 'one');
    await w.bind('');
    expect(w.ctx.scope.options).not.toHaveProperty('fileSourceRoot');
    await w.sweepAll();
    expect(w.drive.get('a.txt')?.content).toBe('one');
    expect(s3SourceRoot('family', 'a/../b')).toBeUndefined();
  });
});

describe('read links (the presign role the upload rides on)', () => {
  const secret = { bucket: BUCKET, accessKeyId: ACCESS, secretAccessKey: SECRET, region: 'eu-west-1', endpoint: 'https://files.example.com' };
  const request = { itemId: 'photos/a b+%.pdf', method: 'GET' as const, expiresInSeconds: 900, respond: { contentType: 'application/pdf', contentDisposition: 'attachment; filename="a.pdf"' } };

  it('signs one GET, path-style, the response headers bound, at most five minutes, and never says the secret', async () => {
    const answer = await signS3ReadLink(secret, request, () => new Date('2026-12-26T10:00:00Z'));
    if (!answer.ok) throw new Error('refused');
    const url = new URL(answer.url);
    expect(url.host).toBe('files.example.com');
    expect(url.pathname).toBe(`/${BUCKET}/photos/a%20b%2B%25.pdf`);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(url.searchParams.get('response-content-type')).toBe('application/pdf');
    expect(url.searchParams.get('X-Amz-Credential')).toMatch(/^AKIDTEST\/20261226\/eu-west-1\/s3\/aws4_request$/);
    expect(answer.expiresAt).toBe('2026-12-26T10:05:00.000Z');
    expect(answer.resolved).toMatchObject({ itemId: request.itemId, path: request.itemId });
    expect(JSON.stringify(answer)).not.toContain(SECRET);
  });

  it('gives a plain-http endpoint no link, and an incomplete credential none either', async () => {
    expect(await signS3ReadLink({ ...secret, endpoint: 'http://files.example.com' }, request)).toEqual({ ok: false, refused: 'unsupported' });
    expect(await signS3ReadLink({ bucket: BUCKET }, request)).toEqual({ ok: false, refused: 'credential' });
  });

  it('samples a file under the prefix for the header check, stepping over folder markers', async () => {
    const w = world();
    w.s3.put('docs/', '');
    w.s3.put('docs/sub/', '');
    w.s3.put('docs/sub/x.pdf', 'x');
    w.s3.put('other.pdf', 'outside');
    await w.bind('docs');
    expect(await w.def.presign!.sample(w.ctx)).toBe('docs/sub/x.pdf');
    await w.bind('empty');
    expect(await w.def.presign!.sample(w.ctx)).toBeNull();
  });

  it('reads past a page of folder markers to the first file', async () => {
    const w = world();
    for (let i = 0; i < 45; i++) w.s3.put(`docs/${String(i).padStart(2, '0')}/`, '');
    w.s3.put('docs/z.pdf', 'z');
    await w.bind('docs');
    expect(await w.def.presign!.sample(w.ctx)).toBe('docs/z.pdf');
  });
});
