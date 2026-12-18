import type { OperationContext } from '@substrat-run/kernel';
import { holderIdentifier, type GraphClaim, type GraphEntity } from '../spec/model.js';
import { DRIVE_PERM } from './manifest.js';

type Evidence = { subject_id: string; predicate: string; object_value: string | null };
type Proof = { id: string; subject_id: string; file_id: string; decided_by: string | null };
type Readable = (id: string) => Promise<boolean>;

// Inputs are normalized name keys. Initials, additional middle names, reordered
// names and a possible surname change do not establish two different people.
export function distinctPeople(a: string, b: string) {
  const x = a.split(' '),
    y = b.split(' ');
  return (
    [x, y].every((parts) => parts.filter((p) => p.length > 1).length >= 2 && parts[0]!.length > 1) &&
    !y.includes(x[0]!) &&
    !x.includes(y[0]!)
  );
}

const human = (row: Proof) => !!row.decided_by && !/^(auto|merge):/.test(row.decided_by);
const active = `FROM graph_claims c JOIN drive_files f ON c.file_id=f.id
  WHERE c.subject_type='entity' AND c.predicate=? AND c.object_value=? AND f.state='live'
  AND NOT EXISTS (SELECT 1 FROM graph_removals r WHERE r.entity_id=c.subject_id)`;

// Keep the authority decision separate from the caller's right to see its source.
export function ownership(ctx: OperationContext, row: Evidence) {
  const accepted = ctx.sql.query<Proof>(
    `SELECT c.id,c.subject_id,c.file_id,c.decided_by ${active}
    AND c.status='accepted'`,
    [row.predicate, row.object_value],
  );
  const ids = new Set(accepted.map((c) => c.subject_id));
  const proof = accepted.filter(human);
  return { ids, accepted, proof, holder: ids.size === 1 ? proof[0]?.subject_id : undefined };
}

export async function identifierInfo(
  ctx: OperationContext,
  row: Evidence & {
    status: string;
    decided_by: string | null;
  },
  readable: Readable,
  editable: boolean,
): Promise<GraphClaim['identifier']> {
  if (!holderIdentifier(row.predicate)) return;
  const auto = row.decided_by === 'auto:holder';
  if (!auto && row.status !== 'suggested' && row.status !== 'accepted') return;
  const { ids, accepted, proof, holder } = ownership(ctx, row);
  const conflict = ids.size > 1;
  const other = holder && holder !== row.subject_id;
  if (!conflict && !other && !auto) return;
  const holders: GraphEntity[] = [];
  for (const id of ids) {
    if (id === row.subject_id) continue;
    for (const c of conflict ? accepted : proof) {
      if (c.subject_id !== id || !(await readable(c.file_id))) continue;
      const entity = ctx.sql.query<GraphEntity>('SELECT id,type,name,status FROM graph_entities WHERE id=?', [id])[0];
      if (entity) holders.push(entity);
      break;
    }
  }
  // Neither a name, count, reason nor a link to a hidden holder leaves this scope.
  const complete = holders.length > 0 && holders.length === ids.size - Number(ids.has(row.subject_id));
  return {
    state: complete && conflict ? 'conflict' : complete && auto ? 'belongs' : 'check',
    holders: complete ? holders : [],
    canReopen: auto && editable && ((!other && !conflict) || complete),
  };
}

// A source re-opened by a person stays open on re-extraction, including a new
// version. A fresh explicit decision can still settle it.
export async function settleIdentifiers(
  ctx: OperationContext,
  rows: Iterable<Evidence>,
  readable: Readable,
  capture?: (id: string) => void,
) {
  const seen = new Set<string>();
  for (const row of rows) {
    if (!holderIdentifier(row.predicate)) continue;
    const key = JSON.stringify([row.predicate, row.object_value]);
    if (seen.has(key)) continue;
    seen.add(key);
    const { holder } = ownership(ctx, row);
    if (!holder || holder !== row.subject_id) continue;
    const waiting = ctx.sql.query<{ id: string; file_id: string }>(
      `SELECT c.id,c.file_id ${active} AND c.status='suggested' AND c.decided_by IS NULL
       AND c.subject_id<>? AND c.version_id=f.current_version_id`,
      [row.predicate, row.object_value, holder],
    );
    for (const c of waiting) {
      if (
        !(await readable(c.file_id)) ||
        !(await ctx.check(DRIVE_PERM.write, { entityType: 'file', entityId: c.file_id })).allowed
      )
        continue;
      capture?.(c.id);
      ctx.sql.exec("UPDATE graph_claims SET status='superseded',decided_by='auto:holder',decided_at=? WHERE id=?", [
        ctx.now(),
        c.id,
      ]);
    }
  }
}
