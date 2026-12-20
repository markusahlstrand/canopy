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
import type { FileSourceConflict } from '@substrat-run/contracts';
import { ulid, type OperationContext } from '@substrat-run/kernel';
import { connectorOf } from './connector-declaration.js';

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
type Outcome = { eventId?: string; waiting?: true; requestId?: string | null; retryOf?: string; s3ConnectionId?: string; refused?: boolean; arrived?: boolean; asked?: BucketRequest; at?: string };
/** What one send to the bucket was asked to do: with the content, what tells a late one from the newest. */
type BucketRequest = { conflict: FileSourceConflict; directory: string; name: string };
const sameRequest = (a: BucketRequest | undefined, b: unknown) => {
  const { conflict, directory, name } = (b ?? {}) as Partial<BucketRequest>;
  return !a || conflict === undefined || (a.conflict === conflict && a.directory === directory && a.name === name);
};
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
    && sendsWithVersion(readSourceRow(ctx), connectionId);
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

type SourceRow = NonNullable<ReturnType<typeof readSourceRow>>;
/** Whether the space's source (on this connection, when one is given) is sent each version as it is recorded. */
const sendsWithVersion = (source: SourceRow | undefined, connectionId = source?.connection_id): source is SourceRow =>
  !!source && source.connection_id === connectionId && connectorOf(source.provider).uploads?.when === 'with-version';

/**
 * A new bucket send can land; older a3doc deliveries stay fenced off (`requestId: null`).
 *
 * Nothing is kept here about what the bucket holds. Whether an object may be written over is decided
 * where it is written, by the connector, from the object itself.
 */
export function beginBucketSend(ctx: OperationContext, fileId: string, connectionId: string, asked: BucketRequest) {
  putWrite(ctx, failedKey(fileId), { requestId: null, s3ConnectionId: connectionId, asked, at: ctx.now() } satisfies Outcome);
}

/** How long a send may go without a word from its connector. The platform may have ended it, and never says so. */
export const SEND_GIVEN_UP_MS = 20 * 60_000;
const NOT_CONFIRMED = 'The storage has not confirmed this file, so it may or may not be there. Retry sends it again, and makes no second copy.';

/** When the send still out was asked for. One from before that was noted is as old as its version. */
export function sendBegan(ctx: OperationContext, fileId: string): string {
  return outcomeOf(ctx, fileId).at ?? ctx.sql.query<{ at: string }>(
    `SELECT v.created_at AS at FROM drive_source_pending p JOIN drive_file_versions v ON v.file_id = p.file_id AND v.blob_ref = p.attachment_id
      WHERE p.file_id = ? ORDER BY v.created_at DESC LIMIT 1`, [fileId])[0]?.at ?? new Date(0).toISOString();
}

/**
 * Where a file's send to its source stands: `going`, `failed`, or `unconfirmed`, which is one nothing
 * has been heard of for too long. Null when there is none. Only a send that goes with its version can
 * be unconfirmed: asked again, it finds what it wrote. Other sources may file a document twice.
 */
export function sendStands(ctx: OperationContext, fileId: string): 'going' | 'failed' | 'unconfirmed' | null {
  const row = ctx.sql.query<{ last_error: string | null }>('SELECT last_error FROM drive_source_pending WHERE file_id = ?', [fileId])[0];
  if (!row) return null;
  if (row.last_error) return 'failed';
  return sendsWithVersion(readSourceRow(ctx)) && Date.parse(ctx.now()) - Date.parse(sendBegan(ctx, fileId)) >= SEND_GIVEN_UP_MS ? 'unconfirmed' : 'going';
}

/** How the send still out was asked to treat a taken name: a retry keeps to it. */
export const askedConflict = (ctx: OperationContext, fileId: string) => outcomeOf(ctx, fileId).asked?.conflict;

/** Did the send still out reach the bucket? Its pending row stays until the file has landed. */
export function sendArrived(ctx: OperationContext, fileId: string, connectionId: string) {
  const outcome = outcomeOf(ctx, fileId);
  return outcome.s3ConnectionId === connectionId && outcome.arrived === true;
}

/**
 * What content the bucket holds means for a file whose own send is not confirmed yet.
 *
 * `older`: it is an earlier version this space sent, so the newer one on its way stays current.
 * `other`: the bucket refused the send because it had other content by that name, and this is that.
 * Null: nothing special, the ordinary rules hold.
 */
export function unconfirmedSend(ctx: OperationContext, fileId: string, connectionId: string, shown: string | null, incoming: string): 'older' | 'other' | null {
  const source = readSourceRow(ctx);
  if (!sendsWithVersion(source, connectionId) || !shown) return null;
  if (!ctx.sql.query('SELECT file_id FROM drive_source_pending WHERE file_id = ? AND attachment_id = ?', [fileId, shown]).length) return null;
  if (ctx.sql.query('SELECT id FROM drive_file_versions WHERE file_id = ? AND blob_ref = ?', [fileId, incoming]).length) return 'older';
  const outcome = outcomeOf(ctx, fileId);
  return outcome.s3ConnectionId === connectionId && outcome.refused ? 'other' : null;
}

/**
 * The bucket's own file is shown now and the person's is a version of it: said on the file. The
 * refusal is spent with that, so bringing theirs back is an ordinary new version, which replaces.
 */
