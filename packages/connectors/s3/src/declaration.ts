/** What the drive may know of an S3 bucket without asking for it by name: plain data, checked where the app lists its connectors. */
export const S3_CONNECTOR = {
  provider: 'canopy.s3',
  name: 'S3 bucket',
  label: 'S3',
  kind: 'storage',
  restricted: false,
  uploads: { when: 'with-version', newVersions: true, alsoIn: false, adoptsFolders: false, composeNames: true, direct: { maxBytes: 50 * 1024 ** 3 } },
  // Carried out by `s3ItemsRequest`; a rename is a move.
  can: { createFolder: true, rename: true, move: true, delete: true },
  // A folder in a bucket is a prefix its objects share, so one can exist here before there is anything there.
  changes: { event: 's3.items-requested', newFolders: 'here-first' },
  // A move is a copy and a delete of every object, inside what one call may ask of the storage.
  limits: { moveObjects: 40, deleteItems: 20 },
  // Opening a file straight from the bucket needs substrat-run/substrat#4315; canopy#512 turns this on after it.
  servesAgain: false,
  // Where the platform's switch for it is on, and the storage answers as its links ask (`direct.ts`).
  opens: true,
  says: {
    cannot: "This space mirrors an S3 bucket folder, so you can't {what} here.",
    noUploads: 'This space mirrors an S3 bucket folder that takes no uploads.',
    emptyFolder: 'Files added to this folder in the bucket appear here.',
  },
} as const;
