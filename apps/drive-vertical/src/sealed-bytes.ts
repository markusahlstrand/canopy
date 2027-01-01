/**
 * Encrypted files where bytes come in and where text is read out of them.
 *
 * What a file is stored as follows from how its bytes start, never from what the sender said
 * (`@canopy/scope-drive` `spec/sealed.ts`). Every upload the worker makes for a person or a flow goes
 * through `typedUploads`, and everything a connector lands through `typedLandings`. Mail and files that
 * stay on the space's own storage are not handed to the worker: they are known by their name, and
 * `readingPlain` still looks at the bytes before any text is taken from them.
 */
import { substratError } from '@substrat-run/contracts';
import { isSizedByteStream, type AttachmentExtractor, type ByteBody, type ScopedConnectionContext } from '@substrat-run/kernel';
import type { ConnectorDefinition } from '@substrat-run/vertical-host/connectors';
import { AGE_TYPE, isSealed, isSealedType, LOCKED_MAX_BYTES, LOCKED_TYPE, lockedEnvelope, notSealed, SEALED_LOOK, startsAsAge } from '@canopy/scope-drive/spec/model';
import { peek } from './upload-limit.js';

/**
 * The encrypted type of these bytes, or null. `start` is the whole file, or how it starts where `whole` is
 * false: a locked note is only told from all of it, and is never large.
 */
export function sealedTypeOf(start: Uint8Array, whole = true): string | null {
  if (startsAsAge(start)) return AGE_TYPE;
  if (!whole || start.byteLength > LOCKED_MAX_BYTES) return null;
  const text = new TextDecoder().decode(start);
  return text.includes('canopy-locked') && lockedEnvelope(text) ? LOCKED_TYPE : null;
}

/** The type to store bytes as: the encrypted one where they are that, and never that where they are not. */
export const storedType = (declared: string, start: Uint8Array, whole = true): string =>
  sealedTypeOf(start, whole) ?? (isSealedType(declared) ? 'application/octet-stream' : declared);

type Input = { filename: string; contentType: string; body: ByteBody };
type Uploads<I, R> = { upload(input: I): Promise<R> };

/** How a body starts, and the same body from its start again. `whole`: that is all of it, as for a stream small enough to be a locked note. */
async function startOf(body: ByteBody): Promise<{ start: Uint8Array; whole: boolean; body: ByteBody }> {
  if (!isSizedByteStream(body)) return { start: body, whole: true, body };
  const looked = await peek({ stream: body.stream as unknown as ReadableStream<Uint8Array>, length: body.length }, body.length <= LOCKED_MAX_BYTES ? body.length : SEALED_LOOK);
  return { start: looked.start, whole: looked.start.byteLength >= body.length, body: looked.body as unknown as ByteBody };
}

/** Let go of a body that is not going to be stored, rather than leave it half read. */
export async function letGo(body: ByteBody | undefined): Promise<void> {
  if (body && isSizedByteStream(body)) await (body.stream as unknown as ReadableStream).cancel().catch(() => {});
}

type Looked = Awaited<ReturnType<typeof startOf>>;
async function refuse(name: string, { start, body }: Looked): Promise<void> {
  const why = notSealed(name, start);
  if (!why) return;
  await letGo(body);
  throw substratError('validation_failed', why);
}
/** Refuse a name that says a file is encrypted where it is not. The body it gives back is the one to go on with. */
export async function refuseNotSealed(name: string, body: ByteBody): Promise<ByteBody> {
  const looked = await startOf(body);
  await refuse(name, looked);
  return looked.body;
}

/** Uploads stored as what their bytes are. An empty file passes: a WebDAV client may fill it next. */
export const typedUploads = <I extends Input, R>(attachments: Uploads<I, R>): Uploads<I, R> => ({
  upload: async (input) => {
    const looked = await startOf(input.body);
    if (looked.start.byteLength) await refuse(input.filename, looked);
    return attachments.upload({ ...input, contentType: storedType(input.contentType, looked.start, looked.whole), body: looked.body });
  },
});

/** A connector's context whose files are typed the same way. Nothing is refused: the file is on the storage whatever its name says. */
export const typedLandings = (ctx: ScopedConnectionContext): ScopedConnectionContext => ({
  ...ctx,
  attachments: {
    open: (id) => ctx.attachments.open(id),
    upload: async (input) => {
      const { start, whole, body } = await startOf(input.body);
      return ctx.attachments.upload({ ...input, contentType: storedType(input.contentType, start, whole), body });
    },
  },
});
/** A connector that lands files, given `typedLandings` for all it does in a space. */
export function withTypedLandings(definition: ConnectorDefinition): ConnectorDefinition {
  const { sweep, dispatch } = definition;
  return {
    ...definition,
    ...(sweep ? { sweep: (ctx) => sweep(typedLandings(ctx)) } : {}),
    ...(dispatch ? { dispatch: (ctx, event) => dispatch(typedLandings(ctx), event) } : {}),
  };
}

/** The host's text readers, kept from encrypted files: by name and type before the bytes are fetched, and by the bytes themselves. */
export const readingPlain = (extractors: readonly AttachmentExtractor[]): AttachmentExtractor[] =>
  extractors.map((extractor) => ({
    name: extractor.name,
    ...(extractor.maxInputBytes === undefined ? {} : { maxInputBytes: extractor.maxInputBytes }),
    accepts: (contentType, filename) => !isSealed(filename, contentType) && extractor.accepts(contentType, filename),
    extract: async (input) => (sealedTypeOf(input.body) ? { text: '' } : extractor.extract(input)),
  }));