export function keepInHistory(ctx: OperationContext, fileId: string) {
  ctx.sql.exec('UPDATE drive_source_pending SET last_error = ?, failed_at = ? WHERE file_id = ?', [KEPT_IN_HISTORY, ctx.now(), fileId]);
  putWrite(ctx, failedKey(fileId), { ...outcomeOf(ctx, fileId), refused: undefined } satisfies Outcome);
}

/** What a version kept in the history says once the bucket's file by its name is gone. */
const NAME_FREE_AGAIN = "Your storage had another file by this name, and it is gone now. Retry to send yours.";

/**
 * The bucket's file by this name is gone: the version written here that never got there, or null.
 *
 * Canopy has the only copy of it, so it outlives the object it was refused for, and is shown again if
 * that object was shown in its place. One that did arrive was deleted with the object.
 */
export function outlivesObject(ctx: OperationContext, fileId: string, connectionId: string): string | null {
  const outcome = outcomeOf(ctx, fileId);
  if (outcome.s3ConnectionId !== connectionId || outcome.arrived) return null;
  const unsent = ctx.sql.query<{ id: string; current_version_id: string | null }>(
    `SELECT v.id, f.current_version_id FROM drive_source_pending p JOIN drive_files f ON f.id = p.file_id
      JOIN drive_file_versions v ON v.file_id = p.file_id AND v.blob_ref = p.attachment_id
      WHERE p.file_id = ? ORDER BY v.id = f.current_version_id DESC, v.created_at DESC LIMIT 1`, [fileId])[0];
  if (!unsent) return null;
  if (unsent.id !== unsent.current_version_id) ctx.sql.exec('UPDATE drive_source_pending SET last_error = ? WHERE file_id = ?', [NAME_FREE_AGAIN, fileId]);
  return unsent.id;
}

/** The send still out: its content, the folder it is for, and what was asked. What a delivery checks before it writes. */
export function readBucketSend(ctx: OperationContext, fileId: string) {
  const pending = ctx.sql.query<{ attachment_id: string; name: string; path: string }>(
    'SELECT p.attachment_id, f.name, d.path FROM drive_source_pending p JOIN drive_files f ON f.id = p.file_id JOIN drive_folders d ON d.id = f.folder_id WHERE p.file_id = ?', [fileId])[0];
  const asked = outcomeOf(ctx, fileId).asked ?? null;
  // Renamed or moved since it was asked for: written there now, it would be a second file. Retry sends it to where it is.
  const there = !!pending && (!asked || (asked.name === pending.name && asked.directory === pending.path));
  return { attachmentId: there ? pending.attachment_id : null, folder: normalFolder(readSourceRow(ctx)?.folder ?? ''), asked };
}

/** How one delivery to the bucket went, and whether it failed for good. One for content a newer version has replaced says nothing: null. */
export function recordBucketOutcome(ctx: OperationContext, fileId: string, value: unknown): { error: string | null; refused: boolean } | null {
  const { error, attachmentId, refused, asked } = (value ?? {}) as { error?: unknown; attachmentId?: unknown; refused?: unknown; asked?: unknown };
  const source = readSourceRow(ctx), outcome = outcomeOf(ctx, fileId);
  if (!source || outcome.s3ConnectionId !== source.connection_id) return null;
  const pending = ctx.sql.query<{ attachment_id: string }>('SELECT attachment_id FROM drive_source_pending WHERE file_id = ?', [fileId])[0];
  if (!pending || pending.attachment_id !== attachmentId || !sameRequest(outcome.asked, asked)) return null;
  if (error === null) ctx.sql.exec('UPDATE drive_source_pending SET last_error = NULL WHERE file_id = ?', [fileId]);
  else if (typeof error === 'string') {
    ctx.sql.exec('UPDATE drive_source_pending SET last_error = ?, failed_at = ?, attempts = attempts + 1 WHERE file_id = ?', [error.slice(0, 500), ctx.now(), fileId]);
  } else return null;
  putWrite(ctx, failedKey(fileId), { ...outcome, refused: error !== null && refused === true ? true : undefined, arrived: error === null ? true : undefined } satisfies Outcome);
  return { error, refused: refused === true };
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
  const outcome = outcomeOf(ctx, fileId), waiting = isWaiting(row.last_error, outcome), unconfirmed = sendStands(ctx, fileId) === 'unconfirmed';
  // The bucket's own file is current now: the unsent one is a version, and only restoring it sends it.
  const inHistory = sendsWithVersion(source) && !ctx.sql.query(
    'SELECT f.id FROM drive_files f JOIN drive_file_versions v ON v.id = f.current_version_id WHERE f.id = ? AND v.blob_ref = ?', [fileId, row.attachment_id]).length;
  return {
    state: waiting ? 'waiting' as const : row.last_error || unconfirmed ? 'failed' as const : 'sending' as const,
    error: waiting && !outcome.waiting ? 'a3doc needs someone to sign in to this space again.' : unconfirmed ? NOT_CONFIRMED : row.last_error,
    failedAt: row.failed_at, attempts: row.attempts, provider: source.provider,
    ...(inHistory ? { inHistory } : {}), ...(unconfirmed ? { unconfirmed } : {}),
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
