/**
 * Reading and changing a document's text over MCP. A text file is read as it is, so what is read can be
 * changed and saved; of anything else (a PDF, a Word file) there is the text that was extracted from it.
 * Saving makes the checks the app's own editor meets (`text-content.ts`), and a new version each time.
 */
import { HTTPException } from 'hono/http-exception';
import { z } from '@substrat-run/contracts';
import { isSealed, SEALED_SAYS, sealedEnding } from '@canopy/scope-drive/spec/model';
import { editableTextMime } from './editable-text.js';
import { editableVersion, MAX_EDIT_BYTES, MAX_EDIT_CHARS, saveText, type SavedText, type TextContentRecord } from './text-content.js';
import type { UploadTarget } from './upload.js';

/** What `drive/file-text-excerpt` gives at most. */
const MAX_EXTRACTED = 50_000;
const DEFAULT_CHARS = 50_000;
const place = {
  space: z.string().min(1).max(64).describe('The space it is in: a slug from drive_list-spaces.'),
  fileId: z.string().min(1).max(64).describe('The document: an id from drive_search or drive_list-folder.'),
};
export const readTextInput = z.object({
  ...place,
  offset: z.number().int().min(0).optional().describe('Continue a long text: the `next` of the part before.'),
  maxChars: z.number().int().min(1).max(100_000).optional().describe(`How many characters at most (default ${DEFAULT_CHARS}).`),
});
export const saveTextInput = z.object({
  ...place,
  expectedVersion: z.string().min(1).max(100).describe('The `versionId` drive_read-text gave. If the document has changed since, nothing is saved.'),
  edits: z.array(z.object({
    find: z.string().min(1).describe('Text that is in the document exactly once, character for character. Take a few words around it if it is there more often.'),
    replace: z.string().describe('What to put there instead. Empty removes it.'),
  })).min(1).max(100).optional().describe('Changes to parts of the text, made in order. The rest stays as it is. To add something, find the line before it and replace it with itself and the new text.'),
  text: z.string().max(MAX_EDIT_CHARS).optional().describe('The whole new text, instead of `edits`. What is left out is gone from the new version.'),
});

/** Refused before anything of it is read. */
function refuseSealed({ file, version }: Record_): void {
  if (!isSealed(file.name, version?.mime)) return;
  throw new HTTPException(422, { message: sealedEnding(file.name) === '.locked' ? 'This file is encrypted with a password, so what it says can’t be read or changed here. Someone who knows the password can open it in Canopy.' : SEALED_SAYS });
}

type Record_ = TextContentRecord & { version: (NonNullable<TextContentRecord['version']> & { blob_ref?: string | null }) | null };

/** The file as it is, where it is text that can be read here; null where only extracted text will do. */
async function exactText(target: UploadTarget, { file, version }: Record_): Promise<string | null> {
  if (version?.source !== 'blob' || !version.blob_ref || !editableTextMime(version.mime, file.name)) return null;
  const bytes = await target.read(version.blob_ref, MAX_EDIT_BYTES);
  if (!bytes) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
}

/** Where a part may end: never in the middle of a character that takes two. */
const cut = (text: string, at: number) => (at < text.length && /[\uD800-\uDBFF]/.test(text[at - 1] ?? '') ? at - 1 : at);

export async function readDocumentText(target: UploadTarget, input: z.infer<typeof readTextInput>) {
  const { fileId, offset = 0, maxChars = DEFAULT_CHARS } = input;
  const record = await target.scope.invoke<Record_>('drive/get-file', { fileId });
  const { file, version } = record;
  if (!version) throw new HTTPException(404, { message: 'This file has no content yet.' });
  refuseSealed(record);
  const exact = await exactText(target, record);
  let text = exact, whole = true;
  if (text === null) {
    const read = await target.scope.invoke<{ versionId: string; text: string; truncated: boolean } | null>('drive/file-text-excerpt', { fileId, maxChars: MAX_EXTRACTED });
    if (!read || read.versionId !== version.id) throw new HTTPException(404, { message: 'No text has been read from this file. It may be a picture or a scan, or not be read yet.' });
    ({ text } = read);
    whole = !read.truncated;
  }
  const end = cut(text, Math.min(text.length, offset + maxChars)) || text.length;
  return {
    fileId, name: file.name, mime: version.mime, versionId: version.id,
    text: text.slice(offset, end),
    /** Characters there are in all, and where the next part starts. */
    chars: text.length, next: end < text.length ? end : null,
    /** The file's own text, rather than what was extracted from it. */
    exact: exact !== null,
    canSave: exact !== null && !!record.canWrite && text.length <= MAX_EDIT_CHARS,
    ...(whole ? {} : { note: `Only the first ${text.length} characters of this document can be read here.` }),
  };
}

function edited(text: string, edits: { find: string; replace: string }[]) {
  for (const [i, { find, replace }] of edits.entries()) {
    const at = text.indexOf(find);
    const which = edits.length > 1 ? `Edit ${i + 1}: the` : 'The';
    if (at < 0) throw new HTTPException(422, { message: `${which} text to find is not in the document. Nothing was saved. It has to match character for character, line breaks too.` });
    if (text.indexOf(find, at + 1) >= 0) throw new HTTPException(422, { message: `${which} text to find is in the document more than once. Nothing was saved. Take more of what is around it.` });
    text = text.slice(0, at) + replace + text.slice(at + find.length);
  }
  return text;
}

export async function saveDocumentText(target: UploadTarget, input: z.infer<typeof saveTextInput>) {
  const { fileId, expectedVersion, edits } = input;
  if ((edits === undefined) === (input.text === undefined)) throw new HTTPException(400, { message: 'Pass either `edits` or the whole `text`, not both.' });
  const record = await target.scope.invoke<Record_>('drive/get-file', { fileId });
  refuseSealed(record);
  if (record.version && record.version.id !== expectedVersion) {
    throw new HTTPException(409, { message: 'The document has changed since that version. Nothing was saved. Read it again with drive_read-text and make the change to what it says now.' });
  }
  const { mime } = editableVersion(record, expectedVersion);
  const before = await exactText(target, record);
  // Whole text replaces what cannot be read too, but a change to a part needs the rest.
  if (before === null) throw new HTTPException(422, { message: 'This file is not text that can be changed here, or is too large.' });
  const text = edits ? edited(before, edits) : input.text!;
  if (text === before) return { fileId, name: record.file.name, versionId: expectedVersion, saved: false, chars: text.length };
  const written = await saveText({
    upload: (id, name, type, body) => target.store(id, name, type, body),
    record: (id, blobRef, expected) => target.scope.invoke<SavedText>('drive/record-version', { fileId: id, expectedCurrentVersion: expected, location: { source: 'blob', blobRef } }),
    afterWrite: () => target.afterWrite(),
  }, { ...record.file, id: fileId }, mime, expectedVersion, new TextEncoder().encode(text));
  return { fileId, name: record.file.name, versionId: written.current_version_id, saved: true, chars: text.length };
}
