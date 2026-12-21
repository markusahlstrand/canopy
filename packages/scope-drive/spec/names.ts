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

/**
 * The extension a name ends in — `.pdf`, `.webmanifest`; `.tar.gz` counts as `.gz` — or '' when
 * it has none. Letters and digits after the last dot, of any length.
 */
export const fileExtension = (name: string): string => /(\.[A-Za-z0-9]+)$/.exec(name)?.[1] ?? '';

const endsWith = (name: string, extension: string) => name.toLowerCase().endsWith(extension.toLowerCase());

/**
 * `bytesName` names the bytes being saved when they are not the file's current version — an
 * offline copy of an older version, say — so the name ends in THEIR extension: a better name
 * that carries the current file's (as a suggestion does) has it swapped, never doubled.
 */
export function fileNameFor(file: FileNames, bytesName: string = file.name): string {
  let better = (file.pinned_name ?? file.suggested_name ?? file.name).trim() || file.name;
  const extension = fileExtension(bytesName);
  const current = fileExtension(file.name);
  if (current && !endsWith(current, extension) && endsWith(better, current) && better.length > current.length) {
    better = better.slice(0, -current.length);
  }
  return extension && !endsWith(better, extension) ? `${better}${extension}` : better;
}

/**
 * Letters Unicode does not take apart into a base letter and an accent (NFKD leaves `ø` whole),
 * with the plain letters a person types for them. Memory search folds names with it, and
 * `meaningKey` folds fact wordings with it, so both read "Søren" as "Soren" the same way.
 */
export const LETTERS = [['ø', 'o'], ['æ', 'ae'], ['œ', 'oe'], ['ß', 'ss'], ['ł', 'l'], ['đ', 'd'], ['ð', 'd'], ['þ', 'th'], ['ı', 'i']] as const;

/** `text` with the letters of `LETTERS` replaced. Expects lower case. */
export const foldLetters = (text: string) => LETTERS.reduce((s, [from, to]) => s.replaceAll(from, to), text);
