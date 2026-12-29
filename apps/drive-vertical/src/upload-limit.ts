import { HTTPException } from 'hono/http-exception';
import type { ByteBody } from '@substrat-run/kernel';
import { HELD_BYTES, inMb, largestThrough } from './upload-size.js';

/**
 * How an upload is read, and why there is a number at all.
 *
 * A Worker isolate has 128 MB of memory for everything it is doing, so a file is only read whole up
 * to `HELD_BYTES`. A larger one is handed to the attachment surface as a stream: Substrat hashes and
 * counts it on its way into the store and never holds it. For that its size must be said beforehand,
 * and one that turns out to be another size is not stored at all.
 *
 * What is left is Cloudflare's own limit on a request (`MAX_UPLOAD_BYTES`), and what Substrat sends on
 * to a connected source (`MAX_SENT_BYTES`). Past those a file goes straight to the space's own storage.
 */

const sized = (header: string | null | undefined) => (header && /^\d+$/.test(header) ? Number(header) : null);

/**
 * The body of an upload: whole when it is small, as a stream when it is large. `connected`: whether the
 * space sends its files on. `said`: the size the caller gave another way, for when the header was lost.
 */
export async function takeUpload(req: Request, connected: () => Promise<boolean>, said?: string): Promise<ByteBody> {
  const length = sized(req.headers.get('content-length')) ?? sized(said);
  if (length === null || length <= HELD_BYTES) {
    return readBounded(req, HELD_BYTES, length === null ? `A file over ${inMb(HELD_BYTES)} must be sent with its size (content-length).` : undefined);
  }
  const most = largestThrough(length > largestThrough(true) && (await connected()));
  if (length > most || !req.body) {
    await req.body?.cancel().catch(() => {});
    throw new HTTPException(413, { message: `A file may be up to ${inMb(most)} here.` });
  }
  return { stream: req.body, length };
}

/** The first bytes of a stream, at least `least` of them where it has that many, and the same stream from its start. */
export async function peek(body: { stream: ReadableStream<Uint8Array>; length: number }, least: number) {
  const reader = body.stream.getReader();
  const read: Uint8Array[] = [];
  let have = 0;
  while (have < least) {
    const { done, value } = await reader.read();
    if (done) break;
    read.push(value);
    have += value.byteLength;
  }
  const start = new Uint8Array(have);
  let at = 0;
  for (const chunk of read) {
    start.set(chunk, at);
    at += chunk.byteLength;
  }
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = read.shift();
      if (next) return controller.enqueue(next);
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return { start, body: { stream, length: body.length } };
}

/**
 * Read the body, refusing anything past the cap — WITHOUT trusting `content-length`.
 *
 * The header is checked first because it turns the common case into a refusal that
 * costs nothing. It is not sufficient: it can be absent on a chunked upload and it can
 * lie, and a cap that a lying header defeats is not a cap. So the read is bounded too,
 * and stops the moment the accumulated length passes the limit rather than after.
 */
export async function readBounded(req: Request, limit = HELD_BYTES, refusal = `A file may be up to ${inMb(limit)}.`): Promise<Uint8Array> {
  const declared = Number(req.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > limit) {
    throw new HTTPException(413, { message: refusal });
  }
  if (!req.body) return new Uint8Array();

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new HTTPException(413, { message: refusal });
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return body;
}
