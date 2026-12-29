/**
 * An a3doc folder as a Substrat file source (#2 after Microsoft 365 channel files): reads are a
 * sync that lands `fileSourceChange` through the vertical's own operation, writes are the
 * `a3doc.files-requested` event. Design: canopy `documentation/planning/connected-spaces-file-sources.md`.
 *
 * - **The binding** (`bindA3docScope`) names a container by its path under the root ("Todos"),
 *   resolves it to the container id once, and keeps the id. It also records whether the signed-in
 *   a3doc user may upload at all (`canUpload`); a binding that may not refuses every write.
 * - **Item ids.** A file is `<documentId>@<containerId>`, because a3doc files one document in
 *   several containers and each placement is its own item. A folder is `c<containerId>`.
 * - **Names are stable.** A name, once given, is kept in connector state and changes only when that
 *   item's own a3doc title (or a folder's own name) changes. A clash suffixes the item that arrives
 *   later with its document number (a folder with its container id), so removing a sibling never
 *   renames another item. A document this connector uploaded gets the name its request asked for.
 * - **Reads.** a3doc has no change feed: documents are read newest-modified first, down to the last
 *   high-water mark minus {@link OVERLAP_MS}, which covers the October hour that happens twice and
 *   ties on the mark itself. Wall-clock `DateModified` is not trusted alone as a version: the item
 *   keeps a fingerprint, and an item last modified inside an ambiguous hour has its bytes compared
 *   with the landed sha256 on the next full pass. A full pass runs at least every
 *   {@link FULL_PASS_EVERY_MS}.
 * - **Deletes land only on an answer about that item.** A placement missing from its document's own
 *   `ContainersId` is `moved-out`. A held item a full pass never presented is checked on its own: a
 *   title search scoped to its container, then `Download` of the document. Never a walk's silence.
 *   A folder missing from the tree is held, not deleted: a3doc offers no read about one container.
 * - **Writes** add documents; a3doc can never replace one, so `conflict: 'replace'` is refused. A
 *   request may name `alsoIn` folders too: one document is filed in all of them (its categories). A
 *   ledger row per event records each upload as `attempted` before the call, so a retry whose
 *   answer was lost first looks for the document it may already have made and adopts it only when
 *   its bytes hash to the attachment's.
 */
import {
  errorCodeOf,
  FILE_SOURCE_MAX_FILE_BYTES,
  fileSourceChange,
  fileSourceUpsertAnswer,
  fileSourceWriteRequest,
  isScopeGateRefusal,
  scopeId as scopeIdSchema,
  substratError,
  tenantId as tenantIdSchema,
  type ConnectionId,
  type DomainEvent,
  type FileSourceChange,
} from '@substrat-run/contracts';
import { z } from 'zod';
import { ConnectorRefusal, bytesStream, connectorUploadBody, type ConnectorHandler, type ConnectorOptions, type ScopeHost, type SizedByteStream, type ConnectorContext, type ScopedConnectionContext } from '@substrat-run/kernel';
import {
  A3DOC_MFA,
  A3docError,
  A3docMfaRequiredError,
  A3docSessionEndedError,
  A3DOC_ROOT_CONTAINER,
  canUploadAs,
  isAmbiguousA3Date,
  parseA3Date,
  type A3Container,
  type A3docClient,
  type A3Document,
} from './client.js';
import { A3DOC_PROVIDER, a3docSecret, a3docUploadCustomerMark, clientFor, nowOf, openA3docConnection, type A3docOptions } from './connection.js';
import { A3docRenewalPendingError, keepSignIn, withA3docSession, type A3docCallOptions } from './session.js';
import { SIGN_IN_WHY } from './sign-in.js';

// ── the public contract ──────────────────────────────────────────────────────

/** The event a vertical emits to put files in its bound a3doc folder. */
export const A3DOC_FILES_EVENT = 'a3doc.files-requested';
/** Its payload: a file-source write, plus the other folders each document is filed in. */
export const a3docWriteRequest = fileSourceWriteRequest.extend({
  alsoIn: z.array(z.string()).max(10).default([]),
  requestId: z.string().optional(),
  /**
   * A person's retry of a request that failed for good: its id. The retry starts from that
   * request's ledger, so a document the failed request did file is adopted, never filed again.
   */
  retryOf: z.string().max(100).optional(),
});

/** How far behind the high-water mark an incremental pass reads again. */
export const OVERLAP_MS = 2 * 60 * 60 * 1000;
/** How often a pass is a full one, whatever the cursor says. */
export const FULL_PASS_EVERY_MS = 24 * 60 * 60 * 1000;
/**
 * How long an upload nobody answered may still turn up in a3doc: more than a dispatch may run. Until
 * then no request sends the file again, the same one included, so a platform's retries must outlast it.
 */
const UPLOAD_SETTLE_MS = 150_000;
/** Documents per page of `GetDocumentsExtended`. */
export const PAGE_SIZE = 100;
/** Pages one call reads before it stops and leaves the rest to the next. */
export const SYNC_PAGES_PER_CALL = 20;
/** Held items one call checks on their own after a full pass did not present them. */
export const SYNC_VERIFY_PER_CALL = 50;
/** A sync's per-request timeout: long enough to download a file at the cap. */
export const SYNC_TIMEOUT_MS = 120_000;
/** Pages of one folder's own documents a folder check reads; newest first, so new ones come first. */
export const FOLDER_PAGES_PER_CHECK = 4;
/** Documents one call downloads while checking folders; the rest are left to the next call. */
export const FOLDER_DOWNLOADS_PER_CALL = 15;
/** Held documents a folder check asks about one by one when the folder no longer lists them. */
export const FOLDER_VERIFY_PER_CHECK = 5;
/** More files newly refused in one pass than this is not about the files: the sync fails as a whole. */
export const MAX_REFUSED = 50;

// ── state ────────────────────────────────────────────────────────────────────

const KEY = 'a3doc:';
const BINDING_PREFIX = `${KEY}binding:`;
export const bindingKey = (scope: string) => `${BINDING_PREFIX}${scope}`;
/**
 * Set by a bind, so a sign-in too: the next read is a full one. A bind is told nothing of the state
 * kept so far, so it cannot set aside the last full read itself; what it writes is kept.
 */
export const boundKey = (scope: string) => `${KEY}bound:${scope}`;
/** Per item. Keyed by the bound container too, so a binding to another container starts clean. */
const itemPrefix = (b: Pick<A3docBinding, 'scopeId' | 'containerId'>) => `${KEY}item:${b.scopeId}:${b.containerId}:`;
const writeKey = (eventId: string) => `${KEY}write:${eventId}`;
/** What an upload sent, by the document a3doc made for it ({@link Requested}). */
const requestedKey = (scope: string, documentId: string) => `${KEY}requested:${scope}:${documentId}`;
const refusedKey = (b: Pick<A3docBinding, 'scopeId' | 'containerId'>) => `${KEY}refused:${b.scopeId}:${b.containerId}`;

/**
 * The name a file was sent under, and the version that was sent. The version proves where the
 * document came from: while the drive still shows it, newer content of the document follows it.
 */
interface Requested { name?: string; attachmentId?: string }

/** Refused placements and the warning last sent to each folder. */
interface RefusedFiles {
  items: Record<string, RefusedFile>;
  /** Null when a folder check may have changed the warning and a sweep must confirm it. */
  told: Record<string, string | null>;
  noticeRevision?: string;
}
interface RefusedFile {
  documentId: string;
  containerId: number;
  name: string;
  title?: string;
  error: string;
  /** What was tried: the same again can only be refused again, so it waits for the next full pass. */
  tried: string;
  /** The ordinary pass that last saw it or attempted to verify it. Folder checks leave this alone. */
  seenIn?: string;
}

export interface A3docBinding {
  scopeId: string;
  tenantId: string;
  vertical: string;
  /** The vertical's operation each change lands through. */
  operation: string;
  /** The permission that operation checks, held by the connection on the scope. */
  permission: string;
  /** The container's path under the root as it was bound; `''` is the root itself. */
  folder: string;
  containerId: number;
  boundAt: string;
  /** Whether the a3doc user may upload (its role); a binding that may not refuses every write. */
  canUpload: boolean;
  /** The customer uploads are filed under when the credential names none: read from the folder at bind. */
  customerId?: string;
  /** The newest `DateModified` landed, as UTC ISO; absent until the first full pass completed. */
  highWater?: string;
  /** When the last full pass completed. */
  lastFull?: string;
  /** Set once a full pass has produced a report. */
  reported?: true;
  /** A pass in progress, saved after every page so a cut-off pass resumes there. */
  pass?: SyncPass;
  lastSync?: { syncedAt: string; changes: number; unplaced?: number };
  /** Set when the bound container is gone from the tree; the binding refuses until bound again. */
  folderMissing?: { since: string };
}

