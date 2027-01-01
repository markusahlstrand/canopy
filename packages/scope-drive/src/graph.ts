/**
 * The space's knowledge graph: claims read from documents, and the people, organisations and
 * places they are about (`spec/ontology.ts` for the vocabulary, migration 0018 for the tables).
 *
 * Rules that keep it trustworthy:
 *
 *  - **Claims, not facts.** A model reading becomes a `suggested` claim. Only a person makes it
 *    `accepted`. Nothing is overwritten: a newer one-value claim *supersedes* the older one,
 *    which stays as history.
 *  - **The vocabulary is closed.** A predicate, entity type or value the vocabulary does not
 *    know is dropped here, whatever the caller sent. A value with a bad checksum is a misread
 *    and is dropped too.
 *  - **Same value, same entity.** An extracted entity is matched to an existing one by a
 *    match-key value (VAT id, NIF, email, IBAN, …) first, then by its normalised name. Match
 *    keys are claims themselves, so there is no second table that can drift from them — except
 *    a contact's emails (`src/contacts.ts`), which a person wrote on the card and so outrank an
 *    email a document was read to have. A tax id a person confirmed outranks both.
 *  - **A contact is an entity.** A contact's id is its entity's id. Its entity is shown even
 *    before a document names it (the card is the space's, read with the space), a merge always
 *    keeps it, two contacts are never merged here, and it leaves Memory only with its card.
 *  - **Decided once.** A statement already accepted elsewhere is recorded as corroboration, not
 *    asked again. A value kept as history only carries forward to documents older than the current value.
 *  - **Two found to be one.** A person merges entities; every claim about them moves to the one
 *    kept, the merged rows stay as pointers to it, and their names keep finding it. The merge is
 *    logged with each claim as it was, so it is never a change that leaves no trace.
 *  - **You see what your documents say.** Every claim carries the file it was read from, and a
 *    claim, an entity or a connection is visible only through a live file the caller can read.
 *    A per-space graph joined at read time therefore never shows more than the reader's own
 *    access — the same rule a cross-space view will follow.
 */
import { substratError, type HandlerInput, type HandlerOutput } from '@substrat-run/contracts';
import { assertAllowed, ulid, type OperationContext, type OperationHandler } from '@substrat-run/kernel';
import { distinctPeople, holdersReadable, humanProof, identifierInfo, ownership, settleIdentifiers } from './identifier.js';
import { addressBook } from './address-book.js';
import { contactByEmail, isLiveContact } from './contacts.js';
import { sha256 } from './digest.js';
import { awayFrom, driveCheck, fileReader, filesOutside, hiddenFolders, reader, seenFrom, type HiddenFolder } from './access.js';
import { entityNames } from './entity-names.js';
import { agreementOf, AUTO_AGREED, restoreWithdrawn } from './agreement.js';
import { DRIVE_PERM } from './manifest.js';
import {
  allowsAliases, meaningKey, wordingsLookAlike, holderIdentifier, compareAddresses, documentRole, localityEvidence, looksLikeStreet, changeable, dateOrder, documentFields, isDocumentField, needsReview, type DocumentReading, groupFacts, factObject, isEntityType, nameKey, normalizeValue, predicateById, PREDICATES,
  type driveOperations, type ManualFact, type EntityType, type GraphClaim, type GraphNode, type SubjectType, type ValueKind,
} from '../spec/model.js';

const fileRef = (id: string) => ({ entityType: 'file', entityId: id }) as const;
const DOCUMENT = 'document';

export type EntityRow = { id: string; type: EntityType; name: string; name_key: string; status: 'suggested' | 'accepted'; merged_into: string | null };
export type ClaimRow = {
  id: string; subject_type: 'document' | 'entity'; subject_id: string; predicate: string;
  object_entity_id: string | null; object_kind: string; object_value: string | null;
  file_id: string; version_id: string; quote: string | null; confidence: number | null; extracted_by: string;
  valid_time: string | null; ingest_time: string; status: GraphClaim['status']; decided_by: string | null; decided_at: string | null;
};

/** Whether the caller may read a live file, asked once per file per call: the drive's own check (`access.ts`). */
export const readability = fileReader;

/** The entity an id stands for now: itself, or the one it was merged into. */
export function canonicalEntity(ctx: OperationContext, id: string): EntityRow | undefined {
  let row = ctx.sql.query<EntityRow>('SELECT * FROM graph_entities WHERE id = ?', [id])[0];
  // A merge points straight at the entity kept, so one hop is the rule; the bound only guards a loop.
  for (let hops = 0; row?.merged_into && hops < 5; hops++) {
    row = ctx.sql.query<EntityRow>('SELECT * FROM graph_entities WHERE id = ?', [row.merged_into])[0];
  }
  return row?.merged_into ? undefined : row;
}

// A previously accepted mention is a human decision. An automatic appearance alone never qualifies.
const historyClaim = "(status = 'superseded' AND (decided_by LIKE 'earlier:%' OR decided_by IN ('auto:earlier','auto:holder')))";
// A removal is a reversible visibility rule. No source or incoming edge is destroyed.
export const retained = (a = '') => `NOT EXISTS (SELECT 1 FROM graph_removals r WHERE
  r.entity_id = ${a}object_entity_id OR (${a}subject_type = 'entity' AND r.entity_id = ${a}subject_id))`;
const removed = (ctx: OperationContext, id: string) =>
  !!ctx.sql.query('SELECT entity_id FROM graph_removals WHERE entity_id = ?', [id]).length;
const removedClaim = (ctx: OperationContext, row: ClaimRow) =>
  (row.subject_type === 'entity' && removed(ctx, row.subject_id)) || (!!row.object_entity_id && removed(ctx, row.object_entity_id));
export const visibleClaim = `${retained()} AND (${historyClaim} OR status = 'accepted' OR (status = 'suggested' AND predicate <> 'mentions'))`;

/**
 * A document that no longer says anything about an entity, kept because the entity was made and
 * named from it (`entity-names.ts`). It states nothing, so it is in no profile, list or count.
 */
const NAMED_HERE = 'read:name';
const states = `COALESCE(decided_by, '') <> '${NAMED_HERE}'`;

/** Whether anything still said about an entity comes from a live file the caller can read. */
export async function entityVisible(ctx: OperationContext, readable: (fileId: string) => Promise<boolean>, id: string): Promise<boolean> {
  const files = ctx.sql.query<{ file_id: string }>(
    `SELECT DISTINCT file_id FROM graph_claims WHERE ((subject_type = 'entity' AND subject_id = ?) OR object_entity_id = ?)
      AND ${visibleClaim}`, [id, id],
  );
  for (const f of files) if (await readable(f.file_id)) return true;
  return false;
}

// Where a list was cut: the last entity shown to the caller, and how many whole scans since then
// held nothing they can read. Never a hidden entity's name or ID.
function entityCursor(cursor?: string): [string, string, string, number] {
  if (!cursor) return ['', '', '', 0];
  try {
    const v: unknown = JSON.parse(cursor);
    if (Array.isArray(v) && v.length === 4 && v.slice(0, 3).every((part) => typeof part === 'string')
      && Number.isSafeInteger(v[3]) && v[3] >= 0 && v[3] <= 1_000_000) return v as [string, string, string, number];
  } catch { /* invalid cursor */ }
  throw substratError('validation_failed', 'Invalid list cursor');
}

function factCursor(cursor?: string): [string, string, number] {
  if (!cursor) return ['', '', 0];
  try {
    const values: unknown = JSON.parse(cursor);
    if (Array.isArray(values) && values.length === 3 && typeof values[0] === 'string' && typeof values[1] === 'string'
      && Number.isSafeInteger(values[2]) && values[2] >= 0 && values[2] <= 2147483647) return [values[0], values[1], values[2]];
  } catch { /* invalid cursor */ }
  throw substratError('validation_failed', 'Invalid facts cursor');
}

// A normal page ends between subjects. Bound permission work even for a single
// enormous subject or a scan where none of the candidate files are readable.
async function factPage(ctx: OperationContext, kind: 'entity' | 'document', cursor: string | undefined, limit: number) {
  const [subject, id, skipped] = factCursor(cursor);
  const budget = 1000;
  // Before the budget: how much of it a page used, and that it ran out, are told to the caller.
  const away = filesOutside(await hiddenFolders(ctx), 'file_id');
  const rows = ctx.sql.query<ClaimRow>(
    `SELECT * FROM graph_claims WHERE subject_type = ? AND (subject_id, id) > (?, ?) AND status <> 'suggested' AND ${states} AND ${retained()} AND ${away.sql}
      ORDER BY subject_id, id LIMIT ? OFFSET ?`, [kind, subject, id, ...away.params, budget + 1, skipped * budget],
  );
  const readable = readability(ctx);
  const claims: ClaimRow[] = [];
  let count = 0;
  for (const row of rows.slice(0, budget)) {
    if (!(await readable(row.file_id))) continue;
    const previous = claims.at(-1);
    if (previous?.subject_id !== row.subject_id && ++count > limit && previous) {
      return { groups: groupFacts(await viewClaims(ctx, claims, 'profile')), nextFacts: JSON.stringify([previous.subject_id, previous.id, 0]) };
    }
    claims.push(row);
  }
  const groups = groupFacts(await viewClaims(ctx, claims, 'profile'));
  if (rows.length <= budget) return { groups };
  // Only name a readable boundary. An entirely hidden block advances by a
  // fixed window from the previous boundary, never by exposing a hidden ID.
  const last = claims.at(-1);
  const nextFacts = JSON.stringify(last ? [last.subject_id, last.id, 0] : [subject, id, skipped + 1]);
  return { groups, nextFacts, scanLimited: true };
}

const RANK: Record<GraphClaim['status'], number> = { accepted: 0, rejected: 1, suggested: 2, superseded: 3 };
const tripleKey = (c: ClaimRow) => `${c.subject_type}|${c.subject_id}|${c.predicate}|${c.object_entity_id ?? ''}|${c.object_value ?? ''}`;

export function employerId(ctx: OperationContext, row: ClaimRow) {
  if (row.predicate !== 'jobTitle') return undefined;
  return ctx.sql.query<{id: string}>(`SELECT e.object_entity_id AS id FROM graph_job_context j
    JOIN graph_claims e ON e.object_entity_id=j.employer_entity_id WHERE j.claim_id=? AND e.status='accepted'
    AND e.subject_id=? AND e.file_id=? AND e.predicate='worksFor' AND ${retained('e.')}`,
    [row.id, row.subject_id, row.file_id])[0]?.id;
}

// A title competes only within its employer, including the unassigned context.
// Suggestions have no context until a person confirms the employment link.
type Assignment = { employer_entity_id: string; evidence_claim_id: string; actor: string; recorded_at: string };
function assignment(ctx: OperationContext, id: string) {
  return ctx.sql.query<Assignment>(`SELECT employer_entity_id,evidence_claim_id,actor,recorded_at
    FROM graph_job_context WHERE claim_id=?`, [id])[0] ?? null;
}
// Keep a dormant link for a later employment undo, without treating it as
// an active employer when undoing this title edit.
function titleSnapshot(ctx: OperationContext, row: ClaimRow) {
  return { ...row, assignment: assignment(ctx,row.id), assignmentActive: !!employerId(ctx,row) };
}

function setAssignment(ctx: OperationContext, id: string, value: Assignment | null) {
  if (!value) ctx.sql.exec('DELETE FROM graph_job_context WHERE claim_id=?', [id]);
  else ctx.sql.exec(`INSERT OR REPLACE INTO graph_job_context
    (claim_id,employer_entity_id,evidence_claim_id,actor,recorded_at) VALUES (?,?,?,?,?)`,
    [id, value.employer_entity_id, value.evidence_claim_id, value.actor, value.recorded_at]);
}

const affectsTitle = (predicate: string) => predicate === 'worksFor' || predicate === 'jobTitle';

// "Same meaning" (migration 0038). A reading keeps what its document said; a meaning row says
// which fact it counts as. `factKey` is the one question every comparison of values asks.
export type Meaning = { fact_key: string; fact_text: string; alias_id: string | null; how: 'person' | 'auto' | 'merge';
  actor: string; recorded_at: string; change_id: string };
export function meaningOf(ctx: OperationContext, claimId: string): Meaning | null {
  return ctx.sql.query<Meaning>(`SELECT fact_key,fact_text,alias_id,how,actor,recorded_at,change_id
    FROM graph_claim_meaning WHERE claim_id=?`, [claimId])[0] ?? null;
}
function setMeaning(ctx: OperationContext, claimId: string, value: Meaning | null) {
  if (!value) ctx.sql.exec('DELETE FROM graph_claim_meaning WHERE claim_id=?', [claimId]);
  else ctx.sql.exec(`INSERT OR REPLACE INTO graph_claim_meaning
    (claim_id,fact_key,fact_text,alias_id,how,actor,recorded_at,change_id) VALUES (?,?,?,?,?,?,?,?)`,
    [claimId, value.fact_key, value.fact_text, value.alias_id, value.how, value.actor, value.recorded_at, value.change_id]);
}

/**
 * The value a claim counts as: the fact it is bound to, else its wording as `meaningKey` reads
 * it for a predicate that allows other wordings, else exactly what it says (as before 0038).
 */
export function factKey(ctx: OperationContext, row: Pick<ClaimRow, 'id' | 'predicate' | 'object_entity_id' | 'object_value'>): string {
  if (row.object_entity_id) return row.object_entity_id;
  if (!allowsAliases(row.predicate)) return row.object_value ?? '';
  return meaningOf(ctx, row.id)?.fact_key ?? meaningKey(row.object_value ?? '');
}

/**
 * A fact's shown value among its claims: the wording of the newest one a person or a document
 * gave directly (no meaning row), else the value its bound sources were filed under.
 */
function shownValue(ctx: OperationContext, rows: readonly ClaimRow[]): string {
  const direct = rows.filter(c => !meaningOf(ctx, c.id))
    .sort((a, b) => (b.valid_time ?? '').localeCompare(a.valid_time ?? '') || b.ingest_time.localeCompare(a.ingest_time) || b.id.localeCompare(a.id));
  return direct[0]?.object_value ?? meaningOf(ctx, rows[0]!.id)?.fact_text ?? rows[0]!.object_value ?? '';
}

// The claim with its meaning row, for a journal snapshot that undo can put back.
function withMeaning<T extends ClaimRow>(ctx: OperationContext, row: T): T & { meaning?: Meaning | null } {
  return allowsAliases(row.predicate) ? { ...row, meaning: meaningOf(ctx, row.id) } : row;
}

// Capture only the affected people's current values before writing. Legacy
// conflicts may shrink or remain unchanged, but never gain a competing value.
function titleGuard(ctx: OperationContext, changed: Iterable<{predicate: string; subject_id: string}>, entities: string[] = []) {
  const people = new Set(entities);
  for (const row of changed) if (affectsTitle(row.predicate)) people.add(row.subject_id);
  for (const id of entities) {
    for (const row of ctx.sql.query<{subject_id:string}>(`SELECT DISTINCT subject_id FROM graph_claims
      WHERE object_entity_id=? AND predicate='worksFor' AND status='accepted'`, [id]))
      people.add(row.subject_id);
  }
  const snapshot = () => {
    const groups = new Map<string, { person: string; company?: string; values: Set<string> }>();
    for (const person of people) {
      for (const title of ctx.sql.query<ClaimRow>(`SELECT * FROM graph_claims WHERE subject_type='entity'
        AND subject_id=? AND predicate='jobTitle' AND status='accepted' AND ${retained()}`, [person])) {
        const company = employerId(ctx,title);
        const key = JSON.stringify([person,company]);
        if (!groups.has(key)) groups.set(key,{person,company,values:new Set()});
        // A source bound to the current title ("Same meaning") is not a competing title.
        groups.get(key)!.values.add(factKey(ctx, title));
      }
    }
    return groups;
  };
  const before = snapshot();
  // Compare each original group separately, even when a merge renames its
  // person or employer. Unioning them would hide newly introduced conflicts.
  const canonical = (id?: string) => id && entities.includes(id) ? entities[0] : id;
  return (automatic = false) => {
    for (const {person,company,values} of snapshot().values()) {
      if (values.size < 2 || [...before.values()].some(old =>
        canonical(old.person) === person && canonical(old.company) === company &&
        [...values].every(value => old.values.has(value)))) continue;
      if (automatic) return false;
      throw substratError('conflict', company
        ? 'This would leave competing titles at one employer. Review the current title at that employer and reassign or correct it first.'
        : 'This would leave competing unassigned titles. Assign the current unassigned title to its employer or correct it first.');
    }
    return true;
  };
}

// An empty replacement set can mean either a new value or more evidence for the current one.
// `hidden`: aliases this reader may not use (no readable document carries them), which then
// connect nothing for them. Matching on the server, at ingest, is not limited to one reader.
function currentEvidence(ctx: OperationContext, row: ClaimRow, equivalents: string[] = [], context = { employer: employerId(ctx, row) },
  hidden: ReadonlySet<string> = new Set()) {
  const prior: ClaimRow[] = [], matching: ClaimRow[] = [];
  if (row.status === 'suggested' && predicateById(row.predicate)?.cardinality === 'single') {
    const key = factKey(ctx, row);
    const wordings = new Map<string, Map<string, string | null>>();
    // The current fact's own key, or one of its live aliases ("Same meaning").
    const sameFact = (c: ClaimRow) => {
      const fact = factKey(ctx, c);
      if (fact === key) return true;
      if (!allowsAliases(row.predicate) || row.subject_type !== 'entity') return false;
      if (!wordings.has(fact)) wordings.set(fact, factWordings(ctx, c, fact, context.employer));
      const alias = wordings.get(fact)!.get(key);
      return !!alias && !hidden.has(alias);
    };
    for (const c of ctx.sql.query<ClaimRow>(
      `SELECT * FROM graph_claims WHERE subject_type = ? AND subject_id = ? AND predicate = ? AND status = 'accepted' AND ${retained()}
         ORDER BY id`,
      [row.subject_type, row.subject_id, row.predicate],
    )) {
      if (employerId(ctx, c) !== context.employer) continue;
      // Compare the values the claims count as, so a bound source or a spelling variant is more evidence.
      if ((c.object_entity_id === row.object_entity_id && sameFact(c)) ||
          equivalents.includes(c.object_value ?? '')) matching.push(c);
      else prior.push(c);
    }
  }
  return { prior, matching };
}

function replacements(...args: Parameters<typeof currentEvidence>) {
  return currentEvidence(...args).prior;
}

// A hidden match must look like any other unavailable current evidence, even on a direct write.
async function matchState(matching: ClaimRow[], readable: ReturnType<typeof readability>) {
  if (!matching.length || !changeable(matching[0]!.predicate)) return;
  for (const row of matching) if (await readable(row.file_id)) return 'visible';
  return 'unavailable';
}

function newestDate(rows: readonly ClaimRow[]) {
  return rows.reduce<string | null>((date, c) => c.valid_time && (!date || c.valid_time > date) ? c.valid_time : date, null);
}

// With a current value, retain the strict comparison against its document date.
// Without one, only a dated human decision can establish the inclusive cutoff.
async function inheritsHistory(date: string | null, history: ClaimRow[], current: ClaimRow[],
  readable: ReturnType<typeof readability>) {
  if (!date || !history.length) return false;
  if (current.length) {
    for (const row of current) if (!await readable(row.file_id)) return false;
    return dateOrder(date, newestDate(current)) === 'older';
  }
  const through = newestDate(history);
  return !!through && date <= through;
}

// IDs distinguish even equal display values from different evidence. Keep other files' IDs off the wire.
function reviewToken(ctx: OperationContext, row: ClaimRow, prior: ClaimRow[], head?: string) {
  const state = (c: ClaimRow) => [c.id, c.version_id, c.subject_type, c.subject_id, c.predicate,
    c.object_entity_id, c.object_kind, c.object_value, c.status, c.valid_time, c.decided_at, employerId(ctx, c)];
  return sha256(JSON.stringify([state(row), prior.map(state), head]));
}

