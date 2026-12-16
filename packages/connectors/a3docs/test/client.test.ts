import { describe, expect, it } from 'vitest';
import { createA3docClient, A3docError, A3docMfaRequiredError, A3DOC_MFA_REDIRECTS, bytesToBase64, base64ToBytes, canUploadAs, isAmbiguousA3Date, parseA3Date } from '../src/client.js';

describe('parseA3Date', () => {
  it('reads Spanish wall-clock time in Europe/Madrid across the DST change', () => {
    expect(parseA3Date('15/01/2026 12:00:00')).toBe('2026-01-15T11:00:00.000Z'); // CET, UTC+1
    expect(parseA3Date('15/07/2026 12:00')).toBe('2026-07-15T10:00:00.000Z'); // CEST, UTC+2
    expect(parseA3Date('21/10/2026')).toBe('2026-10-20T22:00:00.000Z');
    expect(parseA3Date('2026-10-21')).toBeUndefined();
    expect(parseA3Date(undefined)).toBeUndefined();
  });
});

describe('isAmbiguousA3Date', () => {
  it('is true only inside the hour the clocks go back', () => {
    // 2026-10-25: 03:00 CEST becomes 02:00 CET, so 02:00-02:59 happens twice.
    expect(isAmbiguousA3Date('25/10/2026 02:30:00')).toBe(true);
    expect(isAmbiguousA3Date('25/10/2026 01:30:00')).toBe(false);
    expect(isAmbiguousA3Date('25/10/2026 03:30:00')).toBe(false);
    // The spring-forward hour is skipped, not repeated.
    expect(isAmbiguousA3Date('29/03/2026 02:30:00')).toBe(false);
    expect(isAmbiguousA3Date(undefined)).toBe(false);
  });
});

describe('bytes', () => {
  it('round-trips through base64, including a body larger than one chunk', () => {
    const big = Uint8Array.from({ length: 70_000 }, (_, i) => i % 251);
    expect(base64ToBytes(bytesToBase64(big))).toEqual(big);
  });
});

it('treats the roles the web app hides its upload page from as read-only', () => {
  expect(canUploadAs(1)).toBe(false);
  expect(canUploadAs(6)).toBe(false);
  expect(canUploadAs(5)).toBe(true);
});

describe('signing in as the web app login form does', () => {
  const signInWith = (begin: unknown) => {
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    const client = createA3docClient({
      credentials: { companyCode: 'company', user: 'user', password: 'password' },
      apiBase: 'https://a3.example/v1',
      fetch: async (url, init) => {
        sent.push({ url, body: JSON.parse(String(init?.body)) });
        const answer = url.endsWith('/LoginMfaBegin') ? begin : { errorCode: 0, token: 'session' };
        return { status: 200, text: async () => JSON.stringify(answer) };
      },
    });
    return { client, sent };
  };
  const login = { devicePlatform: 13, deviceType: 0, deviceId: '123456789123456789123456789', tenant: 'company', user: 'user', password: 'password' };

  it('begins, then completes with an empty completion id when a3doc asks for no MFA', async () => {
    const { client, sent } = signInWith({ errorCode: 0, mfaStatus: 0, MfaUiUrl: '' });
    await client.signIn();
    expect(sent).toEqual([
      { url: 'https://a3.example/v1/LoginMfaBegin', body: { ...login, ...A3DOC_MFA_REDIRECTS } },
      { url: 'https://a3.example/v1/LoginMfaComplete', body: { ...login, mfaCompletionId: '', mfaStatus: 0 } },
    ]);
    expect(sent.some(({ url }) => url.endsWith('/signIn'))).toBe(false);
  });

  it('skips optional MFA, as the form\'s skip button does, reading either casing of the status', async () => {
    const { client, sent } = signInWith({ errorCode: 0, MfaStatus: 1, MfaUiUrl: 'https://mfa.example' });
    await client.signIn();
    expect(sent[1]!.body).toMatchObject({ mfaCompletionId: '', mfaStatus: 1 });
  });

  it('reads a status a3doc sends as text', async () => {
    const { client, sent } = signInWith({ errorCode: 0, mfaStatus: '0' });
    await client.signIn();
    expect(sent[1]!.body).toMatchObject({ mfaCompletionId: '', mfaStatus: 0 });
  });

  it.each([{ mfaStatus: 2, MfaUiUrl: 'https://mfa.example' }, {}])('says so when a3doc demands MFA or will not say: %j', async (begin) => {
    const { client, sent } = signInWith({ errorCode: 0, ...begin });
    await expect(client.signIn()).rejects.toBeInstanceOf(A3docMfaRequiredError);
    await expect(client.signIn()).rejects.toThrow('requires this user to confirm sign-in with MFA');
    expect(sent.every(({ url }) => url.endsWith('/LoginMfaBegin'))).toBe(true);
  });

  it('reports a refused login in a3doc\'s words', async () => {
    const { client } = signInWith({ errorCode: 4, errorMessage: 'Login incorrecto.' });
    await expect(client.signIn()).rejects.toThrow('a3doc LoginMfaBegin failed: error 4 (Login incorrecto.)');
  });
});