interface SyncPass {
  id: string;
  full: boolean;
  /** The next page of documents to read. */
  page: number;
  startedAt: string;
  changes: number;
  /** The newest `DateModified` this pass has seen, UTC ISO. */
  highWater?: string;
  /** Set once every page was read: held items the pass did not present, still to be checked one by one. */
  verify?: string[];
  /** Files newly refused in this pass. */
  refused?: number;
  /** What this pass has read so far; absent on a pass from before reports existed. */
  tally?: Pick<A3docSyncReport, 'total' | 'read' | 'skipped' | 'skippedContainers'>;
}

interface ItemEntry {
  kind: 'file' | 'folder';
  /** The container the item sits in (a folder's parent; a file's own placement). */
  parentId: number;
  path: string;
  name: string;
  /** What the name was made from: a folder's a3doc name, a file's title + type. */
  source: string;
  documentId?: string;
  /** The document's a3doc title: what the per-item check searches by. */
  title?: string;
  code?: number;
  dateModified?: string;
  size?: number;
  /** The landed content's attachment and its sha256. */
  attachmentId: string | null;
  sha256?: string | null;
  /** The drive holds a3doc's modified date for it; items landed before it kept dates lack this. */
  dated?: true;
  /** Held without bytes: over the size cap. */
  tooLarge?: boolean;
  /** `dateModified` names a wall-clock time that happened twice. */
  ambiguous?: boolean;
  seenIn?: string;
}

// ── naming ───────────────────────────────────────────────────────────────────

/** A name a path segment can carry: no slashes, never empty. */
const segment = (name: string | undefined, fallback: string) => {
  const clean = (name ?? '').trim().replace(/[\/\\]/g, '-');
  return !clean || clean === '.' || clean === '..' ? fallback : clean;
};
const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
const extOf = (doc: A3Document) => (doc.Type ?? '').replace(/^\.+/, '').trim().toLowerCase();
const sourceOf = (doc: A3Document) => `${doc.Title ?? ''}${doc.Type ?? ''}`;

/** `<Title>.<ext>`, without doubling an extension the title already ends in. */
export function fileNameOf(doc: A3Document): string {
  const ext = extOf(doc);
  let stem = segment(doc.Title, doc.Id);
  if (ext && stem.toLowerCase().endsWith(`.${ext}`)) stem = stem.slice(0, -(ext.length + 1));
  return ext ? `${stem}.${ext}` : stem;
}

