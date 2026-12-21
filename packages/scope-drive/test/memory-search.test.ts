import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { driveManifest, driveModule, ROOT_FOLDER_ID } from '../src/index.js';
import { graphHandlers } from '../src/graph.js';
import { memorySearchHandlers } from '../src/memory-search.js';
import { ROLES } from '../src/provision.js';
import { personalNumber, type GraphClaim, type MemorySearchResult } from '../spec/model.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

type Ctx = Parameters<(typeof memorySearchHandlers)['drive/find-in-memory']>[0];

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'memory-search-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid()), owner = principalId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'm', name: 'M' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  await host.provisionBlobStore(staff, { tenantId: t, vertical: 'drive', binding: 'BLOBS' });
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  await host.admin.assignRole(staff, { principalId: owner, roleKey: 'owner', node: { tenantId: t, scopeId: s } });
  const human = await host.getScope(owner, t, s);
  const bytes = await host.attachments(owner, t, s);
  const claimsOf = async (fileId: string) => (await human.invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId })).claims;
  let n = 0;
  const says = async (name: string, claims: Record<string, string>, over: { type?: string; accept?: boolean; date?: string | null; quote?: string } = {}) => {
    const { id } = await human.invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name: `doc-${n++}.txt` });
    const a = await bytes.upload({ entity: { entityType: 'file', entityId: id }, filename: 'x.txt', contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode('x') });
    const { current_version_id: versionId } = await human.invoke<{ current_version_id: string }>('drive/record-version', { fileId: id, location: { source: 'blob', blobRef: a.id } });
    const record = (as = name) => human.invoke('drive/record-graph-suggestions', { fileId: id, versionId, extractedBy: 'model', validTime: over.date ?? null,
      entities: [{ ref: 'e', type: over.type ?? 'Person', name: as }],
      claims: Object.entries(claims).map(([predicate, value]) => ({ subject: 'e', predicate, object: { value }, ...(over.quote ? { quote: over.quote } : {}) })) });
    await record();
    const read = await claimsOf(id);
    // A fact accepted from another document already is accepted here too.
    const open = read.filter((c) => c.status === 'suggested').map((c) => c.id);
    if (over.accept !== false && open.length) await human.invoke('drive/decide-graph-claims', { fileId: id, decision: 'accept', claimIds: open });
    const subject = read[0]!.subject;
    return { fileId: id, entityId: subject.kind === 'entity' ? subject.entity.id : '', record };
  };
  // The handler as a caller who reads the space but not these files, over the scope's own database.
  const db = (host as unknown as { scopeDbFor(t: string, s: string): DatabaseSync }).scopeDbFor(t, s);
  const without = (hidden: string[], denied: 'space' | 'files' = 'files') => ({
    principal: owner, now: () => '2026-12-18T00:00:00Z',
    sql: { query: (sql: string, args: (string | number | null)[] = []) => db.prepare(sql).all(...args) },
    check: async (_perm: string, file?: { entityId: string }) => ({ allowed: file ? !hidden.includes(file.entityId) : denied !== 'space' }),
  }) as unknown as Ctx;
  const find = (query: string, hidden: string[] = [], input: object = {}) =>
    memorySearchHandlers['drive/find-in-memory'](without(hidden), { query, ...input } as never) as Promise<MemorySearchResult>;
  const merge = (into: string, ids: string[]) => human.invoke('drive/merge-graph-entities', { entityId: into, mergeIds: ids });
  return { human, says, claimsOf, find, merge, without, db };
}

const names = (r: MemorySearchResult) => r.matches.map((m) => m.name);

