/**
 * Files encrypted before they reached Canopy. What is in them can't be read here, so nothing tries to:
 * no text is taken from them, none is searched, and none is given to a model.
 *
 * Two kinds: files of the `age` format (`Report.pdf.age`), and the notes the Locked notes viewer
 * encrypts in the browser (`Diary.locked`). Everything that asks "is this encrypted?" asks here.
 */

/** The registered type of an age file. Canopy gives it only to bytes that start as one. */
export const AGE_TYPE = 'application/vnd.age';
/** A locked note, given only to what `lockedEnvelope` finds to be one. */
export const LOCKED_TYPE = 'application/vnd.canopy.locked+json';

const essence = (mime: string | null | undefined) => (mime ?? '').split(';')[0]!.trim().toLowerCase();

/** The ending that says a file is encrypted, or null. */
export const sealedEnding = (name: string): '.age' | '.locked' | null => {
  const lower = name.toLowerCase();
  return lower.endsWith('.age') ? '.age' : lower.endsWith('.locked') ? '.locked' : null;
};
/**
 * The name to keep as the one a file arrived with, once it is renamed; null when that is its name.
 * An ending that says "encrypted" counts as arrived with only while the file never went without it:
 * versions from before the types were told apart are taken for encrypted ones on the strength of it.
 */
export function arrivedName(original: string | null, from: string, to: string): string | null {
  const said = sealedEnding(original ?? from);
  const first = said && sealedEnding(from) !== said ? from : (original ?? from);
  const kept = sealedEnding(first) && sealedEnding(to) !== sealedEnding(first) ? to : first;
  return kept === to ? null : kept;
}
export const isSealedType = (mime: string | null | undefined): boolean => [AGE_TYPE, LOCKED_TYPE].includes(essence(mime));

/**
 * Whether a file is encrypted. The name is enough: a file kept on connected storage may have lost its type,
 * and an older locked note was stored as text. The type is enough too, whatever the file is called.
 */
export const isSealed = (name: string, mime?: string | null): boolean => sealedEnding(name) !== null || isSealedType(mime);

/** `isSealed` for a query: `name` and `mime` are columns, and `mime` may be null. */
export const sealedSql = (name: string, mime: string): string =>
  `(lower(${name}) LIKE '%.age' OR lower(${name}) LIKE '%.locked' OR lower(COALESCE(${mime}, '')) LIKE '${AGE_TYPE}%' OR lower(COALESCE(${mime}, '')) LIKE '${LOCKED_TYPE}%')`;

/** How much of the start of a file `startsAsAge` looks at. */
export const SEALED_LOOK = 64;
const starts = (bytes: Uint8Array, text: string) => bytes.byteLength >= text.length && [...text].every((ch, i) => bytes[i] === ch.charCodeAt(0));
/** An age file by its first bytes: as it is, or as the text `age --armor` writes. */
export const startsAsAge = (bytes: Uint8Array): boolean =>
  starts(bytes, 'age-encryption.org/v') || starts(bytes, '-----BEGIN AGE ENCRYPTED FILE-----');

/** The most a locked note is: what the text editor may save. */
export const LOCKED_MAX_BYTES = 800_000;
/** Is this the envelope a locked note is kept as? */
export function lockedEnvelope(text: string): boolean {
  try {
    const doc = JSON.parse(text) as { format?: unknown; cipher?: { iv?: unknown }; data?: unknown } | null;
    return doc?.format === 'canopy-locked' && typeof doc.cipher?.iv === 'string' && typeof doc.data === 'string';
  } catch {
    return false;
  }
}

/** Why these bytes can't be stored under this name, or null. */
export const notSealed = (name: string, start: Uint8Array): string | null =>
  sealedEnding(name) === '.age' && !startsAsAge(start)
    ? `'${name}' is not encrypted: a file whose name ends in .age has to be one the age format was used on. Encrypt it first, or take .age off its name.`
    : null;

/** What a person or an assistant is told when they ask what is in one. */
export const SEALED_SAYS = 'This file is encrypted, so Canopy can’t read what is in it. Download it and open it with the key or password it was encrypted with.';
