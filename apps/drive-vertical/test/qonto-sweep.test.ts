/**
 * Qonto sweeps into a real drive, through the platform's own connector call (`runConnectorCall`):
 * a call that fails keeps what it landed and loses everything it meant to remember. Only Qonto is
 * fake, and every record here is made up.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { connectionId, instant, platformActorId, principalId, scopeId, tenantId, type AttachmentRecord } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { runConnectorCall } from '@substrat-run/vertical-host/connectors';
import { QONTO_VERTICAL_PROVIDER } from '@canopy/connector-qonto';
import { DRIVE_PERM, driveManifest, driveModule } from '@canopy/scope-drive';
import { ROLES } from '@canopy/scope-drive/provision';
import { connectors } from '../src/connectors';

const API = 'https://thirdparty.qonto.com', FILES = 'https://files.test';
const SECRET = { login: 'acme-1234', secretKey: 'secret-key' };

interface Tx { id: string; amount: number; currency: string; side: string; status: string; clean_counterparty_name: string; settled_at: string | null; emitted_at: string; updated_at: string; attachment_ids: string[]; attachments: { id: string; file_name: string; file_size: string; file_content_type: string; url: string }[] }

/** Qonto, as far as a sweep reads it. `down` answers 500 for one path, once. */
class TinyQonto {
  transactions: Tx[] = [];
  down: string | null = null;
  /** A file Qonto lists and answers 404 for. */
  gone: string | null = null;
  private n = 0;
  tx(partial: Partial<Tx> = {}): Tx {
    const n = ++this.n;
    const tx: Tx = { id: `019fbabc-1c2d-7e3f-8a4b-${n.toString(16).padStart(12, '0')}`, amount: 10 + n, currency: 'EUR', side: 'debit', status: 'pending', clean_counterparty_name: `Shop ${n}`, settled_at: null, emitted_at: '2026-11-03T09:00:00.000Z', updated_at: `2026-11-03T10:00:0${n}.000Z`, attachment_ids: [], attachments: [], ...partial };
    this.transactions.push(tx);
    return tx;
  }
  receipt(tx: Tx) {
    const id = `019fbabc-1c2d-7e3f-8a4b-${(0xa000 + ++this.n).toString(16).padStart(12, '0')}`;
    tx.attachments = [...tx.attachments, { id, file_name: 'r.pdf', file_size: '7', file_content_type: 'application/pdf', url: `${FILES}/${id}` }];
    tx.attachment_ids = tx.attachments.map((a) => a.id);
  }
  fetch = (async (input: unknown) => {
    const url = new URL(String(input));
    if (this.down && url.href.includes(this.down)) { this.down = null; return new Response('down', { status: 500 }); }
    if (this.gone && url.href.includes(this.gone)) return new Response('gone', { status: 404 });
    if (url.origin === FILES) return new Response('%PDF-1\n');
    if (url.pathname === '/v2/organization') return Response.json({ organization: { slug: 'acme', bank_accounts: [{ id: 'bank-1', name: 'Main' }] } });
    const page = Number(url.searchParams.get('page')), per = Number(url.searchParams.get('per_page')), from = url.searchParams.get('updated_at_from');
    if (url.pathname === '/v2/transactions') {
      const rows = this.transactions.filter((t) => !from || t.updated_at >= from).sort((a, b) => a.updated_at.localeCompare(b.updated_at));
      return Response.json({ transactions: rows.slice((page - 1) * per, page * per) });
    }
    const list = url.pathname.replace('/v2/', '');
    return Response.json({ [list]: [] });
  }) as typeof fetch;
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'qonto-sweep-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  const owner = principalId.parse(ulid());
  // The kernel acts for a connection under the connection's own id, so landed rows carry it.
  const conn = connectionId.parse(ulid()), connection = principalId.parse(conn);
  await host.admin.createTenant(staff, { id: t, slug: 'acme', name: 'Acme' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  await host.provisionBlobStore(staff, { tenantId: t, vertical: 'drive', binding: 'BLOBS' });
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  for (const p of [owner, connection]) await host.admin.assignRole(staff, { principalId: p, roleKey: 'owner', node: { tenantId: t, scopeId: s } });
  await host.admin.grant(staff, { principalId: connection, permission: DRIVE_PERM.landSource, node: { tenantId: t, scopeId: s }, grantedBy: connection });
  const asConnection = await host.getScope(connection, t, s), person = await host.getScope(owner, t, s);
  const landed = await host.attachments(connection, t, s), personal = await host.attachments(owner, t, s);
  const record = () => person.invoke('drive/record-source', { provider: QONTO_VERTICAL_PROVIDER, connectionId: conn, account: SECRET.login, folder: '', canUpload: false });
  await record();

  const qonto = new TinyQonto();
  const state = new Map<string, unknown>();
  /** One platform poll of the binding: the state the call answered with is kept only if it succeeded. */
  const sweep = async () => {
    const answer = await runConnectorCall({
      role: 'sweep', provider: QONTO_VERTICAL_PROVIDER,
      connection: { id: conn, tenantId: t, vertical: 'drive', provider: QONTO_VERTICAL_PROVIDER, externalAccountRef: SECRET.login, expiresAt: null, secret: SECRET },
      binding: { scopeId: s, operation: 'drive/land-source-change', permission: DRIVE_PERM.landSource, options: {}, declared: {}, boundAt: instant.parse(new Date().toISOString()) },
      state: structuredClone([...state].map(([key, value]) => ({ key, value }))),
    }, {
      connectors, fetch: qonto.fetch as never,
      host: {
        connectorInvokeLocal: async (_c: unknown, _t: unknown, _s: unknown, operation: string, input: unknown) => asConnection.invoke(operation, input),
        connectorAttachmentUploadLocal: async (_c: unknown, _t: unknown, _s: unknown, input: Parameters<typeof landed.upload>[0]) =>
          landed.upload({ ...input, body: input.body instanceof Uint8Array ? input.body : new Uint8Array(await new Response((input.body as unknown as { stream: ReadableStream }).stream).arrayBuffer()) }) as Promise<AttachmentRecord>,
        connectorAttachmentOpenLocal: async () => null,
      } as never,
    });
    if (!answer.ok) throw new Error(answer.error);
    for (const { key, value } of answer.state ?? []) { if (value === null) state.delete(key); else state.set(key, structuredClone(value)); }
    return answer.result as { landed: number; more: boolean };
  };

  const folder = async () => (await person.invoke<{ id: string } | null>('drive/folder-by-path', { path: 'Transactions/2026/11' }))!.id;
  const files = async () => (await person.invoke<{ entries: { id: string; name: string }[] }>('drive/list-folder', { folderId: await folder() })).entries;
  /** The transaction's JSON as the drive shows it now, and how many versions it has. */
  const held = async (tx: Tx) => {
    const tail = tx.id.replace(/-/g, '').slice(-8);
    const file = (await files()).find((f) => f.name.endsWith(`(${tail}).json`));
    if (!file) return null;
    const { version } = await person.invoke<{ version: { blob_ref: string } | null }>('drive/get-file', { fileId: file.id });
    const versions = (await person.invoke<{ entries: unknown[] }>('drive/file-versions', { fileId: file.id })).entries.length;
    const bytes = version ? await personal.open(version.blob_ref) : null;
    const text = bytes ? await new Response(bytes.body as never).text() : null;
    return { fileId: file.id, versions, text, status: text?.startsWith('{') ? (JSON.parse(text) as Tx).status : null };
  };
  /** A person's own version: only possible while the space is not connected. */
  const personWrites = async (fileId: string, text: string) => {
    await person.invoke('drive/clear-source');
    const a = await personal.upload({ entity: { entityType: 'file', entityId: fileId }, filename: 'mine.json', contentType: 'application/json', visibility: 'internal', body: new TextEncoder().encode(text) });
    await person.invoke('drive/record-version', { fileId, location: { source: 'blob', blobRef: a.id } });
    await record();
  };
  const freshness = async () => (await person.invoke<{ refresh: { state: string; error: string | null } | null }>('drive/request-folder-refresh', { folderId: await folder() })).refresh;
  /** As if the last daily re-read was more than a day ago. */
  const yesterday = () => {
    const progress = state.get('qonto:progress') as { lastRecheck: string };
    state.set('qonto:progress', { ...progress, lastRecheck: new Date(Date.parse(progress.lastRecheck) - 25 * 3_600_000).toISOString() });
  };
  const change = (tx: Tx, status: string, at: string) => { tx.status = status; tx.updated_at = at; };
  return { qonto, state, sweep, held, files, folder, freshness, personWrites, yesterday, change };
}

describe('a transaction changes after a sweep that failed part way', () => {
  it('lands when the failed sweep was retried with the same bytes before the change', async () => {
    const w = await world();
    const tx = w.qonto.tx();
    // The transaction lands, then Qonto fails: the drive has the version, the connector forgot it.
    w.qonto.down = '/v2/supplier_invoices';
    await expect(w.sweep()).rejects.toThrow('500');
    expect(await w.held(tx)).toMatchObject({ versions: 1, status: 'pending' });
    // The retry uploads identical bytes under a new attachment id, and adds no version.
    await w.sweep();
    expect(await w.held(tx)).toMatchObject({ versions: 1, status: 'pending' });
    w.change(tx, 'completed', '2026-11-04T10:00:00.000Z');
    await w.sweep();
    expect(await w.held(tx)).toMatchObject({ versions: 2, status: 'completed' });
  });

  it('lands when the change came before the retry', async () => {
    const w = await world();
    const tx = w.qonto.tx();
    w.qonto.down = '/v2/supplier_invoices';
    await expect(w.sweep()).rejects.toThrow('500');
    w.change(tx, 'completed', '2026-11-04T10:00:00.000Z');
    await w.sweep();
    expect(await w.held(tx)).toMatchObject({ versions: 2, status: 'completed' });
  });
});

describe('a version the source did not write', () => {
  it('is never replaced, does not stop other items, and is shown on its folder until it is resolved', async () => {
    const w = await world();
    const mine = w.qonto.tx(), other = w.qonto.tx();
    await w.sweep();
    const { fileId, versions } = (await w.held(mine))!;
    const original = (await w.held(mine))!.text!;
    await w.personWrites(fileId, 'my notes');
    w.change(mine, 'completed', '2026-11-04T10:00:00.000Z');
    w.change(other, 'completed', '2026-11-04T11:00:00.000Z');
    const added = w.qonto.tx({ updated_at: '2026-11-04T12:00:00.000Z' });
    await expect(w.sweep()).resolves.toMatchObject({ more: false });
    expect(await w.held(mine)).toMatchObject({ text: 'my notes', versions: versions + 1 });
    expect(await w.held(other)).toMatchObject({ status: 'completed' });
    expect(await w.held(added)).toMatchObject({ status: 'pending' });
    const shown = await w.freshness();
    expect(shown).toMatchObject({ state: 'failed' });
    expect(shown!.error).toMatch(/^1 item was not updated\. .*Shop 1.*current version changed/);

    // Still shown after a sweep that had nothing to do with it, and still the person's.
    await w.sweep();
    expect(await w.freshness()).toMatchObject({ state: 'failed' });
    expect(await w.held(mine)).toMatchObject({ text: 'my notes' });

    // The person puts the source's version back: the daily re-read lands what was waiting.
    await w.personWrites(fileId, original);
    w.yesterday();
    await w.sweep();
    expect(await w.held(mine)).toMatchObject({ status: 'completed' });
    expect(await w.freshness()).toMatchObject({ state: 'checked', error: null });
  });

  it('is not replaced either when the connector has forgotten the file', async () => {
    const w = await world();
    const tx = w.qonto.tx();
    w.qonto.down = '/v2/supplier_invoices';
    await expect(w.sweep()).rejects.toThrow('500');
    await w.personWrites((await w.held(tx))!.fileId, 'my notes');
    w.change(tx, 'completed', '2026-11-04T10:00:00.000Z');
    await w.sweep();
    expect(await w.held(tx)).toMatchObject({ text: 'my notes' });
    expect(await w.freshness()).toMatchObject({ state: 'failed' });
  });
});

it('a receipt Qonto no longer serves does not stop the sweep', async () => {
  const w = await world();
  const tx = w.qonto.tx(), other = w.qonto.tx();
  w.qonto.receipt(tx);
  w.qonto.gone = tx.attachment_ids[0]!;
  await expect(w.sweep()).resolves.toMatchObject({ more: false });
  expect(await w.held(tx)).toMatchObject({ status: 'pending' });
  expect(await w.held(other)).toMatchObject({ status: 'pending' });
  expect((await w.freshness())!.error).toContain('404');
});

describe('what does not conflict', () => {
  it('an unchanged transaction read again, and one that changes between clean sweeps', async () => {
    const w = await world();
    const tx = w.qonto.tx();
    await w.sweep(); await w.sweep();
    expect(await w.held(tx)).toMatchObject({ versions: 1 });
    w.change(tx, 'completed', '2026-11-04T10:00:00.000Z');
    await w.sweep();
    w.change(tx, 'reversed', '2026-11-05T10:00:00.000Z');
    await w.sweep();
    expect(await w.held(tx)).toMatchObject({ versions: 3, status: 'reversed' });
  });
});
