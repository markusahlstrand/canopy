import { describe, expect, it, vi } from 'vitest';
import { defaultAttachmentExtractors } from '@substrat-run/attachment-extractors';
import { chooseAttachmentExtractor, runAttachmentExtractor, type ByteBody } from '@substrat-run/kernel';
import { AGE_TYPE, LOCKED_TYPE } from '@canopy/scope-drive/spec/model';
import { readingPlain, sealedTypeOf, storedType, typedLandings, typedUploads, withTypedLandings } from './sealed-bytes';

const bytes = (text: string) => new TextEncoder().encode(text);
const AGE = bytes('age-encryption.org/v1\n-> X25519 abcdefgh\n--- mac\nciphertext');
const LOCKED = bytes(JSON.stringify({ format: 'canopy-locked', v: 1, cipher: { name: 'AES-GCM', iv: 'aXY=' }, data: 'Y3Q=' }));
const PLAIN = bytes('What the garden needs');
const stream = (body: Uint8Array): ByteBody => ({ stream: new Response(body as never).body, length: body.byteLength }) as unknown as ByteBody;
const textOf = async (body: ByteBody) => new Response(('stream' in body ? body.stream : body) as BodyInit).text();

/** A store that keeps what it was given. */
function store() {
  const kept: { filename: string; contentType: string; text: string }[] = [];
  return { kept, upload: async (input: { filename: string; contentType: string; body: ByteBody }) => { kept.push({ filename: input.filename, contentType: input.contentType, text: await textOf(input.body) }); return { id: 'a' }; } };
}

describe('the type bytes are stored as', () => {
  it('follows from the bytes, not from what the sender said', () => {
    expect(sealedTypeOf(AGE)).toBe(AGE_TYPE);
    expect(sealedTypeOf(LOCKED)).toBe(LOCKED_TYPE);
    // Also written again by something that puts the long part first.
    expect(sealedTypeOf(bytes(JSON.stringify({ data: 'Y3Q='.repeat(200), cipher: { iv: 'aXY=' }, format: 'canopy-locked' })))).toBe(LOCKED_TYPE);
    expect(sealedTypeOf(PLAIN)).toBeNull();
    expect(storedType('application/pdf', AGE)).toBe(AGE_TYPE);
    expect(storedType(AGE_TYPE, PLAIN)).toBe('application/octet-stream');
    expect(storedType(LOCKED_TYPE, bytes('{"format":"canopy-locked"}'))).toBe('application/octet-stream');
    expect(storedType('text/plain', PLAIN)).toBe('text/plain');
  });

  it.each([['bytes', (b: Uint8Array): ByteBody => b], ['a stream', stream]] as const)('is set on an upload given as %s, whose bytes stay whole', async (_, body) => {
    const s = store();
    await typedUploads(s).upload({ filename: 'Report.pdf.age', contentType: 'application/octet-stream', body: body(AGE) });
    await typedUploads(s).upload({ filename: 'Garden.txt', contentType: AGE_TYPE, body: body(PLAIN) });
    await typedUploads(s).upload({ filename: 'Diary.locked', contentType: LOCKED_TYPE, body: body(LOCKED) });
    expect(s.kept).toEqual([
      { filename: 'Report.pdf.age', contentType: AGE_TYPE, text: new TextDecoder().decode(AGE) },
      { filename: 'Garden.txt', contentType: 'application/octet-stream', text: 'What the garden needs' },
      { filename: 'Diary.locked', contentType: LOCKED_TYPE, text: new TextDecoder().decode(LOCKED) },
    ]);
    await expect(typedUploads(s).upload({ filename: 'Garden.age', contentType: 'text/plain', body: body(PLAIN) })).rejects.toMatchObject({ code: 'validation_failed' });
    expect(s.kept).toHaveLength(3);
  });

  it('is set on what a connector lands, by its sweep and its deliveries, and nothing is refused there', async () => {
    const s = store();
    const land = vi.fn(async (ctx: { attachments: { upload: (input: unknown) => Promise<unknown> } }) => {
      await ctx.attachments.upload({ filename: 'Report.age', contentType: 'text/plain', body: AGE });
      await ctx.attachments.upload({ filename: 'Garden.age', contentType: 'text/plain', body: PLAIN });
    });
    const definition = withTypedLandings({ sweep: land, dispatch: land } as never) as unknown as { sweep: (ctx: unknown) => Promise<void>; dispatch: (ctx: unknown, event: unknown) => Promise<void> };
    const ctx = { attachments: { open: async () => null, upload: s.upload } };
    await definition.sweep(ctx);
    await definition.dispatch(ctx, {});
    expect(s.kept.map((k) => k.contentType)).toEqual([AGE_TYPE, 'text/plain', AGE_TYPE, 'text/plain']);
    expect(await typedLandings(ctx as never).attachments.open('a')).toBeNull();
  });
});

describe('text is never read out of an encrypted file', () => {
  const extractors = readingPlain(defaultAttachmentExtractors());
  const read = async (filename: string, contentType: string, body: Uint8Array) => {
    const extractor = chooseAttachmentExtractor(extractors, contentType, filename);
    return extractor ? runAttachmentExtractor(extractor, { body, contentType, filename }) : null;
  };
  it('by its name or type, before its bytes are fetched', async () => {
    for (const [name, type] of [['Diary.locked', 'text/plain'], ['Notes.txt.age', 'text/plain'], ['Notes.txt', AGE_TYPE], ['Diary', LOCKED_TYPE]] as const) expect(await read(name, type, PLAIN), name).toBeNull();
  });
  it('by its bytes, where neither says so', async () => {
    for (const body of [AGE, LOCKED]) expect(await read('Notes.txt', 'text/plain', body)).not.toMatchObject({ text: expect.stringMatching(/./) });
  });
  it('and still out of any other', async () => {
    expect(await read('Notes.txt', 'text/plain', PLAIN)).toMatchObject({ status: 'indexed', text: 'What the garden needs' });
  });
});
