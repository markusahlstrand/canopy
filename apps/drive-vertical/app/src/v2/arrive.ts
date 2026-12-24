import { acceptInvite, ApiError, claimOwner, LOGIN_URL, whoami } from '../api';

/**
 * The two links that let someone in: `?invite=` gives a seat in a space, `?claim=` makes one its owner. Both are
 * credentials that work once, so the token leaves the address before anything is waited for. While its holder signs in
 * it waits in this tab's own storage: it reaches no server there, and goes with the tab.
 */
type Link = { kind: 'invite' | 'claim'; token: string; site: string | null };
const KEPT = 'canopy-arriving';

function kept(): Link | null {
  try {
    const link = JSON.parse(sessionStorage.getItem(KEPT) ?? 'null') as Link | null;
    return link && (link.kind === 'invite' || link.kind === 'claim') && typeof link.token === 'string' ? link : null;
  } catch {
    return null;
  }
}
function keep(link: Link | null) {
  try {
    if (link) sessionStorage.setItem(KEPT, JSON.stringify(link));
    else sessionStorage.removeItem(KEPT);
    return true;
  } catch {
    return false;
  }
}
const address = ({ kind, token, site }: Link) => '/?' + new URLSearchParams({ [kind]: token, ...(site ? { site } : {}) });

export type Arrival =
  /** The page is on its way somewhere else. */
  | 'leaving'
  /** Nobody arrived by a link, or it is over; and what to say about it. */
  | { said?: string };

const into = (site: string | null): Arrival => {
  // The page starts over in the space, since nothing of it was known here a moment ago.
  location.replace(site ? '/documents?' + new URLSearchParams({ space: site, folder: 'root' }) : '/');
  return 'leaving';
};

/** Takes in whoever came by a link, before the page asks who they are: until then they may be nobody here. */
export async function arrive(): Promise<Arrival> {
  const url = new URL(location.href);
  // Beside an open document `claim` is the fact it was opened from (document-panel/address.ts), and no way in.
  const kind = (['claim', 'invite'] as const).find((k) => url.searchParams.get(k) && !(k === 'claim' && url.searchParams.has('doc')));
  const link: Link | null = kind ? { kind, token: url.searchParams.get(kind)!, site: url.searchParams.get('site') } : kept();
  if (kind) history.replaceState(history.state, '', '/');
  if (!link) return {};
  const { token, site } = link;
  const what = link.kind === 'invite' ? 'The invitation' : 'The link';
  try {
    await (link.kind === 'invite' ? acceptInvite : claimOwner)(token, site);
    keep(null);
    return into(site);
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      // Not signed in. Sent to sign in once: whoever comes back without having done it is not sent round again.
      const waits = keep(link);
      if (!kind) return {};
      location.assign(LOGIN_URL + '?returnTo=' + encodeURIComponent(waits ? '/' : address(link)));
      return 'leaving';
    }
    if (!(error instanceof ApiError) || error.status >= 500) {
      // Not answered, which says nothing of the link: it is tried again the next time the page is opened.
      keep(link);
      return { said: `${what} could not be opened just now. Reload to try again.` };
    }
    keep(null);
    // Already in: signing in may itself have let them in, by the address the invitation was for.
    if (error.status === 409 && (await whoami(site).then((me) => !!me.principal, () => false))) return into(site);
    return { said: `${what} did not work: ${error.message.replace(/[.\s]+$/, '')}.` };
  }
}
