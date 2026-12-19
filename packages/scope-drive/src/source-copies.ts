/**
 * Taking Canopy's copy of a file away once the space's own storage holds it (#512).
 *
 * In a space whose files live at its source, only the backup folders keep a copy here. This file is
 * the one place that decides whether a copy may go. If anything is unsure, the bytes stay.
 *
 * - **The connector must be able to open the file again** (`servesAgain`). Where it can't, every
 *   door here answers "nothing". No other question is asked about which source it is.
 * - **What goes by itself** is the content a file shows, written after this began, once the storage
 *   has given the same bytes back. Everything older, and every earlier version (held nowhere else),
 *   goes only after a person saw the count and agreed to exactly those.
 * - **In order**: the text read from it is stored by itself; the connector reads the object back and
 *   compares it; `drive/release-copy` asks every question again, in one transaction, and stops
 *   pointing at the bytes; only then are they removed. Stopping anywhere leaves more bytes than
 *   needed, never fewer, and the next run carries on.
 * - **What must outlive the bytes** is in the copy's own record: hash and size (so a save still
 *   knows the object as this file's), and its text.
 *
 * A version's `source` says where its content is: `blob` here, `external` at the source, `removed`
 * nowhere any more. `blob_ref` keeps naming the attachment it was, so a landing still knows it.
 */
import { substratError, type HandlerInput, type HandlerOutput } from '@substrat-run/contracts';
import { assertAllowed, readAttachmentText, ulid, type AttachmentTextState, type OperationContext, type OperationHandler } from '@substrat-run/kernel';
import { connectorOf } from './connector-declaration.js';
import { DRIVE_PERM } from './manifest.js';
import { inAChange } from './source-changes.js';
import { putWrite, readSourceRow, readWrite } from './source-send.js';
import type { copyOperations, CopyToCheck, OldCopies } from '../spec/copies.js';

/** How long the storage's word counts. Longer, and it is asked again. */
export const CONFIRMED_FOR_MS = 10 * 60_000;
/** A new version is left alone this long: what reads it (labels, Memory, flows) is started just after it. */
export const SETTLE_MS = 10 * 60_000;
/** When one that could not go is looked at again. */
const LATER_MS = 10 * 60_000, REFUSED_MS = 6 * 60 * 60_000, TAKEN_MS = 10 * 60_000;
/** Copies one call looks at, and the texts and removals one run gets. */
const LOOK_AT = 50, TEXTS = 5, REMOVALS = 10;

const COPY = 'copy:of:', DROP = 'copy:drop:', SINCE = 'copy:since';
interface KeptText { status: AttachmentTextState['status']; id?: string; truncated: boolean; extractor: string | null; detail: string | null; updatedAt: string }
/** What is known of one content, by the attachment it is or was. */
interface CopyRecord {
  fileId?: string; sha256?: string; size?: number; mime?: string;
  /** A person agreed to this one, for this connection; `agreedShown`: as content the storage holds, so only while it is. */
  agreed?: string;
  agreedShown?: boolean;
  /** Its file was moved to another folder since. */
  moved?: true;
  /** The storage said no backup folder holds it. Before that its text is not stored a second time. */
  outside?: true;
  checked?: { at: string; connectionId: string; etag?: string };
  text?: KeptText;
  /** Not looked at again before this. */
  notBefore?: string;
  /** Nothing points at the bytes since. */
  released?: string;
  /** The bytes are gone. */
  removed?: string;
}
const recordOf = (ctx: OperationContext, id: string) => (readWrite(ctx, COPY + id) ?? {}) as CopyRecord;
const note = (ctx: OperationContext, id: string, change: Partial<CopyRecord>) => putWrite(ctx, COPY + id, { ...recordOf(ctx, id), ...change } satisfies CopyRecord);
const forget = (ctx: OperationContext, key: string) => ctx.sql.exec('DELETE FROM drive_source_writes WHERE key = ?', [key]);
const later = (ctx: OperationContext, ms: number) => new Date(Date.parse(ctx.now()) + ms).toISOString();
const fileRef = (id: string) => ({ entityType: 'file', entityId: id }) as const;

type Attachment = { entity_type: string; entity_id: string; size: number; content_type: string; sha256: string };
const attachmentOf = (ctx: OperationContext, id: string) => ctx.sql.query<Attachment>(
  'SELECT entity_type, entity_id, size, content_type, sha256 FROM _substrat_attachments WHERE id = ?', [id])[0];

