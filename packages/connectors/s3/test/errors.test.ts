import { describe, expect, it } from 'vitest';
import { connectorCallFailureOf, undeclaredOutboundRefusal } from '@substrat-run/contracts';
import { createS3Client, EgressRefusedError, NotStorageError, parseListResult, S3Error } from '../src/client.js';
import { probeS3Secret } from '../src/connection.js';

const SECRET = { bucket: 'example', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'very-secret', endpoint: 'https://s3.example.com' };
const answering = (make: () => Response) => {
  const urls: string[] = [];
  const fetch = (async (url: string) => { urls.push(url); return make(); }) as never;
  return { fetch, urls, client: createS3Client({ config: { ...SECRET, region: 'us-east-1' }, fetch }) };
};
const s3Error = (status: number, code: string, extra = '') => () =>
  new Response(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>about ${SECRET.accessKeyId}</Message><SignatureProvided>c2lnbmF0dXJl</SignatureProvided>${extra}</Error>`, { status });
const probe = (make: () => Response) => probeS3Secret(SECRET, answering(make).fetch);
const thrown = (p: Promise<unknown>) => p.then(() => { throw new Error('did not throw'); }, (e: unknown) => e as Error);

describe('the platform refusing the host', () => {
  const refusal = () => undeclaredOutboundRefusal('s3.example.com', 'drive');

  it('names the host and is never a refused key', async () => {
    const answer = await probe(refusal);
    expect(answer).toMatchObject({ ok: false, refused: false });
    expect(answer.error).toBe('Canopy may not connect to s3.example.com yet. The request was stopped before it left Canopy, so the storage was never asked.');
  });

  it('is told apart on every call, HEAD included, and carries no status to settle a write by', async () => {
    const { client } = answering(refusal);
    const bare = answering(() => new Response(null, { status: 403, headers: { 'x-substrat-egress': 'refused' } })).client;
    for (const call of [() => client.list({}), () => client.get('a'), () => client.put('a', new Uint8Array(1)), () => client.copy('a', 'b', 1), () => client.delete('a'), () => bare.head('a')]) {
      const e = await thrown(call());
      expect(e).toBeInstanceOf(EgressRefusedError);
      expect(e).not.toBeInstanceOf(S3Error);
      expect((e as EgressRefusedError).host).toBe('s3.example.com');
      expect(connectorCallFailureOf(e)).toEqual({ origin: 'unknown' });
    }
  });

  it('names the host without its port', async () => {
    const { fetch } = answering(refusal);
    expect((await probeS3Secret({ ...SECRET, endpoint: 'https://S3.example.com:8443' }, fetch)).error).toContain('connect to s3.example.com yet');
  });

  it('of another host than the one asked is a redirect: something in front answered', async () => {
    const answer = await probe(() => undeclaredOutboundRefusal('login.example.net', 'drive'));
    expect(answer).toMatchObject({ ok: false, refused: false });
    expect(answer.error).toContain('s3.example.com sent Canopy on to login.example.net');
  });
});

describe('something in front of the storage', () => {
  it.each([
    ['a firewall page', 403, '<html><body>Access denied <Code>1020</Code></body></html>'],
    ['a tunnel with nothing behind it', 404, ''],
    ['a login page', 200, '<!doctype html><title>Sign in</title>'],
  ])('%s is named with its status, and is never a refused key', async (_what, status, body) => {
    const answer = await probe(() => new Response(body, { status }));
    expect(answer).toMatchObject({ ok: false, refused: false });
    expect(answer.error).toContain(`The answer (${status}) did not come from the storage`);
    expect(answer.error).toContain('proxy, tunnel or firewall');
  });

  it.each([502, 504, 521, 522, 523, 530])('a %i says the storage cannot be reached, for a GET and for a HEAD', async (status) => {
    const { client } = answering(() => new Response('error code: 1033', { status }));
    for (const e of [await thrown(client.get('a')), await thrown(client.head('a'))]) {
      expect(e.message).toBe(`The storage cannot be reached (its address answered ${status}). The tunnel, or the NAS or server in front of it, is probably down. Nothing is wrong with the key.`);
      expect(e.message).not.toContain('without a reason');
    }
    expect(await thrown(client.get('a'))).toMatchObject({ answered: status });
    expect(await thrown(client.head('a'))).toMatchObject({ status, code: `HTTP${status}` });
    const answer = await probe(() => new Response('', { status }));
    expect(answer).toMatchObject({ ok: false, refused: false });
    expect(answer.error).toContain('cannot be reached');
  });

  it('answering 404 is not "gone" for a download or a delete, where S3 names the key', async () => {
    const bare = answering(() => new Response(null, { status: 404 })).client;
    expect(await thrown(bare.get('a'))).toBeInstanceOf(NotStorageError);
    expect(await thrown(bare.delete('a'))).toBeInstanceOf(NotStorageError);
    const s3 = answering(s3Error(404, 'NoSuchKey')).client;
    expect(await s3.get('a')).toBeNull();
    await s3.delete('a');
    expect(await thrown(answering(s3Error(404, 'NoSuchBucket')).client.get('a'))).toMatchObject({ code: 'NoSuchBucket' });
  });

  it('is told from a refused key also for a HEAD, whose own answer says nothing', async () => {
    const nobody = await thrown(answering(() => new Response(null, { status: 403 })).client.head('a'));
    expect(nobody).toBeInstanceOf(NotStorageError);
    expect(nobody.message).toContain('The answer (403) did not come from the storage');
    expect(await thrown(answering(s3Error(403, 'InvalidAccessKeyId')).client.head('a'))).toMatchObject({ status: 403, code: 'InvalidAccessKeyId', message: expect.stringContaining('does not know this access key ID') });
    // A storage that is down is not asked a second way.
    const down = answering(() => new Response(null, { status: 503 }));
    expect(await thrown(down.client.head('a'))).toMatchObject({ status: 503 });
    expect(down.urls).toHaveLength(1);
  });
});

describe('what S3 itself refuses', () => {
  it.each([
    ['InvalidAccessKeyId', 403, '', 'does not know this access key ID'],
    ['SignatureDoesNotMatch', 403, '', 'secret access key does not match'],
    ['AccessDenied', 403, '', 'does not allow this key'],
    ['NoSuchBucket', 404, '', 'no bucket with this name'],
    ['AuthorizationHeaderMalformed', 400, '<Region>eu-west-1</Region>', 'The region is wrong: the storage expects eu-west-1'],
    ['PermanentRedirect', 301, '<Endpoint>x</Endpoint>', 'region or endpoint is not the one'],
  ])('%s is explained, keeps its code, and counts against the credential', async (code, status, extra, text) => {
    const answer = await probe(s3Error(status, code, extra));
    expect(answer).toMatchObject({ ok: false, refused: true });
    expect(answer.error).toContain(text);
    expect(answer.error).toContain(`(${code})`);
    for (const leaked of [SECRET.accessKeyId, SECRET.secretAccessKey, 'c2lnbmF0dXJl', '<']) expect(answer.error).not.toContain(leaked);
  });

  it('a wrong clock or a busy storage says nothing about the key', async () => {
    expect(await probe(s3Error(403, 'RequestTimeTooSkewed'))).toMatchObject({ refused: false, error: expect.stringContaining('clock') });
    expect(await probe(s3Error(503, 'SlowDown'))).toMatchObject({ refused: false, error: 'The storage answered 503 (SlowDown).' });
  });
});

it('a copy answered 200 with an error in it has failed, whatever the error says', async () => {
  expect(await thrown(answering(s3Error(200, 'SlowDown')).client.copy('a', 'b', 1))).toMatchObject({ status: 500, code: 'SlowDown' });
  expect(await thrown(answering(() => new Response('<Error></Error>')).client.copy('a', 'b', 1))).toBeInstanceOf(S3Error);
});

describe('a self-hosted server', () => {
  const EMPTY = '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>example</Name><IsTruncated>false</IsTruncated><Prefix></Prefix><MaxKeys>1</MaxKeys></ListBucketResult>';

  it('with an empty bucket connects, in us-east-1 unless told otherwise', async () => {
    expect(parseListResult(EMPTY)).toEqual({ objects: [], prefixes: [], truncated: false });
    const answer = await probe(() => new Response(EMPTY));
    expect(answer).toMatchObject({ ok: true, accountLabel: 'example' });
    expect(answer.facts).toContainEqual({ label: 'Region', value: 'us-east-1' });
  });

  it.each([
    ['https://s3.example.com', 'https://s3.example.com/example/?list-type=2&prefix=Empty%2F&max-keys=1'],
    ['https://s3.example.com/', 'https://s3.example.com/example/?list-type=2&prefix=Empty%2F&max-keys=1'],
    ['https://NAS.example.com:8443', 'https://nas.example.com:8443/example/?list-type=2&prefix=Empty%2F&max-keys=1'],
  ])('at %s is asked path-style, on the lower-case host that is signed', async (endpoint, url) => {
    const { fetch, urls } = answering(() => new Response(EMPTY));
    const client = createS3Client({ config: { ...SECRET, region: 'us-east-1', endpoint }, fetch });
    expect((await client.list({ prefix: 'Empty/', maxKeys: 1 })).objects).toEqual([]);
    expect(urls).toEqual([url]);
  });

  it('may write an ETag in any form, and leave fields out', () => {
    const item = (xml: string) => parseListResult(`<ListBucketResult><Contents><Key>a</Key>${xml}</Contents></ListBucketResult>`).objects[0];
    for (const etag of ['&quot;abc-2&quot;', '"abc-2"', 'abc-2', 'W/"abc-2"', '&#34;abc-2&#34;']) expect(item(`<ETag>${etag}</ETag>`)).toMatchObject({ etag: 'abc-2' });
    expect(item('')).toEqual({ key: 'a', size: 0, etag: '', lastModified: null });
    expect(item('<LastModified>soon</LastModified>')).toMatchObject({ lastModified: null });
  });
});
