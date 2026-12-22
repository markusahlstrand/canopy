/**
 * How a hosted call gets its a3doc session, and what happens when a3doc gives none.
 *
 * - **Where tokens rest.** The credential is sealed by the platform; everything else a connector can
 *   keep is plain JSON. A connector cannot write its credential back, so a token got during a call is
 *   kept encrypted (AES-256-GCM) with a key made from the password for this one sign-in (see
 *   {@link SIGNED_IN_KEY}), or with the `sessionKey` an older credential holds. One with neither keeps
 *   no token: each call signs in.
 * - **One renewal per dead token.** A session a person passed MFA for is renewed with the web app's
 *   silent refresh, which sends the password. Many refusals could lock the user, so a call first
 *   claims the dead token through the vertical's journal operation, where one claim wins however many
 *   sweeps, folder checks and uploads run at once. A claim is never given twice: a renewal a3doc
 *   refused, or never answered, is not asked for again, and a person signs in instead.
 * - **The renewed token outlives the call.** State writes are dropped when a call fails, and with one
 *   try per token a lost one would cost a person a sign-in. So it goes through the journal too, sealed.
 * - **No ping-pong.** Two spaces can hold a session each for the same a3doc user, and a3doc may end
 *   one when it hands out the other. A space renews at most once per {@link RENEW_PAUSE_MS}.
 * - **When only a person can help** (MFA wanted, login refused, session ended), the connector says so
 *   through the journal, and every later call with the same sign-in fails at once without reaching
 *   a3doc. A new sign-in has a new mark, so it is never stopped by an old one's.
 */
import type { ScopedConnectionContext } from '@substrat-run/kernel';
import { A3docSessionEndedError, base64ToBytes, bytesToBase64, type A3docClient, type A3docRenewal, type A3docSession, type A3docSignInReason } from './client.js';
import { a3docSecret, a3docUploadCustomerMark, clientFor, nowOf, type A3docOptions, type A3docSecret } from './connection.js';

/**
 * Where a call keeps the a3doc session it has, sealed: in the vertical's journal for one a person
 * signed in for, and in the platform's connector state for this scope for any other.
 */
export const SESSION_KEY = 'a3doc:session';
/** Where the journal keeps the last renewal claimed, see {@link RenewalClaim}. */
export const RENEWAL_KEY = 'a3doc:renewal';
/** Where the vertical's journal keeps that this space needs a person to sign in; see {@link A3docSignInNeeded}. */
export const SIGN_IN_KEY = 'a3doc:sign-in';
/** How long a session signed in for without MFA is reused before the connector signs in afresh. */
export const SESSION_REUSE_MS = 30 * 60 * 1000;
/** How soon after a renewal a space may renew again: as often as a login without MFA signs in. */
export const RENEW_PAUSE_MS = SESSION_REUSE_MS;
/** How long another call's renewal may be under way before it counts as never answered. */
const RENEWAL_UNDER_WAY_MS = 60_000;
/** How a call waits for the renewal another one is making. */
const JOIN_TRIES = 5, JOIN_WAIT_MS = 1_000;

/**
 * Options of a call run for a vertical. `journalOperation` is where a needed sign-in and a renewal
 * are recorded; without one, a session a person signed in for is never renewed.
 */
export type A3docCallOptions = A3docOptions & { journalOperation?: string; joinWaitMs?: number };

/** What the vertical is told, and shows. Holds nothing secret: `mark` is a one-way mark of the sign-in. */
export interface A3docSignInNeeded {
  connectionId: string;
  mark: string;
  reason: A3docSignInReason;
  since: string;
  needed: boolean;
}

/**
 * One call's claim to renew a token a3doc no longer takes. The journal keeps the first claim made
 * for a `dead` token (a one-way mark of it) and answers it to every later one.
 */
export interface RenewalClaim { mark: string; dead: string; claim: string; at: string }

/** Every call after a3doc asked for a person, until one signs in. Thrown without reaching a3doc. */
export class A3docSignInNeededError extends Error {
  constructor(readonly reason: A3docSignInReason) {
    super(`${WHY[reason]} Sign in again from the space's source settings; nothing syncs until then.`);
    this.name = 'A3docSignInNeededError';
  }
}
/** No session now, and no person needed for the next one: it comes by itself. */
export class A3docRenewalPendingError extends Error {
  constructor(message: string) { super(message); this.name = 'A3docRenewalPendingError'; }
}
const WHY: Record<A3docSignInReason, string> = {
  mfa: 'a3doc requires this user to confirm sign-in with MFA.',
  refused: 'a3doc refused this login.',
  expired: 'The a3doc session has ended.',
};

/**
 * Which sign-in the space goes on, in the platform's connector state: a random id, and for a person who
 * passed a3doc's MFA the token that gave, sealed. The platform's form stores what a person types and
 * nothing else, so the key the tokens are sealed with is made from the password and this id.
 */
export const SIGNED_IN_KEY = 'a3doc:signed-in';
interface SignedIn { id: string; sealed?: string }
/** The most the runtime allows in one derivation. */
const KEY_ROUNDS = 100_000;