describe('who sees what', () => {
  it('shows a former address only as earlier when no current address is known', async () => {
    const w = await world();
    const file = await w.says('Teal Studio', { address: 'Oak Yard' }, { type: 'Organization', accept: false });
    const [claim] = await w.claimsOf(file.fileId);
    await w.human.invoke('drive/decide-graph-claims', {
      fileId: file.fileId, claimIds: [claim!.id], expected: [claim!.reviewToken], decision: 'earlier',
    });
    const [match] = (await w.find('teal')).matches;
    expect(match).toMatchObject({ accepted: [], suggested: [], earlier: [{ predicate: 'address', value: 'Oak Yard' }] });
  });

  it('omits misattributed history and keeps a name disagreement suggested without disclosing the holder', async () => {
    const w = await world();
    const vatID = 'ESDEMO8';
    await w.says('Remy Finch', { email: 'remy@example.org' });
    await w.says('Wren Finch', { email: 'wren@example.org' });
    const old = await w.says('Remy Finch', { vatID }, { accept: false });
    const holder = await w.says('Wren Finch', { vatID });
    const pending = await w.says('Remy Finch', { vatID }, { accept: false });

    // Verify the stored states and that the ordinary graph read does have holder details.
    const marker = (fileId: string) => w.db.prepare('SELECT decided_by FROM graph_claims WHERE file_id=? AND predicate=?')
      .get(fileId, 'vatID')?.decided_by;
    expect(marker(old.fileId)).toBe('auto:holder');
    expect(marker(pending.fileId)).toBe('check:name');
    expect((await w.claimsOf(pending.fileId))[0]!.identifier?.holders[0]?.id).toBe(holder.entityId);

    for (const hidden of [[], [holder.fileId]]) {
      const result = await w.find('Remy', hidden);
      const match = result.matches[0]!;
      expect(match.accepted.map(f => f.predicate)).toEqual(['email']);
      expect(match.earlier).toHaveLength(0);
      expect(match.suggested.map(f => f.predicate)).toEqual(['vatID']);
      const fact = match.suggested[0]!;
      expect(fact.status).toBe('suggested: not confirmed');
      expect(fact.withheld).toBeTruthy();
      expect(fact.value).toBeUndefined();
      expect(fact.sources.map(s => s.fileId)).toEqual([pending.fileId]);
      const output = JSON.stringify(result);
      for (const secret of [vatID, 'Wren Finch', holder.entityId, holder.fileId, old.fileId, '"identifier"', 'check:name', 'auto:holder'])
        expect(output.includes(secret)).toBe(false);
    }
  });

  it('leaves out an entity, a fact and a source read only in files the caller cannot read', async () => {
    const w = await world();
    const letter = await w.says('Ena Brook', { address: 'Elm Street 4, 12345 Fernby' });
    const card = await w.says('Ena Brook', { email: 'ena@example.org' });
    expect((await w.find('ena')).matches[0]!.accepted.map((f) => f.predicate)).toEqual(['email', 'address']);
    const part = await w.find('ena', [letter.fileId]);
    expect(part.matches[0]!.accepted.map((f) => f.predicate)).toEqual(['email']);
    expect(JSON.stringify(part)).not.toMatch(/Elm|doc-0/);
    expect(await w.find('ena', [letter.fileId, card.fileId])).toEqual({ matches: [], truncated: false });
    await expect(memorySearchHandlers['drive/find-in-memory'](w.without([], 'space'), { query: 'ena' })).rejects.toMatchObject({ code: 'permission_denied' });
  });

  it('does not hint at a hidden match by the truncation flag or the cursor', async () => {
    const w = await world();
    const people = [];
    for (const last of ['Ash', 'Beck', 'Cole', 'Dahl']) people.push(await w.says(`Ingrid ${last}`, { email: `${last}@example.org` }));
    const hidden = [people[0]!.fileId, people[2]!.fileId, people[3]!.fileId];
    // Three more match, all hidden: the answer is the one it would be if they did not exist.
    expect(await w.find('ingrid', hidden, { limit: 1 })).toEqual({ matches: [expect.objectContaining({ name: 'Ingrid Beck' })], truncated: false });
    const first = await w.find('ingrid', [people[1]!.fileId], { limit: 1 });
    expect(first).toMatchObject({ truncated: true, nextCursor: people[0]!.entityId });
    expect(names(await w.find('ingrid', [people[1]!.fileId], { cursor: first.nextCursor }))).toEqual(['Ingrid Cole', 'Ingrid Dahl']);
    // A hidden entity's id as a cursor answers what any wrong one does.
    const wrong = await w.find('ingrid', [people[1]!.fileId], { cursor: 'nope' }).catch((e: Error) => e.message);
    expect(await w.find('ingrid', [people[1]!.fileId], { cursor: people[1]!.entityId }).catch((e: Error) => e.message)).toBe(wrong);
  });

  it('finds a merged name through readable automatic holder history without treating it as an earlier value', async () => {
    const w = await world();
    const vatID = 'ESDEMO8';
    const kept = await w.says('Wren Finch', { email: 'wren@example.org' });
    const alias = await w.says('Remy Finch', { vatID }, { accept: false, quote: 'VAT on file' });
    await w.says('Wren Finch', { vatID });
    expect((await w.claimsOf(alias.fileId))[0]!.identifier?.state).toBe('belongs');
    expect((await w.find('Remy')).matches[0]!.earlier).toHaveLength(0);
    await w.merge(kept.entityId, [alias.entityId]);
    const match = (await w.find('Remy')).matches[0]!;
    expect(match.id).toBe(kept.entityId);
    expect(match.foundAs).toBe('Remy Finch');
    expect(match.earlier).toHaveLength(0);
    expect((await w.find('Remy', [alias.fileId])).matches).toHaveLength(0);
  });

  it('matches a merged name only for those who can read a document that gave it', async () => {
    const w = await world();
    const kept = await w.says('Mara Field', { address: 'Oak Road 1, 12345 Fernby' });
    const other = await w.says('Margareta Lindqvist', { email: 'mara@example.org' });
    await w.merge(kept.entityId, [other.entityId]);
    expect((await w.find('margareta')).matches).toMatchObject([{ id: kept.entityId, foundAs: 'Margareta Lindqvist' }]);
    expect(await w.find('margareta', [other.fileId])).toEqual({ matches: [], truncated: false });
    expect(JSON.stringify(await w.find('mara', [other.fileId]))).not.toMatch(/Margareta|mara@/);
    // Merged again, into a third: the name still leads on, and is still guarded.
    const third = await w.says('M. Field', { telephone: '+34 600 000 000' });
    await w.merge(third.entityId, [kept.entityId]);
    expect((await w.find('lindqvist')).matches).toMatchObject([{ id: third.entityId, foundAs: 'Margareta Lindqvist' }]);
    expect((await w.find('lindqvist', [other.fileId])).matches).toEqual([]);
    expect((await w.find('lindqvist', [kept.fileId, third.fileId])).matches).toHaveLength(1);
  });

  it('finds a merged name again after its document was read again, through the quote', async () => {
    const w = await world();
    const kept = await w.says('Mara Field', { address: 'Oak Road 1, 12345 Fernby' });
    const other = await w.says('Margareta Lindqvist', { email: 'mara@example.org' }, { accept: false, quote: 'Margareta Lindqvist, mara@example.org' });
    await w.merge(kept.entityId, [other.entityId]);
    await other.record();
    expect((await w.find('margareta')).matches).toMatchObject([{ id: kept.entityId }]);
    expect((await w.find('margareta', [other.fileId])).matches).toEqual([]);
  });

  it('keeps a removed person hidden, by their own and by a merged name', async () => {
    const w = await world();
    const kept = await w.says('Mara Field', { address: 'Oak Road 1, 12345 Fernby' });
    const other = await w.says('Margareta Lindqvist', { email: 'mara@example.org' });
    await w.merge(kept.entityId, [other.entityId]);
    const { removalToken } = await w.human.invoke<{ removalToken: string }>('drive/graph-entity', { entityId: kept.entityId, profile: true });
    await w.human.invoke('drive/remove-graph-entity', { entityId: kept.entityId, expected: removalToken });
    for (const query of ['mara', 'margareta']) expect((await w.find(query)).matches).toEqual([]);
  });
});

