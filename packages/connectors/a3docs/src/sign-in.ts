/**
 * Signing a person in from the space itself, outside any connector call: the two halves of a3doc's
 * login form with its MFA page between them. The vertical runs each half in a request of its own,
 * and remembers only that this person started; what comes out is the credential to store.
 */
import { credentialBoundFetch, deadlineFetch, globalFetch, type FetchLike } from '@substrat-run/kernel';
import { A3DOC_MFA, A3docError, createA3docClient, readMfaAddress } from './client.js';
import type { A3docOptions, A3docSecret } from './connection.js';
import { newSessionKey } from './session.js';
import { A3DOC_HOSTS, A3DOC_VERTICAL_PROVIDER } from './vertical.js';

/** What a person types; the session fields are only ever set here. */
export type A3docLogin = Omit<A3docSecret, 'sessionToken' | 'sessionKey'>;

/** Either the credential to store, or the page where the person enters the code a3doc emails them. */
export type A3docSignIn = { secret: A3docSecret } | { challengeUrl: string };

/** a3doc's answer, or the pasted address, means this sign-in cannot go on. The message is for the person. */
export class A3docSignInRefusedError extends Error {
  constructor(message: string) { super(message); this.name = 'A3docSignInRefusedError'; }
}

const SIGN_IN_TIMEOUT_MS = 20_000;

/** The id in the address a person pasted, or a refusal that never repeats what they pasted. */
export function mfaCompletionOf(address: string): string {
  const read = readMfaAddress(address);
  if ('id' in read) return read.id;
  throw new A3docSignInRefusedError(read.problem === 'failed'
    ? 'a3doc could not confirm the code. Start again and enter the new code it emails.'
    : 'That is not the address of a3doc’s last page. Copy all of it, from https:// to the end.');
}

/**
 * Sign in with `login`, and with `mfaCompletionId` once the person has passed a3doc's MFA page. Throws
 * {@link A3docSignInRefusedError} for a refusal the person can act on, and whatever the transport
 * threw when a3doc could not be reached.
 */
export async function signInToA3doc(login: A3docLogin, mfaCompletionId?: string, options: Partial<A3docOptions> = {}): Promise<A3docSignIn> {
  const client = createA3docClient({
    credentials: login,
    fetch: boundFetch(options.fetch ?? globalFetch, login),
    ...(options.apiBase ? { apiBase: options.apiBase } : {}),
    ...(options.addressProvider ? { addressProvider: options.addressProvider } : {}),
  });
  try {
    if (mfaCompletionId === undefined) {
      const { mfaStatus, challengeUrl } = await client.beginSignIn();
      // Without MFA the connector signs in by itself, as it always has.
      if (mfaStatus === A3DOC_MFA.NONE || mfaStatus === A3DOC_MFA.OPTIONAL) return { secret: { ...login, sessionKey: newSessionKey() } };
      if (!challengeUrl) throw new A3docSignInRefusedError('a3doc wants a code to confirm this sign-in, but gave no page to enter it on. Check that the user has an email address in a3doc.');
      return { challengeUrl };
    }
    const { token } = await client.completeSignIn(mfaCompletionId);
    return { secret: { ...login, sessionToken: token, sessionKey: newSessionKey() } };
  } catch (error) {
    if (!(error instanceof A3docError)) throw error;
    throw new A3docSignInRefusedError(WHY[error.code] ?? error.message);
  }
}

const NOT_CONFIRMED = 'a3doc did not confirm the code. Start again and enter the new code it emails.';
const WHY: Record<number, string> = {
  2: 'a3doc does not know this company code.',
  4: 'a3doc refused this user or password.',
  5: 'a3doc has blocked this user. Ask your gestoría to unblock it.',
  8: 'a3doc wants a new password for this user. Change it at a3doc, then sign in here.',
  95: NOT_CONFIRMED, 97: NOT_CONFIRMED, 98: NOT_CONFIRMED,
  96: 'This a3doc user has no email address to send the code to. Ask your gestoría to add one.',
};

/** Held to the hosts the connector's own calls are held to (D-81), and to a deadline. */
const boundFetch = (fetch: FetchLike, login: A3docLogin): FetchLike => deadlineFetch(credentialBoundFetch(fetch, {
  provider: A3DOC_VERTICAL_PROVIDER, secret: { password: login.password }, bindings: { password: { hosts: A3DOC_HOSTS } },
}), SIGN_IN_TIMEOUT_MS);
