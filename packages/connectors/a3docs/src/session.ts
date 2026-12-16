/**
 * How a hosted call gets its a3doc session, and what happens when a3doc gives none.
 *
 * - **Where tokens rest.** The credential is sealed by the platform; connector state is plain JSON.
 *   A connector cannot write its credential back, so a token got during a call is kept in state
 *   encrypted (AES-256-GCM) with the credential's own `sessionKey`. A credential without that key
 *   (connected before it existed) keeps no token: each call signs in.
 * - **A kept token is only ever a saving.** State writes are dropped when a call fails, so a renewed
 *   token can be lost. Nothing depends on it: the next call starts from the last one kept and
 *   renews again, with the password, which does not rotate.
 * - **When only a person can help** (MFA wanted, login refused, session ended), the connector says so
 *   through the vertical's journal operation, which survives the failed call, and every later call
 *   with the same sign-in fails at once without reaching a3doc. A new sign-in has a new mark, so it
 *   is never stopped by an old one's.
 */
import type { ScopedConnectionContext } from '@substrat-run/kernel';
import { base64ToBytes, bytesToBase64, type A3docClient, type A3docSession, type A3docSignInReason } from './client.js';
import { a3docSecret, clientFor, nowOf, type A3docOptions, type A3docSecret } from './connection.js';

/** Where a call keeps the a3doc session it has, in the platform's connector state for this scope. */
export const SESSION_KEY = 'a3doc:session';
/** Where the vertical's journal keeps that this space needs a person to sign in; see {@link A3docSignInNeeded}. */
export const SIGN_IN_KEY = 'a3doc:sign-in';
/** How long a session signed in for without MFA is reused before the connector signs in afresh. */
export const SESSION_REUSE_MS = 30 * 60 * 1000;
/** Calls in a row a3doc must refuse without saying why before a person is asked to sign in. */
const UNSURE_TRIES = 3;

/** Options of a call run for a vertical: `journalOperation` is where a needed sign-in is recorded. */
export type A3docCallOptions = A3docOptions & { journalOperation?: string };

/** What the vertical is told, and shows. Holds nothing secret: `mark` is a one-way mark of the sign-in. */
export interface A3docSignInNeeded {
  connectionId: string;
  mark: string;
  reason: A3docSignInReason;
  since: string;
  /** Calls refused in a row. Until `needed`, a3doc is still asked: it did not say why it refused. */
  tries: number;
  needed: boolean;
}

/** Every call after a3doc asked for a person, until one signs in. Thrown without reaching a3doc. */
export class A3docSignInNeededError extends Error {
  constructor(readonly reason: A3docSignInReason) {
    super(`${WHY[reason]} Sign in again from the space's source settings; nothing syncs until then.`);
    this.name = 'A3docSignInNeededError';
  }
}
const WHY: Record<A3docSignInReason, string> = {
  mfa: 'a3doc requires this user to confirm sign-in with MFA.',
  refused: 'a3doc refused this login.',
  expired: 'The a3doc session has ended.',
};

/** A fresh `sessionKey` for a credential about to be stored. */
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

/**
 * Run `work` with a client for this connection, keep the session it ends with, and record it when
 * a3doc asks for a person. `fresh` is a bind: the credential was just checked, so an earlier mark
 * is not asked about.
 */
export async function withA3docSession<T>(ctx: ScopedConnectionContext, options: A3docCallOptions, work: (client: A3docClient) => Promise<T>, fresh = false): Promise<T> {
  const secret = a3docSecret.parse(ctx.secret);
  const mark = await markOf(secret);
  const journal = async (value?: A3docSignInNeeded | null) => options.journalOperation
    ? (await ctx.invoke<{ value: unknown }>(options.journalOperation, { key: SIGN_IN_KEY, ...(value === undefined ? {} : { value }) })).value as A3docSignInNeeded | null | undefined
    : undefined;
  // A vertical too old to keep the mark answers with a refusal: the call then runs as it always did.
  const told = fresh ? undefined : await journal().catch(() => undefined);
  const mine = told && told.mark === mark && told.connectionId === ctx.connection.id ? told : undefined;
  if (mine?.needed) throw new A3docSignInNeededError(mine.reason);

  const bound = `${ctx.connection.id}:${ctx.scope.scopeId}`;
  const row = await ctx.state.get(SESSION_KEY) as Partial<KeptSession> | undefined;
  const kept = row && secret.sessionKey && row.sealed && row.signedInAt && row.mark === mark ? row as KeptSession : undefined;
  // A session a person passed MFA for is used for as long as a3doc takes it.
  const usable = kept && (secret.sessionToken || nowOf(options).getTime() - Date.parse(kept.signedInAt) < SESSION_REUSE_MS);
  const start = usable ? await unseal(secret.sessionKey!, bound, kept.sealed) : undefined;
  const client = clientFor(ctx.fetch, secret, options, start);

  const tellRefusal = async () => {
    const refusal = client.signInRefusal();
    if (!refusal) return null;
    const tries = (mine?.tries ?? 0) + 1, needed = refusal.sure || tries >= UNSURE_TRIES;
    await journal({ connectionId: ctx.connection.id, mark, reason: refusal.reason, since: mine?.since ?? nowOf(options).toISOString(), tries, needed }).catch(() => undefined);
    return needed ? refusal.reason : null;
  };
  let result: T;
  try {
    result = await work(client);
  } catch (error) {
    const reason = await tellRefusal();
    throw reason ? new A3docSignInNeededError(reason) : error;
  }
  // Work that reports its failures instead of throwing (folder checks) is still refused a sign-in.
  await tellRefusal();
  if (client.signInRefusal()) return result;

  const session = client.session();
  if (session && secret.sessionKey) {
    if (!start || start.token !== session.token || start.apiBase !== session.apiBase) {
      await ctx.state.put(SESSION_KEY, { mark, sealed: await seal(secret.sessionKey, bound, session), signedInAt: nowOf(options).toISOString() } satisfies KeptSession);
    }
  } else if (row) {
    // Earlier versions kept the token here as it was.
    await ctx.state.put(SESSION_KEY, null);
  }
  // a3doc answered this sign-in, so a mark left by an earlier one (a call that ended late) is stale.
  if (told) await journal(null).catch(() => undefined);
  return result;
}
