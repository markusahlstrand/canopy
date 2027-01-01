/**
 * Accepting a Memory fact without a person, when documents agree on it (owner decision,
 * 2026-12-30; `documentation/design-relationship-intelligence.md`, "Promotion policy").
 *
 * A suggestion is accepted automatically only when ALL of this holds for one subject, predicate
 * and value. Everything here is a rule, never a model's judgement:
 *
 *  - The predicate is marked `autoAccept` in the vocabulary (a phone number or a website).
 *  - Enough different documents state it, each in its current version, with an extraction
 *    confidence of at least 0.90 and a quote that really is in the document's text: three with
 *    three different document dates (`dated`), or five whatever their dates (`many`). Versions of
 *    one file are one document (only the current version counts) and copies with the same text
 *    count once.
 *  - Nothing contradicts it: no person rejected or reopened it for this subject, and it is not
 *    held by, or suggested for, another subject (a document's claim, or another contact's card).
 *    Values like these may coexist on one subject, so another value of the same subject is no
 *    contradiction; the same value on two subjects is, since one of them is then probably wrong.
 *  - It is clear whom it is about: no open identity check (`check:name`) or identifier kept for
 *    another holder (`auto:holder`) on the subject, and no other entity of the same kind with the
 *    same name.
 *  - No person has accepted it already: then it is a person's fact and needs nothing from here.
 *
 * Only files outside every restricted folder count, block or are accepted (#514, #571): a hidden
 * file never changes what is worked out for an open one, so an automatic acceptance, its count and
 * its label are made only of what any reader of the space could be shown.
 *
 * It is OFF until someone who manages the space turns it on (`graph_agreement_settings`). Off, it
 * accepts nothing; it still withdraws an automatic acceptance whose evidence went away, since that
 * only ever returns a fact to a suggestion. Turning it on applies it to what already waits, in
 * bounded batches; every acceptance and withdrawal is logged (`graph_agreement_log`).
 */
import type { HandlerInput, HandlerOutput } from '@substrat-run/contracts';
import { assertAllowed, ulid, type OperationContext, type OperationHandler } from '@substrat-run/kernel';
import { AGREEMENT_MISSES, holderIdentifier, normalizeValue, PREDICATES, predicateById, projectCard, type AgreementPreview, type Card, type driveOperations, type ValueKind } from '../spec/model.js';
import { driveCheck, fileReader, fileRef, filesOutside, reader, type HiddenFolder } from './access.js';
import { entityNames } from './entity-names.js';
import { DRIVE_PERM } from './manifest.js';
import { sha256 } from './digest.js';
import { retained, type ClaimRow } from './graph.js';

export const AUTO_AGREED = 'auto:agreed';
export const MIN_CONFIDENCE = 0.9;
export const DATED_DOCUMENTS = 3;
export const ANY_DOCUMENTS = 5;
/** Whether these counting documents meet the limits: three with different dates, or five. */
function enough(counting: Pick<ClaimRow, 'valid_time'>[]) {
  const dates = new Set(counting.flatMap((c) => (c.valid_time ? [c.valid_time] : []))).size;
  return (counting.length >= DATED_DOCUMENTS && dates >= DATED_DOCUMENTS) || counting.length >= ANY_DOCUMENTS;
}
/** How many facts one call of turning it on accepts. The caller repeats while `more`. */
export const AGREEMENT_BATCH = 100;

const AUTO = JSON.stringify(PREDICATES.filter((p) => p.autoAccept).map((p) => p.id));
// An identifier has one holder: confirming it for one subject sets it aside for the others (`auto:holder`).
const HELD = JSON.stringify(PREDICATES.filter((p) => holderIdentifier(p.id)).map((p) => p.id));

/** Why a fact several documents give was not accepted. */
export type Miss = 'fewDocuments' | 'lowConfidence' | 'quoteNotFound' | 'rejected' | 'reopened' | 'otherSubject' | 'identityCheck' | 'sameName';
type Row = ClaimRow & { file_state: string; head: string | null; blob_ref: string | null };
export type Verdict = {
  /** How it qualifies, or null when it does not. */
  path: 'dated' | 'many' | null;
  /** One claim per document that counts. */
  counting: ClaimRow[];
  /** Documents that state it in their current version, before the confidence and quote checks. */
  supporting: number;
  dates: number;
  misses: Miss[];
  /** A person already accepted it. */
  decided: boolean;
  /** Every file the verdict was drawn from: a reader is shown or given it only if they read them all. */
  files: Set<string>;
  rows: ClaimRow[];
  /** Automatic acceptances this rule handed to a person's decision (`confirmed`), now that no person's is left. */
  handedBack: string[];
  /** Of those, the ones handed over before everything was last put back: suggestions now (`ROLE_KEPT`). */
  handedAway: string[];
  /** Readings that took a person's acceptance as theirs (`auto:corroborates`), now that none is left: suggestions again. */
  inherited: string[];
};

/**
 * The claims among these whose last step here was the rule handing them to a person's acceptance
 * (`settle`, `confirmed`). They are not a person's decision: if that acceptance goes, undone or
 * otherwise, they are automatic acceptances again.
 */
function handedOver(ctx: OperationContext, ids: string[]): Set<string> {
  if (!ids.length) return new Set();
  return new Set(ctx.sql.query<{ id: string }>(
    `SELECT value AS id FROM json_each(?) WHERE ${HANDED_OVER('value')}`, [JSON.stringify(ids)]).map((r) => r.id));
}
/**
 * SQL: the claim `id` names may be the rule's again: its last step in the log is newer than the last
 * time someone put every automatic acceptance back ("make them suggestions again"). The one test every
 * way back to `auto:agreed` passes (a hand-back, an undo's give-back, the row an undo restores), so a
 * put-back stays put back whatever is undone later; turning the rule on again accepts afresh.
 */
