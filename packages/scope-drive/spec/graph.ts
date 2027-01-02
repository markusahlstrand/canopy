/**
 * The knowledge graph's wire shapes: a claim as the review UI reads it, and the extraction
 * the worker hands the scope. The vocabulary they are checked against is `ontology.ts`.
 */
import { z } from '@substrat-run/contracts';
import { ENTITY_TYPES, VALUE_KINDS, allowsAliases, meaningKey, normalizeValue, predicateById } from './ontology.js';

export const claimStatus = z.enum(['suggested', 'accepted', 'rejected', 'superseded']);
export type ClaimStatus = z.infer<typeof claimStatus>;

export const graphEntity = z.object({
  id: z.string(), type: z.enum(ENTITY_TYPES), name: z.string(), status: z.enum(['suggested', 'accepted']),
});
export type GraphEntity = z.infer<typeof graphEntity>;

/** What a claim is about, or points at: an entity, the document it was read from, or a value. */
export const graphNode = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('entity'), entity: graphEntity }),
  z.object({ kind: z.literal('document'), fileId: z.string(), name: z.string() }),
  z.object({ kind: z.literal('value'), valueKind: z.enum(VALUE_KINDS), value: z.string(), display: z.string() }),
]);
export type GraphNode = z.infer<typeof graphNode>;

const existingParty = z.object({ kind: z.literal('existing'), id: z.string().min(1) });
const newParty = z.object({ kind: z.literal('new'), type: z.enum(ENTITY_TYPES), name: z.string().min(1).max(200) });
export const manualFact = z.object({
  subject: z.discriminatedUnion('kind', [existingParty, newParty, z.object({ kind: z.literal('document') })]),
  predicate: z.string().min(1).max(60),
  object: z.discriminatedUnion('kind', [existingParty, newParty, z.object({ kind: z.literal('value'), value: z.string().min(1).max(300) })]),
  validTime: z.string().nullable(),
});
export type ManualFact = z.infer<typeof manualFact>;

export const documentFields = {
  dateIssued: 'Document date',
  identifier: 'Document number',
  totalPaymentDue: 'Total due',
  paymentDueDate: 'Due date',
} as const;
export const documentReading = z.object({
  id: z.string(), versionId: z.string(), predicate: z.enum(['dateIssued', 'identifier', 'totalPaymentDue', 'paymentDueDate']),
  value: z.string(), quote: z.string().nullable(),
});
export type DocumentReading = z.infer<typeof documentReading>;
export const isDocumentField = (predicate: string): predicate is DocumentReading['predicate'] =>
  Object.hasOwn(documentFields, predicate);
export const needsReview = (predicate: string) => predicate !== 'mentions' && !isDocumentField(predicate);

export const graphClaim = z.object({
  id: z.string(),
  subject: graphNode,
  predicate: z.string(),
  object: graphNode,
  fileId: z.string(), fileName: z.string().nullable(), versionId: z.string(),
  quote: z.string().nullable(), confidence: z.number().nullable(), extractedBy: z.string(),
  validTime: z.string().nullable(), ingestTime: z.string(),
  status: claimStatus, decidedBy: z.string().nullable(), decidedAt: z.string().nullable(),
  /** For a one-value predicate: the accepted value(s) accepting this one would replace. */
  replaces: z.array(z.string()),
  /** Latest dated evidence among readable replacements. Never the extraction date. */
  currentValidTime: z.string().nullable().optional(),
  currentDocuments: z.number().int().optional(),
  replacementUnavailable: z.boolean().optional(),
  /** Readable evidence already confirms this value in the same context. */
  matchesCurrent: z.boolean().optional(),
  /** Opaque precondition for file and queue decisions. */
  reviewToken: z.string().optional(),
  editToken: z.string().optional(),
  addressGroup: z.object({
    spellings: z.array(z.string()), preferred: z.string(), revision: z.string(), canManage: z.boolean(),
  }).optional(),
  employer: graphEntity.optional(),
  identifier: z.object({
    state: z.enum(['check', 'belongs', 'conflict']),
    holders: z.array(graphEntity),
    canReopen: z.boolean(),
  }).optional(),
  matchUndoId: z.string().optional(),
  /** On a reading bound to a fact ("Same meaning"): the value it counts as. Its own wording stays in `object`. */
  factValue: z.string().optional(),
  /**
   * On an accepted or earlier claim of a fact that allows other wordings: the wordings people said
   * mean the same, found in a document the reader can read. `documents` counts the readable ones
   * bound through it; `removable` when the reader may change Memory. `aliasRevision` is their state.
   */
  aliases: z.array(z.object({ id: z.string(), text: z.string(), documents: z.number().int(), removable: z.boolean() })).optional(),
  aliasRevision: z.string().optional(),
  /**
   * On a suggestion of a fact that allows other wordings: whether "Same meaning" can be chosen
   * (one readable current value, not already the same), whether the two wordings look alike — a
   * hint for emphasis only, never a decision — and the current value it would be kept as.
   */
  sameMeaning: z.object({ allowed: z.boolean(), hint: z.boolean(), current: z.string() }).optional(),
  currentVersionId: z.string().optional(),
  /** Source-specific access on review queue rows. */
  canWrite: z.boolean().optional(),
  /**
   * On a claim accepted automatically because documents agree (`decidedBy: 'auto:agreed'`), never
   * by a person: from how many documents the reader can open, whether three different document
   * dates carry it (`dated`; false: it may be old), and the newest date among those they can open.
   */
  agreement: z.object({ documents: z.number().int(), dated: z.boolean(), newestDate: z.string().nullable() }).optional(),
});
export type GraphClaim = z.infer<typeof graphClaim>;