describe('response validation', () => {
  const invalid = [
    { status: 502, body: '{"errorCode":0}', error: 'HTTP 502' },
    { status: 200, body: '{"message":"Bad Gateway"}', error: 'no numeric errorCode' },
    { status: 200, body: '{"errorCode":"0"}', error: 'no numeric errorCode' },
    { status: 200, body: 'null', error: 'no numeric errorCode' },
    { status: 200, body: '[]', error: 'no numeric errorCode' },
    { status: 200, body: '<html>gateway</html>', error: 'expected JSON' },
  ];
  it.each(invalid)('rejects $status / $body for sign-in, listings, searches and downloads', async ({ status, body, error }) => {
    let response = { status: 200, body: '{"errorCode":0,"mfaStatus":0,"token":"session"}' };
    const client = createA3docClient({
      credentials: { companyCode: 'company', user: 'user', password: 'password' },
      apiBase: 'https://a3.example/v1',
      fetch: async () => ({ status: response.status, text: async () => response.body }),
    });
    await client.signIn();
    response = { status, body };
    const actions = [
      () => client.signIn(),
      () => client.listDocuments({ containerId: 1, children: true, pageIndex: 0, pageSize: 100 }),
      () => client.findByTitle({ containerId: 1, children: false, title: 'Invoice' }),
      () => client.download('doc'),
    ];
    for (const action of actions) {
      await expect(action()).rejects.toThrow(error);
      await expect(action()).rejects.not.toBeInstanceOf(A3docError);
    }
  });
});


describe('document payload validation', () => {
  const clientFor = (payload: unknown) => createA3docClient({
    credentials: { companyCode: 'company', user: 'user', password: 'password' },
    apiBase: 'https://a3.example/v1',
    fetch: async (url) => ({ status: 200, text: async () => JSON.stringify(
      /\/LoginMfa(Begin|Complete)$/.test(url) ? { errorCode: 0, mfaStatus: 0, token: 'session' } : payload,
    ) }),
  });
  it.each([
    { errorCode: 0, countAllDocuments: 1 },
    { errorCode: 0, documents: null },
    { errorCode: 0, documents: [{}] },
    { errorCode: 0, documents: [{ Id: 'doc', ContainersId: '21' }] },
  ])('rejects incomplete listings and searches: %j', async (payload) => {
    const client = clientFor(payload);
    await expect(client.listDocuments({ containerId: 1, children: true, pageIndex: 0, pageSize: 100 })).rejects.toThrow('invalid documents');
    await expect(client.findByTitle({ containerId: 1, children: false, title: 'Invoice' })).rejects.toThrow('invalid documents');
  });

  it.each([
    { rows: 100, total: 100, complete: true },
    { rows: 100, total: 101, complete: false },
    { rows: 99, total: 100, complete: false },
    { rows: 100, total: undefined, complete: false },
    { rows: 99, total: undefined, complete: true },
  ])('reports title-search completeness for $rows rows and total $total', async ({ rows, total, complete }) => {
    const documents = Array.from({ length: rows }, (_, i) => ({ Id: `doc-${i}`, Title: i === 0 ? 'Invoice' : 'Invoice copy' }));
    const client = clientFor({ errorCode: 0, documents, countAllDocuments: total });
    expect(await client.searchByTitle({ containerId: 21, children: false, title: 'Invoice' }))
      .toEqual({ complete, documents: [documents[0]] });
  });

  it('requires a listing count and successful download content', async () => {
    await expect(clientFor({ errorCode: 0, documents: [] }).listDocuments({ containerId: 1, children: true, pageIndex: 0, pageSize: 100 }))
      .rejects.toThrow('invalid document count');
    await expect(clientFor({ errorCode: 0, documents: [], countAllDocuments: -1 }).searchByTitle({ containerId: 1, children: false, title: 'Invoice' }))
      .rejects.toThrow('invalid document count');
    await expect(clientFor({ errorCode: 0 }).download('doc')).rejects.toThrow('missing content');
    expect(await clientFor({ errorCode: 2 }).download('doc')).toBeNull();
    expect(await clientFor({ errorCode: 0, content: '' }).download('doc')).toEqual(new Uint8Array());
    expect(await clientFor({ errorCode: 0, documents: [], countAllDocuments: 0 })
      .listDocuments({ containerId: 1, children: true, pageIndex: 0, pageSize: 100 })).toEqual({ total: 0, documents: [] });
  });
});
