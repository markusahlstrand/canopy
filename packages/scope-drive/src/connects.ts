/**
 * Connecting to somewhere else, by asking the platform (`spec/connects.ts`).
 *
 * Each step is a request this scope writes and the platform settles: the form a person types the
 * credential into, then binding what was stored. Nothing here waits. `drive/advance-connects` reads
 * what the platform has answered since and takes the next step, as the person who asked, so a page
 * that was closed midway goes on where it was when it is opened again.
 *
 * - A new connection is bound before the one it replaces is let go, so one that fails changes nothing.
 * - A new account gets a key of its own at the platform; `again` keeps the key, and with it what the
 *   connector knows of where it had read to.
 */
import {
  CONNECT_CREDENTIAL_KIND, CONNECT_CREDENTIAL_MAX_TTL_SECONDS, CONNECTION_BIND_KIND, connectionBindResult, connectionId as connectionIdSchema,
  isUndecodablePlatformRequest, substratError, type PlatformRequest, z,
} from '@substrat-run/contracts';
import { assertAllowed, requestConnectCredential, requestConnectionBind, requestConnectionUnbind, ulid, type OperationContext } from '@substrat-run/kernel';
import { connectState, startConnectInput, type ConnectView } from '../spec/connects.js';
import { driveCheck } from './access.js';
import { DRIVE_PERM } from './manifest.js';
import type { DriveSource } from '../spec/model.js';

interface Row {
  id: string; owner: string; kind: 'files' | 'messages'; provider: string; label: string; options: string;
  connection_ref: string | null; connection_id: string | null; source_id: string | null; account: string | null;
  state: z.infer<typeof connectState>; bind_request: string | null; code_url: string | null; error: string | null;
  created_at: string; updated_at: string;
}
interface MessageRow { id: string; connection_id: string; provider: string; account_ref: string | null; account_label: string | null; state: string }

/** What `bind` answers that says how it went, whatever the provider. Everything else is the connector's own. */
const bound = z.object({
  folder: z.string().default(''), canUpload: z.boolean().default(false),
  account: z.string().min(1).max(256).optional(), accountLabel: z.string().max(200).optional(), user: z.string().max(200).optional(),
  /** The provider wants a person's code first: its page. Nothing syncs until it has it. */
  codeUrl: z.string().url().nullable().optional(),
  uploadCustomerMark: z.string().nullable().optional(),
});

/** The parts of the drive this needs and does not own. */
export interface ConnectDeps {
  sourceOf(ctx: OperationContext): DriveSource | null;
  recordSource(ctx: OperationContext, input: Omit<DriveSource, 'boundAt'> & { uploadCustomerMark?: string | null }): unknown;
  clearSource(ctx: OperationContext): void;
  addMessageSource(ctx: OperationContext, input: { connectionId: string; provider: never; backfillFrom?: string }): Promise<{ id: string }>;
  dropMessageSource(ctx: OperationContext, sourceId: string, keep: boolean): Promise<void>;
}

/** Finished ones a page may still want to say something about. */
const SHOWN_FOR_MS = 10 * 60_000;
const OPEN = "('form', 'binding', 'code')";

const find = (ctx: OperationContext, kind: string, id: string): PlatformRequest | undefined =>
  ctx.platformRequests({ kind, limit: 200 }).find((r): r is PlatformRequest => !isUndecodablePlatformRequest(r) && r.id === id);

/** The platform's sentence without what it says about itself: the connector's own words are what helps. */
export const plainly = (error: string | null) =>
  (error ?? '').replace(/^gave up after \d+ attempts — last error: /, '').replace(/^.*?\(\d+\): /, '').replace(/^the \S+ connector refused the binding: /, '').slice(0, 600);

const viewOf = (row: Row): ConnectView => ({
  id: row.id, kind: row.kind, provider: row.provider, label: row.label, state: row.state, form: row.bind_request !== row.id,
  codeUrl: row.state === 'code' ? row.code_url : null, error: row.error, sourceId: row.source_id, createdAt: row.created_at,
});

