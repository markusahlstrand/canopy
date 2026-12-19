/**
 * What a file's send to its source does between the request and its echo: fail, be retried, or wait for
 * someone to sign the space in again.
 * The sign-in and the ledger below are a3doc's; a bucket's sends are the `bucket…` functions.
 *
 * - **Waiting is not failing.** The connector says a send found no session (`waiting`); the file then
 *   keeps its pending row, uses no attempt, and its request is over. Nothing is redelivered.
 * - **Once signed in, each waiting file is asked for anew, once.** {@link releaseWaiting} runs in the
 *   transaction that learns of the sign-in, and takes the files off the waiting list as it asks.
 * - **The older request can never upload as well.** a3doc has no delete, so asking anew first closes
 *   the older request's ledger ({@link supersede}). The connector must write that ledger before each
 *   upload, so a late redelivery is refused before it reaches a3doc. The new request starts from a
 *   copy of it (`retryOf`): an upload nobody answered is looked for in a3doc before it is repeated.
 */
import { ulid, type OperationContext } from '@substrat-run/kernel';

/** Stored JSON, or null when it is not: a row an older or interrupted writer left must read as absent. */
export function parsedOrNull(text: string | undefined): unknown {
  if (text === undefined) return null;
  try { return JSON.parse(text) as unknown; } catch { return null; }
}

export const readWrite = (ctx: OperationContext, key: string): unknown =>
  parsedOrNull(ctx.sql.query<{ value: string }>('SELECT value FROM drive_source_writes WHERE key = ?', [key])[0]?.value);
