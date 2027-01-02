/**
 * The world the agreement tests run in: one space, a person, a connector, and documents read with
 * invented names, numbers and files. Shared by `agreement.test.ts` and `agreement-invariants.test.ts`.
 */
import { afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { defaultAttachmentExtractors } from '@substrat-run/attachment-extractors';
import { platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { operationsFor, ulid } from '@substrat-run/kernel';
import { DRIVE_PERM, driveManifest, driveModule, ROOT_FOLDER_ID } from '../src/index.js';
import { ROLES } from '../src/provision.js';
import { driveHandlers } from '../src/module.js';
import { settleAgreements } from '../src/agreement.js';
import { driveOperations } from '../spec/model.js';
import type { AgreementPreview, GraphClaim } from '../spec/model.js';


const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

export const PHONE = '+34 600 111 222', STORED = '+34600111222';
export type Doc = { id: string; versionId: string };
export type Said = { name?: string; type?: 'Organization' | 'Person'; predicate?: string; value?: string; quote?: string | null; confidence?: number; date?: string | null };

/**
 * The rule worked out from scratch over the whole space: every fact settled again, inside an operation
 * that is then rolled back. Answers each live, current reading whose decision that would change; none when every step
 * settled what it should have. Runs inside the settings preview while `scratch` is set, test only.
 */
let scratch: { diffs: string[] } | null = null;
const SCRATCH = 'from-scratch check, rolled back';
const checked = { ...driveModule, ...operationsFor(driveOperations)({ ...driveHandlers,
  'drive/agreement-preview': async (ctx) => {
    if (!scratch) return driveHandlers['drive/agreement-preview'](ctx);
    // Readings in Memory now: one in the trash or an earlier version is settled when it comes back.
    const snap = () => ctx.sql.query<{ id: string; status: string; decided_by: string | null }>(
      `SELECT c.id, c.status, c.decided_by FROM graph_claims c JOIN drive_files f ON f.id = c.file_id
        WHERE f.state = 'live' AND f.current_version_id = c.version_id ORDER BY c.id`);
    const before = snap();
    await settleAgreements(ctx, { entities: ctx.sql.query<{ id: string }>('SELECT id FROM graph_entities WHERE merged_into IS NULL').map((r) => r.id) });
    const after = new Map(snap().map((r) => [r.id, r]));
    scratch.diffs = before.flatMap((b) => {
      const a = after.get(b.id)!;
      return a.status !== b.status || a.decided_by !== b.decided_by ? [`${b.id} ${b.status}/${b.decided_by} → ${a.status}/${a.decided_by}`] : [];
    });
    throw new Error(SCRATCH);
  },
}) };

export async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'agreement-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir, attachmentExtractors: defaultAttachmentExtractors() });
  host.registerModule(checked);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  const owner = principalId.parse(ulid()), narrow = principalId.parse(ulid()), source = principalId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'agree', name: 'Agree' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  await host.provisionBlobStore(staff, { tenantId: t, vertical: 'drive', binding: 'BLOBS' });
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  for (const p of [owner, source]) await host.admin.assignRole(staff, { principalId: p, roleKey: 'owner', node: { tenantId: t, scopeId: s } });
  await host.admin.grant(staff, { principalId: source, permission: DRIVE_PERM.landSource, node: { tenantId: t, scopeId: s }, grantedBy: source });
  const connector = await host.getScope(source, t, s), sourceBytes = await host.attachments(source, t, s);
  const due = () => host.runDueJobs(t, s);
  const human = await host.getScope(owner, t, s);
  const bytes = await host.attachments(owner, t, s);
  const shared = await human.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Shared' });
  const vault = await human.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Vault' });
  for (const permission of [DRIVE_PERM.read, DRIVE_PERM.write]) await host.admin.grant(staff, { principalId: narrow, permission,
    node: { tenantId: t, scopeId: s }, entity: { entityType: 'folder', entityId: shared.id }, grantedBy: owner });
  const reader = await host.getScope(narrow, t, s);
  const editor = async () => {
    const who = principalId.parse(ulid());
    await host.admin.assignRole(staff, { principalId: who, roleKey: 'editor', node: { tenantId: t, scopeId: s } });
    return host.getScope(who, t, s);
  };
  const db = () => (host as unknown as { scopeDbFor(t: string, s: string): DatabaseSync }).scopeDbFor(t, s);
  let n = 0;
  const version = async (fileId: string, name: string, text: string) => {
    const a = await bytes.upload({ entity: { entityType: 'file', entityId: fileId }, filename: name, contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode(text) });
    const id = (await human.invoke<{ current_version_id: string }>('drive/record-version', { fileId, location: { source: 'blob', blobRef: a.id } })).current_version_id;
    await host.runDueJobs(t, s);
    return id;
  };
  const record = (file: Doc, said: Said, date: string | null) => human.invoke('drive/record-graph-suggestions', {
    fileId: file.id, versionId: file.versionId, extractedBy: 'test-model', ...(date ? { validTime: date } : {}),
    entities: [{ ref: 'e1', type: said.type ?? 'Organization', name: said.name ?? 'Bright Tiles Ltd' }],
    claims: [{ subject: 'e1', predicate: said.predicate ?? 'telephone', object: { value: said.value ?? PHONE },
      quote: said.quote === undefined ? `Phone: ${said.value ?? PHONE}` : said.quote, confidence: said.confidence ?? 0.95 }],
  });
  /** A new document saying it, read and recorded. `text` is what is in the file. */
  const doc = async (said: Said = {}, opts: { folderId?: string; text?: string } = {}) => {
    const i = ++n, name = `letter-${i}.txt`;
    const date = said.date === undefined ? `2023-0${(i % 9) + 1}-1${i % 10}` : said.date;
    const file = await human.invoke<{ id: string }>('drive/ensure-file', { folderId: opts.folderId ?? ROOT_FOLDER_ID, name });
    const text = opts.text ?? `Letter number ${i} from ${said.name ?? 'Bright Tiles Ltd'}. Phone: ${said.value ?? PHONE}. Thank you.`;
    const d = { id: file.id, versionId: await version(file.id, name, text) };
    await record(d, said, date);
    return d;
  };
  const claims = (predicate = 'telephone') => db().prepare(
    `SELECT c.id, c.file_id, c.status, c.decided_by, e.name FROM graph_claims c JOIN graph_entities e ON e.id = c.subject_id
      WHERE c.predicate = ? ORDER BY c.ingest_time, c.id`).all(predicate) as { id: string; file_id: string; status: string; decided_by: string | null; name: string }[];
  const statuses = (predicate?: string) => claims(predicate).map((c) => c.status);
  const stale = async () => {
    scratch = { diffs: [] };
    const mine = scratch;
    try { await human.invoke('drive/agreement-preview', {}); } catch (e) { if (!(e as Error).message.includes(SCRATCH)) throw e; } finally { scratch = null; }
    return mine.diffs;
  };
  const preview = (as = human) => as.invoke<AgreementPreview>('drive/agreement-preview', {});
  const fileGraph = async (fileId: string, as = human) => (await as.invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId })).claims;
  return { stale, host, due, connector, sourceBytes, human, reader, editor, shared, vault, db, doc, version, record, claims, statuses, preview, fileGraph };
}

/** Turn it on, all batches; answers how many facts it accepted. */
export async function on(w: Awaited<ReturnType<typeof world>>) {
  let total = 0;
  for (let i = 0; i < 20; i++) {
    const r = await w.human.invoke<{ applied: number; more: boolean }>('drive/set-agreement', { enabled: true });
    total += r.applied;
    if (!r.more) break;
  }
  return total;
}
