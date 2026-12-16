import { expect, it } from 'vitest';
import { attachmentRecord, connectionId, domainEvent, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid, type ScopedConnectionContext } from '@substrat-run/kernel';
import { createA3docClient, readMfaAddress, A3DOC_MFA_REDIRECTS } from '../src/client.js';
import { a3docConnectorDefinition, a3docFolderChecks, A3DOC_VERTICAL_PROVIDER } from '../src/vertical.js';
import { newSessionKey, SESSION_KEY, SIGN_IN_KEY, type A3docSignInNeeded } from '../src/session.js';
import { FakeA3doc, ADDRESS, COMPANY, USER, PASSWORD, CUSTOMER } from './fake-a3doc.js';

const JOURNAL = 'drive/source-write-journal';
const LOGIN = { companyCode: COMPANY, user: USER, password: PASSWORD };

/** The platform's side of a hosted call. Unlike state, the journal survives a call that fails. */
function world() {
  const a3 = new FakeA3doc();
  const config = { addressProvider: ADDRESS, journalOperation: JOURNAL };
  const def = a3docConnectorDefinition(config);
  const state = new Map<string, unknown>(), journal = new Map<string, unknown>();
  const landed: unknown[] = [];
  const t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  const record = attachmentRecord.parse({ id: 'upload', entity: { entityType: 'file', entityId: 'file' }, filename: 'Upload.pdf', contentType: 'application/pdf', size: 5, sha256: 'a'.repeat(64), visibility: 'internal', createdBy: 'author', createdAt: '2026-10-27T09:00:00.000Z' });
  const ctx = {
    connection: { id: connectionId.parse(ulid()), tenantId: t, provider: A3DOC_VERTICAL_PROVIDER, vertical: 'drive', externalAccountRef: COMPANY, expiresAt: null },
    secret: { ...LOGIN, customerId: CUSTOMER } as Record<string, string>, fetch: a3.fetch,
    state: {
      get: async (key: string) => structuredClone(state.get(key)),
      put: async (key: string, value: unknown) => { if (value === null) state.delete(key); else state.set(key, structuredClone(value)); },
      list: async (prefix = '') => [...state].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
    },
    scope: { tenantId: t, scopeId: s, operation: 'drive/land-source-change', options: {} as Record<string, unknown> },
    land: async (input: unknown) => { landed.push(input); return { entity: record.entity }; },
    invoke: async (operation: string, input?: unknown) => {
      if (operation !== JOURNAL) return ctx.land(input);
      const { key, value } = input as { key: string; value?: unknown };
      if (value === null) journal.delete(key); else if (value !== undefined) journal.set(key, structuredClone(value));
      return { value: structuredClone(journal.get(key)) };
    },
    attachments: {
      upload: async (input: { entity: unknown; filename: string }) => ({ ...record, id: ulid(), entity: input.entity, filename: input.filename }),
      open: async () => ({ record, contentType: record.contentType, body: new TextEncoder().encode('bytes') }),
    },
  };
  const hosted = ctx as unknown as ScopedConnectionContext;
  const call = async <T>(fn: () => Promise<T>): Promise<T> => {
    const before = structuredClone(state);
    try { return await fn(); } catch (e) { state.clear(); for (const [k, v] of before) state.set(k, v); throw e; }
  };
  const client = () => createA3docClient({ credentials: LOGIN, fetch: a3.fetch, addressProvider: ADDRESS });
  return {
    a3, def, ctx, state, journal, landed,
    bind: () => call(async () => { ctx.scope.options = await def.bind!(hosted, { folder: 'Facturas' }); }),
    sweep: () => call(() => def.sweep!(hosted)),
    check: () => call(() => a3docFolderChecks(config)(hosted, ['Recibidas'])),
    send: () => call(() => def.dispatch!(hosted, domainEvent.parse({ id: ulid(), type: 'a3doc.files-requested', schemaVersion: 1, occurredAt: '2026-10-27T09:00:00.000Z', tenantId: t, scopeId: s, actor: ulid(), entity: record.entity, piiClass: 'none', payload: { conflict: 'rename', files: [{ attachmentId: record.id, name: 'Upload.pdf', size: 5 }] } }))),
    count: (method: string) => a3.calls.filter((c) => c.method === method).length,
    needed: () => journal.get(SIGN_IN_KEY) as A3docSignInNeeded | undefined,
    client,
    /** What the space's "Sign in again" does: a person passes MFA, and the credential gets the session. */
    signIn: async () => {
      a3.mfa = 2;
      const c = client();
      const begun = await c.beginSignIn();
      a3.completion = `challenge-${ulid()}`;
      const read = readMfaAddress(`${A3DOC_MFA_REDIRECTS.successRedirectUrl}?mfaCompletionId=${encodeURIComponent(a3.completion)}`);
      if (!('id' in read)) throw new Error('unreadable');
      const { token } = await c.completeSignIn(read.id, begun.mfaStatus);
      ctx.secret = { ...LOGIN, customerId: CUSTOMER, sessionToken: token, sessionKey: newSessionKey() };
    },
  };
}