/** `Factura.pdf` + `1042` → `Factura (1042).pdf`. */
export function withSuffix(name: string, suffix: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (${suffix})${name.slice(dot)}` : `${name} (${suffix})`;
}

// ── the binding ──────────────────────────────────────────────────────────────

/**
 * Declare that a connection syncs one scope with one a3doc container.
 *
 * Refuses a path that does not resolve to a container, and a connection that does not hold the
 * operation's permission on the scope, so a sweep can never be configured to read a folder and
 * then fail to land it.
 */
export async function bindA3docScope(
  host: ScopeHost,
  input: { connectionId: ConnectionId; tenantId: string; scopeId: string; vertical: string; operation: string; permission: string; folder?: string },
  options: A3docOptions,
): Promise<A3docBinding> {
  const tenant = tenantIdSchema.parse(input.tenantId);
  const scope = scopeIdSchema.parse(input.scopeId);
  const granted = await host.connectionGrantsInScope(tenant, scope);
  if (!granted.some((g) => g.connectionId === input.connectionId && g.permission === input.permission)) {
    throw new Error(
      `connection ${input.connectionId} does not hold '${input.permission}' on scope ${input.scopeId} — ` +
        `a sweep would read the folder and then fail to land it. Grant it first, then bind.`,
    );
  }
  const conn = await openA3docConnection(host.admin, options, { id: input.connectionId, tenantId: input.tenantId, vertical: input.vertical });
  const segments = (input.folder ?? '').split('/').map((s) => s.trim()).filter(Boolean);
  const container = containerAtPath(await conn.client.containersTree(), segments);
  if (!container) throw substratError('conflict', `no a3doc folder at '${segments.join('/')}'`);
  const me = await conn.client.userInfo();
  const sample = await conn.client.listDocuments({ containerId: container.id, children: true, pageIndex: 0, pageSize: 1 });

  const binding: A3docBinding = {
    scopeId: input.scopeId,
    tenantId: input.tenantId,
    vertical: input.vertical,
    operation: input.operation,
    permission: input.permission,
    folder: segments.join('/'),
    containerId: container.id,
    boundAt: nowOf(options).toISOString(),
    canUpload: canUploadAs(me.role),
    ...(sample.documents[0]?.CustomerId ? { customerId: sample.documents[0].CustomerId } : {}),
  };
  // The same container bound again keeps its cursor and any unfinished pass, so a re-bind neither
  // re-lands the folder nor starts a long read over.
  const prior = await readBinding(host, input.connectionId, input.scopeId);
  if (prior && prior.containerId === binding.containerId) {
    if (prior.highWater) binding.highWater = prior.highWater;
    if (prior.lastFull) binding.lastFull = prior.lastFull;
    if (prior.lastSync) binding.lastSync = prior.lastSync;
    // The space drops its report when the folder is named differently ("Todos/Facturas" for
    // "Facturas"), so only the same name keeps `reported`; without it the next pass reads in full
    // and writes the report again, under the name the space now shows.
    if (prior.reported && prior.folder === binding.folder) binding.reported = prior.reported;
    if (prior.pass) binding.pass = prior.pass;
  }
  await host.admin.putConnectorState(input.connectionId, bindingKey(input.scopeId), binding);
  return binding;
}

/**
 * The container a path of names leads to from the root; `[]` is the root itself. a3doc shows the
 * root as a folder ("Todos"), so a path may start with its name; a real child of that name wins.
 */
function containerAtPath(tree: A3Container[], segments: string[]): A3Container | null {
  const root = findContainer(tree, A3DOC_ROOT_CONTAINER);
  return folderUnder(root, segments) ?? (segments[0] === root?.name.trim() ? folderUnder(root, segments.slice(1)) : null);
}

/** The container a path of names leads to from `from`; `[]` is `from` itself. */
function folderUnder(from: A3Container | null, segments: string[]): A3Container | null {
  let at = from;
  for (const s of segments) {
    const next: A3Container | undefined = (at?.children ?? []).find((c) => c.name.trim() === s || segment(c.name, String(c.id)) === s);
    if (!next) return null;
    at = next;
  }
  return at;
}

export async function listA3docBindings(host: ScopeHost, connectionId: ConnectionId): Promise<A3docBinding[]> {
  const rows = await host.admin.listConnectorState(connectionId, BINDING_PREFIX);
  return rows.filter((r) => r.value !== null && typeof r.value === 'object').map((r) => r.value as A3docBinding);
}

/** Stop syncing a scope (a tombstone: connector state has no delete). */
export async function unbindA3docScope(host: ScopeHost, connectionId: ConnectionId, scopeId: string): Promise<void> {
  await host.admin.putConnectorState(connectionId, bindingKey(scopeId), null);
}

/** The storage surface shared by self-hosted and vertical-defined execution. */
type A3docState = Pick<ScopeHost['admin'], 'getConnectorState' | 'putConnectorState' | 'listConnectorState'>;

async function readBinding(host: { admin: A3docState }, connectionId: string, scopeId: string) {
  const value = await host.admin.getConnectorState(connectionId as ConnectionId, bindingKey(scopeId));
  return value && typeof value === 'object' ? (value as A3docBinding) : undefined;
}

async function readItems(host: { admin: A3docState }, connectionId: string, binding: A3docBinding) {
  const prefix = itemPrefix(binding);
  const index = new Map<string, ItemEntry>();
  for (const row of await host.admin.listConnectorState(connectionId as ConnectionId, prefix)) {
    if (row.value && typeof row.value === 'object') index.set(row.key.slice(prefix.length), row.value as ItemEntry);
  }
  return index;
}

// ── writes ───────────────────────────────────────────────────────────────────

/** The write ledger row for one event. */
interface WriteLedger {
  status: 'pending' | 'done';
  /** The drive has asked for the file anew (a `retryOf` this event): this one must not upload any more. */
  superseded?: boolean;
  startedAt: string;
  files: {
    attachmentId: string;
    name: string;
    /** Written before `Upload` is called: what a lost answer is reconciled against. */
    attempted?: { at: string; containerId: number; title: string; sha256: string };
    documentId?: string;
  }[];
}

/**
 * The dispatch: add each named attachment to the bound folder as a new a3doc document.
 *
 * **Idempotency.** `Upload` takes no idempotency key and always adds a document, so the ledger
 * records `attempted` before each upload and the `documentId` after. A redelivery skips every file
 * with an id. A file left `attempted` without one (the answer was lost) is reconciled before it is
 * uploaded again: documents with its title in its container are read back, and one whose bytes hash
 * to the attachment's is adopted as that attempt's. A same-titled document with other bytes, made
 * by a person, is never adopted.
 *
 * `fail` checks the name before uploading. That is best-effort: a3doc has no create-if-absent, so
 * a person in a3doc's web app can add the same name between the check and the upload.
 */
export function a3docFilesConnector(options: A3docOptions): ConnectorHandler {
  return (ctx, event) => dispatchFiles(ctx, event, options);
}

/** Upload engine shared with a vertical-defined connector's fenced capability. */
async function dispatchFiles(
  ctx: { scopeId: string; admin: A3docState; connection(provider: string): Promise<Pick<Awaited<ReturnType<ConnectorContext['connection']>>, 'id' | 'secret' | 'fetch' | 'openAttachmentStream'>> },
  event: DomainEvent,
  options: A3docOptions,
  session?: A3docClient,
): Promise<void> {
    const payload = a3docWriteRequest.parse(event.payload);
    if (payload.conflict === 'replace') {
      throw substratError('validation_failed', "a3doc cannot replace a document: write with 'rename' or 'fail'");
    }
    const conn = await ctx.connection(A3DOC_PROVIDER);
    const binding = await readBinding(ctx, conn.id, ctx.scopeId);
    if (!binding) throw new Error(`no a3doc folder is bound for scope ${ctx.scopeId} on this connection`);
    if (binding.folderMissing) throw folderMissingError();
    if (!binding.canUpload) throw substratError('forbidden', "this a3doc user can't upload: its role may only read");

    const secret = a3docSecret.parse(conn.secret);
    const customerId = secret.customerId ?? binding.customerId;
    if (!customerId) throw new Error('a3doc upload needs a customer: set it on the connection, or bind a folder that has documents');

    const items = await readItems(ctx, conn.id, binding);
    const client = session ?? clientFor(conn.fetch, secret, options);
    // The names the sync gave folders first (they may carry a clash suffix); a folder not synced
    // yet is found in a3doc's live tree, under the bound container.
    let tree: A3Container[] | undefined;
    const containerAt = async (path: string) => {
      const directory = path.replace(/^\/+|\/+$/g, '');
      const id = !directory
        ? binding.containerId
        : (folderIdAt(items, directory) ??
          folderUnder(findContainer((tree ??= await client.containersTree()), binding.containerId), directory.split('/'))?.id ??
          null);
      if (id === null) throw substratError('conflict', `a3doc can't create folders, and '${directory}' does not exist there`);
      return id;
    };
    const containerId = await containerAt(payload.directory);
    // Every extra folder resolves before anything uploads: a document filed in fewer than asked is not undone.
    const containerIds = [containerId];
    for (const path of payload.alsoIn) {
      const id = await containerAt(path);
      if (!containerIds.includes(id)) containerIds.push(id);
    }
    const namesHere = new Set([...items.values()].filter((e) => e.kind === 'file' && e.parentId === containerId).map((e) => e.name));

    const key = writeKey(event.id);
    let prior = (await ctx.admin.getConnectorState(conn.id, key)) as WriteLedger | undefined;
    if (prior?.superseded) return;
    if (!prior && payload.retryOf) {
      // Its attempts and documents carry over: an `attempted` row is reconciled below, a filed one skipped.
      const earlier = (await ctx.admin.getConnectorState(conn.id, writeKey(payload.retryOf))) as WriteLedger | undefined;
      if (earlier) {
        const { superseded: _, ...rest } = earlier;
        prior = JSON.parse(JSON.stringify(rest)) as WriteLedger;
        await ctx.admin.putConnectorState(conn.id, key, prior);
      }
    }
    if (prior?.status === 'done') {
      for (const file of prior.files) if (file.documentId) {
        await ctx.admin.putConnectorState(conn.id, requestedKey(binding.scopeId, file.documentId), { name: file.name, attachmentId: file.attachmentId } satisfies Requested);
      }
      return;
    }
    const ledger: WriteLedger = prior ?? { status: 'pending', startedAt: nowOf(options).toISOString(), files: [] };
    if (!prior) await ctx.admin.putConnectorState(conn.id, key, ledger);

    for (const f of payload.files) {
      let row = ledger.files.find((r) => r.attachmentId === f.attachmentId);
      if (row?.documentId) continue;
      const opened = await conn.openAttachmentStream(f.attachmentId);
      if (!opened) throw new Error(`attachment ${f.attachmentId} is not one this event's entity holds`);
      if (opened.record.size !== f.size || opened.body.length !== f.size) {
        await opened.body.stream.getReader().cancel().catch(() => {});
        throw new Error(`attachment ${f.attachmentId} is not the ${f.size} bytes the event declared`);
      }
      const bytes = await bytesOf(opened.body);
      const sha256 = await sha256Hex(bytes);
      const name = segment(f.name ?? opened.record.filename, f.attachmentId);
      const dot = name.lastIndexOf('.');
      const title = dot > 0 ? name.slice(0, dot) : name;
      const extension = dot > 0 ? name.slice(dot + 1) : '';

      let documentId: string | null = null;
      if (row?.attempted) {
        documentId = await adoptOwnUpload(client, row.attempted, binding.containerId);
        // The earlier request may still be on its way into a3doc, and then uploading now files it twice.
        if (!documentId && nowOf(options).getTime() - Date.parse(row.attempted.at) < UPLOAD_SETTLE_MS) {
          throw new Error('a3doc did not answer the last upload of this file. Canopy checks in a few minutes whether it arrived before sending it again.');
        }
      }
      if (!documentId) {
        if (payload.conflict === 'fail' && (namesHere.has(name) || (await client.findByTitle({ containerId, children: false, title })).length)) {
          throw substratError('conflict', `'${name}' already exists in that a3doc folder`);
        }
        if (!row) {
          row = { attachmentId: f.attachmentId, name };
          ledger.files.push(row);
        }
        const before = row.attempted;
        row.attempted = { at: nowOf(options).toISOString(), containerId, title, sha256 };
        await ctx.admin.putConnectorState(conn.id, key, ledger);
        try {
          documentId = await client.upload({ containerIds, customerId, title, extension, bytes });
        } catch (error) {
          // a3doc said no, so this attempt filed nothing and leaves no doubt behind it.
          if (refusedOutright(error)) {
            if (before) row.attempted = before; else delete row.attempted;
            await ctx.admin.putConnectorState(conn.id, key, ledger).catch(() => undefined);
          }
          throw error;
        }
      }
      // Either path above left `row` in the ledger: adopted means it was attempted, uploaded means it was just pushed.
      row!.documentId = documentId;
      // The sync names this document as asked, which is how the vertical recognises its own upload.
      await ctx.admin.putConnectorState(conn.id, requestedKey(binding.scopeId, documentId), { name, attachmentId: f.attachmentId } satisfies Requested);
      await ctx.admin.putConnectorState(conn.id, key, ledger);
    }
    await ctx.admin.putConnectorState(conn.id, key, { ...ledger, status: 'done' });
}

/** Whether a3doc answered an upload with a refusal, the session's included, rather than not at all. */
const refusedOutright = (error: unknown) => error instanceof A3docRenewalPendingError || error instanceof A3docMfaRequiredError
  || error instanceof A3docSessionEndedError || (error instanceof A3docError && error.code !== 0);

/**
 * The document an earlier attempt made, if one in its container has its title and its bytes. A
 * send can wait days for a sign-in, and the gestoría may have refiled the document by then: so one
 * anywhere under the bound folder counts too, when a3doc dates it no earlier than the attempt.
 */
async function adoptOwnUpload(client: A3docClient, attempted: NonNullable<WriteLedger['files'][number]['attempted']>, boundId: number) {
  const tried = new Set<string>();
  const ours = async (docs: A3Document[]) => {
    for (const doc of docs) {
      if (tried.has(doc.Id)) continue;
      tried.add(doc.Id);
      const bytes = await client.download(doc.Id);
      if (bytes && (await sha256Hex(bytes)) === attempted.sha256) return doc.Id;
    }
    return null;
  };
  const since = Date.parse(attempted.at) - 5 * 60_000;
  return (await ours(await client.findByTitle({ containerId: attempted.containerId, children: false, title: attempted.title })))
    ?? ours((await client.findByTitle({ containerId: boundId, children: true, title: attempted.title }))
      .filter((doc) => Date.parse(parseA3Date(doc.DateModified) ?? '') >= since));
}

