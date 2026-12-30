/**
 * Finding someone or something in Memory by name (`spec/memory-search.ts` for the answer's shape).
 *
 * The rules of `graph.ts` hold: an entity and each fact are shown only through a live file the
 * caller can read, and a removed entity stays hidden. Two more are this file's own:
 *
 *  - **Nothing hidden is hinted at.** Whether there is more, and where the next page starts, is
 *    worked out from what the caller may see. So the walk does not stop at a fixed number of
 *    hidden names and say so: it goes on until the page is full or the names that match run out.
 *  - **A merged name counts only for those who can read it.** The entity kept is visible through
 *    all the documents of the ones merged into it, so a name one of them brought along could
 *    otherwise be confirmed by someone who cannot open the document it came from.
 */
import { AUTO_AGREED, DATED_DOCUMENTS } from './agreement.js';
import { substratError, type HandlerInput, type HandlerOutput } from '@substrat-run/contracts';
import { assertAllowed, type OperationContext, type OperationHandler } from '@substrat-run/kernel';
import { addressBook } from './address-book.js';
import { aliasFiles, canonicalEntity, employerId, entityVisible, readability, retained, reviewPolicy, visibleClaim, type ClaimRow, type EntityRow } from './graph.js';
import { driveCheck, hiddenFolders } from './access.js';
import { entityNames } from './entity-names.js';
import { DRIVE_PERM } from './manifest.js';
import {
  AGREED_STATUS, allowsAliases, FACT_STATUS, foldLetters, meaningKey, LETTERS, MEMORY_SEARCH_LIMIT, nameKey, normalizeValue, personalNumber, PREDICATES, WITHHELD,
  type driveOperations, type MemoryMatch, type ValueKind,
} from '../spec/model.js';

type Op = (typeof driveOperations)['drive/find-in-memory'];
type Standing = keyof typeof FACT_STATUS;
type Spelled = { accepted: (typeof FACT_STATUS)['accepted'] | (typeof AGREED_STATUS)[keyof typeof AGREED_STATUS];
  suggested: (typeof FACT_STATUS)['suggested']; earlier: (typeof FACT_STATUS)['earlier'] };
type Readable = (fileId: string) => Promise<boolean>;

// `name_key` keeps the letters Unicode does not take apart (`LETTERS`), so the search folds them on both sides.
const fold = foldLetters;
const FOLDED_KEY = LETTERS.reduce((sql, [from, to]) => `replace(${sql}, '${from}', '${to}')`, 'name_key');

/** How well a name answers the words asked for, 0 (the whole name) to 4 (inside its words). */
function rankOf(key: string, words: string[]) {
  const asked = words.join(' ');
  if (key === asked) return 0;
  if (key.startsWith(asked + ' ')) return 1;
  const own = key.split(' ');
  if (words.every((w) => own.includes(w))) return 2;
  return words.every((w) => own.some((o) => o.startsWith(w))) ? 3 : 4;
}

/** Whether a document the caller can read gave the entity this name, before or since it was merged. */
async function aliasReadable(ctx: OperationContext, readable: Readable, alias: EntityRow, into: string) {
  // The merge log has every claim as it was: those that were about the alias are where its name was read.
  const logged = ctx.sql.query<{ file_id: string }>(
    `SELECT DISTINCT c.file_id FROM graph_merges m, json_each(m.claims) j
      JOIN graph_claims c ON c.id = json_extract(j.value, '$.id')
      WHERE EXISTS (SELECT 1 FROM json_each(m.from_ids) f WHERE f.value = ?)
        AND (json_extract(j.value, '$.subjectId') = ? OR json_extract(j.value, '$.objectEntityId') = ?)
        AND c.status <> 'rejected' AND ${retained('c.')}
        AND (json_extract(j.value, '$.status') = 'accepted'
          OR (json_extract(j.value, '$.status') = 'suggested' AND c.predicate <> 'mentions')
          OR (json_extract(j.value, '$.status') = 'superseded'
            AND (json_extract(j.value, '$.decidedBy') LIKE 'earlier:%' OR json_extract(j.value, '$.decidedBy') IN ('auto:earlier', 'auto:holder'))))`,
    [alias.id, alias.id, alias.id],
  );
  for (const { file_id } of logged) if (await readable(file_id)) return true;
  // A document read again after the merge has new claims, about the entity kept, quoting the name.
  const quoted = ctx.sql.query<{ file_id: string; quote: string }>(
    `SELECT file_id, quote FROM graph_claims WHERE ((subject_type = 'entity' AND subject_id = ?) OR object_entity_id = ?)
      AND quote IS NOT NULL AND ${visibleClaim}`, [into, into],
  );
  for (const { file_id, quote } of quoted) {
    if (` ${nameKey('Person', quote)} `.includes(` ${alias.name_key} `) && await readable(file_id)) return true;
  }
  return false;
}