it('syncs and sends with the session a person signed in for, and never uses the login form', async () => {
  const w = world();
  await w.signIn();
  w.a3.calls.length = 0;
  w.a3.add([21], 'Invoice', 'bytes');
  expect(await w.def.probeCandidate!(w.ctx.secret, { fetch: w.a3.fetch })).toMatchObject({ ok: true });
  await w.bind();
  await w.sweep();
  await w.check();
  await w.send();
  expect(w.landed.length).toBeGreaterThan(0);
  expect(w.a3.docs).toHaveLength(2);
  expect([w.count('LoginMfaBegin'), w.count('LoginMfaComplete'), w.count('signIn')]).toEqual([0, 0, 0]);
});

it('renews an ended session as the web app does, and keeps the new token sealed for the next call', async () => {
  const w = world();
  await w.signIn();
  await w.bind();
  for (let i = 1; i <= 3; i++) {
    w.a3.token = null; // ended
    await w.sweep();
    expect(w.count('signIn')).toBe(i);
    await w.check();
    expect(w.count('signIn')).toBe(i);
  }
  expect(w.a3.token).toMatch(/^tok-secret-/);
  expect(w.state.get(SESSION_KEY)).toMatchObject({ sealed: expect.any(String) });
  expect(w.needed()).toBeUndefined();
  // Neither the tokens nor the password rest in the open anywhere the drive or the platform keeps.
  const kept = JSON.stringify([[...w.state], [...w.journal], w.landed]);
  for (const secret of ['tok-secret', PASSWORD, btoa(PASSWORD), w.ctx.secret.sessionKey!]) expect(kept).not.toContain(secret);
});

it('recovers when the call that renewed the session failed, and its new token was lost', async () => {
  const w = world();
  await w.signIn();
  await w.bind();
  w.a3.token = null;
  w.a3.add([21], 'Invoice', 'bytes');
  w.a3.lostAnswers.push((method) => method === 'Download');
  await expect(w.sweep()).rejects.toThrow('answer was lost');
  expect(w.count('signIn')).toBe(1);
  await w.sweep();
  expect(w.count('signIn')).toBe(2);
  expect(w.needed()).toBeUndefined();
});

it('does not use a kept session that is another sign-in\'s, or another space\'s', async () => {
  const w = world();
  await w.signIn();
  await w.bind();
  w.a3.token = null;
  await w.sweep();
  expect(w.count('signIn')).toBe(1);
  // The same sealed row under another space will not open, so the credential's own (old) token is renewed.
  const scope = w.ctx.scope.scopeId;
  w.ctx.scope.scopeId = scopeId.parse(ulid());
  w.state.set(`a3doc:${w.ctx.scope.scopeId}`, w.state.get(`a3doc:${scope}`));
  await w.sweep();
  expect(w.count('signIn')).toBe(2);
  w.ctx.secret = { ...w.ctx.secret, sessionKey: newSessionKey() };
  await w.sweep();
  expect(w.count('signIn')).toBe(3);
});

it('marks a login that needs MFA, stops asking a3doc, and goes on after a person signs in', async () => {
  const w = world();
  await w.bind();
  await w.sweep();
  w.a3.mfa = 2;
  await expect(w.sweep()).rejects.toThrow('requires this user to confirm sign-in with MFA');
  expect(w.needed()).toMatchObject({ reason: 'mfa', needed: true, connectionId: w.ctx.connection.id });

  const before = w.a3.calls.length;
  await expect(w.sweep()).rejects.toThrow('Sign in again');
  await expect(w.check()).rejects.toThrow('Sign in again');
  await expect(w.send()).rejects.toThrow('Sign in again');
  expect(w.a3.calls).toHaveLength(before);

  await w.signIn();
  await w.bind();
  await w.sweep();
  await w.send();
  expect(w.a3.docs).toHaveLength(1);
  expect(w.needed()).toBeUndefined();
});