/** A content by its attachment, also once its bytes are gone (`held: false`). */
export function contentOf(ctx: OperationContext, id: string): (Attachment & { held: boolean }) | undefined {
  const record = recordOf(ctx, id), row = attachmentOf(ctx, id);
  if (row) return { ...row, held: !record.released };
  return record.released && record.fileId && record.sha256 !== undefined
    ? { entity_type: 'file', entity_id: record.fileId, size: record.size ?? 0, content_type: record.mime ?? '', sha256: record.sha256, held: false } : undefined;
}

/** The bound source, when it can hand a file out again. The one question about what it is. */
function servingSource(ctx: OperationContext) {
  const source = readSourceRow(ctx);
  return source && connectorOf(source.provider).servesAgain ? source : null;
}

// ── why a copy stays ─────────────────────────────────────────────────────────

type Version = { id: string; file_id: string; source: string; keep: number; created_at: string; blob_ref: string };
interface Candidate { attachment: Attachment; fileId: string; itemId: string; shown: boolean; versions: Version[] }

/**
 * What is asked of every copy and has no index to ask it by, read once for all of them: the versions
 * that point at each, what is on its way to the source, and what is being changed there.
 */
function around(ctx: OperationContext, ids: readonly string[] | 'all') {
  const some = ids === 'all' ? '' : `IN (${ids.map(() => '?').join(', ')})`, given = ids === 'all' ? [] : [...ids];
  const versions = new Map<string, Version[]>();
  for (const v of ctx.sql.query<Version>(`SELECT id, file_id, source, keep, created_at, blob_ref FROM drive_file_versions WHERE blob_ref ${some || 'IS NOT NULL'}`, given)) {
    const held = versions.get(v.blob_ref);
    if (held) held.push(v); else versions.set(v.blob_ref, [v]);
  }
  const waiting = new Set<string>();
  for (const p of ctx.sql.query<{ file_id: string; attachment_id: string }>('SELECT file_id, attachment_id FROM drive_source_pending')) waiting.add(p.file_id).add(p.attachment_id);
  return { versions, waiting, changing: inAChange(ctx) };
}

/**
 * Whether this attachment is one the rule takes away, from what the drive itself knows; a string is
 * why not. A backup folder is not known here: the connector and the settings page answer that.
 */
function candidate(ctx: OperationContext, id: string, { versions: pointing, waiting, changing } = around(ctx, [id])): Candidate | string {
  const source = servingSource(ctx);
  if (!source) return 'the source can\'t open a file again';
  const attachment = attachmentOf(ctx, id);
  // Mail's bytes belong to the message's folder, and its other parts may share them.
  if (attachment?.entity_type !== 'file' || recordOf(ctx, id).released) return 'not a copy';
  const versions = pointing.get(id) ?? [];
  if (!versions.length || versions.some((v) => v.source !== 'blob' || v.file_id !== attachment.entity_id)) return 'something else points at it';
  if (versions.some((v) => v.keep)) return 'a person keeps this version';
  if (waiting.has(id) || waiting.has(attachment.entity_id)) return 'waiting to be sent, or failed to';
  const file = ctx.sql.query<{ state: string; current_version_id: string | null; path: string; name: string }>('SELECT f.state, f.current_version_id, d.path, f.name FROM drive_files f JOIN drive_folders d ON d.id = f.folder_id WHERE f.id = ?', [attachment.entity_id])[0];
  if (file?.state !== 'live') return 'in the trash';
  // Deleted there, this copy is what the trash was said to keep.
  if (changing(file.path ? `${file.path}/${file.name}` : file.name)) return 'it is being changed on the storage, or that failed';
  const item = ctx.sql.query<{ item_id: string; status: string }>(
    "SELECT item_id, status FROM drive_source_items WHERE kind = 'file' AND entity_id = ? AND connection_id = ?", [attachment.entity_id, source.connection_id])[0];
  const shown = versions.some((v) => v.id === file.current_version_id);
  if (item?.status !== 'ready' && (shown || item?.status !== 'at-source')) return 'the storage has not confirmed the file';
  return { attachment, fileId: attachment.entity_id, itemId: item.item_id, shown, versions };
}