export type GraphDecision = 'accept' | 'reject' | 'earlier' | 'same';

export function changeable(predicate: string) {
  const definition = predicateById(predicate);
  return definition?.cardinality === 'single' && definition.temporality === 'interval';
}

export function keptEarlier(c: Pick<GraphClaim, 'status' | 'decidedBy'>) {
  return c.status === 'superseded' && (c.decidedBy === 'auto:earlier' || !!c.decidedBy?.startsWith('earlier:'));
}

export function dateOrder(proposed?: string | null, current?: string | null) {
  if (!proposed || !current || proposed === current) return 'unknown';
  return proposed < current ? 'older' : 'newer';
}

export function reviewOptions(c: GraphClaim) {
  const conflict = !!c.replaces.length;
  const earlier = changeable(c.predicate) && !c.matchesCurrent;
  const order = dateOrder(c.validTime, c.currentValidTime);
  return { conflict, earlier, recommendEarlier: conflict && earlier && !c.replacementUnavailable && order === 'older',
    recommendAccept: !c.replacementUnavailable && (!conflict || order === 'newer') };
}

// Call once per space. Unlike display grouping, decisions require exact stored values:
// two differently cased strings can still supersede one another in the graph.
export function reviewGroups(claims: GraphClaim[]) {
  const groups = new Map<string, GraphClaim[]>();
  for (const c of claims) {
    if (c.status !== 'suggested' || !needsReview(c.predicate)) continue;
    const object = c.object.kind === 'value' ? [c.object.valueKind, c.object.value] : nodeKey(c.object);
    // Never decide a move back together with evidence from before the move.
    const order = c.replaces.length ? dateOrder(c.validTime, c.currentValidTime) : undefined;
    const key = JSON.stringify([nodeKey(c.subject), c.predicate, object, order]);
    const group = groups.get(key) ?? [];
    group.push(c);
    groups.set(key, group);
  }
  return [...groups.values()];
}

// Adjacent single-source statements can share a document heading and existing bulk controls.
export function reviewSections(groups: GraphClaim[][]) {
  const sections: { repeated: boolean; rows: GraphClaim[] }[] = [];
  for (const rows of groups) {
    const previous = sections.at(-1);
    if (rows.length === 1 && previous && !previous.repeated && previous.rows[0]!.fileId === rows[0]!.fileId)
      previous.rows.push(rows[0]!);
    else sections.push({ repeated: rows.length > 1, rows: [...rows] });
  }
  return sections;
}

// Only the writable evidence actually shown to this reviewer is selected.
export function reviewSelection(rows: GraphClaim[]) {
  const selected = rows.filter(c => c.canWrite && c.reviewToken);
  if (!selected.length) return undefined;
  return {
    fileId: selected[0]!.fileId,
    claimIds: selected.map(c => c.id),
    sourceFiles: selected.map(c => c.fileId),
    expected: selected.map(c => c.reviewToken!),
  };
}

export const factGroup = z.object({ documents: z.number().int(), claims: z.array(graphClaim) });
export type FactGroup = z.infer<typeof factGroup>;

export function nodeKey(node: GraphNode) {
  if (node.kind === 'entity') return ['entity', node.entity.id];
  if (node.kind === 'document') return ['document', node.fileId];
  const value = normalizeValue(node.valueKind, node.value)?.value ?? node.value;
  return [node.valueKind, node.valueKind === 'text' ? value.normalize('NFC').toLowerCase() : value];
}

// An import time says when the fact was learned, never when the document was written.
export function newestDocumentFirst(a: GraphClaim, b: GraphClaim) {
  return (b.validTime ?? '').localeCompare(a.validTime ?? '') || b.ingestTime.localeCompare(a.ingestTime) || a.id.localeCompare(b.id);
}

/**
 * The value a claim's object counts as when grouping facts: a bound reading counts as its fact,
 * and spelling variants of a fact that allows other wordings are one.
 */
