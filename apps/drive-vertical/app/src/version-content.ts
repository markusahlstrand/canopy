/** Version history: where the content of a version is, when Canopy does not hold it. */
export const elsewhere = (source: string) => source === 'external' ? 'Stored in this space’s source'
  : source === 'removed' ? 'Content removed from Canopy. Only its date and size are left.' : null;

/** Bytes, as a person reads them. */
export function humanSize(bytes: number | null | undefined): string {
  if (bytes == null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['kB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}