/** Written after this was first asked, and after the backup folders last changed, and never moved: one a person need not agree to. */
const isNew = (ctx: OperationContext, id: string, c: Candidate, since: string | null) => c.shown && !recordOf(ctx, id).moved && since !== null && c.versions.every((v) => v.created_at > since);

/**
 * Whether a person's yes still covers this copy. One given for the content shown was given because
 * the storage holds it: once the file shows something else, this may be the last copy of it, and it
 * is counted again as an earlier version.
 */
const agreedTo = (record: CopyRecord, connectionId: string, c: Candidate) => record.agreed === connectionId && (!record.agreedShown || c.shown);

/** The files flows are not done with, and every run under way; read once for all copies looked at. */
function reading(ctx: OperationContext) {
  const files = (sql: string) => new Set(ctx.sql.query<{ file_id: string }>(sql).map((row) => row.file_id));
  return {
    queued: files('SELECT DISTINCT file_id FROM drive_automation_queue'),
    delivering: files("SELECT DISTINCT file_id FROM drive_flow_deliveries WHERE state IN ('proposed', 'approved', 'running', 'failed')"),
    runs: ctx.sql.query<{ job: string; instance: string; payload: string }>("SELECT job, instance, payload FROM _substrat_job_runs WHERE status = 'running'"),
  };
}

/** Whether something still reads the bytes, or is about to. */
function inUse(ctx: OperationContext, id: string, c: Candidate, { queued, delivering, runs } = reading(ctx)): string | null {
  if (c.versions.some((v) => Date.parse(v.created_at) > Date.parse(ctx.now()) - SETTLE_MS)) return 'just written';
  // A text that failed is not finished: the bytes are all there is to read it from again.
  const text = readAttachmentText(ctx, id);
  if (!text || text.status === 'pending' || text.status === 'failed') return 'its text has not been read';
  if (queued.has(c.fileId)) return 'flows have not seen it';
  if (delivering.has(c.fileId)) return 'a flow is not done with it';
  // Text, labels, Memory and flows are runs of their own. One that names no file may be about any.
  for (const run of runs) {
    if (run.job === COPY_REMOVAL_JOB) continue;
    if (run.instance === id) return 'its text is being read';
    let about: unknown;
    try { about = (JSON.parse(run.payload) as { fileId?: unknown } | null)?.fileId; } catch { about = undefined; }
    if (about === c.fileId || (about === undefined && OPEN_ENDED.includes(run.job))) return 'something is still reading it';
  }
  return null;
}
/** The worker's run that removes copies: the only one that does not count as a reader. */
export const COPY_REMOVAL_JOB = 'remove-copies';
/** Runs that take files as they go, so their payload names none. */
const OPEN_ENDED = ['automation', 'flow-backfill'];

/** The text of the content a file shows must be stored by itself first: removing an attachment takes its text along. */
function textKept(ctx: OperationContext, id: string, c: Candidate): 'kept' | 'missing' | 'reading' | 'lost' {
  // Nothing can search or show an earlier version's text.
  if (!c.shown) return 'kept';
  if (readAttachmentText(ctx, id)?.status !== 'indexed') return 'kept';
  const copy = recordOf(ctx, id).text?.id;
  if (!copy || !attachmentOf(ctx, copy)) return 'missing';
  const state = readAttachmentText(ctx, copy);
  if (!state || state.status === 'pending') return 'reading';
  return ctx.sql.query(`SELECT a.attachment_id FROM _substrat_search__attachment_text a JOIN _substrat_search__attachment_text b ON b.body = a.body
    WHERE a.attachment_id = ? AND b.attachment_id = ?`, [id, copy]).length ? 'kept' : 'lost';
}

