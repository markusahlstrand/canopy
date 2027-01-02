import { sha256 as sourceDigest, web as pluginWeb } from './digest.js';
import { newestHandlers } from './newest.js';
import { cursorLost, holdsFor, treeHandlers } from './tree.js';
import { landSourceChange } from './source-landing.js';
import { continueDirectUpload, startDirectUpload } from './direct-upload.js';
import { openFromSource } from './source-open.js';
import { landedMailAttachment, landMailChange, mailSummary } from './mail-landing.js';
import { searchSnippet, SNIPPET_SCAN_LIMIT } from './search-snippet.js';
import { modelUsageHandlers } from './model-usage.js';
import { automationHandlers, queueArrival, readCategory, readOrigin } from './automation.js';
import { cannot, connectorOf, sourceAbilities } from './connector-declaration.js';
import { insertFolder, moveFolder, renameFolder, type FolderRow } from './folders.js';
import { askForArrived, askForChange, changeById, folderContents, keptHere, listChanges, readChange, makeAtSource, recordChange, refuseUnconfirmed, refuseWhileChanging, SOURCE_CHANGE_PREFIX, startChange, takeChange, trashHere, uploadFailed } from './source-changes.js';
import { sendToBucket, sourceWrite, contentAtSource } from './source-writes.js';
import { askedConflict, BUCKET_SEND_PREFIX, KEPT_IN_HISTORY, normalFolder, readBucketSend, recordBucketOutcome, alsoInKey, beginSourceSend, claimRenewal, countWaiting, isSuperseded, parsedOrNull, putWrite, readSend, readWrite, recordOutcome, releaseWaiting, sendStands, SIGN_IN_KEY, signInMark, stopSourceSends, takeFailedRequest } from './source-send.js';
import { graphHandlers } from './graph.js';
import { memorySearchHandlers } from './memory-search.js';
import { agreementHandlers, contactReach, fileValues, settleAgreements, type SettleScope } from './agreement.js';
import { schedulingHandlers, unassignTasksOf } from './scheduling.js';
import { contactHandlers } from './contacts.js';
import { taskWorkHandlers } from './task-work.js';
import { projectHandlers } from './projects.js';
import { clearFolderNotices, FOLDER_NOTICE_REVISION_KEY, folderNotices, folderRefreshHandlers } from './folder-refresh.js';
import { messageHandlers } from './messages.js';
import { relevanceHandlers } from './relevance.js';
import { connectHandlers, plainly } from './connects.js';
import { driveCheck, goneFolderSeen, hiddenFolders, hiddenWithin, isHidden, outside, restrictedAbove, RESTRICTED_ABOVE_PATH, RESTRICTED_WITHIN, type HiddenFolder } from './access.js';
/**
 * The drive's handlers — the first canopy operations written as scope-local code.
 *
 * Read one of these against its `@canopy/store` counterpart and the conversion is
 * visible in one line: `FileService.list(tenantId, path)` opens with a space id and
 * carries it into every query; `drive/list-folder` has no space id to carry. The
 * caller made one hop to the scope, and everything after it is local.
 *
 * Three rules hold here, and they are the ones that make the move worth making:
 *
 * 1. **`ctx.sql` only.** No connection, no adapter, no `Db` handle — so the same
 *    handler runs on SQLite in a test and in a Durable Object in production.
 * 2. **The kernel decides who may do this — when the handler asks it.** The
 *    `permission` on an operation's declaration feeds the registry, the routes and
 *    the generated document; it does NOT gate `invoke`. Every handler below opens
 *    with `assertAllowed(await ctx.check(...))`, and one that forgets is a handler
 *    with no authorization at all. A handler never reads a grant table.
 * 3. **Facts leave as events**, not as writes into someone else's table.
 */
import {
  dataSubjectId,
  fileSourceChange,
  PROVISION_SIBLING_KIND,
  ARCHIVE_SCOPE_KIND,
  archiveScopePayload,
  provisionSiblingPayload,
  isPlatformRequest,
  isUndecodablePlatformRequest,
  MAIL_IN_ADDRESS_KIND,
  permissionKey,
  principalId,
  substratError,
  type HandlerInput,
  type HandlerOutput,
  type Page,
  LIST_PAGE_DEFAULT,
  LIST_PAGE_MAX,
  PAGE_CURSOR_RESTART,
  type PlatformRequest,
  type PlatformRequestEntry,
} from '@substrat-run/contracts';
import {
  assertAllowed,
  operationsFor,
  readAttachmentText,
  requestMailInAddressChange,
  searchMatchExpression,
  ulid,
  type ModuleRegistration,
  type OperationContext,
  type OperationHandler,
} from '@substrat-run/kernel';
import { DRIVE_PERM } from './manifest.js';
import { DELETE_CONFIRMED, driveOperations, installedPluginManifest, MAX_VIEWER_BYTES, PROJECTS_FOLDER, segment, sourceSignInMark, sourceSyncReport, type DriveSource, type SourceChange } from '../spec/model.js';
import { driveManifest } from './manifest.js';
import { driveMigrations, ROOT_FOLDER_ID } from './migrations.js';

interface FileRow {
  id: string;
  folder_id: string;
  name: string;
  current_version_id: string | null;
  created_at: string;
  updated_at: string;
  /** `'live'` or `'trashed'` — what the reads filter on. */
  state: string;
  deleted_at: string | null;
  /** Display names beside `name` — see migration 0022 and `drive/set-file-name`. */
  suggested_name: string | null;
  suggested_version_id: string | null;
  pinned_name: string | null;
  original_name: string | null;
}

interface VersionRow {
  id: string;
  file_id: string;
  source: string;
  keep: number;
  blob_ref: string | null;
  external_key: string | null;
  etag: string | null;
  mime: string;
  size: number;
  created_at: string;
  created_by: string;
}

interface CommentRow {
  id: string; file_id: string; author: string; body: string; created_at: string; deleted_at: string | null;
}

interface DetailsRow {
  id: string; file_id: string; description: string; labels_json: string;
  revision: number; updated_at: string; updated_by: string;
}

/**
 * Where a connector keeps its last full read in the source journal. The a3doc connector writes it
 * under the same key (its `SYNC_REPORT_KEY`), and `drive/journal-source-write`'s schema allows it.
 */
const SYNC_REPORT_KEY = 'a3doc:sync-report';
/**
 * The a3doc connector's session for this space (encrypted by it with a key only its credential
 * holds; the drive cannot open it) and its claim to renew one. See the connector's `session.ts`.
 */
const SESSION_KEY = 'a3doc:session', RENEWAL_KEY = 'a3doc:renewal', UPLOAD_CUSTOMER_KEY = 'a3doc:upload-customer';
const RENEWAL_PENDING_KEY = 'a3doc:renewal-pending';
const uploadCustomerOf = (ctx: OperationContext) =>
  (readWrite(ctx, UPLOAD_CUSTOMER_KEY) as { mark?: string | null } | null)?.mark;
const sameFolder = (a: string, b: string) => normalFolder(a) === normalFolder(b);
export { normalFolder };

/**
 * Content search reads the KERNEL's attachment text (#169), because the kernel already
 * extracts every upload (text, HTML, Office, PDF) and keeps it in this scope's own SQLite.
 * Its public `ScopeAttachments.search` answers newest-first with no score and no snippet,
 * and the drive ranks content beside names and metadata, so this reads the same two tables
 * that search reads (`ATTACHMENT_TEXT_DDL`), read-only, with the kernel's own term grammar.
 * Only a file's CURRENT version can match: an old version's text is history, not content.
 * `test/search.test.ts` runs this against the real kernel, so a renamed table fails there.
 */
/** Content hits, kept `outside` the folders hidden from the caller before the limit, so fewer hits tell nothing. */
const contentSearchSql = (away: string) => `
  SELECT f.id AS file_id, bm25(_substrat_search__attachments) AS rank
    FROM _substrat_search__attachments
    JOIN _substrat_search__attachment_text t ON t.rid = _substrat_search__attachments.rowid
    JOIN drive_file_versions v ON v.blob_ref = t.attachment_id AND v.source = 'blob'
    JOIN drive_files f ON f.current_version_id = v.id AND f.state = 'live'
    JOIN drive_folders d ON d.id = f.folder_id
   WHERE _substrat_search__attachments MATCH ? AND ${away}
   ORDER BY rank
   LIMIT ?`;

/**
 * `ctx.search` over a file's names or its details, kept outside the folders the caller may
 * not see BEFORE the limit: hits from a hidden folder would otherwise fill the capped page
 * and leave a member fewer hits than there are. The folders go in as one list, since the
 * kernel takes a condition of a bounded length and there may be many.
 */
function searchNames(ctx: OperationContext, entityType: 'file' | 'file_details', term: string, limit: number, hidden: readonly HiddenFolder[]) {
  const folder = entityType === 'file' ? 'src.folder_id' : '(SELECT f.folder_id FROM drive_files f WHERE f.id = src.file_id)';
  // The slash is a parameter, as the kernel takes no quotes. `pathAtOrBelow` says why it compares bytes.
  const where = hidden.length ? {
    sql: `${folder} IN (SELECT d.id FROM drive_folders d WHERE NOT EXISTS (SELECT 1 FROM json_each(?) h WHERE d.path = h.value
      OR substr(CAST(d.path AS BLOB), 1, length(CAST(h.value AS BLOB)) + 1) = CAST(h.value || ? AS BLOB)))`,
    params: [JSON.stringify(hidden.map((h) => h.path)), '/'],
  } : undefined;
  return ctx.search(entityType, term, { limit, where });
}

/**
 * The file row, or a refusal — and a TRASHED file is a refusal.
 *
 * `not_found` rather than a state-specific error on purpose: to a caller, a file in the
 * trash is gone, and an error distinguishing "trashed" from "never existed" hands back
 * the existence of something they were not shown. The trash listing is the one door
 * that says otherwise, and `restore-file` is the one write that reaches through it.
 */
function liveFile(ctx: OperationContext, fileId: string): FileRow {
  const file = ctx.sql.query<FileRow>('SELECT * FROM drive_files WHERE id = ?', [fileId])[0];
  if (!file || file.state !== 'live') throw substratError('not_found', `file not found: ${fileId}`);
  return file;
}

/**
 * A live file's current blob version and the kernel's extraction state for it, or null
 * when there is none to read: no version, a connected source, or nothing queued yet.
 * The one place "which text is this file's text" is decided.
 */
function currentText(ctx: OperationContext, fileId: string) {
  const file = liveFile(ctx, fileId);
  const version = file.current_version_id
    ? ctx.sql.query<VersionRow>('SELECT * FROM drive_file_versions WHERE id = ?', [file.current_version_id])[0]
    : undefined;
  if (!version?.blob_ref || version.source !== 'blob') return null;
  // The kernel's own reading of its extraction state, including a run that failed.
  const state = readAttachmentText(ctx, version.blob_ref);
  return state ? { file, version: { ...version, blob_ref: version.blob_ref }, state } : null;
}

type SourceRow = { provider: string; connection_id: string; account: string; user_name: string | null; folder: string; can_upload: number; bound_at: string };

/** The source this space is bound to, or null for an ordinary space. */
function sourceOf(ctx: OperationContext): DriveSource | null {
  const row = ctx.sql.query<SourceRow>('SELECT * FROM drive_source WHERE id = 1')[0];
  return row ? { provider: row.provider, connectionId: row.connection_id, account: row.account, ...(row.user_name ? { user: row.user_name } : {}), folder: row.folder, canUpload: row.can_upload === 1, boundAt: row.bound_at } : null;
}

/**
 * A connected space mirrors its source's tree, so changing that tree only here is refused. What its
 * source can carry out goes there instead: `source-changes.ts`.
 */
function refuseInConnected(ctx: OperationContext, what: string): void {
  const source = sourceOf(ctx);
  if (source) throw substratError('conflict', cannot(source.provider, what));
}

/** The bound source, which must be `provider`. The refusal names the space's own source, never the one asked for. */
function sourceFor(ctx: OperationContext, provider: string): DriveSource {
  const source = sourceOf(ctx);
  if (!source) throw substratError('conflict', 'this space is not connected to a source');
  if (source.provider !== provider) throw substratError('conflict', `this space is connected to ${connectorOf(source.provider).name}, which can't do this`);
  return source;
}

const sendDestination = (ctx: OperationContext, source: DriveSource) =>
  ({ connectionId: source.connectionId, account: source.account, folder: normalFolder(source.folder), uploadCustomerMark: uploadCustomerOf(ctx) });

/** The entity refs the checks narrow onto. */
const folderRef = (id: string) => ({ entityType: 'folder', entityId: id }) as const;
/** A `drive_folder_shares` row joined to the roster, as the dialog reads it. */
interface ShareRow {
  folder_id: string;
  principal: string;
  permission: string;
  granted_at: string;
  granted_by: string;
  email: string | null;
  name: string | null;
}

/** A `drive_people` row, as the two operations above read and write it. */
interface PersonRow {
  principal: string;
  email: string | null;
  name: string | null;
  seen_at: string;
}

const fileRef = (id: string) => ({ entityType: 'file', entityId: id }) as const;
const versionRef = (id: string) => ({ entityType: 'file_version', entityId: id }) as const;

/** Events that invalidate a mirrored file row. Shares only change write/manage
 * authority, and text extraction is a search concern rather than listing metadata. */
const FILE_CHANGE_TYPES = [
  'drive.file-created',
  'drive.file-written',
  'drive.file-renamed',
  'drive.file-moved',
  'drive.file-trashed',
  'drive.file-restored',
  'drive.file-named',
] as const;
const FOLDER_CHANGE_TYPES = [
  'drive.folder-created',
  'drive.folder-renamed',
  'drive.folder-moved',
] as const;
const MIRROR_CHANGE_TYPES = [...FILE_CHANGE_TYPES, ...FOLDER_CHANGE_TYPES] as const;

interface MirrorChangeEvent {
  id: string;
  type: string;
  entity_type: string;
  entity_id: string;
}

interface PluginRow { id: string; plugin_id: string; principal: string; manifest_json: string; source: string; enabled: number; updated_at: string; source_kind: string; source_ref: string; resolved: string; source_sha256: string; granted_capabilities: string; code_ref: string | null; used_for_json: string }
async function pluginForMutation(ctx: OperationContext, id: string, mutate = true) {
  assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
  const row = ctx.sql.query<PluginRow>('SELECT * FROM drive_plugin_installs WHERE id = ?', [id])[0];
  if (!row || (row.principal !== ctx.principal && row.principal !== 'space')) throw substratError('not_found', 'Plugin not found');
  if (mutate && row.principal === 'space') assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage));
  return row;
}
/** The whole row, whether or not there is one. */
const writePlugin = (ctx: OperationContext, row: PluginRow) => {
  const columns = Object.keys(row) as (keyof PluginRow)[];
  ctx.sql.exec(
    `INSERT INTO drive_plugin_installs (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
     ON CONFLICT(id) DO UPDATE SET ${columns.filter((c) => c !== 'id').map((c) => `${c}=excluded.${c}`).join(', ')}`,
    columns.map((c) => row[c]),
  );
};
const capabilityKeys = (caps: {kind:string;hosts?:string[]}[]) => [...new Set(caps.flatMap(cap => cap.kind === 'net:fetch' ? (cap.hosts ?? []).map(host => `net:fetch:${host}`) : [cap.kind]))].sort();
/**
 * This caller's space-creation requests. A journal row that no longer decodes is skipped
 * rather than failing the whole read (Substrat #1637): it cannot be shown or matched.
 */
const mySpaceRequests = (ctx: OperationContext): PlatformRequest[] =>
  ctx.platformRequests({ kind: PROVISION_SIBLING_KIND, limit: 100 })
    .filter((request: PlatformRequestEntry): request is PlatformRequest => !isUndecodablePlatformRequest(request))
    .filter(request => request.requestedBy === ctx.principal);