/** The container a held folder path names, under the bound folder. */
function folderIdAt(items: Map<string, ItemEntry>, path: string): number | null {
  for (const [id, e] of items) if (e.kind === 'folder' && e.path === path) return Number(id.slice(1));
  return null;
}

const folderMissingError = () => new Error('the bound a3doc folder no longer exists — bind the scope again');

/** Register the write dispatch on a host that runs it (self-host, the control plane). */
export function registerA3docFilesConnector(host: ScopeHost, options: A3docOptions & { id?: string; retry?: ConnectorOptions }): void {
  host.registerConnector(options.id ?? A3DOC_PROVIDER, A3DOC_FILES_EVENT, a3docFilesConnector(options), {
    ...FILES_RETRY,
    ...options.retry,
    provider: A3DOC_PROVIDER,
  });
}

/**
 * Register for ROUTING ONLY, on a CP-less host: the delivery becomes a `connector:a3doc` intent
 * and the control plane, which holds the credential, runs the dispatch.
 */
export function declareA3docFilesConnector(host: ScopeHost, options: { id?: string; retry?: ConnectorOptions } = {}): void {
  host.registerConnector(
    options.id ?? A3DOC_PROVIDER,
    A3DOC_FILES_EVENT,
    async () => {
      throw new Error('a3doc: this host registered the connector for routing only — the dispatching host runs it');
    },
    { ...FILES_RETRY, ...options.retry, provider: A3DOC_PROVIDER },
  );
}

const FILES_RETRY: ConnectorOptions = { maxAttempts: 8, baseDelayMs: 5_000, maxDelayMs: 900_000, timeoutMs: 120_000 };

// ── reads: the sync ──────────────────────────────────────────────────────────

/**
 * What a full pass found, for whoever asks why a space looks the way it does. Counts and a3doc
 * folder ids only: no titles, so it can sit where any member of the space may read it.
 */
export interface A3docSyncReport {
  /** The source this read belongs to: a read finishing after a rebind must not speak for the new one. */
  connectionId: string;
  folder: string;
  at: string;
  /** False while the pass is still working through its pages. */
  complete: boolean;
  /** Documents a3doc says the bound folder holds, itself and everything under it. */
  total: number;
  /** Documents this pass has read from a3doc. */
  read: number;
  /** Read documents with no placement in the bound folder's tree, so nothing landed for them. */
  skipped: number;
  /** A few of the folders those documents named instead. */
  skippedContainers: number[];
  /** Files this space holds from a3doc after this call. */
  files: number;
}

/** Where a report is kept in the scope's source journal; `drive/get-source` reads it back. */
export const SYNC_REPORT_KEY = 'a3doc:sync-report';
const SKIPPED_CONTAINERS_KEPT = 5;

export interface A3docSyncResult {
  scopeId: string;
  /** Changes landed by this call. */
  changes: number;
  full: boolean;
  /** Pages of documents this call read. */
  pages: number;
  /** False when the call stopped at a budget; the next call resumes where it stopped. */
  complete: boolean;
  /** Set when the binding was unbound or bound again while this call ran; it stopped without writing it back. */
  superseded?: true;
  /** Set for a full pass. A later incremental pass reads only what changed, so it says nothing about the folder. */
  report?: A3docSyncReport;
  /** Set when the call checked folders instead of continuing the pass: what each check found. */
  folders?: A3docFolderCheck[];
}

/** One folder checked against a3doc: its own documents read again, and the ones gone from it asked about. */
export interface A3docFolderCheck {
  /** The folder's path in the space, as asked (`''` is the bound folder itself). */
  path: string;
  /** Changes landed for this folder. */
  changes: number;
  /**
   * False when a budget stopped the check (downloads, or removals still to ask about): another
   * call carries it on, skipping what already landed. A listing cut at the page cap is complete:
   * repeating it would read the same pages, and the ordinary pass reads the rest.
   */
  complete: boolean;
  /** Set when a3doc's tree no longer has a folder at this path. */
  missing?: true;
  /** Set when this folder's check failed: a3doc's own words. */
  error?: string;
  /** Set beside `error` when the folder was not read for want of a session: nothing is broken. */
  waiting?: true;
  /** Files in it the drive refused, while the rest of the check went well. */
  notice?: string;
}

/**
 * The vertical's operation that records how a folder's check went (`{ folderId, changes, error }`),
 * and the id of the space's top folder. With it a refused file is shown on its folder and the sync
 * carries on; without it nobody would see the refusal, so it fails the sync.
 */
export interface A3docShowRefused { operation: string; rootFolderId: string; revisionKey?: string }

type SyncFilesOptions = A3docCallOptions & {
  maxPages?: number; maxVerify?: number; pageSize?: number;
  /** Check these folders (paths in the space) instead of continuing the pass. */
  folders?: string[]; maxDownloads?: number; folderPages?: number; folderVerify?: number;
  showRefused?: A3docShowRefused;
};

/**
 * Sync ONE bound scope: folders from the tree, then documents newest-modified first, landing each
 * change through the binding's operation and saving where the next page starts.
 *
 * Landing is **at least once**, keyed by `itemId`: a change is landed, then its bytes, then the
 * item state that says so, and a failure between those steps lands the change again next call.
 */
export async function syncA3docScope(
  host: ScopeHost,
  connectionId: ConnectionId,
  binding: A3docBinding,
  options: A3docOptions & { maxPages?: number; maxVerify?: number; pageSize?: number },
): Promise<A3docSyncResult> {
  const timed = { ...options, timeoutMs: options.timeoutMs ?? SYNC_TIMEOUT_MS };
  const conn = await openA3docConnection(host.admin, timed, { id: connectionId, tenantId: binding.tenantId, vertical: binding.vertical });
  return syncFiles(host, connectionId, binding, options, conn.client);
}

