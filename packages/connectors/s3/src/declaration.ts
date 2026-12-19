/** What the drive may know of an S3 bucket without asking for it by name: plain data, checked where the app lists its connectors. */
export const S3_CONNECTOR = {
  provider: 'canopy.s3',
  name: 'S3 bucket',
  label: 'S3',
  kind: 'storage',
  restricted: false,
  uploads: { when: 'with-version', newVersions: true, alsoIn: false, adoptsFolders: false, composeNames: true },
  // Carried out by `s3ItemsRequest` (a rename is a move). The drive asks for none of it yet: canopy#510.
  can: { createFolder: true, rename: true, move: true, delete: true },
  // Opening a file straight from the bucket needs substrat-run/substrat#4315; canopy#512 turns this on after it.
  servesAgain: false,
  says: {
    cannot: "This space mirrors an S3 bucket folder, and the drive can't {what} in it yet.",
    noUploads: 'This space mirrors an S3 bucket folder that takes no uploads.',
    emptyFolder: 'Files added to this folder in the bucket appear here.',
  },
} as const;