/** The candidates worth looking at now, the longest untouched first. One that stays is put off, so it holds up no other. */
function lookAt(ctx: OperationContext, take: (id: string, c: Candidate, record: CopyRecord) => boolean) {
  const source = servingSource(ctx);
  if (!source) return;
  let since = readWrite(ctx, SINCE) as string | null;
  if (since === null) putWrite(ctx, SINCE, since = ctx.now());
  const rows = ctx.sql.query<{ id: string }>(
    `SELECT DISTINCT a.id, json_extract(w.value, '$.notBefore') AS due FROM drive_source_items i
      JOIN drive_files f ON f.id = i.entity_id AND f.state = 'live'
      JOIN drive_file_versions v ON v.file_id = f.id AND v.source = 'blob'
      JOIN _substrat_attachments a ON a.id = v.blob_ref AND a.entity_type = 'file'
      LEFT JOIN drive_source_writes w ON w.key = ? || a.id
      WHERE i.connection_id = ? AND i.kind = 'file' AND i.status IN ('ready', 'at-source')
        AND (json_extract(w.value, '$.agreed') = ? OR (v.id = f.current_version_id AND v.created_at > ?))
        AND (due IS NULL OR due <= ?)
      ORDER BY due, a.id LIMIT ?`, [COPY, source.connection_id, source.connection_id, since, ctx.now(), LOOK_AT]);
  if (!rows.length) return;
  const known = around(ctx, rows.map(({ id }) => id)), readers = reading(ctx);
  for (const { id } of rows) {
    const c = candidate(ctx, id, known), record = recordOf(ctx, id);
    if (typeof c === 'string' || !(agreedTo(record, source.connection_id, c) || isNew(ctx, id, c, since)) || inUse(ctx, id, c, readers)) { note(ctx, id, { notBefore: later(ctx, LATER_MS) }); continue; }
    if (!take(id, c, record)) return;
  }
}

const confirmed = (ctx: OperationContext, record: CopyRecord, connectionId: string) =>
  record.checked?.connectionId === connectionId && Date.parse(record.checked.at) > Date.parse(ctx.now()) - CONFIRMED_FOR_MS;

// ── what is left of a copy ───────────────────────────────────────────────────

/** The text stored by itself belongs to nobody now: its few bytes go too. */
function dropText(ctx: OperationContext, id: string) {
  const { text, ...rest } = recordOf(ctx, id);
  if (!text) return;
  putWrite(ctx, COPY + id, rest);
  if (!text.id) return;
  putWrite(ctx, DROP + text.id, ctx.now());
}

/**
 * The source holds other content now, or none: a version that was only there is gone for good, and
 * what is stored of the text of one still held here is of no more use.
 */
export function leaveSource(ctx: OperationContext, fileId: string, except: string | null = null) {
  const gone = ctx.sql.query<{ id: string; blob_ref: string }>(
    "SELECT id, blob_ref FROM drive_file_versions WHERE file_id = ? AND source = 'external' AND blob_ref IS NOT NULL AND id IS NOT ?", [fileId, except]);
  for (const version of gone) {
    ctx.sql.exec("UPDATE drive_file_versions SET source = 'removed', external_key = NULL, etag = NULL WHERE id = ?", [version.id]);
    dropText(ctx, version.blob_ref);
  }
  for (const { blob_ref } of ctx.sql.query<{ blob_ref: string }>(
    "SELECT DISTINCT blob_ref FROM drive_file_versions WHERE file_id = ? AND source = 'blob' AND blob_ref IS NOT NULL", [fileId])) dropText(ctx, blob_ref);
}

/** These files are in another folder now. It may have been a backup folder that kept their copies, so those go only once a person agrees. */
export function movedCopies(ctx: OperationContext, fileIds: readonly string[]) {
  if (!servingSource(ctx)) return;
  for (const fileId of fileIds) for (const { blob_ref } of ctx.sql.query<{ blob_ref: string }>("SELECT DISTINCT blob_ref FROM drive_file_versions WHERE file_id = ? AND source = 'blob' AND blob_ref IS NOT NULL", [fileId])) {
    note(ctx, blob_ref, { moved: true, outside: undefined, checked: undefined, agreed: undefined });
  }
}

/** The same content is copied in again (its folder is backed up now): the version has its bytes back. */
export function copiedAgain(ctx: OperationContext, versionId: string, was: string, attachmentId: string) {
  ctx.sql.exec("UPDATE drive_file_versions SET source = 'blob', blob_ref = ?, external_key = NULL, etag = NULL WHERE id = ?", [attachmentId, versionId]);
  dropText(ctx, was);
}

/** The text of a version whose bytes are at the source: where it is stored, and what is known of it. */
export function keptText(ctx: OperationContext, attachmentId: string): { id: string; state: AttachmentTextState } | null {
  const { text } = recordOf(ctx, attachmentId);
  if (!text) return null;
  const { id, ...known } = text;
  if (!id) return { id: attachmentId, state: { ...known, attachmentId, bytes: null } };
  const stored = readAttachmentText(ctx, id);
  return stored ? { id, state: { ...stored, ...known, status: stored.status } } : null;
}

