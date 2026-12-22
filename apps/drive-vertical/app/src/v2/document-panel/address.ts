/**
 * Which document the side panel shows, as it is written in the address. Only opaque ids: the space's
 * slug, the file, the version and the fact it came from. Never a name, a quote or a value.
 */
export type DocTarget = {
  /** The space's slug. */
  space: string;
  fileId: string;
  /** The version the reader came from. Absent: the current one. */
  versionId?: string;
  /** The fact the reader came from, so a reload can find its quote again. */
  claimId?: string;
};
const keys = { fileId: 'doc', space: 'in', versionId: 'v', claimId: 'claim' } as const;

export function readTarget(query: URLSearchParams): DocTarget | null {
  const fileId = query.get(keys.fileId),
    space = query.get(keys.space);
  if (!fileId || !space) return null;
  return {
    space,
    fileId,
    ...(query.get(keys.versionId) && { versionId: query.get(keys.versionId)! }),
    ...(query.get(keys.claimId) && { claimId: query.get(keys.claimId)! }),
  };
}
/** The same address with the panel opened on `target`, or closed when it is null. */
export function withTarget(href: string, target: DocTarget | null): string {
  const url = new URL(href, 'http://canopy.invalid');
  // Taken away only where it is: any change writes the whole query anew, `%20` as `+`.
  for (const key of Object.values(keys)) if (url.searchParams.has(key)) url.searchParams.delete(key);
  if (target)
    for (const [field, key] of Object.entries(keys)) {
      const value = target[field as keyof DocTarget];
      if (value) url.searchParams.set(key, value);
    }
  return url.pathname + url.search + url.hash;
}
export const sameTarget = (a: DocTarget | null, b: DocTarget | null) =>
  !!a && !!b && a.space === b.space && a.fileId === b.fileId && a.versionId === b.versionId && a.claimId === b.claimId;
/** A key for the link a panel was opened from, to give focus back to it. */
export const linkKey = (t: Pick<DocTarget, 'space' | 'fileId'>) => t.space + '\u0000' + t.fileId;
