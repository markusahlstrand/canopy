// Zip admission ceilings, kept apart from ./zip so the worker can read them without loading fflate.

export interface ZipLimits {
  maxArchiveBytes: number;
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
}
/** Admission/allocation ceilings; callers may tighten these per import. */
export const DEFAULT_ZIP_LIMITS: Readonly<ZipLimits> = Object.freeze({
  maxArchiveBytes: 8 * 1024 * 1024, maxEntries: 256,
  maxEntryBytes: 4 * 1024 * 1024, maxTotalBytes: 16 * 1024 * 1024,
});

export function effectiveZipLimits(options: Partial<ZipLimits> = {}): ZipLimits {
  const limits = { ...DEFAULT_ZIP_LIMITS };
  for (const key of Object.keys(DEFAULT_ZIP_LIMITS) as (keyof ZipLimits)[]) {
    const value = options[key] ?? DEFAULT_ZIP_LIMITS[key];
    if (!Number.isSafeInteger(value) || value <= 0 || value > DEFAULT_ZIP_LIMITS[key]) throw new Error(`invalid ZIP limit: ${key}`);
    limits[key] = value;
  }
  return limits;
}

