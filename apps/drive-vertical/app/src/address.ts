/**
 * Canopy is at the root. Before, it was at `/v2`, and the first version at the root and then at `/v1`:
 * copied links and bookmarks still say so.
 */

/** Where an address leads now, as a path. The same one when it did not move. */
export function current({ pathname, search, hash }: Pick<URL, 'pathname' | 'search' | 'hash'>): string {
  // One slash, or `/v2//elsewhere` would name another host.
  const was = /^\/v2(?:\/+(.*))?$/.exec(pathname);
  if (was) return '/' + (was[1] ?? '') + search + hash;
  if (pathname !== '/' && !/^\/v1(\/|$)/.test(pathname)) return pathname + search + hash;

  const query = new URLSearchParams(search);
  const [space, file, folder] = ['site', 'file', 'folder'].map((key) => query.get(key));
  // An invitation, or the link that makes someone the owner, names its space too: it is taken in first (v2/arrive.ts).
  if (query.has('claim') || query.has('invite')) return '/' + search + hash;
  if (query.has('settings')) return space ? '/settings/spaces/' + encodeURIComponent(space) : '/settings/spaces';
  // The oldest links name a folder by its path, which is not followed: they lead to the top of the space.
  if (space) return '/documents?' + new URLSearchParams({ space, ...(file ? { file } : { folder: folder || 'root' }) });
  // Without a space these meant the one that was open.
  if (file || folder || query.has('path') || query.has('view')) return '/documents';
  return '/' + search + hash;
}
