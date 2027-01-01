/**
 * Putting a file's bytes into a folder: the app's upload route, the assistant's `drive_upload-file`
 * and a redeemed upload link all go through `uploadToFolder`, so they make the same checks in the
 * same order and cannot drift apart.
 *
 *  1. `drive/ensure-file`: `drive:write` on the folder, then create-or-return by name. A source that
 *     takes no uploads (Qonto) refuses a new file here.
 *  2. The bytes, through the attachment surface (never through `invoke`), against that file.
 *  3. `drive/record-version`, which also queues the version's `arrived` for flows, in the same
 *     transaction as the version.
 *     In a bucket space it asks for the send too.
 *  4. `sendOnward`: the space's own source, where that is a step after the version (a3doc, with the
 *     other categories in `alsoIn`).
 *  5. Then the space's indexing and automation run, after the response where the runtime allows.
 *
 * What the assistant's two doors add in front is `uploadPreflight` (the folder, the source, the
 * categories, checked before anything is written) and `checkedUpload` (the type it is stored as,
 * from the name, where the bytes bear it out).
 */
import type { Context, Env, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { errorCodeOf } from '@substrat-run/contracts';
import { isSizedByteStream, type ByteBody } from '@substrat-run/kernel';
import { connectorOf, sourceAbilities } from './connector-list.js';
import { sendOnward } from './source-sends.js';
import { AGE_TYPE, notSealed, sealedEnding, segment, startsAsAge } from '@canopy/scope-drive/spec/model';
import { refuseNotSealed, letGo } from './sealed-bytes.js';
import { peek, takeUpload } from './upload-limit.js';

/** What one upload needs in one space, as the caller there. */
export interface UploadTarget {
  /** The caller's stub in the space. */
  scope: { invoke<T = unknown>(operation: string, input?: unknown): Promise<T> };
  /** Store bytes against a file through the attachment surface; the attachment id. */
  store(fileId: string, name: string, mime: string, body: ByteBody): Promise<string>;
  /** The bytes of an attachment, or null when it is gone or larger than `max`. */
  read(attachment: string, max: number): Promise<Uint8Array | null>;
  /** Index the write and start the space's automation (it is already queued). */
  afterWrite(): Promise<void>;
}

/** A file row as the drive returns it. */
export interface UploadedFile { id: string; folder_id: string; name: string; current_version_id: string | null; [key: string]: unknown }

export interface UploadOutcome {
  /** A new file, rather than one that was there already under that name. */
  created: boolean;
  /** Bytes were written: a new file, or a new version of one. */
  wrote: boolean;
  file: UploadedFile;
  /** Where a connected space sends it. `error`: the send was refused; the file is uploaded here all the same. */
  source: null | { provider: string; sent: boolean; alsoIn: string[]; error?: unknown };
}

/**
 * Put bytes into a folder. `existing` says what a live file already holding the name means:
 * `version` writes a new version of it (the app's drag-and-drop), `refuse` is a 409 (the app's
 * "New → …"), `keep` returns it untouched (the assistant: an a3doc copy can't be deleted, so a
 * retried call must not file it twice). A row holding the name with no version yet is an upload
 * that failed halfway, and is completed in every mode.
 */
export async function uploadToFolder(
  target: UploadTarget,
  asked: {
    folderId: string;
    name: string;
    mime: string;
    /** Read only once the caller may write here, so a refusal never buffers a large body. */
    body: () => Promise<ByteBody>;
    alsoIn?: string[];
    /** The caller ran `uploadPreflight` already: a link is spent by now, and a second refusal would lose the file. */
    checked?: boolean;
    existing: 'version' | 'refuse' | 'keep';
  },
): Promise<UploadOutcome> {
  // As the drive keeps a name (`segment`), so what is checked here is what the file is called.
  const input = { ...asked, name: asked.name.trim() };
  // Other folders are refused before anything is written, where the space files a document in one.
  if (input.alsoIn?.length && !input.checked) await uploadPreflight(target.scope, { folderId: input.folderId, alsoIn: input.alsoIn });
  // A name that says "encrypted" is held against the bytes before a file is made for them, or a refusal would
  // leave an empty one behind. Only for someone who may write here: anyone else is refused below, unread.
  let ready: ByteBody | undefined;
  if (sealedEnding(input.name) === '.age' && (await target.scope.invoke<{ canWrite?: boolean }>('drive/get-folder', { folderId: input.folderId })).canWrite) {
    ready = await refuseNotSealed(input.name, await input.body());
  }
  let file: UploadedFile;
  try {
    file = await target.scope.invoke<UploadedFile>('drive/ensure-file', { folderId: input.folderId, name: input.name });
  } catch (error) {
    await letGo(ready);
    throw error;
  }
  if (file.current_version_id) {
    if (input.existing !== 'version') await letGo(ready);
    if (input.existing === 'refuse') throw new HTTPException(409, { message: `This folder already has a file named '${input.name}'.` });
    if (input.existing === 'keep') return { created: false, wrote: false, file, source: null };
  }
  const created = !file.current_version_id;
  const body = ready ?? await input.body();
  const blobRef = await target.store(file.id, input.name, input.mime, body);
  // No mime or size passed: `record-version` reads both off the attachment row. Where a second
  // version is never wanted (`keep`, `refuse`), the first is written only if the file still has none:
  // two uploads racing to a new name both see it empty, and only one may become its version.
  const firstOnly = created && input.existing !== 'version';
  let written: UploadedFile & { queuedFor?: string };
  try {
    written = await target.scope.invoke('drive/record-version', {
      fileId: file.id, ...(firstOnly ? { expectedCurrentVersion: null } : {}), location: { source: 'blob', blobRef },
    });
  } catch (error) {
    if (!firstOnly || errorCodeOf(error) !== 'conflict') throw error;
    // The other upload won. Its file is the answer; these bytes stay an attachment no version names.
    const winner = await target.scope.invoke<UploadedFile>('drive/ensure-file', { folderId: input.folderId, name: input.name });
    if (!winner.current_version_id) throw error;
    if (input.existing === 'refuse') throw new HTTPException(409, { message: `This folder already has a file named '${input.name}'.` });
    return { created: false, wrote: false, file: winner, source: null };
  }

  // In a connected space an upload goes on to the space's source; its echo adopts this row (#358).
  let source: UploadOutcome['source'] = null;
  try {
    const sent = await sendOnward(target.scope, written, input.alsoIn);
    if (sent) source = { ...sent, sent: sent.error === undefined };
  } catch (error) {
    // Not even where it should go could be read. The file is uploaded, and the caller is told that.
    source = { provider: 'unknown', sent: false, alsoIn: [], error };
  }
  // The write queued itself for automation (Document AI, flows); the dispatcher takes it now.
  if (written.current_version_id) await target.afterWrite();
  return { created, wrote: true, file: written, source };
}

/** The most an assistant may send inline, as base64 in a tool call. */
export const MAX_INLINE_UPLOAD_BYTES = 5 * 1024 * 1024;
/** How long an upload link lasts. */
export const UPLOAD_LINK_TTL_MS = 10 * 60 * 1000;
/** How long a link to a folder lasts, and how many files it takes: by default, and at most. */
export const UPLOAD_FOLDER_LINK_TTL_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_FOLDER_LINK_FILES = 500;
export const MAX_FOLDER_LINK_FILES = 2000;
/** How deep beneath its folder one upload may go. */
const MAX_LEVELS = 20;
/** At most this many more categories (folders) a document is filed in. */
export const MAX_ALSO_IN = 10;

type Sniff = (bytes: Uint8Array) => boolean;

/**
 * A ZIP's entries, read from the archive's own structure: the end-of-central-directory record, each
 * central directory header, and the local file header it points at (whose name is the one read).
 * Null for anything that is not a well-formed ZIP. Data is kept for stored (uncompressed) entries.
 */
function zipEntries(b: Uint8Array): { name: string; stored: Uint8Array | null }[] | null {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);
  const sig = (at: number, value: number) => at >= 0 && at + 4 <= b.byteLength && u32(at) === value;
  let end = -1;
  for (let at = b.byteLength - 22; at >= Math.max(0, b.byteLength - 22 - 0xffff); at--) {
    if (sig(at, 0x06054b50)) { end = at; break; }
  }
  if (end < 0) return null;
  const count = u16(end + 10), size = u32(end + 12), offset = u32(end + 16);
  if (count > 10_000 || offset + size > end) return null;
  const names = new TextDecoder();
  const entries: { name: string; stored: Uint8Array | null }[] = [];
  for (let at = offset, i = 0; i < count; i++) {
    if (!sig(at, 0x02014b50) || at + 46 > end) return null;
    const method = u16(at + 10), compressed = u32(at + 20), local = u32(at + 42);
    if (!sig(local, 0x04034b50) || local + 30 > b.byteLength) return null;
    const nameLength = u16(local + 26), extra = u16(local + 28);
    const data = local + 30 + nameLength + extra;
    if (data + compressed > b.byteLength) return null;
    entries.push({
      name: names.decode(b.subarray(local + 30, local + 30 + nameLength)),
      stored: method === 0 ? b.subarray(data, data + compressed) : null,
    });
    at += 46 + u16(at + 28) + u16(at + 30) + u16(at + 32);
  }
  return entries;
}
/** An Office Open XML package: a ZIP holding `[Content_Types].xml`. */
const ooxml: Sniff = (b) => !!zipEntries(b)?.some((e) => e.name === '[Content_Types].xml');
/** An OpenDocument package: a ZIP whose stored `mimetype` entry names this very type. */
const odf = (mime: string): Sniff => (b) =>
  !!zipEntries(b)?.some((e) => e.name === 'mimetype' && e.stored !== null && new TextDecoder().decode(e.stored) === mime);