const ROLE_KEPT = (id: string) => `COALESCE((SELECT MAX(l.rowid) FROM graph_agreement_log l WHERE l.claim_id = ${id})
  > COALESCE((SELECT s.reverted_through FROM graph_agreement_settings s WHERE s.id = 1), 0), 0)`;
function roleKept(ctx: OperationContext, ids: string[]): Set<string> {
  if (!ids.length) return new Set();
  return new Set(ctx.sql.query<{ id: string }>(
    `SELECT value AS id FROM json_each(?) WHERE ${ROLE_KEPT('value')}`, [JSON.stringify(ids)]).map((r) => r.id));
}
/** SQL: the claim `id` names was last handed by the rule to a person's acceptance. */
const HANDED_OVER = (id: string) => `EXISTS (SELECT 1 FROM graph_agreement_log l WHERE l.claim_id = ${id} AND l.action = 'confirmed'
  AND NOT EXISTS (SELECT 1 FROM graph_agreement_log m WHERE m.claim_id = l.claim_id AND m.rowid > l.rowid))`;

export function agreementOn(ctx: OperationContext): boolean {
  return ctx.sql.query<{ enabled: number }>('SELECT enabled FROM graph_agreement_settings WHERE id = 1')[0]?.enabled === 1;
}

const restricted = (ctx: OperationContext) =>
  ctx.sql.query<HiddenFolder>('SELECT id, path FROM drive_folders WHERE restricted = 1 ORDER BY path', []);

const collapse = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Whether a quote is in a version's current text, and what makes two files copies (the hash of that
 * text). Only the hash is kept for the call: the text is read for each check and let go, so a call that
 * looks at thousands of documents never holds their text.
 */
export function textCache(ctx: OperationContext) {
  const keys = new Map<string, Promise<string>>();
  return async (blob: string | null, quote: string) => {
    if (!blob) return null;
    const body = ctx.sql.query<{ body: string }>('SELECT body FROM _substrat_search__attachment_text WHERE attachment_id = ?', [blob])[0]?.body;
    if (!body?.trim()) return null;
    const text = collapse(body);
    if (!keys.has(blob)) keys.set(blob, sha256(text));
    return { found: !!quote && text.includes(collapse(quote)), key: await keys.get(blob)! };
  };
}

/**
 * Whether another contact's card gives this exact phone or website: a person wrote it down for someone
 * else. The cards are read once per pass, the first time it is asked, and compared as whole normalised values.
 */
export function cardCache(ctx: OperationContext) {
  let known: Map<string, Set<string>> | undefined;
  return (subjectId: string, predicate: string, value: string) => {
    const kind = predicate === 'telephone' ? 'telephone' : predicate === 'url' ? 'url' : null;
    if (!kind) return false;
    if (!known) {
      known = new Map();
      for (const row of ctx.sql.query<{ id: string; card: string }>('SELECT id, card FROM drive_contacts WHERE deleted_at IS NULL'))
        for (const v of cardValues(row.card)) known.set(`${v.predicate}|${v.value}`, (known.get(`${v.predicate}|${v.value}`) ?? new Set()).add(row.id));
    }
    return [...known.get(`${kind}|${value}`) ?? []].some((id) => id !== subjectId);
  };
}

/** A card's phones and websites, as the claims hold them (normalised). */
function cardValues(json: string): { predicate: string; value: string }[] {
  let card: Card;
  try { card = JSON.parse(json) as Card; } catch { return []; }
  const shown = projectCard(card);
  return [...shown.phones.map((p) => ['telephone', p.number] as const), ...shown.urls.map((u) => ['url', u.uri] as const)]
    .flatMap(([predicate, v]) => { const value = normalizeValue(predicate, v)?.value; return value ? [{ predicate, value }] : []; });
}

/**
 * What a contact's card can change for the rule (`SettleScope`): the facts with its phones and websites,
 * whoever they are said of, and those of its entity and the namesakes of every name it has had. Read
 * before and after a change to the card, so a value or name it no longer has is looked at again too.
 */
export function contactReach(ctx: OperationContext, id: string | undefined): { entities: string[]; values: { predicate: string; value: string }[] } {
  if (!id) return { entities: [], values: [] };
  const card = ctx.sql.query<{ card: string }>('SELECT card FROM drive_contacts WHERE id = ?', [id])[0]?.card;
  // Under its name and every name it had: a rename keeps the old one as an alias merged into it (\`holdEntity\`),
  // so a namesake it no longer blocks is reached however the entity was found.
  const namesakes = ctx.sql.query<{ id: string }>(
    `SELECT e2.id FROM (SELECT ? AS id UNION SELECT id FROM graph_entities WHERE merged_into = ?) k
      CROSS JOIN graph_entities e1 ON e1.id = k.id CROSS JOIN graph_entities e2 ON e2.type = e1.type AND e2.name_key = e1.name_key`, [id, id]);
  return { entities: [id, ...namesakes.map((r) => r.id)], values: card ? cardValues(card) : [] };
}