/** Claim rows as the UI reads them: names resolved, values displayed, what accepting would replace. */
async function viewClaims(ctx: OperationContext, rows: readonly ClaimRow[], mode?: 'review' | 'profile' | 'queue'): Promise<GraphClaim[]> {
  let hiddenForIdentifiers: Promise<HiddenFolder[]> | undefined;
  const entities = new Map<string, EntityRow>();
  const files = new Map<string, string | null>();
  const entity = (id: string) => {
    if (!entities.has(id)) {
      const row = ctx.sql.query<EntityRow>('SELECT * FROM graph_entities WHERE id = ?', [id])[0];
      if (row) entities.set(id, row);
    }
    return entities.get(id);
  };
  const fileName = (id: string) => {
    if (!files.has(id)) files.set(id, ctx.sql.query<{ name: string }>('SELECT name FROM drive_files WHERE id = ?', [id])[0]?.name ?? null);
    return files.get(id) ?? null;
  };
  const display = (kind: string, value: string) =>
    (kind === 'entity' ? value : normalizeValue(kind as ValueKind, value)?.display ?? value);
  const node = async (kind: 'document' | 'entity', id: string): Promise<GraphNode | null> => {
    if (kind === 'document') return { kind: 'document', fileId: id, name: fileName(id) ?? 'Deleted file' };
    const row = entity(id);
    return row ? { kind: 'entity', entity: await names.entityOf(row) } : null;
  };
  const readable = readability(ctx);
  const names = entityNames(ctx, readable);
  const book = addressBook(ctx, readable);
  const heads = new Map<string, string>();
  const writable = new Map<string, boolean>();
  const hiddenBy = new Map<string, Set<string>>();
  // Every reading of one automatic fact gets the same answer: worked out once per fact for this call.
  const agreements = new Map<string, ReturnType<typeof agreementOf>>();
  const agreement = (row: ClaimRow) => {
    const key = JSON.stringify([row.subject_id, row.predicate, row.object_value]);
    if (!agreements.has(key)) agreements.set(key, agreementOf(ctx, row, readable));
    return agreements.get(key)!;
  };
  let changesMemory: boolean | undefined;
  const out: GraphClaim[] = [];
  for (const row of rows) {
    const subject = await node(row.subject_type, row.subject_id);
    const object: GraphNode | null = row.object_entity_id
      ? await node('entity', row.object_entity_id)
      : { kind: 'value', valueKind: row.object_kind as ValueKind, value: row.object_value!, display: display(row.object_kind, row.object_value!) };
    if (!subject || !object) continue;
    if (mode && !writable.has(row.file_id))
      writable.set(row.file_id, (await driveCheck(ctx, DRIVE_PERM.write, fileRef(row.file_id))).allowed);
    if (mode !== 'queue' && writable.get(row.file_id) && !heads.has(row.file_id))
      heads.set(row.file_id, headVersion(ctx, row.file_id));
    const head = heads.get(row.file_id);
    const editable = head && (row.status === 'accepted' || (row.version_id === head &&
      (row.status === 'suggested' || row.decided_by === 'earlier:' + ctx.principal || row.decided_by === 'auto:holder')));
    const identifier = await identifierInfo(ctx,row,readable,!!editable,names,await (hiddenForIdentifiers ??= hiddenFolders(ctx)));
    const addressGroup = row.predicate === 'address' && row.object_value &&
      (row.status === 'accepted' || row.status === 'suggested' || row.decided_by?.startsWith('earlier:') || row.decided_by === 'auto:earlier')
      && await book.supported(row.object_value) ? await book.group(row.object_value) : undefined;
    const employer = employerId(ctx, row);
    // "Same meaning": aliases no readable document carries connect nothing for this reader.
    const wordable = row.subject_type === 'entity' && allowsAliases(row.predicate);
    const person = JSON.stringify([row.subject_id, row.predicate]);
    if (wordable && !hiddenBy.has(person)) hiddenBy.set(person, await hiddenAliases(ctx, readable, row));
    const hidden = hiddenBy.get(person) ?? new Set<string>();
    const { prior, matching } = mode === 'profile' ? { prior: [], matching: [] } : currentEvidence(ctx, row, addressGroup?.spellings, undefined, hidden);
    const match = await matchState(matching, readable);
    const matchUndoId = editable && row.version_id === head && (row.decided_by === 'auto:matched' || row.decided_by === 'auto:same')
      ? ctx.sql.query<{ group_id: string }>(
        "SELECT group_id FROM graph_edits WHERE file_id=? AND claim_id=? AND actor=? AND action='match' AND undone_at IS NULL",
        [row.file_id, row.id, ctx.principal])[0]?.group_id : undefined;
    const visible: ClaimRow[] = [];
    for (const other of prior) if (await readable(other.file_id)) visible.push(other);
    // One entry per fact the reader can see, by its shown wording among the readable sources.
    const facts = new Map<string, ClaimRow[]>();
    for (const other of visible) facts.set(factKey(ctx, other), [...(facts.get(factKey(ctx, other)) ?? []), other]);
    const replaces = (await Promise.all([...facts.values()].map(async group => {
      const other = group[0]!;
      const named = other.object_entity_id && entity(other.object_entity_id);
      if (other.object_entity_id) return named ? names.nameOf(named) : '';
      const direct = group.filter(c => !meaningOf(ctx, c.id));
      return display(other.object_kind, direct.length ? shownValue(ctx, direct) : other.object_value!);
    }))).filter(Boolean);
    const meaning = wordable ? meaningOf(ctx, row.id) : null;
    const factValue = meaning ? display(row.object_kind, await factShown(ctx, row, meaning, readable)) : undefined;
    let aliases: GraphClaim['aliases'], aliasRevision: string | undefined;
    if (wordable && (row.status === 'accepted' || formerValue(row))) {
      changesMemory ??= (await driveCheck(ctx, DRIVE_PERM.write)).allowed;
      const fact = factAliases(ctx, row);
      aliases = [];
      for (const a of fact) {
        if (hidden.has(a.id)) continue;
        const files = await aliasFiles(ctx, readable, a);
        if (files.size) aliases.push({ id: a.id, text: a.alias_text, documents: files.size, removable: changesMemory });
      }
      // Of what this reader is shown (#514): the fact's key may be a wording only a hidden file gives,
      // and a hash of it with nothing they can't know beside it would let them test guesses at it.
      aliasRevision = await sha256(JSON.stringify([row.id, row.subject_id, row.predicate, employer ?? null, factValue ?? row.object_value, aliases.map(a => [a.id, a.text, a.documents])]));
    }
    // Offered only against one readable current value that this wording is not already the same as.
    const sameMeaning = wordable && row.status === 'suggested' && replaces.length && !matching.length
      ? { allowed: replaces.length === 1 && visible.length === prior.length && facts.size === 1, current: replaces[0]!,
        hint: wordingsLookAlike(row.object_value ?? '', replaces[0]!) } : undefined;
    out.push({
      id: row.id, subject, predicate: row.predicate, object,
      ...(identifier ? { identifier } : {}),
      ...(addressGroup ? { addressGroup } : {}),
      ...(employer && entity(employer) ? { employer: await names.entityOf(entity(employer)!) } : {}),
      fileId: row.file_id, fileName: fileName(row.file_id), versionId: row.version_id,
      quote: row.quote, confidence: row.confidence, extractedBy: row.extracted_by,
      validTime: row.valid_time, ingestTime: row.ingest_time,
      status: row.status, decidedBy: identifier ? null : row.decided_by, decidedAt: row.decided_at, replaces: [...new Set(replaces)],
      ...(matchUndoId ? { matchUndoId } : {}),
      ...(factValue !== undefined ? { factValue } : {}),
      ...(aliases ? { aliases, aliasRevision } : {}),
      ...(sameMeaning ? { sameMeaning } : {}),
      ...(editable && (row.decided_by !== 'auto:holder' || identifier?.canReopen) ? { editToken: await reviewToken(ctx, row, [], head), currentVersionId: head } : {}),
      ...(visible.length ? { currentValidTime: newestDate(visible), currentDocuments: new Set(visible.map(c => c.file_id)).size } : {}),
      ...(match === 'visible' ? { matchesCurrent: true } : {}),
      ...(match === 'unavailable' || visible.length < prior.length ? { replacementUnavailable: true } : {}),
      ...(mode === 'queue' ? { canWrite: writable.get(row.file_id)! } : {}),
      ...(row.status === 'accepted' && row.decided_by === AUTO_AGREED ? { agreement: await agreement(row) } : {}),
      ...(((mode === 'review' || mode === 'queue') && (row.status === 'suggested' || row.status === 'accepted')) ||
        (mode === 'profile' && editable && row.status === 'accepted' && addressGroup?.canManage)
        ? { reviewToken: await reviewToken(ctx, row, prior) } : {}),
    });
  }
  return out;
}

/** A file's claims worth showing: this version's open ones, and everything decided. */
// A locality is a display decision, never an entity mutation. Keep ambiguous
// places, manual entries and venues with independent evidence. Fail open on
// very large profiles rather than hiding a venue on partial evidence.
export function reviewPolicy(ctx: OperationContext, readable = readability(ctx)) {
  const known = new Map<string, boolean>();
  async function locality(place: EntityRow) {
    const rows = ctx.sql.query<ClaimRow>(
      `SELECT * FROM graph_claims WHERE ((subject_type = 'entity' AND subject_id = ?) OR object_entity_id = ?)
        AND ${visibleClaim}`, [place.id, place.id]);
    let evidence = 0;
    let geographic = looksLikeStreet(place.name);
    for (const c of rows) {
      if (!await readable(c.file_id)) continue;
      if (++evidence > 100 || c.subject_id === place.id || c.extracted_by?.startsWith('manual:') ||
          !['location', 'mentions'].includes(c.predicate)) return false;
      if (geographic || localityEvidence(place.name, c.quote ?? '')) {
        geographic = true;
        continue;
      }
      if (c.predicate !== 'location') continue;
      const addresses = ctx.sql.query<ClaimRow>(
        `SELECT * FROM graph_claims WHERE file_id = ? AND version_id = ? AND subject_id = ?
          AND predicate = 'address' AND ${visibleClaim}`, [c.file_id, c.version_id, c.subject_id]);
      geographic = addresses.some(a => localityEvidence(place.name, '', a.object_value ?? ''));
    }
    return geographic;
  }
  async function geographic(id: string) {
    if (!known.has(id)) {
      const place = canonicalEntity(ctx, id);
      known.set(id, !!place && place.type === 'Place' && await locality(place));
    }
    return known.get(id)!;
  }
  async function skip(c: ClaimRow) {
    return c.status === 'suggested' && (
      (c.predicate === 'jobTitle' && documentRole(c.object_value ?? '')) ||
      (c.predicate === 'location' && !!c.object_entity_id && await geographic(c.object_entity_id)));
  }
  return { geographic, skip };
}

async function fileClaims(ctx: OperationContext, fileId: string, currentVersion: string) {
  const rows = ctx.sql.query<ClaimRow>(
    `SELECT * FROM graph_claims WHERE file_id = ? AND ${retained()} AND (status <> 'superseded' OR ${historyClaim} OR decided_by LIKE 'source:%')
        AND NOT (predicate = 'mentions' AND status = 'suggested')
      ORDER BY CASE status WHEN 'suggested' THEN 0 WHEN 'accepted' THEN 1 ELSE 2 END, subject_type, subject_id, predicate, id`,
    [fileId],
  );
  // Keep old decisions in history. Open document values are evidence for this version only,
  // even between a new upload and the next extraction. Never issue review tokens for them.
  const readings: DocumentReading[] = [];
  const claims: ClaimRow[] = [];
  const policy = reviewPolicy(ctx);
  for (const row of rows) {
    if (await policy.skip(row)) continue;
    if (row.status !== 'suggested' || !isDocumentField(row.predicate)) {
      claims.push(row);
    } else if (row.version_id === currentVersion && row.object_value != null) {
      readings.push({ id: row.id, versionId: row.version_id, predicate: row.predicate,
        value: normalizeValue(row.object_kind as ValueKind, row.object_value)?.display ?? row.object_value, quote: row.quote });
    }
  }
  return { claims: await viewClaims(ctx, claims, 'review'), readings };
}

/**
 * Suggested entities nothing refers to any more: a re-run replaced the claims that named them.
 * A merged one stays: it is where an old link lands, and its name is an alias of the one kept.
 */
function pruneEntities(ctx: OperationContext): void {
  // Having named it does not keep an entity nothing else is said of.
  ctx.sql.exec(`DELETE FROM graph_claims WHERE decided_by = ? AND EXISTS (SELECT 1 FROM graph_entities e WHERE e.id = graph_claims.object_entity_id
      AND e.status = 'suggested' AND NOT EXISTS (SELECT 1 FROM graph_entities m WHERE m.merged_into = e.id)
      AND NOT EXISTS (SELECT 1 FROM graph_removals r WHERE r.entity_id = e.id)
      AND NOT EXISTS (SELECT 1 FROM graph_claims c WHERE ((c.subject_type = 'entity' AND c.subject_id = e.id) OR c.object_entity_id = e.id) AND COALESCE(c.decided_by, '') <> ?))`,
  [NAMED_HERE, NAMED_HERE]);
  ctx.sql.exec(`DELETE FROM graph_entities WHERE status = 'suggested'
    AND NOT EXISTS (SELECT 1 FROM graph_removals r WHERE r.entity_id = graph_entities.id)
    AND NOT EXISTS (SELECT 1 FROM graph_claims c WHERE c.subject_type = 'entity' AND c.subject_id = graph_entities.id)
    AND NOT EXISTS (SELECT 1 FROM graph_claims c WHERE c.object_entity_id = graph_entities.id)
    AND NOT EXISTS (SELECT 1 FROM graph_entities m WHERE m.merged_into = graph_entities.id)
    AND merged_into IS NULL`);
}

async function addFact(ctx: OperationContext, fileId: string, versionId: string, fact: ManualFact, replacing: string[] = [], original?: ClaimRow) {
  const readable = readability(ctx);
  if (!await readable(fileId)) throw substratError('permission_denied', 'Cannot read this document.');
  const invalid = () => substratError('validation_failed', 'Check the subject, relation, value and document date.');
  const pending: EntityRow[] = [];
  async function resolve(party: Exclude<ManualFact['subject'], { kind: 'document' }>) {
    if (party.kind === 'existing') {
      const row = canonicalEntity(ctx, party.id);
      if (!row || row.id !== party.id || !await entityVisible(ctx, readable, row.id))
        throw substratError('conflict', 'Choose an available entity in this space.');
      return row;
    }
    const name = party.name.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
    const key = nameKey(party.type, name);
    if (!key) throw invalid();
    const row: EntityRow = { id: ulid(), type: party.type, name, name_key: key, status: 'accepted', merged_into: null };
    pending.push(row);
    return row;
  }
  const subject = fact.subject.kind === 'document' ? null : await resolve(fact.subject);
  const target = fact.object.kind === 'value' ? null : await resolve(fact.object);
  const object = factObject(subject?.type ?? 'Document', fact.predicate,
    fact.object.kind === 'value' ? fact.object : { entity: target!.type });
  if (!object || fact.predicate === 'mentions' || (target && target.id === subject?.id) ||
      (fact.validTime !== null && normalizeValue('date', fact.validTime)?.value !== fact.validTime)) throw invalid();
  const kind = subject ? 'entity' : 'document';
  const id = subject?.id ?? fileId;
  const value = object.kind === 'entity' ? null : object.value;
  // Adding a source cannot implicitly replace a single value or duplicate this version's evidence.
  // The title guard checks the complete resulting set, including legacy conflicts.
  const single = fact.predicate !== 'jobTitle' && predicateById(fact.predicate)?.cardinality === 'single';
  // Keep the same-version duplicate guard literal. Only confirmed spellings
  // supported by evidence readable to this caller share a current value.
  const equivalents = fact.predicate === 'address' && value
    ? (await addressBook(ctx, readable).group(value)).spellings : [];
  if (holderIdentifier(fact.predicate) && value) {
    const held = ownership(ctx,{subject_id:id,predicate:fact.predicate,object_value:value});
    if (!await holdersReadable(held.proof,readable) ||
        held.proof.some(c => c.subject_id !== id && !replacing.includes(c.id))) throw editConflict();
  }
  const samePerson = original?.subject_type === kind && original.subject_id === id;
  const employer = samePerson && fact.predicate === 'jobTitle' ? employerId(ctx, original!) : undefined;
  const conflict = ctx.sql.query<ClaimRow>(
    `SELECT * FROM graph_claims WHERE subject_type = ? AND subject_id = ? AND predicate = ? AND id NOT IN (SELECT value FROM json_each(?)) AND ${retained()}
      AND ((file_id = ? AND version_id = ? AND status IN ('suggested', 'accepted')
            AND object_entity_id IS ? AND object_value IS ?)
        OR (? = 1 AND status = 'accepted' AND (object_entity_id IS NOT ? OR object_value IS NOT ?)
          AND COALESCE(object_value,'') NOT IN (SELECT value FROM json_each(?))))
      LIMIT CASE WHEN ?='jobTitle' THEN -1 ELSE 1 END`,
    [kind, id, fact.predicate, JSON.stringify(replacing), fileId, versionId, target?.id ?? null, value, Number(single), target?.id ?? null, value, JSON.stringify(equivalents), fact.predicate],
  );
  // A wording that counts as the current value (spelling, or bound to it) is more evidence for it.
  const key = value !== null && allowsAliases(fact.predicate) ? meaningKey(value) : undefined;
  const sameFact = (c: ClaimRow) => key !== undefined && c.status === 'accepted' && factKey(ctx, c) === key &&
    !(c.file_id === fileId && c.version_id === versionId && c.object_value === value);
  if (conflict.some(c => employerId(ctx,c) === employer && !sameFact(c))) throw substratError('conflict', 'Cannot add this as a separate fact. Review the existing facts first.');
  const now = ctx.now();
  for (const row of pending) ctx.sql.exec(
    `INSERT INTO graph_entities (id, type, name, name_key, status, created_at, created_by)
      VALUES (?, ?, ?, ?, 'accepted', ?, ?)`, [row.id, row.type, row.name, row.name_key, now, ctx.principal]);
  for (const row of [subject, target]) if (row?.status === 'suggested')
    ctx.sql.exec("UPDATE graph_entities SET status = 'accepted' WHERE id = ?", [row.id]);
  const claimId = ulid();
  ctx.sql.exec(`INSERT INTO graph_claims (id, subject_type, subject_id, predicate, object_entity_id, object_kind, object_value,
    file_id, version_id, extracted_by, valid_time, ingest_time, status, decided_by, decided_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', ?, ?)`,
    [claimId, kind, id, fact.predicate, target?.id ?? null, object.kind, value, fileId, versionId,
      'manual:' + ctx.principal, fact.validTime, now, ctx.principal, now]);
  // Keep the original title's context for undo. A correction that changes
  // the person or relation must never inherit an unrelated assignment.
  if (employer) ctx.sql.exec(`INSERT INTO graph_job_context
    (claim_id,employer_entity_id,evidence_claim_id,actor,recorded_at)
    SELECT ?,employer_entity_id,evidence_claim_id,actor,recorded_at FROM graph_job_context WHERE claim_id=?`,
    [claimId,original!.id]);
  return claimId;
}

/**
 * What a remover saw, to tell that it changed since: of what they were shown only, the name as they
 * are told it (#514). A token over the stored name would let them test guesses at one withheld.
 */
const removalToken = (entity: EntityRow, shownName: string, claims: ClaimRow[]) =>
  sha256(JSON.stringify([entity.id, shownName, claims.map(c => [c.id, c.subject_id, c.object_entity_id, c.status, c.decided_at])]));

const editConflict = () => substratError('conflict', 'The source or facts changed. Refresh and review the evidence again.');
const claimById = (ctx: OperationContext, id: string) =>
  ctx.sql.query<ClaimRow>('SELECT * FROM graph_claims WHERE id = ?', [id])[0];

