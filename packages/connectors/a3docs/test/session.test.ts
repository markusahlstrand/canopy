import { expect, it } from 'vitest';
import { attachmentRecord, connectionId, domainEvent, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid, type ScopedConnectionContext } from '@substrat-run/kernel';
import { createA3docClient, readMfaAddress, A3DOC_MFA_REDIRECTS } from '../src/client.js';
import { a3docConnectorDefinition, a3docFolderChecks, A3DOC_VERTICAL_PROVIDER } from '../src/vertical.js';
import { newSessionKey, RENEWAL_KEY, RENEW_PAUSE_MS, SESSION_KEY, SIGN_IN_KEY, type A3docSignInNeeded, type RenewalClaim } from '../src/session.js';
import { FakeA3doc, ADDRESS, COMPANY, USER, PASSWORD, CUSTOMER } from './fake-a3doc.js';

const JOURNAL = 'drive/source-write-journal';
const LOGIN = { companyCode: COMPANY, user: USER, password: PASSWORD };

/** The platform's side of a hosted call. Unlike state, the journal survives a call that fails. */
function world() {
  const a3 = new FakeA3doc();
  const clock = { now: Date.now() };
  const config = { addressProvider: ADDRESS, journalOperation: JOURNAL, joinWaitMs: 5, now: () => new Date(clock.now) };
  const def = a3docConnectorDefinition(config);
  const state = new Map<string, unknown>(), journal = new Map<string, unknown>();
  const sessionWrites = { failures: 0, tried: [] as unknown[] };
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
      // These fixture events predate request IDs, so the drive has no active ID to return.
      if (key.startsWith('a3doc:failed:') && value === undefined) return { value: {} };
      if (key === SESSION_KEY && value) {
        sessionWrites.tried.push(structuredClone(value));
        if (sessionWrites.failures > 0) {
          sessionWrites.failures--;
          throw new Error('journal unavailable');
        }
      }
      // As the drive keeps it: the first claim for a token stands.
      const held = journal.get(key) as RenewalClaim | undefined;
      if (key === RENEWAL_KEY && value && held?.dead === (value as RenewalClaim).dead) return { value: structuredClone(held) };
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
  const completion: { id?: string } = {};
  return {
    a3, def, ctx, state, journal, landed, clock, sessionWrites,
    /** Later than a space must leave between two renewals. */
    later: () => { clock.now += RENEW_PAUSE_MS + 1_000; },
    sent: () => [...journal].filter(([key]) => key.startsWith('a3doc:failed:')).map(([, value]) => value),
    hosted,
    /** As the platform binds: the options there were, under the ones asked for. */
    bind: () => call(async () => {
      const code = completion.id; completion.id = undefined;
      ctx.scope.options = await def.bind!(hosted, { ...ctx.scope.options, folder: 'Facturas', ...(code ? { codeCompletion: code } : {}) });
    }),
    sweep: () => call(() => def.sweep!(hosted)),
    check: () => call(() => a3docFolderChecks(config)(hosted, ['Recibidas'])),
    send: () => call(() => def.dispatch!(hosted, domainEvent.parse({ id: ulid(), type: 'a3doc.files-requested', schemaVersion: 1, occurredAt: '2026-10-27T09:00:00.000Z', tenantId: t, scopeId: s, actor: ulid(), entity: record.entity, piiClass: 'none', payload: { conflict: 'rename', files: [{ attachmentId: record.id, name: 'Upload.pdf', size: 5 }] } }))),
    count: (method: string) => a3.calls.filter((c) => c.method === method).length,
    needed: () => journal.get(SIGN_IN_KEY) as A3docSignInNeeded | undefined,
    /** What the space's "Sign in again" does: a3doc asks for its code, and the next bind has it. */
    signIn: async () => {
      a3.mfa = 2;
      await call(async () => { ctx.scope.options = await def.bind!(hosted, { ...ctx.scope.options, folder: 'Facturas' }); });
      expect(ctx.scope.options.codeUrl).toBe('https://mfa.a3.example/challenge');
      a3.completion = `challenge-${ulid()}`;
      const read = readMfaAddress(`${A3DOC_MFA_REDIRECTS.successRedirectUrl}?mfaCompletionId=${encodeURIComponent(a3.completion)}`);
      if (!('id' in read)) throw new Error('unreadable');
      completion.id = read.id;
    },
  };
}

