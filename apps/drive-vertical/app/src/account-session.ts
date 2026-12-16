import type { Me } from './api';
import type { Session } from '@substrat-run/elements/session';

/** The element's session for this login, or null for nobody. Never a made-up persona. */
export function accountSession(auth: Me): Session | null {
  if (!auth.user) return null;
  const { name, email } = auth.user;
  return {
    // A principal is per space and may be absent; the avatar's colour only needs something stable.
    principal: auth.principal ?? email ?? name ?? 'account',
    display: name ?? email ?? 'Account',
    ...(email ? { email } : {}),
  };
}