export const putWrite = (ctx: OperationContext, key: string, value: unknown) =>
  ctx.sql.exec('INSERT INTO drive_source_writes (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, JSON.stringify(value)]);

/** Where the a3doc connector says it needs a person to sign in (its `SIGN_IN_KEY`); holds no secret. */
export const SIGN_IN_KEY = 'a3doc:sign-in';
const ledgerKey = (eventId: string) => `a3doc:write:${eventId}`;
export const failedKey = (fileId: string) => `a3doc:failed:${fileId}`;
export const alsoInKey = (fileId: string) => `a3doc:also-in:${fileId}`;

/** The newest request known to have failed or waited, and whether it waits. */
type Outcome = { eventId?: string; waiting?: true; requestId?: string | null; retryOf?: string; s3ConnectionId?: string; s3Folder?: string; conflict?: string; replaceOwn?: boolean; unseen?: boolean; written?: boolean; refused?: boolean };
const outcomeOf = (ctx: OperationContext, fileId: string) => (readWrite(ctx, failedKey(fileId)) ?? {}) as Outcome;

/** Mark the request before emitting it, so even a request without a recorded outcome can be closed. */
export function beginSourceSend(ctx: OperationContext, fileId: string, retryOf?: string) {
  const requestId = ulid();
  putWrite(ctx, failedKey(fileId), { requestId, retryOf } satisfies Outcome);
  return requestId;
}

/** A stopped send can be retried, but a same-name document cannot take it over. */
export function canAdoptPendingSend(ctx: OperationContext, fileId: string, connectionId: string) {
  const { requestId, s3ConnectionId } = outcomeOf(ctx, fileId);
  const activeBucket = requestId === null && s3ConnectionId === connectionId
    && ctx.sql.query("SELECT id FROM drive_source WHERE id = 1 AND provider = 'canopy.s3' AND connection_id = ?", [connectionId]).length > 0;
  return (requestId !== null || activeBucket)
    && ctx.sql.query('SELECT file_id FROM drive_source_pending WHERE file_id = ?', [fileId]).length > 0;
}

/** The journal keys a bucket delivery is read from and recorded under: one per file. */
export const BUCKET_SEND_PREFIX = 's3:send:';
/** What a file says when the bucket already had another one by its name: both are kept. */
export const KEPT_IN_HISTORY = "Your storage already has another file by this name, so that one is shown here. Yours is kept in this file's version history: restore it from there to send it.";

/** A folder path as a connector binds it: `/Facturas/ ` and `Facturas` are one folder. */
export const normalFolder = (path: string) => path.split('/').map(s => s.trim()).filter(Boolean).join('/');

/** The bound source's row, or undefined for an ordinary space. */
export const readSourceRow = (ctx: OperationContext) =>
  ctx.sql.query<{ provider: string; connection_id: string; folder: string; bound_at: string }>('SELECT provider, connection_id, folder, bound_at FROM drive_source WHERE id = 1')[0];

const boundFolder = (ctx: OperationContext) => normalFolder(readSourceRow(ctx)?.folder ?? '');

/** The bucket folder this space was last bound to, and whether that connection was ever bound to another. */
const BOUND_KEY = 's3:bound';
type Bound = { connectionId: string; folder: string; moved: boolean };
export const bucketFolderMoved = (ctx: OperationContext) => (readWrite(ctx, BOUND_KEY) as Bound | null)?.moved === true;

/**
 * Note the folder a space is being bound to, before its source row changes. It outlives a disconnect,
 * because the items do: connecting the same bucket again on another folder is a move too. Items whose
 * folder nobody noted count as moved.
 */
export function noteBucketFolder(ctx: OperationContext, connectionId: string, folder: string) {
  const row = readSourceRow(ctx), noted = readWrite(ctx, BOUND_KEY) as Bound | null;
  const before = noted?.connectionId === connectionId ? noted : row?.connection_id === connectionId ? { folder: normalFolder(row.folder), moved: false } : null;
  const next = normalFolder(folder);
  const moved = before ? before.moved || before.folder !== next
    : ctx.sql.query('SELECT item_id FROM drive_source_items WHERE connection_id = ? LIMIT 1', [connectionId]).length > 0;
  putWrite(ctx, BOUND_KEY, { connectionId, folder: next, moved } satisfies Bound);
}

/**
 * What is known of a file's sends to the bucket folder the space is bound to. `written`: the bucket
 * took one, so it holds this file even before the sync has said so. `refused`: it refused the newest
 * one for good. `unseen`: the space had not seen the bucket hold this file when it was first sent.
 * A send to another folder of the same bucket wrote another object, so it says nothing.
 */
export function bucketOutcome(ctx: OperationContext, fileId: string, connectionId: string): { written: boolean; refused: boolean; unseen: boolean } {
  const { s3ConnectionId, s3Folder, written, refused, unseen } = outcomeOf(ctx, fileId);
  return s3ConnectionId === connectionId && s3Folder === boundFolder(ctx) ? { written: written === true, refused: refused === true, unseen: unseen === true }
    : { written: false, refused: false, unseen: false };
}

/**
 * A new bucket send can land; older a3doc deliveries stay fenced off (`requestId: null`).
 * `replaceOwn`: a create-only write may replace the object an earlier send of this file made meanwhile.
 */
export function beginBucketSend(ctx: OperationContext, fileId: string, connectionId: string, { conflict, replaceOwn, unseen }: { conflict: string; replaceOwn: boolean; unseen: boolean }) {
  const { written } = bucketOutcome(ctx, fileId, connectionId);
  putWrite(ctx, failedKey(fileId), { requestId: null, s3ConnectionId: connectionId, s3Folder: boundFolder(ctx), conflict, replaceOwn, unseen, ...(written ? { written } : {}) } satisfies Outcome);
}

/**
 * What content the bucket holds means for a file whose own send is not confirmed yet.
 *
 * `older`: it is an earlier version this space sent, so the newer one on its way stays current.
 * `other`: the bucket refused the send because it had a file by that name, and this is that file.
 * Null: nothing special, the ordinary rules hold.
 */
export function unconfirmedSend(ctx: OperationContext, fileId: string, connectionId: string, shown: string | null, incoming: string): 'older' | 'other' | null {
  const source = readSourceRow(ctx);
  if (source?.provider !== 'canopy.s3' || source.connection_id !== connectionId || !shown) return null;
  if (!ctx.sql.query('SELECT file_id FROM drive_source_pending WHERE file_id = ? AND attachment_id = ?', [fileId, shown]).length) return null;
  if (ctx.sql.query('SELECT id FROM drive_file_versions WHERE file_id = ? AND blob_ref = ?', [fileId, incoming]).length) return 'older';
  return bucketOutcome(ctx, fileId, connectionId).refused ? 'other' : null;
}

/**
 * The bucket's own file is shown now and the person's is a version of it: said on the file. The
 * refusal is spent with that, so bringing theirs back is an ordinary new version, which replaces.
 */
export function keepInHistory(ctx: OperationContext, fileId: string) {
  ctx.sql.exec('UPDATE drive_source_pending SET last_error = ?, failed_at = ? WHERE file_id = ?', [KEPT_IN_HISTORY, ctx.now(), fileId]);
  putWrite(ctx, failedKey(fileId), { ...outcomeOf(ctx, fileId), refused: undefined, unseen: undefined } satisfies Outcome);
}

/** The sync showed content this space sent before: an earlier send arrived, whatever its delivery reported. */
export function noteEarlierArrived(ctx: OperationContext, fileId: string) {
  putWrite(ctx, failedKey(fileId), { ...outcomeOf(ctx, fileId), written: true } satisfies Outcome);
}

/** The send still out: its content, the conflict mode to write it with now, and the folder it is for. What a delivery checks before it writes. */
export function readBucketSend(ctx: OperationContext, fileId: string) {
  const source = readSourceRow(ctx), { conflict, replaceOwn } = outcomeOf(ctx, fileId);
  const pending = ctx.sql.query<{ attachment_id: string }>('SELECT attachment_id FROM drive_source_pending WHERE file_id = ?', [fileId])[0];
  // Two quick saves: the first has reached the bucket, so the second replaces it instead of being refused by it.
  const own = conflict === 'fail' && replaceOwn && !!source && bucketOutcome(ctx, fileId, source.connection_id).written;
  return { attachmentId: pending?.attachment_id ?? null, conflict: own ? 'replace' : conflict ?? null, folder: boundFolder(ctx) };
}

/** How one delivery to the bucket went. One for older content only says that the bucket holds the file. */
export function recordBucketOutcome(ctx: OperationContext, fileId: string, value: unknown) {
  const { error, attachmentId, refused } = (value ?? {}) as { error?: unknown; attachmentId?: unknown; refused?: unknown };
  const source = readSourceRow(ctx);
  const outcome = outcomeOf(ctx, fileId);
  if (!source || outcome.s3ConnectionId !== source.connection_id || outcome.s3Folder !== boundFolder(ctx)) return;
  const pending = ctx.sql.query<{ attachment_id: string }>('SELECT attachment_id FROM drive_source_pending WHERE file_id = ?', [fileId])[0];
  const newest = pending?.attachment_id === attachmentId;
  if (error === null) {
    putWrite(ctx, failedKey(fileId), { ...outcome, written: true, ...(newest ? { refused: undefined } : {}) } satisfies Outcome);
    if (newest) ctx.sql.exec('UPDATE drive_source_pending SET last_error = NULL WHERE file_id = ?', [fileId]);
  } else if (typeof error === 'string' && newest) {
    ctx.sql.exec('UPDATE drive_source_pending SET last_error = ?, failed_at = ?, attempts = attempts + 1 WHERE file_id = ?', [error.slice(0, 500), ctx.now(), fileId]);
    putWrite(ctx, failedKey(fileId), { ...outcome, refused: refused === true ? true : undefined } satisfies Outcome);
  }
}

/**
 * How sends failed for want of a sign-in before the connector could say so. They wait too: these
 * files were given up on, and nothing but the sign-in was ever wrong with them. The codes are the
 * ones the connector takes for a login only a person can fix (its `LOGIN_REFUSED`); any other may
 * pass by itself, so that send failed like any other and a person can retry it.
 */
const SIGN_IN_FAILURE = /^a3doc (requires this user to confirm sign-in with MFA|(LoginMfaBegin|LoginMfaComplete|signIn) failed: error (4|5|8)\b)/;
const isWaiting = (error: string | null, outcome: Outcome) => !!error && (outcome.waiting === true || SIGN_IN_FAILURE.test(error));

type PendingRow = { file_id: string; attachment_id: string; last_error: string | null; failed_at: string | null; attempts: number };
const COLUMNS = 'file_id, attachment_id, last_error, failed_at, attempts';

/** A send to the source still out, and how its last try went. */
export function readSend(ctx: OperationContext, fileId: string) {
  // A space without a source sends nowhere: what was on its way when it was disconnected is an ordinary file.
  const source = readSourceRow(ctx);
  if (!source) return null;
  const row = ctx.sql.query<PendingRow>(`SELECT ${COLUMNS} FROM drive_source_pending WHERE file_id = ?`, [fileId])[0];
  if (!row) return null;
  const outcome = outcomeOf(ctx, fileId), waiting = isWaiting(row.last_error, outcome);
  // The bucket's own file is current now: the unsent one is a version, and only restoring it sends it.
  const inHistory = source.provider === 'canopy.s3' && !ctx.sql.query(
    'SELECT f.id FROM drive_files f JOIN drive_file_versions v ON v.id = f.current_version_id WHERE f.id = ? AND v.blob_ref = ?', [fileId, row.attachment_id]).length;
  return {
    state: waiting ? 'waiting' as const : row.last_error ? 'failed' as const : 'sending' as const,
    error: waiting && !outcome.waiting ? 'a3doc needs someone to sign in to this space again.' : row.last_error,
    failedAt: row.failed_at, attempts: row.attempts, provider: source.provider,
    ...(inHistory ? { inHistory } : {}),
  };
}

const waitingRows = (ctx: OperationContext) =>
  ctx.sql.query<PendingRow>(`SELECT ${COLUMNS} FROM drive_source_pending WHERE last_error IS NOT NULL ORDER BY failed_at, file_id`)
    .filter((row) => isWaiting(row.last_error, outcomeOf(ctx, row.file_id)));
export const countWaiting = (ctx: OperationContext) => waitingRows(ctx).length;

/** Close a request for good: its ledger takes no more writes, so the connector uploads nothing for it. */
export function supersede(ctx: OperationContext, eventId: string) {
  const ledger = readWrite(ctx, ledgerKey(eventId)) as Record<string, unknown> | null;
  putWrite(ctx, ledgerKey(eventId), { ...(ledger ?? { status: 'pending', startedAt: ctx.now(), files: [] }), superseded: true });
}
export const isSuperseded = (ctx: OperationContext, eventId: string) =>
  (readWrite(ctx, ledgerKey(eventId)) as { superseded?: unknown } | null)?.superseded === true;

/** Take a file's last outcome off it, closing that request: the id a new one carries as `retryOf`. */
export function takeFailedRequest(ctx: OperationContext, fileId: string): string | undefined {
  const { eventId, requestId, retryOf } = outcomeOf(ctx, fileId);
  if (!eventId || requestId === null) return undefined;
  const ledger = readWrite(ctx, ledgerKey(eventId)) as { files?: unknown[]; status?: string } | null;
  supersede(ctx, eventId);
  // A retry can meet another sign-in wait before the connector has copied the earlier ledger.
  return ledger?.files?.length || ledger?.status === 'done' ? eventId : retryOf ?? eventId;
}

/** The connector's word on one try: it went through (`error: null`), it failed, or it waits for a sign-in. */
export function recordOutcome(ctx: OperationContext, fileId: string, value: unknown) {
  const { error, eventId, waiting, requestId } = (value ?? {}) as { error?: unknown; eventId?: unknown; waiting?: unknown; requestId?: unknown };
  const outcome = outcomeOf(ctx, fileId);
  const id = typeof eventId === 'string' ? eventId : undefined;
  // A request the drive has replaced says nothing about the one that replaced it.
  if ((requestId !== undefined && requestId !== (outcome.requestId ?? null)) || outcome.requestId === null || (id && isSuperseded(ctx, id))) return;
  if (error === null) ctx.sql.exec('UPDATE drive_source_pending SET last_error = NULL WHERE file_id = ?', [fileId]);
  if (typeof error !== 'string') return;
  const held = waiting === true;
  ctx.sql.exec('UPDATE drive_source_pending SET last_error = ?, failed_at = ?, attempts = attempts + ? WHERE file_id = ?',
    [error.slice(0, 500), ctx.now(), held ? 0 : 1, fileId]);
  if (id) putWrite(ctx, failedKey(fileId), { requestId: outcome.requestId, retryOf: outcome.retryOf, eventId: id, ...(held ? { waiting: true } : {}) } satisfies Outcome);
}

/**
 * The sign-in mark, as the connector asks for it at the start of each call; a call a3doc then answers
 * clears it, which releases what waits. Files can wait with no mark left: a send that ended after the
 * sign-in it waited for, or one from before there were marks whose login works again. Then the answer
 * is a mark that asks nobody for anything, so that the next good call still releases them.
 */
export function signInMark(ctx: OperationContext): unknown {
  const held = readWrite(ctx, SIGN_IN_KEY);
  if (held || !countWaiting(ctx)) return held;
  const source = ctx.sql.query<{ connection_id: string }>('SELECT connection_id FROM drive_source WHERE id = 1')[0];
  return source ? { connectionId: source.connection_id, mark: 'waiting', reason: 'expired', since: ctx.now(), needed: false } : null;
}

type Build = (fileId: string) => { payload: Record<string, unknown> & { files: unknown[] }; attachmentId: string; folderId: string };

/** The space is signed in: ask for every waiting file anew. Each leaves the waiting list as it is asked for. */
export function releaseWaiting(ctx: OperationContext, build: Build) {
  for (const row of waitingRows(ctx)) {
    let built: ReturnType<Build>;
    try {
      built = build(row.file_id);
      if (built.attachmentId !== row.attachment_id) throw new Error('changed');
    } catch {
      // In the trash, or no longer the bytes that were asked for: a person decides, with Retry.
      failWaiting(ctx, row.file_id, 'This file changed or was in the trash when the space was signed in again.');
      continue;
    }
    const retryOf = takeFailedRequest(ctx, row.file_id);
    ctx.sql.exec('UPDATE drive_source_pending SET last_error = NULL, failed_at = NULL, attempts = 0 WHERE file_id = ?', [row.file_id]);
    // Whoever sent it could write to these folders then; one that is gone now is left out.
    const alsoIn: string[] = [];
    for (const id of (readWrite(ctx, alsoInKey(row.file_id)) as string[] | null) ?? []) {
      const folder = ctx.sql.query<{ path: string }>('SELECT path FROM drive_folders WHERE id = ?', [id])[0];
      if (folder && id !== built.folderId && !alsoIn.includes(folder.path)) alsoIn.push(folder.path);
    }
    ctx.emit({
      type: 'a3doc.files-requested', schemaVersion: 1, entity: { entityType: 'file', entityId: row.file_id }, piiClass: 'none',
      payload: { ...built.payload, alsoIn, requestId: beginSourceSend(ctx, row.file_id, retryOf), ...(retryOf ? { retryOf } : {}) },
    });
  }
}

function failWaiting(ctx: OperationContext, fileId: string, error: string) {
  const { eventId, requestId, retryOf } = outcomeOf(ctx, fileId);
  putWrite(ctx, failedKey(fileId), { eventId, requestId, retryOf } satisfies Outcome);
  ctx.sql.exec('UPDATE drive_source_pending SET last_error = ? WHERE file_id = ?', [error, fileId]);
}

/** Stop sends for the old destination, including those whose failure could not be recorded. */
export function stopSourceSends(ctx: OperationContext, customerChanged = false) {
  for (const row of ctx.sql.query<{ file_id: string }>('SELECT file_id FROM drive_source_pending')) {
    const { eventId } = outcomeOf(ctx, row.file_id);
    if (eventId) supersede(ctx, eventId);
    putWrite(ctx, failedKey(row.file_id), { requestId: null } satisfies Outcome);
  }
  // A provisional claim has no confirmed content. Once its send stops, late content cannot finish it.
  ctx.sql.exec("DELETE FROM drive_source_items WHERE kind = 'file' AND status = 'claimed' AND entity_id IN (SELECT file_id FROM drive_source_pending)");
  ctx.sql.exec('UPDATE drive_source_pending SET last_error = ?, failed_at = ?',
    [customerChanged
      ? 'The a3doc upload customer changed before this send was confirmed. Retry sends it with the current customer.'
      : 'This space was connected to another a3doc account or folder before this send was confirmed. Retry sends it there.', ctx.now()]);
}

/** The one renewal a dead session token gets: the first claim for it stands, and is answered to every later one. */
export function claimRenewal(ctx: OperationContext, key: string, value: unknown) {
  const asked = value as { mark?: unknown; dead?: unknown }, held = readWrite(ctx, key) as typeof asked | null;
  if (held && held.mark === asked.mark && held.dead === asked.dead) return held;
  putWrite(ctx, key, value);
  return value;
}

/** How long a person has to enter a3doc's code and come back with the address. */
const SIGN_IN_ATTEMPT_MS = 15 * 60_000;
type Attempt = { id: string; login: string; expiresAt: string };
const attemptKey = (principal: string) => `a3doc:attempt:${principal}`;

/** Open this person's one sign-in attempt for `login`; an earlier one of theirs ends. */
export function openSignInAttempt(ctx: OperationContext, id: string, login: string) {
  putWrite(ctx, attemptKey(ctx.principal), { id, login, expiresAt: new Date(Date.parse(ctx.now()) + SIGN_IN_ATTEMPT_MS).toISOString() } satisfies Attempt);
}

/** Use the attempt up, whatever comes of it: false when it is not this person's, not for this login, over, or used. */
export function useSignInAttempt(ctx: OperationContext, id: string, login: string): boolean {
  const key = attemptKey(ctx.principal), held = readWrite(ctx, key) as Attempt | null;
  if (!held || held.id !== id) return false;
  ctx.sql.exec('DELETE FROM drive_source_writes WHERE key = ?', [key]);
  return held.login === login && Date.parse(held.expiresAt) > Date.parse(ctx.now());
}