const startsWith = (bytes: Uint8Array, ...sig: number[]) => sig.every((b, i) => bytes[i] === b);
const ascii = (bytes: Uint8Array, at: number, text: string) => [...text].every((ch, i) => bytes[at + i] === ch.charCodeAt(0));
const ole: Sniff = (b) => startsWith(b, 0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1);
/** UTF-8 text with no NUL: a text type whose bytes are not text is something else named as text. */
const text: Sniff = (b) => {
  if (b.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(b);
    return true;
  } catch {
    return false;
  }
};
const pdf: Sniff = (b) => {
  // The header may sit after some leading bytes; readers look within the first 1 KB.
  const head = b.subarray(0, 1024);
  for (let i = 0; i + 5 <= head.length; i++) if (ascii(head, i, '%PDF-')) return true;
  return false;
};
/** A mail message: it opens with a header line (`Received: …`), and holds no NUL. Its text may be in any encoding. */
const mail: Sniff = (b) => {
  if (b.includes(0)) return false;
  return /^(?:\ufeff|From .*\r?\n)?[!-9;-~]+:/.test(new TextDecoder().decode(b.subarray(0, 1024)));
};
/** An iWork document: a ZIP holding `.iwa` archives, loose or in an `Index.zip`. */
const iwork: Sniff = (b) => !!zipEntries(b)?.some((e) => e.name.endsWith('.iwa') || e.name === 'Index.zip' || e.name.endsWith('/Index.zip'));
const HEIF_BRANDS = ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'];

