/**
 * What a person's half of an a3doc sign-in gives, and what a3doc's refusals mean. The sign-in itself
 * is made while the space is bound (`bindA3docContext`): only the connector holds the login.
 */
import { readMfaAddress } from './client.js';

/** a3doc's answer, or the pasted address, means this sign-in cannot go on. The message is for the person. */
export class A3docSignInRefusedError extends Error {
  constructor(message: string) { super(message); this.name = 'A3docSignInRefusedError'; }
}

/** The id in the address a person pasted, or a refusal that never repeats what they pasted. */
export function mfaCompletionOf(address: string): string {
  const read = readMfaAddress(address);
  if ('id' in read) return read.id;
  throw new A3docSignInRefusedError(read.problem === 'failed'
    ? 'a3doc could not confirm the code. Start again and enter the new code it emails.'
    : 'That is not the address of a3doc’s last page. Copy all of it, from https:// to the end.');
}

const NOT_CONFIRMED = 'a3doc did not confirm the code. Start again and enter the new code it emails.';
/** a3doc's own error codes for a sign-in, in words. */
export const SIGN_IN_WHY: Readonly<Record<number, string>> = {
  2: 'a3doc does not know this company code.',
  4: 'a3doc refused this user or password.',
  5: 'a3doc has blocked this user. Ask your gestoría to unblock it.',
  8: 'a3doc wants a new password for this user. Change it at a3doc, then sign in here.',
  95: NOT_CONFIRMED, 97: NOT_CONFIRMED, 98: NOT_CONFIRMED,
  96: 'This a3doc user has no email address to send the code to. Ask your gestoría to add one.',
};
