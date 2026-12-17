/**
 * Slack Events API requests, verified. Not used yet: Substrat has no inbound webhook routing for an
 * app-defined connector (substrat#4806), so the source polls. When it lands, the platform hands a
 * request here, and a verified one wakes the connection's alarm (`communication-sources.md` §10).
 *
 * Slack signs `v0:<timestamp>:<raw body>` with the app's signing secret:
 * `X-Slack-Signature: v0=<hex HMAC-SHA256>`, `X-Slack-Request-Timestamp: <seconds>`. A request more
 * than five minutes from now is refused, so a recorded one cannot be replayed. The comparison is
 * constant-time, and nothing about the body or the secret is logged or returned.
 */
export const SLACK_SIGNATURE_HEADER = 'x-slack-signature';
export const SLACK_TIMESTAMP_HEADER = 'x-slack-request-timestamp';
/** How far a request's timestamp may be from now. */
export const SLACK_SIGNATURE_WINDOW_S = 5 * 60;

const encoder = new TextEncoder();

async function hmacSha256Hex(secret: string, data: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
  return [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/** Whether a request was signed with this signing secret, recently. The body must be the raw bytes received. */
export async function verifySlackSignature(input: {
  signingSecret: string; body: string | Uint8Array;
  timestamp: string | null | undefined; signature: string | null | undefined; now: () => Date;
}): Promise<boolean> {
  if (!input.signingSecret || !input.signature?.startsWith('v0=') || !input.timestamp || !/^\d{1,12}$/.test(input.timestamp)) return false;
  if (Math.abs(input.now().getTime() / 1000 - Number(input.timestamp)) > SLACK_SIGNATURE_WINDOW_S) return false;
  const prefix = encoder.encode(`v0:${input.timestamp}:`);
  const body = typeof input.body === 'string' ? encoder.encode(input.body) : input.body;
  const data = new Uint8Array(prefix.length + body.length);
  data.set(prefix); data.set(body, prefix.length);
  return constantTimeEqual(`v0=${await hmacSha256Hex(input.signingSecret, data)}`, input.signature.trim().toLowerCase());
}