/** A sweep that waits: it ends normally, having landed nothing. */
const WAITS = { landed: 0, more: false };

it('syncs and sends with the session a person signed in for, and never uses the login form', async () => {
  const w = world();
  await w.signIn();
  // The form takes the login although a3doc wants a code: that is asked for next.
  expect(await w.def.probeCandidate!(w.ctx.secret, { fetch: w.a3.fetch })).toMatchObject({ ok: true });
  expect(await w.sweep()).toEqual({ landed: 0, more: false });
  await w.bind();
  expect(w.ctx.scope.options).toMatchObject({ folder: 'Facturas', account: COMPANY, user: USER, canUpload: true });
  expect(JSON.stringify([...w.state, w.ctx.scope.options])).not.toContain(PASSWORD);
  w.a3.calls.length = 0;
  w.a3.add([21], 'Invoice', 'bytes');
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
    w.later();
    w.a3.token = null; // ended
    await w.sweep();
    expect(w.count('signIn')).toBe(i);
    await w.check();
    expect(w.count('signIn')).toBe(i);
  }
  expect(w.a3.token).toMatch(/^tok-secret-/);
  expect(w.journal.get(SESSION_KEY)).toMatchObject({ sealed: expect.any(String) });
  expect(w.needed()).toBeUndefined();
  // Neither the tokens nor the password rest in the open anywhere the drive or the platform keeps.
  const kept = JSON.stringify([[...w.state], [...w.journal], w.landed]);
  for (const secret of ['tok-secret', PASSWORD, btoa(PASSWORD)]) expect(kept).not.toContain(secret);
});

it.each([1, 2])('retries the same sealed renewal after %i journal write failure(s)', async (failures) => {
  const w = world();
  await w.signIn();
  await w.bind();
  w.a3.token = null;
  w.sessionWrites.failures = failures;
  if (failures === 1) {
    await w.sweep();
    expect(w.journal.get(SESSION_KEY)).toEqual(w.sessionWrites.tried[0]);
    await w.check();
  } else {
    await expect(w.sweep()).rejects.toThrow('could not save it');
    expect(w.journal.has(SESSION_KEY)).toBe(false);
  }
  expect(w.sessionWrites.tried).toHaveLength(2);
  expect(w.sessionWrites.tried[0]).toEqual(w.sessionWrites.tried[1]);
  expect(w.count('signIn')).toBe(1);
});

it('keeps a renewed session when the call that renewed it fails', async () => {
  const w = world();
  await w.signIn();
  await w.bind();
  w.a3.token = null;
  w.a3.add([21], 'Invoice', 'bytes');
  w.a3.lostAnswers.push((method) => method === 'Download');
  await expect(w.sweep()).rejects.toThrow('answer was lost');
  await w.sweep();
  expect(w.count('signIn')).toBe(1);
  expect(w.needed()).toBeUndefined();
});

it('asks a3doc for one new session however many calls find the old one ended at once', async () => {
  const w = world();
  await w.signIn();
  await w.bind();
  w.a3.token = null;
  await Promise.all([w.def.sweep!(w.hosted), w.check(), w.send(), w.check(), w.def.sweep!(w.hosted)]);
  expect(w.count('signIn')).toBe(1);
  expect(w.a3.docs).toHaveLength(1);
  expect(w.needed()).toBeUndefined();
});

it('asks once for a session a3doc will not renew, from calls at once and after', async () => {
  const w = world();
  await w.signIn();
  await w.bind();
  w.a3.token = null;
  w.a3.refresh = { errorCode: 1, errorMessage: 'Error interno.' }; // no reason a3doc's web app knows
  await Promise.allSettled([w.def.sweep!(w.hosted), w.check(), w.send(), w.check()]);
  for (let i = 0; i < 5; i++) { w.later(); await w.sweep().catch(() => undefined); await w.send(); await w.check().catch(() => undefined); }
  expect(w.count('signIn')).toBe(1);
  expect(w.needed()).toMatchObject({ reason: 'expired', needed: true });
});