export async function evaluate(ctx: OperationContext, subjectId: string, predicate: string, value: string,
  texts = textCache(ctx), away = restricted(ctx), cards = cardCache(ctx)): Promise<Verdict> {
  const open = filesOutside(away, 'c.file_id');
  const rows = ctx.sql.query<Row>(
    `SELECT c.*, f.state AS file_state, f.current_version_id AS head, v.blob_ref FROM graph_claims c
      JOIN drive_files f ON f.id = c.file_id LEFT JOIN drive_file_versions v ON v.id = c.version_id
      WHERE c.subject_type = 'entity' AND c.subject_id = ? AND c.predicate = ? AND c.object_value = ?
        AND ${retained('c.')} AND ${open.sql} ORDER BY c.valid_time DESC, c.ingest_time DESC, c.id`,
    [subjectId, predicate, value, ...open.params]);
  const files = new Set(rows.map((r) => r.file_id));
  const verdict: Verdict = { path: null, counting: [], supporting: 0, dates: 0, misses: [], decided: false, files, rows, handedBack: [], handedAway: [], inherited: [] };
  if (!predicateById(predicate)?.autoAccept) return verdict;
  const handed = handedOver(ctx, rows.filter((r) => r.status === 'accepted' && r.decided_by === 'auto:matched').map((r) => r.id));
  // A person's acceptance: one a person gave, never one derived from it (`auto:matched`, `auto:corroborates`,
  // …), which can outlive it, for example after that acceptance is undone.
  if (rows.some((r) => r.status === 'accepted' && !r.decided_by?.startsWith('auto:'))) return { ...verdict, decided: true };
  // No person's acceptance is left: what the rule handed over counts as its own again, unless everything
  // was put back since; that is a suggestion.
  const kept = roleKept(ctx, [...handed]);
  for (const r of rows) if (handed.has(r.id)) Object.assign(r, kept.has(r.id) ? { decided_by: AUTO_AGREED } : { status: 'suggested', decided_by: null });
  verdict.handedBack = [...handed].filter((id) => kept.has(id));
  verdict.handedAway = [...handed].filter((id) => !kept.has(id));
  // A reading read while a person's acceptance stood took it as its own (`auto:corroborates`). With no
  // person's acceptance of this value left, in any file, it is a suggestion again, for the rule to judge
  // like any other. One in a restricted folder still keeps it: that changes nothing for an open file.
  const inherited = rows.filter((r) => r.status === 'accepted' && r.decided_by === 'auto:corroborates');
  if (inherited.length && !ctx.sql.query(
    `SELECT 1 FROM graph_claims c WHERE c.subject_type = 'entity' AND c.subject_id = ? AND c.predicate = ? AND c.object_value = ?
      AND c.status = 'accepted' AND c.decided_by NOT LIKE 'auto:%' AND ${retained('c.')} LIMIT 1`, [subjectId, predicate, value]).length) {
    for (const r of inherited) Object.assign(r, { status: 'suggested', decided_by: null });
    verdict.inherited = inherited.map((r) => r.id);
  }
  const misses = new Set<Miss>();
  if (rows.some((r) => r.status === 'rejected')) misses.add('rejected');
  if (rows.some((r) => r.decided_by?.startsWith('reopened:'))) misses.add('reopened');
  // The mark survives an edit of the marked reading (removed, or changed to something else): the
  // edit's receipt still holds it until that edit is undone. Whom it is about is the claim's own
  // subject, which follows a merge; the receipt's is left as it was. Only in an open file, like any evidence.
  else if (ctx.sql.query(
    `SELECT 1 FROM graph_claims c JOIN graph_edits e ON e.file_id = c.file_id AND e.claim_id = c.id
      WHERE c.subject_type = 'entity' AND c.subject_id = ? AND c.predicate = ? AND e.undone_at IS NULL
        AND json_extract(e.before_json, '$.decided_by') LIKE 'reopened:%'
        AND json_extract(e.before_json, '$.object_value') = ? AND ${open.sql} LIMIT 1`,
    [subjectId, predicate, value, ...open.params]).length) misses.add('reopened');

  const current = rows.filter((r) => r.file_state === 'live' && r.version_id === r.head &&
    (r.status === 'suggested' || (r.status === 'accepted' && r.decided_by === AUTO_AGREED)))
    // Of copies with the same text, one already accepted this way (handed back included) counts, and
    // else the one read first: a new copy never takes the acceptance from it (with the rule off that
    // would leave neither accepted), and an undo that gives it back finds it counting again.
    .sort((a, b) => Number(b.decided_by === AUTO_AGREED) - Number(a.decided_by === AUTO_AGREED)
      || (a.ingest_time < b.ingest_time ? -1 : a.ingest_time > b.ingest_time ? 1 : 0));
  verdict.supporting = new Set(current.map((r) => r.file_id)).size;
  const counting: ClaimRow[] = [];
  const seen = new Set<string>();
  for (const r of current) {
    if (seen.has(r.file_id)) continue;
    if ((r.confidence ?? 0) < MIN_CONFIDENCE) { misses.add('lowConfidence'); continue; }
    const text = await texts(r.blob_ref, r.quote ?? '');
    if (!text?.found) { misses.add('quoteNotFound'); continue; }
    // A copy is the same document: the first of them (newest date) counts.
    seen.add(r.file_id);
    if (seen.has(text.key)) continue;
    seen.add(text.key);
    const { file_state: _s, head: _h, blob_ref: _b, ...claim } = r;
    counting.push(claim);
  }
  verdict.counting = counting;
  verdict.dates = new Set(counting.flatMap((c) => (c.valid_time ? [c.valid_time] : []))).size;

  // The same value held by, or suggested for, another subject.
  const others = ctx.sql.query<{ file_id: string }>(
    `SELECT DISTINCT c.file_id FROM graph_claims c JOIN drive_files f ON f.id = c.file_id
      WHERE c.subject_type = 'entity' AND c.predicate = ? AND c.object_value = ? AND c.subject_id <> ?
        AND f.state = 'live' AND (c.status = 'accepted' OR (c.status = 'suggested' AND f.current_version_id = c.version_id))
        AND ${retained('c.')} AND ${open.sql}`, [predicate, value, subjectId, ...open.params]);
  for (const o of others) files.add(o.file_id);
  if (others.length) misses.add('otherSubject');
  if (cards(subjectId, predicate, value)) misses.add('otherSubject');
  // Whom it is about: an open identity question, an identifier kept for another holder, or a namesake.
  const unclear = ctx.sql.query<{ file_id: string }>(
    `SELECT DISTINCT c.file_id FROM graph_claims c WHERE c.subject_type = 'entity' AND c.subject_id = ?
      AND ((c.status = 'suggested' AND c.decided_by = 'check:name') OR c.decided_by = 'auto:holder') AND ${retained('c.')} AND ${open.sql}`,
    [subjectId, ...open.params]);
  for (const u of unclear) files.add(u.file_id);
  if (unclear.length) misses.add('identityCheck');
  const entity = ctx.sql.query<{ type: string; name_key: string }>('SELECT type, name_key FROM graph_entities WHERE id = ?', [subjectId])[0];
  if (!entity || ctx.sql.query(
    // Only a namesake an open file or a contact card gives: one known only from a restricted folder changes nothing here.
    `SELECT 1 FROM graph_entities e WHERE e.type = ? AND e.name_key = ? AND e.id <> ? AND e.merged_into IS NULL
      AND NOT EXISTS (SELECT 1 FROM graph_removals r WHERE r.entity_id = e.id)
      AND (EXISTS (SELECT 1 FROM drive_contacts k WHERE k.id = e.id AND k.deleted_at IS NULL)
        OR EXISTS (SELECT 1 FROM graph_claims c WHERE ((c.subject_type = 'entity' AND c.subject_id = e.id) OR c.object_entity_id = e.id)
          AND c.status <> 'rejected' AND ${open.sql})) LIMIT 1`,
    [entity?.type ?? '', entity?.name_key ?? '', subjectId, ...open.params]).length) misses.add('sameName');

  const blocked = [...misses].some((m) => m !== 'lowConfidence' && m !== 'quoteNotFound');
  if (!blocked && counting.length >= DATED_DOCUMENTS && verdict.dates >= DATED_DOCUMENTS) verdict.path = 'dated';
  else if (!blocked && counting.length >= ANY_DOCUMENTS) verdict.path = 'many';
  else if (counting.length < DATED_DOCUMENTS || (verdict.dates < DATED_DOCUMENTS && counting.length < ANY_DOCUMENTS)) misses.add('fewDocuments');
  verdict.misses = [...misses];
  return verdict;
}