/**
 * SQL: the attachment that holds the text of version `v`, also once that text is stored by itself.
 * Compared with `t.attachment_id` it is one index lookup per version; asked the other way round
 * (whose text is `t`?) it reads every file for every text.
 */
export const TEXT_OF_VERSION = `CASE v.source WHEN 'blob' THEN v.blob_ref
      WHEN 'external' THEN (SELECT json_extract(c.value, '$.text.id') FROM drive_source_writes c WHERE c.key = '${COPY}' || v.blob_ref) END`;

// ── old copies ───────────────────────────────────────────────────────────────

const clean = (path: string) => path.split('/').map((part) => part.trim()).filter(Boolean).join('/');
/** Old copies outside the folders that keep one, which nobody has agreed to yet; with `all`, new ones too. Reads only. */
function oldOnes(ctx: OperationContext, keptIn: readonly string[], all = false): { id: string; size: number; shown: boolean }[] {
  const source = servingSource(ctx);
  if (!source) return [];
  const since = readWrite(ctx, SINCE) as string | null, kept = keptIn.map(clean);
  const rows = ctx.sql.query<{ id: string; path: string }>(
    `SELECT DISTINCT a.id, d.path FROM drive_source_items i
      JOIN drive_files f ON f.id = i.entity_id AND f.state = 'live' JOIN drive_folders d ON d.id = f.folder_id
      JOIN drive_file_versions v ON v.file_id = f.id AND v.source = 'blob'
      JOIN _substrat_attachments a ON a.id = v.blob_ref AND a.entity_type = 'file'
      WHERE i.connection_id = ? AND i.kind = 'file' AND i.status IN ('ready', 'at-source') ORDER BY a.id`, [source.connection_id]);
  const known = around(ctx, 'all');
  return rows.flatMap(({ id, path }) => {
    const at = clean(path);
    if (kept.some((folder) => !folder || at === folder || at.startsWith(`${folder}/`))) return [];
    const c = candidate(ctx, id, known);
    return typeof c === 'string' || (!all && isNew(ctx, id, c, since)) || agreedTo(recordOf(ctx, id), source.connection_id, c) ? [] : [{ id, size: c.attachment.size, shown: c.shown }];
  });
}
const total = (rows: { size: number }[]) => ({ count: rows.length, bytes: rows.reduce((sum, row) => sum + row.size, 0) });
const summed = (rows: ReturnType<typeof oldOnes>): OldCopies => ({ ...total(rows), earlier: total(rows.filter((row) => !row.shown)) });

// ── the doors ────────────────────────────────────────────────────────────────

const ok = { ok: true as const };
const COPY_RANGE = [COPY, `${COPY}~`];
/** The folders that keep a copy may have changed: nothing confirmed before counts, and nothing there now goes by itself. */
export function copiesAsTheyAre(ctx: OperationContext) {
  ctx.sql.exec("UPDATE drive_source_writes SET value = json_remove(value, '$.checked', '$.outside') WHERE key >= ? AND key < ?", COPY_RANGE);
  // What a backup folder held was kept on purpose, however new: it goes only once a person agrees.
  if (readWrite(ctx, SINCE) !== null) putWrite(ctx, SINCE, ctx.now());
}