/** One sync engine for both execution models; it never opens a credential itself. */
async function syncFiles(
  host: {
    admin: A3docState;
    getConnectorScope(...args: Parameters<ScopeHost['getConnectorScope']>): Promise<Pick<Awaited<ReturnType<ScopeHost['getConnectorScope']>>, 'invoke'>>;
    getConnectorAttachments(...args: Parameters<ScopeHost['getConnectorAttachments']>): Promise<Pick<Awaited<ReturnType<ScopeHost['getConnectorAttachments']>>, 'upload'>>;
  },
  connectionId: ConnectionId,
  binding: A3docBinding,
  options: SyncFilesOptions,
  client: A3docClient,
): Promise<A3docSyncResult> {
  if (binding.folderMissing) throw folderMissingError();
  const now = nowOf(options);

  /** Write the binding back onto what is stored NOW, and only while it is still this binding. */
  const save = async (patch: Partial<A3docBinding>, opts: { endPass?: boolean } = {}) => {
    const stored = await readBinding(host, connectionId, binding.scopeId);
    if (!stored || stored.boundAt !== binding.boundAt || stored.containerId !== binding.containerId) return false;
    const next: A3docBinding = { ...stored, ...patch };
    if (opts.endPass) delete next.pass;
    await host.admin.putConnectorState(connectionId, bindingKey(binding.scopeId), next);
    return true;
  };

  // The folder first: gone from the tree marks the binding and stops, never a fall back to the root.
  const tree = await client.containersTree();
  const bound = findContainer(tree, binding.containerId);
  if (!bound) {
    await save({ folderMissing: { since: now.toISOString() } });
    throw folderMissingError();
  }

  const prefix = itemPrefix(binding);
  const index = await readItems(host, connectionId, binding);
  const itemsByDocument = new Map<string, Set<string>>();
  const namesByContainer = new Map<number, Map<string, Set<string>>>();
  /** Keep document placements and occupied file names aligned with the held-item index. */
  const indexFile = (id: string, entry: ItemEntry, add: boolean) => {
    if (entry.kind !== 'file') return;
    if (entry.documentId) {
      let ids = itemsByDocument.get(entry.documentId);
      if (add && !ids) itemsByDocument.set(entry.documentId, (ids = new Set()));
      if (add) ids!.add(id);
      else if (ids) {
        ids.delete(id);
        if (!ids.size) itemsByDocument.delete(entry.documentId);
      }
    }
    let names = namesByContainer.get(entry.parentId);
    if (add && !names) namesByContainer.set(entry.parentId, (names = new Map()));
    let ids = names?.get(entry.name);
    if (add && !ids) names!.set(entry.name, (ids = new Set()));
    if (add) ids!.add(id);
    else if (ids) {
      ids.delete(id);
      if (!ids.size) names!.delete(entry.name);
      if (!names!.size) namesByContainer.delete(entry.parentId);
    }
  };
  for (const [id, entry] of index) indexFile(id, entry, true);
  // A binding from before reports existed reads in full once, so its space can say what it found.
  const due = !binding.reported || !binding.highWater || !binding.lastFull || now.getTime() - Date.parse(binding.lastFull) >= FULL_PASS_EVERY_MS;
  let pass: SyncPass = binding.pass ?? { id: crypto.randomUUID(), full: due, page: 0, startedAt: now.toISOString(), changes: 0 };
  // A pass that began before reports existed read pages nobody counted: it finishes unreported,
  // and `reported` stays unset, so the next pass reads in full and counts everything.
  if (!binding.pass) pass.tally = { total: 0, read: 0, skipped: 0, skippedContainers: [] };
  const counted = pass.tally !== undefined;
  const tally = pass.tally ?? { total: 0, read: 0, skipped: 0, skippedContainers: [] };
  const outcome = (pages: number, complete: boolean, superseded = false): A3docSyncResult => ({
    scopeId: binding.scopeId, changes: pass.changes, full: pass.full, pages, complete,
    ...(superseded ? { superseded: true as const } : {}),
    ...(pass.full && counted ? { report: { ...tally, connectionId, folder: binding.folder, at: nowOf(options).toISOString(), complete, files: [...index.values()].filter((e) => e.kind === 'file').length } } : {}),
  });

  const scopeRef = scopeIdSchema.parse(binding.scopeId);
  const scope = await host.getConnectorScope(connectionId, scopeRef);
  let attachments: Pick<Awaited<ReturnType<ScopeHost['getConnectorAttachments']>>, 'upload'> | undefined;
  const put = async (id: string, entry: ItemEntry | null) => {
    await host.admin.putConnectorState(connectionId, `${prefix}${id}`, entry);
    const prior = index.get(id);
    if (prior) indexFile(id, prior, false);
    if (entry) {
      index.set(id, entry);
      indexFile(id, entry, true);
    } else index.delete(id);
  };
  const invoke = (change: FileSourceChange) => scope.invoke(binding.operation, fileSourceChange.parse(change));
  let changes = 0;

  const landDelete = async (id: string, prior: ItemEntry, reason: 'deleted' | 'moved-out') => {
    await invoke({ change: 'delete', connectionId, itemId: id, kind: prior.kind, path: prior.path, name: prior.name, reason });
    await put(id, null);
    changes++;
  };

  // ── folders ──
  // The tree is the gestoría's category tree, shared by all of its clients: its names can name
  // another client (a house, a company). So the walk only works out each folder's name and path,
  // and a folder lands when a document this login can see lands in it (`landFolder`). A folder
  // that has already landed still follows renames and moves here.
  const folderPath = new Map<number, string>([[binding.containerId, '']]);
  const parentOf = new Map<number, number>();
  const planned = new Map<number, { id: string; parentId: number; entry: ItemEntry }>();
  const upsertFolder = async (id: string, entry: ItemEntry, prior: ItemEntry | undefined) => {
    const answer = await invoke({
      change: 'upsert',
      connectionId,
      itemId: id,
      kind: 'folder',
      path: entry.path,
      name: entry.name,
      previousPath: prior && prior.path !== entry.path ? prior.path : null,
      size: null,
      contentType: null,
      lastModifiedAt: null,
      webUrl: null,
      content: null,
    });
    changes++;
    return answer;
  };
  /** Land a planned folder, after the folders above it: a document is about to land in it, or a landed folder is moving under it. */
  const landFolder = async (containerId: number): Promise<void> => {
    const plan = planned.get(containerId);
    if (!plan) return;
    await landFolder(plan.parentId);
    await upsertFolder(plan.id, plan.entry, undefined);
    planned.delete(containerId);
    await put(plan.id, plan.entry);
  };
  const walkFolders = async (parentId: number, parentPath: string, nodes: A3Container[] | null | undefined) => {
    const siblings = [...index.values()].filter((e) => e.kind === 'folder' && e.parentId === parentId);
    for (const node of nodes ?? []) {
      const id = `c${node.id}`;
      const prior = index.get(id);
      let name = prior && prior.source === node.name && prior.parentId === parentId ? prior.name : segment(node.name, String(node.id));
      if ((!prior || prior.name !== name) && siblings.some((s) => s.name === name && s !== prior)) name = `${name} (${node.id})`;
      const path = join(parentPath, name);
      folderPath.set(node.id, path);
      parentOf.set(node.id, parentId);
      const entry: ItemEntry = { kind: 'folder', parentId, path, name, source: node.name, attachmentId: null, seenIn: pass.id };
      siblings.push(entry);
      if (prior?.kind === 'folder') {
        if (prior.path !== path) {
          // The walk visits parents first, so a new parent with nothing in it yet is still planned.
          await landFolder(parentId);
          await upsertFolder(id, entry, prior);
        }
        await put(id, entry);
      } else {
        planned.set(node.id, { id, parentId, entry });
      }
      await walkFolders(node.id, path, node.children);
    }
  };
  await walkFolders(binding.containerId, '', bound.children);

  // ── refused files ──
  // The drive refuses a file it cannot place safely: a person wrote the version it shows, say. That
  // is about the one file, so it is kept here, shown on its folder, and the rest goes on.
  const refused = ((await host.admin.getConnectorState(connectionId, refusedKey(binding))) as RefusedFiles | undefined) ?? { items: {}, told: {} };
  const dropRefused = (gone: (item: RefusedFile) => boolean) => {
    for (const [id, item] of Object.entries(refused.items)) if (gone(item)) delete refused.items[id];
  };
  dropRefused((item) => !folderPath.has(item.containerId));
  /** The folder that shows a container's refusals: itself, or the nearest one above it that has landed. */
  const shownOn = (containerId: number): number => (containerId === binding.containerId || index.has(`c${containerId}`) ? containerId : shownOn(parentOf.get(containerId) ?? binding.containerId));
  const noticeOf = (containerId: number): string | undefined => {
    const items = Object.values(refused.items).filter((item) => shownOn(item.containerId) === containerId);
    if (!items.length) return undefined;
    return `${items.length === 1 ? '1 item was' : `${items.length} items were`} not updated. ${items.map((i) => `${i.name}: ${i.error}`).join('; ')}`.slice(0, 500);
  };
  /** Tell each folder what changed about its refused files, and keep them. A folder check answers for `checked` itself. */
  const settleRefused = async (checked: ReadonlySet<number> = new Set()) => {
    const show = options.showRefused;
    if (show) {
      if (show.revisionKey && options.journalOperation && (Object.keys(refused.items).length || Object.keys(refused.told).length)) {
        const { value } = await scope.invoke<{ value: string | null }>(options.journalOperation, { key: show.revisionKey });
        const revision = value ?? undefined;
        if (revision !== refused.noticeRevision) {
          refused.told = {};
          refused.noticeRevision = revision;
        }
      }
      for (const containerId of new Set([...Object.keys(refused.told).map(Number), ...Object.values(refused.items).map((item) => shownOn(item.containerId))])) {
        const notice = noticeOf(containerId);
        if (checked.has(containerId) || refused.told[containerId] === notice) continue;
        const entry = index.get(`c${containerId}`);
        if (containerId === binding.containerId || entry) {
          try {
            // Landing a folder again changes nothing and answers which one it is.
            const folderId = entry ? fileSourceUpsertAnswer.parse(await upsertFolder(`c${containerId}`, entry, entry)).entity?.entityId : show.rootFolderId;
            if (entry) changes--;
            if (!folderId) continue;
            await scope.invoke(show.operation, { folderId, changes: 0, notice: notice ?? null, noticeOnly: true });
          } catch (error) {
            if (!aboutTheItem(error)) throw error;
            continue; // told at the next sync instead
          }
        }
        if (notice) refused.told[containerId] = notice; else delete refused.told[containerId];
      }
    }
    const empty = !Object.keys(refused.items).length && !Object.keys(refused.told).length;
    await host.admin.putConnectorState(connectionId, refusedKey(binding), empty ? null : refused);
  };

  // ── documents ──
  /** Every document's bytes go through here, so a folder check can stop at its budget. */
  let downloads = 0;
  const download = (documentId: string) => { downloads++; return client.download(documentId); };
  /** A placement held for this document that its own record no longer lists has moved out. */
  const landMovedOut = async (doc: A3Document, placements: number[]) => {
    if (doc.ContainersId === undefined) return;
    dropRefused((item) => item.documentId === doc.Id && !placements.includes(item.containerId));
    for (const id of [...(itemsByDocument.get(doc.Id) ?? [])]) {
      const e = index.get(id)!;
      if (!placements.includes(e.parentId)) await landDelete(id, e, 'moved-out');
    }
  };
  /**
   * What a document read here is marked as seen in. The pass marks its own id, which is what keeps a
   * held file out of that pass's own removal check. A folder check marks nothing new: if it marked
   * the paused pass's id, a document it saw and that went later would never be asked about by
   * that pass. So a check leaves `seenIn` as it was, and the pass still presents or verifies it.
   */
  const observed = options.folders ? undefined : pass.id;
  const seen = (prior: ItemEntry | undefined) => observed ?? prior?.seenIn;
  /** A placement the listing missed may have moved ahead of the page cursor during the pass. */
  const verifyPlacement = async (id: string) => {
    const entry = index.get(id);
    const held = entry?.kind === 'file' && entry.documentId ? entry : undefined;
    const refusal = refused.items[id];
    const documentId = refusal?.documentId ?? held?.documentId;
    const containerId = refusal?.containerId ?? held?.parentId;
    if (!documentId || containerId === undefined) return;
    const title = refusal?.title ?? held?.title;
    const lookup = async (containerId: number) => {
      if (title === undefined) return { doc: undefined, complete: !refusal };
      const { documents, complete } = await client.searchByTitle({ containerId, children: false, title });
      return { doc: documents.find((candidate) => candidate.Id === documentId), complete };
    };
    // A held refusal may have moved outside the binding. Root metadata can identify the move
    // without downloading the document. The root search is capped, so ask the original folder
    // whenever the root result gives no placement metadata.
    const anywhere = held && refusal && containerId !== A3DOC_ROOT_CONTAINER
      ? (await lookup(A3DOC_ROOT_CONTAINER)).doc : undefined;
    const { doc, complete } = anywhere?.ContainersId ? { doc: anywhere, complete: true } : await lookup(containerId);
    const present = doc && (!doc.ContainersId || doc.ContainersId.includes(containerId));
    const inconclusive = !doc && !complete;
    if (present || inconclusive) {
      // An inconclusive lookup keeps the warning, but only the next full pass should retry it.
      if (refusal && observed) refusal.seenIn = observed;
      // For an ordinary landed file, an ID check can confirm deletion even when its placement is uncertain.
      if (inconclusive && held && !refusal && (await download(documentId)) === null) {
        await landDelete(id, held, 'deleted');
      }
      return;
    }

    // A refusal is about the old placement. Global access to bytes does not confirm it.
    delete refused.items[id];
    if (held) {
      // Only a landed item needs the delete reason when its last known title no longer matches.
      const exists = doc || anywhere || (await download(documentId)) !== null;
      await landDelete(id, held, exists ? 'moved-out' : 'deleted');
    }
  };
  /** How far {@link landDoc} got with a file the drive then refused. */
  interface Attempt { name: string; tried: string; landed?: Pick<ItemEntry, 'parentId' | 'path' | 'name' | 'source'> }
  /** Land one document in one folder. A refusal of that file alone is kept, and the sync carries on. */
  const landDoc = async (doc: A3Document, containerId: number) => {
    const id = `${doc.Id}@${containerId}`;
    const attempt: Attempt = { name: fileNameOf(doc), tried: '' };
    try {
      if (await tryDoc(id, doc, containerId, attempt)) delete refused.items[id];
    } catch (error) {
      if (!(options.showRefused || options.folders) || !aboutTheItem(error)) throw error;
      if (!refused.items[id]) pass.refused = (pass.refused ?? 0) + 1;
      if ((pass.refused ?? 0) > MAX_REFUSED) throw error;
      const seenIn = observed ?? refused.items[id]?.seenIn;
      refused.items[id] = { documentId: doc.Id, containerId, name: attempt.name, title: doc.Title ?? '', error: refusalText(error), tried: attempt.tried, ...(seenIn ? { seenIn } : {}) };
      // Held from before: it is still there, so this pass must not ask whether a3doc deleted it.
      const prior = index.get(id);
      if (prior) await put(id, { ...prior, ...attempt.landed, ...(seen(prior) ? { seenIn: seen(prior) } : {}) });
    }
  };
  /** False when this file was refused before and nothing about it has changed. */
  const tryDoc = async (id: string, doc: A3Document, containerId: number, attempted: Attempt): Promise<boolean> => {
    await landFolder(containerId);
    const prior = index.get(id);
    const dir = folderPath.get(containerId)!;
    const source = sourceOf(doc);
    const before = refused.items[id];
    const requested = !prior || before || prior.source !== source || !prior.attachmentId
      ? ((await host.admin.getConnectorState(connectionId, requestedKey(binding.scopeId, doc.Id))) as Requested | undefined) : undefined;
    let name: string;
    if (prior && prior.source === source && prior.parentId === containerId) {
      name = prior.name;
    } else {
      name = requested?.name ?? fileNameOf(doc);
      const baseName = name;
      let attempt = 0;
      while (true) {
        const occupants = namesByContainer.get(containerId)?.get(name);
        if (!occupants || (occupants.size === 1 && occupants.has(id))) break;
        const suffix = String(doc.Code ?? doc.Id);
        name = withSuffix(baseName, attempt++ === 0 ? suffix : `${suffix}-${attempt}`);
      }
    }
    const path = join(dir, name);
    attempted.name = name;
    attempted.tried = JSON.stringify([doc.DateModified, doc.Size, path, requested?.attachmentId]);
    if (before?.tried === attempted.tried && !(observed && pass.full)) {
      if (observed) before.seenIn = observed;
      return false;
    }
    const tooLarge = doc.Size == null || doc.Size * 1024 > FILE_SOURCE_MAX_FILE_BYTES;
    let bytes: Uint8Array | null = null;
    let contentChanged =
      !prior || prior.dateModified !== doc.DateModified || prior.size !== doc.Size || (!prior.attachmentId && !prior.tooLarge);
    // A wall-clock time that happened twice cannot tell two edits apart: compare the bytes instead.
    if (!contentChanged && pass.full && prior?.ambiguous && !tooLarge) {
      bytes = await download(doc.Id);
      if (bytes && (await sha256Hex(bytes)) !== prior.sha256) contentChanged = true;
    }
    if (prior?.dated && prior.path === path && !contentChanged && !!prior.tooLarge === tooLarge) {
      if (observed && prior.seenIn !== observed) await put(id, { ...prior, seenIn: observed });
      return true;
    }
    const content = tooLarge ? 'too-large' : contentChanged ? 'follows' : 'unchanged';
    const answer = await invoke({
      change: 'upsert',
      connectionId,
      itemId: id,
      kind: 'file',
      path,
      name,
      previousPath: prior && prior.path !== path ? prior.path : null,
      size: doc.Size != null ? doc.Size * 1024 : null,
      contentType: contentTypeOf(extOf(doc)),
      lastModifiedAt: parseA3Date(doc.DateModified) ?? null,
      webUrl: null,
      content,
    });
    changes++;
    attempted.landed = { parentId: containerId, path, name, source };
    const entry: ItemEntry = {
      kind: 'file',
      parentId: containerId,
      path,
      name,
      source,
      documentId: doc.Id,
      title: doc.Title ?? '',
      ...(doc.Code !== undefined ? { code: doc.Code } : {}),
      ...(doc.DateModified !== undefined ? { dateModified: doc.DateModified } : {}),
      ...(doc.Size !== undefined ? { size: doc.Size } : {}),
      attachmentId: prior?.attachmentId ?? null,
      sha256: prior?.sha256 ?? null,
      tooLarge,
      dated: true,
      ambiguous: isAmbiguousA3Date(doc.DateModified),
      ...(seen(prior) ? { seenIn: seen(prior) } : {}),
    };
    if (content === 'follows') {
      const target = fileSourceUpsertAnswer.safeParse(answer);
      if (target.success && target.data.entity) {
        // A call that failed after landing forgot what it landed, so the vertical's word on that comes
        // first. Content it says a person wrote is never named, so it is never written over.
        const current = (target.data as { current?: { attachmentId?: string | null; landed?: boolean } | null }).current;
        // A file sent from the space shows the version that was sent until its document first lands,
        // and a3doc can have a newer one by then. That version is named, so it is replaced (and kept in
        // the file's history) only if the drive still shows it.
        const sent = current ? requested?.attachmentId : undefined;
        const replaces = current?.landed ? current.attachmentId ?? null : entry.attachmentId ?? sent ?? null;
        // Bytes read before that answer may be older than a version another call landed meanwhile.
        if (replaces !== entry.attachmentId) bytes = null;
        bytes ??= await download(doc.Id);
        // Gone between the listing and the download: the next pass answers about it.
        if (bytes) {
          attachments ??= await host.getConnectorAttachments(connectionId, scopeRef);
          const record = await attachments.upload({
            entity: target.data.entity,
            filename: name,
            contentType: contentTypeOf(extOf(doc)) ?? 'application/octet-stream',
            visibility: 'internal',
            body: connectorUploadBody(bytes),
          });
          await invoke({ change: 'content', connectionId, itemId: id, kind: 'file', path, name, attachment: record, replaces });
          entry.attachmentId = record.id;
          entry.sha256 = record.sha256;
        }
      }
    }
    await put(id, entry);
    return true;
  };

  const pageSize = options.pageSize ?? PAGE_SIZE;

  // ── folder checks: a folder's own documents, instead of the pass ──
  // The pass and its cursor are left as they are: a check only lands what it reads, and the pass
  // picks up wherever it was on the next call. The root container ignores `children: false` and
  // lists everything, which is still right for a check of the root: just more of it.
  if (options.folders) {
    const containerAt = new Map([...folderPath].map(([id, path]) => [path, id] as const));
    const maxDownloads = options.maxDownloads ?? FOLDER_DOWNLOADS_PER_CALL;
    const checks: A3docFolderCheck[] = [];
    let pages = 0;
    for (const path of options.folders) {
      const before = changes;
      const containerId = containerAt.get(path);
      if (containerId === undefined) { checks.push({ path, changes: 0, complete: true, missing: true }); continue; }
      try {
        const presented = new Set<string>();
        let listed = false, stopped = false;
        for (let page = 0; page < (options.folderPages ?? FOLDER_PAGES_PER_CHECK) && !listed && !stopped; page++) {
          const { documents } = await client.listDocuments({ containerId, children: false, pageIndex: page, pageSize });
          pages++;
          for (const doc of documents) {
            presented.add(doc.Id);
            const placements = (doc.ContainersId ?? [containerId]).filter((c) => folderPath.has(c));
            // The budget is checked before each placement: each may download the document's bytes.
            for (const c of placements) {
              if (downloads >= maxDownloads) { stopped = true; break; }
              await landDoc(doc, c);
            }
            if (stopped) break;
            await landMovedOut(doc, placements);
          }
          listed = !stopped && documents.length < pageSize;
        }
        // Incomplete only when a budget stopped it, so another call carries on. A listing cut at
        // the page cap is as far as a check goes (the newest documents, which is where new ones
        // are): repeating it would read the same pages, so the pass finds the rest.
        let complete = !stopped;
        // Only a complete listing says which held documents the folder no longer has.
        if (listed) {
          dropRefused((item) => item.containerId === containerId && !presented.has(item.documentId)
            && !index.has(`${item.documentId}@${containerId}`));
          const gone = [...index.entries()]
            .filter(([, e]) => e.kind === 'file' && e.parentId === containerId && e.documentId && !presented.has(e.documentId))
            .map(([id]) => id);
          const budget = options.folderVerify ?? FOLDER_VERIFY_PER_CHECK;
          complete = gone.length <= budget;
          // Asking about a document can download it, so the call's download budget holds here too.
          for (const id of gone.slice(0, budget)) {
            if (downloads >= maxDownloads) { complete = false; break; }
            await verifyPlacement(id);
          }
        }
        checks.push({ path, changes: changes - before, complete });
      } catch (err) {
        checks.push({ path, changes: changes - before, complete: false, error: err instanceof Error ? err.message : String(err),
          ...(err instanceof A3docRenewalPendingError ? { waiting: true as const } : {}) });
      }
    }
    const checked = new Set<number>();
    for (const check of checks) {
      const containerId = containerAt.get(check.path);
      if (containerId === undefined) continue;
      checked.add(containerId);
      const notice = noticeOf(containerId);
      if (check.complete && notice) check.notice = notice;
      // The caller sends the answer after this returns. Keep the folder eligible to show or clear
      // its warning in the next sweep, including when that answer never reaches the drive.
      if (check.complete && (notice || refused.told[containerId] !== undefined)) {
        refused.told[containerId] = null;
      }
    }
    await settleRefused(checked);
    return { scopeId: binding.scopeId, changes, full: false, pages, complete: true, folders: checks };
  }

  const pageBudget = options.maxPages ?? SYNC_PAGES_PER_CALL;
  const floor = !pass.full && binding.highWater ? Date.parse(binding.highWater) - OVERLAP_MS : null;
  let pages = 0;
  let listed = pass.verify !== undefined;
  while (!listed && pages < pageBudget) {
    const { documents, total } = await client.listDocuments({ containerId: binding.containerId, children: true, pageIndex: pass.page, pageSize });
    pages++;
    tally.total = total;
    let reachedFloor = false;
    for (const doc of documents) {
      const modified = parseA3Date(doc.DateModified);
      if (floor !== null && modified && Date.parse(modified) < floor) {
        reachedFloor = true;
        break;
      }
      if (modified && (!pass.highWater || modified > pass.highWater)) pass.highWater = modified;
      const placements = (doc.ContainersId ?? [binding.containerId]).filter((c) => folderPath.has(c));
      tally.read++;
      if (!placements.length) {
        tally.skipped++;
        for (const c of doc.ContainersId ?? []) {
          if (tally.skippedContainers.length < SKIPPED_CONTAINERS_KEPT && !tally.skippedContainers.includes(c)) tally.skippedContainers.push(c);
        }
      }
      for (const c of placements) await landDoc(doc, c);
      await landMovedOut(doc, placements);
    }
    pass.page++;
    listed = reachedFloor || documents.length < pageSize;
    if (listed && pass.full) {
      pass.verify = [...index.entries()].filter(([, e]) => e.kind === 'file' && e.seenIn !== pass.id).map(([id]) => id);
    }
    pass.changes += changes;
    changes = 0;
    if (!(await save({ pass }))) return outcome(pages, false, true);
  }
  if (!listed) {
    await settleRefused();
    return outcome(pages, false);
  }

  // ── placements a full pass never presented: each checked on its own ──
  const verifyBudget = options.maxVerify ?? SYNC_VERIFY_PER_CALL;
  const queue = pass.verify ?? [];
  if (pass.full) {
    const queued = new Set(queue);
    // Include refusals without a landed item, even if a folder check found them while verification was paused.
    for (const [id, refusal] of Object.entries(refused.items)) {
      if (refusal.seenIn !== pass.id && !queued.has(id)) queue.push(id);
    }
  }
  let checked = 0;
  while (queue.length && checked < verifyBudget) {
    checked++;
    await verifyPlacement(queue.shift()!);
  }
  pass.changes += changes;
  if (queue.length) {
    pass.verify = queue;
    await settleRefused();
    await save({ pass });
    return outcome(pages, false);
  }

  await settleRefused();

  const done: Partial<A3docBinding> = {
    lastSync: { syncedAt: nowOf(options).toISOString(), changes: pass.changes },
    ...(pass.highWater && (!binding.highWater || pass.highWater > binding.highWater) ? { highWater: pass.highWater } : {}),
    ...(pass.full ? { lastFull: pass.startedAt } : {}),
    ...(pass.full && counted ? { reported: true as const } : {}),
  };
  if (!(await save(done, { endPass: true }))) return outcome(pages, false, true);
  return outcome(pages, true);
}

