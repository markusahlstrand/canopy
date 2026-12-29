import { substratError, type HandlerInput, type HandlerOutput } from '@substrat-run/contracts';
import { assertAllowed, type OperationContext, type OperationHandler } from '@substrat-run/kernel';
import type { driveOperations } from '../spec/model.js';
import { DRIVE_PERM } from './manifest.js';
import { driveCheck, hiddenFolders, outside, type HiddenFolder } from './access.js';
import { treeHolds } from '../spec/tree-holds.js';

type Read = (typeof driveOperations)['drive/list-tree'];
type Tree = HandlerOutput<Read>;

/** Where the feed starts in a space nothing has happened in: below every event id. */
const START = '0'.repeat(26);
/** The kernel's own record of the newest event it has pruned: its scope walks refuse a cursor below it too. */
const prunedThrough = (ctx: OperationContext) =>
  ctx.sql.query<{ through: string }>('SELECT through FROM _substrat_outbox_pruned WHERE id = 1')[0]?.through || null;

/**
 * Whether events after this cursor may be missing, so that what was followed up to it can't be
 * brought up to date from it: the kernel has pruned past it, or it names an event this space never
 * had (it was restored from an earlier copy). Without a cursor the question is about the whole log.
 */
export function cursorLost(ctx: OperationContext, after: string | undefined): boolean {
  const floor = prunedThrough(ctx);
  if (!after || after === START) return floor !== null;
  if (floor !== null && after <= floor) return after < floor;
  return !ctx.sql.query('SELECT 1 FROM _substrat_outbox WHERE id = ?', [after]).length;
}

/**
 * What `drive/list-tree` gives a caller, as conditions on `drive_folders` and on `drive_files f JOIN
 * drive_folders d`: everything outside the folders hidden from them, and only live files. One place,
 * so the pages and what `drive/changes` says a copy holds (`holdsFor`) can never count differently.
 */
function visible(hidden: readonly HiddenFolder[]) {
  const inFolders = outside(hidden, 'path');
  const inFiles = outside(hidden, 'd.path');
  return {
    folders: (columns: string, extra: string) => ({ sql: `SELECT ${columns} FROM drive_folders WHERE ${extra} AND ${inFolders.sql}`, params: inFolders.params }),
    files: (columns: string, extra: string) => hidden.length
      ? { sql: `SELECT ${columns} FROM drive_files f JOIN drive_folders d ON d.id = f.folder_id WHERE f.state = 'live' AND ${extra} AND ${inFiles.sql}`, params: inFiles.params }
      : { sql: `SELECT ${columns} FROM drive_files f WHERE f.state = 'live' AND ${extra}`, params: [] as string[] },
  };
}

/** What a copy of everything the caller may see now holds, as `treeHolds` says it (#514). */
export async function holdsFor(ctx: OperationContext, hidden: readonly HiddenFolder[]): Promise<string> {
  const rows = visible(hidden);
  const folders = rows.folders('id', '1'), files = rows.files('f.id', '1');
  return treeHolds(
    ctx.sql.query<{ id: string }>(folders.sql, folders.params).map((r) => r.id),
    ctx.sql.query<{ id: string }>(files.sql, files.params).map((r) => r.id),
  );
}

/**
 * Pages are read one at a time, so together they are no single moment. That is what `cursor` is for:
 * it is the newest event before the first page, and replaying the feed from there puts right
 * whatever changed while the pages were read. Rows go by id, which a rename or a move does not change.
 */
export const treeHandlers = {
  'drive/list-tree': async (ctx, { after, limit = 1000 }) => {
    // Read on the space reaches everything in it, so one check answers for the page, as it does for
    // `list-subtree-files`. It is asked again for every page. Who holds less than that is refused,
    // as `drive/changes` refuses them: they could not follow what they had been given.
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    // Space-wide read is not the whole answer: what sits in a folder hidden from the caller stays out.
    const hidden = await hiddenFolders(ctx);
    const rows = visible(hidden);
    const cursor = ctx.sql.query<{ id: string | null }>('SELECT MAX(id) AS id FROM _substrat_outbox')[0]?.id ?? START;
    const [, part = 'folder', last = ''] = after === undefined ? [] : (/^(folder|file):(.*)$/.exec(after) ?? []);
    if (after !== undefined && !last) throw substratError('validation_failed', 'Invalid page cursor');
    const inFolders = rows.folders('*', 'id > ?');
    const folders = part === 'folder'
      ? ctx.sql.query<Tree['folders'][number]>(`${inFolders.sql} ORDER BY id LIMIT ?`, [last, ...inFolders.params, limit + 1])
      : [];
    const moreFolders = folders.length > limit;
    if (moreFolders) folders.pop();
    // Files start on the page the folders end on.
    const room = limit - folders.length;
    const inFiles = rows.files('f.*', 'f.id > ?');
    const files = moreFolders ? [] : ctx.sql.query<Tree['files'][number]>(
      `${inFiles.sql} ORDER BY f.id LIMIT ?`, [part === 'file' ? last : '', ...inFiles.params, room + 1],
    );
    const moreFiles = files.length > room;
    if (moreFiles) files.pop();
    const next = moreFolders || (moreFiles && !files.length) ? `folder:${folders.at(-1)!.id}` : moreFiles ? `file:${files.at(-1)!.id}` : null;
    return { viewer: ctx.principal, folders, files, next, cursor };
  },
} satisfies { 'drive/list-tree': OperationHandler<HandlerInput<Read>, Tree> };