/** A file that waited for a sign-in, as it is asked for now; throws for one that is no longer there to send. */
function waitingSend(ctx: OperationContext, fileId: string) {
  const file = liveFile(ctx, fileId);
  return { ...sourceWrite(ctx, file, 'rename', 'a3doc'), folderId: file.folder_id };
}

/** What a flow copied a file from. Nothing is said of a source in this space the caller may not see. */
async function originOf(ctx: OperationContext, fileId: string) {
  const origin = readOrigin(ctx, fileId);
  if (!origin || !ctx.sql.query('SELECT 1 FROM drive_files WHERE id = ?', [origin.sourceFileId]).length) return origin;
  return (await driveCheck(ctx, DRIVE_PERM.read, fileRef(origin.sourceFileId))).allowed ? origin : null;
}

/** A folder a change was asked of: as it was while its source makes it, or as it is now when it was made here. */
const sentOrMade = (ctx: OperationContext, folder: FolderRow, change: SourceChange | null) =>
  change ? { ...folder, change } : ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [folder.id])[0]!;

/**
 * A project's folder: `Projects/<name>` in the space's drive, made where missing, under a name no
 * folder there has yet ("Altan", then "Altan (2)"). A name is one path segment, so a slash in a
 * project's name becomes a dash. Null in a space whose drive mirrors a source, which cannot make
 * folders, and for someone who may not write in `Projects/`: the project goes without one.
 */
async function projectFolder(ctx: OperationContext, name: string): Promise<string | null> {
  if (sourceOf(ctx)) return null;
  const root = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [ROOT_FOLDER_ID])[0];
  if (!root) return null;
  const parent = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE path = ?', [PROJECTS_FOLDER])[0] ?? insertFolder(ctx, root, PROJECTS_FOLDER);
  if (!(await driveCheck(ctx, DRIVE_PERM.write, folderRef(parent.id))).allowed) return null;
  const base = name.replace(/[\\/]+/g, '-').trim().replace(/^\.{1,2}$/, 'Project') || 'Project';
  for (let n = 1; n < 100; n++) {
    const candidate = n === 1 ? base : `${base} (${n})`;
    if (!ctx.sql.query('SELECT 1 FROM drive_folders WHERE path = ?', [`${parent.path}/${candidate}`])[0]) return insertFolder(ctx, parent, candidate).id;
  }
  // A hundred folders of that name already: a name no folder can have yet, rather than none.
  return insertFolder(ctx, parent, `${base} (${ulid()})`).id;
}