/**
 * What a claim is to someone asking now, or undefined when it is no answer at all. History is a
 * value a person or a merge replaced, or kept as one that was true. A claim superseded because it
 * was a duplicate, misread or taken out of its document never was.
 */
function standingOf(c: ClaimRow): Standing | undefined {
  if (c.status === 'accepted' || c.status === 'suggested') return c.status;
  if (c.status !== 'superseded' || !c.decided_by) return undefined;
  const by = c.decided_by;
  // A bare principal is the person who accepted the value that took its place.
  return !by.includes(':') || by.startsWith('earlier:') || by === 'auto:earlier' || by === 'merge:older' ? 'earlier' : undefined;
}

const MOST: Record<Standing, number> = { accepted: 20, suggested: 10, earlier: 10 };
const MOST_SOURCES = 3;
const MOST_WORDINGS = 5;
const ORDER = new Map(PREDICATES.map((p, i) => [p.id, i]));

type Sourced = { fileId: string; name: string; documentDate: string | null; recordedAt: string };
/** The reading whose wording a fact shows first: dated before undated, then newest date, recording and id (as `shownValue`). */
const newerReading = (a: ClaimRow, b: ClaimRow) =>
  (b.valid_time ?? '').localeCompare(a.valid_time ?? '') || b.ingest_time.localeCompare(a.ingest_time) || b.id.localeCompare(a.id);

const newestFirst = (a: Sourced, b: Sourced) =>
  (b.documentDate ?? '').localeCompare(a.documentDate ?? '') || b.recordedAt.localeCompare(a.recordedAt) || a.fileId.localeCompare(b.fileId);