const save = (ctx: OperationContext, row: Row, change: Partial<Row>) => {
  Object.assign(row, change, { updated_at: ctx.now() });
  ctx.sql.exec(
    'UPDATE drive_connects SET connection_id = ?, source_id = ?, account = ?, state = ?, bind_request = ?, code_url = ?, error = ?, updated_at = ? WHERE id = ?',
    [row.connection_id, row.source_id, row.account, row.state, row.bind_request, row.code_url, row.error, row.updated_at, row.id],
  );
};
const insert = (ctx: OperationContext, row: Row) => ctx.sql.exec(
  `INSERT INTO drive_connects (id, owner, kind, provider, label, options, connection_ref, connection_id, source_id, account, state, bind_request, code_url, error, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  [row.id, row.owner, row.kind, row.provider, row.label, row.options, row.connection_ref, row.connection_id, row.source_id, row.account, row.state, row.bind_request, row.code_url, row.error, row.created_at, row.updated_at]);

/** Let a connection go. One the platform cannot name (a row older than its ids) has nothing to let go of. */
export function letGo(ctx: OperationContext, connectionId: string | null) {
  const id = connectionIdSchema.safeParse(connectionId);
  if (id.success) requestConnectionUnbind(ctx, { connectionId: id.data });
}

export function connectHandlers(deps: ConnectDeps) {
  const own = (ctx: OperationContext, id: string) => {
    const row = ctx.sql.query<Row>('SELECT * FROM drive_connects WHERE id = ? AND owner = ?', [id, ctx.principal])[0];
    if (!row) throw substratError('not_found', 'No such connection under way.');
    return row;
  };
  const messageSource = (ctx: OperationContext, sourceId: string | undefined, provider: string) => {
    const row = ctx.sql.query<MessageRow>('SELECT * FROM drive_message_sources WHERE id = ? AND owner = ? AND provider = ?', [sourceId ?? '', ctx.principal, provider])[0];
    if (!row) throw substratError('not_found', 'No such connected account.');
    return row;
  };
  const refOf = (ctx: OperationContext, connectionId: string) =>
    ctx.sql.query<{ connection_ref: string | null }>("SELECT connection_ref FROM drive_connects WHERE connection_id = ? AND connection_ref IS NOT NULL ORDER BY created_at DESC LIMIT 1", [connectionId])[0]?.connection_ref ?? null;

  /** End what was under way for the same place: a space has one source, and a source one credential. */
  const endOthers = (ctx: OperationContext, kind: Row['kind'], sourceId: string | null) => {
    const current = deps.sourceOf(ctx)?.connectionId;
    for (const row of ctx.sql.query<Row>(`SELECT * FROM drive_connects WHERE kind = ? AND state IN ${OPEN} AND source_id IS ? AND (kind = 'files' OR source_id IS NOT NULL)`, [kind, sourceId])) end(ctx, row, current);
  };
  const end = (ctx: OperationContext, row: Row, current = deps.sourceOf(ctx)?.connectionId) => {
    if (row.kind === 'files' && row.connection_id && row.connection_id !== current) letGo(ctx, row.connection_id);
    save(ctx, row, { state: 'cancelled', code_url: null });
  };

  const bind = (ctx: OperationContext, row: Row, more: Record<string, unknown> = {}) =>
    save(ctx, row, {
      state: 'binding', code_url: null, error: null,
      bind_request: requestConnectionBind(ctx, { connectionId: connectionIdSchema.parse(row.connection_id), options: { ...(JSON.parse(row.options) as object), ...more } }),
    });

  /** The credential is stored: name the source its messages land in, and bind it. */
  async function stored(ctx: OperationContext, row: Row, connectionId: string) {
    row.connection_id = connectionId;
    if (row.kind === 'messages') {
      const { backfillFrom } = JSON.parse(row.options) as { backfillFrom?: string };
      const { id } = await deps.addMessageSource(ctx, { connectionId, provider: row.provider as never, ...(backfillFrom ? { backfillFrom } : {}) });
      // The platform keyed the renewed one apart from the old: the new one reads it all again.
      if (row.source_id && row.source_id !== id) await deps.dropMessageSource(ctx, row.source_id, false);
      row.source_id = id;
    }
    bind(ctx, row);
  }

  async function failed(ctx: OperationContext, row: Row, error: string) {
    // A source this made and never read from goes again; one that was there stays as it was.
    const made = row.kind === 'messages' && row.source_id && ctx.sql.query(
      `SELECT id FROM drive_message_sources WHERE id = ? AND last_landed_at IS NULL AND connected_at >= ?
        AND NOT EXISTS (SELECT 1 FROM drive_connects WHERE source_id = ? AND state = 'done')`, [row.source_id, row.created_at, row.source_id]).length;
    if (made) await deps.dropMessageSource(ctx, row.source_id!, false);
    save(ctx, row, { state: 'failed', error, ...(made ? { source_id: null } : {}) });
  }

  /** Bound: record what the connector found, and let go of what this replaces. */
  async function connected(ctx: OperationContext, row: Row, options: unknown) {
    const found = bound.parse(options);
    if (found.codeUrl) return void save(ctx, row, { state: 'code', code_url: found.codeUrl });
    if (row.kind === 'files') {
      const prior = deps.sourceOf(ctx), same = prior?.connectionId === row.connection_id ? prior : null;
      const user = found.user ?? same?.user;
      deps.recordSource(ctx, {
        provider: row.provider, connectionId: row.connection_id!, account: found.account ?? same?.account ?? row.label, ...(user ? { user } : {}),
        folder: found.folder, canUpload: found.canUpload, ...(found.uploadCustomerMark === undefined ? {} : { uploadCustomerMark: found.uploadCustomerMark }),
      });
      if (prior && !same) letGo(ctx, prior.connectionId);
    } else {
      const twin = found.account && ctx.sql.query<MessageRow>(
        `SELECT s.* FROM drive_message_sources s WHERE s.state = 'active' AND s.owner = ? AND s.provider = ? AND s.id <> ?
          AND (s.account_ref = ? OR EXISTS (SELECT 1 FROM drive_connects c WHERE c.connection_id = s.connection_id AND c.state = 'done' AND c.account = ?)) LIMIT 1`,
        [row.owner, row.provider, row.source_id, found.account, found.account])[0];
      if (twin) {
        await deps.dropMessageSource(ctx, row.source_id!, false);
        return void save(ctx, row, { state: 'failed', source_id: null, error: `${found.accountLabel ?? twin.account_label ?? 'This account'} is already connected. To give it a new key, choose Replace there.` });
      }
    }
    save(ctx, row, { state: 'done', account: found.account ?? null, error: null });
  }

  /** Take one connect as far as the platform's answers go. */
  async function advance(ctx: OperationContext, row: Row) {
    if (row.state === 'form') {
      const asked = find(ctx, CONNECT_CREDENTIAL_KIND, row.id);
      if (asked?.status === 'done') {
        const { connectionId } = z.object({ connectionId: connectionIdSchema }).parse(asked.result);
        await stored(ctx, row, connectionId);
      } else if (!asked || asked.status === 'failed') {
        const late = !asked || /expired/.test(asked.lastError ?? '');
        await failed(ctx, row, late ? 'The form was open too long. Start again.' : 'The details were refused, so nothing was saved. Check them and try again.');
      }
    } else if (row.state === 'binding') {
      const asked = find(ctx, CONNECTION_BIND_KIND, row.bind_request!);
      if (asked?.status === 'done') await connected(ctx, row, connectionBindResult.pick({ options: true }).loose().parse(asked.result).options);
      else if (!asked || asked.status === 'failed') await failed(ctx, row, plainly(asked?.lastError ?? null) || 'The platform could not finish connecting. Try again.');
      // Still trying: what it met on the way is worth saying while the person waits.
      else if (asked.lastError && row.error !== plainly(asked.lastError)) save(ctx, row, { error: plainly(asked.lastError) });
    }
  }

  return {
    'drive/start-connect': async (ctx: OperationContext, raw: z.input<typeof startConnectInput>) => {
      assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage));
      const input = startConnectInput.parse(raw);
      const message = input.kind === 'messages' && (input.sourceId || input.again || input.credential === 'stored') ? messageSource(ctx, input.sourceId, input.provider) : null;
      const file = input.kind === 'files' ? deps.sourceOf(ctx) : null;
      const same = message ?? (file?.provider === input.provider ? file : null);
      const connectionId = same && ('connection_id' in same ? same.connection_id : same.connectionId);
      if ((input.again || input.credential === 'stored') && !connectionId) throw substratError('conflict', 'This is not what is connected now. Look again before you change it.');
      // Asking about a stored credential never ends the form someone has open to replace it.
      if (message && input.credential === 'stored' && ctx.sql.query(`SELECT id FROM drive_connects WHERE source_id = ? AND state IN ${OPEN}`, [message.id]).length) {
        throw substratError('conflict', 'This account is being connected already.');
      }
      endOthers(ctx, input.kind, message?.id ?? null);
      const now = ctx.now();
      const row: Row = {
        id: '', owner: ctx.principal, kind: input.kind, provider: input.provider, label: input.label, options: JSON.stringify(input.options),
        connection_ref: null, connection_id: null, source_id: message?.id ?? null, account: null, state: 'form', bind_request: null, code_url: null, error: null, created_at: now, updated_at: now,
      };
      if (input.credential === 'stored') {
        row.connection_id = connectionId;
        row.id = row.bind_request = requestConnectionBind(ctx, { connectionId: connectionIdSchema.parse(connectionId), options: input.options });
        row.state = 'binding';
      } else {
        const legacy = message ? message.account_ref : file?.account;
        row.connection_ref = (input.again && (refOf(ctx, connectionId!) ?? input.accountRef ?? legacy)) || ulid();
        row.id = requestConnectCredential(ctx, {
          provider: input.provider as never, label: input.label, owner: 'scope', externalAccountRef: row.connection_ref, ttlSeconds: CONNECT_CREDENTIAL_MAX_TTL_SECONDS,
        });
      }
      insert(ctx, row);
      return viewOf(row);
    },

    'drive/advance-connects': async (ctx: OperationContext) => {
      assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage));
      const since = new Date(Date.parse(ctx.now()) - SHOWN_FOR_MS).toISOString();
      const rows = ctx.sql.query<Row>(`SELECT * FROM drive_connects WHERE owner = ? AND (state IN ${OPEN} OR updated_at >= ?) ORDER BY created_at DESC LIMIT 20`, [ctx.principal, since]);
      const connected = new Set<string>();
      for (const row of rows) {
        const before = row.state;
        await advance(ctx, row);
        if (row.state === 'done' && before !== 'done') connected.add(row.provider);
      }
      return { connects: rows.map(viewOf), connected: [...connected] };
    },

    'drive/answer-connect-code': async (ctx: OperationContext, { id, completion }: { id: string; completion: string }) => {
      assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage));
      const row = own(ctx, id);
      if (row.state !== 'code') throw substratError('conflict', 'This sign-in is over. Start again.');
      bind(ctx, row, { codeCompletion: completion });
      return viewOf(row);
    },

    'drive/cancel-connect': async (ctx: OperationContext, { id }: { id: string }) => {
      assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage));
      const row = own(ctx, id);
      if (row.state === 'binding' && row.kind === 'messages') await failed(ctx, row, '');
      if (row.state === 'form' || row.state === 'code' || row.state === 'binding') end(ctx, row);
      else if (row.state === 'failed') save(ctx, row, { state: 'cancelled', error: null });
      return viewOf(row);
    },

    /** Files stay, and keep their identities for the same account again. */
    'drive/disconnect-source': async (ctx: OperationContext) => {
      assertAllowed(await driveCheck(ctx, DRIVE_PERM.manage));
      const source = deps.sourceOf(ctx);
      endOthers(ctx, 'files', null);
      if (source) { letGo(ctx, source.connectionId); deps.clearSource(ctx); }
      return { ok: true as const };
    },
  };
}