// A claim now, with the same side rows as `shape` carries (employer assignment, meaning), in one key order.
function snapshotLike(ctx: OperationContext, current: ClaimRow, shape: object | null) {
  return {
    ...current,
    ...(shape && 'assignment' in shape ? { assignment: assignment(ctx, current.id) } : {}),
    ...(shape && 'meaning' in shape ? { meaning: meaningOf(ctx, current.id) } : {}),
  };
}

function journal(ctx: OperationContext, action: string, before: Map<string, ClaimRow | null>, group = ulid()) {
  for (const [id, row] of before) {
    const current = claimById(ctx, id)!;
    const after = snapshotLike(ctx, current, row);
    ctx.sql.exec(`INSERT INTO graph_edits (group_id,file_id,claim_id,action,actor,edited_at,before_json,after_json,group_size)
      VALUES (?,?,?,?,?,?,?,?,?)`, [group, after.file_id, id, action, ctx.principal, ctx.now(),
      row ? JSON.stringify(row) : null, JSON.stringify(after), before.size]);
  }
  return group;
}

async function undoEdit(ctx: OperationContext, fileId: string, group: string, earlierId?: string) {
  const rows = ctx.sql.query<{ file_id: string; claim_id: string; group_size: number; action: string }>(
    'SELECT file_id,claim_id,group_size,action FROM graph_edits WHERE group_id = ? AND actor = ? AND undone_at IS NULL',
    [group, ctx.principal]);
  if (!rows.some(r => r.file_id === fileId) || (!earlierId && rows.length !== rows[0]?.group_size)) throw editConflict();
  const readable = readability(ctx);
  const affected: ClaimRow[] = [];
  const restore = new Map<string, (ClaimRow & { assignment?: Assignment | null; meaning?: Meaning | null }) | null>();
  for (const row of rows) {
    // Earlier decisions can be reopened independently. Other edits stay atomic.
    const optional = earlierId && row.claim_id !== earlierId;
    if (!await readable(row.file_id) || !(await driveCheck(ctx, DRIVE_PERM.write, fileRef(row.file_id))).allowed) {
      if (optional) continue;
      throw editConflict();
    }
    const snapshot = ctx.sql.query<{ before_json: string | null; after_json: string }>(
      'SELECT before_json,after_json FROM graph_edits WHERE group_id = ? AND claim_id = ?', [group, row.claim_id])[0]!;
    const current = claimById(ctx, row.claim_id);
    if (!current || removedClaim(ctx, current)) {
      if (optional) continue;
      throw editConflict();
    }
    affected.push(current);
    const after: ClaimRow & { assignment?: Assignment | null; meaning?: Meaning | null } = JSON.parse(snapshot.after_json);
    const actual: ClaimRow & { assignment?: Assignment | null } = snapshotLike(ctx, current, after);
    // A date edit may have been undone since assignment. The restored
    // evidence ID can differ while the employer, actor and decision stay put.
    if (after.assignment && 'assignment' in actual && actual.assignment &&
        !claimById(ctx,after.assignment.evidence_claim_id) &&
        employerId(ctx,current) === after.assignment.employer_entity_id)
      after.assignment.evidence_claim_id = actual.assignment.evidence_claim_id;
    // Merges move endpoints in place. Undoing an earlier decision restores only
    // decision fields and must keep the new canonical endpoints.
    if (after.decided_by === 'earlier:' + ctx.principal || after.decided_by === 'auto:matched' || after.decided_by === 'auto:same' ||
        (earlierId && after.decided_by === 'auto:earlier')) {
      if (current.status !== after.status || current.decided_by !== after.decided_by ||
          current.decided_at !== after.decided_at || current.version_id !== after.version_id) {
        if (optional) continue;
        throw editConflict();
      }
    } else if (JSON.stringify(actual) !== JSON.stringify(after)) throw editConflict();
    const before: (ClaimRow & { assignment?: Assignment | null; assignmentActive?: boolean; meaning?: Meaning | null }) | null = snapshot.before_json && JSON.parse(snapshot.before_json);
    if (before?.status === 'suggested' && !currentVersion(ctx, before)) {
      if (optional) continue;
      throw editConflict();
    }
    const equivalents = before?.predicate === 'address' && before.object_value
      ? (await addressBook(ctx, readable).group(before.object_value)).spellings : [];
    if (before?.assignment && before.assignmentActive === false &&
        !claimById(ctx,before.assignment.evidence_claim_id)) throw editConflict();
    if (before?.assignment && before.assignmentActive !== false) {
      const link = ctx.sql.query<{id:string}>(`SELECT id FROM graph_claims WHERE file_id=? AND subject_id=?
        AND predicate='worksFor' AND object_entity_id=? AND status='accepted' AND ${retained()}
        ORDER BY id=? DESC, id LIMIT 1`,
        [before.file_id,before.subject_id,before.assignment.employer_entity_id,before.assignment.evidence_claim_id])[0];
      if (!link) throw editConflict();
      before.assignment.evidence_claim_id = link.id;
    }
    // A reading never comes back bound through a wording that is gone; one a merge folded follows it.
    if (before?.meaning?.alias_id) {
      const live = liveAlias(ctx, before.meaning.alias_id);
      if (live) before.meaning = { ...before.meaning, alias_id: live };
      else if (before.status === 'accepted') throw editConflict();
      else before.meaning = null;
    }
    if (before?.status === 'accepted' && before.predicate !== 'jobTitle' && replacements(ctx, { ...before, status: 'suggested' }, equivalents).some(c =>
      !rows.some(r => r.claim_id === c.id))) throw editConflict();
    restore.set(row.claim_id, before);
  }
  if (earlierId && !restore.has(earlierId)) throw editConflict();
  // Check the projected proof set, not just the destination. An independent
  // confirmation since a move or withdrawal can make restoring the old holder unsafe.
  const action = rows[0]!.action;
  const restored = new Map<string,string>();
  for (const c of restore.values()) {
    if (c?.status !== 'accepted' || !holderIdentifier(c.predicate) || !humanProof(c)) continue;
    const key = JSON.stringify([c.predicate,c.object_value]);
    if (restored.has(key)) {
      if (restored.get(key) !== c.subject_id) throw editConflict();
      continue;
    }
    restored.set(key,c.subject_id);
    const { ids, proof } = ownership(ctx,c);
    if (!ids.has(c.subject_id) && proof.some(p => p.subject_id !== c.subject_id && !restore.has(p.id)))
      throw editConflict();
  }
  const checkTitles = titleGuard(ctx,affected);
  for (const [id, before] of restore) {
    if (before && 'assignment' in before) setAssignment(ctx,id,before.assignment ?? null);
    if (before && 'meaning' in before) setMeaning(ctx,id,before.meaning ?? null);
    if (before) ctx.sql.exec('UPDATE graph_claims SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?',
      [before.status, before.decided_by, before.decided_at, id]);
  }
  // Restore first, then move references before the evidence FK can cascade.
  for (const row of affected) {
    if (restore.get(row.id) !== null) continue;
    if (row.predicate === 'worksFor' &&
        ctx.sql.query('SELECT 1 FROM graph_job_context WHERE evidence_claim_id=? LIMIT 1',[row.id]).length) {
      const replacement = ctx.sql.query<{id:string}>(`SELECT id FROM graph_claims WHERE file_id=? AND subject_id=?
        AND predicate='worksFor' AND object_entity_id=? AND status='accepted' AND id<>? AND ${retained()}
        ORDER BY id LIMIT 1`, [row.file_id,row.subject_id,row.object_entity_id,row.id])[0];
      if (!replacement) throw substratError('conflict','Clear the title’s employer before undoing its only employment evidence.');
      ctx.sql.exec('UPDATE graph_job_context SET evidence_claim_id=? WHERE evidence_claim_id=?',[replacement.id,row.id]);
    }
    ctx.sql.exec('DELETE FROM graph_claims WHERE id = ?', [row.id]);
  }
  if (action === 'moveIdentifier:promoted') {
    const target = affected.find(c => c.status === 'accepted')!.subject_id;
    ctx.sql.exec(`UPDATE graph_entities SET status='suggested' WHERE id=? AND NOT EXISTS (
      SELECT 1 FROM graph_claims WHERE ((subject_type='entity' AND subject_id=?) OR object_entity_id=?)
        AND (status='accepted' OR decided_by LIKE 'earlier:%'))`, [target,target,target]);
  }
  checkTitles();
  ctx.sql.exec('UPDATE graph_edits SET undone_at = ?, undone_by = ? WHERE group_id = ? AND claim_id IN (SELECT value FROM json_each(?))',
    [ctx.now(), ctx.principal, group, JSON.stringify([...restore.keys()])]);
}

/**
 * After a decision's receipt is undone: the copies it accepted are no longer separately undoable, and
 * an entity that decision made real (named in its action, `decide:promoted:[ids]`) is a suggestion again
 * unless something else holds it now. A value it replaced keeps the match receipt an earlier decision
 * gave it: only rows that were waiting before this one are closed.
 */
const PROMOTED = 'decide:promoted:';
function undoDecision(ctx: OperationContext, group: string) {
  const rows = ctx.sql.query<{ claim_id: string; waited: number; action: string }>(
    `SELECT claim_id, json_extract(before_json, '$.status') = 'suggested' AS waited, action FROM graph_edits
      WHERE group_id=? AND (action='decide' OR action LIKE '${PROMOTED}%')`, [group]);
  if (!rows.length) return;
  ctx.sql.exec("UPDATE graph_edits SET undone_at=?, undone_by=? WHERE action='match' AND undone_at IS NULL AND claim_id IN (SELECT value FROM json_each(?))",
    [ctx.now(), ctx.principal, JSON.stringify(rows.filter(r => r.waited).map(r => r.claim_id))]);
  const action = rows[0]!.action;
  const entities: string[] = action.startsWith(PROMOTED) ? JSON.parse(action.slice(PROMOTED.length)) : [];
  for (const id of entities) ctx.sql.exec(`UPDATE graph_entities SET status='suggested' WHERE id=? AND status='accepted' AND NOT EXISTS (
    SELECT 1 FROM graph_claims WHERE ((subject_type='entity' AND subject_id=?) OR object_entity_id=?)
      AND (status='accepted' OR decided_by LIKE 'earlier:%')) AND NOT EXISTS (SELECT 1 FROM drive_contacts k WHERE k.id = ? AND k.deleted_at IS NULL)`,
    [id, id, id, id]);
}

type Move = Extract<HandlerInput<typeof driveOperations['drive/correct-graph-fact']>['edit'], {action:'moveIdentifier'}>;

async function moveIdentifier(ctx: OperationContext, fileId: string, edit: Move, readable: (id:string) => Promise<boolean>) {
  const target = canonicalEntity(ctx, edit.destination);
  if (!target || target.id !== edit.destination || !await entityVisible(ctx,readable,target.id) ||
      edit.sources[0]?.fileId !== fileId) throw editConflict();
  const before = new Map<string,ClaimRow|null>();
  const files = new Set<string>();
  const originals: ClaimRow[] = [];
  let first: ClaimRow | undefined;
  for (const source of edit.sources) {
    if (files.has(source.fileId) || !await readable(source.fileId)) throw editConflict();
    files.add(source.fileId);
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write,fileRef(source.fileId)));
    const head = headVersion(ctx,source.fileId);
    for (const item of source.claims) {
      const row = claimById(ctx,item.id);
      if (!row || row.file_id !== source.fileId || before.has(row.id) || removedClaim(ctx,row) ||
          row.subject_type !== 'entity' || target.id === row.subject_id || !holderIdentifier(row.predicate) ||
          (row.status !== 'accepted' && !(row.status === 'suggested' && row.version_id === head)) ||
          await reviewToken(ctx,row,[],head) !== item.expected) throw editConflict();
      first ??= row;
      if (tripleKey(first) !== tripleKey(row)) throw editConflict();
      before.set(row.id,row);
      originals.push(row);
    }
  }
  if (!first || !first.object_value || !factObject(target.type,first.predicate,{value:first.object_value})) throw editConflict();
  const { ids, proof } = ownership(ctx,first);
  if (!await holdersReadable(proof,readable)) throw editConflict();
  if ([...ids].some(id => id !== first!.subject_id && id !== target.id)) throw editConflict();
  if (replacements(ctx,{...first, subject_id:target.id,status:'suggested'}).length) throw editConflict();

  // Validate complete per-document evidence, including corroborating versions.
  for (const id of files) {
    const rows = ctx.sql.query<{id:string}>(`SELECT id FROM graph_claims WHERE file_id=? AND subject_type='entity'
      AND subject_id=? AND predicate=? AND object_value=? AND (status='accepted' OR (status='suggested' AND version_id=?))`,
      [id,first.subject_id,first.predicate,first.object_value,headVersion(ctx,id)]);
    if (rows.some(c => !before.has(c.id))) throw editConflict();
  }
  const now = ctx.now();
  for (const c of originals) {
    ctx.sql.exec("UPDATE graph_claims SET status='superseded',decided_by=?,decided_at=? WHERE id=?",
      ['source:'+ctx.principal,now,c.id]);
    const existing = ctx.sql.query<ClaimRow>(`SELECT * FROM graph_claims WHERE file_id=? AND version_id=?
      AND subject_type='entity' AND subject_id=? AND predicate=? AND object_value=? AND status IN ('suggested','accepted')
      ORDER BY status LIMIT 1`,[c.file_id,c.version_id,target.id,c.predicate,c.object_value])[0];
    if (existing) {
      if (existing.status !== 'accepted' || existing.decided_by?.startsWith('auto:')) {
        before.set(existing.id,existing);
        ctx.sql.exec("UPDATE graph_claims SET status='accepted',decided_by=?,decided_at=? WHERE id=?",
          [ctx.principal,now,existing.id]);
      }
      continue;
    }
    const id = ulid();
    ctx.sql.exec(`INSERT INTO graph_claims (id,subject_type,subject_id,predicate,object_kind,object_value,
      file_id,version_id,quote,confidence,extracted_by,valid_time,ingest_time,status,decided_by,decided_at)
      SELECT ?,'entity',?,predicate,object_kind,object_value,file_id,version_id,quote,confidence,extracted_by,
      valid_time,ingest_time,'accepted',?,? FROM graph_claims WHERE id=?`,[id,target.id,ctx.principal,now,c.id]);
    before.set(id,null);
  }
  ctx.sql.exec("UPDATE graph_entities SET status='accepted' WHERE id=?",[target.id]);
  return { undoId: journal(ctx,target.status === 'suggested' ? 'moveIdentifier:promoted' : 'moveIdentifier',before) };
}

function headVersion(ctx: OperationContext, fileId: string) {
  return ctx.sql.query<{ current_version_id: string }>('SELECT current_version_id FROM drive_files WHERE id = ?', [fileId])[0]?.current_version_id ?? '';
}

function currentVersion(ctx: OperationContext, row: ClaimRow) {
  return !!ctx.sql.query("SELECT id FROM drive_files WHERE id = ? AND current_version_id = ? AND state = 'live'",
    [row.file_id, row.version_id]).length;
}

/**
 * Whether a wording counts as a value this person already has for a predicate that allows other
 * wordings, in the unassigned context (a new reading has no employer until a person links one):
 * the current value, or an earlier one by the same date rules as an exact earlier value.
 */
async function sameMeaning(ctx: OperationContext, subjectId: string, predicate: string, value: string,
  validTime: string | null, readable: (id: string) => Promise<boolean>, seenHere: (fileId: string) => boolean = () => true) {
  const key = meaningKey(value);
  // `seenHere`: what the reading document's place sees (`awayFrom`); the rest was never decided for it.
  const rows = ctx.sql.query<ClaimRow>(`SELECT * FROM graph_claims WHERE subject_type='entity' AND subject_id=? AND predicate=?
    AND (status='accepted' OR (status='superseded' AND decided_by LIKE 'earlier:%')) AND ${retained()}`, [subjectId, predicate])
    .filter(c => !employerId(ctx, c) && seenHere(c.file_id));
  const current = rows.filter(c => c.status === 'accepted');
  // The fact among `list` the wording counts as: its own key, or one of its aliases.
  const fact = (list: ClaimRow[]) => {
    const facts = new Map<string, ClaimRow[]>();
    for (const c of list) facts.set(factKey(ctx, c), [...(facts.get(factKey(ctx, c)) ?? []), c]);
    for (const [fact, claims] of facts) {
      const alias = fact === key ? null : factWordings(ctx, { subject_type: 'entity', subject_id: subjectId, predicate }, fact).get(key);
      if (alias !== undefined) return { key: fact, text: shownValue(ctx, claims), alias, claims };
    }
    return undefined;
  };
  const now = fact(current);
  if (now) return { status: 'accepted' as const, ...now };
  const history: ClaimRow[] = [];
  for (const c of rows) if (c.status === 'superseded' && await readable(c.file_id)) history.push(c);
  const then = fact(history);
  return then && await inheritsHistory(validTime, then.claims, current, readable) ? { status: 'superseded' as const, ...then } : undefined;
}

// A value that was true: replaced by a person (a bare principal), kept as earlier, or older in a merge.
const formerValue = (row: ClaimRow) => row.status === 'superseded' && !!row.decided_by && (!row.decided_by.includes(':') ||
  row.decided_by.startsWith('earlier:') || row.decided_by === 'auto:earlier' || row.decided_by === 'merge:older');

/**
 * After a "Same meaning" decision is undone: revoke the alias it created, if still live, and send
 * the readings filed automatically through that alias back to review (Q6). They were filed only
 * because of it; nothing is deleted. A reading a person has decided since is left alone.
 */
function undoSame(ctx: OperationContext, change: string) {
  const aliases: string[] = [];
  for (const { id } of ctx.sql.query<{ id: string }>('SELECT id FROM graph_fact_aliases WHERE change_id=? AND revoked_at IS NULL', [change])) {
    // A wording stays while any accepted reading counts as the fact through it, other than the ones
    // filed automatically, which go back to review below. A standing "Same meaning" takes it over first.
    const carrier = ctx.sql.query<{ change_id: string }>(`SELECT m.change_id FROM graph_claim_meaning m JOIN graph_claims c ON c.id = m.claim_id
      WHERE m.alias_id=? AND c.status='accepted' AND NOT (m.how='auto' AND COALESCE(c.decided_by,'') LIKE 'auto:%')
      ORDER BY COALESCE(c.decided_by,'') LIKE 'same:%' DESC, m.recorded_at, m.claim_id LIMIT 1`, [id])[0];
    if (carrier) ctx.sql.exec('UPDATE graph_fact_aliases SET change_id=? WHERE id=?', [carrier.change_id, id]);
    else aliases.push(id);
  }
  if (!aliases.length) return;
  const now = ctx.now(), revoked = JSON.stringify(aliases);
  ctx.sql.exec(`UPDATE graph_fact_aliases SET revoked_at=?, revoked_by=?, revocation_id=?
    WHERE id IN (SELECT value FROM json_each(?))`, [now, ctx.principal, change, revoked]);
  const filed = ctx.sql.query<ClaimRow>(`SELECT c.* FROM graph_claims c JOIN graph_claim_meaning m ON m.claim_id = c.id
    WHERE m.how = 'auto' AND m.alias_id IN (SELECT value FROM json_each(?)) AND COALESCE(c.decided_by,'') LIKE 'auto:%'
      AND c.status IN ('accepted','superseded')`, [revoked]);
  for (const c of filed) {
    setMeaning(ctx, c.id, null);
    // A reading of an older version is no question any more, as when a document is read again.
    ctx.sql.exec('UPDATE graph_claims SET status=?, decided_by=NULL, decided_at=? WHERE id=?',
      [currentVersion(ctx, c) ? 'suggested' : 'superseded', currentVersion(ctx, c) ? null : now, c.id]);
    ctx.sql.exec("UPDATE graph_edits SET undone_at=?, undone_by=? WHERE claim_id=? AND action='match' AND undone_at IS NULL",
      [now, ctx.principal, c.id]);
  }
  // A waiting reading no longer counts through a wording that is gone.
  ctx.sql.exec(`DELETE FROM graph_claim_meaning WHERE alias_id IN (SELECT value FROM json_each(?))
    AND claim_id IN (SELECT id FROM graph_claims WHERE status='suggested')`, [revoked]);
}