/** The name a person sees for a file, in SQL: the same choice `names.ts` makes in the browser. */
const SHOWN_NAME = {
  better: 'COALESCE(pinned_name, suggested_name, name)',
  original: 'COALESCE(original_name, name)',
} as const;
// Workers and node both have these; the package's lib does not name them.
declare function btoa(data: string): string;
declare function atob(data: string): string;
// Percent-encoded first, so a name with accents or emoji is ASCII before it is base64.
const cursorText = (value: unknown) =>
  btoa(encodeURIComponent(JSON.stringify(value))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function cursorValue(cursor: string): unknown {
  try {
    return JSON.parse(decodeURIComponent(atob(cursor.replace(/-/g, '+').replace(/_/g, '/'))));
  } catch {
    return undefined;
  }
}
/** A file's size: its current version's or, where the content stays at the source, what the source gave. */
const SIZE = `COALESCE((SELECT v.size FROM drive_file_versions v WHERE v.id = drive_files.current_version_id),
  (SELECT i.size FROM drive_source_items i WHERE i.kind = 'file' AND i.entity_id = drive_files.id))`;
/** What a folder can be ordered by that is not a column. A file with no known size counts as smaller than an empty one. */
const LIST_ORDER = { ...SHOWN_NAME, size: `COALESCE(${SIZE}, -1)` };

/**
 * A folder's live files in the order of the name shown for each, or of their size, paged by that value.
 *
 * The kernel pages by declared columns, and these are expressions, so this walks `(value, id)` itself: the
 * cursor holds the last row's value and id, so a page break between equal ones cannot drop or repeat a file,
 * and a rename between pages only moves that file. Names compare as bytes, as the stored name does in the
 * kernel's own walk. No index: it reads one folder's live files, through the folder's existing index, and
 * sorts them.
 */
function listBy(
  ctx: OperationContext,
  input: { folderId: string; limit?: number; order?: 'asc' | 'desc'; cursor?: string },
  names: keyof typeof LIST_ORDER,
): Page<FileRow> {
  const order = input.order === 'desc' ? 'desc' : 'asc';
  const limit = Math.min(Math.max(input.limit ?? LIST_PAGE_DEFAULT, 1), LIST_PAGE_MAX);
  const shown = LIST_ORDER[names];
  const type = names === 'size' ? 'number' : 'string';
  let after: { value: string | number; id: string } | undefined;
  if (input.cursor) {
    const at = cursorValue(input.cursor) as
      | { v?: number; names?: string; order?: string; value?: unknown; id?: unknown }
      | undefined;
    // A cursor belongs to the walk that made it; another name choice or direction is a restart, as the kernel's are.
    if (at?.v !== 1 || at.names !== names || at.order !== order || typeof at.value !== type || typeof at.id !== 'string')
      throw substratError(
        'validation_failed',
        'this cursor continues another order — restart paging from the first page, without a cursor',
        { reason: PAGE_CURSOR_RESTART },
      );
    after = { value: at.value as string | number, id: at.id };
  }
  const op = order === 'asc' ? '>' : '<';
  const rows = ctx.sql.query<FileRow & { shown: string | number }>(
    `SELECT *, ${shown} AS shown FROM drive_files WHERE folder_id = ? AND state = 'live'` +
      (after ? ` AND (${shown}, id) ${op} (?, ?)` : '') +
      ` ORDER BY ${shown} ${order}, id ${order} LIMIT ?`,
    [input.folderId, ...(after ? [after.value, after.id] : []), limit + 1],
  );
  const entries = rows.slice(0, limit).map(({ shown: _shown, ...row }) => row);
  const last = rows[limit - 1];
  return {
    entries,
    nextCursor: rows.length > limit && last ? cursorText({ v: 1, names, order, value: last.shown, id: last.id }) : null,
  } as unknown as Page<FileRow>;
}

/** The same page with each file's size and who saved its current version. */
function withListed<P extends { entries: FileRow[] }>(ctx: OperationContext, page: P) {
  const facts = new Map(ctx.sql.query<{ id: string; size: number | null; added_by: string | null; name: string | null; email: string | null }>(
    `SELECT drive_files.id, ${SIZE} AS size, w.created_by AS added_by, p.name, p.email
       FROM drive_files
       LEFT JOIN drive_file_versions w ON w.id = drive_files.current_version_id
       LEFT JOIN drive_people p ON p.principal = w.created_by
      WHERE drive_files.id IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(page.entries.map((file) => file.id))],
  ).map((row) => [row.id, row]));
  return {
    ...page,
    entries: page.entries.map((file: P['entries'][number]) => {
      const fact = facts.get(file.id);
      return { ...file, size: fact?.size ?? null, added_by: fact?.added_by ?? null, added_by_label: fact?.name || fact?.email || null };
    }),
  };
}

/** Who may see or answer a change: whoever may see or change what it is about, or the folder a new one goes in. */
/** The folder a changed file or folder is in now, here. */
const holderOf = (ctx: OperationContext, change: Pick<SourceChange, 'entityId' | 'kind' | 'parentId'>) =>
  (change.entityId && ctx.sql.query<{ id: string }>(change.kind === 'file' ? 'SELECT folder_id AS id FROM drive_files WHERE id = ?' : 'SELECT parent_id AS id FROM drive_folders WHERE id = ?', [change.entityId])[0]?.id) || ROOT_FOLDER_ID;
const changedRef = (change: Pick<SourceChange, 'entityId' | 'kind' | 'parentId'>) =>
  change.entityId === null ? folderRef(change.parentId) : change.kind === 'file' ? fileRef(change.entityId) : folderRef(change.entityId);

/**
 * What a connector that does not read its source on every call asks the drive. `token` marks a read
 * owed to the space: Sync now sets a new one, and only a pass that began after it takes it off, so a
 * failed or earlier pass leaves it. `sending` counts files on their way out, which a pass lands.
 */
const SOURCE_DUE_KEY = 'source:due';
type SourceDue = { token?: string; readAt?: string };
const readDue = (ctx: OperationContext) => (readWrite(ctx, SOURCE_DUE_KEY) ?? {}) as SourceDue;
function sourceDue(ctx: OperationContext, value: unknown) {
  const held = readDue(ctx);
  if (value !== undefined) {
    const { owe, done } = (value ?? {}) as { owe?: boolean; done?: string | null };
    if (owe) held.token ??= ulid();
    else {
      held.readAt = ctx.now();
      if (done && done === held.token) delete held.token;
    }
    putWrite(ctx, SOURCE_DUE_KEY, held);
  }
  const sending = ctx.sql.query<{ n: number }>('SELECT COUNT(*) AS n FROM drive_source_pending WHERE last_error IS NULL')[0]!.n + countWaiting(ctx);
  return { token: held.token ?? null, readAt: held.readAt ?? null, sending };
}

/** Record what the space is bound to now. Another account's identities go: its documents are not the new one's. */
function recordSource(ctx: OperationContext, input: HandlerInput<(typeof driveOperations)['drive/record-source']>): DriveSource {
  const prior = sourceOf(ctx);
  const sameBinding = prior?.connectionId === input.connectionId && prior.provider === input.provider
    && prior.account === input.account && sameFolder(prior.folder, input.folder);
  const { uploadCustomerMark, ...source } = input;
  const sameCustomer = input.provider !== 'canopy.a3doc' || uploadCustomerOf(ctx) === uploadCustomerMark;
  if (prior?.provider === 'canopy.a3doc' && (!sameBinding || !sameCustomer)) stopSourceSends(ctx, sameBinding && !sameCustomer);
  if (!sameBinding) clearFolderNotices(ctx);
  if (input.provider === 'canopy.a3doc' && uploadCustomerMark !== undefined) putWrite(ctx, UPLOAD_CUSTOMER_KEY, { mark: uploadCustomerMark });
  else ctx.sql.exec('DELETE FROM drive_source_writes WHERE key = ?', [UPLOAD_CUSTOMER_KEY]);
  // Another connection's identities would let its documents overwrite, or be mistaken for, the
  // new account's. They become ordinary files; a3doc sends can still be retried by a person.
  // The same connection can be given another account's login too.
  if (prior?.connectionId === input.connectionId && prior.account !== input.account) ctx.sql.exec('DELETE FROM drive_source_items');
  if (ctx.sql.query('SELECT item_id FROM drive_source_items WHERE connection_id != ? LIMIT 1', [input.connectionId]).length) {
    ctx.sql.exec('DELETE FROM drive_source_items WHERE connection_id != ?', [input.connectionId]);
    if (prior?.provider !== 'canopy.a3doc' || input.provider !== 'canopy.a3doc') ctx.sql.exec('DELETE FROM drive_source_pending');
  }
  // What was on its way to another place says nothing about this one.
  if (input.provider !== 'canopy.a3doc' && (prior?.connectionId !== input.connectionId || !sameFolder(prior.folder, input.folder))) ctx.sql.exec('DELETE FROM drive_source_pending');
  // The same folder again keeps its report: its cursor survives too, so no new full read will replace it.
  if (prior?.connectionId !== input.connectionId || !sameFolder(prior.folder, input.folder)) ctx.sql.exec('DELETE FROM drive_source_writes WHERE key IN (?, ?)', [SYNC_REPORT_KEY, SOURCE_DUE_KEY]);
  // Connecting is the sign-in the old mark asked for.
  ctx.sql.exec('DELETE FROM drive_source_writes WHERE key IN (?, ?)', [SIGN_IN_KEY, RENEWAL_PENDING_KEY]);
  const boundAt = ctx.now();
  ctx.sql.exec(`INSERT INTO drive_source (id, provider, connection_id, account, user_name, folder, can_upload, bound_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET provider = excluded.provider, connection_id = excluded.connection_id, account = excluded.account,
      user_name = excluded.user_name, folder = excluded.folder, can_upload = excluded.can_upload, bound_at = excluded.bound_at`,
    [input.provider, input.connectionId, input.account, input.user ?? null, input.folder, input.canUpload ? 1 : 0, boundAt]);
  // The same place again is the sign-in its waiting files waited for. Anywhere else is a person's call.
  if (sameBinding && sameCustomer && input.provider === 'canopy.a3doc') releaseWaiting(ctx, (id) => waitingSend(ctx, id));
  return { ...source, boundAt };
}

/** Forget what the space was bound to. The landed files stay. */
function clearSource(ctx: OperationContext): void {
  if (sourceOf(ctx)?.provider === 'canopy.a3doc') stopSourceSends(ctx);
  else ctx.sql.exec('DELETE FROM drive_source_pending');
  clearFolderNotices(ctx);
  ctx.sql.exec('DELETE FROM drive_source WHERE id = 1');
  ctx.sql.exec('DELETE FROM drive_source_writes WHERE key IN (?, ?, ?, ?, ?, ?, ?)', [SYNC_REPORT_KEY, SIGN_IN_KEY, SESSION_KEY, RENEWAL_KEY, UPLOAD_CUSTOMER_KEY, SOURCE_DUE_KEY, RENEWAL_PENDING_KEY]);
}

const connects = connectHandlers({
  sourceOf, recordSource, clearSource,
  addMessageSource: (ctx, input) => messageHandlers['drive/add-message-source'](ctx, input),
  dropMessageSource: async (ctx, sourceId, keep) => void await messageHandlers['drive/remove-message-source'](ctx, { sourceId, keep }),
});

const operations = {
  'drive/send-source-file': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, fileRef(input.fileId)));
    const file = liveFile(ctx, input.fileId);
    sourceFor(ctx, 'canopy.a3doc');
    if (ctx.sql.query("SELECT item_id FROM drive_source_items WHERE kind = ? AND entity_id = ? AND status != 'claimed'", ['file', file.id]).length) {
      throw substratError('conflict', 'a3doc cannot replace a connected file');
    }
    const { payload: write, attachmentId } = sourceWrite(ctx, file, 'rename', 'a3doc');
    // Folder paths, as the connector resolves `directory`; the root's is '' (the bound folder).
    const alsoIn: string[] = [];
    for (const id of input.alsoIn ?? []) {
      const folder = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [id])[0];
      if (!folder) throw substratError('not_found', `folder not found: ${id}`);
      assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, folderRef(id)));
      if (folder.id !== file.folder_id && !alsoIn.includes(folder.path)) alsoIn.push(folder.path);
    }
    const payload = { ...write, alsoIn };
    const pending = ctx.sql.query<{ attachment_id: string }>('SELECT attachment_id FROM drive_source_pending WHERE file_id = ?', [file.id])[0];
    // A repeat is harmless; a newer version is not: the earlier request's bytes are what a3doc receives.
    if (pending && pending.attachment_id !== attachmentId) {
      throw substratError('conflict', 'an earlier version of this file is still being sent to a3doc');
    }
    if (!pending) {
      ctx.sql.exec('INSERT INTO drive_source_pending (file_id, attachment_id) VALUES (?, ?)', [file.id, attachmentId]);
      // A retry after a failure sends to the same categories: kept as folder ids, and checked again then.
      if (input.alsoIn?.length) {
        ctx.sql.exec('INSERT INTO drive_source_writes (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          [`a3doc:also-in:${file.id}`, JSON.stringify(input.alsoIn)]);
      } else {
        ctx.sql.exec('DELETE FROM drive_source_writes WHERE key = ?', [`a3doc:also-in:${file.id}`]);
      }
      ctx.emit({ type: 'a3doc.files-requested', schemaVersion: 1, entity: fileRef(file.id), piiClass: 'none',
        payload: { ...payload, requestId: beginSourceSend(ctx, file.id) } });
    }
    return { id: file.id, ...payload };
  },
  'drive/retry-source-send': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, fileRef(input.fileId)));
    const file = liveFile(ctx, input.fileId);
    const source = sourceOf(ctx);
    if (!source) throw substratError('conflict', 'this space is not connected to a source');
    const pending = ctx.sql.query<{ attachment_id: string }>('SELECT attachment_id FROM drive_source_pending WHERE file_id = ?', [file.id])[0];
    if (!pending) throw substratError('conflict', 'this file is not waiting to be sent');
    if (sendStands(ctx, file.id) === 'going') throw substratError('conflict', 'this file is still being sent; retry once it has failed');
    if (connectorOf(source.provider).uploads?.when === 'with-version') {
      const shown = ctx.sql.query<{ blob_ref: string | null }>('SELECT blob_ref FROM drive_file_versions WHERE id = ?', [file.current_version_id])[0]?.blob_ref;
      if (shown !== pending.attachment_id) throw substratError('conflict', KEPT_IN_HISTORY);
      return { id: file.id, ...sendToBucket(ctx, file, source.connectionId, askedConflict(ctx, file.id)), alsoIn: [] };
    }
    sourceFor(ctx, 'canopy.a3doc');
    const { payload, attachmentId } = sourceWrite(ctx, file, 'rename', 'a3doc');
    if (attachmentId !== pending.attachment_id) throw substratError('conflict', 'this file changed since it was sent');
    // The failed request's ledger: the connector looks there first, so a document it did file is adopted, not filed again.
    const retryOf = takeFailedRequest(ctx, file.id);
    // The other categories as they are now: a folder gone, or one the caller can no longer write, is left out.
    const alsoInIds = (readWrite(ctx, alsoInKey(file.id)) as string[] | null) ?? [];
    const alsoIn: string[] = [];
    for (const id of alsoInIds) {
      const folder = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [id])[0];
      if (!folder || !(await driveCheck(ctx, DRIVE_PERM.write, folderRef(id))).allowed) continue;
      if (folder.id !== file.folder_id && !alsoIn.includes(folder.path)) alsoIn.push(folder.path);
    }
    ctx.sql.exec('UPDATE drive_source_pending SET last_error = NULL WHERE file_id = ?', [file.id]);
    const event = { ...payload, alsoIn, ...(retryOf ? { retryOf } : {}) };
    ctx.emit({ type: 'a3doc.files-requested', schemaVersion: 1, entity: fileRef(file.id), piiClass: 'none',
      payload: { ...event, requestId: beginSourceSend(ctx, file.id, retryOf) } });
    return { id: file.id, ...event };
  },
  'drive/send-s3-file': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, fileRef(input.fileId)));
    const file = liveFile(ctx, input.fileId);
    const source = sourceFor(ctx, 'canopy.s3');
    return { id: file.id, ...sendToBucket(ctx, file, source.connectionId, input.conflict) };
  },
  'drive/request-s3-change': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, folderRef(input.folderId)));
    const folder = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [input.folderId])[0];
    if (!folder) throw substratError('not_found', `folder not found: ${input.folderId}`);
    sourceFor(ctx, 'canopy.s3');
    // The folder the permission was checked on bounds every path the request names.
    const within = (path: string) => !folder.path || path === folder.path || path.startsWith(`${folder.path}/`);
    const { request } = input;
    const paths = request.op === 'delete' ? request.items.map((i) => i.path) : request.op === 'move' ? [request.from, request.to] : [request.path];
    // Only a path the storage takes as written: it tidies each level, so `Bank /x` would be `Bank/x` there.
    const canonical = (path: string) => path.split('/').map((level) => level.trim()).filter(Boolean).join('/');
    const bad = paths.find((path) => path !== canonical(path));
    if (bad !== undefined) throw substratError('validation_failed', `'${bad}' is not a valid path`);
    // A folder the caller may not see is outside it too, though it is below, and so is a folder
    // holding one when the request would delete it.
    const hidden = await hiddenFolders(ctx);
    const takes = request.op === 'delete' ? request.items.filter((i) => i.kind === 'folder').map((i) => i.path) : [];
    if (!paths.every((path) => within(path) && !isHidden(hidden, path)) || takes.some((path) => hiddenWithin(hidden, path))) {
      throw substratError('forbidden', 'the request names a path outside the folder it was made in');
    }
    // Restricted folders do not nest, whichever way a folder moves (as `drive/move-folder` refuses).
    if (request.op === 'move' && request.kind === 'folder' && ctx.sql.query(RESTRICTED_ABOVE_PATH, [request.to]).length
      && ctx.sql.query(RESTRICTED_WITHIN, [request.from, request.from, request.from]).length) {
      throw substratError('conflict', 'A folder only the space\'s owners see cannot go inside another one.');
    }
    if (request.op === 'delete') refuseUnconfirmed(input.confirm);
    for (const path of paths) refuseWhileChanging(ctx, path);
    // The bucket would move, and the sync would then land the item onto a path the space already
    // holds and be refused on every pass. Refuse it here, before anything leaves.
    if (request.op === 'move') {
      const slash = request.to.lastIndexOf('/');
      const parent = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE path = ?', [slash < 0 ? '' : request.to.slice(0, slash)])[0];
      const taken = ctx.sql.query('SELECT id FROM drive_folders WHERE path = ?', [request.to]).length > 0
        || (!!parent && ctx.sql.query("SELECT id FROM drive_files WHERE folder_id = ? AND name = ? AND state = 'live'", [parent.id, request.to.slice(slash + 1)]).length > 0);
      if (taken) throw substratError('conflict', `'${request.to}' already exists in this space`);
    }
    ctx.emit({ type: 's3.items-requested', schemaVersion: 1, entity: folderRef(folder.id), piiClass: 'none', payload: { request } });
    return { id: folder.id, request };
  },
  'drive/source-write-journal': async (ctx, input) => {
    assertAllowed(await ctx.check(DRIVE_PERM.landSource));
    if (input.key === FOLDER_NOTICE_REVISION_KEY) return { value: readWrite(ctx, input.key) };
    if (input.key === SOURCE_DUE_KEY) return { value: sourceDue(ctx, input.value) };
    // A send that failed: kept on the file's pending row, where the file shows it and a retry finds it.
    if (input.key.startsWith('a3doc:failed:')) {
      if (input.value === undefined) {
        const source = sourceOf(ctx);
        const outcome = readWrite(ctx, input.key) as { requestId?: string | null } | null;
        return { value: { requestId: outcome?.requestId, destination: source?.provider === 'canopy.a3doc' ? sendDestination(ctx, source) : null } };
      }
      recordOutcome(ctx, input.key.slice('a3doc:failed:'.length), input.value);
      return { value: readWrite(ctx, input.key) };
    }
    // The same for a bucket: read before a delivery writes, and told how it went.
    if (input.key.startsWith(BUCKET_SEND_PREFIX)) {
      const fileId = input.key.slice(BUCKET_SEND_PREFIX.length);
      const told = input.value === undefined ? null : recordBucketOutcome(ctx, fileId, input.value);
      if (told?.error) uploadFailed(ctx, fileId, told.error, told.refused);
      return { value: readBucketSend(ctx, fileId) };
    }
    // A change asked of the source: read before a delivery makes it, and told how it went.
    if (input.key.startsWith(SOURCE_CHANGE_PREFIX)) {
      const id = input.key.slice(SOURCE_CHANGE_PREFIX.length);
      if (input.value === undefined) return { value: startChange(ctx, id) };
      recordChange(ctx, id, input.value);
      return { value: readChange(ctx, id) };
    }
    if (input.key === RENEWAL_KEY && input.value) return { value: claimRenewal(ctx, input.key, input.value) };
    if (input.key === SIGN_IN_KEY && input.value === undefined) return { value: signInMark(ctx) };
    // a3doc took the space's sign-in: what waited for one goes now.
    if (input.key === SIGN_IN_KEY && input.value === null) {
      if (input.uploadCustomerMark !== uploadCustomerOf(ctx)) return { value: signInMark(ctx) };
      ctx.sql.exec('DELETE FROM drive_source_writes WHERE key = ?', [SIGN_IN_KEY]);
      if (sourceOf(ctx)?.provider === 'canopy.a3doc') releaseWaiting(ctx, (id) => waitingSend(ctx, id));
      return { value: null };
    }
    if (input.value !== undefined && input.key.startsWith('a3doc:write:') && isSuperseded(ctx, input.key.slice('a3doc:write:'.length))) {
      throw substratError('conflict', 'this file has been asked for again since: the older request sends nothing');
    }
    if (input.value !== undefined) {
      const value = JSON.stringify(input.value);
      if (value.length > 64_000) throw substratError('validation_failed', 'source upload journal is too large');
      ctx.sql.exec('INSERT INTO drive_source_writes (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [input.key, value]);
    }
    const row = ctx.sql.query<{ value: string }>('SELECT value FROM drive_source_writes WHERE key = ?', [input.key])[0];
    return { value: row ? JSON.parse(row.value) as unknown : null };
  },
  'drive/land-source-change': async (ctx, input) => {
    const landed = await landSourceChange(ctx, fileSourceChange.parse(input));
    askForArrived(ctx, sourceOf(ctx));
    return landed;
  },
  'drive/receive-mail': (ctx, input) => landMailChange(ctx, input),
  'drive/mail-access': async (ctx) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage));
    const asked = ctx.platformRequests({ kind: MAIL_IN_ADDRESS_KIND, limit: 1 }).find(isPlatformRequest);
    // A space that mirrors a source has no folders of its own to file mail into.
    return { principal: ctx.principal, connected: !!sourceOf(ctx), pending: asked?.status === 'pending', error: asked?.status === 'failed' ? plainly(asked.lastError) : null, ...mailSummary(ctx) };
  },
  'drive/change-mail-address': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage));
    if (input.action !== 'revoke' && sourceOf(ctx)) throw substratError('conflict', 'This space mirrors a connected source, so it has no folders of its own to file mail into.');
    return { id: requestMailInAddressChange(ctx, input) };
  },
  'drive/get-source': async (ctx) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    // Only diagnostics: a report this version cannot read must not cost members the source itself.
    const source = sourceOf(ctx);
    const row = ctx.sql.query<{ value: string }>('SELECT value FROM drive_source_writes WHERE key = ?', [SYNC_REPORT_KEY])[0];
    const report = row ? sourceSyncReport.safeParse(parsedOrNull(row.value)) : null;
    // A sweep can finish after a rebind; its report describes the old source, so it is not this one's.
    const current = report?.success && report.data.connectionId === source?.connectionId && sameFolder(report.data.folder, source.folder);
    const asked = ctx.sql.query<{ value: string }>('SELECT value FROM drive_source_writes WHERE key = ?', [SIGN_IN_KEY])[0];
    const mark = asked ? sourceSignInMark.safeParse(parsedOrNull(asked.value)).data : undefined;
    const signIn = mark && mark.connectionId === source?.connectionId ? { reason: mark.reason, since: mark.since } : null;
    const waiting = source?.provider === 'canopy.a3doc' ? countWaiting(ctx) : 0;
    const refused = source ? folderNotices(ctx) : [];
    const readAt = source ? readDue(ctx).readAt : undefined;
    return { source, ...(readAt ? { readAt } : {}), ...(current ? { report: report.data } : {}), ...(signIn ? { signIn } : {}), ...(waiting ? { waiting } : {}), ...(refused.length ? { refused } : {}) };
  },
  'drive/source-access': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage));
    if (input.read && sourceOf(ctx)) putWrite(ctx, SOURCE_DUE_KEY, { ...readDue(ctx), token: ulid() });
    return { principal: ctx.principal, source: sourceOf(ctx), uploadCustomerMark: uploadCustomerOf(ctx) };
  },
  'drive/record-source': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage));
    return recordSource(ctx, input);
  },
  'drive/clear-source': async (ctx) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage));
    clearSource(ctx);
    return { ok: true as const };
  },
  'drive/request-space': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage));
    const previous = mySpaceRequests(ctx).find(request => provisionSiblingPayload.safeParse(request.payload).data?.slug === input.slug);
    if (previous && previous.status !== 'failed') return { id: previous.id, slug: input.slug, name: provisionSiblingPayload.parse(previous.payload).name };
    const payload = provisionSiblingPayload.parse(input);
    const id = ctx.requestPlatform({ kind: PROVISION_SIBLING_KIND, payload });
    return { id, slug: payload.slug, name: payload.name };
  },
  'drive/archive-space': async (ctx) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage));
    return { id: ctx.requestPlatform({ kind: ARCHIVE_SCOPE_KIND, payload: archiveScopePayload.parse({ scopeId: ctx.scopeId }) }) };
  },
  'drive/space-requests': async (ctx) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage));
    return { requests: mySpaceRequests(ctx).flatMap(request => {
      const payload = provisionSiblingPayload.safeParse(request.payload);
      return payload.success ? [{ id: request.id, slug: payload.data.slug, name: payload.data.name, status: request.status, error: request.lastError, requestedAt: request.requestedAt }] : [];
    }) };
  },
  'drive/list-plugins': async (ctx) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    const rows = ctx.sql.query<Omit<PluginRow,'source'>>('SELECT id, plugin_id, principal, manifest_json, enabled, updated_at, source_kind, source_ref, resolved, source_sha256, granted_capabilities, code_ref, used_for_json FROM drive_plugin_installs WHERE principal IN (?, ?) ORDER BY plugin_id LIMIT 100', [ctx.principal, 'space']);
    const valid = rows.filter(row => {try {return installedPluginManifest.safeParse(JSON.parse(row.manifest_json)).success;}catch{return false;}});
    // Installs saved before fingerprints were recorded have none; the client compares it with the bundled source.
    return {plugins: await Promise.all(valid.map(async row => row.source_sha256 ? row : {...row, source_sha256: await sourceDigest(
      ctx.sql.query<{source: string}>('SELECT source FROM drive_plugin_installs WHERE id = ?', [row.id])[0]?.source ?? '')}))};
  },
  'drive/plugin-source': async (ctx,input) => {
    const row=await pluginForMutation(ctx,input.id,false);
    if(row.updated_at!==input.revision)throw substratError('conflict','This plugin changed. Reload the plugin list.');
    installedPluginManifest.parse(JSON.parse(row.manifest_json));
    return {...row,source_sha256:row.source_sha256 || await sourceDigest(row.source)};
  },
  'drive/save-plugin': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    if (input.forSpace) assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage));
    const manifest = installedPluginManifest.parse(input.manifest), principal = input.forSpace ? 'space' : ctx.principal;
    const previous = ctx.sql.query<PluginRow>('SELECT * FROM drive_plugin_installs WHERE principal = ? AND plugin_id = ?', [principal, manifest.id])[0];
    if ((previous?.updated_at ?? null) !== input.expectedRevision) throw substratError('conflict', 'This plugin changed. Reload before replacing it.');
    const nextCaps = capabilityKeys(manifest.capabilities);
    const oldCaps = previous ? capabilityKeys(JSON.parse(previous.granted_capabilities) as {kind:string;hosts?:string[]}[]) : [];
    // Once per viewer: a first install is asked about when it wants the network, a later version when it wants more than before.
    const asks = previous ? nextCaps.some(cap => !oldCaps.includes(cap)) : manifest.capabilities.some(cap => cap.kind === 'net:fetch');
    if(asks && JSON.stringify(capabilityKeys(input.acceptCapabilities ?? [])) !== JSON.stringify(nextCaps)) throw substratError('conflict', previous ? 'Approve the complete new capability set before widening plugin access.' : 'Approve everything the viewer asks for before it is added.');
    const bytes=new pluginWeb.TextEncoder().encode(input.source).length;
    const used=ctx.sql.query<{n:number}>('SELECT COALESCE(SUM(length(CAST(source AS BLOB))),0) AS n FROM drive_plugin_installs')[0]!.n;
    if(bytes>256000 || used - (previous ? new pluginWeb.TextEncoder().encode(previous.source).length : 0) + bytes > 5000000) throw substratError('conflict','Plugin source storage is limited to 256 KB per install and 5 MB per space.');
    const count = ctx.sql.query<{n: number}>('SELECT count(*) AS n FROM drive_plugin_installs WHERE principal = ?', [principal])[0]!.n;
    if (!previous && count >= 40) throw substratError('conflict', 'Uninstall a plugin before installing another (40 per person or space).');
    const row: PluginRow = {id: previous?.id ?? ulid(), plugin_id: manifest.id, principal, manifest_json: JSON.stringify(manifest), source: input.source, enabled: previous?.enabled ?? 1, updated_at: ulid(), source_kind: input.provenance?.kind ?? 'inline', source_ref: input.provenance?.ref ?? 'Client-supplied JavaScript', resolved: input.provenance?.resolved ?? '', source_sha256: await sourceDigest(input.source), granted_capabilities: JSON.stringify(manifest.capabilities), code_ref: null, used_for_json: previous?.used_for_json ?? '[]'};
    writePlugin(ctx, row);
    ctx.emit({type: 'drive.plugin-saved', schemaVersion: 1, entity: {entityType: 'plugin_install', entityId: row.id}, piiClass: 'none', payload: {pluginId: manifest.id}});
    return row;
  },
  'drive/keep-viewer': async (ctx, input) => {
    // Keeping bytes in a space takes what keeping a file there does.
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const manifest = installedPluginManifest.parse(input.manifest);
    const previous = ctx.sql.query<PluginRow>('SELECT * FROM drive_plugin_installs WHERE principal = ? AND plugin_id = ?', [ctx.principal, manifest.id])[0];
    if ((previous?.updated_at ?? null) !== input.expectedRevision) throw substratError('conflict', 'This viewer changed. Reload before replacing it.');
    if (previous ? previous.id !== input.id : ctx.sql.query('SELECT 1 FROM drive_plugin_installs WHERE id = ?', [input.id]).length)
      throw substratError('conflict', 'This viewer is kept under another id.');
    // Saving is the one thing that may be left out: without it the viewer still shows files.
    const saves = input.acceptCapabilities.some((c) => c.kind === 'item:write');
    const granted = manifest.capabilities.filter((c) => c.kind !== 'item:write' || saves);
    if (JSON.stringify(capabilityKeys(input.acceptCapabilities)) !== JSON.stringify(capabilityKeys(granted))) throw substratError('conflict', 'Approve everything the viewer asks for before it is added.');
    const count = ctx.sql.query<{n: number}>('SELECT count(*) AS n FROM drive_plugin_installs WHERE principal = ?', [ctx.principal])[0]!.n;
    if (!previous && count >= 40) throw substratError('conflict', 'Remove a viewer before adding another (40 per person in a space).');
    const code = ctx.sql.query<{ entity_type: string; entity_id: string; size: number }>('SELECT entity_type, entity_id, size FROM _substrat_attachments WHERE id = ?', [input.codeRef])[0];
    if (!code || code.entity_type !== 'plugin_install' || code.entity_id !== input.id) throw substratError('not_found', 'The code of this viewer is not stored on it.');
    if (code.size < 1 || code.size > MAX_VIEWER_BYTES) throw substratError('validation_failed', 'A viewer may be up to 5 MB.');
    const row: PluginRow = {
      id: input.id, plugin_id: manifest.id, principal: ctx.principal, manifest_json: JSON.stringify(manifest), source: '', enabled: previous?.enabled ?? 1, updated_at: ulid(),
      source_kind: input.provenance?.kind ?? 'inline', source_ref: input.provenance?.ref ?? 'A file you chose', resolved: input.provenance?.resolved ?? '',
      source_sha256: input.sha256, granted_capabilities: JSON.stringify(granted), code_ref: input.codeRef, used_for_json: previous?.used_for_json ?? '[]',
    };
    writePlugin(ctx, row);
    ctx.emit({type: 'drive.plugin-saved', schemaVersion: 1, entity: {entityType: 'plugin_install', entityId: row.id}, piiClass: 'none', payload: {pluginId: manifest.id}});
    return row;
  },
  'drive/use-viewer': async (ctx, input) => {
    const row = await pluginForMutation(ctx, input.id);
    const kinds = [...new Set(input.kinds)].sort();
    if (input.maySave !== undefined) {
      const save = (JSON.parse(row.manifest_json) as { capabilities: { kind: string }[] }).capabilities.filter((c) => c.kind === 'item:write');
      if (input.maySave && !save.length) throw substratError('conflict', 'This viewer does not ask to save files.');
      const others = (JSON.parse(row.granted_capabilities) as { kind: string }[]).filter((c) => c.kind !== 'item:write');
      ctx.sql.exec('UPDATE drive_plugin_installs SET granted_capabilities = ? WHERE id = ?', [JSON.stringify(input.maySave ? [...others, ...save] : others), row.id]);
    }
    // One viewer for a kind, so choosing this one takes the kind from whichever had it.
    for (const other of ctx.sql.query<{ id: string; used_for_json: string }>('SELECT id, used_for_json FROM drive_plugin_installs WHERE principal = ? AND id <> ?', [row.principal, row.id])) {
      const had = JSON.parse(other.used_for_json) as string[];
      const left = had.filter((kind) => !kinds.includes(kind));
      if (left.length < had.length) ctx.sql.exec('UPDATE drive_plugin_installs SET used_for_json = ? WHERE id = ?', [JSON.stringify(left), other.id]);
    }
    // The revision stays: what it is used for is no change of the viewer itself.
    ctx.sql.exec('UPDATE drive_plugin_installs SET used_for_json = ? WHERE id = ?', [JSON.stringify(kinds), row.id]);
    ctx.emit({type: 'drive.plugin-saved', schemaVersion: 1, entity: {entityType: 'plugin_install', entityId: row.id}, piiClass: 'none', payload: {pluginId: row.plugin_id}});
    return { id: row.id, kinds };
  },
  'drive/toggle-plugin': async (ctx, input) => {
    const row = await pluginForMutation(ctx, input.id);
    row.enabled = input.enabled ? 1 : 0; row.updated_at = ulid();
    ctx.sql.exec('UPDATE drive_plugin_installs SET enabled = ?, updated_at = ? WHERE id = ?', [row.enabled, row.updated_at, row.id]);
    ctx.emit({type: 'drive.plugin-saved', schemaVersion: 1, entity: {entityType: 'plugin_install', entityId: row.id}, piiClass: 'none', payload: {pluginId: row.plugin_id}});
    return row;
  },
  'drive/remove-plugin': async (ctx, input) => {
    const row = await pluginForMutation(ctx, input.id);
    ctx.sql.exec('DELETE FROM drive_plugin_installs WHERE id = ?', [row.id]);
    ctx.emit({type: 'drive.plugin-removed', schemaVersion: 1, entity: {entityType: 'plugin_install', entityId: row.id}, piiClass: 'none', payload: {pluginId: row.plugin_id}});
    return {id: row.id};
  },
  'drive/changes': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    const limit = input.limit ?? 50;
    const placeholders = MIRROR_CHANGE_TYPES.map(() => '?').join(', ');
    // The extra row answers hasMore without returning an event we have not scanned.
    // `id` is the spine's monotonic ULID and survives scope restore; a timestamp
    // cursor would drop events emitted by the same invocation.
    const events = ctx.sql.query<MirrorChangeEvent>(
      `SELECT id, type, entity_type, entity_id FROM _substrat_outbox ` +
        `WHERE type IN (${placeholders})` +
        (input.after ? ' AND id > ?' : '') +
        ' ORDER BY id LIMIT ?',
      [...MIRROR_CHANGE_TYPES, ...(input.after ? [input.after] : []), limit + 1],
    );
    const page = events.slice(0, limit);
    const changes: (
      | { id: string; type: string; entityType: 'file'; entityId: string; file: FileRow | null }
      | { id: string; type: string; entityType: 'folder'; entityId: string; folder: FolderRow | null }
    )[] = [];
    for (const event of page) {
      if (event.entity_type === 'file') {
        if (!(await driveCheck(ctx, DRIVE_PERM.read, fileRef(event.entity_id))).allowed) continue;
        const file = ctx.sql.query<FileRow>('SELECT * FROM drive_files WHERE id = ?', [event.entity_id])[0];
        changes.push({
          id: event.id, type: event.type, entityType: 'file', entityId: event.entity_id,
          file: file?.state === 'live' ? file : null,
        });
      } else if (event.entity_type === 'folder') {
        const folder = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [event.entity_id])[0];
        if (!(folder ? await driveCheck(ctx, DRIVE_PERM.read, folderRef(event.entity_id)) : await goneFolderSeen(ctx, event.entity_id)).allowed) continue;
        changes.push({
          id: event.id, type: event.type, entityType: 'folder', entityId: event.entity_id,
          folder: folder ?? null,
        });
      }
    }
    const hasMore = events.length > limit;
    return {
      changes,
      cursor: page.at(-1)?.id ?? input.after ?? null,
      hasMore,
      viewer: ctx.principal,
      reset: cursorLost(ctx, input.after),
      // Once the page reaches now: what a copy that followed this far should hold, so that one which
      // still holds what the caller may no longer see, and was told nothing of it, can tell.
      ...(hasMore ? {} : { holds: await holdsFor(ctx, await hiddenFolders(ctx)) }),
    };
  },

  'drive/list-folder': async (ctx, input) => {
    // The declaration names the permission; the handler still asks the checker.
    // That split is the conversion of `authz.ts`: canopy's `pathRole(space, path)`
    // walked ancestors itself, and this walks the declared parent edge instead —
    // one call, and the answer carries its own `explain`.
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, folderRef(input.folderId)));
    if (input.by) return withListed(ctx, listBy(ctx, input, input.by));
    if (input.names && (input.sort ?? 'name') === 'name') return withListed(ctx, listBy(ctx, input, input.names));
    // The kernel composes the walk from `paged.over` — the sort vocabulary, the
    // keyset comparison and the index behind them are one declared thing. What is
    // left to the handler is the filter that says which folder.
    // `state: 'live'` is what keeps trashed files out of the drive's hot listing.
    return withListed(ctx, ctx.page<FileRow>('file', {
      ...input,
      filters: { folder_id: input.folderId, state: 'live' },
    }) as Page<FileRow>);
  },

  'drive/create-folder': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, folderRef(input.parentId)));
    const parent = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [
      input.parentId,
    ])[0];
    if (!parent) throw substratError('not_found', `folder not found: ${input.parentId}`);
    const source = sourceOf(ctx);
    if (!source) return insertFolder(ctx, parent, input.name);
    const change = askForChange(ctx, source, { op: 'create-folder', parent, name: input.name })!;
    // Made here already, with the storage told afterwards.
    if (change.entityId) return { ...ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [change.entityId])[0]!, change };
    // No folder yet, so this id is the request's: the folder gets its own once the source has made it.
    return { id: change.id, parent_id: parent.id, path: parent.path ? `${parent.path}/${change.name}` : change.name, name: change.name, created_at: change.at, created_by: ctx.principal, change };
  },

  'drive/ensure-folder-path': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, folderRef(input.parentId)));
    const start = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [input.parentId])[0];
    if (!start) throw substratError('not_found', `folder not found: ${input.parentId}`);
    let at: FolderRow = start;
    const levels = input.path.split('/').map((level) => level.trim()).filter(Boolean);
    for (const level of levels) {
      if (!segment.safeParse(level).success || level === '.' || level === '..') throw substratError('validation_failed', `'${level}' is not a folder name`);
    }
    for (const name of levels) {
      const path: string = at.path === '' ? name : `${at.path}/${name}`;
      const there: FolderRow | undefined = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE path = ?', [path])[0];
      if (there) { at = there; continue; }
      // Some sources can't make folders, but their folder at this path takes this one up when it lands.
      const source = sourceOf(ctx);
      if (source && !(source.canUpload && connectorOf(source.provider).uploads?.adoptsFolders)) refuseInConnected(ctx, sourceAbilities(source).createFolder ? 'create missing folders along the way' : 'create folders');
      at = insertFolder(ctx, at, name);
    }
    // Where the caller is about to write: the folder it ends at may carry a narrower share.
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, folderRef(at.id)));
    return at;
  },

  'drive/ensure-file': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, folderRef(input.folderId)));
    if (!ctx.sql.query<FolderRow>('SELECT id FROM drive_folders WHERE id = ?', [input.folderId])[0]) {
      throw substratError('not_found', `folder not found: ${input.folderId}`);
    }

    // Create-or-return, keyed by (folder, name) — the same identity the UNIQUE index
    // has, so writing the same name twice is a new VERSION of one file rather than a
    // second file. Idempotent, because the upload that follows it may be retried.
    const source = sourceOf(ctx);
    const compose = !!source && !!connectorOf(source.provider).uploads?.composeNames;
    const named = (name: string) => ctx.sql.query<FileRow>('SELECT * FROM drive_files WHERE folder_id = ? AND name = ?', [input.folderId, name])[0];
    const existing = named(input.name) ?? (compose ? named(input.name.normalize('NFC')) ?? named(input.name.normalize('NFD')) : undefined);
    // A trashed row still holds the name — the UNIQUE index does not care about state
    // — so writing over it would either resurrect it silently or fail on the insert.
    // Say which it is instead: the name is taken by something in the trash, and the
    // caller can restore it or pick another name.
    if (existing?.state === 'trashed') {
      throw substratError(
        'conflict',
        `a trashed file holds the name '${input.name}' — restore it or choose another name`,
      );
    }
    if (existing) return existing;
    if (source && !sourceAbilities(source).upload) throw substratError('forbidden', connectorOf(source.provider).says.noUploads);
    if (source) {
      const folder = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [input.folderId])[0]!;
      refuseWhileChanging(ctx, folder.path ? `${folder.path}/${input.name}` : input.name);
    }

    const now = ctx.now();
    const row: FileRow = {
      id: ulid(),
      folder_id: input.folderId,
      name: compose ? input.name.normalize('NFC') : input.name,
      current_version_id: null,
      created_at: now,
      updated_at: now,
      state: 'live',
      deleted_at: null,
      suggested_name: null,
      suggested_version_id: null,
      pinned_name: null,
      original_name: null,
    };
    ctx.sql.exec(
      'INSERT INTO drive_files (id, folder_id, name, current_version_id, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, NULL)',
      [row.id, row.folder_id, row.name, null, row.created_at, row.updated_at],
    );
    ctx.link(fileRef(row.id), folderRef(row.folder_id));
    ctx.emit({
      type: 'drive.file-created',
      schemaVersion: 1,
      entity: { entityType: 'file', entityId: row.id },
      piiClass: 'none',
      payload: { id: row.id, folder_id: row.folder_id },
    });
    return row;
  },

  'drive/open-from-source': openFromSource,
  'drive/start-direct-upload': startDirectUpload,
  'drive/direct-upload-parts': continueDirectUpload('parts'),
  'drive/direct-upload-status': continueDirectUpload('status'),
  'drive/finish-direct-upload': continueDirectUpload('complete'),
  'drive/abort-direct-upload': continueDirectUpload('abort'),

  'drive/record-version': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, fileRef(input.fileId)));
    const file = ctx.sql.query<FileRow>('SELECT * FROM drive_files WHERE id = ?', [input.fileId])[0];
    if (!file) throw substratError('not_found', `file not found: ${input.fileId}`);
    // Writing to something in the trash is refused rather than silently resurrecting
    // it. This update used to clear `deleted_at` — harmless before trash existed, and
    // afterwards a way to leave `state = 'trashed'` with no timestamp beside it, which
    // is a row no read expects.
    if (file.state !== 'live') {
      throw substratError('conflict', `this file is in the trash — restore it before writing to it`);
    }

    if (input.expectedCurrentVersion !== undefined && input.expectedCurrentVersion !== file.current_version_id) {
      throw substratError('conflict', 'file changed — reload before saving');
    }
    // "Only if it has no content yet" is not met by a file whose content is at the source alone.
    if (input.expectedCurrentVersion === null && contentAtSource(ctx, file)) {
      throw substratError('conflict', `'${file.name}' already exists here: its content is on the connected storage, not in Canopy`);
    }
    // Some sources keep a document as it was sent, so only a new file's first bytes can go to them.
    const source = sourceOf(ctx), uploads = source && connectorOf(source.provider).uploads;
    if (file.current_version_id && source && !uploads?.newVersions) refuseInConnected(ctx, 'replace a document');

    // One location, guaranteed by the declaration's discriminated union: the columns
    // the other source would use stay null because there is nothing to read them
    // from, not because a check remembered to blank them.
    const loc = input.location;

    /**
     * A blob version is verified against the attachment, never taken on the caller's
     * word. This operation carries a URL, so "the worker route always passes what it
     * just uploaded" is not a property of the system — it is a property of one caller.
     *
     * Two things are checked here and they fail differently on purpose: an id naming
     * no attachment is `not_found`, and an id naming an attachment on ANOTHER file is
     * refused outright. Without the second, a writer could point their file at someone
     * else's bytes; the attachment surface would still gate the read by the owning
     * entity, so nothing leaks, but the version chain would be a record of something
     * that never happened.
     *
     * `size` and `mime` then come from the row rather than the request — a version
     * cannot describe the bytes as something they are not.
     */
    let mime: string;
    let size: number;
    if (loc.source === 'blob') {
      const attachment = ctx.sql.query<{ entity_id: string; content_type: string; size: number }>(
        `SELECT entity_id, content_type, size FROM _substrat_attachments
         WHERE id = ? AND entity_type = 'file'`,
        [loc.blobRef],
      )[0] ?? landedMailAttachment(ctx, file.id, loc.blobRef);
      if (!attachment) throw substratError('not_found', `no attachment: ${loc.blobRef}`);
      if (attachment.entity_id !== file.id) {
        throw substratError(
          'validation_failed',
          `attachment ${loc.blobRef} belongs to another file — a version names bytes uploaded against its own file`,
        );
      }
      mime = attachment.content_type;
      size = attachment.size;
    } else {
      mime = loc.mime;
      size = loc.size;
    }

    const now = ctx.now();
    const version: VersionRow = {
      id: ulid(),
      file_id: file.id,
      source: loc.source,
      keep: 0,
      blob_ref: loc.source === 'blob' ? loc.blobRef : null,
      external_key: loc.source === 'external' ? loc.externalKey : null,
      etag: loc.source === 'external' ? (loc.etag ?? null) : null,
      mime,
      size,
      created_at: now,
      created_by: ctx.principal,
    };
    ctx.sql.exec(
      'INSERT INTO drive_file_versions (id, file_id, source, blob_ref, external_key, etag, mime, size, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        version.id,
        version.file_id,
        version.source,
        version.blob_ref,
        version.external_key,
        version.etag,
        version.mime,
        version.size,
        version.created_at,
        version.created_by,
      ],
    );
    ctx.link(versionRef(version.id), fileRef(file.id));
    ctx.sql.exec(
      'UPDATE drive_files SET current_version_id = ?, updated_at = ? WHERE id = ?',
      [version.id, now, file.id],
    );

    const written: FileRow = { ...file, current_version_id: version.id, updated_at: now };
    queueArrival(ctx, file.id, version.id, ctx.principal);
    ctx.emit({
      type: 'drive.file-written',
      schemaVersion: 1,
      entity: { entityType: 'file', entityId: written.id },
      piiClass: 'none',
      payload: { id: written.id, folder_id: written.folder_id, current_version_id: version.id },
    });
    // In the same transaction, so a version this space accepted is never left behind unsent.
    if (source && version.blob_ref && uploads?.when === 'with-version') {
      sendToBucket(ctx, written, source.connectionId);
      return { ...written, queuedFor: source.provider };
    }
    return written;
  },

  'drive/get-file': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, fileRef(input.fileId)));
    const file = liveFile(ctx, input.fileId);
    const version = file.current_version_id
      ? (ctx.sql.query<VersionRow>('SELECT * FROM drive_file_versions WHERE id = ?', [
          file.current_version_id,
        ])[0] ?? null)
      : null;
    return { file, version, canWrite: (await driveCheck(ctx, DRIVE_PERM.write, fileRef(file.id))).allowed };
  },

  'drive/rename-file': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, fileRef(input.fileId)));
    // Through `liveFile`, so renaming something in the trash is `not_found` like every
    // other read of it. `restore-file` stays the only write that reaches through.
    const file = liveFile(ctx, input.fileId);
    if (file.name === input.name) return file;
    const source = sourceOf(ctx);
    if (source) return { ...file, change: askForChange(ctx, source, { op: 'rename', kind: 'file', id: file.id, name: input.name })! };

    const taken = ctx.sql.query<{ id: string }>(
      'SELECT id FROM drive_files WHERE folder_id = ? AND name = ? AND id != ?',
      [file.folder_id, input.name, file.id],
    )[0];
    if (taken) throw substratError('conflict', `this folder already has a '${input.name}'`);

    const now = ctx.now();
    // The name it arrived with is kept the first time a person changes it, and the name they
    // typed is pinned: a suggestion describes what the file is, but it never outranks a choice.
    const first = file.original_name ?? file.name;
    // Renamed back to where it started: there is no other original to remember.
    const originalName = first === input.name ? null : first;
    ctx.sql.exec('UPDATE drive_files SET name = ?, original_name = ?, pinned_name = ?, updated_at = ? WHERE id = ?', [
      input.name,
      originalName,
      input.name,
      now,
      file.id,
    ]);
    const renamed: FileRow = { ...file, name: input.name, original_name: originalName, pinned_name: input.name, updated_at: now };
    ctx.emit({
      type: 'drive.file-renamed',
      schemaVersion: 1,
      entity: { entityType: 'file', entityId: renamed.id },
      piiClass: 'none',
      payload: { id: renamed.id, folder_id: renamed.folder_id, name: renamed.name },
    });
    return renamed;
  },

  'drive/set-file-name': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, fileRef(input.fileId)));
    // Not refused in a connected space: the file's own name is untouched, which is the point.
    const file = liveFile(ctx, input.fileId);
    if (input.expectedVersionId !== undefined && input.expectedVersionId !== file.current_version_id) {
      throw substratError('conflict', 'file content changed — this name describes an older version');
    }
    const next: FileRow = input.source === 'ai'
      // The AI's name is a suggestion about the version it read; a pin beside it stands.
      ? { ...file, suggested_name: input.name, suggested_version_id: input.name === null ? null : file.current_version_id }
      // A person's, as typed: pinning the file's own name is "keep it", which no later suggestion overrides.
      : { ...file, pinned_name: input.name };
    if (next.suggested_name === file.suggested_name && next.suggested_version_id === file.suggested_version_id
      && next.pinned_name === file.pinned_name) return { fileId: file.id, file, changed: false };
    ctx.sql.exec('UPDATE drive_files SET suggested_name = ?, suggested_version_id = ?, pinned_name = ? WHERE id = ?',
      [next.suggested_name, next.suggested_version_id, next.pinned_name, file.id]);
    ctx.emit({ type: 'drive.file-named', schemaVersion: 1, entity: fileRef(file.id), piiClass: 'none', payload: { fileId: file.id } });
    return { fileId: file.id, file: next, changed: true };
  },

  'drive/rename-folder': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, folderRef(input.folderId)));
    const folder = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [
      input.folderId,
    ])[0];
    if (!folder) throw substratError('not_found', `folder not found: ${input.folderId}`);
    if (folder.id === ROOT_FOLDER_ID) {
      throw substratError('validation_failed', 'the root folder has no name to change');
    }
    if (folder.name === input.name) return folder;
    const source = sourceOf(ctx);
    if (source) return sentOrMade(ctx, folder, askForChange(ctx, source, { op: 'rename', kind: 'folder', id: folder.id, name: input.name }));

    const parent = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [folder.parent_id])[0];
    return renameFolder(ctx, folder, parent, input.name);
  },

  'drive/move-file': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, folderRef(input.folderId)));
    const file = liveFile(ctx, input.fileId);
    // Moving something OUT of a folder is a write to that folder too, and the declaration
    // can only narrow onto one entity. The destination is the declared one because it is
    // the permission a caller is most likely to lack.
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, folderRef(file.folder_id)));
    const source = sourceOf(ctx);
    if (!sourceAbilities(source).move) refuseInConnected(ctx, 'move documents');
    if (file.folder_id === input.folderId) return file;

    const to = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [input.folderId])[0];
    if (!to) throw substratError('not_found', `folder not found: ${input.folderId}`);
    if (source) return { ...file, change: askForChange(ctx, source, { op: 'move', kind: 'file', id: file.id, to })! };
    // Every state, not just live: `(folder_id, name)` is unique regardless, so a trashed
    // file in the destination still holds the name. Filtering to live rows passed this
    // check and then hit the UNIQUE constraint — a raw database error where the caller
    // should get a `conflict` saying which of the two cases it is. Same rule and same two
    // messages as `ensure-file`.
    const taken = ctx.sql.query<{ id: string; state: string }>(
      'SELECT id, state FROM drive_files WHERE folder_id = ? AND name = ?',
      [input.folderId, file.name],
    )[0];
    if (taken) {
      throw substratError(
        'conflict',
        taken.state === 'trashed'
          ? `a trashed file in that folder holds the name '${file.name}' — restore it or rename this one`
          : `that folder already has a '${file.name}'`,
      );
    }

    const now = ctx.now();
    ctx.sql.exec('UPDATE drive_files SET folder_id = ?, updated_at = ? WHERE id = ?', [
      input.folderId,
      now,
      file.id,
    ]);
    // The edge, atomically. This is what makes access follow: a grant above the old folder
    // stops reaching the file here, one above the new folder starts, and the kernel
    // tombstones the old edge and records `entity.relinked` on the file's timeline.
    ctx.relink(fileRef(file.id), folderRef(file.folder_id), folderRef(input.folderId));

    const moved: FileRow = { ...file, folder_id: input.folderId, updated_at: now };
    ctx.emit({
      type: 'drive.file-moved',
      schemaVersion: 1,
      entity: { entityType: 'file', entityId: moved.id },
      piiClass: 'none',
      payload: { id: moved.id, folder_id: moved.folder_id },
    });
    return moved;
  },

  'drive/move-folder': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, folderRef(input.parentId)));
    const source = sourceOf(ctx);
    if (!sourceAbilities(source).move) refuseInConnected(ctx, 'move folders');
    const folder = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [
      input.folderId,
    ])[0];
    if (!folder) throw substratError('not_found', `folder not found: ${input.folderId}`);
    if (folder.id === ROOT_FOLDER_ID) {
      throw substratError('validation_failed', 'the root folder has nowhere to go');
    }
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, folderRef(folder.parent_id)));
    // And the folder itself: a restricted folder's parent is an ordinary one.
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, folderRef(folder.id)));
    if (folder.parent_id === input.parentId) return folder;

    const parent = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [
      input.parentId,
    ])[0];
    if (!parent) throw substratError('not_found', `folder not found: ${input.parentId}`);
    // Restricted folders do not nest. Only someone who sees both can get here: writing into one takes seeing it.
    if (restrictedAbove(ctx, folderRef(parent.id)) && ctx.sql.query(RESTRICTED_WITHIN, [folder.path, folder.path, folder.path]).length) {
      throw substratError('conflict', 'A folder only the space\'s owners see cannot go inside another one.');
    }
    if (source) return sentOrMade(ctx, folder, askForChange(ctx, source, { op: 'move', kind: 'folder', id: folder.id, to: parent }));

    return moveFolder(ctx, folder, parent);
  },

  'drive/trash-file': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, fileRef(input.fileId)));
    const file = ctx.sql.query<FileRow>('SELECT * FROM drive_files WHERE id = ?', [input.fileId])[0];
    if (!file) throw substratError('not_found', `file not found: ${input.fileId}`);
    if (file.state === 'trashed') return file;
    const source = sourceOf(ctx);
    if (source) {
      const change = askForChange(ctx, source, { op: 'delete', kind: 'file', id: file.id, confirm: input.confirm });
      if (change) return { ...file, change };
      trashHere(ctx, file.id);
      return ctx.sql.query<FileRow>('SELECT * FROM drive_files WHERE id = ?', [file.id])[0]!;
    }

    // Both columns, in one statement: `state` is what reads filter on and
    // `deleted_at` is when it happened, and a row where they disagree is a row no
    // read expects. Nothing else writes either one.
    const now = ctx.now();
    ctx.sql.exec(
      "UPDATE drive_files SET state = 'trashed', deleted_at = ?, updated_at = ? WHERE id = ?",
      [now, now, file.id],
    );
    const trashed: FileRow = { ...file, state: 'trashed', deleted_at: now, updated_at: now };
    ctx.emit({
      type: 'drive.file-trashed',
      schemaVersion: 1,
      entity: { entityType: 'file', entityId: trashed.id },
      piiClass: 'none',
      payload: { id: trashed.id, folder_id: trashed.folder_id },
    });
    return trashed;
  },

  'drive/delete-folder': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, folderRef(input.folderId)));
    const folder = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [input.folderId])[0];
    if (!folder) throw substratError('not_found', `folder not found: ${input.folderId}`);
    if (folder.id === ROOT_FOLDER_ID) throw substratError('validation_failed', 'the root folder cannot be deleted');
    // It would take a folder with it that the caller may not see. Said without naming it.
    if (hiddenWithin(await hiddenFolders(ctx), folder.path)) throw substratError('forbidden', 'Only the space\'s owners can delete this folder.');
    const source = sourceOf(ctx);
    if (!source) throw substratError('conflict', 'this space is not connected to a source: move the files in the folder to the trash instead');
    // Gone from the storage already, and kept here for its deleted files only: said as it is, not as a fault.
    const kept = input.confirm === DELETE_CONFIRMED ? keptHere(ctx, folder.id) : null;
    if (kept) return { id: folder.id, kept };
    const change = askForChange(ctx, source, { op: 'delete', kind: 'folder', id: folder.id, confirm: input.confirm, seen: input.seen });
    return { id: folder.id, ...(change ? { change } : {}) };
  },

  'drive/folder-contents': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, folderRef(input.folderId)));
    const folder = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [input.folderId])[0];
    if (!folder) throw substratError('not_found', `folder not found: ${input.folderId}`);
    const { files, folders, copies, objects, here, seen } = folderContents(ctx, folder.path, await hiddenFolders(ctx));
    return { files, folders, copies, objects, here, seen };
  },

  'drive/source-changes': async (ctx) => {
    // Reading the space is a shortcut only while nothing in it is hidden from the caller.
    const changes: SourceChange[] = [], all = (await driveCheck(ctx, DRIVE_PERM.read)).allowed && !(await hiddenFolders(ctx)).length;
    const readable = async (ref: ReturnType<typeof folderRef | typeof fileRef>) => all || (await driveCheck(ctx, DRIVE_PERM.read, ref)).allowed;
    for (const change of listChanges(ctx)) {
      if (!(await readable(changedRef(change)))) continue;
      // A reason may name what is in the folder it is in, or in the one it was to go to.
      const to = !change.toParentId || (await readable(folderRef(change.toParentId)));
      const from = await readable(folderRef(change.parentId)), told = to && from;
      // A hidden origin is named by a folder the caller reads: where it was going, or where it is now
      // (a readable file or folder sits in a readable folder, since restricted folders do not nest).
      const parentId = from ? change.parentId : to && change.toParentId ? change.toParentId : holderOf(ctx, change);
      changes.push(told ? change : { ...change, parentId, toParentId: to ? change.toParentId : null, error: change.error && 'The storage did not make this change.', taken: false });
    }
    return { changes };
  },

  'drive/answer-source-change': async (ctx, input): Promise<{ change: SourceChange | null }> => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, changedRef(changeById(ctx, input.changeId))));
    const { change, drop } = takeChange(ctx, input.changeId, input.answer);
    drop();
    if (input.answer === 'dismiss') return { change: null };
    // Another person may have added to it since it was confirmed, and a delete takes that too.
    if (change.op === 'delete' && change.kind === 'folder') {
      refuseUnconfirmed(input.confirm);
      if (!input.seen) throw substratError('precondition_failed', `Nothing was deleted. Look at what '${change.name}' holds now, then confirm again.`);
    }
    // Asked as if for the first time: the file or folder may have moved, and so may the caller's access.
    const id = change.entityId!, file = change.kind === 'file', name = input.name ?? change.newName ?? change.name;
    // A folder that is here already: only the storage is asked again, or it gets another name.
    if (change.op === 'create-folder' && change.entityId && (!input.name || input.name.trim() === change.name)) {
      const folder = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [id])[0];
      if (folder) refuseWhileChanging(ctx, folder.path);
      return { change: makeAtSource(ctx, sourceOf(ctx)!, id) };
    }
    const again: unknown = change.op === 'create-folder' && change.entityId ? operations['drive/rename-folder'](ctx, { folderId: id, name })
      : change.op === 'create-folder' ? operations['drive/create-folder'](ctx, { parentId: change.parentId, name })
      : change.op === 'rename' ? (file ? operations['drive/rename-file'](ctx, { fileId: id, name }) : operations['drive/rename-folder'](ctx, { folderId: id, name }))
        : change.op === 'move' ? (file ? operations['drive/move-file'](ctx, { fileId: id, folderId: change.toParentId! }) : operations['drive/move-folder'](ctx, { folderId: id, parentId: change.toParentId! }))
          : file ? operations['drive/trash-file'](ctx, { fileId: id, confirm: input.confirm }) : operations['drive/delete-folder'](ctx, { folderId: id, confirm: input.confirm, seen: input.seen });
    return { change: ((await again) as { change?: SourceChange }).change ?? null };
  },

  'drive/restore-file': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, fileRef(input.fileId)));
    const file = ctx.sql.query<FileRow>('SELECT * FROM drive_files WHERE id = ?', [input.fileId])[0];
    if (!file) throw substratError('not_found', `file not found: ${input.fileId}`);
    if (file.state === 'live') return file;
    // A source's own delete trashed it; bringing it back here would show what a3doc no longer has.
    refuseInConnected(ctx, 'restore what it removed');

    /**
     * No uniqueness check here, and that is a consequence rather than an omission: a
     * trashed file KEEPS its name. `(folder_id, name)` is unique regardless of state,
     * so both ways in — `ensure-file` and `rename-file` — refuse a name the trash
     * holds, and nothing can have taken it while this sat there. A restore therefore
     * cannot conflict, and a check for it would be unreachable code with a test that
     * cannot be written.
     *
     * The alternative — freeing the name on trash, so a new file may reuse it — needs
     * the uniqueness to become partial (`WHERE state = 'live'`), which contradicts the
     * `key: ['folder_id', 'name']` the model declares. Worth doing if the product wants
     * it; it is a model change, not a branch here.
     */
    const now = ctx.now();
    ctx.sql.exec(
      "UPDATE drive_files SET state = 'live', deleted_at = NULL, updated_at = ? WHERE id = ?",
      [now, file.id],
    );
    const restored: FileRow = { ...file, state: 'live', deleted_at: null, updated_at: now };
    ctx.emit({
      type: 'drive.file-restored',
      schemaVersion: 1,
      entity: { entityType: 'file', entityId: restored.id },
      piiClass: 'none',
      payload: { id: restored.id, folder_id: restored.folder_id },
    });
    return restored;
  },

  'drive/list-trash': async (ctx, input) => {
    // Scope-wide, so there is no folder to check against up front: what a caller may
    // see is decided per row by the checker. Over-fetch, because the filter runs after
    // the walk and a page filtered afterwards returns fewer than it asked for.
    const limit = input.limit ?? 50;
    const scan = limit * 4;
    // A file whose content was only ever at the source went with it there: the trash holds nothing of it.
    const kept = sourceOf(ctx) ? "state = 'trashed' AND current_version_id IS NOT NULL" : "state = 'trashed'";
    const rows = input.cursor
      ? ctx.sql.query<FileRow>(
          `SELECT * FROM drive_files WHERE ${kept} AND id > ? ORDER BY id LIMIT ?`,
          [input.cursor, scan],
        )
      : ctx.sql.query<FileRow>(
          `SELECT * FROM drive_files WHERE ${kept} ORDER BY id LIMIT ?`,
          [scan],
        );

    const visible: FileRow[] = [];
    let examined = 0;
    for (const row of rows) {
      if (visible.length === limit) break;
      examined += 1;
      if ((await driveCheck(ctx, DRIVE_PERM.read, fileRef(row.id))).allowed) visible.push(row);
    }

    /**
     * The cursor is the last row EXAMINED — readable or not — and it is handed back
     * whenever anything might remain. Two ways something can:
     *
     * - the loop stopped early because the page filled, leaving rows in this batch
     *   (`examined < rows.length`);
     * - the loop examined everything AND the batch was saturated, so the next rows are
     *   behind the `LIMIT` (`rows.length === scan`).
     *
     * Either alone is a walk that ends too early, and they do not imply each other:
     * three readable rows with `limit: 1` fills the page on row one while the batch is
     * not saturated, and four unreadable rows saturates the batch while the page never
     * fills. Both dropped rows before — the first because the cursor was absent, the
     * second because the walk stopped at the first dense patch of other people's files.
     */
    const last = examined > 0 ? rows[examined - 1] : undefined;
    const more = examined < rows.length || rows.length === scan;
    const next = last && more ? last.id : null;
    return { entries: visible, nextCursor: next } as unknown as HandlerOutput<
      (typeof driveOperations)['drive/list-trash']
    >;
  },

  'drive/add-comment': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, fileRef(input.fileId)));
    liveFile(ctx, input.fileId);
    const row: CommentRow = { id: ulid(), file_id: input.fileId, author: ctx.principal, body: input.body, created_at: ctx.now(), deleted_at: null };
    ctx.sql.exec('INSERT INTO drive_file_comments (id, file_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)',
      [row.id, row.file_id, row.author, row.body, row.created_at]);
    ctx.link({ entityType: 'file_comment', entityId: row.id }, fileRef(row.file_id));
    ctx.emit({ type: 'drive.comment-added', schemaVersion: 1, entity: fileRef(row.file_id), piiClass: 'pseudonymous',
      subjectId: dataSubjectId.parse(row.author), payload: { id: row.id, file_id: row.file_id, author: row.author } });
    const person = ctx.sql.query<PersonRow>('SELECT * FROM drive_people WHERE principal = ?', [row.author])[0];
    return { ...row, authorLabel: person?.name || person?.email || row.author, canDelete: true };
  },

  'drive/delete-comment': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, fileRef(input.fileId)));
    liveFile(ctx, input.fileId);
    const row = ctx.sql.query<CommentRow>('SELECT * FROM drive_file_comments WHERE id = ? AND file_id = ? AND deleted_at IS NULL', [input.commentId, input.fileId])[0];
    if (!row) throw substratError('not_found', 'comment not found');
    if (row.author !== ctx.principal) assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage, fileRef(input.fileId)));
    const deleted_at = ctx.now();
    ctx.sql.exec('UPDATE drive_file_comments SET deleted_at = ? WHERE id = ?', [deleted_at, row.id]);
    ctx.emit({ type: 'drive.comment-deleted', schemaVersion: 1, entity: fileRef(row.file_id), piiClass: 'pseudonymous',
      subjectId: dataSubjectId.parse(row.author), payload: { id: row.id, file_id: row.file_id, author: row.author } });
    return { ...row, deleted_at };
  },

  'drive/list-comments': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, fileRef(input.fileId)));
    liveFile(ctx, input.fileId);
    const limit = input.limit ?? 50;
    const rows = ctx.sql.query<CommentRow & { name: string | null; email: string | null }>(
      `SELECT c.*, p.name, p.email FROM drive_file_comments c LEFT JOIN drive_people p ON p.principal = c.author
       WHERE c.file_id = ? AND c.deleted_at IS NULL` + (input.cursor ? ' AND c.id > ?' : '') + ' ORDER BY c.id LIMIT ?',
      [input.fileId, ...(input.cursor ? [input.cursor] : []), limit + 1],
    );
    const canManage = (await driveCheck(ctx, DRIVE_PERM.manage, fileRef(input.fileId))).allowed;
    const entries = rows.slice(0, limit).map(({ name, email, ...row }) => ({
      ...row, authorLabel: name || email || row.author, canDelete: row.author === ctx.principal || canManage,
    }));
    return { entries, nextCursor: rows.length > limit ? entries[entries.length - 1]!.id : null } as unknown as HandlerOutput<
      (typeof driveOperations)['drive/list-comments']
    >;
  },

  'drive/file-details': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, fileRef(input.fileId)));
    liveFile(ctx, input.fileId);
    const row = ctx.sql.query<DetailsRow>('SELECT * FROM drive_file_details WHERE file_id = ?', [input.fileId])[0];
    return {
      fileId: input.fileId, description: row?.description ?? '', labels: row ? JSON.parse(row.labels_json) as string[] : [],
      revision: row?.revision ?? 0, canWrite: (await driveCheck(ctx, DRIVE_PERM.write, fileRef(input.fileId))).allowed,
      category: readCategory(ctx, input.fileId), send: readSend(ctx, input.fileId), ...(contentAtSource(ctx, liveFile(ctx, input.fileId)) ? { atSource: true } : {}), origin: await originOf(ctx, input.fileId),
    };
  },

  'drive/update-file-details': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, fileRef(input.fileId)));
    const file = liveFile(ctx, input.fileId);
    if (input.expectedVersionId !== undefined && input.expectedVersionId !== file.current_version_id) {
      throw substratError('conflict', 'file content changed — these details describe an older version');
    }
    const row = ctx.sql.query<DetailsRow>('SELECT * FROM drive_file_details WHERE file_id = ?', [input.fileId])[0];
    if ((row?.revision ?? 0) !== input.expectedRevision) {
      throw substratError('conflict', 'details changed — reload before saving');
    }
    const labels = [...new Set(input.labels)];
    const revision = input.expectedRevision + 1;
    // Scope invocations are serialized and transactional; the revision comparison and
    // upsert cannot be separated by another writer. Labels are values, never authority.
    ctx.sql.exec(`INSERT INTO drive_file_details (id, file_id, description, labels_json, revision, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(file_id) DO UPDATE SET
      description = excluded.description, labels_json = excluded.labels_json, revision = excluded.revision,
      updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      [input.fileId, input.fileId, input.description, JSON.stringify(labels), revision, ctx.now(), ctx.principal]);
    ctx.link({ entityType: 'file_details', entityId: input.fileId }, fileRef(input.fileId));
    ctx.emit({ type: 'drive.file-details-updated', schemaVersion: 1, entity: fileRef(input.fileId), piiClass: 'none',
      payload: { fileId: input.fileId, revision } });
    return {
      fileId: input.fileId, description: input.description, labels, revision, canWrite: true,
      category: readCategory(ctx, input.fileId), send: readSend(ctx, input.fileId), ...(contentAtSource(ctx, liveFile(ctx, input.fileId)) ? { atSource: true } : {}), origin: await originOf(ctx, input.fileId),
    };
  },

  'drive/keep-version': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, fileRef(input.fileId)));
    liveFile(ctx, input.fileId);
    const version = ctx.sql.query<VersionRow>(
      'SELECT * FROM drive_file_versions WHERE id = ? AND file_id = ?', [input.versionId, input.fileId],
    )[0];
    if (!version) throw substratError('not_found', 'version not found');
    const keep = input.keep ? 1 : 0;
    if (version.keep === keep) return version;
    ctx.sql.exec('UPDATE drive_file_versions SET keep = ? WHERE id = ? AND file_id = ?', [keep, version.id, input.fileId]);
    ctx.emit({
      type: 'drive.version-kept', schemaVersion: 1, entity: fileRef(input.fileId), piiClass: 'none',
      payload: { id: version.id, keep },
    });
    return { ...version, keep };
  },

  'drive/restore-version': async (ctx, input): Promise<FileRow> => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write, fileRef(input.fileId)));
    const file = liveFile(ctx, input.fileId);
    const target = ctx.sql.query<VersionRow>(
      'SELECT * FROM drive_file_versions WHERE id = ? AND file_id = ?', [input.versionId, file.id],
    )[0];
    if (!target) throw substratError('not_found', 'version not found');
    if (target.source !== 'blob' || !target.blob_ref) {
      throw substratError('validation_failed', 'only stored versions can be restored');
    }
    // Reuse the verified write path: it checks attachment ownership and existence,
    // links a new history row and emits the normal live/mirror invalidation.
    if (target.id === file.current_version_id) return file;
    return operations['drive/record-version'](ctx, {
      fileId: file.id, location: { source: 'blob', blobRef: target.blob_ref },
    });
  },

  'drive/get-version': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, fileRef(input.fileId)));
    // What a source deleted can't be restored here, so the copy the trash keeps is read from there.
    const trashed = sourceOf(ctx) ? ctx.sql.query<FileRow>("SELECT * FROM drive_files WHERE id = ? AND state = 'trashed'", [input.fileId])[0] : undefined;
    const file = trashed ?? liveFile(ctx, input.fileId);
    const version = ctx.sql.query<VersionRow>(
      'SELECT * FROM drive_file_versions WHERE id = ? AND file_id = ?',
      [input.versionId, file.id],
    )[0];
    if (!version) throw substratError('not_found', 'version not found');
    return { file, version };
  },

  'drive/file-versions': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, fileRef(input.fileId)));
    liveFile(ctx, input.fileId);
    // Keyset over the ULID id, descending: a version id is creation-ordered, so
    // "newest first" needs no second column and no `created_at` tie-break.
    const limit = input.limit ?? 50;
    const rows = input.cursor
      ? ctx.sql.query<VersionRow>(
          'SELECT * FROM drive_file_versions WHERE file_id = ? AND id < ? ORDER BY id DESC LIMIT ?',
          [input.fileId, input.cursor, limit],
        )
      : ctx.sql.query<VersionRow>(
          'SELECT * FROM drive_file_versions WHERE file_id = ? ORDER BY id DESC LIMIT ?',
          [input.fileId, limit],
        );
    const next = rows.length === limit ? rows[rows.length - 1]!.id : null;
    return { entries: rows, nextCursor: next } as unknown as HandlerOutput<
      (typeof driveOperations)['drive/file-versions']
    >;
  },

  'drive/list-folders': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, folderRef(input.folderId)));
    const params = {
      ...input,
      filters: { parent_id: input.folderId },
    };
    // `empty`: no live file anywhere at or below the folder, so a client can offer to hide it. A
    // folder holding only empty folders is empty too. Descendants are the paths in [`p/`, `p0`):
    // `0` sorts right after `/`, so the range is exactly the `p/` prefix (no LIKE, so `%` and `_`
    // in a name stay plain), and it seeks the `path` index rather than scanning every file per folder.
    // A folder hidden from the caller is neither listed nor counted: a folder holding only
    // a hidden one reads as empty, so `empty` does not tell that something is there.
    const hidden = await hiddenFolders(ctx);
    const away = outside(hidden, 'd.path');
    const marked = (folders: FolderRow[]) => folders.filter(folder => !isHidden(hidden, folder.path)).map(folder => ({
      ...folder,
      empty: !ctx.sql.query<{ found: number }>(
        `SELECT EXISTS (SELECT 1 FROM drive_folders d JOIN drive_files f ON f.folder_id = d.id
           WHERE f.state = 'live' AND (d.path = ? OR (d.path >= ? AND d.path < ?)) AND ${away.sql}) AS found`,
        [folder.path, `${folder.path}/`, `${folder.path}0`, ...away.params],
      )[0]?.found,
    }));
    const page = ctx.page<FolderRow>('folder', params) as Page<FolderRow>;
    if (input.folderId !== ROOT_FOLDER_ID || !page.entries.some(folder => folder.id === ROOT_FOLDER_ID)) return { ...page, entries: marked(page.entries) };
    // The root row is its own parent to anchor the folder permission tree. It is
    // not a visible child folder. Fetch one replacement so even a limit=1 page
    // starts with a real folder and its cursor still advances correctly.
    const entries = page.entries.filter(folder => folder.id !== ROOT_FOLDER_ID);
    if (!page.nextCursor) return { ...page, entries: marked(entries) };
    const replacement = ctx.page<FolderRow>('folder', { ...params, cursor: page.nextCursor, limit: 1 }) as Page<FolderRow>;
    return { ...page, entries: marked([...entries, ...replacement.entries]), nextCursor: replacement.nextCursor };
  },

  'drive/get-folder': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, folderRef(input.folderId)));
    const folder = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [input.folderId])[0];
    if (!folder) throw substratError('not_found', 'folder not found');
    return {
      ...folder,
      canManage: (await driveCheck(ctx, DRIVE_PERM.manage, folderRef(input.folderId))).allowed,
      canWrite: (await driveCheck(ctx, DRIVE_PERM.write, folderRef(input.folderId))).allowed,
    };
  },

  'drive/folder-by-path': async (ctx, input) => {
    // The path is UNIQUE per scope, so this is one row or none.
    const row = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE path = ?', [
      input.path,
    ])[0];
    if (!row) return null;
    // A REFUSAL ANSWERS NULL TOO, rather than raising. A path lookup is the one read
    // where the two answers must be indistinguishable: "no such folder" and "not
    // yours" differ only in whether the path exists, and a caller that can tell them
    // apart can walk the tree it may not read, one guess at a time. The denial is
    // still recorded by `ctx.check` — it is the CALLER who learns nothing.
    const decision = await driveCheck(ctx, DRIVE_PERM.read, folderRef(row.id));
    return decision.allowed ? row : null;
  },

  'drive/file-by-name': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, folderRef(input.folderId)));
    const file = ctx.sql.query<FileRow>(
      "SELECT * FROM drive_files WHERE folder_id = ? AND name = ? AND state = 'live'",
      [input.folderId, input.name],
    )[0];
    if (!file) return null;
    const version = file.current_version_id
      ? (ctx.sql.query<VersionRow>('SELECT * FROM drive_file_versions WHERE id = ?', [
          file.current_version_id,
        ])[0] ?? null)
      : null;
    return { file, version, canWrite: (await driveCheck(ctx, DRIVE_PERM.write, fileRef(file.id))).allowed };
  },

  'drive/resolve-files': async (ctx, input) => {
    const attachmentIds = [...new Set(input.attachmentIds ?? [])];
    const byAttachment = new Map<string, string>();
    if (attachmentIds.length) {
      const rows = ctx.sql.query<{ blob_ref: string; file_id: string }>(
        `SELECT DISTINCT blob_ref, file_id FROM drive_file_versions
          WHERE source = 'blob' AND blob_ref IN (${attachmentIds.map(() => '?').join(', ')})`,
        attachmentIds,
      );
      for (const r of rows) if (!byAttachment.has(r.blob_ref)) byAttachment.set(r.blob_ref, r.file_id);
    }
    const ids = [...new Set([...(input.fileIds ?? []), ...byAttachment.values()])];
    const live = ids.length
      ? ctx.sql.query<{ id: string; name: string; folder_id: string }>(
          `SELECT id, name, folder_id FROM drive_files WHERE state = 'live' AND id IN (${ids.map(() => '?').join(', ')})`,
          ids,
        )
      : [];
    const files: { id: string; name: string; folder_id: string }[] = [];
    for (const f of live) if ((await driveCheck(ctx, DRIVE_PERM.read, fileRef(f.id))).allowed) files.push(f);
    const readable = new Set(files.map((f) => f.id));
    const attachments = [...byAttachment]
      .filter(([, fileId]) => readable.has(fileId))
      .map(([attachmentId, fileId]) => ({ attachmentId, fileId }));
    return { files, attachments };
  },

  'drive/list-file-entries': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, folderRef(input.folderId)));
    const limit = input.limit ?? 200;
    // One more than the page, so `next` is only set when another row exists.
    const rows = ctx.sql.query<FileRow & { size: number | null; mime: string | null }>(
      `SELECT f.*, v.size AS size, v.mime AS mime FROM drive_files f
         LEFT JOIN drive_file_versions v ON v.id = f.current_version_id
        WHERE f.folder_id = ? AND f.state = 'live' AND f.name > ?
        ORDER BY f.name LIMIT ?`,
      [input.folderId, input.after ?? '', limit + 1],
    );
    const entries = rows.slice(0, limit);
    return { entries, next: rows.length > limit ? entries.at(-1)!.name : null };
  },

  'drive/list-subtree-files': async (ctx, input) => {
    // Read on a folder covers everything below it, so one check answers for the whole walk.
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, folderRef(input.folderId)));
    const folder = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [input.folderId])[0];
    if (!folder) throw substratError('not_found', `folder not found: ${input.folderId}`);
    const limit = input.limit ?? 500;
    // One check answers for the folder; a folder below it hidden from the caller stays out of the walk.
    const away = outside(await hiddenFolders(ctx), 'd.path');
    // `substr`, not LIKE: a folder's name may hold `%` or `_`.
    const rows = ctx.sql.query<FileRow & {
      folder_path: string; labels_json: string | null; category: string | null; category_source: 'ai' | 'person' | null; mime: string | null;
    }>(
      `SELECT f.*, d.path AS folder_path, x.labels_json AS labels_json,
              c.category AS category, CASE WHEN c.category IS NULL THEN NULL ELSE c.source END AS category_source,
              v.mime AS mime
         FROM drive_files f
         JOIN drive_folders d ON d.id = f.folder_id
         LEFT JOIN drive_file_details x ON x.file_id = f.id
         LEFT JOIN drive_file_categories c ON c.file_id = f.id
         LEFT JOIN drive_file_versions v ON v.id = f.current_version_id
        WHERE f.state = 'live' AND f.id > ?
          AND (? = '' OR d.path = ? OR substr(d.path, 1, length(?) + 1) = ? || '/')
          AND ${away.sql}
        ORDER BY f.id LIMIT ?`,
      [input.after ?? '', folder.path, folder.path, folder.path, folder.path, ...away.params, limit + 1],
    );
    const page = rows.slice(0, limit);
    const { entries } = withListed(ctx, { entries: page.map(({ labels_json, ...file }) => ({ ...file, labels: labels_json ? JSON.parse(labels_json) as string[] : [] })) });
    return {
      entries,
      next: rows.length > limit ? page.at(-1)!.id : null,
    };
  },

  'drive/file-text': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, fileRef(input.fileId)));
    const current = currentText(ctx, input.fileId);
    // Null is the answer, not the absence of one: nothing has been queued for this version.
    if (!current) return null;
    const { file, version, state } = current;
    const chars = state.status === 'indexed'
      ? (ctx.sql.query<{ chars: number }>(
          'SELECT length(body) AS chars FROM _substrat_search__attachment_text WHERE attachment_id = ?', [version.blob_ref],
        )[0]?.chars ?? 0)
      : 0;
    return {
      id: state.attachmentId,
      file_id: file.id,
      version_id: version.id,
      status: state.status,
      chars,
      truncated: state.truncated,
      extracted_at: state.updatedAt,
      detail: state.detail,
    };
  },

  'drive/file-text-excerpt': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read, fileRef(input.fileId)));
    const current = currentText(ctx, input.fileId);
    if (current?.state.status !== 'indexed') return null;
    const { version, state } = current;
    const maxChars = input.maxChars ?? 12_000;
    const row = ctx.sql.query<{ text: string; chars: number }>(
      'SELECT substr(body, 1, ?) AS text, length(body) AS chars FROM _substrat_search__attachment_text WHERE attachment_id = ?',
      [maxChars, version.blob_ref],
    )[0];
    if (!row) return null;
    // Cut here, or already cut by extraction's own bound: either way not the whole document.
    return { versionId: version.id, text: row.text, truncated: row.chars > maxChars || state.truncated };
  },

  'drive/share-folder': async (ctx, input) => {
    // Sharing is an owner's act on this folder. Being able to write in it is not enough.
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage, folderRef(input.folderId)));
    if (input.folderId === ROOT_FOLDER_ID) throw substratError('validation_failed', 'Share individual folders; use People for space-wide access.');
    // The folder has to exist, and a trashed one is not somewhere to hand out access to.
    const folder = ctx.sql.query<FolderRow>('SELECT * FROM drive_folders WHERE id = ?', [
      input.folderId,
    ])[0];
    if (!folder) throw substratError('not_found', `folder not found: ${input.folderId}`);

    const permission = permissionKey.parse(input.permission);
    // "Can see" is given on a restricted folder itself. A grant reaches down the tree, so on an
    // ordinary folder it would see into a restricted one below without anyone giving that.
    if (permission === DRIVE_PERM.readRestricted && folder.restricted !== 1) {
      throw substratError('validation_failed', '"Can see" is given on a folder only the space\'s owners see, not on another folder.');
    }
    const granted_at = ctx.now();

    /**
     * The grant FIRST, because it is the one that means anything.
     *
     * `ctx.grant` re-checks that this caller holds `permission` on this entity, so the
     * operation cannot hand out more than it has — and it throws when it cannot, which takes
     * the row below with it. The row exists only so the share can be SHOWN: nothing can ask
     * the kernel who holds a grant.
     */
    await ctx.grant(principalId.parse(input.principal), permission, folderRef(input.folderId));

    ctx.sql.exec(
      `INSERT INTO drive_folder_shares (folder_id, principal, permission, granted_at, granted_by)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(folder_id, principal, permission) DO UPDATE SET
         granted_at = excluded.granted_at, granted_by = excluded.granted_by`,
      [input.folderId, input.principal, input.permission, granted_at, ctx.principal],
    );

    ctx.emit({
      type: 'drive.folder-shared',
      schemaVersion: 1,
      entity: folderRef(input.folderId),
      piiClass: 'pseudonymous',
      subjectId: dataSubjectId.parse(input.principal),
      payload: { principal: input.principal, permission: input.permission },
    });

    return {
      folder_id: input.folderId,
      principal: input.principal,
      permission: input.permission,
      granted_at,
      granted_by: ctx.principal,
    };
  },

  'drive/restrict-folder': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage, folderRef(input.folderId)));
    // Not yet: until every read keeps to restricted folders, marking one would protect it on
    // some paths and not others. The release that covers the last read lifts this, and asks
    // `drive:read-restricted` on the folder beside `drive:manage` then, before it writes. It must
    // also keep "Can see" on restricted folders only (see `drive/share-folder`): refuse to restrict
    // below a folder that has a `drive:read-restricted` share, and withdraw a folder's shares of it
    // when it is no longer restricted.
    throw substratError('conflict', 'Folders only the space\'s owners see are not available yet.');
  },

  'drive/unshare-folder': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage, folderRef(input.folderId)));

    // `ctx.revoke` carries the grant's guardrail in reverse: you may withdraw only what you
    // could have given. Nothing is read first — withdrawing a share that is not there is the
    // state the caller asked for, so it answers instead of refusing.
    await ctx.revoke(
      principalId.parse(input.principal),
      permissionKey.parse(input.permission),
      folderRef(input.folderId),
    );

    const removed = ctx.sql.exec(
      'DELETE FROM drive_folder_shares WHERE folder_id = ? AND principal = ? AND permission = ?',
      [input.folderId, input.principal, input.permission],
    );

    if (removed.changes > 0) {
      ctx.emit({
        type: 'drive.folder-unshared',
        schemaVersion: 1,
        entity: folderRef(input.folderId),
        piiClass: 'pseudonymous',
        subjectId: dataSubjectId.parse(input.principal),
        payload: { principal: input.principal, permission: input.permission },
      });
    }

    return {
      folder_id: input.folderId,
      principal: input.principal,
      permission: input.permission,
    };
  },

  'drive/list-folder-shares': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage, folderRef(input.folderId)));
    // Joined rather than fetched separately: a dialog that renders ULIDs first and names a
    // moment later is a dialog that flickers, and the roster row may simply not exist.
    const shares = ctx.sql.query<ShareRow>(
      `SELECT s.folder_id, s.principal, s.permission, s.granted_at, s.granted_by,
              p.email AS email, p.name AS name
         FROM drive_folder_shares s
         LEFT JOIN drive_people p ON p.principal = s.principal
        WHERE s.folder_id = ?
        ORDER BY p.name, p.email, s.principal, s.permission`,
      [input.folderId],
    );
    return { shares };
  },

  'drive/list-shared-folders': async (ctx) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    const candidates = ctx.sql.query<FolderRow>(
      `SELECT DISTINCT f.* FROM drive_folders f
         JOIN drive_folder_shares s ON s.folder_id = f.id
        WHERE s.principal = ? ORDER BY f.path`,
      [ctx.principal],
    );
    // The projection supplies discovery, while the kernel still decides visibility.
    const folders: FolderRow[] = [];
    for (const folder of candidates) {
      if ((await driveCheck(ctx, DRIVE_PERM.read, folderRef(folder.id))).allowed) folders.push(folder);
    }
    return { folders };
  },

  'drive/record-person': async (ctx, input) => {
    // A member may record themselves; that is all this writes.
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    const email = input.email ?? null;
    const name = input.name ?? null;
    const seen = ctx.now();
    const before = ctx.sql.query<Pick<PersonRow, 'email' | 'name'>>(
      'SELECT email, name FROM drive_people WHERE principal = ?', [ctx.principal],
    )[0];
    // `ctx.principal`, never an input: the fields say what to call the caller and the
    // context says who the caller is. There is no shape of this operation that lets one
    // person write another's row.
    ctx.sql.exec(
      `INSERT INTO drive_people (principal, email, name, seen_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(principal) DO UPDATE SET email = excluded.email, name = excluded.name,
         seen_at = excluded.seen_at`,
      [ctx.principal, email, name, seen],
    );
    if (!before || before.email !== email || before.name !== name) {
      // The display values stay in the row, never in the event. A repeated /api/me
      // only refreshes seen_at and must not flood the spine with identical facts.
      ctx.emit({
        type: 'drive.person-recorded',
        schemaVersion: 1,
        entity: { entityType: 'person', entityId: ctx.principal },
        piiClass: 'pseudonymous',
        subjectId: dataSubjectId.parse(ctx.principal),
        payload: { principal: ctx.principal },
      });
    }
    return { principal: ctx.principal, email, name, seen_at: seen };
  },

  'drive/forget-person': async (ctx, input) => {
    // Node-level: removing somebody from the space is not a folder's authority.
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage));

    // What the drive RECORDED, which is all it can know: there is no read that enumerates
    // grants, so a grant made at the admin seam is invisible here. The worker's unbind is what
    // covers that gap — see the declaration.
    const held = ctx.sql.query<{ folder_id: string; permission: string }>(
      'SELECT folder_id, permission FROM drive_folder_shares WHERE principal = ?',
      [input.principal],
    );

    /**
     * The grants FIRST, one at a time, and the rows after.
     *
     * `ctx.revoke` carries the same guardrail as the grant — you may withdraw only what you
     * could have given — so an owner can take back any of these and somebody who cannot
     * would fail here, taking the whole operation with them rather than leaving a person
     * half removed.
     */
    const who = principalId.parse(input.principal);
    for (const grant of held) {
      await ctx.revoke(who, permissionKey.parse(grant.permission), folderRef(grant.folder_id));
    }
    ctx.sql.exec('DELETE FROM drive_folder_shares WHERE principal = ?', [input.principal]);
    ctx.sql.exec('DELETE FROM drive_plugin_installs WHERE principal = ?', [input.principal]);
    unassignTasksOf(ctx, input.principal);

    const forgotten =
      ctx.sql.exec('DELETE FROM drive_people WHERE principal = ?', [input.principal]).changes > 0;

    if (held.length > 0 || forgotten) {
      ctx.emit({
        type: 'drive.person-forgotten',
        schemaVersion: 1,
        entity: { entityType: 'person', entityId: input.principal },
        piiClass: 'pseudonymous',
        subjectId: dataSubjectId.parse(input.principal),
        payload: { principal: input.principal, revoked: held.length },
      });
    }

    return { principal: input.principal, revoked: held.length, forgotten };
  },

  'drive/list-people': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    // Someone with a name or an address first — a row that can only show a ULID is the
    // least useful thing in a picker, and the bound means it is what gets cut.
    const people = ctx.sql.query<PersonRow>(
      `SELECT principal, email, name, seen_at FROM drive_people
       ORDER BY (name IS NULL AND email IS NULL), name, email
       LIMIT ?`,
      [input.limit ?? 100],
    );
    return { people };
  },

  'drive/people-access': async (ctx) => {
    // Asking is a read: any member may know who administers the space they are in.
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    // The answer. A member's honest answer is `false` — see the declaration for why this
    // is a boolean and not a refusal.
    return { canManage: (await driveCheck(ctx, DRIVE_PERM.manage)).allowed };
  },

  'drive/search': async (ctx, input) => {
    // The gate on ASKING. What comes back is gated per hit, below.
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));

    const limit = input.limit ?? 20;
    // Over-fetch: hits the caller may not read are dropped after the check, and a
    // page that returns three results because seventeen were filtered reads as a
    // broken search. Bounded so a principal who can read nothing still does O(1)
    // work rather than walking the scope.
    const reach = Math.min(limit * 3, 100);

    // The metadata index matches inside words, and refuses a term with no word of three characters.
    // Searching everything, that must not take the name and content matches for `TV` down with it.
    const metadata = input.via ? input.via === 'metadata' : /[\p{L}\p{N}_]{3}/u.test(input.term);
    const hidden = await hiddenFolders(ctx), away = outside(hidden, 'd.path');

    const [byName, byText, byDetails] = await Promise.all([
      !input.via || input.via === 'name' ? searchNames(ctx, 'file', input.term, reach, hidden) : [],
      !input.via || input.via === 'content'
        ? ctx.sql.query<{ file_id: string; rank: number }>(contentSearchSql(away.sql), [searchMatchExpression(input.term, 'prefix'), ...away.params, reach])
        : [],
      metadata ? searchNames(ctx, 'file_details', input.term, reach, hidden) : [],
    ]);

    // One row per matching file: a file whose current text matched.
    const textFileIds = new Map<string, number>();
    for (const hit of byText) if (!textFileIds.has(hit.file_id)) textFileIds.set(hit.file_id, hit.rank);

    // Explicit filters search the requested index directly: a name match does not
    // exclude a file that also matches its contents or metadata.
    // bm25: lower is better. A name match and a body match are the same question,
    // so they merge into one list — and a file matching BOTH is reported once, as
    // a name hit, because that is the stronger thing to say about it.
    const merged = new Map<string, { rank: number; via: 'name' | 'content' | 'metadata' }>();
    for (const [id, rank] of textFileIds) merged.set(id, { rank, via: 'content' });
    for (const hit of byDetails) {
      const details = ctx.sql.query<{ file_id: string }>('SELECT file_id FROM drive_file_details WHERE id = ?', [hit.id])[0];
      if (details) merged.set(details.file_id, { rank: hit.rank, via: 'metadata' });
    }
    for (const hit of byName) merged.set(hit.id, { rank: hit.rank, via: 'name' });

    const ranked = [...merged.entries()].sort((a, b) => a[1].rank - b[1].rank);

    const hits: (FileRow & { via: 'name' | 'content' | 'metadata'; snippet: string | null })[] = [];
    for (const [fileId, { via }] of ranked) {
      if (input.via && via !== input.via) continue;
      if (hits.length === limit) break;
      // Per hit, and deliberately not a bulk filter: the checker's answer is the
      // only thing that knows about a grant three folders up. A principal with a
      // grant on one folder must not learn from a ranked list that a document
      // exists in another — an index that leaks existence is still a leak.
      if (!(await driveCheck(ctx, DRIVE_PERM.read, fileRef(fileId))).allowed) continue;
      const file = ctx.sql.query<FileRow>(
        "SELECT * FROM drive_files WHERE id = ? AND state = 'live'",
        [fileId],
      )[0];
      if (!file) continue;
      let snippet: string | null = null;
      if (via === 'content') {
        // The text of the version that matched, which is the current one (the query joins on it).
        const text = ctx.sql.query<{ body: string }>(
          `SELECT substr(t.body, 1, ?) AS body FROM drive_file_versions v
             JOIN _substrat_search__attachment_text t ON t.attachment_id = v.blob_ref
            WHERE v.id = ? AND t.body IS NOT NULL`, [SNIPPET_SCAN_LIMIT, file.current_version_id],
        )[0];
        if (!text) continue;
        snippet = searchSnippet(text.body, input.term);
      } else if (via === 'metadata') {
        const details = ctx.sql.query<{ description: string; labels_json: string }>(
          'SELECT description, labels_json FROM drive_file_details WHERE file_id = ?', [fileId],
        )[0];
        if (details) {
          const labels = searchSnippet((JSON.parse(details.labels_json) as string[]).join(', '), input.term);
          // A query can match terms across both indexed metadata fields. Labels go
          // first and the description window shrinks when both match, so the label
          // context survives the palette's single-line and the table's two-line clamp.
          const description = searchSnippet(details.description, input.term, labels ? 80 : 240);
          snippet = [labels && `Labels: ${labels}`, description && `Description: ${description}`]
            .filter(Boolean).join(' · ') || null;
        }
      }
      hits.push({ ...file, via, snippet });
    }
    return { hits };
  },
  ...newestHandlers,
  ...treeHandlers,
  ...automationHandlers,
  ...modelUsageHandlers,
  ...graphHandlers,
  ...agreementHandlers,
  ...memorySearchHandlers,
  ...schedulingHandlers,
  ...taskWorkHandlers,
  ...contactHandlers,
  ...projectHandlers(projectFolder),
  ...folderRefreshHandlers,
  ...messageHandlers,
  ...relevanceHandlers,
  ...connects,
} satisfies {
  [K in keyof typeof driveOperations]: OperationHandler<
    HandlerInput<(typeof driveOperations)[K]>,
    HandlerOutput<(typeof driveOperations)[K]>
  >;
};