/**
 * Undoing a decision takes back what followed from it too: the automatic acceptances the settle right
 * after it withdrew (logged under its undo id) are the rule's again, when they are still waiting and
 * nothing else happened to them since. This holds with the rule off as well, since turning it off
 * keeps what it accepted. The settle after the undo then checks each one against the rule again.
 */
export function restoreWithdrawn(ctx: OperationContext, undoId: string) {
  // A claim the undo itself put back as the rule's, from its receipt, when everything was put back since.
  for (const r of ctx.sql.query<{ claim_id: string }>(
    `SELECT e.claim_id FROM graph_edits e CROSS JOIN graph_claims c ON c.id = e.claim_id
      WHERE e.group_id = ? AND c.status = 'accepted' AND c.decided_by = ? AND NOT ${ROLE_KEPT('c.id')}`, [undoId, AUTO_AGREED]))
    ctx.sql.exec("UPDATE graph_claims SET status = 'suggested', decided_by = NULL, decided_at = NULL WHERE id = ?", [r.claim_id]);
  // Each withdrawal is taken back as if it never happened: the claim is what it was before it (the rule's,
  // or handed to a person's acceptance when that step was `confirmed`), and the step leaves the log, so
  // its history, put-backs included, is as before.
  const rows = ctx.sql.query<{ claim_id: string; step: number; before: string | null }>(
    `SELECT l.claim_id, l.rowid AS step, (SELECT p.action FROM graph_agreement_log p WHERE p.claim_id = l.claim_id AND p.rowid < l.rowid
        ORDER BY p.rowid DESC LIMIT 1) AS before FROM graph_agreement_log l CROSS JOIN graph_claims c ON c.id = l.claim_id
      WHERE l.run_id = ? AND l.action = 'withdrawn' AND c.status = 'suggested' AND c.decided_by IS NULL
        AND NOT EXISTS (SELECT 1 FROM graph_agreement_log m WHERE m.claim_id = l.claim_id AND m.rowid > l.rowid)
        AND ${ROLE_KEPT('c.id')}`, [undoId]);
  const now = ctx.now();
  for (const r of rows) {
    ctx.sql.exec("UPDATE graph_claims SET status = 'accepted', decided_by = ?, decided_at = ? WHERE id = ?",
      [r.before === 'confirmed' ? 'auto:matched' : AUTO_AGREED, now, r.claim_id]);
    ctx.sql.exec('DELETE FROM graph_agreement_log WHERE rowid = ?', [r.step]);
  }
  // A reading released because the person's acceptance it took went with this decision takes it again,
  // also when the same pass then accepted it as the rule's own; nothing else happened to it since.
  for (const r of ctx.sql.query<{ claim_id: string; step: number }>(
    `SELECT l.claim_id, l.rowid AS step FROM graph_agreement_log l CROSS JOIN graph_claims c ON c.id = l.claim_id
      WHERE l.run_id = ? AND l.action = 'released'
        AND ((c.status = 'suggested' AND c.decided_by IS NULL) OR (c.status = 'accepted' AND c.decided_by = ?))
        AND NOT EXISTS (SELECT 1 FROM graph_agreement_log m WHERE m.claim_id = l.claim_id AND m.rowid > l.rowid AND (m.run_id <> l.run_id OR m.action <> 'accepted'))`,
    [undoId, AUTO_AGREED])) {
    ctx.sql.exec("UPDATE graph_claims SET status = 'accepted', decided_by = 'auto:corroborates', decided_at = ? WHERE id = ?", [now, r.claim_id]);
    ctx.sql.exec('DELETE FROM graph_agreement_log WHERE claim_id = ? AND rowid >= ?', [r.claim_id, r.step]);
  }
  // And what that pass accepted goes back to what it was: a suggestion, or handed to a person's acceptance
  // when the step before was `confirmed`; nothing else happened to it since. Else the person's acceptance
  // this undo gives back would take it as its own, though before the decision it was waiting.
  for (const r of ctx.sql.query<{ claim_id: string; step: number; before: string | null }>(
    `SELECT l.claim_id, l.rowid AS step, (SELECT p.action FROM graph_agreement_log p WHERE p.claim_id = l.claim_id AND p.rowid < l.rowid
        ORDER BY p.rowid DESC LIMIT 1) AS before FROM graph_agreement_log l CROSS JOIN graph_claims c ON c.id = l.claim_id
      WHERE l.run_id = ? AND l.action = 'accepted' AND c.status = 'accepted' AND c.decided_by = ?
        AND NOT EXISTS (SELECT 1 FROM graph_agreement_log m WHERE m.claim_id = l.claim_id AND m.rowid > l.rowid)`, [undoId, AUTO_AGREED])) {
    if (r.before === 'confirmed') ctx.sql.exec("UPDATE graph_claims SET decided_by = 'auto:matched', decided_at = ? WHERE id = ?", [now, r.claim_id]);
    else ctx.sql.exec("UPDATE graph_claims SET status = 'suggested', decided_by = NULL, decided_at = NULL WHERE id = ?", [r.claim_id]);
    ctx.sql.exec('DELETE FROM graph_agreement_log WHERE rowid = ?', [r.step]);
  }
}

