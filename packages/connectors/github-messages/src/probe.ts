import { connectionProbe, type ConnectionProbe } from '@substrat-run/contracts';
import type { FetchLike } from '@substrat-run/kernel';
import { createGithubClient, GithubError } from './client.js';

/**
 * Who the token is. Only 401 (and a 403 that is not a rate limit) is a verdict on the token; an
 * outage says nothing either way and must not block a connect.
 */
export async function probeGithubToken(raw: Readonly<Record<string, string>>, options: { fetch: FetchLike; apiBase?: string }): Promise<ConnectionProbe> {
  const token = raw.token?.trim();
  if (!token) return probeOf({ ok: false, refused: true, error: 'Paste a GitHub token.' });
  try {
    const user = await createGithubClient({ token, ...options, budget: 1 }).user();
    return probeOf({
      ok: true,
      accountRef: String(user.id),
      accountLabel: `@${user.login}`.slice(0, 200),
      facts: [{ label: 'Signed in as', value: `@${user.login}` }],
    });
  } catch (e) {
    const refused = e instanceof GithubError && (e.status === 401 || (e.status === 403 && !e.rateLimited));
    return probeOf({ ok: false, refused, error: refused ? 'GitHub refused this token.' : (e instanceof Error ? e.message : String(e)).slice(0, 600) });
  }
}

function probeOf(p: Partial<ConnectionProbe> & { ok: boolean }): ConnectionProbe {
  return connectionProbe.parse({ refused: false, accountRef: null, accountLabel: null, facts: [], error: null, ...p });
}