/**
 * A fact accepted because documents agree holds only while they do (`agreement.ts`). After each
 * operation that can add, take away or contradict that evidence, the facts it may touch are settled
 * again: those a file states, and those a contact's card touches (`card`). A connected source's own
 * changes land one item at a time (`land-source-change`), and a change asked of it ends when the
 * connector says so (`source-write-journal`): those settle only the files they changed (`changed`).
 */
type Scope = (input: { fileId?: string; sourceFiles?: string[]; entityId?: string; mergeIds?: string[]; folderId?: string; undo?: boolean; expected?: string }, ctx: OperationContext) => SettleScope;
// Whom the automatic acceptances an undo gives back are about (see restoreWithdrawn): read before the
// undo, which deletes these log rows.
const loggedSubjects = (ctx: OperationContext, run: string) => ctx.sql.query<{ id: string }>(
  'SELECT DISTINCT c.subject_id AS id FROM graph_agreement_log l CROSS JOIN graph_claims c ON c.id = l.claim_id WHERE l.run_id = ?', [run]).map((r) => r.id);
// Every file in these folders and the folders below them.
// By index only: each folder itself, and those below it as the range of paths that start with its own and
// a slash ('0' sorts right after '/'); then their files by folder. Never every file of the space.
const filesWithin = (ctx: OperationContext, folders: string[]) => folders.length ? ctx.sql.query<{ id: string }>(
  `SELECT f.id FROM json_each(?) j CROSS JOIN drive_files f ON f.folder_id = j.value
    UNION SELECT f.id FROM json_each(?) j CROSS JOIN drive_folders m ON m.id = j.value
      CROSS JOIN drive_folders d ON d.path >= m.path || '/' AND d.path < m.path || '0' CROSS JOIN drive_files f ON f.folder_id = d.id`,
  [JSON.stringify(folders), JSON.stringify(folders)]).map((r) => r.id) : [];
