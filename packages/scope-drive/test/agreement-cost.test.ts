/**
 * What the paths this rule adds or changes cost, counted rather than timed: statements prepared and rows
 * they return, for one operation, in a space where one fact stands on N readings (and one with many
 * facts). A path whose count grows faster than the readings fails here. Every name and number is invented.
 *
 * The normal suite runs a few paths at 20 and 200 readings. The full table, locally:
 *   AGREEMENT_COST_TABLE=/tmp/cost.json AGREEMENT_COST_SIZES=30,300,3000 npx vitest run test/agreement-cost.test.ts
 * With AGREEMENT_COST_MAIN=1 it measures only what exists without the rule (to compare with main).
 */
import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ulid } from '@substrat-run/kernel';
import { ROOT_FOLDER_ID } from '../src/index.js';
import { DELETE_CONFIRMED } from '../spec/model.js';
import { on, PHONE, world } from './agreement-world.js';

type World = Awaited<ReturnType<typeof world>>;
type Cost = { statements: number; rows: number; ms: number };
type Db = { prepare: (sql: string) => Stmt; transaction: <T>(fn: () => T) => () => T };
type Stmt = { all: (...a: unknown[]) => unknown[]; get: (...a: unknown[]) => unknown; run: (...a: unknown[]) => unknown; iterate: (...a: unknown[]) => IterableIterator<unknown> };
const MAIN = !!process.env.AGREEMENT_COST_MAIN;
// Every statement run, with the database that ran it, while capturing (for query plans).
const seenSql = new Map<string, Db>();
let capture = !!process.env.AGREEMENT_COST_PLANS;

/** Counts what the space's database is asked while `fn` runs. */
async function measure(w: World, fn: () => Promise<unknown>): Promise<Cost> {
  const db = w.db() as unknown as Db;
  const prepare = db.prepare;
  let statements = 0, rows = 0;
  db.prepare = function (this: Db, sql: string) {
    statements++;
    if (capture && !seenSql.has(sql)) seenSql.set(sql, this);
    const s = prepare.call(this, sql);
    const { all, get, iterate } = s;
    s.all = (...a) => { const r = all.apply(s, a); rows += r.length; return r; };
    s.get = (...a) => { const r = get.apply(s, a); if (r !== undefined) rows++; return r; };
    s.iterate = function* (...a) { for (const r of iterate.apply(s, a)) { rows++; yield r; } };
    return s;
  };
  const t = performance.now();
  try { await fn(); } finally { db.prepare = prepare; }
  return { statements, rows, ms: Math.round(performance.now() - t) };
}

