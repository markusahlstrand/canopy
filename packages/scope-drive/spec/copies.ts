/**
 * The operations that take Canopy's copy of a file away once the space's own storage holds it
 * (#512). What decides is `src/source-copies.ts`; these are its doors.
 */
import { z } from '@substrat-run/contracts';

const size = z.object({ count: z.number().int(), bytes: z.number() });
/** Copies that a person has to see before they go. `earlier`: the part of them held nowhere else. */
export const oldCopies = size.extend({ earlier: size });
export type OldCopies = z.infer<typeof oldCopies>;
/** The folders that keep a copy, as paths in the space (`''` is all of it). */
const keptIn = z.array(z.string()).max(200);

/**
 * What the storage said of one file. `same`: read back, and byte for byte the copy. `again`: no
 * backup folder holds it; ask at the next sync. `kept`: a backup folder holds it now. `different`: anything else, so nothing goes.
 */
export const copyAnswer = z.enum(['same', 'again', 'kept', 'different']);
export type CopyAnswer = z.infer<typeof copyAnswer>;
export const copyToCheck = z.object({
  attachmentId: z.string(), itemId: z.string(), sha256: z.string(), size: z.number(),
  /** Whether it is the content the file shows. An earlier version's is held nowhere else. */
  shown: z.boolean(),
});
export type CopyToCheck = z.infer<typeof copyToCheck>;

export const copyOperations = {
  /** Counts, and changes nothing. Null: this space's source can't open a file again, so nothing is ever removed. `all`: new copies too, for folders that are about to stop being backed up. */
  'drive/old-copies': {
    summary: 'Count the old copies a cleanup would remove', permission: 'drive:manage', mcp: false,
    input: z.object({ keptIn, all: z.boolean().optional() }), output: z.object({ old: oldCopies.nullable() }),
  },
  /** Removes nothing itself: it marks exactly the copies counted, and is refused when they are not what the person saw. */
  'drive/confirm-old-copies': {
    summary: 'Agree to remove the old copies that were counted', permission: 'drive:manage', mcp: false,
    input: z.object({ keptIn, seen: oldCopies }), output: z.object({ confirmed: z.number().int() }),
  },
  /** The folders to keep are changing: what the storage confirmed before counts no more, and every copy there is now goes only once a person agrees. */
  'drive/recheck-copies': {
    summary: 'Have the storage confirm every copy again', permission: 'drive:manage', mcp: false,
    input: z.object({}), output: z.object({ ok: z.literal(true) }),
  },
  /** The connector's side: copies whose content it should read back from the storage. */
  'drive/copies-to-check': {
    summary: 'Take the copies the storage should confirm', permission: 'drive:land-source', mcp: false,
    input: z.object({ limit: z.number().int().min(1).max(50) }), output: z.object({ copies: z.array(copyToCheck) }),
  },
  'drive/copy-checked': {
    summary: 'Record what the storage said of a copy', permission: 'drive:land-source', mcp: false,
    input: z.object({ attachmentId: z.string(), answer: copyAnswer, etag: z.string().max(1000).optional() }), output: z.object({ ok: z.literal(true) }),
  },
  /**
   * What is known of a content by its attachment, also once its bytes are gone: enough to tell that
   * an object still holds it. `keep`: its folder is backed up again, so it must not go.
   */
  'drive/copy-facts': {
    summary: 'Read the size and hash of a content Canopy has or had', permission: 'drive:land-source', mcp: false,
    input: z.object({ attachmentId: z.string(), keep: z.boolean().optional() }),
    output: z.object({ facts: z.object({ fileId: z.string(), sha256: z.string(), size: z.number(), held: z.boolean() }).nullable() }),
  },
  /** The worker's side: the next small batch. Nothing in it is decided until `drive/release-copy`. */
  'drive/copies-next': {
    summary: 'Read the next copies to work on', permission: 'drive:manage', mcp: false,
    input: z.object({}),
    output: z.object({
      /** Text read from a copy, to be stored by itself before the copy can go. */
      texts: z.array(z.object({ attachmentId: z.string(), fileId: z.string(), name: z.string(), text: z.string() })),
      /** Confirmed by the storage just now. */
      release: z.array(z.string()),
      /** Nothing points at these any more. */
      remove: z.array(z.string()),
    }),
  },
  'drive/keep-copy-text': {
    summary: 'Record where the text of a copy is kept', permission: 'drive:manage', mcp: false,
    input: z.object({ attachmentId: z.string(), textAttachmentId: z.string() }), output: z.object({ ok: z.literal(true) }),
  },
  /** Asks everything again, and only then stops pointing at the bytes. `kept` says why it did not. */
  'drive/release-copy': {
    summary: 'Check a copy once more and let go of it', permission: 'drive:manage', mcp: false,
    input: z.object({ attachmentId: z.string() }), output: z.object({ released: z.boolean(), kept: z.string().optional() }),
  },
  'drive/copy-removed': {
    summary: 'Record that bytes nothing pointed at are gone', permission: 'drive:manage', mcp: false,
    input: z.object({ attachmentId: z.string() }), output: z.object({ ok: z.literal(true) }),
  },
} as const;