/** What is said about one entity in the documents the caller can read, by how far it can be relied on. */
async function factsOf(ctx: OperationContext, entity: EntityRow, at: {
  readable: Readable; book: ReturnType<typeof addressBook>; policy: ReturnType<typeof reviewPolicy>;
  names: ReturnType<typeof entityNames>;
}) {
  // `direct`: when the shown value came from a reading given directly, not one bound to the fact.
  type Fact = { predicate: string; value?: string; withheld?: string; entityId?: string; employer?: string; sources: Sourced[]; direct?: ClaimRow;
    alsoWrittenAs?: string[]; wordings?: { key: string; employer: string | null };
    /** Every accepted reading of it was accepted because documents agree, none by a person (`agreement.ts`). */
    automatic?: boolean; dates?: Set<string> };
  const facts = { accepted: new Map<string, Fact>(), suggested: new Map<string, Fact>(), earlier: new Map<string, Fact>() };
  const nameOf = async (id: string) => {
    const row = ctx.sql.query<EntityRow>('SELECT * FROM graph_entities WHERE id = ?', [id])[0];
    return row && at.names.nameOf(row);
  };
  const rows = ctx.sql.query<ClaimRow & { file_name: string; meaning_key: string | null }>(
    `SELECT c.*, f.name AS file_name FROM graph_claim_facts c JOIN drive_files f ON f.id = c.file_id
      WHERE c.subject_type = 'entity' AND c.subject_id = ? AND c.status <> 'rejected' AND f.state = 'live' AND ${retained('c.')}`, [entity.id],
  );
  for (const c of rows) {
    const standing = standingOf(c);
    if (!standing || !(await at.readable(c.file_id)) || await at.policy.skip(c)) continue;
    const employer = employerId(ctx, c);
    let key: string, shown: Omit<Fact, 'predicate' | 'sources'>;
    if (c.object_entity_id) {
      const name = await nameOf(c.object_entity_id);
      if (!name) continue;
      key = c.object_entity_id;
      shown = { value: name, entityId: c.object_entity_id };
    } else {
      key = c.object_value!;
      if (personalNumber(entity.type, c.predicate, c.object_value)) shown = { withheld: WITHHELD };
      else if (c.predicate === 'address' && await at.book.supported(key)) {
        const spelled = await at.book.group(key);
        key = spelled.spellings[0]!;
        shown = { value: spelled.preferred };
      } else shown = { value: normalizeValue(c.object_kind as ValueKind, key)?.display ?? key };
      // The value the reading counts as: its bound fact, its wording as "Same meaning" compares it, or as written.
      if (c.meaning_key) key = c.meaning_key;
      else if (allowsAliases(c.predicate)) key = meaningKey(key);
      else if (c.object_kind === 'text') key = key.normalize('NFC').toLowerCase();
    }
    const id = JSON.stringify([c.predicate, key, employer]);
    const source: Sourced = { fileId: c.file_id, name: c.file_name, documentDate: c.valid_time, recordedAt: c.ingest_time };
    const fact = facts[standing].get(id);
    const automatic = standing === 'accepted' && c.decided_by === AUTO_AGREED;
    // A fact shows the wording of its newest direct reading the reader can open. Until there is one it
    // shows a bound reading's own wording: the stored fact text may come from a document this reader cannot open.
    const direct = c.meaning_key ? undefined : c;
    if (fact) {
      fact.sources.push(source);
      if (standing === 'accepted') fact.automatic = fact.automatic && automatic;
      if (automatic && c.valid_time) fact.dates?.add(c.valid_time);
      if (direct && (!fact.direct || newerReading(direct, fact.direct) < 0)) Object.assign(fact, shown, { direct });
    } else {
      const company = employer && await nameOf(employer);
      facts[standing].set(id, { predicate: c.predicate, ...shown, ...(company ? { employer: company } : {}), sources: [source], ...(direct ? { direct } : {}),
        ...(allowsAliases(c.predicate) && !c.object_entity_id ? { wordings: { key, employer: employer ?? null } } : {}),
        ...(standing === 'accepted' ? { automatic, dates: new Set(automatic && c.valid_time ? [c.valid_time] : []) } : {}) });
    }
  }
  // A value that holds now is not also history, or an open question.
  for (const id of facts.accepted.keys()) { facts.suggested.delete(id); facts.earlier.delete(id); }

  // Other wordings a person said mean this same value ("Same meaning"), only from documents the
  // caller can read: an earlier value keeps its own, so it is never told as a separate past value.
  for (const fact of [...facts.accepted.values(), ...facts.earlier.values()]) {
    if (!fact.wordings) continue;
    const shown: string[] = [];
    for (const alias of ctx.sql.query<{ id: string; alias_text: string; source_claim_id: string }>(
      `SELECT id, alias_text, source_claim_id FROM graph_fact_aliases WHERE subject_type = 'entity' AND subject_id = ? AND predicate = ?
        AND COALESCE(employer_entity_id, '') = ? AND fact_key = ? AND revoked_at IS NULL ORDER BY created_at, id`,
      [entity.id, fact.predicate, fact.wordings.employer ?? '', fact.wordings.key])) {
      if (shown.length === MOST_WORDINGS) break;
      if (alias.alias_text === fact.value || shown.includes(alias.alias_text)) continue;
      if ((await aliasFiles(ctx, at.readable, alias)).size) shown.push(alias.alias_text);
    }
    if (shown.length) fact.alsoWrittenAs = shown;
  }

  let more = false;
  const list = <S extends Standing>(standing: S) => {
    const all = [...facts[standing].values()].map((fact) => {
      const byFile = new Map<string, Sourced>();
      for (const s of fact.sources.sort(newestFirst)) if (!byFile.has(s.fileId)) byFile.set(s.fileId, s);
      const { sources: _all, direct: _direct, wordings: _wordings, automatic, dates, ...rest } = fact;
      // Never told as a person's confirmation; undated when the documents the reader opens give fewer than three dates.
      const status = (automatic ? AGREED_STATUS[(dates?.size ?? 0) >= DATED_DOCUMENTS ? 'dated' : 'undated'] : FACT_STATUS[standing]) as Spelled[S];
      return { status, ...rest, sources: [...byFile.values()].slice(0, MOST_SOURCES), documents: byFile.size };
    }).sort((a, b) => (ORDER.get(a.predicate) ?? 0) - (ORDER.get(b.predicate) ?? 0) || newestFirst(a.sources[0]!, b.sources[0]!));
    if (all.length > MOST[standing]) more = true;
    return all.slice(0, MOST[standing]);
  };
  const found = { accepted: list('accepted'), suggested: list('suggested'), earlier: list('earlier') };
  return { ...found, ...(more ? { moreFacts: true as const } : {}) };
}