function log(ctx: OperationContext, run: string, claimId: string, action: 'accepted' | 'withdrawn' | 'confirmed' | 'released') {
  ctx.sql.exec('INSERT INTO graph_agreement_log (run_id, claim_id, action, actor, at) VALUES (?, ?, ?, ?, ?)',
    [run, claimId, action, ctx.principal, ctx.now()]);
}

/**
 * Bring one fact in line with the rule: accept what counts (when on), and return to a suggestion
 * any automatic acceptance the rule no longer carries. A person's acceptance turns the automatic
 * ones into sources of that person's fact. Answers how many claims it accepted.
 */
export async function settle(ctx: OperationContext, subjectId: string, predicate: string, value: string,
  opts: { enabled: boolean; run: string; texts?: ReturnType<typeof textCache>; away?: HiddenFolder[]; cards?: ReturnType<typeof cardCache>; verdict?: Verdict }): Promise<number> {
  const verdict = opts.verdict ?? await evaluate(ctx, subjectId, predicate, value, opts.texts, opts.away, opts.cards);
  for (const id of verdict.handedBack) {
    ctx.sql.exec("UPDATE graph_claims SET decided_by = ? WHERE id = ? AND status = 'accepted' AND decided_by = 'auto:matched'", [AUTO_AGREED, id]);
    log(ctx, opts.run, id, 'accepted');
  }
  // Undoing what led here makes them sources of that person's acceptance again, as they were
  // (`restoreWithdrawn`), never the rule's own.
  for (const id of verdict.handedAway) {
    ctx.sql.exec("UPDATE graph_claims SET status = 'suggested', decided_by = NULL, decided_at = NULL WHERE id = ? AND status = 'accepted' AND decided_by = 'auto:matched'", [id]);
    log(ctx, opts.run, id, 'withdrawn');
  }
  for (const id of verdict.inherited) {
    ctx.sql.exec("UPDATE graph_claims SET status = 'suggested', decided_by = NULL, decided_at = NULL WHERE id = ? AND status = 'accepted' AND decided_by = 'auto:corroborates'", [id]);
    log(ctx, opts.run, id, 'released');
  }
  const agreed = ctx.sql.query<ClaimRow>(
    `SELECT * FROM graph_claims WHERE subject_type = 'entity' AND subject_id = ? AND predicate = ? AND object_value = ?
      AND status = 'accepted' AND decided_by = ?`, [subjectId, predicate, value, AUTO_AGREED]);
  const now = ctx.now();
  if (verdict.decided) {
    for (const a of agreed) {
      ctx.sql.exec("UPDATE graph_claims SET decided_by = 'auto:matched', decided_at = ? WHERE id = ?", [now, a.id]);
      log(ctx, opts.run, a.id, 'confirmed');
    }
    return 0;
  }
  // Off, only what it already accepted may carry the acceptance, and only if that alone still meets the
  // limits: waiting readings never keep a fact accepted on fewer than the rule allows.
  const carry = opts.enabled ? verdict.counting : verdict.counting.filter((c) => c.decided_by === AUTO_AGREED);
  const keep = new Set(verdict.path && enough(carry) ? carry.map((c) => c.id) : []);
  for (const a of agreed) {
    if (keep.has(a.id)) continue;
    ctx.sql.exec("UPDATE graph_claims SET status = 'suggested', decided_by = NULL, decided_at = NULL WHERE id = ? AND decided_by = ?", [a.id, AUTO_AGREED]);
    log(ctx, opts.run, a.id, 'withdrawn');
  }
  if (!verdict.path || !opts.enabled) return 0;
  let accepted = 0;
  for (const c of verdict.counting) {
    if (c.status !== 'suggested') continue;
    ctx.sql.exec("UPDATE graph_claims SET status = 'accepted', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'suggested'", [AUTO_AGREED, now, c.id]);
    log(ctx, opts.run, c.id, 'accepted');
    accepted++;
  }
  return accepted;
}

export type SettleScope = { files?: string[]; entities?: string[]; values?: { predicate: string; value: string }[] };