async function keyFrom(password: string, connectionId: string, id: string): Promise<string> {
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(`a3doc:${connectionId}:${id}`), iterations: KEY_ROUNDS }, material, 256);
  return bytesToBase64(new Uint8Array(bits));
}

/** Start a new sign-in for this space, with the token a person's code gave when there was one. */
export async function keepSignIn(ctx: ScopedConnectionContext, login: A3docSecret, session?: A3docSession): Promise<void> {
  const id = bytesToBase64(crypto.getRandomValues(new Uint8Array(12)));
  const bound = `${ctx.connection.id}:${ctx.scope.scopeId}`;
  const kept: SignedIn = { id, ...(session ? { sealed: await seal(await keyFrom(login.password, ctx.connection.id, id), bound, session) } : {}) };
  await ctx.state.put(SIGNED_IN_KEY, kept);
  await ctx.state.put(SESSION_KEY, null);
}

/** The credential as a call uses it: what was typed, with this space's own sign-in in place of an older one's. */
async function secretOf(ctx: ScopedConnectionContext): Promise<A3docSecret> {
  const secret = a3docSecret.parse(ctx.secret);
  const kept = await ctx.state.get(SIGNED_IN_KEY) as SignedIn | undefined;
  if (!kept?.id) return secret;
  const { sessionToken: _token, sessionKey: _key, ...login } = secret;
  const sessionKey = await keyFrom(login.password, ctx.connection.id, kept.id);
  const session = kept.sealed ? await unseal(sessionKey, `${ctx.connection.id}:${ctx.scope.scopeId}`, kept.sealed) : undefined;
  return { ...login, sessionKey, ...(session ? { sessionToken: session.token } : {}) };
}

/** A fresh `sessionKey`, as credentials stored before the platform had a form for them hold one. */
export const newSessionKey = () => bytesToBase64(crypto.getRandomValues(new Uint8Array(32)));

/** Kept in connector state. `mark` ties it to the sign-in it belongs to. */
interface KeptSession { mark: string; sealed: string; signedInAt: string }

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');

/**
 * A mark of the sign-in a credential came from, safe to keep in the open: a hash of its random key,
 * or a constant for a credential without one (never a hash of the password, which could be guessed).
 */
async function markOf(secret: A3docSecret): Promise<string> {
  if (!secret.sessionKey) return 'password';
  return hex(await crypto.subtle.digest('SHA-256', encoder.encode(`a3doc:sign-in:${secret.sessionKey}`))).slice(0, 32);
}

const aesKey = async (sessionKey: string) =>
  crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', encoder.encode(`a3doc:session:${sessionKey}`)), 'AES-GCM', false, ['encrypt', 'decrypt']);

async function seal(sessionKey: string, bound: string, session: A3docSession): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(bound) }, await aesKey(sessionKey), encoder.encode(JSON.stringify(session))));
  const out = new Uint8Array(iv.length + body.length);
  out.set(iv); out.set(body, iv.length);
  return bytesToBase64(out);
}

/** The session in a sealed value, or undefined for one that will not open: it is then simply not used. */
async function unseal(sessionKey: string, bound: string, sealed: string): Promise<A3docSession | undefined> {
  try {
    const bytes = base64ToBytes(sealed);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: encoder.encode(bound) }, await aesKey(sessionKey), bytes.subarray(12));
    const session = JSON.parse(new TextDecoder().decode(plain)) as A3docSession;
    return typeof session.token === 'string' && typeof session.apiBase === 'string' ? session : undefined;
  } catch {
    return undefined;
  }
}

/** One-way mark of a token, keyed so that it cannot be tried out against the mark. */
const markOfToken = async (sessionKey: string, token: string) =>
  hex(await crypto.subtle.digest('SHA-256', encoder.encode(`a3doc:token:${sessionKey}:${token}`))).slice(0, 32);

/**
 * Run `work` with a client for this connection, keep the session it ends with, and record it when
 * a3doc asks for a person. `fresh` is a bind: the credential was just checked, so an earlier mark
 * is not asked about.
 */
