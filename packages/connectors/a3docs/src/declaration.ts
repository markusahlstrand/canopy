/** What the drive may know of a3doc without asking for it by name: plain data, checked where the app lists its connectors. */
export const A3DOC_CONNECTOR = {
  provider: 'canopy.a3doc',
  name: 'a3doc',
  label: 'a3doc',
  kind: 'storage',
  restricted: false,
  // A step of its own after the version: it carries the other categories, and a3doc keeps what it was sent for ever.
  uploads: { when: 'after-version', newVersions: false, alsoIn: true, adoptsFolders: true, composeNames: false },
  // a3doc can only add documents.
  can: { createFolder: false, rename: false, move: false, delete: false },
  servesAgain: false,
  says: {
    cannot: "This space mirrors an a3doc folder, and a3doc can't {what}.",
    noUploads: "This space mirrors an a3doc folder, and its a3doc user can't upload.",
    emptyFolder: 'Documents added to this a3doc folder appear here.',
  },
} as const;
