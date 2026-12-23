/**
 * Canopy is at the root. Before, it was at `/v2`, and version 1 at the root: copied links, bookmarks
 * and invitations still say so. No imports: this decides which of the two to fetch.
 */
export const V1 = '/v1';
export const isV1 = (pathname: string) => /^\/v1(\/|$)/.test(pathname);

/** Where an address leads now, as a path. The same one when it did not move. */
export function current({ pathname, search, hash }: Pick<URL, 'pathname' | 'search' | 'hash'>): string {
  // One slash, or `/v2//elsewhere` would name another host.
  const was = /^\/v2(?:\/+(.*))?$/.exec(pathname);
  if (was) return '/' + (was[1] ?? '') + search + hash;
  if (pathname !== '/') return pathname + search + hash;

  const query = new URLSearchParams(search);
  const [space, file, folder] = ['site', 'file', 'folder'].map((key) => query.get(key));
  // Version 1 takes in a new person or owner, and finds a folder by its path.
  if (['claim', 'invite', 'path'].some((key) => query.has(key))) return V1 + search + hash;
  if (space && query.get('settings') === 'source') return '/settings/spaces/' + encodeURIComponent(space);
  if (space) return '/documents?' + new URLSearchParams({ space, ...(file ? { file } : { folder: folder || 'root' }) });
  // Without a space these mean the one version 1 has open.
  return file || folder || query.has('settings') ? V1 + search + hash : pathname + search + hash;
}
/** The same place in version 1, for what is only there. */
export function inV1(href: string) {
  const url = new URL(href, location.origin);
  return V1 + url.search + url.hash;
}