/**
 * The live alias an alias id stands for now: itself, or the one a merge collapsed it into.
 * Undefined when the wording was revoked otherwise. Null stays null (no alias).
 */
function liveAlias(ctx: OperationContext, id: string | null): string | null | undefined {
  for (let current = id, hops = 0; current && hops < 8; hops++) {
    const a = ctx.sql.query<{ subject_type: string; subject_id: string; predicate: string; employer_entity_id: string | null;
      fact_key: string; alias_key: string; revoked_at: string | null; revoked_by: string | null }>(
      'SELECT * FROM graph_fact_aliases WHERE id=?', [current])[0];
    if (!a) return undefined;
    if (!a.revoked_at) return current;
    if (!a.revoked_by?.startsWith('merge:')) return undefined;
    current = ctx.sql.query<{ id: string }>(`SELECT id FROM graph_fact_aliases WHERE subject_type=? AND subject_id=? AND predicate=?
      AND COALESCE(employer_entity_id,'')=? AND fact_key=? AND alias_key=? AND revoked_at IS NULL ORDER BY created_at, id LIMIT 1`,
      [a.subject_type, a.subject_id, a.predicate, a.employer_entity_id ?? '', a.fact_key, a.alias_key])[0]?.id ?? null;
    if (!current) return undefined;
  }
  return id === null ? null : undefined;
}

/**
 * A merge re-keys the alias rows of the entities merged (as the person, or as the employer
 * context) to the one kept. Two live rows that now say the same collapse to the oldest; the other
 * is revoked by the merge and its readings point at the one kept. Every row is returned for the log.
 */
function rekeyAliases(ctx: OperationContext, keep: string, from: string[], mergeId: string, now: string) {
  type Row = { id: string; subject_type: string; subject_id: string; predicate: string; employer_entity_id: string | null;
    fact_key: string; alias_key: string; created_at: string; revoked_at: string | null };
  const log: { id: string; subjectId: string; employer: string | null; collapsedInto?: string }[] = [];
  const moved = (id: string | null) => id && from.includes(id) ? keep : id;
  for (const row of ctx.sql.query<Row>(`SELECT * FROM graph_fact_aliases WHERE subject_id IN (SELECT value FROM json_each(?))
    OR employer_entity_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, id`, [JSON.stringify(from), JSON.stringify(from)])) {
    const subject = moved(row.subject_id)!, employer = moved(row.employer_entity_id);
    const entry: (typeof log)[number] = { id: row.id, subjectId: row.subject_id, employer: row.employer_entity_id };
    const twin = row.revoked_at ? undefined : ctx.sql.query<Row>(`SELECT * FROM graph_fact_aliases WHERE id<>? AND subject_type=? AND subject_id=?
      AND predicate=? AND COALESCE(employer_entity_id,'')=? AND fact_key=? AND alias_key=? AND revoked_at IS NULL`,
      [row.id, row.subject_type, subject, row.predicate, employer ?? '', row.fact_key, row.alias_key])[0];
    if (twin) {
      const [winner, loser] = [twin, row].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)) as [Row, Row];
      ctx.sql.exec('UPDATE graph_fact_aliases SET revoked_at=?, revoked_by=?, revocation_id=? WHERE id=?', [now, 'merge:' + ctx.principal, mergeId, loser.id]);
      ctx.sql.exec('UPDATE graph_claim_meaning SET alias_id=? WHERE alias_id=?', [winner.id, loser.id]);
      if (loser.id === row.id) entry.collapsedInto = winner.id;
      else log.push({ id: twin.id, subjectId: twin.subject_id, employer: twin.employer_entity_id, collapsedInto: row.id });
    }
    ctx.sql.exec('UPDATE graph_fact_aliases SET subject_id=?, employer_entity_id=? WHERE id=?', [subject, employer, row.id]);
    log.push(entry);
  }
  return log;
}

/**
 * Bind an accepted reading to the fact one of whose confirmed wordings it is, in its employer
 * context: applying a decision a person already made, never choosing a title. Its decision stays.
 */
function bindThroughAlias(ctx: OperationContext, c: ClaimRow, change: string, now: string, how: Meaning['how'] = 'merge') {
  if (c.subject_type !== 'entity' || c.status !== 'accepted' || !allowsAliases(c.predicate)) return undefined;
  const own = factKey(ctx, c), employer = employerId(ctx, c);
  // A fact with confirmed wordings of its own is never folded into another: no chains, no cycles.
  if (factWordings(ctx, c, own, employer).size > 1) return undefined;
  const facts = new Map<string, ClaimRow[]>();
  for (const other of ctx.sql.query<ClaimRow>(`SELECT * FROM graph_claims WHERE subject_type='entity' AND subject_id=? AND predicate=?
    AND status='accepted' AND ${retained()}`, [c.subject_id, c.predicate])) {
    const key = factKey(ctx, other);
    if (key !== own && employerId(ctx, other) === employer) facts.set(key, [...(facts.get(key) ?? []), other]);
  }
  for (const [key, claims] of facts) {
    const alias = factWordings(ctx, c, key, employer).get(own);
    if (!alias) continue;
    const before = meaningOf(ctx, c.id);
    setMeaning(ctx, c.id, { fact_key: key, fact_text: shownValue(ctx, claims), alias_id: alias, how, actor: ctx.principal, recorded_at: now, change_id: change });
    // Ids only, like the rest of the merge log: no wording is copied into it.
    return { claimId: c.id, aliasId: alias, before: before && { aliasId: before.alias_id, how: before.how, changeId: before.change_id } };
  }
  return undefined;
}

/** A fact's live aliases, by the claim's fact: its person, predicate, employer context and key. Oldest first. */
function factAliases(ctx: OperationContext, row: ClaimRow) {
  return ctx.sql.query<{ id: string; alias_text: string; source_claim_id: string }>(`SELECT id, alias_text, source_claim_id
    FROM graph_fact_aliases WHERE subject_type=? AND subject_id=? AND predicate=? AND COALESCE(employer_entity_id,'')=?
      AND fact_key=? AND revoked_at IS NULL ORDER BY created_at, id`,
    [row.subject_type, row.subject_id, row.predicate, employerId(ctx, row) ?? '', factKey(ctx, row)]);
}

/** The shown value of the fact a bound reading counts as, among the readable direct readings of it; else the reading's own wording. */
async function factShown(ctx: OperationContext, row: ClaimRow, meaning: Meaning, readable: (id: string) => Promise<boolean>) {
  const direct: ClaimRow[] = [];
  for (const c of ctx.sql.query<ClaimRow>(`SELECT * FROM graph_claims WHERE subject_type=? AND subject_id=? AND predicate=?
    AND status=? AND ${retained()}`, [row.subject_type, row.subject_id, row.predicate, row.status]))
    if (!meaningOf(ctx, c.id) && factKey(ctx, c) === meaning.fact_key && await readable(c.file_id)) direct.push(c);
  // Never the stored fact text on its own: it may come from a document this reader cannot open.
  return direct.length ? shownValue(ctx, direct) : row.object_value ?? meaning.fact_text;
}

/** The live document files that carry an alias's wording: its source and the readings bound through it. */
export async function aliasFiles(ctx: OperationContext, readable: (id: string) => Promise<boolean>, alias: { id: string; source_claim_id: string }) {
  const files = new Set<string>();
  for (const { file_id } of ctx.sql.query<{ file_id: string }>(`SELECT DISTINCT c.file_id FROM graph_claims c
    WHERE c.status <> 'rejected' AND (c.id = ? OR c.id IN (SELECT claim_id FROM graph_claim_meaning WHERE alias_id = ?))`,
    [alias.source_claim_id, alias.id])) if (await readable(file_id)) files.add(file_id);
  return files;
}

/** Live aliases of one person's predicate that no document the reader can read carries: they connect nothing for this reader. */
async function hiddenAliases(ctx: OperationContext, readable: (id: string) => Promise<boolean>, row: Pick<ClaimRow, 'subject_type' | 'subject_id' | 'predicate'>) {
  const hidden = new Set<string>();
  if (row.subject_type !== 'entity' || !allowsAliases(row.predicate)) return hidden;
  for (const alias of ctx.sql.query<{ id: string; source_claim_id: string }>(`SELECT id, source_claim_id FROM graph_fact_aliases
    WHERE subject_type='entity' AND subject_id=? AND predicate=? AND revoked_at IS NULL`, [row.subject_id, row.predicate]))
    if (!(await aliasFiles(ctx, readable, alias)).size) hidden.add(alias.id);
  return hidden;
}

/**
 * After a value is accepted for a person, file waiting suggestions whose wording counts as it
 * (`meaningKey`, or an alias of the fact) as more sources: accepted `auto:same` with a meaning row,
 * journaled one by one like an automatic match, so each can be undone. Same bounds and per-file
 * guards as the exact sweep. Unassigned context only, as at ingest.
 */
async function sweepSame(ctx: OperationContext, anchor: ClaimRow, readable: (id: string) => Promise<boolean>, now: string,
  capture?: (before: ClaimRow & { meaning: null }) => void) {
  if (anchor.subject_type !== 'entity' || !allowsAliases(anchor.predicate) || employerId(ctx, anchor)) return;
  const row = claimById(ctx, anchor.id);
  if (row?.status !== 'accepted') return;
  const key = factKey(ctx, row);
  const fact = ctx.sql.query<ClaimRow>(`SELECT * FROM graph_claims WHERE subject_type='entity' AND subject_id=? AND predicate=?
    AND status='accepted' AND ${retained()}`, [row.subject_id, row.predicate]).filter(c => !employerId(ctx, c) && factKey(ctx, c) === key);
  const keys = factWordings(ctx, row, key);
  const waiting = ctx.sql.query<ClaimRow>(`SELECT c.* FROM graph_claims c JOIN drive_files f ON f.id = c.file_id
    WHERE c.subject_type='entity' AND c.subject_id=? AND c.predicate=? AND c.status='suggested'
      AND f.state='live' AND f.current_version_id=c.version_id AND ${retained('c.')} LIMIT 100`, [row.subject_id, row.predicate]);
  const change = ulid();
  for (const c of waiting) {
    const wording = meaningKey(c.object_value ?? '');
    if (!keys.has(wording) || c.decided_by?.startsWith('reopened:') || removedClaim(ctx, c)) continue;
    if (replacements(ctx, c).length) continue;
    if (!await readable(c.file_id) || !(await driveCheck(ctx, DRIVE_PERM.write, fileRef(c.file_id))).allowed) continue;
    const safe = titleGuard(ctx, [c]);
    ctx.sql.exec("UPDATE graph_claims SET status='accepted', decided_by='auto:same', decided_at=? WHERE id=?", [now, c.id]);
    setMeaning(ctx, c.id, { fact_key: key, fact_text: shownValue(ctx, fact), alias_id: keys.get(wording) ?? null,
      how: 'auto', actor: ctx.principal, recorded_at: now, change_id: change });
    if (!safe(true)) {
      setMeaning(ctx, c.id, null);
      ctx.sql.exec("UPDATE graph_claims SET status='suggested', decided_by=?, decided_at=? WHERE id=?", [c.decided_by, c.decided_at, c.id]);
      continue;
    }
    journal(ctx, 'match', new Map([[c.id, { ...c, meaning: null }]]));
    capture?.({ ...c, meaning: null });
  }
}

/**
 * The wordings that count as one fact, each with the alias it comes through (null: its own key).
 * The alias rows are per fact, keyed by value: subject, predicate, employer context and fact key.
 */
function factWordings(ctx: OperationContext, row: Pick<ClaimRow, 'subject_type' | 'subject_id' | 'predicate'>, key: string, employer?: string) {
  const keys = new Map<string, string | null>([[key, null]]);
  for (const a of ctx.sql.query<{ id: string; alias_key: string }>(`SELECT id, alias_key FROM graph_fact_aliases
    WHERE subject_type=? AND subject_id=? AND predicate=? AND COALESCE(employer_entity_id,'')=? AND fact_key=? AND revoked_at IS NULL
    ORDER BY created_at, id`, [row.subject_type, row.subject_id, row.predicate, employer ?? '', key]))
    if (!keys.has(a.alias_key)) keys.set(a.alias_key, a.id);
  return keys;
}

// A spelling is shared, but corroboration is always scoped to one subject.
// Resolve after insertion so a newly returned spelling can support its own edge.
async function reconcileAddress(ctx: OperationContext, row: ClaimRow, book: ReturnType<typeof addressBook>,
  readable: (id:string) => Promise<boolean>) {
  if (!row.object_value || row.status !== 'suggested' || !await readable(row.file_id) ||
      !(await driveCheck(ctx, DRIVE_PERM.write,fileRef(row.file_id))).allowed) return false;
  const { spellings } = await book.group(row.object_value);
  if (spellings.length < 2) return false;
  const current: ClaimRow[] = [];
  let hiddenCurrent = false;
  const history: ClaimRow[] = [];
  for (const other of ctx.sql.query<ClaimRow>(
    `SELECT * FROM graph_claims WHERE subject_type='entity' AND subject_id=? AND predicate='address'
      AND (status='accepted' OR (status='superseded' AND decided_by LIKE 'earlier:%')) AND ${retained()}`,[row.subject_id])) {
    if (!await readable(other.file_id)) {
      if (other.status === 'accepted') {
        if (!spellings.includes(other.object_value!)) return false;
        hiddenCurrent = true;
      }
      continue;
    }
    if (other.status === 'accepted') current.push(other);
    else if (spellings.includes(other.object_value!)) history.push(other);
  }
  const matches = current.length && current.every(c => spellings.includes(c.object_value!));
  if (!matches && (hiddenCurrent || !await inheritsHistory(row.valid_time, history, current, readable))) return false;
  ctx.sql.exec('UPDATE graph_claims SET status=?, decided_by=?, decided_at=? WHERE id=?',
    [matches?'accepted':'superseded',matches?'auto:corroborates':'auto:earlier',ctx.now(),row.id]);
  return true;
}

type Ops = typeof driveOperations;
type GraphOp = 'drive/record-graph-suggestions' | 'drive/file-graph' | 'drive/decide-graph-claims' | 'drive/graph-suggestions' | 'drive/entity-review' | 'drive/graph-entity'
  | 'drive/manage-address-aliases' | 'drive/correct-graph-fact' | 'drive/remove-graph-entity'
  | 'drive/graph-entities' | 'drive/merge-graph-entities';