export const copyHandlers = {
  'drive/old-copies': async (ctx, input) => {
    assertAllowed(await ctx.check(DRIVE_PERM.manage));
    return { old: servingSource(ctx) ? summed(oldOnes(ctx, input.keptIn, input.all)) : null };
  },
  'drive/confirm-old-copies': async (ctx, input) => {
    assertAllowed(await ctx.check(DRIVE_PERM.manage));
    const source = servingSource(ctx);
    if (!source) throw substratError('conflict', 'Nothing can be removed here: files can\'t be opened from the connected storage yet.');
    const rows = oldOnes(ctx, input.keptIn), now = summed(rows), { seen } = input;
    if (now.count !== seen.count || now.bytes !== seen.bytes || now.earlier.count !== seen.earlier.count || now.earlier.bytes !== seen.earlier.bytes) {
      throw substratError('conflict', 'The copies changed since they were counted. Look at the new count first.');
    }
    for (const { id, shown } of rows) note(ctx, id, { agreed: source.connection_id, agreedShown: shown, notBefore: undefined });
    return { confirmed: rows.length };
  },
  'drive/recheck-copies': async (ctx) => {
    assertAllowed(await ctx.check(DRIVE_PERM.manage));
    copiesAsTheyAre(ctx);
    return ok;
  },
  'drive/copies-to-check': async (ctx, input) => {
    assertAllowed(await ctx.check(DRIVE_PERM.landSource));
    const copies: CopyToCheck[] = [];
    lookAt(ctx, (id, c, record) => {
      if (confirmed(ctx, record, readSourceRow(ctx)!.connection_id)) return true;
      // Asked once before its text is stored, for whether a backup folder holds it, and then after.
      const text = textKept(ctx, id, c);
      if (text !== 'kept' && (text !== 'missing' || record.outside)) return true;
      // Put off until it is answered, so one that fails every time holds up no other.
      note(ctx, id, { notBefore: later(ctx, TAKEN_MS) });
      copies.push({ attachmentId: id, itemId: c.itemId, sha256: c.attachment.sha256, size: c.attachment.size, shown: c.shown });
      return copies.length < input.limit;
    });
    return { copies };
  },
  'drive/copy-checked': async (ctx, input) => {
    assertAllowed(await ctx.check(DRIVE_PERM.landSource));
    const source = servingSource(ctx), { attachmentId: id, answer } = input;
    if (!source || typeof candidate(ctx, id) === 'string') return ok;
    if (answer === 'same') note(ctx, id, { outside: true, checked: { at: ctx.now(), connectionId: source.connection_id, ...(input.etag ? { etag: input.etag } : {}) }, notBefore: undefined });
    else if (answer === 'again') note(ctx, id, { outside: true, checked: undefined, notBefore: undefined });
    else {
      // In a backup folder: its text goes with it, and what was agreed to is not what it is now.
      if (answer === 'kept') dropText(ctx, id);
      note(ctx, id, { outside: undefined, checked: undefined, notBefore: later(ctx, REFUSED_MS), ...(answer === 'kept' ? { agreed: undefined } : {}) });
    }
    return ok;
  },
  'drive/copy-facts': async (ctx, input) => {
    assertAllowed(await ctx.check(DRIVE_PERM.landSource));
    const content = contentOf(ctx, input.attachmentId);
    if (!content) return { facts: null };
    if (input.keep && content.held) {
      dropText(ctx, input.attachmentId);
      note(ctx, input.attachmentId, { outside: undefined, checked: undefined, agreed: undefined, notBefore: later(ctx, REFUSED_MS) });
    }
    return { facts: { fileId: content.entity_id, sha256: content.sha256, size: content.size, held: content.held } };
  },
  'drive/copies-next': async (ctx) => {
    assertAllowed(await ctx.check(DRIVE_PERM.manage));
    const texts: { attachmentId: string; fileId: string; name: string; text: string }[] = [], release: string[] = [];
    const source = servingSource(ctx);
    if (!source) return { texts, release, remove: [] };
    lookAt(ctx, (id, c, record) => {
      const text = textKept(ctx, id, c);
      if (text === 'lost') {
        // It can't be stored by itself word for word, so the copy stays.
        dropText(ctx, id);
        note(ctx, id, { notBefore: later(ctx, 4 * REFUSED_MS) });
      } else if (text === 'missing' && record.outside && texts.length < TEXTS) {
        const row = ctx.sql.query<{ body: string; name: string }>(
          'SELECT t.body, f.name FROM _substrat_search__attachment_text t JOIN drive_files f ON f.id = ? WHERE t.attachment_id = ?', [c.fileId, id])[0];
        if (row) texts.push({ attachmentId: id, fileId: c.fileId, name: row.name, text: row.body });
      } else if (text === 'kept' && release.length < REMOVALS && confirmed(ctx, record, source.connection_id)) release.push(id);
      return texts.length < TEXTS || release.length < REMOVALS;
    });
    const dropped = ctx.sql.query<{ key: string }>('SELECT key FROM drive_source_writes WHERE key >= ? AND key < ? LIMIT ?', [DROP, `${DROP}~`, REMOVALS]).map(({ key }) => key.slice(DROP.length));
    const released = ctx.sql.query<{ key: string }>(
      `SELECT key FROM drive_source_writes WHERE key >= ? AND key < ? AND json_extract(value, '$.released') IS NOT NULL AND json_extract(value, '$.removed') IS NULL LIMIT ?`,
      [...COPY_RANGE, REMOVALS]).map(({ key }) => key.slice(COPY.length));
    return { texts, release, remove: [...released, ...dropped] };
  },
  'drive/keep-copy-text': async (ctx, input) => {
    assertAllowed(await ctx.check(DRIVE_PERM.manage));
    const { attachmentId: id, textAttachmentId } = input;
    const c = candidate(ctx, id), text = attachmentOf(ctx, textAttachmentId), state = readAttachmentText(ctx, id);
    if (text?.entity_type !== 'file' || textAttachmentId === id || ctx.sql.query('SELECT id FROM drive_file_versions WHERE blob_ref = ?', [textAttachmentId]).length) throw substratError('validation_failed', 'that is not a stored text');
    dropText(ctx, id);
    // The file changed while its text was stored, or is backed up now: nothing needs it.
    if (typeof c === 'string' || !recordOf(ctx, id).outside || !c.shown || text.entity_id !== c.fileId || state?.status !== 'indexed') { putWrite(ctx, DROP + textAttachmentId, ctx.now()); return ok; }
    note(ctx, id, { text: { status: state.status, id: textAttachmentId, truncated: state.truncated, extractor: state.extractor, detail: state.detail, updatedAt: state.updatedAt } });
    return ok;
  },
  'drive/release-copy': async (ctx, input) => {
    assertAllowed(await ctx.check(DRIVE_PERM.manage));
    const id = input.attachmentId, stays = (kept: string) => ({ released: false, kept });
    const c = candidate(ctx, id);
    if (typeof c === 'string') return stays(c);
    const source = servingSource(ctx)!, record = recordOf(ctx, id);
    if (!agreedTo(record, source.connection_id, c) && !isNew(ctx, id, c, readWrite(ctx, SINCE) as string | null)) return stays('nobody has agreed to remove it');
    const reader = inUse(ctx, id, c);
    if (reader) return stays(reader);
    if (textKept(ctx, id, c) !== 'kept') return stays('its text is not stored by itself');
    if (!confirmed(ctx, record, source.connection_id)) return stays('the storage has not confirmed it just now');
    const now = ctx.now(), text = readAttachmentText(ctx, id)!, { attachment } = c;
    // Nothing shows an earlier version's text: one stored while it was the content shown goes too.
    if (!c.shown) dropText(ctx, id);
    putWrite(ctx, COPY + id, {
      fileId: c.fileId, sha256: attachment.sha256, size: attachment.size, mime: attachment.content_type, released: now,
      ...(c.shown ? { text: text.status === 'indexed' && record.text ? record.text : { status: text.status, truncated: text.truncated, extractor: text.extractor, detail: text.detail, updatedAt: text.updatedAt } } : {}),
    } satisfies CopyRecord);
    const file = ctx.sql.query<{ folder_id: string; current_version_id: string | null }>('SELECT folder_id, current_version_id FROM drive_files WHERE id = ?', [c.fileId])[0]!;
    for (const version of c.versions) {
      const shown = version.id === file.current_version_id;
      ctx.sql.exec('UPDATE drive_file_versions SET source = ?, external_key = ?, etag = ? WHERE id = ?',
        [shown ? 'external' : 'removed', shown ? c.itemId : null, shown ? record.checked?.etag ?? null : null, version.id]);
    }
    // Whoever has the file open reads it again. No arrival is queued: nothing arrived.
    ctx.emit({ type: 'drive.file-written', schemaVersion: 1, entity: fileRef(c.fileId), piiClass: 'none', payload: { id: c.fileId, folder_id: file.folder_id, current_version_id: file.current_version_id } });
    return { released: true };
  },
  'drive/copy-removed': async (ctx, input) => {
    assertAllowed(await ctx.check(DRIVE_PERM.manage));
    const id = input.attachmentId;
    if (attachmentOf(ctx, id)) throw substratError('conflict', 'its bytes are still there');
    forget(ctx, DROP + id);
    const record = recordOf(ctx, id);
    if (record.released && !record.removed) note(ctx, id, { removed: ctx.now() });
    return ok;
  },
} satisfies { [K in keyof typeof copyOperations]: OperationHandler<HandlerInput<(typeof copyOperations)[K]>, HandlerOutput<(typeof copyOperations)[K]>> };
