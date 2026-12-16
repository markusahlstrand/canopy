import { substratError, type HandlerInput, type HandlerOutput } from '@substrat-run/contracts';
import { assertAllowed, type OperationContext, type OperationHandler } from '@substrat-run/kernel';
import type { driveOperations } from '../spec/model.js';
import { DRIVE_PERM } from './manifest.js';
import { ROOT_FOLDER_ID } from './migrations.js';

type Ops = typeof driveOperations;
type Recent = HandlerOutput<Ops['drive/list-recent']>['entries'][number];
type Message = HandlerOutput<Ops['drive/list-mail']>['entries'][number];

/** Only the last visible row, never the offset of a grant or an unreadable neighbour. */
function boundary(after?: string): string[] {
  if (after === undefined) return [];
  try {
    const pair: unknown = JSON.parse(after);
    if (Array.isArray(pair) && pair.length === 2 && pair.every(s => typeof s === 'string')) return pair;
  } catch { /* malformed cursor */ }
  throw substratError('validation_failed', 'Invalid page cursor');
}

// A root grant covers the whole tree, just like list-subtree-files. For a
// folder-only grant, the kernel enumerates live, checked descendants. Never
// use the share projection here: it only records write and manage grants.
async function readable(ctx: OperationContext) {
  const root = await ctx.check(DRIVE_PERM.read, { entityType: 'folder', entityId: ROOT_FOLDER_ID });
  const all = { from: '', where: '', params: [] as string[] };
  if (root.allowed) return all;
  const ids = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await ctx.grantedEntities(DRIVE_PERM.read, 'folder', { cursor });
    if (page.kind === 'all') return all;
    if (page.kind === 'incomplete') { assertAllowed(root); break; }
    for (const id of page.ids) ids.add(id);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  if (!ids.size) assertAllowed(root);
  // CROSS JOIN pins the small set of readable folders as the outer loop.
  return {
    from: 'json_each(?) AS visible CROSS JOIN ',
    where: 'r.folder_id = visible.value AND ',
    params: [JSON.stringify([...ids])],
  };
}

export const newestHandlers = {
  'drive/list-recent': async (ctx, { after, limit = 50 }) => {
    const access = await readable(ctx);
    const cursor = boundary(after);
    const rows = ctx.sql.query<Omit<Recent, 'labels'> & { labels_json: string | null }>(
      `SELECT r.*, d.path AS folder_path, x.labels_json, c.category,
              CASE WHEN c.category IS NULL THEN NULL ELSE c.source END AS category_source, v.mime
         FROM ${access.from}drive_files r
         JOIN drive_folders d ON d.id = r.folder_id
         LEFT JOIN drive_file_details x ON x.file_id = r.id
         LEFT JOIN drive_file_categories c ON c.file_id = r.id
         LEFT JOIN drive_file_versions v ON v.id = r.current_version_id
        WHERE ${access.where}r.state = 'live' ${cursor.length ? 'AND (r.updated_at, r.id) < (?, ?)' : ''}
        ORDER BY r.updated_at DESC, r.id DESC LIMIT ?`,
      [...access.params, ...cursor, limit + 1],
    );
    const entries = rows.slice(0, limit).map(({ labels_json, ...file }) => ({
      ...file, labels: labels_json ? JSON.parse(labels_json) as string[] : [],
    }));
    const last = entries.at(-1);
    return { entries, next: last && rows.length > limit ? JSON.stringify([last.updated_at, last.id]) : null };
  },

  'drive/list-mail': async (ctx, { after, limit = 50 }) => {
    const access = await readable(ctx);
    const cursor = boundary(after);
    const rows = ctx.sql.query<Omit<Message, 'parts'>>(
      `SELECT r.message_id AS id, r.received_at, r.folder_id, d.name AS folder_name
         FROM ${access.from}drive_mail_messages r
         JOIN drive_folders d ON d.id = r.folder_id
        WHERE ${access.where}1 ${cursor.length ? 'AND (r.received_at, r.message_id) < (?, ?)' : ''}
        ORDER BY r.received_at DESC, r.message_id DESC LIMIT ?`,
      [...access.params, ...cursor, limit + 1],
    );
    const entries: Message[] = rows.slice(0, limit).map(row => ({ ...row, parts: [] }));
    const messages = new Map(entries.map(m => [m.id, m]));
    // Attachment membership is independent of the file's current name and location.
    const parts = ctx.sql.query<{
      message_id: string; part: string; file_id: string; name: string; mime: string | null; size: number | null;
    }>(
      `SELECT p.message_id, p.part, p.file_id, f.name, v.mime, v.size
         FROM drive_mail_parts p
         JOIN drive_files f ON f.id = p.file_id AND f.state = 'live'
         LEFT JOIN drive_file_versions v ON v.id = f.current_version_id
        WHERE p.message_id IN (SELECT value FROM json_each(?))
        ORDER BY p.message_id, p.part = 'raw' DESC, CAST(p.part AS INTEGER)`,
      [JSON.stringify([...messages.keys()])],
    );
    for (const { message_id, part, ...file } of parts) {
      if ((await ctx.check(DRIVE_PERM.read, { entityType: 'file', entityId: file.file_id })).allowed) {
        messages.get(message_id)!.parts.push({ ...file, raw: part === 'raw' });
      }
    }
    const last = entries.at(-1);
    return { entries, next: last && rows.length > limit ? JSON.stringify([last.received_at, last.id]) : null };
  },
} satisfies {
  [K in 'drive/list-recent' | 'drive/list-mail']: OperationHandler<HandlerInput<Ops[K]>, HandlerOutput<Ops[K]>>;
};