/** A refusal about one file, not the call: the drive would not take it as it is. */
const aboutTheItem = (error: unknown) => !isScopeGateRefusal(error) && ['conflict', 'validation_failed'].includes(errorCodeOf(error) ?? '');
/** The drive's reason, for the people who read the folder. */
const refusalText = (error: unknown) => {
  const text = error instanceof Error ? error.message : String(error);
  if (text.includes('stale source content')) return "Canopy has a version that did not come from a3doc, so a3doc's was not put over it";
  if (text.includes('source file name is occupied')) return 'another file in Canopy has this name';
  return text.slice(0, 200);
};

function findContainer(tree: A3Container[], id: number): A3Container | null {
  if (id === A3DOC_ROOT_CONTAINER) return tree.find((c) => c.id === id) ?? { id, name: '', children: tree };
  for (const node of tree) {
    if (node.id === id) return node;
    const hit = findContainer(node.children ?? [], id);
    if (hit) return hit;
  }
  return null;
}

/**
 * A hosted dispatch uses a scope operation for its write journal: call-state writes are committed
 * only on success, but an upload attempt must survive a lost provider answer and a failed call.
 */
export async function dispatchA3docContext(ctx: ScopedConnectionContext, event: DomainEvent, options: A3docCallOptions, journalOperation: string): Promise<void> {
  const binding = contextBinding(ctx, options);
  const admin = contextState(ctx);
  const durable: A3docState = {
    ...admin,
    getConnectorState: async (id, key) => key === bindingKey(ctx.scope.scopeId) ? binding : key.startsWith(`${KEY}write:`)
      ? (await ctx.invoke<{ value: unknown }>(journalOperation, { key })).value : admin.getConnectorState(id, key),
    putConnectorState: async (id, key, value) => {
      if (key.startsWith(`${KEY}write:`)) await ctx.invoke(journalOperation, { key, value });
      else await admin.putConnectorState(id, key, value);
    },
  };
  await withA3docSession(ctx, options, (client) => dispatchFiles({ scopeId: ctx.scope.scopeId, admin: durable,
    connection: async () => ({ id: ctx.connection.id, secret: { ...ctx.secret }, fetch: ctx.fetch,
      openAttachmentStream: async (id) => {
        const opened = await ctx.attachments.open(id);
        if (!opened) return null;
        return { record: opened.record, contentType: opened.contentType, body: bytesStream(opened.body) };
      },
    }),
  }, event, options, client));
}