/** Copies a row with some columns changed. */
function copy(db: Db, table: string, key: string, id: string, over: Record<string, unknown>) {
  const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) SELECT ${cols.map((c) => (c in over ? '?' : c)).join(', ')} FROM ${table} WHERE ${key} = ?`)
    .run(...cols.filter((c) => c in over).map((c) => over[c]), id);
}

/** N readings of one fact: one read for real, the rest copied in its shape (each its own file and text). */
async function readings(w: World, n: number, as: { entity?: string; value?: string; stored?: string } = {}) {
  const first = await w.doc(as.entity ? { name: as.entity, value: as.value } : {});
  const db = w.db() as unknown as Db;
  const claim = db.prepare('SELECT id, subject_id FROM graph_claims WHERE file_id = ?').get(first.id) as { id: string; subject_id: string };
  const blob = (db.prepare('SELECT blob_ref FROM drive_file_versions WHERE id = ?').get(first.versionId) as { blob_ref: string }).blob_ref;
  db.transaction(() => {
    for (let i = 1; i < n; i++) {
      const f = ulid(), v = ulid(), a = ulid(), c = ulid();
      copy(db, 'drive_files', 'id', first.id, { id: f, name: `copy-${f}.txt`, current_version_id: v });
      copy(db, 'drive_file_versions', 'id', first.versionId, { id: v, file_id: f, blob_ref: a });
      copy(db, '_substrat_attachments', 'id', blob, { id: a, entity_id: f });
      copy(db, '_substrat_search__attachment_text', 'attachment_id', blob, { rid: null, attachment_id: a,
        body: `Statement ${f} from ${as.entity ?? 'Bright Tiles Ltd'}. Phone: ${as.value ?? PHONE}. Thank you.` });
      copy(db, 'graph_claims', 'id', claim.id, { id: c, file_id: f, version_id: v,
        valid_time: `20${10 + (i % 15)}-0${(i % 9) + 1}-1${i % 10}`, ingest_time: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() });
    }
  })();
  return { first, subject: claim.subject_id };
}

const telephone = async (w: World, fileId: string) => (await w.fileGraph(fileId)).find((c) => c.predicate === 'telephone')!;

/** Every path, one after the other on one space; each counted on its own. */
async function paths(n: number, ruleOn: boolean, only?: Set<string>) {
  const w = await world();
  const { first, subject } = await readings(w, n);
  if (ruleOn) await on(w);
  const out = new Map<string, Cost>();
  const step = async (name: string, fn: () => Promise<unknown>) => {
    if (only && !only.has(name)) return;
    try { out.set(name, await measure(w, fn)); } catch (e) { throw new Error(`${name}: ${(e as Error).message}`); }
  };
  let d = first;
  await step('read a document', async () => { d = await w.doc(); });
  await step('file-graph', () => w.fileGraph(d.id));
  await step('profile', () => w.human.invoke('drive/graph-entity', { entityId: subject, profile: true }));
  await step('Facts list', () => w.human.invoke('drive/graph-entities', { facts: 'entity', limit: 500 }));
  await step('suggestions', () => w.human.invoke('drive/graph-suggestions', { limit: 100 }));
  await step('memory search', () => w.human.invoke('drive/find-in-memory', { query: 'Bright Tiles' }));
  let undoId = '';
  await step('correction', async () => {
    const c = await telephone(w, d.id);
    undoId = (await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: d.id, edit: { action: 'change', versionId: d.versionId, claimId: c.id,
      expected: c.editToken, fact: { subject: { kind: 'existing', id: subject }, predicate: 'telephone', object: { kind: 'value', value: PHONE }, validTime: '2009-09-09' } } })).undoId;
  });
  await step('undo', () => w.human.invoke('drive/correct-graph-fact', { fileId: d.id, edit: { action: 'undo', groupId: undoId } }));
  await step('trash', () => w.human.invoke('drive/trash-file', { fileId: d.id }));
  await step('restore', () => w.human.invoke('drive/restore-file', { fileId: d.id }));
  await step('move', () => w.human.invoke('drive/move-file', { fileId: d.id, folderId: w.shared.id }));
  const archive = await w.human.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Archive' });
  await step('folder move', () => w.human.invoke('drive/move-folder', { folderId: w.shared.id, parentId: archive.id }));
  await step('new version', () => w.version(d.id, 'letter.txt', `Letter, revised, from Bright Tiles Ltd. Phone: ${PHONE}.`));
  let card = { id: '', revision: 0 };
  await step('contact create', async () => { card = await w.human.invoke('drive/create-contact', { kind: 'org', organization: 'Calm Harbour Hotel', phones: [{ number: PHONE }] }); });
  await step('contact update', async () => { card = await w.human.invoke('drive/update-contact', { contactId: card.id, revision: card.revision, phones: [{ number: '+34 699 000 111' }] }); });
  await step('contact delete', () => w.human.invoke('drive/delete-contact', { contactId: card.id }));
  let removal = '';
  await step('remove', async () => {
    const view = await w.human.invoke<{ removalToken: string }>('drive/graph-entity', { entityId: subject, profile: true });
    removal = (await w.human.invoke<{ undoId: string }>('drive/remove-graph-entity', { entityId: subject, expected: view.removalToken })).undoId;
  });
  await step('undo remove', () => w.human.invoke('drive/remove-graph-entity', { entityId: subject, expected: removal, undo: true }));
  const other = await w.doc({ name: 'Calm Harbour Inn' });
  const otherId = (await telephone(w, other.id)).subject;
  await step('merge', () => w.human.invoke('drive/merge-graph-entities', { entityId: subject, mergeIds: [otherId.kind === 'entity' ? otherId.entity.id : ''] }));
  if (!MAIN) {
    await step('settings preview', () => w.preview());
    await step('put back', () => w.human.invoke('drive/set-agreement', { enabled: false, revert: true }));
    await step('turn on', () => (ruleOn ? on(w) : Promise.resolve()));
    if (!ruleOn) await w.human.invoke('drive/set-agreement', { enabled: false });
  }
  await step('decision', async () => {
    const c = await telephone(w, d.id);
    if (c.status === 'suggested') await w.human.invoke('drive/decide-graph-claims', { fileId: d.id, claimIds: [c.id], decision: 'accept' });
    else await w.human.invoke('drive/correct-graph-fact', { fileId: d.id, edit: { action: 'confirmAutomatic', claimId: c.id, expected: c.editToken } });
  });
  return out;
}

/** A connected space: one more document landing from the source, and a folder deleted there. */
async function landing(n: number, ruleOn: boolean) {
  const w = await world();
  await w.human.invoke('drive/record-source', { provider: 'canopy.s3', connectionId: 'c', account: 'ACME', folder: '', canUpload: true });
  await readings(w, n);
  if (ruleOn) await on(w);
  const upsert = (name: string) => ({ connectionId: 'c', itemId: name, kind: 'file' as const, path: name, name, change: 'upsert' as const,
    previousPath: null, size: 5, contentType: 'text/plain', lastModifiedAt: null, webUrl: null, content: 'follows' as const });
  const out = new Map<string, Cost>();
  out.set('source landing', await measure(w, async () => {
    const { entity } = await w.connector.invoke<{ entity: { entityType: string; entityId: string } }>('drive/land-source-change', upsert('landed.txt'));
    const attachment = await w.sourceBytes.upload({ entity, filename: 'landed.txt', contentType: 'text/plain', visibility: 'internal',
      body: new TextEncoder().encode(`Landed from Bright Tiles Ltd. Phone: ${PHONE}.`) });
    await w.connector.invoke('drive/land-source-change', { ...upsert('landed.txt'), change: 'content', attachment, replaces: null });
  }));
  const folder = await w.human.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Old' });
  out.set('folder delete', await measure(w, () => w.human.invoke('drive/delete-folder', { folderId: folder.id, confirm: DELETE_CONFIRMED })));
  return out;
}

/** Many facts of three readings each: a document about something else, and the space-wide paths. */
async function manyFacts(m: number, ruleOn: boolean) {
  const w = await world();
  for (let i = 0; i < m; i++) {
    const digits = String(1000000 + i).slice(1);
    await readings(w, 3, { entity: `Firm ${i} Ltd`, value: `+34 61${digits.slice(0, 1)} ${digits.slice(1, 4)} ${digits.slice(4)}` });
  }
  if (ruleOn) await on(w);
  const out = new Map<string, Cost>();
  out.set('read a document', await measure(w, () => w.doc({ name: 'Quiet Oak Studio', value: '+46 70 123 45 67' })));
  out.set('contact create', await measure(w, () => w.human.invoke('drive/create-contact', { kind: 'org', organization: 'Calm Harbour Hotel', phones: [{ number: '+34 699 000 111' }] })));
  out.set('Facts list', await measure(w, () => w.human.invoke('drive/graph-entities', { facts: 'entity', limit: 500 })));
  out.set('memory search', await measure(w, () => w.human.invoke('drive/find-in-memory', { query: 'Firm 1' })));
  if (!MAIN) {
    out.set('settings preview', await measure(w, () => w.preview()));
    out.set('put back', await measure(w, () => w.human.invoke('drive/set-agreement', { enabled: false, revert: true })));
    out.set('turn on', await measure(w, () => on(w)));
  }
  return out;
}

const table = process.env.AGREEMENT_COST_TABLE;
describe.skipIf(!table)('the full table (local)', () => {
  it('measures every path', { timeout: 3_600_000 }, async () => {
    const sizes = (process.env.AGREEMENT_COST_SIZES ?? '30,300,3000').split(',').map(Number);
    const rows: unknown[] = [];
    for (const ruleOn of MAIN ? [false] : [false, true]) {
      for (const n of sizes) {
        for (const [path, c] of [...await paths(n, ruleOn), ...await landing(n, ruleOn)]) rows.push({ kind: 'readings', n, ruleOn, path, ...c });
        writeFileSync(table!, JSON.stringify(rows, null, 1));
      }
      for (const m of sizes.filter((s) => s <= 300)) {
        for (const [path, c] of await manyFacts(m, ruleOn)) rows.push({ kind: 'facts', n: m, ruleOn, path, ...c });
        writeFileSync(table!, JSON.stringify(rows, null, 1));
      }
    }
    if (process.env.AGREEMENT_COST_PLANS) {
      const plans: { sql: string; plan: string[] }[] = [];
      for (const [sql, db] of seenSql) {
        if (!/^\s*(SELECT|WITH|UPDATE|DELETE|INSERT)/i.test(sql)) continue;
        try {
          const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.split('?').length - 1).fill('x')) as { detail: string }[]).map((r) => r.detail);
          plans.push({ sql: sql.replace(/\s+/g, ' ').trim(), plan });
        } catch { /* a statement of the host's own */ }
      }
      writeFileSync(process.env.AGREEMENT_COST_PLANS, JSON.stringify(plans, null, 1));
    }
  });
});

// Linear growth is ten times the count for ten times the readings; a quadratic path is a hundred.
const SMALL = 20, LARGE = 200, AT_MOST = 20;
describe.skipIf(!!table || MAIN)('the cost of a path grows no faster than its readings', () => {
  it.each([false, true])('rule on: %s', { timeout: 120_000 }, async (ruleOn) => {
    const [small, large] = [await paths(SMALL, ruleOn), await paths(LARGE, ruleOn)];
    for (const [path, s] of small) {
      const l = large.get(path)!;
      expect.soft(l.statements, `${path}: statements ${s.statements} → ${l.statements}`).toBeLessThanOrEqual(AT_MOST * s.statements + 50);
      expect.soft(l.rows, `${path}: rows ${s.rows} → ${l.rows}`).toBeLessThanOrEqual(AT_MOST * s.rows + 50);
    }
  });

  // The rule's own statements, by what marks them: each goes by an index from what it is given. A pass
  // over a whole table, or a search by a column nearly every row shares, is what makes a path grow with
  // the space instead. The index of automatic acceptances is the one whole index they may read.
  it('the rule\'s queries go by an index, never over every claim, entity or file', { timeout: 120_000 }, async () => {
    seenSql.clear();
    capture = true;
    try { await paths(SMALL, true); await paths(SMALL, false); } finally { capture = false; }
    const RULE = /graph_agreement|given\(id\) AS|auto:agreed|auto:corroborates|json_each\(\?\) p|released|drive_folders m|merged_into = \?\) k|c.file_id = j.value/;
    // A scan of a table (not of what the query itself worked out, nor of the list it was given).
    const BAD = /^SCAN (?!.*VIRTUAL TABLE)(?!(n|x|v|k|g|given|named|touched|valued|CONSTANT ROW)\b)(?!\w+ USING (COVERING )?INDEX graph_claims_agreed$)|\((subject_type|status|state)=\?\)$/;
    const found: string[] = [];
    for (const [sql, db] of seenSql) {
      if (!RULE.test(sql) || !/^\s*(SELECT|WITH|UPDATE|DELETE)/i.test(sql)) continue;
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.split('?').length - 1).fill('x')) as { detail: string }[]).map((r) => r.detail.trim());
      for (const line of plan) if (BAD.test(line)) found.push(`${line}  ←  ${sql.replace(/\s+/g, ' ').slice(0, 140)}`);
    }
    expect(seenSql.size).toBeGreaterThan(50);
    expect(found).toEqual([]);
  });
});