export async function withA3docSession<T>(ctx: ScopedConnectionContext, options: A3docCallOptions, work: (client: A3docClient) => Promise<T>, fresh = false): Promise<T> {
  const secret = await secretOf(ctx);
  const mark = await markOf(secret);
  const journal = async <V>(key: string, value?: V | null) => options.journalOperation
    ? (await ctx.invoke<{ value: unknown }>(options.journalOperation, {
        key, ...(value === undefined ? {} : { value }),
        ...(key === SIGN_IN_KEY && value === null && ctx.scope.options.uploadCustomerMark !== undefined
          ? { uploadCustomerMark: await a3docUploadCustomerMark(ctx) } : {}),
      })).value as V | null | undefined
    : undefined;
  // A vertical too old to keep the mark answers with a refusal: the call then runs as it always did.
  const told = fresh ? undefined : await journal<A3docSignInNeeded>(SIGN_IN_KEY).catch(() => undefined);
  const mine = told && told.mark === mark && told.connectionId === ctx.connection.id ? told : undefined;
  if (mine?.needed) throw new A3docSignInNeededError(mine.reason);

  const bound = `${ctx.connection.id}:${ctx.scope.scopeId}`;
  const { sessionKey } = secret;
  const sealed = async (session: A3docSession): Promise<KeptSession> =>
    ({ mark, sealed: await seal(sessionKey!, bound, session), signedInAt: nowOf(options).toISOString() });
  const opened = async (row: Partial<KeptSession> | null | undefined, maxAgeMs = Infinity) =>
    sessionKey && row?.sealed && row.signedInAt && row.mark === mark && nowOf(options).getTime() - Date.parse(row.signedInAt) < maxAgeMs
      ? unseal(sessionKey, bound, row.sealed) : undefined;

  const row = await ctx.state.get(SESSION_KEY) as Partial<KeptSession> | undefined;
  // A session a person passed MFA for is used for as long as a3doc takes it, and only its renewal replaces it.
  const renewed = async () => opened(await journal<KeptSession>(SESSION_KEY));
  const start = secret.sessionToken ? (fresh ? undefined : await renewed().catch(() => undefined)) : await opened(row, SESSION_REUSE_MS);

  const renewOnce: A3docRenewal = async (deadToken, signIn) => {
    if (!options.journalOperation || !sessionKey) throw new A3docSessionEndedError('signIn');
    const latest = await renewed();
    if (latest && latest.token !== deadToken) return latest.token;
    const now = nowOf(options).getTime(), dead = await markOfToken(sessionKey, deadToken);
    const last = await journal<RenewalClaim>(RENEWAL_KEY);
    if (last && last.mark === mark && last.dead !== dead && now - Date.parse(last.at) < RENEW_PAUSE_MS) {
      throw new A3docRenewalPendingError(`a3doc ended the session soon after it was renewed, perhaps because the same user signed in elsewhere. Canopy renews it again within half an hour.`);
    }
    const claim = bytesToBase64(crypto.getRandomValues(new Uint8Array(12)));
    const held = await journal<RenewalClaim>(RENEWAL_KEY, { mark, dead, claim, at: new Date(now).toISOString() });
    if (held?.claim !== claim) {
      // Another call has this token's one renewal: go on with what it got.
      const age = held ? now - Date.parse(held.at) : Infinity;
      for (let i = 0; i < JOIN_TRIES && age < RENEWAL_UNDER_WAY_MS; i++) {
        await new Promise((resolve) => setTimeout(resolve, options.joinWaitMs ?? JOIN_WAIT_MS));
        const other = await renewed();
        if (other && other.token !== deadToken) return other.token;
      }
      if (age < RENEWAL_UNDER_WAY_MS) throw new A3docRenewalPendingError('Canopy is renewing the a3doc session in another call. This is tried again by itself.');
      throw new A3docSessionEndedError('signIn');
    }
    const token = await signIn();
    const apiBase = client.session()!.apiBase;
    const saved = await sealed({ apiBase, token });
    try {
      await journal(SESSION_KEY, saved);
    } catch {
      // a3doc already rotated the token. Retry the same journal write, without another renewal.
      try { await journal(SESSION_KEY, saved); }
      catch { throw new Error('Canopy renewed the a3doc session but could not save it.'); }
    }
    return token;
  };
  // Work that goes on past a failure (folder checks) gets the same answer again, not another wait.
  let gaveUp: unknown;
  const renew: A3docRenewal = async (deadToken, signIn) => {
    if (gaveUp) throw gaveUp;
    try { return await renewOnce(deadToken, signIn); } catch (error) { gaveUp = error; throw error; }
  };
  const client = clientFor(ctx.fetch, secret, options, start, secret.sessionToken ? renew : undefined);

  const tellRefusal = async () => {
    const reason = client.signInRefusal();
    if (reason) await journal<A3docSignInNeeded>(SIGN_IN_KEY, { connectionId: ctx.connection.id, mark, reason, since: nowOf(options).toISOString(), needed: true }).catch(() => undefined);
    return reason;
  };
  let result: T;
  try {
    result = await work(client);
  } catch (error) {
    const reason = await tellRefusal();
    throw reason ? new A3docSignInNeededError(reason) : error;
  }
  // Work that reports its failures instead of throwing (folder checks) is still refused a sign-in.
  if (await tellRefusal()) return result;

  const session = client.session();
  if (session && sessionKey && !secret.sessionToken) {
    if (!start || start.token !== session.token || start.apiBase !== session.apiBase) await ctx.state.put(SESSION_KEY, await sealed(session));
  } else if (row) {
    // Earlier versions kept the token here as it was.
    await ctx.state.put(SESSION_KEY, null);
  }
  // a3doc answered this sign-in, so a mark left by an earlier one (a call that ended late) is stale.
  if (told) await journal(SIGN_IN_KEY, null).catch(() => undefined);
  return result;
}