it('marks a session a3doc will not renew, once, from any kind of call', async () => {
  for (const kind of ['sweep', 'check', 'send'] as const) {
    const w = world();
    await w.signIn();
    await w.bind();
    w.a3.token = null;
    w.a3.refresh = { errorCode: 3, errorMessage: 'La sesión ha caducado' };
    await w[kind]().catch(() => undefined);
    expect(w.needed(), kind).toMatchObject({ reason: 'expired', needed: true });
    const before = w.a3.calls.length;
    await expect(w.sweep()).rejects.toThrow('The a3doc session has ended. Sign in again');
    expect(w.a3.calls).toHaveLength(before);
  }
});

it('says a changed password as that', async () => {
  const w = world();
  await w.signIn();
  await w.bind();
  w.a3.token = null;
  w.a3.refresh = { errorCode: 4, errorMessage: 'Login incorrecto.' };
  await expect(w.sweep()).rejects.toThrow('a3doc refused this login');
  expect(w.needed()).toMatchObject({ reason: 'refused', needed: true });
});

it('asks for a person only after an unexplained refusal repeats', async () => {
  const w = world();
  await w.signIn();
  await w.bind();
  w.a3.token = null;
  w.a3.refresh = { errorCode: 1, errorMessage: 'Error interno.' };
  await expect(w.sweep()).rejects.toThrow();
  await expect(w.sweep()).rejects.toThrow();
  expect(w.needed()).toMatchObject({ needed: false, tries: 2 });
  w.a3.refresh = 'ok';
  await w.sweep();
  expect(w.needed()).toBeUndefined();

  w.a3.token = null;
  w.a3.refresh = { errorCode: 1 };
  for (let i = 0; i < 3; i++) await expect(w.sweep()).rejects.toThrow();
  expect(w.needed()).toMatchObject({ needed: true, tries: 3 });
});

it('a network failure is never a reason to sign in again', async () => {
  const w = world();
  await w.signIn();
  await w.bind();
  w.a3.token = null;
  for (let i = 0; i < 5; i++) {
    w.a3.lostAnswers.push((method) => method === 'signIn');
    await expect(w.sweep()).rejects.toThrow('answer was lost');
  }
  expect(w.needed()).toBeUndefined();
});

it('refuses a wrong token before it is stored, without trying to renew it', async () => {
  const w = world();
  await w.signIn();
  const before = w.count('signIn');
  const probe = await w.def.probeCandidate!({ ...w.ctx.secret, sessionToken: 'tok-wrong' }, { fetch: w.a3.fetch });
  expect(probe).toMatchObject({ ok: false, refused: true });
  expect(JSON.stringify(probe)).not.toContain('tok-wrong');
  expect(w.count('signIn')).toBe(before);
});

it('removes the token an earlier version kept in the open, and signs in without MFA as before', async () => {
  const w = world();
  w.state.set(SESSION_KEY, { apiBase: 'https://a3.example/WebAPI/v1', token: 'tok-old', signedInAt: new Date().toISOString() });
  await w.bind();
  await w.sweep();
  expect(w.state.has(SESSION_KEY)).toBe(false);
  expect(w.count('LoginMfaComplete')).toBe(2);
  expect(w.count('signIn')).toBe(0);
});

it('still syncs when the drive cannot keep the mark', async () => {
  const w = world();
  const invoke = w.ctx.invoke;
  w.ctx.invoke = async (operation, input) => {
    if ((input as { key?: string })?.key === SIGN_IN_KEY) throw new Error('invalid key');
    return invoke(operation, input);
  };
  await w.bind();
  await expect(w.sweep()).resolves.toMatchObject({ more: false });
});

it('never quotes a sign-in answer it cannot read', async () => {
  const client = createA3docClient({ credentials: LOGIN, apiBase: 'https://a3.example/v1', renew: 'refresh', fetch: async () => ({ status: 500, text: async () => '{"token":"tok-secret"}' }) });
  const error = await client.signIn().catch((e: Error) => e.message);
  expect(error).toContain('HTTP 500');
  expect(error).not.toContain('tok-secret');
});

it('reads the address a3doc\'s MFA page ends on, or the bare id', () => {
  const { successRedirectUrl: ok, errorRedirectUrl: bad } = A3DOC_MFA_REDIRECTS;
  expect(readMfaAddress(` ${ok}?mfaCompletionId=ab%2Fc%3D&x=1#top\n`)).toEqual({ id: 'ab/c=' });
  expect(readMfaAddress('0123456789-abc')).toEqual({ id: '0123456789-abc' });
  expect(readMfaAddress(`${bad}?error=1`)).toEqual({ problem: 'failed' });
  for (const text of ['', ok, `${ok}?mfaCompletionId=`, 'https://elsewhere.example/mfa/success?mfaCompletionId=abcdefgh', '123456', `${ok}?mfaCompletionId=%`]) {
    expect(readMfaAddress(text), text).toEqual({ problem: 'unreadable' });
  }
});
