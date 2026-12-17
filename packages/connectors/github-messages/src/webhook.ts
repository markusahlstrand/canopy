/**
 * GitHub webhook deliveries, verified. Not used yet: Substrat has no inbound webhook routing for
 * an app-defined connector (substrat#4806), so the source polls. When it lands, the platform hands
 * a delivery here, and a verified one wakes the connection's alarm (`communication-sources.md` §10).
 *
 * GitHub signs the raw body with the webhook secret: `X-Hub-Signature-256: sha256=<hex HMAC-SHA256>`.
 * The comparison is constant-time, and nothing about the body or the secret is logged or returned.
 */
export const GITHUB_SIGNATURE_HEADER = 'x-hub-signature-256';
export const GITHUB_EVENT_HEADER = 'x-github-event';

/** The deliveries that change what the message source reads: they are a nudge, never the data. */
export const GITHUB_MESSAGE_EVENTS = [
  'issues', 'issue_comment', 'pull_request', 'pull_request_review', 'pull_request_review_comment',
  'discussion', 'discussion_comment', 'repository', 'member', 'installation_repositories',
] as const;

const encoder = new TextEncoder();
const bytes = (input: string | Uint8Array) => (typeof input === 'string' ? encoder.encode(input) : input);

export async function hmacSha256Hex(secret: string, body: string | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes(body)));
  return [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Equal strings, compared without leaving early. */
export function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/** Whether a delivery was signed with this webhook secret. The body must be the raw bytes received. */
export async function verifyGithubSignature(input: { secret: string; body: string | Uint8Array; signature: string | null | undefined }): Promise<boolean> {
  if (!input.secret || !input.signature?.startsWith('sha256=')) return false;
  const expected = `sha256=${await hmacSha256Hex(input.secret, input.body)}`;
  return constantTimeEqual(expected, input.signature.trim().toLowerCase());
}