/** The phone and website values these files give now: what a new reading of them may take away. */
export function fileValues(ctx: OperationContext, files: string[]): { predicate: string; value: string }[] {
  return ctx.sql.query<{ predicate: string; value: string }>(
    `SELECT DISTINCT c.predicate, c.object_value AS value FROM json_each(?) j CROSS JOIN graph_claims c ON c.file_id = j.value
      WHERE c.object_value IS NOT NULL AND c.predicate IN (SELECT value FROM json_each(?))`, [JSON.stringify(files), AUTO]);
}

/**
 * After something that may add or take away evidence: settle every phone and website fact of the
 * subjects these files say anything about (their identity may have changed too), of these entities
 * and with these values. Off, only facts already accepted automatically are looked at, since nothing
 * is accepted. `run` names the pass in the log: the settle right after an undoable decision takes that
 * decision's undo id, so undoing it can give back what this pass withdrew (`restoreWithdrawn`).
 */
export async function settleAgreements(ctx: OperationContext, scope: SettleScope, run = ulid()) {
  const enabled = agreementOn(ctx);
  // Off, only facts the rule accepted: still automatic, or handed to a person's acceptance that may be gone.
  // The claim itself is tested: every claim of a fact is visited and facts come out once, so the automatic
  // one selects its fact, in one pass over the readings (never the fact's other readings for each).
  const agreedOnly = enabled ? '' : `AND (c.decided_by = '${AUTO_AGREED}' OR (c.decided_by = 'auto:matched' AND ${HANDED_OVER('c.id')}))`;
  // Each step starts from what it is given and goes by an index (\`CROSS JOIN\` keeps that order, and \`+\`
  // keeps a column's weak index out): never a pass over every claim or entity of the space.
  const groups = ctx.sql.query<{ subject_id: string; predicate: string; object_value: string }>(
      `WITH RECURSIVE
        -- The entities named, and what each stands for now, after the run: a caller may name one by an id merged
        -- away before (a chain is followed; UNION ends a loop). Every caller's entity ids go through here.
        given(id) AS (SELECT value FROM json_each(?)
          UNION SELECT e.merged_into FROM given g CROSS JOIN graph_entities e ON e.id = g.id WHERE e.merged_into IS NOT NULL),
        named(id) AS (
          SELECT subject_id FROM graph_claims WHERE +subject_type = 'entity' AND file_id IN (SELECT value FROM json_each(?))
          UNION SELECT object_entity_id FROM graph_claims WHERE object_entity_id IS NOT NULL AND file_id IN (SELECT value FROM json_each(?))
          UNION SELECT id FROM given
          -- Whoever else these files' identifiers are said of, in any file: whom it is about may have changed for them.
          UNION SELECT o.subject_id FROM graph_claims t CROSS JOIN graph_claims o ON o.predicate = t.predicate AND o.object_value = t.object_value
            WHERE t.file_id IN (SELECT value FROM json_each(?)) AND t.predicate IN (SELECT value FROM json_each(?)) AND +o.subject_type = 'entity'),
        -- And their namesakes: one that appears, goes or is merged away decides whether it is clear whom a fact is about.
        touched(id) AS (SELECT id FROM named UNION SELECT e2.id FROM named n CROSS JOIN graph_entities e1 ON e1.id = n.id
          CROSS JOIN graph_entities e2 ON e2.type = e1.type AND e2.name_key = e1.name_key AND e2.id <> e1.id),
        valued(predicate, object_value) AS (
          SELECT DISTINCT c.predicate, c.object_value FROM touched x CROSS JOIN graph_claims c ON c.subject_type = 'entity' AND c.subject_id = x.id
            WHERE c.object_value IS NOT NULL AND c.predicate IN (SELECT value FROM json_each(?))
          UNION SELECT json_extract(value, '$.predicate'), json_extract(value, '$.value') FROM json_each(?))
        -- Every subject a touched value is said of: a new reading for one can contradict another.
        SELECT DISTINCT c.subject_id, c.predicate, c.object_value FROM valued v CROSS JOIN graph_claims c
          ON c.predicate = v.predicate AND c.object_value = v.object_value WHERE +c.subject_type = 'entity' ${agreedOnly}`,
      [JSON.stringify(scope.entities ?? []), JSON.stringify(scope.files ?? []), JSON.stringify(scope.files ?? []),
        JSON.stringify(scope.files ?? []), HELD, AUTO, JSON.stringify(scope.values ?? [])]);
  if (!groups.length) return;
  const texts = textCache(ctx), away = restricted(ctx), cards = cardCache(ctx);
  for (const g of groups) await settle(ctx, g.subject_id, g.predicate, g.object_value, { enabled, run, texts, away, cards });
}

type Readable = (fileId: string) => Promise<boolean>;
export type Candidate = { subjectId: string; predicate: string; value: string; verdict: Verdict };

/**
 * Every waiting fact the caller may decide, judged by the rule: the preview and turning it on read
 * this one list, so the preview counts exactly what turning on accepts. A fact is in it only if the
 * caller reads every file its verdict was drawn from and may change every file that counts.
 */
export async function candidates(ctx: OperationContext, readable: Readable, writable: Readable): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for await (const c of eachCandidate(ctx, readable, writable)) out.push(c);
  return out;
}

