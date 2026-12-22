import type { OperationContext } from '@substrat-run/kernel';
import { DRIVE_PERM } from './manifest.js';
import { sha256 } from './digest.js';
import type { GraphClaim } from '../spec/model.js';
import { driveCheck } from './access.js';

type Group = NonNullable<GraphClaim['addressGroup']>;
type Edge = { id: string; left_key: string; right_key: string };
type Label = { id: string; anchor_key: string; preferred_text: string };

// A group is a connected component in the reader's graph. An inaccessible
// spelling cannot even bridge two other spellings. Do not cache across callers.
export function addressBook(ctx: OperationContext, readable: (file: string) => Promise<boolean>) {
  const available = new Map<string, boolean>();
  const cache = new Map<string, Group>();
  const activeLabels = new Map<Group, Label>();
  let manage: boolean | undefined;
  async function supported(key: string) {
    if (!available.has(key)) {
      const sources = ctx.sql.query<{ file_id: string }>(
        `SELECT DISTINCT c.file_id FROM graph_claims c JOIN drive_files f ON c.file_id=f.id
         WHERE c.predicate='address' AND c.object_value=? AND f.state='live'
           AND (c.status='accepted' OR (c.status='suggested' AND c.version_id=f.current_version_id)
                OR (c.status='superseded' AND (c.decided_by LIKE 'earlier:%' OR c.decided_by='auto:earlier')))
           AND NOT EXISTS (SELECT 1 FROM graph_removals r WHERE r.entity_id=c.subject_id)`,
        [key],
      );
      available.set(key, false);
      for (const row of sources)
        if (await readable(row.file_id)) {
          available.set(key, true);
          break;
        }
    }
    return available.get(key)!;
  }
  async function group(key: string): Promise<Group> {
    const cached = cache.get(key);
    if (cached) return cached;
    const keys = new Set([key]);
    const edges = new Set<string>();
    const labels: Label[] = [];
    for (const spelling of keys) {
      for (const edge of ctx.sql.query<Edge>(
        'SELECT id,left_key,right_key FROM graph_address_aliases WHERE revoked_at IS NULL AND (left_key=? OR right_key=?)',
        [spelling, spelling],
      )) {
        const other = edge.left_key === spelling ? edge.right_key : edge.left_key;
        if (!(await supported(other))) continue;
        keys.add(other);
        edges.add(edge.id);
      }
      labels.push(
        ...ctx.sql.query<Label>(
          'SELECT id,anchor_key,preferred_text FROM graph_address_labels WHERE revoked_at IS NULL AND anchor_key=? ORDER BY id DESC LIMIT 1',
          [spelling],
        ),
      );
    }
    manage ??= (await driveCheck(ctx, DRIVE_PERM.write)).allowed;
    const spellings = [...keys].sort();
    labels.sort((a, b) => b.id.localeCompare(a.id));
    const revision = await sha256(JSON.stringify([spellings, [...edges].sort(), labels.map((l) => l.id)]));
    const result = { spellings, preferred: labels[0]?.preferred_text ?? spellings[0]!, revision, canManage: manage };
    if (labels[0]) activeLabels.set(result, labels[0]);
    for (const spelling of keys) cache.set(spelling, result);
    return result;
  }
  // Check only labels and spellings the caller can already see. Reusing an
  // existing label must preserve the audience of its original anchor.
  async function labelAnchor(text: string, selected: Set<string>) {
    if (selected.has(text)) return text;
    let outside = await supported(text);
    const labels = ctx.sql.query<{ anchor_key: string }>(
      'SELECT DISTINCT anchor_key FROM graph_address_labels WHERE revoked_at IS NULL AND preferred_text=?',
      [text],
    );
    for (const { anchor_key: key } of labels) {
      if (!(await supported(key))) continue;
      const active = activeLabels.get(await group(key));
      if (active?.anchor_key !== key || active.preferred_text !== text) continue;
      if (selected.has(key)) return key;
      outside = true;
    }
    return outside ? null : undefined;
  }
  return { group, supported, labelAnchor };
}
