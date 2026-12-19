/**
 * Content search finds each text by its key. A join that can't use the index still gives the right
 * answer, only slowly in a big space, so nothing but the plan shows it.
 */
import { expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { defaultAttachmentExtractors } from '@substrat-run/attachment-extractors';
import { platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { driveManifest, driveModule, ROOT_FOLDER_ID } from '../src/index.js';
import { ROLES } from '../src/provision.js';

it('looks every text, version and file up by an index', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'search-plan-'));
  try {
    const host = new SqliteScopeHost({ dir, attachmentExtractors: defaultAttachmentExtractors() });
    host.registerModule(driveModule);
    const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid()), me = principalId.parse(ulid());
    await host.admin.createTenant(staff, { id: t, slug: 'plan', name: 'Plan' });
    await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
    await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
    await host.provisionBlobStore(staff, { tenantId: t, vertical: 'drive', binding: 'BLOBS' });
    await host.admin.activateScope(staff, t, s);
    for (const role of ROLES) await host.admin.defineRole(staff, t, role);
    await host.admin.assignRole(staff, { principalId: me, roleKey: 'owner', node: { tenantId: t, scopeId: s } });
    const scope = await host.getScope(me, t, s);
    const file = await scope.invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name: 'a.txt' });
    const { id: blobRef } = await (await host.attachments(me, t, s)).upload({ entity: { entityType: 'file', entityId: file.id }, filename: 'a.txt', contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode('an orangutan') });
    await scope.invoke('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef } });
    await host.runDueJobs(t, s);

    // What the search really runs, from the connection it runs on.
    const db = (host as unknown as { scopeDbFor(t: string, s: string): DatabaseSync }).scopeDbFor(t, s);
    const ran = new Set<string>(), prepare = db.prepare.bind(db);
    db.prepare = (sql: string) => { ran.add(sql); return prepare(sql); };
    const { hits } = await scope.invoke<{ hits: { snippet: string }[] }>('drive/search', { term: 'orangutan', via: 'content' });
    db.prepare = prepare;
    expect(hits).toMatchObject([{ snippet: expect.stringContaining('orangutan') }]);
    const queries = [...ran].filter((sql) => sql.includes('_substrat_search__attachment_text'));
    // The ranked search, and the text each snippet is cut from.
    expect(queries).toHaveLength(2);
    for (const sql of queries) {
      const plan = (prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => 'x')) as { detail: string }[]).map((row) => row.detail);
      expect(plan.filter((step) => /^SEARCH t USING .*\(attachment_id=\?\)/.test(step)), plan.join('\n')).toHaveLength(1);
      expect(plan.filter((step) => /^SEARCH v USING .*\(id=\?\)/.test(step)), plan.join('\n')).toHaveLength(1);
      // The full-text index itself is a virtual table, which is always called a scan.
      expect(plan.filter((step) => step.startsWith('SCAN') && !step.includes('VIRTUAL TABLE')), plan.join('\n')).toEqual([]);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