/**
 * What a file is stored as when its name and bytes do not agree on a type below. It is served with `nosniff`, so a
 * browser saves it and never runs it: that is what makes it safe to take HTML, SVG and scripts too.
 */
export const OTHER_TYPE = 'application/octet-stream';

/**
 * The types an upload is recognized as, by extension: documents, images, office files, mail and drawings. The type
 * stored is the one named here, never the one a caller declares, and only where the bytes look like it. Every other
 * file is taken as `OTHER_TYPE`. Active content (HTML, SVG, scripts) must never be added here. A source that can't
 * delete a document again (a3doc) takes only these: see `uploadPreflight`.
 */
export const UPLOAD_TYPES: Record<string, { mime: string; sniff: Sniff }> = {
  pdf: { mime: 'application/pdf', sniff: pdf },
  png: { mime: 'image/png', sniff: (b) => startsWith(b, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) },
  jpg: { mime: 'image/jpeg', sniff: (b) => startsWith(b, 0xff, 0xd8, 0xff) },
  jpeg: { mime: 'image/jpeg', sniff: (b) => startsWith(b, 0xff, 0xd8, 0xff) },
  gif: { mime: 'image/gif', sniff: (b) => ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a') },
  webp: { mime: 'image/webp', sniff: (b) => ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP') },
  heic: { mime: 'image/heic', sniff: (b) => ascii(b, 4, 'ftyp') && HEIF_BRANDS.some((brand) => ascii(b, 8, brand)) },
  tif: { mime: 'image/tiff', sniff: (b) => startsWith(b, 0x49, 0x49, 0x2a, 0x00) || startsWith(b, 0x4d, 0x4d, 0x00, 0x2a) },
  tiff: { mime: 'image/tiff', sniff: (b) => startsWith(b, 0x49, 0x49, 0x2a, 0x00) || startsWith(b, 0x4d, 0x4d, 0x00, 0x2a) },
  txt: { mime: 'text/plain', sniff: text },
  md: { mime: 'text/markdown', sniff: text },
  csv: { mime: 'text/csv', sniff: text },
  json: { mime: 'application/json', sniff: text },
  xml: { mime: 'application/xml', sniff: text },
  /** A signed Facturae e-invoice. */
  xsig: { mime: 'application/xml', sniff: text },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', sniff: ooxml },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', sniff: ooxml },
  pptx: { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', sniff: ooxml },
  odt: { mime: 'application/vnd.oasis.opendocument.text', sniff: odf('application/vnd.oasis.opendocument.text') },
  ods: { mime: 'application/vnd.oasis.opendocument.spreadsheet', sniff: odf('application/vnd.oasis.opendocument.spreadsheet') },
  doc: { mime: 'application/msword', sniff: ole },
  xls: { mime: 'application/vnd.ms-excel', sniff: ole },
  ppt: { mime: 'application/vnd.ms-powerpoint', sniff: ole },
  rtf: { mime: 'application/rtf', sniff: (b) => ascii(b, 0, '{\\rtf') },
  pages: { mime: 'application/vnd.apple.pages', sniff: iwork },
  numbers: { mime: 'application/vnd.apple.numbers', sniff: iwork },
  key: { mime: 'application/vnd.apple.keynote', sniff: iwork },
  epub: { mime: 'application/epub+zip', sniff: odf('application/epub+zip') },
  eml: { mime: 'message/rfc822', sniff: mail },
  /** Drawings and building models: AutoCAD, IFC and SketchUp. */
  dwg: { mime: 'image/vnd.dwg', sniff: (b) => ascii(b, 0, 'AC10') },
  ifc: { mime: 'application/x-step', sniff: (b) => ascii(b, 0, 'ISO-10303-21;') },
  skp: { mime: 'application/vnd.sketchup.skp', sniff: (b) => startsWith(b, 0xff, 0xfe, 0xff, 0x0e, 0x53, 0x00, 0x6b, 0x00) },
  /** A voice message or other sound in an Ogg file. */
  opus: { mime: 'audio/ogg', sniff: (b) => ascii(b, 0, 'OggS') },
};

const extensionOf = (name: string) => {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};
/** The accepted type an extension names: own entries only, so `.constructor` or `.__proto__` names none. */
const typeFor = (name: string) => {
  const extension = extensionOf(name);
  return Object.hasOwn(UPLOAD_TYPES, extension) ? UPLOAD_TYPES[extension] : undefined;
};

/** The type a file of this name is stored as, if its bytes are of it. */
export const expectedTypeOf = (name: string): string => typeFor(name)?.mime ?? (sealedEnding(name) === '.age' ? AGE_TYPE : OTHER_TYPE);

/** The type a file of this name must be where only known types are taken, or a refusal naming them. */
export function uploadTypeOf(name: string): string {
  const type = typeFor(name);
  if (!type) {
    throw new HTTPException(415, { message: `Files named '.${extensionOf(name) || '(none)'}' can't be uploaded here. Accepted: ${Object.keys(UPLOAD_TYPES).join(', ')}.` });
  }
  return type.mime;
}

/**
 * The type these bytes are stored as under this name; an empty file is refused. `knownOnly` also refuses a name or
 * bytes of no known type, which are otherwise `OTHER_TYPE`.
 */
export function checkedUpload(name: string, bytes: Uint8Array, knownOnly = false): string {
  if (knownOnly) uploadTypeOf(name);
  if (bytes.byteLength === 0) throw new HTTPException(400, { message: 'The file is empty.' });
  return encryptedType(name, bytes, knownOnly) ?? settledType(name, !!typeFor(name)?.sniff(bytes), knownOnly);
}

/** An age file is one whatever it is called, and only one may be called so. Where only known types are taken, it is none. */
function encryptedType(name: string, start: Uint8Array, knownOnly: boolean): string | null {
  const why = notSealed(name, start);
  if (why) throw new HTTPException(422, { message: why });
  if (!startsAsAge(start)) return null;
  return knownOnly ? settledType(name, false, true) : AGE_TYPE;
}

function settledType(name: string, matches: boolean, knownOnly: boolean): string {
  if (matches) return expectedTypeOf(name);
  if (!knownOnly) return OTHER_TYPE;
  throw new HTTPException(415, { message: `The bytes are not a .${extensionOf(name)} file: check the name or the content.` });
}

/** As much of a large file as is looked at to tell its type. */
const LOOKED_AT = 4096;
/**
 * The same check for a file too large to hold, by how it starts. An Office file is an archive whose list of
 * contents is at its end, so there it is taken as one when it is an archive, as an iWork one is; an OpenDocument file
 * or an EPUB names its type first.
 */
export function checkedStart(name: string, start: Uint8Array, knownOnly = false): string {
  if (knownOnly) uploadTypeOf(name);
  const encrypted = encryptedType(name, start, knownOnly);
  if (encrypted) return encrypted;
  const type = typeFor(name);
  if (!type) return OTHER_TYPE;
  const { mime, sniff } = type;
  const zip = startsWith(start, 0x50, 0x4b, 0x03, 0x04);
  let good: boolean;
  if (sniff === ooxml || sniff === iwork) good = zip;
  else if (mime.startsWith('application/vnd.oasis.') || mime === 'application/epub+zip') good = zip && ascii(start, 30, `mimetype${mime}`);
  else if (sniff === text) {
    // Its last character may be cut in two.
    let end = start.length;
    for (let back = 0; back < 3 && end > 0 && (start[end - 1]! & 0xc0) === 0x80; back++) end--;
    good = text(start.subarray(0, end > 0 && start[end - 1]! >= 0xc0 ? end - 1 : start.length));
  } else good = sniff(start);
  return settledType(name, good, knownOnly);
}

/** Strict base64 to bytes, refusing more than `limit` decoded bytes before decoding them. */
export function decodeBase64(value: string, limit = MAX_INLINE_UPLOAD_BYTES): Uint8Array {
  const clean = value.replace(/\s+/g, '');
  if (Math.floor((clean.length * 3) / 4) - (clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0) > limit) {
    throw new HTTPException(413, { message: `Inline uploads are at most ${limit / 1024 / 1024} MB; use drive_create-upload-link for larger files.` });
  }
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw new HTTPException(400, { message: 'contentBase64 is not valid base64.' });
  }
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Before anything is written: the folder exists and the caller may add files to it, the space takes
 * uploads (a Qonto mirror does not), and every `alsoIn` folder is one they may write, in a space
 * that files a document in several. `knownOnly`: the space's source can't delete a document again, so
 * only a file of a known type goes there.
 */
export async function uploadPreflight(scope: UploadTarget['scope'], input: { folderId: string; alsoIn?: string[] }): Promise<{ knownOnly: boolean }> {
  const writable = async (folderId: string, what: string) => {
    const folder = await scope.invoke<{ id: string; canWrite?: boolean } | null>('drive/get-folder', { folderId }).catch(() => null);
    if (!folder) throw new HTTPException(404, { message: `There is no ${what} '${folderId}' in this space. drive_list-space-folders lists them.` });
    if (!folder.canWrite) throw new HTTPException(403, { message: `You can't add files to the ${what} '${folderId}': only someone who may write there (an owner or editor) can upload.` });
  };
  await writable(input.folderId, 'folder');
  const { source } = await scope.invoke<{ source: { provider: string; canUpload: boolean } | null }>('drive/get-source');
  if (source && !sourceAbilities(source).upload) {
    throw new HTTPException(403, { message: `${connectorOf(source.provider).says.noUploads} Upload to another space instead.` });
  }
  const known = { knownOnly: !!source && sourceAbilities(source).permanent };
  const alsoIn = input.alsoIn ?? [];
  if (!alsoIn.length) return known;
  if (!sourceAbilities(source).alsoIn) throw new HTTPException(400, { message: 'This space files a document in one folder, so alsoIn can\'t be used here.' });
  if (alsoIn.length > MAX_ALSO_IN) throw new HTTPException(400, { message: `A file can be filed in at most ${MAX_ALSO_IN} other folders.` });
  for (const id of alsoIn) await writable(id, 'category folder');
  return known;
}

/** Whether a space sends its files on to a source of its own, which takes less than Canopy keeps. */
export const isConnected = async (scope: UploadTarget['scope']) => !!(await scope.invoke<{ source: unknown }>('drive/get-source')).source;

/** A stored upload link, as redeeming it needs it. */
export interface UploadLink { sub: string; scopeId: string; folderId: string; name: string; alsoIn: string[]; expiresAt: number }

/** A stored link to a folder, for many files. */
export interface UploadFolderLink { sub: string; scopeId: string; folderId: string; filesLeft: number; expiresAt: number }

/** A fresh link token: 256 random bits, base64url, prefixed so a leaked one is recognizable. */
export function mintUploadToken(prefix: 'canopy_up_' | 'canopy_upf_' = 'canopy_up_'): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `${prefix}${btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

/** What a link is stored and looked up by: its token's SHA-256, never the token. */
export async function uploadTokenHash(token: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** What redeeming a link needs from the install. */
export interface UploadLinkAccess {
  /** The link, if it is still usable now: not expired, not used. */
  peek(tokenHash: string, now: number): Promise<UploadLink | null>;
  /** Mark it used, once: false when another request got there first (or it expired meanwhile). */
  claim(tokenHash: string, now: number): Promise<boolean>;
  /** The link's login in its space, as its principal there NOW, or null when it is no longer a member. */
  targetFor(sub: string, scopeId: string): Promise<UploadTarget | null>;
  now(): number;
}

/**
 * `PUT /api/upload-links/:token`: the raw bytes of the one file a link was minted for. The token is
 * the credential and the link names everything else (space, folder, name, categories), so the body
 * is all a caller sends. A cross-site browser cannot send it: a cross-origin PUT needs a CORS
 * preflight, and nothing here answers one.
 *
 * Checked again at redemption, because ten minutes is long enough for things to change: the login
 * must still be a member of the space and may still write the folder. The link is spent once the
 * body is read and its type checked, so a failure after that needs a new link.
 */
export function mountUploadLinks<E extends Env>(app: Hono<E>, resolve: (c: Context<E>) => Promise<UploadLinkAccess>) {
  app.put('/api/upload-links/:token', async (c) => {
    const access = await resolve(c);
    const hash = await uploadTokenHash(c.req.param('token'));
    const unusable = () => new HTTPException(410, { message: 'This upload link has expired or was already used. Ask for a new one with drive_create-upload-link.' });
    const link = await access.peek(hash, access.now());
    if (!link) throw unusable();
    const target = await access.targetFor(link.sub, link.scopeId);
    if (!target) throw new HTTPException(403, { message: 'You are no longer a member of the space this link uploads to.' });
    const { knownOnly } = await uploadPreflight(target.scope, { folderId: link.folderId, alsoIn: link.alsoIn });
    if (knownOnly) refuseOtherDeclared(c, link.name);
    return takeChecked(c.req.raw, link.name, target.scope, knownOnly, async (body, mime) => {
      if (!(await access.claim(hash, access.now()))) throw unusable();
      const outcome = await uploadToFolder(target, { folderId: link.folderId, name: link.name, mime, body: async () => body, alsoIn: link.alsoIn, checked: true, existing: 'keep' });
      return c.json(uploadResult(outcome), outcome.created ? 201 : 200);
    });
  });
}

/**
 * A request's file, checked and handed to `store`: whole when it is small, as it arrives when it is large, and
 * then told by how it starts. A refusal or a failure lets go of what has not been read.
 */
async function takeChecked<T>(request: Request, name: string, scope: UploadTarget['scope'], knownOnly: boolean, store: (body: ByteBody, mime: string) => Promise<T>): Promise<T> {
  let body = await takeUpload(request, () => isConnected(scope));
  let arriving: ReadableStream<Uint8Array> | undefined;
  let mime: string;
  try {
    if (isSizedByteStream(body)) {
      const looked = await peek({ stream: body.stream as unknown as ReadableStream<Uint8Array>, length: body.length }, LOOKED_AT);
      arriving = looked.body.stream;
      mime = checkedStart(name, looked.start, knownOnly);
      body = looked.body as unknown as ByteBody;
    } else mime = checkedUpload(name, body, knownOnly);
    return await store(body, mime);
  } finally {
    // One that was not stored is let go of rather than left half read.
    if (arriving && !arriving.locked) await arriving.cancel().catch(() => {});
  }
}

/** Where only known types are taken, a request that declares another than its name's is refused before its body is read. */
function refuseOtherDeclared(c: Context, name: string): void {
  const mime = uploadTypeOf(name);
  const declared = c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase();
  // `curl --data-binary` says a form unless told otherwise, and no form is ever taken here.
  if (declared && !['application/octet-stream', 'application/x-www-form-urlencoded', mime].includes(declared)) {
    throw new HTTPException(415, { message: `This link takes a ${mime} file ('${name}'), not ${declared}.` });
  }
}

/** The header a folder link's token is sent in: not the address, which a request log keeps. */
export const UPLOAD_LINK_HEADER = 'x-upload-link';

/** What using a folder link needs from the install. */
export interface UploadFolderLinkAccess extends Pick<UploadLinkAccess, 'targetFor' | 'now'> {
  peek(tokenHash: string, now: number): Promise<UploadFolderLink | null>;
  /** Take one file off it: how many are left after, or null when none was, it was ended, or it expired. */
  claim(tokenHash: string, now: number): Promise<number | null>;
  end(tokenHash: string): Promise<void>;
}

/**
 * Whether a folder link may be made for (or used in) a folder: as one upload, and only where a file filed
 * by mistake can be taken away again. A source that can't delete gets one link per document.
 */
export async function uploadFolderPreflight(scope: UploadTarget['scope'], folderId: string): Promise<void> {
  await uploadPreflight(scope, { folderId });
  const { source } = await scope.invoke<{ source: { provider: string; canUpload: boolean } | null }>('drive/get-source');
  if (source && sourceAbilities(source).permanent) {
    throw new HTTPException(403, { message: `${connectorOf(source.provider).name} can't delete a document again, so files go there one at a time: use drive_create-upload-link.` });
  }
}