describe('finding by name', () => {
  it('ranks the whole name first, and takes letters without their accent', async () => {
    const w = await world();
    for (const name of ['Joanna Berg', 'Ana Berg Ruiz', 'Berg Ana', 'Anabel Bergström', 'Ana Berg', 'Søren Ångström'])
      await w.says(name, { email: `${name.replace(/\W/g, '')}@example.org` });
    expect(names(await w.find('ana berg'))).toEqual(['Ana Berg', 'Ana Berg Ruiz', 'Berg Ana', 'Anabel Bergström']);
    expect(names(await w.find('SOREN angstrom'))).toEqual(['Søren Ångström']);
    expect(names(await w.find('100%'))).toEqual([]);
  });

  it('ignores a company\'s legal form, and keeps to the type asked for', async () => {
    const w = await world();
    await w.says('Acme, S.L.', { email: 'a@example.org' }, { type: 'Organization' });
    await w.says('Acme Park', { address: 'Park Lane 1, 12345 Fernby' }, { type: 'Place' });
    expect(names(await w.find('acme sl'))).toEqual(['Acme, S.L.']);
    expect(names(await w.find('acme', [], { type: 'Place' }))).toEqual(['Acme Park']);
  });
});

describe('what is said', () => {
  it('counts documents of one value, and shows the preferred spelling of an address', async () => {
    const w = await world();
    const a = await w.says('Ena Brook', { address: 'Elm Street 4, 12345 Fernby' }, { date: '2025-01-01' });
    await w.says('Ena Brook', { address: 'Elm Street 4, 12345 Fernby' }, { date: '2026-01-01' });
    await w.says('Ena Brook', { address: 'Elm St. 4, 12345 Fernby' }, { accept: false, date: '2026-02-01' });
    const before = (await w.find('ena')).matches[0]!;
    expect(before.accepted).toMatchObject([{ documents: 2, sources: [{ documentDate: '2026-01-01' }, { documentDate: '2025-01-01' }] }]);
    expect(before.suggested).toMatchObject([{ value: 'Elm St. 4, 12345 Fernby', status: 'suggested: not confirmed' }]);
    w.db.prepare(`INSERT INTO graph_address_labels (id, anchor_key, preferred_text, source_claim_id, actor, created_at, change_id) VALUES (?, ?, ?, ?, 'x', 'now', 'c')`)
      .run(ulid(), 'Elm Street 4, 12345 Fernby', 'Elm Street 4, Fernby', (await w.claimsOf(a.fileId))[0]!.id);
    expect((await w.find('ena')).matches[0]!.accepted[0]!.value).toBe('Elm Street 4, Fernby');
  });

  it('does not call a value withdrawn from its document an earlier one', async () => {
    const w = await world();
    const a = await w.says('Ena Brook', { address: 'Elm Street 4, 12345 Fernby', email: 'ena@example.org' });
    const claim = (await w.claimsOf(a.fileId)).find((c) => c.predicate === 'address')!;
    await w.human.invoke('drive/correct-graph-fact', { fileId: a.fileId, edit: { action: 'source', claimId: claim.id, expected: claim.editToken } });
    expect(JSON.stringify(await w.find('ena'))).not.toContain('Elm Street');
  });

  it('knows a person\'s own number, whoever it is filed under', () => {
    for (const [type, predicate, value] of [['Person', 'se:personnummer', '811218-9876'], ['Person', 'es:nif', '12345678Z'], ['Person', 'vatID', 'ES12345678Z'],
      ['Organization', 'es:nif', 'X1234567L'], ['Organization', 'vatID', 'ES12345678Z'], ['Organization', 'vatID', 'SE811218987601']] as const)
      expect(personalNumber(type, predicate, value), `${type} ${predicate}`).toBe(true);
    for (const [type, predicate, value] of [['Organization', 'es:nif', 'B58818501'], ['Organization', 'vatID', 'SE556677889901'], ['Person', 'email', 'a@example.org']] as const)
      expect(personalNumber(type, predicate, value), `${type} ${predicate}`).toBe(false);
  });
});