/** Rebuild provider metadata from the platform's binding; no tenant/scope is read from state. */
function contextBinding(ctx: ScopedConnectionContext, options: A3docOptions): A3docBinding {
  const containerId = ctx.scope.options.containerId;
  if (typeof containerId !== 'number' || !Number.isInteger(containerId)) throw new Error('a3doc binding has no resolved container');
  if (!ctx.scope.operation) throw new Error('a3doc binding has no landing operation');
  return { scopeId: ctx.scope.scopeId, tenantId: ctx.scope.tenantId, vertical: ctx.connection.vertical,
    operation: ctx.scope.operation, permission: '', folder: String(ctx.scope.options.folder ?? ''),
    containerId, boundAt: nowOf(options).toISOString(), canUpload: ctx.scope.options.canUpload === true,
    ...(typeof ctx.scope.options.customerId === 'string' ? { customerId: ctx.scope.options.customerId } : {}),
  };
}

/** Resolve a platform-owned binding, returning only provider options to the platform. */
export async function bindA3docContext(ctx: ScopedConnectionContext, options: A3docCallOptions): Promise<Record<string, unknown>> {
  const { codeCompletion, codeUrl: _asked, ...rest } = ctx.scope.options;
  const { sessionToken: _token, sessionKey: _key, ...login } = a3docSecret.parse(ctx.secret);
  const who = { account: login.companyCode, user: login.user };
  const client = clientFor(ctx.fetch, login, options);
  try {
    if (typeof codeCompletion === 'string') await keepSignIn(ctx, login, await client.completeSignIn(codeCompletion));
    else {
      const { mfaStatus, challengeUrl } = await client.beginSignIn();
      if (mfaStatus !== A3DOC_MFA.NONE && mfaStatus !== A3DOC_MFA.OPTIONAL) {
        if (!challengeUrl) throw new ConnectorRefusal('a3doc wants a code to confirm this sign-in, but gave no page to enter it on. Check that the user has an email address in a3doc.');
        // Nothing of what the space is bound to now changes before the code is in.
        return { ...rest, ...who, folder: typeof rest.boundFolder === 'string' ? rest.boundFolder : String(rest.folder ?? ''), codeUrl: challengeUrl };
      }
      // Without MFA the connector signs in by itself.
      await keepSignIn(ctx, login);
    }
  } catch (error) {
    if (error instanceof A3docError) throw new ConnectorRefusal(SIGN_IN_WHY[error.code] ?? error.message);
    throw error;
  }
  const found = await withA3docSession(ctx, options, (signedIn) => bindWith(signedIn, ctx), true);
  // After a sign-in the next sweep reads in full: what changed while nobody was signed in includes removals.
  await ctx.state.put(boundKey(ctx.scope.scopeId), true);
  return { ...found, ...who, boundFolder: found.folder };
}