type FolderRow = { id: string; path: string };

/** The folder at `levels` beneath `folderId`, made where missing. Each step is checked by the drive as the link's login. */
async function folderBeneath(scope: UploadTarget['scope'], folderId: string, levels: string[]): Promise<string> {
  let at = await scope.invoke<FolderRow>('drive/get-folder', { folderId });
  for (const name of levels) {
    const path: string = at.path ? `${at.path}/${name}` : name;
    const find = () => scope.invoke<FolderRow | null>('drive/folder-by-path', { path });
    let next = await find();
    if (!next) {
      // Two uploads to a new folder both ask for it; the one that comes second finds it there.
      const failed = await scope.invoke('drive/create-folder', { parentId: at.id, name }).then(() => null, (error: unknown) => ({ error }));
      next = await find();
      if (!next && failed) throw failed.error;
      if (!next) throw new HTTPException(409, { message: `The folder '${path}' is still being made. Try again in a moment.` });
    }
    at = next;
  }
  return at.id;
}

/** `Bilar/Yaris/ITV.pdf` as its folders and its name, each checked as a name, composed as every upload here is. */
function placeOf(raw: string): { levels: string[]; name: string } {
  const bad = (why: string) => new HTTPException(400, { message: `${why} The address ends in the file's path beneath the folder, each part percent-encoded: Bilar/Yaris/ITV%202026.pdf.` });
  const parts = raw.split('/').map((part) => {
    let name: string;
    try { name = decodeURIComponent(part).normalize('NFC'); } catch { throw bad('The path is not valid percent-encoding.'); }
    // Trimmed names are refused, not changed: the file would land under another name than was asked for.
    if (!segment.safeParse(name).success || name !== name.trim()) throw bad(`'${name}' can't be a name.`);
    return name;
  });
  const name = parts.pop()!;
  if (parts.length > MAX_LEVELS) throw bad(`A file goes at most ${MAX_LEVELS} folders down.`);
  return { levels: parts, name };
}