it('does not ask again for a renewal a3doc never answered', async () => {
  const w = world();
  await w.signIn();
  await w.bind();
  w.a3.token = null;
  w.a3.lostAnswers.push((method) => method === 'signIn');
  await expect(w.sweep()).rejects.toThrow('answer was lost');
  expect(await w.sweep()).toEqual(WAITS);
  expect(w.needed()).toBeUndefined();
  w.clock.now += 61_000;
  expect(await w.sweep()).toEqual(WAITS);
  expect(w.count('signIn')).toBe(1);
  expect(w.needed()).toMatchObject({ reason: 'expired' });
});

it('two spaces that end each other\'s session each renew at most once per half hour, and uploads wait meanwhile', async () => {
  const w = world();
  await w.signIn();
  await w.bind();
  // The fake takes one session per user, so the other space's renewal ends this one's.
  for (let minute = 0; minute < 60; minute += 5) {
    w.a3.token = 'tok-other-space';
    await w.sweep().catch(() => undefined);
    w.a3.token = 'tok-other-space';
    await w.check().catch(() => undefined);
    await w.send();
    w.clock.now += 5 * 60_000;
  }
  expect(w.count('signIn')).toBe(2);
  expect(w.needed()).toBeUndefined();
  expect(w.sent().at(-1)).toMatchObject({ waiting: true, error: expect.stringContaining('within half an hour') });
});

it('does not use a kept session that is another sign-in\'s, or another space\'s', async () => {
  const w = world();
  await w.signIn();
  await w.bind();
  w.a3.token = null;
  await w.sweep();
  const kept = w.journal.get(SESSION_KEY);
  // The same sealed row under another space will not open, so that space has only the credential's own (ended) token.
  w.ctx.scope.scopeId = scopeId.parse(ulid());
  w.clock.now += 61_000;
  expect(await w.sweep()).toEqual(WAITS);
  expect(w.needed()).toMatchObject({ needed: true });
  // Nor does a row from another sign-in.
  w.journal.clear();
  w.journal.set(SESSION_KEY, kept);
  await w.signIn(); await w.bind(); w.a3.token = null; w.clock.now += RENEW_PAUSE_MS;
  await w.sweep();
  expect(w.count('signIn')).toBe(2);
});

it('marks a login that needs MFA, stops asking a3doc, and goes on after a person signs in', async () => {
  const w = world();
  await w.bind();
  await w.sweep();
  w.a3.mfa = 2;
  w.later();
  expect(await w.sweep()).toEqual(WAITS);
  expect(w.needed()).toMatchObject({ reason: 'mfa', needed: true, connectionId: w.ctx.connection.id });

  const before = w.a3.calls.length;
  expect(await w.sweep()).toEqual(WAITS);
  expect(await w.check()).toMatchObject([{ waiting: true, error: expect.stringContaining('Sign in again') }]);
  // A send is told to wait, and ends there: an error would have the platform try it again and give up.
  await w.send();
  expect(w.sent()).toEqual([{ error: expect.stringContaining('Sign in again'), eventId: expect.any(String), requestId: null, waiting: true }]);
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
    expect(await w.sweep()).toEqual(WAITS);
    expect(w.a3.calls).toHaveLength(before);
  }
});

it('says a changed password as that', async () => {
  const w = world();
  await w.signIn();
  await w.bind();
  w.a3.token = null;
  w.a3.refresh = { errorCode: 4, errorMessage: 'Login incorrecto.' };
  expect(await w.sweep()).toEqual(WAITS);
  expect(w.needed()).toMatchObject({ reason: 'refused', needed: true });
});