export const memorySearchHandlers = {
  'drive/find-in-memory': async (ctx, input) => {
    // The gate on ASKING, as for the rest of Memory: a reader of one folder is refused.
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    const words = (type: 'Person' | 'Organization') => fold(nameKey(type, input.query)).split(' ').filter(Boolean);
    const asked = words('Person'), company = words('Organization');
    if (!asked.length) throw substratError('validation_failed', 'Give a name, or part of one.');

    const hidden = (await hiddenFolders(ctx)).length > 0;
    // Every name with all the words in it, merged ones included. An organisation's legal form is
    // not part of its stored name, so it is taken off the question too.
    const hits = ctx.sql.query<EntityRow & { folded: string }>(
      `SELECT * FROM (SELECT *, ${FOLDED_KEY} AS folded FROM graph_entities WHERE type = COALESCE(?, type)) e
        WHERE NOT EXISTS (SELECT 1 FROM json_each(CASE e.type WHEN 'Organization' THEN ? ELSE ? END) w WHERE instr(e.folded, w.value) = 0)`,
      [input.type ?? null, JSON.stringify(company), JSON.stringify(asked)],
    ).flatMap((row) => {
      const entity = row.merged_into ? canonicalEntity(ctx, row.id) : row;
      return entity ? [{ row, entity, rank: rankOf(row.folded, row.type === 'Organization' ? company : asked) }] : [];
    }).sort((a, b) => a.rank - b.rank || Number(a.row.id !== a.entity.id) - Number(b.row.id !== b.entity.id)
      // The stored name and status may be what a hidden file gave (#514): where they could be, the
      // order says nothing of them, so a hit with a chosen name tells nothing about where another stands.
      || (hidden ? 0 : Number(a.entity.status !== 'accepted') - Number(b.entity.status !== 'accepted')
        || a.entity.name.localeCompare(b.entity.name)) || a.entity.id.localeCompare(b.entity.id) || a.row.id.localeCompare(b.row.id));

    const readable = readability(ctx);
    const policy = reviewPolicy(ctx, readable);
    const book = addressBook(ctx, readable);
    const names = entityNames(ctx, readable);
    const shown = new Map<string, boolean>();
    const visible = async (entity: EntityRow) => {
      let ok = shown.get(entity.id);
      if (ok === undefined) {
        // A town named in an address is not a place Memory lists either.
        ok = await entityVisible(ctx, readable, entity.id) && !(entity.type === 'Place' && await policy.geographic(entity.id));
        shown.set(entity.id, ok);
      }
      return ok;
    };

    const limit = input.limit ?? MEMORY_SEARCH_LIMIT;
    const listed = new Set<string>();
    const page: typeof hits = [];
    let started = !input.cursor, truncated = false;
    for (const hit of hits) {
      const { row, entity } = hit;
      if (listed.has(entity.id) || !(await visible(entity))) continue;
      if (row.id !== entity.id && !(await aliasReadable(ctx, readable, row, entity.id))) continue;
      // Nor by a name only a document they cannot open gives it.
      if (await names.readableName(row, entity.id) === null) continue;
      listed.add(entity.id);
      if (!started) { started = entity.id === input.cursor; continue; }
      if (page.length === limit) { truncated = true; break; }
      page.push(hit);
    }
    if (!started) throw substratError('validation_failed', 'This cursor no longer fits the search. Search again without it.');

    const matches: (MemoryMatch & { rank: number })[] = [];
    for (const { row, entity, rank } of page) matches.push({
      id: entity.id, type: entity.type, name: await names.nameOf(entity),
      ...(row.id === entity.id ? {} : { foundAs: (await names.readableName(row, entity.id))! }), rank,
      ...await factsOf(ctx, entity, { readable, book, policy, names }),
    });
    return { matches, truncated, ...(truncated ? { nextCursor: page.at(-1)!.entity.id } : {}) };
  },
} satisfies { 'drive/find-in-memory': OperationHandler<HandlerInput<Op>, HandlerOutput<Op>> };