/** The same list one at a time, so a batch judges no more facts than it takes. */
async function* eachCandidate(ctx: OperationContext, readable: Readable, writable: Readable): AsyncGenerator<Candidate> {
  const texts = textCache(ctx), away = restricted(ctx), cards = cardCache(ctx);
  // Only facts still waiting somewhere that two or more documents give in their current version: one
  // document alone never qualifies nor counts as a near miss (`supporting < 2`), so it is not read.
  const groups = ctx.sql.query<{ subject_id: string; predicate: string; object_value: string }>(
    // From the phone and website readings by their index, never every claim or file of the space.
    `SELECT c.subject_id, c.predicate, c.object_value FROM json_each(?) p CROSS JOIN graph_claims c ON c.predicate = p.value
      CROSS JOIN drive_files f ON f.id = c.file_id AND f.current_version_id = c.version_id AND f.state = 'live'
      WHERE +c.subject_type = 'entity' AND c.object_value IS NOT NULL AND ${retained('c.')}
        AND (+c.status = 'suggested' OR (+c.status = 'accepted' AND c.decided_by IN (?, 'auto:matched', 'auto:corroborates')))
      GROUP BY c.subject_id, c.predicate, c.object_value
      -- Or a reading that took a person's acceptance as its own, in case that acceptance is gone (\`inherited\`).
      HAVING (COUNT(DISTINCT c.file_id) >= 2 AND SUM(c.status = 'suggested') > 0) OR SUM(c.decided_by = 'auto:corroborates') > 0
      ORDER BY c.subject_id, c.predicate, c.object_value`, [AUTO, AUTO_AGREED]);
  next: for (const g of groups) {
    const verdict = await evaluate(ctx, g.subject_id, g.predicate, g.object_value, texts, away, cards);
    if (verdict.decided || (verdict.supporting < 2 && !verdict.inherited.length)) continue;
    // Already accepted from what counts; a further reading that does not count leaves nothing to do.
    if (verdict.path && !verdict.counting.some((c) => c.status === 'suggested')) continue;
    for (const f of verdict.files) if (!await readable(f)) continue next;
    if (verdict.path) for (const c of verdict.counting) if (!await writable(c.file_id)) continue next;
    yield { subjectId: g.subject_id, predicate: g.predicate, value: g.object_value, verdict };
  }
}

/** Accept up to `limit` waiting facts the caller may decide. `more`: call again for the rest. */
export async function applyWaiting(ctx: OperationContext, readable: Readable, writable: Readable, limit = AGREEMENT_BATCH) {
  const run = ulid();
  let applied = 0;
  for await (const c of eachCandidate(ctx, readable, writable)) {
    if (applied === limit) return { applied, more: true };
    // What no longer has the person's acceptance it took is a suggestion again, whether or not it qualifies.
    if (!c.verdict.path) { if (c.verdict.inherited.length) await settle(ctx, c.subjectId, c.predicate, c.value, { enabled: true, run, verdict: c.verdict }); continue; }
    if (await settle(ctx, c.subjectId, c.predicate, c.value, { enabled: true, run, verdict: c.verdict })) applied++;
  }
  return { applied, more: false };
}

/** Put automatic acceptances back as suggestions, up to `limit` facts per call. Answers how many facts. */
export function revertAll(ctx: OperationContext, limit = AGREEMENT_BATCH) {
  const run = ulid();
  const facts = ctx.sql.query<{ subject_id: string; predicate: string; object_value: string }>(
    // By the index of automatic acceptances (\`graph_claims_agreed\`, whose condition is written out to match).
    `SELECT DISTINCT subject_id, predicate, object_value FROM graph_claims WHERE +status = 'accepted' AND decided_by = '${AUTO_AGREED}'
      ORDER BY subject_id, predicate, object_value LIMIT ?`, [limit + 1]);
  for (const f of facts.slice(0, limit)) {
    for (const r of ctx.sql.query<{ id: string }>(`SELECT id FROM graph_claims WHERE subject_id = ? AND predicate = ? AND object_value = ?
      AND status = 'accepted' AND decided_by = ?`, [f.subject_id, f.predicate, f.object_value, AUTO_AGREED])) {
      ctx.sql.exec("UPDATE graph_claims SET status = 'suggested', decided_by = NULL, decided_at = NULL WHERE id = ?", [r.id]);
      log(ctx, run, r.id, 'withdrawn');
    }
  }
  // Every batch, a first one or one that goes on: no undo or hand-back makes what came before automatic again.
  ctx.sql.exec('UPDATE graph_agreement_settings SET reverted_through = (SELECT COALESCE(MAX(rowid), 0) FROM graph_agreement_log) WHERE id = 1');
  return { withdrawn: Math.min(facts.length, limit), more: facts.length > limit };
}

/**
 * How an automatically accepted claim is shown to this reader: from how many documents THEY can
 * open, whether three different document dates carry it (else it may be old), and the newest date
 * among those they can open.
 */
export async function agreementOf(ctx: OperationContext, row: Pick<ClaimRow, 'subject_id' | 'predicate' | 'object_value'>, readable: Readable) {
  const rows = ctx.sql.query<{ file_id: string; valid_time: string | null }>(
    `SELECT c.file_id, c.valid_time FROM graph_claims c JOIN drive_files f ON f.id = c.file_id
      WHERE c.subject_type = 'entity' AND c.subject_id = ? AND c.predicate = ? AND c.object_value = ?
        AND c.status = 'accepted' AND c.decided_by = ? AND f.state = 'live' AND f.current_version_id = c.version_id`,
    [row.subject_id, row.predicate, row.object_value, AUTO_AGREED]);
  const files = new Set<string>(), dates = new Set<string>();
  let newest: string | null = null;
  // Of what this reader can open only: a date from a document they cannot open is not theirs to see.
  for (const r of rows) {
    if (files.has(r.file_id) || !await readable(r.file_id)) continue;
    files.add(r.file_id);
    if (r.valid_time) dates.add(r.valid_time);
    if (r.valid_time && (!newest || r.valid_time > newest)) newest = r.valid_time;
  }
  const dated = dates.size >= DATED_DOCUMENTS;
  return { documents: files.size, dated, newestDate: newest };
}

export const display = (predicate: string, value: string) => {
  const kind = predicateById(predicate)?.range;
  return kind && 'value' in kind ? normalizeValue(kind.value as ValueKind, value)?.display ?? value : value;
};

const EXAMPLES = 4;

/** Whether the caller may read a file, a trashed one included: a document in the trash is still theirs. */
function permitted(ctx: OperationContext): Readable {
  const open = reader(ctx);
  return (fileId) => open(fileRef(fileId));
}