describe('the plain list', () => {
  const list = graphHandlers['drive/graph-entities'];
  it('goes on past the 5000-row scan and past hidden rows, losing and repeating nobody', async () => {
    const w = await world();
    // One company in 5,100 documents, then 5,100 hidden ones, then the person.
    w.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 5100)
      INSERT INTO drive_files (id, folder_id, name, state, current_version_id, created_at, updated_at)
      SELECT k || i, '${ROOT_FOLDER_ID}', k || i, 'live', 'v', 'now', 'now' FROM n, (SELECT 'open-' AS k UNION ALL SELECT 'hidden-');
      INSERT INTO graph_entities (id, type, name, name_key, status, created_at, created_by) VALUES
        ('a', 'Organization', 'Acme', 'acme', 'accepted', 'now', 'x'), ('z', 'Person', 'Zelda Quist', 'zelda quist', 'accepted', 'now', 'x');
      INSERT INTO graph_entities (id, type, name, name_key, status, created_at, created_by)
        SELECT id, 'Organization', id, id, 'accepted', 'now', 'x' FROM drive_files WHERE id LIKE 'hidden-%';
      INSERT INTO graph_claims (id, subject_type, subject_id, predicate, object_kind, object_value, file_id, version_id, extracted_by, ingest_time, status)
        SELECT 'c' || id, 'entity', CASE WHEN id LIKE 'open-%' THEN 'a' ELSE id END, 'email', 'email', 'x@example.org', id, 'v', 'm', 'now', 'accepted' FROM drive_files
        UNION ALL SELECT 'cz', 'entity', 'z', 'email', 'email', 'z@example.org', 'open-1', 'v', 'm', 'now', 'accepted';`);
    const ctx = w.without(Array.from({ length: 5100 }, (_, i) => `hidden-${i + 1}`));
    const seen: { name: string; documents: number }[] = [];
    let cursor: string | undefined, pages = 0;
    do {
      const page = await list(ctx, { cursor }) as { entities: { entity: { name: string }; documents: number }[]; truncated: boolean; nextCursor?: string };
      expect(page.truncated).toBe(!!page.nextCursor);
      expect(JSON.stringify(page)).not.toContain('hidden-');
      seen.push(...page.entities.map((e) => ({ name: e.entity.name, documents: e.documents })));
      cursor = page.nextCursor;
    } while (cursor && ++pages < 10);
    expect(seen).toEqual([{ name: 'Acme', documents: 5100 }, { name: 'Zelda Quist', documents: 1 }]);
    await expect(list(ctx, { cursor: 'nope' })).rejects.toMatchObject({ code: 'validation_failed' });
  });
});

describe('one fact, several wordings', () => {
  it('answers with the shown value and counts a spelling variant as another source of it', async () => {
    const w = await world();
    await w.says('Lars Field', { jobTitle: 'Administrador Unico' }, { date: '2021-03-02' });
    await w.says('Lars Field', { jobTitle: 'ADMINISTRADOR  ÚNICO.' }, { date: '2025-06-30' });
    const [match] = (await w.find('lars field')).matches;
    expect(match!.accepted).toEqual([expect.objectContaining({ predicate: 'jobTitle', value: 'Administrador Unico', documents: 2 })]);
    expect(match!.suggested).toEqual([]);
  });

  it('never shows the wording of a document the reader cannot open', async () => {
    const w = await world();
    const hidden = await w.says('Lars Field', { jobTitle: 'Administrador Unico' }, { date: '2021-03-02' });
    await w.says('Lars Field', { jobTitle: 'ADMINISTRADOR  ÚNICO.' }, { date: '2025-06-30' });
    const [match] = (await w.find('lars field', [hidden.fileId])).matches;
    expect(match!.accepted).toEqual([expect.objectContaining({ predicate: 'jobTitle', value: 'ADMINISTRADOR ÚNICO.', documents: 1 })]);
  });

  it('shows a dated reading’s wording before an undated one', async () => {
    const w = await world();
    await w.says('Lars Field', { jobTitle: 'Administrador Unico' }, { date: '2021-03-02' });
    const undated = await w.says('Lars Field', { jobTitle: 'administrador único' }, { date: null });
    // Two direct readings of one fact, as a person adding the second spelling by hand leaves them.
    w.db.prepare('DELETE FROM graph_claim_meaning WHERE claim_id IN (SELECT id FROM graph_claims WHERE file_id = ?)').run(undated.fileId);
    const [match] = (await w.find('lars field')).matches;
    expect(match!.accepted).toEqual([expect.objectContaining({ predicate: 'jobTitle', value: 'Administrador Unico', documents: 2 })]);
  });
});

describe('also written as', () => {
  async function trigger() {
    const w = await world();
    const current = await w.says('Lars Field', { jobTitle: 'Administrador Unico' }, { date: '2021-03-02' });
    const wording = await w.says('Lars Field', { jobTitle: 'Administrador' }, { date: '2025-06-30', accept: false });
    const [claim] = await w.claimsOf(wording.fileId);
    await w.human.invoke('drive/decide-graph-claims', { fileId: wording.fileId, claimIds: [claim!.id], expected: [claim!.reviewToken], decision: 'same' });
    return { ...w, current, wording };
  }

  it('answers with the shown value, lists the other wording and counts its document', async () => {
    const w = await trigger();
    const [match] = (await w.find('lars field')).matches;
    expect(match!.accepted).toEqual([expect.objectContaining({ predicate: 'jobTitle', value: 'Administrador Unico', alsoWrittenAs: ['Administrador'], documents: 2 })]);
    expect(match!.suggested).toEqual([]);
  });

  it('lists a wording only to a caller who can read a document that carries it', async () => {
    const w = await trigger();
    const [match] = (await w.find('lars field', [w.wording.fileId])).matches;
    expect(match!.accepted).toEqual([expect.objectContaining({ value: 'Administrador Unico', documents: 1 })]);
    expect(match!.accepted[0]!.alsoWrittenAs).toBeUndefined();
  });

  it('shows a caller who can read only the other wording that wording, and never the hidden one', async () => {
    const w = await trigger();
    const [match] = (await w.find('lars field', [w.current.fileId])).matches;
    expect(match!.accepted).toEqual([expect.objectContaining({ value: 'Administrador', documents: 1 })]);
    expect(match!.accepted[0]!.alsoWrittenAs).toBeUndefined();
  });

  it('keeps the wordings on the earlier value when the title changes', async () => {
    const w = await trigger();
    const ceo = await w.says('Lars Field', { jobTitle: 'CEO' }, { date: '2026-01-01', accept: false });
    const [claim] = await w.claimsOf(ceo.fileId);
    await w.human.invoke('drive/decide-graph-claims', { fileId: ceo.fileId, claimIds: [claim!.id], expected: [claim!.reviewToken], decision: 'accept', replaceCurrent: true });
    const [match] = (await w.find('lars field')).matches;
    expect(match!.accepted).toEqual([expect.objectContaining({ value: 'CEO' })]);
    // One earlier value, never "Administrador" as a separate past title.
    expect(match!.earlier).toEqual([expect.objectContaining({ value: 'Administrador Unico', alsoWrittenAs: ['Administrador'], documents: 2 })]);
  });
});
