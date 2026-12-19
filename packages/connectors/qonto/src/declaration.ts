/** What the drive may know of Qonto without asking for it by name: plain data, checked where the app lists its connectors. */
export const QONTO_CONNECTOR = {
  provider: 'canopy.qonto',
  name: 'Qonto',
  label: 'Qonto',
  kind: 'inflow',
  restricted: true,
  // Read-only: nothing here goes back to Qonto.
  uploads: null,
  can: { createFolder: false, rename: false, move: false, delete: false },
  servesAgain: false,
  says: {
    cannot: "This space mirrors a Qonto account, so you can't {what} here.",
    noUploads: 'This space mirrors a Qonto account, so nothing can be uploaded here.',
    emptyFolder: 'New Qonto transactions and documents appear here.',
  },
} as const;
