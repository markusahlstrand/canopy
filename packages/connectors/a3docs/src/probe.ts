import { connectionProbe, type ConnectionCredential, type ConnectionProbe } from '@substrat-run/contracts';
import type { ScopeHost } from '@substrat-run/kernel';
import { A3docError, A3docMfaRequiredError, canUploadAs, type A3docClient } from './client.js';
import { a3docSecret, clientFor, openA3docConnection, openSecret, type A3docOptions, type ConnectionRef } from './connection.js';

/**
 * No standing grants. Everything this connector lands goes through the vertical's own operation,
 * whose permission the binding names and `bindA3docScope` checks on the scope.
 */
export const A3DOC_CONNECTION_GRANTS: readonly string[] = [];

/** Check a credential that is not stored yet: the connect-time gate. */
export async function probeA3docSecret(raw: Record<string, string>, options: A3docOptions): Promise<ConnectionProbe> {
  const parsed = a3docSecret.safeParse(raw);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    return probeOf({ ok: false, refused: true, error: `incomplete credential: ${fields}` });
  }
  // A candidate from an MFA sign-in is judged by its token alone, so a wrong one is refused, not renewed.
  return probeWith(clientFor(options.fetch, parsed.data, options), parsed.data.companyCode, !!parsed.data.sessionToken);
}

/** Check the live connection's credential: **Test connection**. */
export async function probeA3docConnection(host: ScopeHost, connection: ConnectionRef, options: A3docOptions): Promise<ConnectionProbe> {
  const conn = await openA3docConnection(host.admin, options, connection);
  return probeWith(conn.client, conn.secret.companyCode, !!conn.secret.sessionToken);
}

/** {@link probeA3docSecret} for a stored credential a vertical-defined connector was handed. */
export async function probeA3docLive(raw: Readonly<Record<string, string>>, options: A3docOptions): Promise<ConnectionProbe> {
  const secret = a3docSecret.parse(raw);
  const probe = await probeWith(clientFor(options.fetch, secret, options), secret.companyCode, !!secret.sessionToken);
  // The stored token is the one the person's sign-in gave. The syncs have renewed it since, out of
  // this check's reach, so a3doc no longer taking it says nothing about the space's own session.
  return secret.sessionToken && probe.refused
    ? { ...probe, refused: false, error: 'a3doc has replaced the session of the last sign-in. Whether the space still has one shows in its last sync.' } : probe;
}

/**
 * Sign in, then read who that is. A refusal from a3doc (an `errorCode` while signing in) is a definite
 * answer about the credential; anything else (a timeout, a page that is not a3doc's JSON) is the
 * probe not being able to tell, which must never block a connect. With a session there is no
 * sign-in to make: reading who it is tests it, and a3doc refusing it is the same definite answer.
 */
async function probeWith(client: A3docClient, companyCode: string, hasSession = false): Promise<ConnectionProbe> {
  try {
    if (!hasSession) await client.signIn();
  } catch (e) {
    // The login is right; the space's own sign-in asks the person for the code (`bindA3docContext`).
    if (e instanceof A3docMfaRequiredError) {
      return probeOf({ ok: true, accountRef: companyCode, facts: [{ label: 'Company code', value: companyCode }, { label: 'Code', value: 'a3doc asks for one when you sign in' }] });
    }
    // An A3docError is a3doc answering: the address provider knows no such company, or sign-in
    // refused the user and password. Anything else is the network, and says nothing either way.
    return probeOf({ ok: false, refused: e instanceof A3docError, error: messageOf(e) });
  }
  try {
    const me = await client.userInfo();
    const upload = canUploadAs(me.role);
    return probeOf({
      ok: true,
      accountRef: companyCode,
      accountLabel: [me.name, me.email && `(${me.email})`].filter(Boolean).join(' ').slice(0, 200) || null,
      facts: [
        { label: 'Company code', value: companyCode },
        { label: 'Can upload', value: upload ? 'yes' : 'no: this a3doc user may only read' },
      ],
    });
  } catch (e) {
    return probeOf({ ok: false, refused: !!client.signInRefusal(), error: messageOf(e) });
  }
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 600);

function probeOf(p: Partial<ConnectionProbe> & { ok: boolean }): ConnectionProbe {
  return connectionProbe.parse({ refused: false, accountRef: null, accountLabel: null, facts: [], error: null, ...p });
}

/** The stored credential, reduced: identifiers whole, the password masked. */
export async function a3docCredentialSummary(host: ScopeHost, connection: ConnectionRef): Promise<ConnectionCredential> {
  const { secret } = await openSecret(host.admin, connection);
  return {
    fields: [
      { key: 'companyCode', label: 'Company code', value: secret.companyCode, masked: false },
      { key: 'user', label: 'User', value: secret.user, masked: false },
      { key: 'password', label: 'Password', value: '••••••••', masked: true },
      ...(secret.customerId ? [{ key: 'customerId', label: 'Uploads filed under', value: secret.customerId, masked: false }] : []),
    ],
  };
}