export const graphHandlers = {
  'drive/record-graph-suggestions': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, fileRef(input.fileId)));
    const file = ctx.sql.query<{ state: string; current_version_id: string | null }>('SELECT state, current_version_id FROM drive_files WHERE id = ?', [input.fileId])[0];
    if (!file || file.state !== 'live') throw substratError('not_found', `file not found: ${input.fileId}`);
    if (input.extractedBy.startsWith('manual:')) throw substratError('validation_failed', 'Reserved source marker.');
    if (file.current_version_id !== input.versionId) throw substratError('conflict', 'file content changed — these suggestions describe an older version');
    const now = ctx.now();

    // Open suggestions about an older version describe something else now; a re-run of this
    // version replaces its own. Decisions stay either way.
    ctx.sql.exec("UPDATE graph_claims SET status = 'superseded', decided_at = ? WHERE file_id = ? AND status = 'suggested' AND version_id <> ?",
      [now, input.fileId, input.versionId]);
    // What an entity was named from stays on record, as a mention that states nothing.
    ctx.sql.exec(`UPDATE graph_claims SET predicate = 'mentions', status = 'superseded', quote = NULL, confidence = NULL, decided_by = ?, decided_at = ?
      WHERE id IN (SELECT min(c.id) FROM graph_claims c JOIN graph_entities e ON c.object_entity_id IN (e.id, e.merged_into) AND e.created_at = c.ingest_time
        WHERE c.file_id = ? AND c.version_id = ? AND c.subject_type = 'document' AND c.status = 'suggested'
          AND COALESCE(c.decided_by, '') NOT LIKE 'reopened:%' AND ${retained('c.')} GROUP BY e.id)`,
    [NAMED_HERE, now, input.fileId, input.versionId]);
    // Hidden suggestions cannot be rebuilt while their endpoint is removed. Preserve them for undo.
    ctx.sql.exec(`DELETE FROM graph_claims WHERE file_id = ? AND version_id = ? AND status = 'suggested'
      AND COALESCE(decided_by,'') NOT LIKE 'reopened:%' AND ${retained()}`, [input.fileId, input.versionId]);

    let dropped = 0;
    // The entities, checked: a known type and a name that still says something once normalised.
    const extracted = new Map<string, { type: EntityType; name: string; key: string }>();
    for (const e of input.entities) {
      const name = e.name.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
      const key = isEntityType(e.type) ? nameKey(e.type, name) : '';
      if (!isEntityType(e.type) || !key || e.ref === DOCUMENT || extracted.has(e.ref)) { dropped++; continue; }
      extracted.set(e.ref, { type: e.type, name, key });
    }

    // The claims, checked against the vocabulary: subject and object of the right kinds, values
    // that normalise. Anything else is the model guessing, and a guess is dropped.
    type Valid = { subject: string; predicate: string; object: { ref: string } | { kind: ValueKind; value: string }; quote: string | null; confidence: number | null };
    const valid: Valid[] = [];
    const streets: (Valid & { object: { kind: 'text'; value: string } })[] = [];
    for (const c of input.claims) {
      const subjectType: SubjectType | undefined = c.subject === DOCUMENT ? 'Document' : extracted.get(c.subject)?.type;
      if (!subjectType) { dropped++; continue; }
      const quote = c.quote ? c.quote.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 400) || null : null;
      const confidence = typeof c.confidence === 'number' ? Math.min(1, Math.max(0, c.confidence)) : null;
      if ('ref' in c.object) {
        const target = extracted.get(c.object.ref);
        if (!target || c.object.ref === c.subject || !factObject(subjectType, c.predicate, { entity: target.type })) { dropped++; continue; }
        if (c.predicate === 'location' && looksLikeStreet(target.name)) {
          streets.push({ subject: c.subject, predicate: 'address', object: { kind: 'text', value: target.name }, quote, confidence });
          continue;
        }
        valid.push({ subject: c.subject, predicate: c.predicate, object: { ref: c.object.ref }, quote, confidence });
      } else {
        const object = factObject(subjectType, c.predicate, c.object);
        if (!object || object.kind === 'entity') { dropped++; continue; }
        // "Calle Mayor 3 is at Calle Mayor 3": a street read as a place, and then as its own address.
        const said = extracted.get(c.subject);
        if (said && object.kind === 'text' && nameKey(said.type, object.value) === said.key) { dropped++; continue; }
        valid.push({ subject: c.subject, predicate: c.predicate, object, quote, confidence });
      }
    }

    // Identity: an extracted entity is an existing one when a match key agrees, else when its
    // normalised name does; otherwise it is new, and suggested until a statement about it is accepted.
    // All of it is worked out where this document is (#514): from open files and those in its own
    // restricted folder, never from one it is not in (`awayFrom`). What only those say does not
    // exist for it, so two entities may result, and an owner can merge them.
    const away = awayFrom(ctx, input.fileId), seenHere = seenFrom(ctx, away), callerReads = readability(ctx);
    const canRead = async (id: string) => seenHere(id) && await callerReads(id);
    const zone = filesOutside(away, 'c.file_id');
    const placeNames = entityNames(ctx, canRead, { away });
    /** A contact card, or something a file this document's place sees says of it, or of one merged into it. */
    const knownHere = (id: string) => !away.length || ctx.sql.query(
      `SELECT 1 FROM drive_contacts WHERE id = ? UNION ALL SELECT 1 FROM graph_claims c
        WHERE ((c.subject_type = 'entity' AND c.subject_id IN (SELECT ? UNION SELECT id FROM graph_entities WHERE merged_into = ?))
          OR c.object_entity_id IN (SELECT ? UNION SELECT id FROM graph_entities WHERE merged_into = ?)) AND ${zone.sql} LIMIT 1`,
      [id, id, id, id, id, ...zone.params]).length > 0;
    /** The entities a name is, in order, where this document's place knows them by that name. */
    const namedHere = async (type: EntityType, key: string, order: string) => {
      const ids: string[] = [];
      for (const row of ctx.sql.query<EntityRow>(`SELECT * FROM graph_entities WHERE type = ? AND name_key = ? ORDER BY ${order}`, [type, key])) {
        const id = row.merged_into ?? row.id;
        if (ids.includes(id) || (away.length && (!knownHere(id) || await placeNames.readableName(row, id) === null))) continue;
        ids.push(id);
      }
      return ids;
    };
    const resolved = new Map<string, string>();
    const disagreements = new Set<typeof valid[number]>();
    let created = 0;
    for (const [ref, e] of extracted) {
      let id: string | undefined;
      const names = (await namedHere(e.type, e.key, 'created_at, id')).filter(n => !removed(ctx,n)).map(n => ({ id: n }));
      const exact = names.length === 1 ? names[0]!.id : undefined;
      // Do not let an earlier email in the extraction bypass an identifier/name disagreement.
      const keys = valid.filter(c => c.subject === ref && predicateById(c.predicate)?.matchKey)
        .sort((a,b) => Number(holderIdentifier(b.predicate)) - Number(holderIdentifier(a.predicate)));
      // Profile selection can stop at the first match. Review state belongs to
      // each claim, so check every exclusive key before making that choice.
      const identities = new Map<typeof valid[number], string | undefined>();
      const confirmed = new Set<string>();
      // Whether an identity was decided by a confirmed holder or a disagreement, not only the exact
      // name a tax id nobody holds falls back to: only a decision outranks a contact's email.
      let decided = false;
      for (const c of keys) {
        if ('ref' in c.object || !holderIdentifier(c.predicate)) continue;
        const { ids, holder, proof } = ownership(ctx,{subject_id:'',predicate:c.predicate,object_value:c.object.value},away);
        for (const subject of ids) confirmed.add(subject);
        if (ids.size > 1 || holder) decided = true;
        if (ids.size > 1) {
          disagreements.add(c);
          identities.set(c, exact);
        } else if (holder) {
          const owner = canonicalEntity(ctx,holder);
          const visible = await holdersReadable(proof,canRead);
          if (!visible || owner?.type !== e.type || (names.length && !names.some(n => n.id === holder))) {
            disagreements.add(c);
            identities.set(c, exact);
          } else if (e.type === 'Person' && !names.length && distinctPeople(e.key,owner.name_key)) {
            // No matching profile. Keep the newly named person separate.
            identities.set(c, undefined);
          } else identities.set(c, holder);
        } else if (exact) identities.set(c, exact);
      }
      const contact = contactByEmail(ctx, keys.flatMap((c) => c.predicate === 'email' && !('ref' in c.object) ? [c.object.value] : []), e.type);
      // Conflicting holders cannot choose a profile by extraction order.
      // Keep other facts with an exact name, or create a pending profile.
      if (confirmed.size > 1) {
        for (const c of identities.keys()) disagreements.add(c);
        id = exact;
      } else if (decided) {
        // Even an explicit decision to keep the profile separate (undefined)
        // takes precedence over a pending match on another key.
        id = identities.values().next().value;
      } else if (contact && !removed(ctx, contact)) {
        // A contact's own email outranks a claim and a name: the card is what a person wrote down.
        id = contact;
      } else if (identities.size) {
        id = identities.values().next().value;
      } else for (const c of keys) {
        if ('ref' in c.object) continue;
        const candidate = ctx.sql.query<{ id: string }>(
          `SELECT e.id FROM graph_claims c JOIN graph_entities e ON e.id = c.subject_id
            WHERE c.subject_type = 'entity' AND c.predicate = ? AND c.object_value = ? AND c.status IN ('suggested', 'accepted')
              AND e.type = ? AND e.merged_into IS NULL AND ${zone.sql}
            ORDER BY EXISTS (SELECT 1 FROM graph_removals r WHERE r.entity_id = e.id), e.status = 'accepted' DESC, e.created_at LIMIT 1`,
          [c.predicate, c.object.value, e.type, ...zone.params],
        )[0]?.id;
        if (candidate && holderIdentifier(c.predicate) && !removed(ctx,candidate)) {
          const matched = canonicalEntity(ctx,candidate);
          if (!await entityVisible(ctx,canRead,candidate) ||
              (matched?.type === 'Person' && distinctPeople(e.key,matched.name_key))) break;
        }
        if (candidate) id = candidate;
        if (id && !removed(ctx, id)) break;
      }
      // A merged entity's name is an alias of the one it went into: the next document naming it
      // must not bring the duplicate back.
      const named = (await namedHere(e.type, e.key,
        `EXISTS (SELECT 1 FROM graph_removals r WHERE r.entity_id = COALESCE(graph_entities.merged_into, graph_entities.id)), merged_into IS NULL DESC, status = 'accepted' DESC, created_at`))[0];
      if (named && (!id || removed(ctx, id))) id = canonicalEntity(ctx, named)?.id ?? id;
      if (!id) {
        id = ulid();
        ctx.sql.exec(`INSERT INTO graph_entities (id, type, name, name_key, status, merged_into, created_at, created_by)
          VALUES (?, ?, ?, ?, 'suggested', NULL, ?, ?)`, [id, e.type, e.name, e.key, now, ctx.principal]);
        created++;
      }
      if (!removed(ctx, id)) resolved.set(ref, id);
    }

    // A street-shaped location is a fallback. Resolve identity first so
    // order and duplicate refs cannot manufacture a competing address.
    for (const street of streets) {
      const id = resolved.get(street.subject);
      if (!id) continue;
      const matches = (value: string) => compareAddresses(street.object.value, value).match !== 'different';
      if (valid.some(c => c.predicate === 'address' && resolved.get(c.subject) === id &&
          'value' in c.object && matches(c.object.value))) continue;
      let covered = false;
      for (const existing of ctx.sql.query<ClaimRow>(
        `SELECT * FROM graph_claims WHERE subject_type='entity' AND subject_id=? AND predicate='address'
          AND status='accepted' AND ${retained()}`, [id])) {
        if (existing.object_value && existing.object_value !== street.object.value &&
            matches(existing.object_value) && await canRead(existing.file_id)) {
          covered = true;
          break;
        }
      }
      if (!covered) valid.push(street);
    }

    // Every entity the document names is at least mentioned by it — the edge that says which
    // documents a person or company appears in — unless a claim already ties the two.
    const tied = new Set(valid.filter((c) => c.subject === DOCUMENT && 'ref' in c.object).map((c) => (c.object as { ref: string }).ref));
    for (const ref of resolved.keys()) {
      if (tied.has(ref)) continue;
      // Retain the undecided row for extraction/version cleanup, never promote it to a fact.
      valid.push({ subject: DOCUMENT, predicate: 'mentions', object: { ref }, quote: null, confidence: null });
    }

    const validTime = input.validTime && normalizeValue('date', input.validTime)?.value || null;
    const changeId = ulid();
    let suggested = 0, corroborated = 0;
    const locations: string[] = [];
    const seen = new Set<string>();
    // What was decided before counts as this document's place sees it, as for identity above.
    const readable = canRead, here = filesOutside(away, 'file_id');
    const book = addressBook(ctx,readable);
    for (const c of valid) {
      if ((c.subject !== DOCUMENT && !resolved.has(c.subject)) || ('ref' in c.object && !resolved.has(c.object.ref))) continue;
      const subjectType = c.subject === DOCUMENT ? 'document' : 'entity';
      const subjectId = c.subject === DOCUMENT ? input.fileId : resolved.get(c.subject)!;
      const objectEntity = 'ref' in c.object ? resolved.get(c.object.ref)! : null;
      const objectKind = 'ref' in c.object ? 'entity' : c.object.kind;
      const objectValue = 'ref' in c.object ? null : c.object.value;
      if (objectEntity && objectEntity === subjectId) continue;
      const key = `${subjectType}|${subjectId}|${c.predicate}|${objectEntity ?? ''}|${objectValue ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const same = ctx.sql.query<ClaimRow>(
        `SELECT * FROM graph_claims
          WHERE subject_type = ? AND subject_id = ? AND predicate = ? AND COALESCE(object_entity_id, '') = ? AND COALESCE(object_value, '') = ?
            AND (status IN ('accepted', 'rejected') OR ${historyClaim} OR decided_by LIKE 'source:%') AND ${here.sql}`,
        [subjectType, subjectId, c.predicate, objectEntity ?? '', objectValue ?? '', ...here.params],
      );
      // This version, already decided: a re-run asks nothing new.
      if (same.some((s) => s.file_id === input.fileId && (s.version_id === input.versionId || s.decided_by?.startsWith('source:')))) continue;
      // Made a suggestion again, this version's reading stays the one waiting: a re-run adds no second.
      if (ctx.sql.query(`SELECT 1 FROM graph_claims WHERE file_id = ? AND version_id = ? AND subject_type = ? AND subject_id = ? AND predicate = ?
          AND COALESCE(object_entity_id, '') = ? AND COALESCE(object_value, '') = ? AND decided_by LIKE 'reopened:%' LIMIT 1`,
      [input.fileId, input.versionId, subjectType, subjectId, c.predicate, objectEntity ?? '', objectValue ?? '']).length) continue;
      // An automatic acceptance (`agreement.ts`) is not a decision to copy: the rule judges this reading itself.
      const peers = same.filter(s => !employerId(ctx,s) && s.decided_by !== AUTO_AGREED);
      const history: ClaimRow[] = [];
      if (changeable(c.predicate)) for (const s of peers) {
        if (s.decided_by?.startsWith('earlier:') && await readable(s.file_id)) history.push(s);
      }
      const current = history.length ? ctx.sql.query<ClaimRow>(
        `SELECT * FROM graph_claims WHERE subject_type = ? AND subject_id = ? AND predicate = ?
          AND status = 'accepted' AND ${retained()} AND ${here.sql}`, [subjectType, subjectId, c.predicate, ...here.params],
      ).filter(s => !employerId(ctx,s)) : [];
      const earlier = await inheritsHistory(validTime, history, current, readable);
      let status = peers.some(s => s.status === 'accepted') ? 'accepted' : earlier ? 'superseded'
        : peers.some(s => s.status === 'rejected' && s.decided_by !== 'auto:rejected-before') && !history.length ? 'rejected' : 'suggested';
      const identifier = holderIdentifier(c.predicate) && objectValue;
      // An older version's reopen marker expires when a person settles this
      // document and value. Automatic decisions cannot override that choice.
      const last = identifier ? ctx.sql.query<{decided_by:string;version_id:string}>(
        `SELECT decided_by,version_id FROM graph_claims WHERE file_id=? AND predicate=? AND object_value=?
          AND decided_by NOT LIKE 'auto:%' AND decided_by NOT LIKE 'merge:%' AND decided_by <> 'check:name'
          ORDER BY decided_at DESC, rowid DESC LIMIT 1`,
        [input.fileId,c.predicate,objectValue])[0] : undefined;
      const reopened = last?.decided_by.startsWith('reopened:') ? last : undefined;
      if (reopened && reopened.version_id === input.versionId) continue;
      const held = identifier ? ownership(ctx,{subject_id:subjectId,predicate:c.predicate,object_value:objectValue},away) : undefined;
      const rejectedHere = status === 'rejected' && peers.some(s => s.file_id === input.fileId &&
        s.status === 'rejected' && s.decided_by !== 'auto:rejected-before');
      const check = !rejectedHere && (disagreements.has(c) || (held && held.ids.size > 1));
      const elsewhere = !rejectedHere && held?.holder && held.holder !== subjectId;
      if (reopened || check) status = 'suggested';
      else if (elsewhere) status = 'superseded';
      let decidedBy = reopened ? reopened.decided_by : check ? 'check:name' : elsewhere ? 'auto:holder'
        : status === 'accepted' ? 'auto:corroborates' : status === 'superseded' ? 'auto:earlier'
        : status === 'rejected' ? 'auto:rejected-before' : null;
      // "Same meaning": a wording that counts as a current or earlier value of this fact is filed
      // as another source of it, and a copy of a bound wording is bound to the same fact.
      let meaning: Meaning | null = null;
      if (subjectType === 'entity' && objectValue !== null && allowsAliases(c.predicate) && !reopened && !check) {
        const auto = { how: 'auto' as const, actor: ctx.principal, recorded_at: now, change_id: changeId };
        const exact = status === 'accepted' ? peers.filter(s => s.status === 'accepted') : status === 'superseded' && !elsewhere ? history : [];
        const bound = exact.map(s => meaningOf(ctx, s.id));
        // The current fact's alias wins over an exact earlier value; that history is not changed.
        const found = status === 'suggested' || (status === 'superseded' && !elsewhere)
          ? await sameMeaning(ctx, subjectId, c.predicate, objectValue, validTime, readable, seenHere) : undefined;
        if (found && (status === 'suggested' || found.status === 'accepted')) {
          status = found.status;
          decidedBy = found.status === 'accepted' ? 'auto:same' : 'auto:earlier';
          meaning = { fact_key: found.key, fact_text: found.text, alias_id: found.alias, ...auto };
        } else if (exact.length && bound.every(Boolean)) {
          meaning = { ...bound[0]!, alias_id: bound.every(m => m!.alias_id === bound[0]!.alias_id) ? bound[0]!.alias_id : null, ...auto };
          if (status === 'accepted') decidedBy = 'auto:same';
        }
      }
      const claimId = ulid();
      const safe = status === 'accepted' && affectsTitle(c.predicate)
        ? titleGuard(ctx,[{subject_id:subjectId,predicate:c.predicate}]) : undefined;
      ctx.sql.exec(`INSERT INTO graph_claims (id, subject_type, subject_id, predicate, object_entity_id, object_kind, object_value,
          file_id, version_id, quote, confidence, extracted_by, valid_time, ingest_time, status, decided_by, decided_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [claimId, subjectType, subjectId, c.predicate, objectEntity, objectKind, objectValue,
        input.fileId, input.versionId, c.quote, c.confidence, input.extractedBy, validTime, now, status, decidedBy, decidedBy ? now : null]);
      if (meaning) setMeaning(ctx, claimId, meaning);
      // An automatic corroboration must not abort the document import.
      if (safe && !safe(true)) {
        setMeaning(ctx, claimId, null);
        ctx.sql.exec("UPDATE graph_claims SET status='suggested', decided_by=NULL, decided_at=NULL WHERE id=?", [claimId]);
        status = 'suggested';
      }
      if (status === 'suggested' && c.predicate === 'address' && await reconcileAddress(ctx,claimById(ctx,claimId)!,book,readable)) {
        if (claimById(ctx,claimId)!.status === 'accepted') corroborated++;
      } else if (status === 'suggested' && needsReview(c.predicate)) {
        if (c.predicate === 'location' && objectEntity) locations.push(objectEntity);
        else if (c.predicate !== 'jobTitle' || !documentRole(objectValue ?? '')) suggested++;
      }
      if (status === 'accepted') corroborated++;
    }
    pruneEntities(ctx);
    const policy = reviewPolicy(ctx);
    for (const id of locations) if (!await policy.geographic(id)) suggested++;
    return { suggested, corroborated, dropped, entities: created };
  },

  'drive/file-graph': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, fileRef(input.fileId)));
    const file = ctx.sql.query<{ state: string; current_version_id: string }>('SELECT state, current_version_id FROM drive_files WHERE id = ?', [input.fileId])[0];
    if (!file || file.state !== 'live') throw substratError('not_found', `file not found: ${input.fileId}`);
    const canWrite = (await driveCheck(ctx, DRIVE_PERM.write, fileRef(input.fileId))).allowed;
    return { ...await fileClaims(ctx, input.fileId, file.current_version_id), canWrite };
  },

  'drive/manage-address-aliases': async (ctx, {edit: input}) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const readable = readability(ctx);
    const book = addressBook(ctx, readable);
    const now = ctx.now();
    const changeId = ulid();
    // Derive both receipts and undo checks from the same changed rows.
    // The editor's starting spelling need not be an endpoint of an unlink.
    const revision = async (id: string) => {
      const keys = ctx.sql.query<{key: string}>(`WITH affected AS (
          SELECT left_key, right_key FROM graph_address_aliases
          WHERE (change_id=? AND actor=? AND revoked_at IS NULL) OR (revocation_id=? AND revoked_by=?)
        )
        SELECT left_key AS key FROM affected UNION SELECT right_key FROM affected
        UNION SELECT anchor_key FROM graph_address_labels WHERE change_id=? AND actor=? AND revoked_at IS NULL
        ORDER BY key`, [id,ctx.principal,id,ctx.principal,id,ctx.principal]);
      if (!keys.length) throw editConflict();
      const current = addressBook(ctx, readable);
      const versions = [];
      for (const {key} of keys) {
        if (!await current.supported(key)) throw editConflict();
        versions.push([key, (await current.group(key)).revision]);
      }
      return sha256(JSON.stringify(versions));
    };
    if (input.action === 'undo') {
      const id = input.changeId;
      if (await revision(id) !== input.revision) throw editConflict();
      const edit = ctx.sql.query<{file_id:string}>('SELECT file_id FROM graph_edits WHERE group_id=? LIMIT 1', [id])[0];
      if (edit) await undoEdit(ctx, edit.file_id, id);
      ctx.sql.exec('UPDATE graph_address_aliases SET revoked_at=NULL, revocation_id=NULL, revoked_by=NULL WHERE revocation_id=? AND revoked_by=?', [id,ctx.principal]);
      for (const table of ['graph_address_aliases','graph_address_labels'])
        ctx.sql.exec(`UPDATE ${table} SET revoked_at=? WHERE change_id=? AND actor=? AND revoked_at IS NULL`, [now,id,ctx.principal]);
      return { revision: '' };
    }
    const source = async (id: string, version: string) => {
      const c = claimById(ctx,id);
      if (!c || c.predicate !== 'address' || !c.object_value || removedClaim(ctx,c) || !await readable(c.file_id) ||
          !(await driveCheck(ctx, DRIVE_PERM.write,fileRef(c.file_id))).allowed ||
          !(c.status === 'accepted' || (c.status === 'suggested' && currentVersion(ctx,c)) ||
            (c.status === 'superseded' && c.decided_by?.startsWith('earlier:')))) throw editConflict();
      const group = await book.group(c.object_value);
      if (version !== group.revision) throw editConflict();
      return { row:c, key:c.object_value, group };
    };
    const anchor = await source(input.anchor,input.revision);
    const before = new Map<string,ClaimRow|null>();
    if (input.action === 'unlink') {
      const spelling = input.spelling;
      if (!spelling || !anchor.group.spellings.includes(spelling)) throw editConflict();
      const edges = ctx.sql.query<{id:string;left_key:string;right_key:string}>(
        'SELECT * FROM graph_address_aliases WHERE revoked_at IS NULL AND (left_key=? OR right_key=?)',[spelling,spelling])
        .filter(e => anchor.group.spellings.includes(e.left_key) && anchor.group.spellings.includes(e.right_key));
      if (!edges.length) throw editConflict();
      for (const edge of edges) {
        ctx.sql.exec('UPDATE graph_address_aliases SET revoked_at=?, revoked_by=?, revocation_id=? WHERE id=?',
          [now,ctx.principal,changeId,edge.id]);
      }
    } else {
      if (!input.preferred) throw editConflict();
      const selected = new Set(anchor.group.spellings);
      const links = new Map<string,string>();
      if (input.action === 'link') {
        if (!input.sources.length) throw editConflict();
        for (const item of input.sources) {
          const {row,key,group} = await source(item.id,item.revision);
          for (const spelling of group.spellings) selected.add(spelling);
          const { prior, matching } = currentEvidence(ctx, row, group.spellings);
          if (before.has(row.id) || !item.expected || await reviewToken(ctx, row,prior) !== item.expected) throw editConflict();
          if (row.status === 'suggested') {
            if (row.subject_id !== anchor.row.subject_id || await matchState(matching, readable) === 'unavailable') throw editConflict();
            for (const p of prior) if (!await readable(p.file_id)) throw editConflict();
            if (!input.earlier && prior.some(p => !anchor.group.spellings.includes(p.object_value!))) throw editConflict();
            before.set(row.id,row);
          }
          if (key !== anchor.key && !anchor.group.spellings.includes(key)) links.set(key,row.id);
        }
        // Linking makes every selected spelling equivalent, including the anchor's group.
        if (input.earlier && currentEvidence(ctx, { ...anchor.row, status: 'suggested' }, [...selected]).matching.length)
          throw editConflict();
        if (anchor.row.status === 'suggested' && !before.has(anchor.row.id)) throw editConflict();
        if (anchor.row.status === 'superseded' && !input.earlier) throw editConflict();
      }
      const numbers = (s:string) => JSON.stringify(s.match(/\d+[a-z]?/gi) ?? []);
      if (!input.confirmDifferences && [...links.keys(),input.preferred].some(k => numbers(k) !== numbers(anchor.key)))
        throw substratError('conflict','Check the different numbers and confirm explicitly.');
      const existing = await book.labelAnchor(input.preferred, selected);
      if (existing === null) throw substratError('conflict','Choose a selected spelling or type a new one.');
      for (const [key,id] of links) {
        ctx.sql.exec(`INSERT INTO graph_address_aliases
          (id,left_key,right_key,left_claim_id,right_claim_id,actor,created_at,change_id) VALUES (?,?,?,?,?,?,?,?)`,
          [ulid(),anchor.key,key,anchor.row.id,id,ctx.principal,now,changeId]);
      }
      // A chosen source spelling must not be copied onto a more public
      // anchor. Only a genuinely typed label inherits the anchor's audience.
      const labelKey = existing ?? anchor.key;
      ctx.sql.exec('INSERT INTO graph_address_labels VALUES (?,?,?,?,?,?,NULL,?)',
        [ulid(),labelKey,input.preferred,links.get(labelKey) ?? anchor.row.id,ctx.principal,now,changeId]);
      for (const [id,c] of before) {
        ctx.sql.exec('UPDATE graph_claims SET status=?, decided_by=?, decided_at=? WHERE id=?',
          [input.earlier?'superseded':'accepted',input.earlier?'earlier:'+ctx.principal:ctx.principal,now,id]);
        ctx.sql.exec("UPDATE graph_entities SET status='accepted' WHERE id=?",[c!.subject_id]);
      }
      if (links.size) {
        const updated = addressBook(ctx, readable);
        const spellings = (await updated.group(anchor.key)).spellings;
        // Never sweep unticked suggestions into this decision.
        const waiting = ctx.sql.query<ClaimRow>(`SELECT c.* FROM graph_claims c JOIN drive_files f ON c.file_id=f.id
          WHERE c.status='suggested' AND c.predicate='address' AND c.object_value IN (SELECT value FROM json_each(?))
          AND c.subject_id<>? AND c.version_id=f.current_version_id AND f.state='live' AND ${retained('c.')} LIMIT 100`,
          [JSON.stringify(spellings),anchor.row.subject_id]);
        for (const c of waiting) if (await reconcileAddress(ctx,c,updated,readable)) before.set(c.id,c);
      }
      if (before.size) journal(ctx,'alias',before,changeId);
    }
    return { changeId, revision: await revision(changeId) };
  },

  'drive/correct-graph-fact': async (ctx, { fileId, edit }) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, fileRef(fileId)));
    const readable = readability(ctx);
    if (!await readable(fileId)) throw editConflict();
    if (edit.action === 'moveIdentifier') return moveIdentifier(ctx,fileId,edit,readable);
    if (edit.action === 'undo') {
      // Alias receipts must recheck the space-wide permission and group revision.
      if (ctx.sql.query("SELECT 1 FROM graph_edits WHERE group_id=? AND action='alias' LIMIT 1",[edit.groupId]).length)
        throw editConflict();
      await undoEdit(ctx, fileId, edit.groupId);
      undoSame(ctx, edit.groupId);
      undoDecision(ctx, edit.groupId);
      restoreWithdrawn(ctx, edit.groupId);
      return {};
    }
    const before = new Map<string, ClaimRow | null>();
    const row = edit.action === 'add' ? undefined : claimById(ctx,edit.claimId);
    const affected = row ? [{subject_id: row.subject_id, predicate: row.predicate}] : [];
    if ('fact' in edit && edit.fact.subject.kind === 'existing')
      affected.push({subject_id:edit.fact.subject.id,predicate:edit.fact.predicate});
    const checkTitles = titleGuard(ctx,affected);
    if (edit.action === 'add') {
      if (!edit.versionId || headVersion(ctx, fileId) !== edit.versionId) throw editConflict();
      before.set(await addFact(ctx, fileId, edit.versionId, edit.fact), null);
    } else {
      if (!row || row.file_id !== fileId || removedClaim(ctx, row) || edit.expected !== await reviewToken(ctx, row, [], headVersion(ctx, fileId))) throw editConflict();
      if (edit.action === 'reopenIdentifier') {
        if (!holderIdentifier(row.predicate) || row.status !== 'superseded' ||
            row.decided_by !== 'auto:holder' || !currentVersion(ctx,row) ||
            !(await identifierInfo(ctx,row,readable,true,entityNames(ctx,readable),await hiddenFolders(ctx)))?.canReopen) throw editConflict();
        ctx.sql.exec("UPDATE graph_claims SET status='suggested',decided_by=?,decided_at=? WHERE id=?",
          ['reopened:'+ctx.principal,ctx.now(),row.id]);
        return { undoId: journal(ctx,edit.action,new Map([[row.id,row]])) };
      }
      if (edit.action === 'employer') {
        if (row.predicate !== 'jobTitle' || row.status !== 'accepted') throw editConflict();
        const evidence = edit.evidence === null ? undefined : claimById(ctx, edit.evidence);
        if (edit.evidence !== null && (!evidence || evidence.predicate !== 'worksFor' || evidence.file_id !== fileId ||
            evidence.version_id !== row.version_id || evidence.status !== 'accepted' || removedClaim(ctx, evidence) ||
            evidence.subject_id !== row.subject_id || !evidence.object_entity_id)) throw editConflict();
        const target = evidence?.object_entity_id ?? undefined;
        const prior = replacements(ctx, { ...row, status: 'suggested' }, [], { employer: target });
        // An unavailable source cannot appear in the form's replacement list.
        for (const c of prior) if (!await readable(c.file_id))
          throw substratError('conflict', 'A competing title has evidence you cannot read or that is no longer available. This assignment cannot be saved.');
        const expected = new Map(edit.replaceTitles?.map(c => [c.id, c.expected]));
        if (prior.length !== expected.size || prior.length !== (edit.replaceTitles?.length ?? 0)) throw editConflict();
        for (const c of prior) {
          if (!(await driveCheck(ctx, DRIVE_PERM.write,fileRef(c.file_id))).allowed ||
              expected.get(c.id) !== await reviewToken(ctx, c, [], headVersion(ctx,c.file_id))) throw editConflict();
        }
        const before = new Map([row, ...prior].map(c => [c.id, titleSnapshot(ctx,c)]));
        for (const c of prior) ctx.sql.exec(
          "UPDATE graph_claims SET status='superseded', decided_by=?, decided_at=? WHERE id=?",
          [ctx.principal,ctx.now(),c.id]);
        setAssignment(ctx, row.id, evidence && target ? {
          employer_entity_id: target, evidence_claim_id: evidence.id, actor: ctx.principal, recorded_at: ctx.now(),
        } : null);
        ctx.sql.exec('UPDATE graph_claims SET decided_at=?,decided_by=? WHERE id=?', [ctx.now(), ctx.principal, row.id]);
        checkTitles();
        return { undoId: journal(ctx, 'employer', before) };
      }
      if (edit.action === 'notAutomatic') {
        // Back to a suggestion, marked as a person's: the rule never accepts this value for this subject
        // again (`agreement.ts` reads the mark), and the other documents' automatic acceptances go with it.
        if (row.status !== 'accepted' || row.decided_by !== AUTO_AGREED) throw editConflict();
        ctx.sql.exec("UPDATE graph_claims SET status='suggested', decided_by=?, decided_at=? WHERE id=?",
          ['reopened:' + ctx.principal, ctx.now(), row.id]);
        return {};
      }
      if (edit.action === 'confirmAutomatic') {
        // The person's acceptance now; the other documents' automatic ones become its sources (`agreement.ts`).
        if (row.status !== 'accepted' || row.decided_by !== AUTO_AGREED) throw editConflict();
        ctx.sql.exec('UPDATE graph_claims SET decided_by=?, decided_at=? WHERE id=?', [ctx.principal, ctx.now(), row.id]);
        // As any fact a person accepts about it, it makes the entity real.
        if (row.subject_type === 'entity') ctx.sql.exec("UPDATE graph_entities SET status = 'accepted' WHERE id = ? AND status = 'suggested'", [row.subject_id]);
        // And, as an accept from the review queue, other waiting readings of the same value become its
        // sources: same bound and per-file guards, each undoable on its own.
        const now = ctx.now();
        for (const c of ctx.sql.query<ClaimRow>(`SELECT c.* FROM graph_claims c JOIN drive_files f ON f.id = c.file_id AND f.current_version_id = c.version_id
            WHERE c.subject_type = ? AND c.subject_id = ? AND c.predicate = ? AND c.object_entity_id IS ? AND c.object_value IS ?
              AND c.status = 'suggested' AND f.state = 'live' AND ${retained('c.')} LIMIT 100`,
          [row.subject_type, row.subject_id, row.predicate, row.object_entity_id, row.object_value])) {
          if (c.decided_by?.startsWith('reopened:') || !await readable(c.file_id) || !(await driveCheck(ctx, DRIVE_PERM.write, fileRef(c.file_id))).allowed) continue;
          ctx.sql.exec("UPDATE graph_claims SET status='accepted', decided_by='auto:matched', decided_at=? WHERE id=?", [now, c.id]);
          journal(ctx, 'match', new Map([[c.id, withMeaning(ctx, c)]]));
        }
        return {};
      }
      if (edit.action === 'undoEarlier') {
        if (row.status !== 'superseded' || row.decided_by !== 'earlier:' + ctx.principal || !currentVersion(ctx, row)) throw editConflict();
        const previous = ctx.sql.query<{ group_id: string }>(
          "SELECT group_id FROM graph_edits WHERE file_id = ? AND claim_id = ? AND action = 'earlier' AND undone_at IS NULL",
          [fileId, row.id])[0];
        if (previous) {
          await undoEdit(ctx, fileId, previous.group_id, row.id);
          return {};
        }
        // Earlier decisions predating the journal can only be undone per source.
        ctx.sql.exec("UPDATE graph_claims SET status = 'suggested', decided_by = NULL, decided_at = NULL WHERE id = ?", [row.id]);
        checkTitles();
        journal(ctx, edit.action, new Map([[row.id, row]]));
        return {};
      }
      if (row.status !== 'accepted' && (row.status !== 'suggested' || !currentVersion(ctx, row))) throw editConflict();
      before.set(row.id, withMeaning(ctx, row));
      if (edit.action === 'false') {
        // Every reading of the fact goes, not only the exact wording: other spellings filed as its sources count too.
        const key = allowsAliases(row.predicate) && !row.object_entity_id ? factKey(ctx, row) : undefined;
        const matches = ctx.sql.query<ClaimRow>(
          `SELECT * FROM graph_claims WHERE subject_type = ? AND subject_id = ? AND predicate = ?
            AND object_entity_id IS ? AND ${key === undefined ? 'object_value IS ? AND' : ''} status IN ('suggested','accepted')`,
          [row.subject_type, row.subject_id, row.predicate, row.object_entity_id, ...(key === undefined ? [row.object_value] : [])])
          .filter(other => key === undefined || factKey(ctx, other) === key);
        const employer = employerId(ctx,row);
        for (const other of matches) {
          const otherEmployer = employerId(ctx,other);
          if (otherEmployer !== employer) continue;
          if (other.status === 'suggested' && !currentVersion(ctx, other)) continue;
          if (await readable(other.file_id) && (await driveCheck(ctx, DRIVE_PERM.write, fileRef(other.file_id))).allowed)
            before.set(other.id, withMeaning(ctx, other));
        }
      }
      // A file can corroborate itself across versions. Retire every accepted
      // occurrence of this exact statement in this file, preserving other sources.
      if (edit.action === 'source' || edit.action === 'change') {
        for (const prior of ctx.sql.query<ClaimRow>(
          `SELECT * FROM graph_claims WHERE file_id = ? AND status = 'accepted' AND subject_type = ?
            AND subject_id = ? AND predicate = ? AND object_entity_id IS ? AND object_value IS ?`,
          [fileId, row.subject_type, row.subject_id, row.predicate, row.object_entity_id, row.object_value]))
          if (row.predicate !== 'jobTitle' || employerId(ctx,prior) === employerId(ctx,row))
            before.set(prior.id, withMeaning(ctx, prior));
      }
      if (edit.action === 'change') {
        if (row.version_id !== edit.versionId) throw editConflict();
        // The reading is no longer the wording it was bound through. The journal keeps it for undo.
        setMeaning(ctx, row.id, null);
        before.set(await addFact(ctx, fileId, edit.versionId, edit.fact, [...before.keys()], row), null);
      }
      for (const [id, old] of before) if (old) ctx.sql.exec(
        'UPDATE graph_claims SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?',
        [edit.action === 'false' ? 'rejected' : 'superseded',
          edit.action === 'false' ? ctx.principal : 'source:' + ctx.principal, ctx.now(), id]);
    }
    checkTitles();
    const additions = [...before].flatMap(([id,old]) => old ? [] : [claimById(ctx,id)!]);
    await settleIdentifiers(ctx, additions, readable, id => before.set(id,claimById(ctx,id)!));
    return { undoId: journal(ctx, edit.action, before) };
  },

  'drive/decide-graph-claims': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, fileRef(input.fileId)));
    const file = ctx.sql.query<{ state: string; current_version_id: string }>('SELECT state, current_version_id FROM drive_files WHERE id = ?', [input.fileId])[0];
    if (!file || file.state !== 'live') throw substratError('not_found', `file not found: ${input.fileId}`);
    // Validate the entire selection before writing anything, including every extra file.
    const conflict = () => substratError('conflict', 'The document or current facts changed. Review the evidence again.');
    const { expected, sourceFiles, claimIds, decision } = input;
    if ((decision === 'earlier' || decision === 'same' || input.replaceCurrent || sourceFiles) && !expected) throw conflict();
    if (sourceFiles && (sourceFiles.length !== claimIds.length || sourceFiles[0] !== input.fileId)) throw conflict();
    if (expected && expected.length !== claimIds.length) throw conflict();
    const readable = readability(ctx);
    const book = addressBook(ctx, readable);
    const replace = new Map<string, ClaimRow[]>();
    const selection = new Map<string, ClaimRow>();
    const singles = new Set<string>();
    // "Same meaning": the one current fact each selected wording is kept as.
    const sameAs = new Map<string, { key: string; prior: ClaimRow[] }>();
    let statement: string | undefined;
    for (const [i, id] of claimIds.entries()) {
      const source = sourceFiles?.[i] ?? input.fileId;
      let version = file.current_version_id;
      if (sourceFiles) {
        assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, fileRef(source)));
        assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, fileRef(source)));
        const current = ctx.sql.query<{ current_version_id: string }>(
          "SELECT current_version_id FROM drive_files WHERE id = ? AND state = 'live'", [source],
        )[0];
        if (!current) throw conflict();
        version = current.current_version_id;
      }
      const row = ctx.sql.query<ClaimRow>('SELECT * FROM graph_claims WHERE id = ? AND file_id = ?', [id, source])[0];
      if (row && removedClaim(ctx, row)) throw conflict();
      if (!row || row.status === 'superseded' || !needsReview(row.predicate)) {
        if (expected) throw conflict();
        continue;
      }
      if (row.status === 'accepted' && decision === 'reject') throw conflict();
      if (decision === 'accept' && holderIdentifier(row.predicate)) {
        const { proof, ids } = ownership(ctx,row);
        if (ids.size > 1 || !await holdersReadable(proof,readable) || proof.some(c => c.subject_id !== row.subject_id) ||
            [...selection.values()].some(c => c.predicate === row.predicate &&
              c.object_value === row.object_value && c.subject_id !== row.subject_id)) throw conflict();
      }
      // A legacy reversal of a rejection can replace a current fact too.
      const equivalents = row.predicate === 'address' && row.object_value && await book.supported(row.object_value)
        ? (await book.group(row.object_value)).spellings : [];
      // The same evidence the reviewer was shown, so their token still matches.
      const { prior, matching } = currentEvidence(ctx, { ...row, status: 'suggested' }, equivalents, undefined,
        await hiddenAliases(ctx, readable, row));
      replace.set(row.id, prior);
      if (expected && (row.status !== 'suggested' || row.version_id !== version ||
          expected[i] !== await reviewToken(ctx, row, prior) || selection.has(id))) throw conflict();
      // Reject leaves the current value alone, even when its date is hidden from the reviewer.
      const order = decision === 'reject' || decision === 'same' ? null : dateOrder(row.valid_time, newestDate(prior));
      if (decision === 'same') {
        // Only against one current value, never one it already is, and only where wordings may differ.
        const facts = new Set(prior.map(c => factKey(ctx, c)));
        if (!allowsAliases(row.predicate) || row.subject_type !== 'entity' || row.status !== 'suggested' ||
            matching.length || facts.size !== 1) throw conflict();
        const key = [...facts][0]!;
        if ([...sameAs.values()].some(f => f.key !== key && f.prior[0]!.subject_id === row.subject_id)) throw conflict();
        sameAs.set(row.id, { key, prior });
      }
      if (decision === 'earlier' && (!changeable(row.predicate) || matching.length)) throw conflict();
      if (decision === 'accept' && await matchState(matching, readable) === 'unavailable') throw conflict();
      if (decision !== 'reject' && prior.length) {
        for (const old of prior) if (!(await readable(old.file_id))) throw conflict();
        if (decision === 'accept' && !input.replaceCurrent)
          throw substratError('conflict', 'Review the document dates and explicitly choose whether to replace the current value.');
      }
      if (sourceFiles) {
        const key = JSON.stringify([row.subject_type, row.subject_id, row.predicate, row.object_entity_id,
          row.object_kind, row.object_value, prior.length ? order : null]);
        statement ??= key;
        if (key !== statement) throw conflict();
      } else if (decision === 'accept' && predicateById(row.predicate)?.cardinality === 'single') {
        const key = JSON.stringify([row.subject_type, row.subject_id, row.predicate]);
        if (singles.has(key) && !selection.has(id)) throw conflict();
        singles.add(key);
      }
      selection.set(id, row);
    }
    const now = ctx.now();
    const checkTitles = titleGuard(ctx,selection.values());
    let changed = 0;
    const undoId = decision === 'same' ? ulid() : undefined;
    const kept = new Map<string, ClaimRow & { meaning: Meaning | null }>();
    // Accept and reject answer one receipt: every claim the decision changed, so one undo takes all of it back.
    const receipt = decision === 'accept' || decision === 'reject' ? new Map<string, ClaimRow | null>() : null;
    // The entities this decision made real, named on its receipt so that its undo takes back only those.
    const promoted = new Set<string>();
    for (const [claimId, row] of selection) {
      const target = decision === 'earlier' ? 'superseded' : decision === 'accept' || decision === 'same' ? 'accepted' : 'rejected';
      const reviewer = decision === 'earlier' ? 'earlier:' + ctx.principal : decision === 'same' ? 'same:' + ctx.principal : ctx.principal;
      if (row.status === target) continue;
      if (decision === 'same') kept.set(claimId, { ...row, meaning: null });
      receipt?.set(claimId, withMeaning(ctx, claimById(ctx, claimId)!));
      ctx.sql.exec('UPDATE graph_claims SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?', [target, reviewer, now, claimId]);
      changed++;
      if (target === 'rejected') continue;
      // A statement accepted about an entity makes the entity real.
      const ids = [row.subject_type === 'entity' ? row.subject_id : null, row.object_entity_id].filter((id): id is string => !!id);
      for (const id of ids) {
        if (ctx.sql.query("SELECT 1 FROM graph_entities WHERE id = ? AND status = 'suggested'", [id]).length) promoted.add(id);
        ctx.sql.exec("UPDATE graph_entities SET status = 'accepted' WHERE id = ? AND status = 'suggested'", [id]);
      }
      // A reading in a confirmed wording of the current fact is accepted as a source of that fact. Never
      // one accepted to replace it: the reviewer chose a new value, perhaps past a wording they cannot see.
      if (decision === 'accept' && !replace.get(claimId)?.length) bindThroughAlias(ctx, { ...row, status: 'accepted' }, ulid(), now, 'person');
      if (decision === 'same') {
        // The current value stays as it is. The wording becomes an alias of that one fact, and the reading a source of it.
        const fact = sameAs.get(claimId)!;
        const employer = employerId(ctx, row) ?? null;
        const aliasKey = meaningKey(row.object_value ?? '');
        let alias = ctx.sql.query<{ id: string }>(`SELECT id FROM graph_fact_aliases WHERE subject_type=? AND subject_id=? AND predicate=?
          AND COALESCE(employer_entity_id,'')=? AND fact_key=? AND alias_key=? AND revoked_at IS NULL`,
          [row.subject_type, row.subject_id, row.predicate, employer ?? '', fact.key, aliasKey])[0]?.id;
        if (!alias) {
          alias = ulid();
          ctx.sql.exec(`INSERT INTO graph_fact_aliases (id,subject_type,subject_id,predicate,employer_entity_id,fact_key,alias_key,alias_text,
            source_claim_id,actor,created_at,change_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
            [alias, row.subject_type, row.subject_id, row.predicate, employer, fact.key, aliasKey, row.object_value, row.id, ctx.principal, now, undoId!]);
        }
        setMeaning(ctx, claimId, { fact_key: fact.key, fact_text: shownValue(ctx, fact.prior), alias_id: alias,
          how: 'person', actor: ctx.principal, recorded_at: now, change_id: undoId! });
        continue;
      }
      if (decision === 'earlier') continue;
      // One value at a time: the accepted value it differs from becomes history.
      if (predicateById(row.predicate)?.cardinality === 'single') {
        for (const prior of replace.get(claimId) ?? []) {
          const old = claimById(ctx, prior.id);
          if (old?.status === 'accepted' && !receipt?.has(old.id)) receipt?.set(old.id, withMeaning(ctx, old));
          ctx.sql.exec("UPDATE graph_claims SET status='superseded', decided_by=?, decided_at=? WHERE id=? AND status='accepted'",
            [ctx.principal, now, prior.id]);
        }
      }
    }
    checkTitles();
    if (kept.size) journal(ctx, 'same', kept, undoId);
    // What it takes from other holders of an identifier goes on the receipt too, as it was.
    if (decision === 'accept' && changed) await settleIdentifiers(ctx, selection.values(), readable,
      (id) => { if (receipt && !receipt.has(id)) receipt.set(id, withMeaning(ctx, claimById(ctx, id)!)); });
    if (decision !== 'reject' && changed) {
      // A repeated source may already be waiting when the decision arrives.
      // Keep the same bounded batch and per-file guards as automatic matches.
      const earlier = decision === 'earlier';
      const anchors = [...selection.values()].filter(c => !earlier || (!replace.get(c.id)?.length && c.valid_time));
      const candidates = ctx.sql.query<ClaimRow>(
        `SELECT DISTINCT c.* FROM graph_claims a JOIN graph_claims c
          ON c.subject_type = a.subject_type AND c.subject_id = a.subject_id AND c.predicate = a.predicate
          AND c.object_entity_id IS a.object_entity_id AND c.object_value IS a.object_value
          JOIN drive_files f ON f.id = c.file_id AND f.current_version_id = c.version_id
          WHERE a.id IN (SELECT value FROM json_each(?)) AND a.subject_type = 'entity'
            AND (a.status = 'accepted' OR c.valid_time <= a.valid_time)
            AND c.status = 'suggested' AND f.state = 'live' LIMIT 100`, [JSON.stringify(anchors.map(c => c.id))]);
      for (const c of candidates) {
        if (c.decided_by?.startsWith('reopened:')) continue;
        if (c.predicate === 'jobTitle' && replacements(ctx,c).length) continue;
        if (!await readable(c.file_id) || !(await driveCheck(ctx, DRIVE_PERM.write, fileRef(c.file_id))).allowed) continue;
        if (earlier) {
          if (removedClaim(ctx,c) || employerId(ctx,c)) continue;
          ctx.sql.exec("UPDATE graph_claims SET status='superseded', decided_by='auto:earlier', decided_at=? WHERE id=?", [now,c.id]);
          selection.set(c.id,c); // Undo restores these copies with the explicit decision.
          continue;
        }
        // A copy of a wording bound to a fact ("Same meaning") is a source of that fact too.
        const anchor = anchors.find(a => a.subject_id === c.subject_id && a.predicate === c.predicate &&
          a.object_value === c.object_value && meaningOf(ctx, a.id));
        const bound = anchor && allowsAliases(c.predicate) ? meaningOf(ctx, anchor.id) : null;
        const safe = affectsTitle(c.predicate) ? titleGuard(ctx,[c]) : undefined;
        // The undo snapshot is taken before anything is written, so undo leaves the copy unbound.
        const before = withMeaning(ctx, c);
        ctx.sql.exec("UPDATE graph_claims SET status='accepted', decided_by=?, decided_at=? WHERE id=?",
          [bound ? 'auto:same' : 'auto:matched', now, c.id]);
        if (bound) setMeaning(ctx, c.id, { ...bound, how: 'auto', actor: ctx.principal, recorded_at: now });
        if (safe && !safe(true)) {
          setMeaning(ctx, c.id, null);
          ctx.sql.exec("UPDATE graph_claims SET status='suggested', decided_by=?, decided_at=? WHERE id=?",
            [c.decided_by,c.decided_at,c.id]);
          continue;
        }
        journal(ctx, 'match', new Map([[c.id, before]]));
        receipt?.set(c.id, before);
      }
      if (!earlier) for (const anchor of anchors) await sweepSame(ctx, anchor, readable, now, (before) => receipt?.set(before.id, before));
    }
    if (decision === 'earlier' && selection.size) journal(ctx, decision, selection);
    const undone = receipt?.size ? journal(ctx, promoted.size ? PROMOTED + JSON.stringify([...promoted]) : 'decide', receipt) : kept.size ? undoId : undefined;
    const answer = undone ? { undoId: undone } : {};
    if (input.sourceFiles) {
      const rows = ctx.sql.query<ClaimRow>('SELECT * FROM graph_claims WHERE id IN (SELECT value FROM json_each(?))', [JSON.stringify(input.claimIds)]);
      return { changed, claims: await viewClaims(ctx, rows), ...answer };
    }
    return { changed, claims: (await fileClaims(ctx, input.fileId, file.current_version_id)).claims, ...answer };
  },

  'drive/graph-suggestions': async (ctx, input) => {
    // The gate on ASKING; each claim is then gated by the file it was read from.
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    const limit = input.limit ?? 50;
    const readable = readability(ctx);
    const out: ClaimRow[] = [];
    const policy = reviewPolicy(ctx, readable);
    // Bounded, like search: a reader who can see none of it does O(1) work, not a walk of the space.
    const page = 200;
    // Hidden documents take no place in the window, and a value only they give moves nothing in it.
    const hidden = await hiddenFolders(ctx);
    const away = filesOutside(hidden, 'c.file_id'), current = filesOutside(hidden, 'file_id');
    for (let offset = 0; offset < 1000 && out.length < limit; offset += page) {
      const rows = ctx.sql.query<ClaimRow>(
        `WITH current_values AS (
            SELECT subject_type, subject_id, predicate,
              MIN(COALESCE(object_entity_id, fact_value)) AS low,
              MAX(COALESCE(object_entity_id, fact_value)) AS high
            FROM graph_claim_facts WHERE status = 'accepted' AND ${retained()} AND predicate IN (SELECT value FROM json_each(?)) AND ${current.sql}
            GROUP BY subject_type, subject_id, predicate
          )
          SELECT c.* FROM graph_claims c JOIN drive_files f ON f.id = c.file_id
          LEFT JOIN current_values p ON p.subject_type = c.subject_type AND p.subject_id = c.subject_id AND p.predicate = c.predicate
          WHERE c.status = 'suggested' AND ${retained('c.')} AND c.predicate NOT IN (SELECT value FROM json_each(?))
            AND f.state = 'live' AND f.current_version_id = c.version_id AND ${away.sql}
          ORDER BY CASE
            WHEN p.low <> p.high OR p.low <> COALESCE(c.object_entity_id, c.object_value) THEN -1
            WHEN c.predicate IN ('vatID','iban','es:nif','se:orgnr','se:personnummer') THEN 0
            WHEN c.predicate IN ('email','telephone','address','url') THEN 1
            WHEN c.object_entity_id IS NOT NULL THEN 2
            WHEN c.subject_type = 'entity' THEN 3 ELSE 4 END,
            c.ingest_time DESC, c.id LIMIT ? OFFSET ?`,
        [JSON.stringify(PREDICATES.filter(p => p.cardinality === 'single').map(p => p.id)), ...current.params,
          JSON.stringify(['mentions', ...Object.keys(documentFields)]), ...away.params, page, offset],
      );
      for (const row of rows) {
        if (out.length === limit) break;
        if (await readable(row.file_id) && !await policy.skip(row)) out.push(row);
      }
      if (rows.length < page) break;
    }
    return { claims: await viewClaims(ctx, out, 'queue') };
  },

  'drive/entity-review': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    const readable = readability(ctx);
    const policy = reviewPolicy(ctx, readable);
    const away = filesOutside(await hiddenFolders(ctx), 'c.file_id');
    const skipped = JSON.stringify(['mentions', ...Object.keys(documentFields)]);
    const open = `c.status = 'suggested' AND ${retained('c.')} AND c.predicate NOT IN (SELECT value FROM json_each(?))
      AND f.state = 'live' AND f.current_version_id = c.version_id AND ${away.sql}`;
    // Rank over every waiting fact, not a first page of rows: per person and document first, then only readable documents count.
    const support = new Map<string, { id: string; documents: number; surest: number; facts: number }>();
    for (const r of ctx.sql.query<{ id: string; file_id: string; surest: number | null; facts: number }>(
      `SELECT c.subject_id AS id, c.file_id, MAX(c.confidence) AS surest, COUNT(*) AS facts FROM graph_claims c
        JOIN drive_files f ON f.id = c.file_id WHERE c.subject_type = 'entity' AND ${open} GROUP BY c.subject_id, c.file_id`,
      [skipped, ...away.params])) {
      if (!await readable(r.file_id)) continue;
      const s = support.get(r.id) ?? { id: r.id, documents: 0, surest: 0, facts: 0 };
      s.documents++; s.surest = Math.max(s.surest, r.surest ?? 0); s.facts += r.facts;
      support.set(r.id, s);
    }
    const ranked = [...support.values()].sort((a, b) =>
      b.documents - a.documents || b.surest - a.surest || b.facts - a.facts || a.id.localeCompare(b.id));
    const offset = input.offset ?? 0;
    const entities = [];
    for (const s of ranked.slice(offset, offset + (input.limit ?? 10))) {
      const rows: ClaimRow[] = [];
      for (const c of ctx.sql.query<ClaimRow>(
        `SELECT c.* FROM graph_claims c JOIN drive_files f ON f.id = c.file_id
          WHERE c.subject_type = 'entity' AND c.subject_id = ? AND ${open} ORDER BY c.predicate, c.valid_time DESC, c.id`,
        [s.id, skipped, ...away.params])) if (await readable(c.file_id) && !await policy.skip(c)) rows.push(c);
      entities.push({ id: s.id, documents: s.documents, claims: rows.length ? await viewClaims(ctx, rows, 'queue') : [] });
    }
    return { total: ranked.length, entities };
  },

  'drive/graph-entity': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    const readable = readability(ctx);
    // A merged entity answers as the one it was merged into.
    const row = canonicalEntity(ctx, input.entityId);
    const notFound = () => substratError('not_found', `entity not found: ${input.entityId}`);
    // A contact is read with the space, so its entity is there before any document names it.
    if (!row || !(isLiveContact(ctx, row.id) || await entityVisible(ctx, readable, row.id))) throw notFound();
    const id = row.id;

    // What is said about it, or points at it, from documents the caller can read.
    const away = filesOutside(await hiddenFolders(ctx), 'file_id');
    const names = entityNames(ctx, readable);
    const touching = (entityId: string, statuses: readonly string[]) => ctx.sql.query<ClaimRow>(
      `SELECT * FROM graph_claims WHERE ((subject_type = 'entity' AND subject_id = ?) OR object_entity_id = ?)
        AND ${retained()} AND predicate <> 'mentions' AND status IN (${statuses.map(() => '?').join(', ')}) AND ${away.sql} ORDER BY predicate, ingest_time DESC, id LIMIT 500`,
      [entityId, entityId, ...statuses, ...away.params],
    );
    const claims: ClaimRow[] = [];
    // Profile values and their evidence must not be truncated at the connection walk's edge limit.
    const rows = input.profile ? ctx.sql.query<ClaimRow>(
      `SELECT * FROM graph_claims WHERE ((subject_type = 'entity' AND subject_id = ?) OR object_entity_id = ?)
        AND ${retained()} AND ${states} AND NOT (predicate = 'mentions' AND status = 'suggested')
        ORDER BY predicate, ingest_time DESC, id`, [id, id],
    ) : touching(id, ['suggested', 'accepted']);
    for (const c of rows) if (await readable(c.file_id)) claims.push(c);

    // Old and new undecided mentions are document appearances. They cannot establish
    // visibility, become suggestions or contribute an accepted connection.
    const appearances: ClaimRow[] = [];
    for (const c of ctx.sql.query<ClaimRow>(
      `SELECT c.* FROM graph_claims c JOIN drive_files f ON c.file_id = f.id
        WHERE c.object_entity_id = ? AND c.predicate = 'mentions' AND f.state = 'live'
          AND (c.status = 'accepted' OR (c.status = 'suggested' AND f.current_version_id = c.version_id))
        ORDER BY c.ingest_time DESC`, [id],
    )) if (await readable(c.file_id)) appearances.push(c);

    // Connections over accepted claims only, documents counted as a hop — "issued by X, addressed to
    // Y" ties X to Y through the invoice. Walked here rather than in one recursive query because
    // every edge is gated by the file it came from, and that check is the kernel's, not SQL's.
    const maxDepth = input.depth ?? 2;
    const seenEntities = new Map<string, { depth: number; via: string[] }>([[id, { depth: 0, via: [] }]]);
    const seenDocs = new Set<string>();
    let frontier: { kind: 'entity' | 'document'; id: string; via: string[] }[] = [{ kind: 'entity', id, via: [] }];
    for (let depth = 1; depth <= maxDepth && frontier.length && seenEntities.size < 100; depth++) {
      const next: typeof frontier = [];
      for (const node of frontier) {
        const edges = node.kind === 'entity'
          ? touching(node.id, ['accepted'])
          : ctx.sql.query<ClaimRow>(`SELECT * FROM graph_claims WHERE subject_type = 'document' AND subject_id = ? AND object_entity_id IS NOT NULL AND predicate <> 'mentions' AND status = 'accepted' AND ${retained()}`, [node.id]);
        for (const e of edges) {
          if (!(await readable(e.file_id))) continue;
          const candidates: { kind: 'entity' | 'document'; id: string }[] = [];
          if (e.subject_type === 'document') candidates.push({ kind: 'document', id: e.subject_id });
          else candidates.push({ kind: 'entity', id: e.subject_id });
          if (e.object_entity_id) candidates.push({ kind: 'entity', id: e.object_entity_id });
          for (const c of candidates) {
            if (c.kind === node.kind && c.id === node.id) continue;
            const via = [...node.via, e.predicate];
            if (c.kind === 'document') {
              if (seenDocs.has(c.id)) continue;
              seenDocs.add(c.id);
              next.push({ ...c, via });
            } else if (!seenEntities.has(c.id) && seenEntities.size < 100) {
              seenEntities.set(c.id, { depth, via });
              next.push({ ...c, via });
            }
          }
        }
      }
      frontier = next;
    }
    const connections = (await Promise.all([...seenEntities.entries()]
      .filter(([eid]) => eid !== id)
      .map(async ([eid, { depth, via }]) => {
        const other = ctx.sql.query<EntityRow>('SELECT * FROM graph_entities WHERE id = ?', [eid])[0];
        return other ? { entity: await names.entityOf(other), depth, via } : null;
      })))
      .filter((c): c is NonNullable<typeof c> => !!c)
      .sort((a, b) => a.depth - b.depth || a.entity.name.localeCompare(b.entity.name));

    const policy = reviewPolicy(ctx, readable);
    const shown: ClaimRow[] = [];
    for (const c of claims) if (!await policy.skip(c)) shown.push(c);
    return { entity: await names.entityOf(row), ...(input.profile ? { removalToken: await removalToken(row, await names.nameOf(row), claims) } : {}), claims: await viewClaims(ctx, shown, input.profile ? 'profile' : undefined),
      appearances: await viewClaims(ctx, appearances, 'profile'), connections };
  },

  'drive/graph-entities': async (ctx, input) => {
    // The gate on ASKING, like suggestions; each entity is then shown only through files the caller reads.
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    const canMerge = (await driveCheck(ctx, DRIVE_PERM.write)).allowed;
    if (input.facts) return {
      entities: [], canMerge,
      ...await factPage(ctx, input.facts, input.afterFacts, input.limit ?? 20),
    };
    const readable = readability(ctx);
    const names = entityNames(ctx, readable);
    const hidden = await hiddenFolders(ctx);
    const away = filesOutside(hidden, 'file_id');
    // Cut by name, a list tells where a name it withholds stands: a cursor may hold any name, so asking
    // often enough would spell it out. When something is hidden from the caller it is cut by id instead,
    // which says nothing and never changes, and only each page is in order of the names they may read.
    const byName = !hidden.length;
    const order = byName ? 'e.name_key' : "''";
    const [type, given, at, passed] = entityCursor(input.cursor);
    // A cursor cut by name has no place in the other order: its type starts over, so nothing is left out.
    const [key, after, skipped] = byName || !given ? [given, at, passed] : ['', '', 0];
    const scan = 5000;
    const rows = ctx.sql.query<EntityRow & { file_id: string }>(
      `SELECT e.*, x.file_id FROM graph_entities e JOIN (
          SELECT subject_id AS entity_id, file_id FROM graph_claims WHERE subject_type = 'entity' AND ${visibleClaim} AND ${away.sql}
          UNION SELECT object_entity_id AS entity_id, file_id FROM graph_claims WHERE object_entity_id IS NOT NULL AND ${visibleClaim} AND ${away.sql}
        ) x ON x.entity_id = e.id
        WHERE e.merged_into IS NULL AND (e.type, ${order}, e.id) > (?, ?, ?)
        ORDER BY e.type, ${order}, e.id, x.file_id LIMIT ? OFFSET ?`, [...away.params, ...away.params, type, key, after, scan + 1, skipped * scan],
    );
    const scanCut = rows.length > scan;
    if (scanCut) {
      // Finish the entity the scan stops in: its count is whole, and the next page starts after it.
      const last = rows[scan - 1]!;
      rows.length = scan;
      for (const { file_id } of ctx.sql.query<{ file_id: string }>(
        `SELECT DISTINCT file_id FROM graph_claims WHERE ((subject_type = 'entity' AND subject_id = ?) OR object_entity_id = ?)
          AND ${visibleClaim}`, [last.id, last.id])) rows.push({ ...last, file_id });
    }
    const found = new Map<string, { row: EntityRow; files: Set<string> }>();
    for (const r of rows) {
      if (!(await readable(r.file_id))) continue;
      const seen = found.get(r.id);
      if (seen) seen.files.add(r.file_id);
      else found.set(r.id, { row: r, files: new Set([r.file_id]) });
    }
    const policy = reviewPolicy(ctx, readable);
    const selected = [];
    let limited = false;
    for (const item of found.values()) {
      if (item.row.type === 'Place' && await policy.geographic(item.row.id)) continue;
      if (selected.length >= (input.limit ?? 200)) { limited = true; break; }
      selected.push(item);
    }
    const last = limited ? selected.at(-1)?.row : [...found.values()].at(-1)?.row;
    const nextCursor = limited || scanCut
      ? JSON.stringify(last ? [last.type, byName ? last.name_key : '', last.id, 0] : [type, key, after, skipped + 1]) : undefined;
    // Count automatic appearances only after readable evidence qualifies the entity.
    const mentions = ctx.sql.query<{ entity_id: string; file_id: string }>(
      `SELECT DISTINCT c.object_entity_id AS entity_id, c.file_id FROM graph_claims c JOIN drive_files f ON c.file_id = f.id
        WHERE c.object_entity_id IN (SELECT value FROM json_each(?)) AND c.predicate = 'mentions'
          AND (c.status = 'accepted' OR (c.status = 'suggested' AND f.current_version_id = c.version_id))
          AND f.state = 'live'`, [JSON.stringify(selected.map(({ row }) => row.id))],
    );
    for (const m of mentions) if (await readable(m.file_id)) found.get(m.entity_id)!.files.add(m.file_id);
    if (!byName) {
      // In order of the names shown. Where one without a name stands would hint at it: those go last, by id.
      const keys = new Map<string, string | null>();
      for (const { row } of selected) {
        const name = await names.shownName(row);
        keys.set(row.id, name === null ? null : nameKey(row.type, name));
      }
      const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
      selected.sort(({ row: a }, { row: b }) => {
        const x = keys.get(a.id) ?? null, y = keys.get(b.id) ?? null;
        if (x === null || y === null) return Number(x === null) - Number(y === null) || compare(a.id, b.id);
        return compare(a.type, b.type) || compare(x, y) || compare(a.id, b.id);
      });
    }
    const entities = await Promise.all(selected.map(async ({ row, files }) => ({ entity: await names.entityOf(row), documents: files.size })));
    return { entities, canMerge, truncated: !!nextCursor, ...(nextCursor ? { nextCursor } : {}) };
  },

  'drive/remove-graph-entity': async (ctx, { entityId, expected, undo }) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    if (undo) {
      const row = ctx.sql.query('SELECT entity_id FROM graph_removals WHERE entity_id = ? AND removal_id = ? AND actor_id = ?',
        [entityId, expected, ctx.principal])[0];
      if (!row) throw editConflict();
      // Restoring an incoming single relation must not create two current values.
      for (const claim of ctx.sql.query<ClaimRow>(
        "SELECT * FROM graph_claims WHERE object_entity_id = ? AND status = 'accepted'", [entityId])) {
        if (replacements(ctx, { ...claim, status: 'suggested' }).length) throw editConflict();
      }
      // A hidden person must not block an employer merge and reveal their existence.
      // Always restore people and employers with their titles intact. Any conflicts
      // become visible on the profile, where the person can resolve them.
      ctx.sql.exec('DELETE FROM graph_removals WHERE entity_id = ?', [entityId]);
      restoreWithdrawn(ctx, expected);
      return {};
    }
    const readable = readability(ctx);
    const entity = canonicalEntity(ctx, entityId);
    // The card is what a person wrote down: Memory does not hide it behind the address book's back.
    if (entity?.id === entityId && isLiveContact(ctx, entityId)) throw substratError('validation_failed', `“${entity.name}” is a contact: remove the contact first`);
    if (!entity || entity.id !== entityId || !await entityVisible(ctx, readable, entityId)) throw editConflict();
    const claims: ClaimRow[] = [];
    for (const c of ctx.sql.query<ClaimRow>(
      `SELECT * FROM graph_claims WHERE ((subject_type = 'entity' AND subject_id = ?) OR object_entity_id = ?)
        AND ${retained()} AND ${states} AND NOT (predicate = 'mentions' AND status = 'suggested')
        ORDER BY predicate, ingest_time DESC, id`, [entityId, entityId])) if (await readable(c.file_id)) claims.push(c);
    if (expected !== await removalToken(entity, await entityNames(ctx, readable).nameOf(entity), claims)) throw editConflict();
    const undoId = ulid();
    const checkTitles = titleGuard(ctx,[],[entityId]);
    ctx.sql.exec('INSERT INTO graph_removals (entity_id,removal_id,actor_id) VALUES (?,?,?)', [entityId, undoId, ctx.principal]);
    checkTitles();
    return { undoId };
  },

  'drive/merge-graph-entities': async (ctx, input) => {
    // Space-wide write: a merge moves what every document says about these entities, not one file's claims.
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const readable = readability(ctx);
    const names = entityNames(ctx, readable);
    // Kept from this caller, unlike a document in the trash, whose claims are still theirs to know of.
    const open = reader(ctx);
    const told = (c: { file_id: string }) => open(fileRef(c.file_id));
    const notFound = (id: string) => substratError('not_found', `entity not found: ${id}`);
    const confirmed = async (id: string) => {
      const row = canonicalEntity(ctx, id);
      if (!row || !(isLiveContact(ctx, row.id) || await entityVisible(ctx, readable, row.id))) throw notFound(id);
      if (input.strictIds && row.id !== id)
        throw substratError('conflict', 'The entities changed. Choose and confirm the pair again.');
      return row;
    };
    const picked = await confirmed(input.entityId);
    const merging = new Map<string, EntityRow>();
    for (const raw of new Set(input.mergeIds)) {
      const row = await confirmed(raw);
      if (row.id === picked.id) continue;
      if (row.type !== picked.type) {
        throw substratError('validation_failed', `“${await names.nameOf(row)}” is a ${row.type.toLowerCase()} and “${await names.nameOf(picked)}” a ${picked.type.toLowerCase()}: only the same kind can be merged`);
      }
      merging.set(row.id, row);
    }
    if (!merging.size) throw substratError('validation_failed', 'nothing to merge: pick at least one other entity');
    // A contact's id is the one kept, whichever was picked: the address book names it so. Two
    // contacts are two cards a person wrote; making them one is the address book's to do.
    const contacts = [picked, ...merging.values()].filter((e) => isLiveContact(ctx, e.id));
    if (contacts.length > 1) {
      throw substratError('validation_failed', `${contacts.map((e) => `“${e.name}”`).join(' and ')} are both contacts: only one of them can be kept`);
    }
    const contact = contacts[0];
    if (contact && contact.id !== picked.id) {
      merging.delete(contact.id);
      merging.set(picked.id, picked);
    }
    const keep: EntityRow = contact ?? picked;
    const from = [...merging.keys()];
    const all = [keep.id, ...from];
    const marks = (ids: readonly string[]) => ids.map(() => '?').join(', ');

    // An identifier that never changes, accepted with two different values, says these are two.
    for (const p of PREDICATES) {
      if (p.cardinality !== 'single' || p.temporality !== 'immutable' || !('value' in p.range)) continue;
      const kind = p.range.value;
      const held = ctx.sql.query<{ object_value: string; file_id: string }>(
        `SELECT object_value, file_id FROM graph_claims WHERE subject_type = 'entity' AND subject_id IN (${marks(all)})
          AND predicate = ? AND status = 'accepted' AND object_value IS NOT NULL`, [...all, p.id],
      );
      if (new Set(held.map((r) => r.object_value)).size < 2) continue;
      const values = new Set<string>();
      for (const c of held) if (await told(c)) values.add(c.object_value);
      // They differ only by what the caller may not read: neither the value nor the kind is said, nor
      // who could merge them, since an owner is refused too (below, with the values).
      if (values.size < 2) throw substratError('conflict', 'These can\'t be merged into one.');
      const shown = p.sensitive ? '' : ` (${[...values].map((v) => normalizeValue(kind, v)?.display ?? v).join(', ')})`;
      throw substratError('conflict', `Not the same: they ${p.label.replace(/^has /, 'have different ')}${shown}, and that never changes. If one was misread, reject it first.`);
    }

    const now = ctx.now();
    // Every claim the merge touches, as it was before: the log that makes it traceable.
    const before = new Map<string, ClaimRow>();
    const touch = (row: ClaimRow) => { if (!before.has(row.id)) before.set(row.id, { ...row }); };

    const moving = ctx.sql.query<ClaimRow>(
      `SELECT * FROM graph_claims WHERE (subject_type = 'entity' AND subject_id IN (${marks(from)})) OR object_entity_id IN (${marks(from)})`,
      [...from, ...from],
    );
    const checkTitles = titleGuard(ctx,moving,all);
    for (const row of moving) {
      touch(row);
      const subjectId = row.subject_type === 'entity' && merging.has(row.subject_id) ? keep.id : row.subject_id;
      const objectId = row.object_entity_id && merging.has(row.object_entity_id) ? keep.id : row.object_entity_id;
      ctx.sql.exec('UPDATE graph_claims SET subject_id = ?, object_entity_id = ? WHERE id = ?', [subjectId, objectId, row.id]);
      if (row.predicate === 'worksFor' && objectId !== row.object_entity_id)
        ctx.sql.exec('UPDATE graph_job_context SET employer_entity_id=? WHERE evidence_claim_id=?', [objectId,row.id]);
    }
    // "Same meaning": wordings people confirmed move to the one kept, and readings of a wording
    // already confirmed for one of them count as that fact. Meaning rows move with their claims.
    const mergeId = ulid();
    const aliasLog = { rekeyed: rekeyAliases(ctx, keep.id, from, mergeId, now), bound: [] as NonNullable<ReturnType<typeof bindThroughAlias>>[] };
    const bindSettled = (c: ClaimRow) => {
      const bound = bindThroughAlias(ctx, c, mergeId, now);
      if (bound) aliasLog.bound.push(bound);
    };
    for (const c of ctx.sql.query<ClaimRow>(`SELECT * FROM graph_claims WHERE subject_type='entity' AND subject_id=?
      AND status='accepted' AND ${retained()} ORDER BY ingest_time, id`, [keep.id])) bindSettled(c);

    // Settle what the move made odd, by rule rather than by asking: the same statement twice,
    // an entity related to itself, a question already answered elsewhere, two current values.
    const settled = new Set<ClaimRow>();
    const settle = (row: ClaimRow, status: GraphClaim['status'], decidedBy: string) => {
      touch(row);
      ctx.sql.exec('UPDATE graph_claims SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?', [status, decidedBy, now, row.id]);
      row.status = status;
      if (status === 'superseded') settled.add(row);
    };
    const claims = ctx.sql.query<ClaimRow>(
      `SELECT * FROM graph_claims WHERE ((subject_type = 'entity' AND subject_id = ?) OR object_entity_id = ?)
        AND (status <> 'superseded' OR decided_by = 'auto:holder') AND ${retained()}
        ORDER BY ingest_time, id`, [keep.id, keep.id],
    );
    // A copy withheld only because it belonged to the other profile can now
    // corroborate the holder. Rank it as open so same-version decisions win.
    for (const c of claims) {
      if (c.decided_by === 'auto:holder' && ownership(ctx,c).holder === keep.id)
        settle(c, 'suggested', 'auto:holder');
    }
    const live = () => claims.filter((c) => c.status !== 'superseded');

    // "Ana works for Ana": two ends of one relationship turned out to be one entity.
    for (const c of live()) if (c.subject_type === 'entity' && c.subject_id === c.object_entity_id) settle(c, 'superseded', 'merge:same-entity');

    // The same statement twice from one version of one document: keep the most decided one. A
    // document's bare mention goes too when the same version ties it to the entity more strongly.
    const byVersion = new Map<string, ClaimRow[]>();
    for (const c of live()) {
      // Preserve a person's explicit question even beside accepted evidence.
      if (c.decided_by?.startsWith('reopened:')) continue;
      const key = JSON.stringify([tripleKey(c), c.file_id, c.version_id, employerId(ctx,c)]);
      byVersion.set(key, [...(byVersion.get(key) ?? []), c]);
    }
    for (const group of byVersion.values()) {
      if (group.length < 2) continue;
      // An automatic acceptance (`agreement.ts`) is no decision: it ranks as the suggestion it was, below a person's rejection.
      const rank = (c: ClaimRow) => c.decided_by === AUTO_AGREED ? RANK.suggested : RANK[c.status];
      const ranked = [...group].sort((a, b) => rank(a) - rank(b) || a.ingest_time.localeCompare(b.ingest_time) || a.id.localeCompare(b.id));
      const winner = ranked[0]!;
      for (const c of ranked.slice(1)) {
        if (c.predicate === 'worksFor' && winner.status === 'accepted') {
          ctx.sql.exec('UPDATE graph_job_context SET evidence_claim_id=?, employer_entity_id=? WHERE evidence_claim_id=?',
            [winner.id,winner.object_entity_id,c.id]);
        }
        settle(c, 'superseded', 'merge:duplicate');
      }
    }
    for (const c of live()) {
      if (c.subject_type !== 'document' || c.predicate !== 'mentions' || c.status === 'accepted') continue;
      const stronger = live().some((o) => o.id !== c.id && o.subject_type === 'document' && o.subject_id === c.subject_id
        && o.version_id === c.version_id && o.object_entity_id === keep.id && o.predicate !== 'mentions');
      if (stronger) settle(c, 'superseded', 'merge:duplicate');
    }

    // An open suggestion whose statement someone already decided, in any document: decided, as
    // recording it fresh would have done.
    // Earlier decisions move with either endpoint, but never participate in settling current facts.
    const historical = new Map<string,ClaimRow[]>();
    const book = addressBook(ctx, readable);
    for (const past of ctx.sql.query<ClaimRow>(
      `SELECT * FROM graph_claims WHERE ((subject_type = 'entity' AND subject_id = ?) OR object_entity_id = ?)
        AND status = 'superseded' AND decided_by LIKE 'earlier:%' AND ${retained()}`, [keep.id, keep.id],
    )) {
      if (employerId(ctx,past) || !await readable(past.file_id)) continue;
      const values = past.predicate === 'address' && past.object_value
        ? (await book.group(past.object_value)).spellings : [past.object_value];
      for (const object_value of values) {
        const key = tripleKey({...past, object_value});
        const list = historical.get(key) ?? [];
        list.push(past);
        historical.set(key,list);
      }
    }
    const byTriple = new Map<string, ClaimRow[]>();
    for (const c of live()) byTriple.set(tripleKey(c), [...(byTriple.get(tripleKey(c)) ?? []), c]);
    for (const group of byTriple.values()) {
      const accepted = group.some((c) => c.status === 'accepted' && c.decided_by !== AUTO_AGREED && !employerId(ctx,c));
      const rejected = !historical.has(tripleKey(group[0]!)) && group.some((c) => c.status === 'rejected' && !employerId(ctx,c));
      if (!accepted && !rejected) continue;
      for (const c of group) {
        if (c.decided_by?.startsWith('reopened:')) continue;
        if (c.status === 'suggested' && accepted && c.predicate === 'jobTitle' &&
            replacements(ctx,c).length) continue;
        if (c.status === 'suggested') settle(c, accepted ? 'accepted' : 'rejected', accepted ? 'auto:corroborates' : 'auto:rejected-before');
        if (c.status === 'accepted') bindSettled(c);
      }
    }

    // One value at a time: two accepted values of a one-value predicate keep the one true latest
    // (the document's date, then when it was read); the other becomes history, as accepting it would.
    const byPredicate = new Map<string, ClaimRow[]>();
    // A merge must not choose a job title on the person's behalf.
    checkTitles();
    for (const c of live()) {
      if (c.subject_type !== 'entity' || c.subject_id !== keep.id || c.status !== 'accepted') continue;
      if (c.predicate === 'jobTitle' || predicateById(c.predicate)?.cardinality !== 'single') continue;
      const field = c.predicate;
      byPredicate.set(field, [...(byPredicate.get(field) ?? []), c]);
    }
    for (const group of byPredicate.values()) {
      const keys = new Map<string,string>();
      for (const row of group) if (row.predicate === 'address' && row.object_value && await readable(row.file_id))
        keys.set(row.object_value, (await book.group(row.object_value)).spellings[0]!);
      const value = (c: ClaimRow) => c.object_value === null ? c.object_entity_id : keys.get(c.object_value) ?? c.object_value;
      if (new Set(group.map(value)).size < 2) continue;
      const latest = [...group].sort((a, b) => (b.valid_time ?? '').localeCompare(a.valid_time ?? '') || b.ingest_time.localeCompare(a.ingest_time) || b.id.localeCompare(a.id))[0]!;
      for (const c of group) if (value(c) !== value(latest)) settle(c, 'superseded', 'merge:older');
    }

    for (const c of live()) {
      const past = historical.get(tripleKey(c));
      if (c.status !== 'suggested' || !past || !changeable(c.predicate) || employerId(ctx,c)) continue;
      // A person can return to an earlier address. Match the same spellings as the history lookup
      // before applying either date cutoff, even when there are no competing values.
      const spellings = c.predicate === 'address' && c.object_value
        ? (await book.group(c.object_value)).spellings : [];
      const { prior, matching } = currentEvidence(ctx, c, spellings);
      if (matching.length) {
        if (!prior.length && currentVersion(ctx, c) && await readable(c.file_id) &&
            (await driveCheck(ctx, DRIVE_PERM.write, fileRef(c.file_id))).allowed && await matchState(matching, readable) === 'visible') {
          settle(c, 'accepted', 'auto:corroborates');
          bindSettled(c);
        }
        continue;
      }
      if (await inheritsHistory(c.valid_time, past, prior, readable))
        settle(c, 'superseded', 'auto:earlier');
    }

    // The merged rows point at the one kept, and so does anything that was merged into them.
    ctx.sql.exec(`UPDATE graph_entities SET merged_into = ? WHERE id IN (${marks(from)}) OR merged_into IN (${marks(from)})`, [keep.id, ...from, ...from]);
    const real = [...merging.values()].some((e) => e.status === 'accepted') || live().some((c) => c.status === 'accepted');
    if (real) ctx.sql.exec("UPDATE graph_entities SET status = 'accepted' WHERE id = ? AND status = 'suggested'", [keep.id]);

    const log = [...before.values()].map((c) => ({
      id: c.id, subjectId: c.subject_id, objectEntityId: c.object_entity_id, status: c.status, decidedBy: c.decided_by, decidedAt: c.decided_at,
    }));
    // Waiting suggestions of the one kept that a (re-keyed) wording now covers are filed as its sources.
    for (const c of live()) if (c.status === 'accepted' && c.subject_id === keep.id) await sweepSame(ctx, c, readable, now);
    const aliases = aliasLog.rekeyed.length || aliasLog.bound.length ? JSON.stringify(aliasLog) : null;
    ctx.sql.exec('INSERT INTO graph_merges (id, into_id, from_ids, claims, merged_by, merged_at, aliases) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [mergeId, keep.id, JSON.stringify(from), JSON.stringify(log), ctx.principal, now, aliases]);

    const kept = ctx.sql.query<EntityRow>('SELECT * FROM graph_entities WHERE id = ?', [keep.id])[0]!;
    // What is hidden moved too, but is not counted for one who may not know of it.
    const count = async (rows: Iterable<ClaimRow>) => {
      let n = 0;
      for (const row of rows) if (row.decided_by !== NAMED_HERE && await told(row)) n++;
      return n;
    };
    return { entity: await names.entityOf(kept), merged: merging.size, moved: await count(moving), superseded: await count(settled) };
  },
} satisfies {
  [K in GraphOp]: OperationHandler<HandlerInput<Ops[K]>, HandlerOutput<Ops[K]>>;
};