// Who may read a folder's files decides whether they count.
const byFolder: Scope = (input, ctx) => ({ files: filesWithin(ctx, [input.folderId!]) });
/**
 * The files an operation changed, as its events name them: created, moved, restored, written or
 * trashed, and every file in a folder that moved. One that changed nothing here settles nothing.
 */
const changed = 'changed' as const;
const FILE_EVENTS = new Set(['drive.file-created', 'drive.file-renamed', 'drive.file-written', 'drive.file-trashed']);
async function settleChanged(ctx: OperationContext, run: (ctx: OperationContext) => Promise<unknown>) {
  const files = new Set<string>(), folders = new Set<string>();
  const watched = new Proxy(ctx, {
    get(target, key) {
      if (key === 'emit') return (event: Parameters<OperationContext['emit']>[0]) => {
        if (FILE_EVENTS.has(event.type) && event.entity?.entityType === 'file') files.add(event.entity.entityId);
        if (event.type === 'drive.folder-renamed' && event.entity?.entityType === 'folder') folders.add(event.entity.entityId);
        return target.emit(event);
      };
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  const out = await run(watched);
  for (const id of filesWithin(ctx, [...folders])) files.add(id);
  if (files.size) await settleAgreements(ctx, { files: [...files] });
  return out;
}
const byFile: Scope = (input) => ({ files: [input.fileId!, ...(input.sourceFiles ?? [])] });
// The entities and what they state, before and after: a removal, its undo, or a merge.
const byEntity: Scope = (input, ctx) => ({ entities: [input.entityId!, ...(input.mergeIds ?? []),
  ...(input.undo && input.expected ? loggedSubjects(ctx, input.expected) : [])] });
// A contact's card, before and after: its phones and websites, its name and that name's namesakes (`contactReach`).
const byCard = 'card' as const;
// A correction, or moving identifiers between files and to another entity. An undo also settles every
// file and subject its journal group names, before and after: the claim it takes back may be the only
// one that named them in the file it is undone from.
const byEdit = ((input: { fileId: string; edit: { action: string; sources?: { fileId: string }[]; destination?: string; groupId?: string } }, ctx: OperationContext) => {
  const undone = input.edit.action === 'undo' ? ctx.sql.query<{ file: string | null; subject: string | null; object: string | null }>(
    `SELECT json_extract(j.value, '$.file_id') AS file, json_extract(j.value, '$.subject_id') AS subject, json_extract(j.value, '$.object_entity_id') AS object
      FROM graph_edits e, json_each(json_array(json(COALESCE(e.before_json, 'null')), json(e.after_json))) j WHERE e.group_id = ?
      -- And whom the automatic acceptances it gives back are about (see restoreWithdrawn).
      UNION ALL SELECT NULL, c.subject_id, NULL FROM graph_agreement_log l JOIN graph_claims c ON c.id = l.claim_id WHERE l.run_id = ?`,
    [input.edit.groupId ?? '', input.edit.groupId ?? '']) : [];
  const some = (xs: (string | null)[]) => xs.filter((x): x is string => !!x);
  return {
    files: [input.fileId, ...(input.edit.sources?.map((x) => x.fileId) ?? []), ...some(undone.map((r) => r.file))],
    entities: [...(input.edit.destination ? [input.edit.destination] : []), ...some(undone.flatMap((r) => [r.subject, r.object]))],
  };
}) as unknown as Scope;
const settles: [keyof typeof operations, Scope | typeof changed | typeof byCard][] = [
  ['drive/record-graph-suggestions', byFile], ['drive/decide-graph-claims', byFile], ['drive/correct-graph-fact', byEdit],
  ['drive/merge-graph-entities', byEntity], ['drive/remove-graph-entity', byEntity],
  ['drive/trash-file', byFile], ['drive/restore-file', byFile], ['drive/move-file', byFile],
  ['drive/record-version', byFile], ['drive/restore-version', byFile],
  ['drive/move-folder', byFolder], ['drive/delete-folder', changed],
  // Recording how a folder check went (`settle-folder-refresh`) changes no evidence: what the check landed settled file by file.
  ['drive/restrict-folder', byFolder],
  ['drive/land-source-change', changed], ['drive/source-write-journal', changed],
  ['drive/create-contact', byCard], ['drive/update-contact', byCard], ['drive/delete-contact', byCard],
];
for (const [name, scope] of settles) {
  const run = operations[name] as unknown as (ctx: OperationContext, input: never) => Promise<unknown>;
  (operations as Record<string, unknown>)[name] = async (ctx: OperationContext, input: never) => {
    if (scope === changed) return settleChanged(ctx, (watched) => run(watched, input));
    if (scope === byCard) {
      const id = (input as { contactId?: string }).contactId, before = contactReach(ctx, id);
      const out = await run(ctx, input);
      const after = contactReach(ctx, id ?? (out as { id: string }).id);
      await settleAgreements(ctx, { entities: [...before.entities, ...after.entities], values: [...before.values, ...after.values] });
      return out;
    }
    // Reading a version again replaces its waiting suggestions: a value only those gave may have been what
    // kept another subject's fact from being accepted, so the values it gave before are settled too.
    const before = name === 'drive/record-graph-suggestions' ? fileValues(ctx, [(input as { fileId: string }).fileId]) : [];
    // The scope before the run and after it: an undo deletes the log rows that say whom what it gives back
    // is about, and an operation may move what it touches; each side alone can miss what the other names.
    const earlier = scope(input, ctx);
    const out = await run(ctx, input);
    const later = scope(input, ctx);
    // Logged under the decision's undo id, so its undo gives back what this withdrew.
    await settleAgreements(ctx, {
      files: [...(earlier.files ?? []), ...(later.files ?? [])],
      entities: [...(earlier.entities ?? []), ...(later.entities ?? [])],
      values: [...(earlier.values ?? []), ...(later.values ?? []), ...before],
    }, (out as { undoId?: string } | undefined)?.undoId);
    return out;
  };
}

/** The typed handlers, for tests that bind a wrapped variant through `operationsFor`. */
export const driveHandlers = operations;

export const driveModule: ModuleRegistration = {
  manifest: driveManifest,
  migrations: driveMigrations,
  ...operationsFor(driveOperations)(operations),
};