export function factNodeKey(c: Pick<GraphClaim, 'predicate' | 'object' | 'factValue'>) {
  if (c.object.kind === 'value' && allowsAliases(c.predicate)) return [c.object.valueKind, meaningKey(c.factValue ?? c.object.value)];
  return nodeKey(c.object);
}

// One space per call. Group after source authorization, and retain every version of each document.
export function groupFacts(claims: GraphClaim[]): FactGroup[] {
  const groups = new Map<string, GraphClaim[]>();
  for (const c of claims) {
    const key = JSON.stringify([nodeKey(c.subject), c.predicate, c.addressGroup && c.addressGroup.spellings.length > 1 ? c.addressGroup.spellings : factNodeKey(c), c.employer?.id, c.status, keptEarlier(c)]);
    const rows = groups.get(key) ?? [];
    rows.push(c);
    groups.set(key, rows);
  }
  return Array.from(groups.values(), rows => ({
    documents: new Set(rows.map(c => c.fileId)).size,
    claims: rows.sort(newestDocumentFirst),
  }));
}

/**
 * One model reading of one version, as the worker parsed it — loosely typed on purpose: the
 * scope checks every entity and claim against the vocabulary and drops what does not fit,
 * so a model answer can never put a predicate or value kind into the graph that is not there.
 */
export const graphExtraction = z.object({
  fileId: z.string(), versionId: z.string(),
  extractedBy: z.string().min(1).max(120),
  /** The document's own date: when what it says was true. */
  validTime: z.string().max(40).nullable().optional(),
  entities: z.array(z.object({ ref: z.string().min(1).max(40), type: z.string().max(40), name: z.string().max(300) })).max(60),
  claims: z.array(z.object({
    subject: z.string().min(1).max(40),
    predicate: z.string().min(1).max(60),
    object: z.union([z.object({ ref: z.string().min(1).max(40) }), z.object({ value: z.string().max(600) })]),
    quote: z.string().max(2000).optional(),
    confidence: z.number().min(0).max(1).optional(),
  })).max(200),
});
export type GraphExtraction = z.infer<typeof graphExtraction>;

/** An entity reached from another, and how far away it is: documents count as a hop. */
export const graphConnection = z.object({ entity: graphEntity, depth: z.number().int(), via: z.array(z.string()) });

/** An entity as a list shows it: how many of the caller's readable documents it appears in. */
export const graphEntitySummary = z.object({ entity: graphEntity, documents: z.number().int() });
export type GraphEntitySummary = z.infer<typeof graphEntitySummary>;

/** What a merge did: the entity kept, how many went into it, and how many claims moved or settled. */
export const graphMergeResult = z.object({
  entity: graphEntity,
  merged: z.number().int(),
  /** Claims now about the kept entity that were about one of the merged ones. */
  moved: z.number().int(),
  /** Claims that became history: the same statement twice in one document, or one entity said to relate to itself. */
  superseded: z.number().int(),
});
export type GraphMergeResult = z.infer<typeof graphMergeResult>;

/** Why a fact several documents give is not accepted automatically (`src/agreement.ts`). */
export const AGREEMENT_MISSES = ['fewDocuments', 'lowConfidence', 'quoteNotFound', 'rejected', 'reopened', 'otherSubject', 'identityCheck', 'sameName'] as const;

const agreementExample = z.object({
  subject: z.string(), subjectId: z.string(), predicate: z.string(), value: z.string(),
  /** `dated`: three documents with three dates; `many`: five documents, dates or not. */
  path: z.enum(['dated', 'many']).nullable(),
  documents: z.array(z.object({ fileId: z.string(), name: z.string(), date: z.string().nullable(), counts: z.boolean() })),
  misses: z.array(z.enum(AGREEMENT_MISSES)),
});

/** What turning the rule on would do, over every waiting suggestion the reader may decide. */
export const agreementPreview = z.object({
  enabled: z.boolean(),
  /** The reader may turn it on or off (they manage the space). */
  canChange: z.boolean(),
  wouldAccept: z.object({
    total: z.number().int(), dated: z.number().int(), many: z.number().int(),
    byPredicate: z.array(z.object({ predicate: z.string(), dated: z.number().int(), many: z.number().int() })),
  }),
  /** Facts at least two documents give that the rule does not accept, by why (one fact may count under several). */
  nearMisses: z.object({ total: z.number().int(), byReason: z.array(z.object({ reason: z.enum(AGREEMENT_MISSES), count: z.number().int() })) }),
  /** Already accepted this way and readable by the reader. */
  acceptedNow: z.number().int(),
  examples: z.array(agreementExample),
  nearMissExamples: z.array(agreementExample),
});
export type AgreementPreview = z.infer<typeof agreementPreview>;