/**
 * `PUT /api/upload-folder/<path>`: one file into the folder a link names, or beneath it, with the token in
 * `x-upload-link`. The same checks as for a link to one file, for every file: the login is still a member
 * and may still write there, the type is told from the name and the bytes, and a name that is
 * taken returns the file that is there. `DELETE /api/upload-folder` ends the link.
 *
 * A browser page elsewhere can't send either: the header needs a CORS preflight, and nothing here answers one.
 */
export function mountUploadFolderLinks<E extends Env>(app: Hono<E>, resolve: (c: Context<E>) => Promise<UploadFolderLinkAccess>) {
  const PATH = '/api/upload-folder';
  const unusable = () => new HTTPException(410, { message: 'This upload link has expired, was ended, or has taken all its files. Ask for a new one with drive_create-upload-folder-link.' });
  const tokenOf = (c: Context<E>) => {
    const token = c.req.header(UPLOAD_LINK_HEADER);
    if (!token) throw new HTTPException(401, { message: `Send the link's token in the ${UPLOAD_LINK_HEADER} header.` });
    return uploadTokenHash(token);
  };
  app.put(`${PATH}/*`, async (c) => {
    const hash = await tokenOf(c);
    const access = await resolve(c);
    const link = await access.peek(hash, access.now());
    if (!link) throw unusable();
    // Read off the address itself: a `%2F` in a name must not turn into a folder.
    const { levels, name } = placeOf(new URL(c.req.url).pathname.slice(PATH.length + 1));
    const target = await access.targetFor(link.sub, link.scopeId);
    if (!target) throw new HTTPException(403, { message: 'You are no longer a member of the space this link uploads to.' });
    await uploadFolderPreflight(target.scope, link.folderId);
    // Never a source that can't delete (the preflight refuses one), so any type is taken.
    return takeChecked(c.req.raw, name, target.scope, false, async (body, mime) => {
      const filesLeft = await access.claim(hash, access.now());
      if (filesLeft === null) throw unusable();
      const folderId = await folderBeneath(target.scope, link.folderId, levels);
      const outcome = await uploadToFolder(target, { folderId, name, mime, body: async () => body, existing: 'keep' });
      return c.json({ ...uploadResult(outcome), filesLeft }, outcome.created ? 201 : 200);
    });
  });
  app.delete(PATH, async (c) => {
    const hash = await tokenOf(c);
    await (await resolve(c)).end(hash);
    return c.body(null, 204);
  });
}

/** An outcome as a caller reads it: what was filed where, and whether a connected source got it. */
export function uploadResult(outcome: UploadOutcome) {
  const { file, source } = outcome;
  return {
    created: outcome.created,
    file: { id: file.id, name: file.name, folderId: file.folder_id, currentVersionId: file.current_version_id },
    source: source && {
      provider: source.provider,
      sent: source.sent,
      alsoIn: source.alsoIn,
      ...(source.error === undefined ? {} : { pending: source.error instanceof Error ? source.error.message : String(source.error) }),
    },
  };
}
