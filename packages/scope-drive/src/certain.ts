/**
 * Confirming what is certain, so a person is asked only about the rest (`spec/certain.ts` says what is).
 *
 * Never over a person's word: a value anybody rejected, took back or undid is left for them, and a current
 * address is never replaced. What one restricted folder says never confirms anything outside it (#514).
 * Each is journalled as a match is, so whoever's document it was can undo it.
 */
import { ulid, type OperationContext } from '@substrat-run/kernel';
import { awayFrom, driveCheck, fileRef, seenFrom } from './access.js';
import { certainReadings, isContactPredicate, sameContact, CONTACT_PREDICATES, type Reading } from '../spec/certain.js';
import { DRIVE_PERM } from './manifest.js';
import type { ClaimRow } from './graph.js';

/** How many profiles beside the document's own are looked at, so what waited before is gone through too. */
const WAITING_PROFILES = 25;
/** A profile with more readings than this of its contact details is left to a person. */
const MOST_READINGS = 500;

type Row = ClaimRow & { head: string | null; state: string; content: string | null; mailed: number; edited: number; type: string };

/** Confirm what is certain about `subjects` and some that waited; the claims that were. */
export async function confirmCertain(
  ctx: OperationContext, subjects: Iterable<string>, readable: (fileId: string) => Promise<boolean>, retained: string,
  journal: (before: Map<string, ClaimRow>) => void,
): Promise<ClaimRow[]> {
  const contact = JSON.stringify(CONTACT_PREDICATES);
  const waiting = ctx.sql.query<{ id: string }>(
    `SELECT id FROM (SELECT DISTINCT subject_id AS id FROM graph_claims WHERE status = 'suggested' AND subject_type = 'entity'
      AND decided_by IS NULL AND predicate IN (SELECT value FROM json_each(?))) ORDER BY random() LIMIT ?`, [contact, WAITING_PROFILES]);
  const confirmed: ClaimRow[] = [];
  const writable = new Map<string, boolean>();
  const mayWrite = async (fileId: string) => {
    if (!writable.has(fileId)) writable.set(fileId, (await driveCheck(ctx, DRIVE_PERM.write, fileRef(fileId))).allowed);
    return writable.get(fileId)!;
  };
  for (const id of new Set([...subjects, ...waiting.map((w) => w.id)])) {
    const rows = ctx.sql.query<Row>(
      `SELECT c.*, e.type, f.current_version_id AS head, f.state, a.sha256 AS content,
          EXISTS (SELECT 1 FROM drive_mail_parts p WHERE p.file_id = c.file_id) AS mailed,
          EXISTS (SELECT 1 FROM graph_edits g WHERE g.claim_id = c.id AND (g.action <> 'match' OR g.undone_at IS NOT NULL)) AS edited
        FROM graph_claims c JOIN graph_entities e ON e.id = c.subject_id AND e.merged_into IS NULL
        JOIN drive_files f ON f.id = c.file_id
        LEFT JOIN drive_file_versions v ON v.id = c.version_id
        LEFT JOIN _substrat_attachments a ON a.id = v.blob_ref
        WHERE c.subject_type = 'entity' AND c.subject_id = ? AND c.predicate IN (SELECT value FROM json_each(?))
          AND ${retained} ORDER BY c.ingest_time, c.id LIMIT ?`, [id, contact, MOST_READINGS + 1]);
    if (rows.length > MOST_READINGS || !rows.length) continue;
    const type = rows[0]!.type;
    if (type !== 'Person' && type !== 'Organization') continue;
    const live = (r: Row) => r.state === 'live' && (r.status === 'accepted' || (r.status === 'suggested' && r.version_id === r.head));
    for (const row of rows) {
      if (row.status !== 'suggested' || row.decided_by || row.edited || !live(row) || !row.object_value) continue;
      if (!await readable(row.file_id) || !await mayWrite(row.file_id)) continue;
      const seen = seenFrom(ctx, awayFrom(ctx, row.file_id));
      const known = rows.filter((r) => r.predicate === row.predicate && r.object_value && seen(r.file_id));
      const same = known.filter((r) => sameContact(row.predicate, r.object_value!, row.object_value!));
      // A person said no to it, took it back or undid it once: theirs to decide.
      if (same.some((r) => r.status === 'rejected' || r.edited || /^(?:source|reopened|earlier):/.test(r.decided_by ?? ''))) continue;
      if (row.predicate === 'address') {
        // One address at a time. Another one, now or before, may be a move: ask.
        if (known.some((r) => !same.includes(r) && (live(r) || r.decided_by?.startsWith('earlier:')))) continue;
        // Of several ways to write it, one becomes the current value: the one there is, or the most used.
        const current = same.find((r) => r.status === 'accepted')?.object_value;
        if (row.object_value !== (current ?? mostUsed(same.filter(live)))) continue;
      }
      const readings: Reading[] = [];
      for (const r of same) if (live(r) && await readable(r.file_id)) {
        readings.push({ value: r.object_value!, quote: r.quote, confidence: r.confidence, content: r.content ?? r.file_id, mailed: !!r.mailed });
      }
      if (!certainReadings(row.predicate, type, readings)) continue;
      const { head: _h, state: _s, content: _c, mailed: _m, edited: _e, type: _t, ...before } = row;
      ctx.sql.exec("UPDATE graph_claims SET status = 'accepted', decided_by = 'auto:certain', decided_at = ? WHERE id = ?", [ctx.now(), row.id]);
      ctx.sql.exec("UPDATE graph_entities SET status = 'accepted' WHERE id = ? AND status = 'suggested'", [id]);
      journal(new Map([[row.id, before as ClaimRow]]));
      confirmed.push(before as ClaimRow);
    }
  }
  return confirmed;
}

function mostUsed(rows: readonly { object_value: string | null }[]): string {
  const uses = new Map<string, number>();
  for (const r of rows) uses.set(r.object_value!, (uses.get(r.object_value!) ?? 0) + 1);
  return [...uses].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || (a[0] < b[0] ? -1 : 1))[0]![0];
}

/**
 * Whether an open contact reading only writes another way what is current, or what another open reading
 * already asks: of those the most used one asks for them all. Drawn from what the reader can see.
 */
export async function askedAlready(ctx: OperationContext, row: ClaimRow, retained: string, readable: (fileId: string) => Promise<boolean>): Promise<boolean> {
  if (!isContactPredicate(row.predicate) || !row.object_value) return false;
  const seen: { object_value: string; status: string }[] = [];
  for (const c of ctx.sql.query<{ object_value: string; file_id: string; status: string }>(
    `SELECT c.object_value, c.file_id, c.status FROM graph_claims c JOIN drive_files f ON f.id = c.file_id AND f.state = 'live'
      WHERE c.subject_type = 'entity' AND c.subject_id = ? AND c.predicate = ? AND ${retained}
        AND (c.status = 'accepted' OR (c.status = 'suggested' AND c.version_id = f.current_version_id)) ORDER BY c.id LIMIT ?`,
    [row.subject_id, row.predicate, MOST_READINGS])) {
    if (sameContact(row.predicate, c.object_value, row.object_value) && await readable(c.file_id)) seen.push(c);
  }
  if (seen.some((c) => c.status === 'accepted')) return true;
  return seen.length > 0 && mostUsed(seen) !== row.object_value;
}
