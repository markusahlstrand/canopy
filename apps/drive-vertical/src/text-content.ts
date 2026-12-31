import type { Context, Env, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

export const MAX_EDIT_CHARS = 200_000;
export const MAX_EDIT_BYTES = LOCKED_MAX_BYTES;
export { editableTextMime } from './editable-text.js';
import { isSealed, LOCKED_MAX_BYTES, LOCKED_TYPE, lockedEnvelope, sealedEnding } from '@canopy/scope-drive/spec/model';
import { editableTextMime } from './editable-text.js';
export interface TextContentRecord {
  file: { id: string; name: string };
  version: { id: string; source: string; mime: string } | null;
  canWrite?: boolean;
}
/** Where text is saved, as the caller there. */
export interface TextTarget {
  upload: (id: string, name: string, mime: string, body: Uint8Array) => Promise<string>;
  record: (id: string, attachment: string, expected: string) => Promise<SavedText>;
  afterWrite: (file: { id: string; name: string; versionId: string; mime: string }, bytes: Uint8Array) => Promise<void>;
}
interface TextSession extends TextTarget {
  getFile: (id: string) => Promise<TextContentRecord>;
}
export interface SavedText { id: string; current_version_id: string | null; [key: string]: unknown }

/** Whether this file's text may be replaced by someone who saw version `expected`, before its new text is looked at. */
export function editableVersion({ file, version, canWrite }: TextContentRecord, expected: string | undefined) {
  if (!canWrite) throw new HTTPException(403, { message: 'this file is read-only' });
  if (!version) throw new HTTPException(404, { message: 'this file has no content yet' });
  if (version.source !== 'blob') throw new HTTPException(501, { message: 'connected content cannot be edited here' });
  if (!editableTextMime(version.mime, file.name)) throw new HTTPException(415, { message: 'only text content can be edited here' });
  if (!expected || expected.length > 100) throw new HTTPException(400, { message: 'expectedVersion is required' });
  if (expected !== version.id) throw new HTTPException(409, { message: 'file changed — reload before saving' });
  return version;
}

/** Writes text as a new version on top of `expected`. For what `editableVersion` let through. */
export async function saveText(target: TextTarget, file: TextContentRecord['file'], mime: string, expected: string, bytes: Uint8Array): Promise<SavedText> {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes); }
  catch { throw new HTTPException(400, { message: 'text must be UTF-8' }); }
  if (text.length > MAX_EDIT_CHARS) throw new HTTPException(413, { message: 'text is too large to edit here' });
  const locked = lockedEnvelope(text);
  if (isSealed(file.name, mime) && !locked) throw new HTTPException(422, { message: `a ${sealedEnding(file.name) ?? 'encrypted'} file only accepts encrypted content` });
  const attachment = await target.upload(file.id, file.name, locked ? LOCKED_TYPE : mime, bytes);
  // The initial comparison saves work; this one guards concurrent writes during upload.
  const written = await target.record(file.id, attachment, expected);
  if (written.current_version_id) {
    await target.afterWrite({ id: file.id, name: file.name, mime, versionId: written.current_version_id }, bytes)
      .catch((error: unknown) => console.error('drive.text-index.failed', { fileId: file.id, error: String(error) }));
  }
  return written;
}

/** Save by file identity, with an atomic version comparison inside the scope. */
export function mountTextContent<E extends Env>(app: Hono<E>, resolve: (c: Context<E>) => Promise<TextSession | null>) {
  app.put('/api/files/:fileId/content', async (c) => {
    const session = await resolve(c);
    if (!session) throw new HTTPException(401, { message: 'unauthorized' });
    const id = c.req.param('fileId');
    const record = await session.getFile(id);
    const expected = c.req.query('expectedVersion');
    const version = editableVersion(record, expected);
    const chunks: Uint8Array[] = [];
    let length = 0;
    const reader = c.req.raw.body?.getReader();
    if (reader) {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          length += value.length;
          if (length > MAX_EDIT_BYTES) {
            await reader.cancel();
            throw new HTTPException(413, { message: 'text is too large to edit here' });
          }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); }
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return c.json(await saveText(session, { ...record.file, id }, version.mime, expected!, bytes), 201);
  });
}