async function bindWith(client: A3docClient, ctx: ScopedConnectionContext): Promise<Record<string, unknown>> {
  const folder = typeof ctx.scope.options.folder === 'string' ? ctx.scope.options.folder : '';
  const segments = folder.split('/').map((s) => s.trim()).filter(Boolean);
  const container = containerAtPath(await client.containersTree(), segments);
  if (!container) throw substratError('conflict', `no a3doc folder at '${folder}'`);
  const me = await client.userInfo();
  const sample = await client.listDocuments({ containerId: container.id, children: true, pageIndex: 0, pageSize: 1 });
  const customerId = sample.documents[0]?.CustomerId;
  return { folder: segments.join('/'), containerId: container.id, canUpload: canUploadAs(me.role),
    uploadCustomerMark: await a3docUploadCustomerMark(ctx, customerId ?? null), ...(customerId ? { customerId } : {}) };
}

/** Adapt a capability scoped by the platform to the shared state and sync engine. */
export async function syncA3docContext(ctx: ScopedConnectionContext, options: A3docCallOptions & { showRefused?: A3docShowRefused }): Promise<A3docSyncResult> {
  return runInContext(ctx, options, { maxPages: 1, maxVerify: 5, pageSize: 25 });
}

/**
 * The folder-check capability: read each folder's own documents from a3doc again (adds, edits,
 * and ones gone from it, each asked about on its own), within one call's outbound budget. One
 * sign-in serves every folder of the call, and the session is kept for the next call.
 */
export async function checkA3docFoldersContext(ctx: ScopedConnectionContext, paths: string[], options: A3docCallOptions & { showRefused?: A3docShowRefused }): Promise<A3docFolderCheck[]> {
  const result = await runInContext(ctx, options, { pageSize: 25, folders: paths });
  return result.folders ?? [];
}

async function runInContext(ctx: ScopedConnectionContext, options: A3docCallOptions & { showRefused?: A3docShowRefused }, mode: Omit<SyncFilesOptions, keyof A3docOptions>): Promise<A3docSyncResult> {
  const resolved = contextBinding(ctx, options);
  const key = bindingKey(ctx.scope.scopeId);
  const previous = await ctx.state.get(key) as A3docBinding | undefined;
  let binding: A3docBinding = previous?.containerId === resolved.containerId ? { ...previous, ...resolved, boundAt: previous.boundAt } : resolved;
  // The same container under another name: the space dropped its report for the old name, so the
  // next pass reads in full and reports again (see `bindA3docScope`).
  if (previous && previous.folder !== resolved.folder && binding.reported) { const { reported: _stale, ...rest } = binding; binding = rest; }
  // Bound since the last read: read in full, from the start. A folder check leaves that to the pass.
  if (!mode.folders && await ctx.state.get(boundKey(ctx.scope.scopeId))) {
    const { reported: _stale, pass: _pass, ...rest } = binding;
    binding = rest;
    await ctx.state.put(boundKey(ctx.scope.scopeId), null);
  }
  await ctx.state.put(key, binding);
  const admin = contextState(ctx);
  return withA3docSession(ctx, options, (client) => syncFiles({ admin,
    getConnectorScope: async () => ({ invoke: async <O>(operation: string, input?: unknown) => ctx.invoke<O>(operation, input) }),
    getConnectorAttachments: async () => ({ upload: ctx.attachments.upload }),
  }, ctx.connection.id, binding, { ...options, ...mode }, client));
}

/** Connection ids are already fenced by the platform; state keys stay scope-local. */
function contextState(ctx: ScopedConnectionContext): A3docState {
  return {
    getConnectorState: async (_id, key) => ctx.state.get(key),
    putConnectorState: async (_id, key, value) => ctx.state.put(key, value),
    listConnectorState: async (_id, prefix) => ctx.state.list(prefix),
  };
}

export interface A3docSweepResult {
  found: number;
  synced: A3docSyncResult[];
  failed: { scopeId: string; error: string }[];
}

/** Sync every scope bound on a connection. One scope failing never stops another. */
export async function sweepA3docFiles(host: ScopeHost, connectionId: ConnectionId, options: A3docOptions): Promise<A3docSweepResult> {
  const result: A3docSweepResult = { found: 0, synced: [], failed: [] };
  for (const binding of await listA3docBindings(host, connectionId)) {
    result.found += 1;
    try {
      result.synced.push(await syncA3docScope(host, connectionId, binding, options));
    } catch (err) {
      result.failed.push({ scopeId: binding.scopeId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}

// ── bytes ────────────────────────────────────────────────────────────────────

const CONTENT_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  txt: 'text/plain',
  xml: 'application/xml',
  csv: 'text/csv',
  eml: 'message/rfc822',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  zip: 'application/zip',
};
const contentTypeOf = (ext: string) => CONTENT_TYPES[ext] ?? null;

/** A sized stream, read whole: a3doc takes a document as one base64 string, so it is held anyway. */
async function bytesOf(body: SizedByteStream): Promise<Uint8Array> {
  const out = new Uint8Array(body.length);
  let at = 0;
  const reader = body.stream.getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done || !next.value) break;
    out.set(next.value, at);
    at += next.value.byteLength;
  }
  if (at !== body.length) throw new Error(`attachment stream was ${at} bytes, not the ${body.length} it declared`);
  return out;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
