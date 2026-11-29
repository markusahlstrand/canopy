/**
 * A file's better name as a file name: what a download is saved as, and what "Rename file to
 * this" renames it to. The better name is a person's pin, else Document AI's suggestion, else
 * the file's own name (`drive/set-file-name`). A suggestion already carries the file's
 * extension; a pin is as typed, so a pin without the file's extension gets it here — the
 * extension says what the bytes are, and a download called "Lease" opens in nothing.
 *
 * Shared by the worker (the content route's `Content-Disposition`) and the browser (download
 * links and the rename), so both say the same name.
 */
export interface FileNames {
  name: string;
  suggested_name?: string | null;
  pinned_name?: string | null;
}

/** The extension a name ends in — `.pdf`; `.tar.gz` counts as `.gz` — or '' when it has none. */
export const fileExtension = (name: string): string => /(\.[A-Za-z0-9]{1,10})$/.exec(name)?.[1] ?? '';

export function fileNameFor(file: FileNames): string {
  const better = (file.pinned_name ?? file.suggested_name ?? file.name).trim() || file.name;
  const extension = fileExtension(file.name);
  return extension && !better.toLowerCase().endsWith(extension.toLowerCase()) ? `${better}${extension}` : better;
}