it('refuses a wrong token before it is stored, without trying to renew it', async () => {
  const w = world();
  const before = w.count('signIn');
  const probe = await w.def.probeCandidate!({ ...w.ctx.secret, sessionToken: 'tok-wrong', sessionKey: newSessionKey() }, { fetch: w.a3.fetch });
  expect(probe).toMatchObject({ ok: false, refused: true });
  expect(JSON.stringify(probe)).not.toContain('tok-wrong');
  expect(w.count('signIn')).toBe(before);
});

it('removes the token an earlier version kept in the open, and signs in without MFA as before', async () => {
  const w = world();
  w.state.set(SESSION_KEY, { apiBase: 'https://a3.example/WebAPI/v1', token: 'tok-old', signedInAt: new Date().toISOString() });
  await w.bind();
  await w.sweep();
  const kept = JSON.stringify([...w.state]);
  for (const open of ['tok-old', 'tok-secret', PASSWORD]) expect(kept).not.toContain(open);
  // One sign-in serves the bind and the sweeps after it.
  expect(w.count('LoginMfaComplete')).toBe(1);
  expect(w.count('signIn')).toBe(0);
});

it('keeps what the space is bound to until the code is in, and says what a wrong one means', async () => {
  const w = world();
  await w.bind();
  const { containerId } = w.ctx.scope.options;
  await w.signIn();
  expect(w.ctx.scope.options).toMatchObject({ containerId, folder: 'Facturas' });
  w.a3.completion = 'another';
  await expect(w.bind()).rejects.toThrow('a3doc did not confirm the code');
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
  const client = createA3docClient({ credentials: LOGIN, apiBase: 'https://a3.example/v1', session: { token: 'tok-old' }, renew: (_, signIn) => signIn(), fetch: async () => ({ status: 500, text: async () => '{"token":"tok-secret"}' }) });
  const error = await client.signIn().catch((e: Error) => e.message);
  expect(error).toContain('HTTP 500');
  expect(error).not.toContain('tok-secret');
});

it('reads only the completion id, and only from the exact address a3doc\'s MFA page ends on', () => {
  const { successRedirectUrl: ok, errorRedirectUrl: bad } = A3DOC_MFA_REDIRECTS;
  expect(readMfaAddress(` ${ok}?mfaCompletionId=ab%2Fc%3D&x=1#top\n`)).toEqual({ id: 'ab/c=' });
  expect(readMfaAddress(`${bad}?error=1`)).toEqual({ problem: 'failed' });
  const query = '?mfaCompletionId=abcdefgh';
  for (const text of ['', ok, `${ok}?mfaCompletionId=`, `${ok}?mfaCompletionId=%`, `${ok}?mfaCompletionId=a&mfaCompletionId=b`, `${ok}?mfaCompletionId=a%0Ab`, `${ok}?id=1`,
    'abcdefgh', '0123456789-abc', `${ok}/${query}`, `${ok}/../success${query}`, `${ok.replace('https', 'http')}${query}`, `${ok.replace('.es/', '.es:8443/')}${query}`,
    `https://a3doc.wolterskluwer.es@elsewhere.example/mfa/success${query}`, `https://elsewhere.example/mfa/success${query}`, `https://a3doc.wolterskluwer.es.elsewhere.example/mfa/success${query}`]) {
    expect(readMfaAddress(text), text).toEqual({ problem: 'unreadable' });
  }
});

it('a token a3doc stops taking right after a renewal is not renewed again at once', async () => {
  const w = world();
  await w.signIn();
  await w.bind();
  const fetch = w.ctx.fetch;
  w.a3.token = null;
  w.ctx.fetch = (async (url: string, init?: never) => { const answer = await (fetch as (u: string, i?: never) => Promise<Response>)(url, init); w.a3.token = null; return answer; }) as unknown as typeof fetch;
  expect(await w.sweep()).toEqual(WAITS);
  expect(await w.check()).toMatchObject([{ waiting: true, error: expect.stringContaining('within half an hour') }]);
  expect(w.count('signIn')).toBe(1);
  expect(w.needed()).toBeUndefined();
});
