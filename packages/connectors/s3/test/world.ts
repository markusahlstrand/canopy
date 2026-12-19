import { attachmentRecord, connectionId, domainEvent, scopeId, tenantId, type FileSourceChange } from '@substrat-run/contracts';
import { ulid, type ScopedConnectionContext } from '@substrat-run/kernel';
import { s3ConnectorDefinition, S3_VERTICAL_PROVIDER } from '../src/vertical.js';
import { FakeS3, ENDPOINT, BUCKET, ACCESS, SECRET } from './fake-s3.js';

export const JOURNAL = 'drive/source-write-journal';

/** The connector as the platform runs it, against the fake bucket and a vertical that remembers what lands. */
export function world() {
  const s3 = new FakeS3();
  let ahead = 0;
  const def = s3ConnectorDefinition({ journalOperation: JOURNAL, now: () => new Date(Date.now() + ahead) });
  const state = new Map<string, unknown>(), journal = new Map<string, unknown>();
  const changes: FileSourceChange[] = [];
  /** The vertical's side: what it holds, by item id. */
  const drive = new Map<string, { path: string; content?: string }>();
  const uploads = new Map<string, string>();
  const t = tenantId.parse(ulid()), s = scopeId.parse(ulid()), id = connectionId.parse(ulid());
  const record = (rid: string, filename: string, size: number) => attachmentRecord.parse({ id: rid, entity: { entityType: 'file', entityId: 'file' }, filename, contentType: 'application/pdf', size, sha256: 'a'.repeat(64), visibility: 'internal', createdBy: 'author', createdAt: '2026-10-31T09:00:00.000Z' });
  const ctx: ScopedConnectionContext = {
    connection: { id, tenantId: t, provider: S3_VERTICAL_PROVIDER, vertical: 'drive', externalAccountRef: null, expiresAt: null },
    secret: { bucket: BUCKET, accessKeyId: ACCESS, secretAccessKey: SECRET, region: 'auto', endpoint: ENDPOINT },
    fetch: s3.fetch as ScopedConnectionContext['fetch'],
    state: {
      get: async key => structuredClone(state.get(key)),
      put: async (key, value) => { if (value === null) state.delete(key); else state.set(key, structuredClone(value)); },
      list: async (prefix = '') => [...state].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
    },
    scope: { tenantId: t, scopeId: s, operation: 'drive/land-source-change', options: {} },
    land: async <O>(input: unknown) => {
      const c = input as FileSourceChange;
      changes.push(c);
      // A folder takes what is in it along, as the drive does it.
      const was = c.change === 'upsert' && c.kind === 'folder' ? drive.get(c.itemId)?.path : undefined;
      if (was !== undefined && was !== c.path) for (const item of drive.values()) if (item.path.startsWith(`${was}/`)) item.path = `${c.path}${item.path.slice(was.length)}`;
      if (c.change === 'upsert') drive.set(c.itemId, { ...drive.get(c.itemId), path: c.path });
      if (c.change === 'content') drive.set(c.itemId, { path: c.path, content: uploads.get(c.attachment.id) ?? c.attachment.id });
      if (c.change === 'delete') drive.delete(c.itemId);
      return { entity: { entityType: 'file', entityId: c.itemId } } as O;
    },
    invoke: async <O>(operation: string, input?: unknown) => {
      if (operation !== JOURNAL) throw new Error(`unexpected ${operation}`);
      const { key, value } = input as { key: string; value?: unknown };
      // The drive's `drive/source-write-journal` input refuses any other key.
      if (!/^(a3doc:write:|s3:moves$)/.test(key)) throw new Error(`journal key '${key}' is not one the drive accepts`);
      if (value !== undefined) journal.set(key, structuredClone(value));
      return { value: structuredClone(journal.get(key) ?? null) } as O;
    },
    attachments: {
      upload: async (input) => {
        const rid = ulid();
        const bytes = input.body instanceof Uint8Array ? input.body : await new Response(input.body.stream as ReadableStream).arrayBuffer();
        uploads.set(rid, new TextDecoder().decode(bytes));
        return { ...record(rid, input.filename, 1), entity: input.entity };
      },
      open: async (aid) => {
        const text = `bytes of ${aid}`;
        return { record: record(aid, `${aid}.pdf`, text.length), contentType: 'application/pdf', body: new TextEncoder().encode(text) };
      },
    },
  };
  const bind = async (folder = '', backup?: unknown) => {
    ctx.scope.options = { folder, ...(backup === undefined ? {} : { backup }) };
    ctx.scope.options = await def.bind!(ctx, ctx.scope.options);
  };
  /** Sweep until the pass completes, as the platform's poll would. */
  const sweepAll = async () => { for (let i = 0; i < 50; i++) if (!(await def.sweep!(ctx))?.more) return; throw new Error('sweep never completed'); };
  /** Run a call the way the platform does: its state writes are kept only when it succeeds. */
  const call = async (fn: () => Promise<unknown>) => {
    const before = structuredClone(state);
    try { return await fn(); } catch (e) { state.clear(); for (const [k, v] of before) state.set(k, v); throw e; }
  };
  const event = (type: string, payload: unknown, eid = ulid()) => domainEvent.parse({ id: eid, type, schemaVersion: 1, occurredAt: '2026-10-31T09:00:00.000Z', tenantId: t, scopeId: s, actor: ulid(), entity: { entityType: 'file', entityId: 'file' }, piiClass: 'none', payload });
  const dispatch = (e: ReturnType<typeof event>) => call(() => def.dispatch!(ctx, e)) as Promise<unknown>;
  /** Put something between the connector and the bucket. */
  const through = (fetch: (url: string, init?: never) => Promise<Response>) => { Object.assign(ctx, { fetch }); };
  /** Let time pass. */
  const later = (ms: number) => { ahead += ms; s3.ahead = ahead; };
  return { later, s3, def, ctx, through, state, journal, changes, drive, bind, sweepAll, call, event, dispatch };
}