function writer(ctx: OperationContext): Readable {
  const known = new Map<string, Promise<boolean>>();
  return (fileId) => {
    if (!known.has(fileId)) known.set(fileId, driveCheck(ctx, DRIVE_PERM.write, fileRef(fileId)).then((d) => d.allowed));
    return known.get(fileId)!;
  };
}

type Ops = typeof driveOperations;
type AgreementOp = 'drive/agreement-preview' | 'drive/set-agreement';

export const agreementHandlers = {
  'drive/agreement-preview': async (ctx) => {
    // Who may decide suggestions; each fact then only if the caller reads every file it rests on.
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const readable = fileReader(ctx);
    const list = await candidates(ctx, permitted(ctx), writer(ctx));
    const names = entityNames(ctx, readable);
    const example = async (c: Candidate): Promise<AgreementPreview['examples'][number]> => {
      const entity = ctx.sql.query<{ id: string; type: 'Person' | 'Organization' | 'Place'; name: string; name_key: string; status: 'suggested' | 'accepted' }>(
        'SELECT id, type, name, name_key, status FROM graph_entities WHERE id = ?', [c.subjectId])[0]!;
      const counted = new Set(c.verdict.counting.map((x) => x.id));
      const documents: AgreementPreview['examples'][number]['documents'] = [];
      const seen = new Set<string>();
      for (const r of c.verdict.rows) {
        if (seen.has(r.file_id) || (r.status !== 'suggested' && r.decided_by !== AUTO_AGREED)) continue;
        const file = ctx.sql.query<{ name: string; current_version_id: string; state: string }>(
          'SELECT name, current_version_id, state FROM drive_files WHERE id = ?', [r.file_id])[0];
        if (!file || file.state !== 'live' || file.current_version_id !== r.version_id) continue;
        seen.add(r.file_id);
        documents.push({ fileId: r.file_id, name: file.name, date: r.valid_time, counts: counted.has(r.id) });
      }
      return { subject: await names.nameOf(entity), subjectId: c.subjectId, predicate: c.predicate, value: display(c.predicate, c.value),
        path: c.verdict.path, documents, misses: c.verdict.misses.filter((m) => !c.verdict.path || m === 'lowConfidence' || m === 'quoteNotFound') };
    };
    const accept = list.filter((c) => c.verdict.path);
    const misses = list.filter((c) => !c.verdict.path);
    const byPredicate = new Map<string, { dated: number; many: number }>();
    for (const c of accept) {
      const n = byPredicate.get(c.predicate) ?? { dated: 0, many: 0 };
      n[c.verdict.path!]++;
      byPredicate.set(c.predicate, n);
    }
    const reasons = new Map<string, number>();
    for (const c of misses) for (const m of c.verdict.misses) reasons.set(m, (reasons.get(m) ?? 0) + 1);
    // One per fact, of those the reader can open a source of.
    let acceptedNow = 0;
    const agreed = new Map<string, string[]>();
    for (const r of ctx.sql.query<{ subject_id: string; predicate: string; object_value: string; file_id: string }>(
      // From the index of automatic acceptances, never every live file.
      `SELECT c.subject_id, c.predicate, c.object_value, c.file_id FROM graph_claims c CROSS JOIN drive_files f ON f.id = c.file_id
        WHERE +c.status = 'accepted' AND c.decided_by = '${AUTO_AGREED}' AND +f.state = 'live'`)) {
      const key = JSON.stringify([r.subject_id, r.predicate, r.object_value]);
      agreed.set(key, [...(agreed.get(key) ?? []), r.file_id]);
    }
    for (const files of agreed.values()) {
      for (const f of files) if (await readable(f)) { acceptedNow++; break; }
    }
    const pick = (path: 'dated' | 'many') => accept.filter((c) => c.verdict.path === path).slice(0, EXAMPLES);
    return {
      enabled: agreementOn(ctx),
      canChange: (await driveCheck(ctx, DRIVE_PERM.manage)).allowed,
      wouldAccept: {
        total: accept.length,
        dated: accept.filter((c) => c.verdict.path === 'dated').length,
        many: accept.filter((c) => c.verdict.path === 'many').length,
        byPredicate: [...byPredicate].map(([predicate, n]) => ({ predicate, ...n })),
      },
      nearMisses: { total: misses.length, byReason: AGREEMENT_MISSES.flatMap((reason) => reasons.get(reason) ? [{ reason, count: reasons.get(reason)! }] : []) },
      acceptedNow,
      examples: await Promise.all([...pick('dated'), ...pick('many')].map(example)),
      nearMissExamples: await Promise.all(misses.slice(0, EXAMPLES * 2).map(example)),
    };
  },

  'drive/set-agreement': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage));
    // A later batch of a run never changes the setting: it stops when someone changed it meanwhile.
    if (input.continue && agreementOn(ctx) !== input.enabled) return { enabled: !input.enabled, applied: 0, withdrawn: 0, more: false, stopped: true };
    if (!input.continue) ctx.sql.exec(`INSERT INTO graph_agreement_settings (id, enabled, updated_at, updated_by) VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    [input.enabled ? 1 : 0, ctx.now(), ctx.principal]);
    if (input.enabled) {
      const { applied, more } = await applyWaiting(ctx, permitted(ctx), writer(ctx));
      return { enabled: true, applied, withdrawn: 0, more };
    }
    if (input.revert) {
      const { withdrawn, more } = revertAll(ctx);
      return { enabled: false, applied: 0, withdrawn, more };
    }
    return { enabled: false, applied: 0, withdrawn: 0, more: false };
  },
} satisfies {
  [K in AgreementOp]: OperationHandler<HandlerInput<Ops[K]>, HandlerOutput<Ops[K]>>;
};
