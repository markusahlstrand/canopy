/**
 * What a search of Memory answers: the people, organisations and places a name finds, each with
 * what is known about it. Written for a reader that only sees the answer (an assistant), so every
 * fact says in its own words whether it holds, and nothing here can be used to decide or edit.
 */
import { z } from '@substrat-run/contracts';
import { ENTITY_TYPES, predicateById, type EntityType } from './ontology.js';

export const MEMORY_SEARCH_LIMIT = 10;
export const MEMORY_SEARCH_MAX = 25;

/** A fact's standing, spelled so that one read on its own cannot be taken for another. */
export const FACT_STATUS = {
  accepted: 'accepted',
  suggested: 'suggested: not confirmed',
  earlier: 'earlier: no longer current',
} as const;

/**
 * How a current value nobody confirmed is spelled (`src/agreement.ts`): accepted because several
 * documents agree. `undated`: fewer than three different document dates, so it may no longer be current.
 */
export const AGREED_STATUS = {
  dated: 'accepted automatically: several documents agree; no person confirmed it',
  undated: 'accepted automatically: several documents agree but fewer than three give different dates, so it may be out of date; no person confirmed it',
} as const;

const memorySource = z.object({
  fileId: z.string(), name: z.string(),
  /** The date of the document itself; null when it is not known. */
  documentDate: z.string().nullable(),
  /** When Memory recorded the fact. It says nothing about when the fact was true. */
  recordedAt: z.string(),
});

const memoryFact = <S extends readonly [string, ...string[]]>(...status: S) => z.object({
  status: z.enum(status),
  predicate: z.string(),
  value: z.string().optional(),
  /** Instead of `value`, for a personal identification number. */
  withheld: z.string().optional(),
  /** When the value is itself a person, organisation or place. */
  entityId: z.string().optional(),
  /** The employer a job title is held at. */
  employer: z.string().optional(),
  /**
   * Other wordings documents use for this same value, as a person confirmed ("Same meaning"):
   * not other values. Answer with `value`. At most five, from documents the caller can read.
   */
  alsoWrittenAs: z.array(z.string()).optional(),
  /** Newest document first, at most three; `documents` counts them all. */
  sources: z.array(memorySource),
  documents: z.number().int(),
});

export const memoryMatch = z.object({
  id: z.string(), type: z.enum(ENTITY_TYPES), name: z.string(),
  /** The other name it was found by, when it was merged from an entity of that name. */
  foundAs: z.string().optional(),
  accepted: z.array(memoryFact(FACT_STATUS.accepted, AGREED_STATUS.dated, AGREED_STATUS.undated)),
  suggested: z.array(memoryFact(FACT_STATUS.suggested)),
  earlier: z.array(memoryFact(FACT_STATUS.earlier)),
  /** There are more facts than listed here. */
  moreFacts: z.literal(true).optional(),
});
export type MemoryMatch = z.infer<typeof memoryMatch>;

export const memorySearchInput = z.object({
  query: z.string().trim().min(2).max(100),
  type: z.enum(ENTITY_TYPES).optional(),
  limit: z.number().int().min(1).max(MEMORY_SEARCH_MAX).optional(),
  cursor: z.string().min(1).max(64).optional(),
});

export const memorySearchResult = z.object({
  /** Best first. `rank` (0 is the whole name) lets the answers of several spaces be put in one order. */
  matches: z.array(memoryMatch.extend({ rank: z.number().int() })),
  truncated: z.boolean(),
  /** The last match's id, when there are more: pass it as `cursor`. */
  nextCursor: z.string().optional(),
});
export type MemorySearchResult = z.infer<typeof memorySearchResult>;

export const WITHHELD = 'A personal identification number is recorded but not shown here. drive_graph-entity has it.';

/** A Spanish DNI or NIE, or a Swedish VAT number made from a personnummer: a person's own number. */
const PERSONAL_NUMBER = /^(?:(?:ES)?(?:\d{8}[A-Z]|[XYZ]\d{7}[A-Z])|SE\d{2}[01]\d{7}01)$/;

/**
 * Whether a value identifies a private person to the authorities. Beyond the predicates the
 * vocabulary marks `sensitive`, a tax or VAT number is one when a person holds it, and a sole
 * trader filed as an organisation still carries their own.
 */
export const personalNumber = (type: EntityType, predicate: string, value: string | null) =>
  !!predicateById(predicate)?.sensitive
  || ((predicate === 'es:nif' || predicate === 'vatID') && (type === 'Person' || PERSONAL_NUMBER.test(value ?? '')));
