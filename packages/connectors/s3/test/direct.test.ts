import { expect, it } from 'vitest';
import { judgeSourceReadLink, SOURCE_LINK_MAX_TTL_SECONDS, type ResolvedItem } from '@substrat-run/contracts';
import { defineConnectors } from '@substrat-run/vertical-host/connectors';
import { S3_VERTICAL_PROVIDER } from '../src/vertical.js';
import { signS3Read } from '../src/direct.js';
import { world } from './world.js';
import { ACCESS, BUCKET, SECRET } from './fake-s3.js';

const respond = { contentType: 'video/mp4', contentDisposition: "inline; filename*=UTF-8''Sommar%20%26%20sol.mp4" };
const HOST = 'files.example.com';
/** The fake bucket at an address a link can be made for. */
async function bound() {
  const w = world();
  await w.bind('media');
  return { ...w, ctx: { ...w.ctx, secret: { ...w.ctx.secret, endpoint: `https://${HOST}/` } } };
}
const ask = (itemId: string) => ({ itemId, method: 'GET' as const, expiresInSeconds: SOURCE_LINK_MAX_TTL_SECONDS, respond });

it('declares uploads the platform signs, with a key pair of its own that Canopy never holds', () => {
  const w = world();
  const [declared] = defineConnectors({ [S3_VERTICAL_PROVIDER]: w.def }).declarations();
  expect(declared).toMatchObject({
    presign: { scheme: 's3-sigv4', urlStyle: 'path', signing: { accessKeyId: 'uploadAccessKeyId', secretAccessKey: 'uploadSecretAccessKey', region: 'region' } },
    // Not every storage honours `If-None-Match`.
    upload: { conditionalCreate: false },
  });
  const own = declared!.fields.filter((f) => f.key.startsWith('upload'));
  expect(own).toHaveLength(2);
  for (const field of own) expect(field).toMatchObject({ secret: true, optional: true, sentTo: { hosts: [] }, injectAs: { as: 'sigv4' } });
});

it('tells the platform which folder an upload may go in, when it is bound', async () => {
  const w = world();
  await w.bind('');
  expect(w.ctx.scope.options).toMatchObject({ prefix: '', fileSourceRoot: { bucket: BUCKET, prefix: '' } });
  await w.bind('media/2026/');
  expect(w.ctx.scope.options).toMatchObject({ prefix: 'media/2026/', fileSourceRoot: { bucket: BUCKET, prefix: 'media/2026' } });
});

it('signs a read link the platform takes, for exactly the file asked for', async () => {
  const w = await bound(), now = Date.parse('2026-12-26T10:00:00.400Z');
  for (const itemId of ['Films/Sommar & sol (1).mp4', 'é+#?%25.mov']) {
    const answer = await signS3Read(w.ctx, ask(itemId), { now: () => new Date(now) });
    if (!answer.ok) throw new Error(answer.refused);
    expect(answer.resolved satisfies ResolvedItem).toMatchObject({ itemId, path: `media/${itemId}` });
    expect(judgeSourceReadLink(answer.url, {
      typedHost: HOST, urlStyle: 'path', bucket: BUCKET, key: `media/${itemId}`, now, expiresInSeconds: SOURCE_LINK_MAX_TTL_SECONDS, answeredExpiresAt: answer.expiresAt, respond,
    } as never)).toMatchObject({ ok: true });
    expect(answer.url).not.toContain(SECRET);
    expect(answer.url).toContain(encodeURIComponent(ACCESS));
  }
});

it('signs nothing outside the grammar, and nothing for an address a link cannot name', async () => {
  const w = await bound();
  expect(await signS3Read(w.ctx, ask('../other/x.mp4'))).toEqual({ ok: false, refused: 'gone' });
  for (const endpoint of ['http://nas.example', 'https://nas.example:9000', 'https://nas.example/s3']) {
    expect(await signS3Read({ ...w.ctx, secret: { ...w.ctx.secret, endpoint } }, ask('x.mp4'))).toEqual({ ok: false, refused: 'unsupported' });
  }
});

it('offers one file of the bound folder to try a link on, never a folder or another folder’s file', async () => {
  const w = world();
  w.s3.put('other/a.txt', 'outside');
  await w.bind('media');
  expect(await w.def.presign!.sample(w.ctx)).toBeNull();
  w.s3.put('media/Films/', '');
  w.s3.put('media/Films/b.mp4', 'bytes');
  expect(await w.def.presign!.sample(w.ctx)).toBe('Films/b.mp4');
});

it('looks past a first page of folder markers and empty files for one to try', async () => {
  const w = world();
  await w.bind('media');
  for (let i = 0; i < 45; i++) w.s3.put(`media/A${String(i).padStart(2, '0')}/`, '');
  w.s3.put('media/B/empty.txt', '');
  w.s3.put('media/Z/c.mp4', 'bytes');
  expect(await w.def.presign!.sample(w.ctx)).toBe('Z/c.mp4');
});
