/**
 * What accepting a fact when documents agree promises, checked after every step of random sequences
 * of the real operations (`src/agreement.ts`). Every name, number and file here is invented.
 *
 * The promises, for phone and website facts:
 * (a) a fact's automatic readings meet the limit on their own (three dates or five documents, a
 *     copy counting once, live and current), or there are none;
 * (b) while off, no reading becomes automatic that was not so since the last put-back (which covers
 *     what an undo gives back and what the rule had handed to a person's acceptance);
 * (c) after "Make it a suggestion again" or a rejection, the fact is not automatic again until that
 *     is undone;
 * (d) after a put-back, nothing older returns as automatic while off: (b) with the put-back resetting it;
 * (e) a reading the rule handed to a person's acceptance is shown so only while one exists;
 * (f) do + undo with nothing in between gives the claims as they were;
 * (g) while on, a reading that took a person's acceptance as its own (`auto:corroborates`) is so only
 *     while a person's acceptance of that value exists (live, current readings of entities not removed);
 * (h) every step settled what it should have: the rule worked out from scratch over the whole space
 *     (every fact settled again, then rolled back) changes no claim.
 *
 * A step that takes an entity id sometimes names one merged away before (`aliasOf`), as a caller still holding it would.
 * A fixed seed runs in the normal suite. Longer, locally:
 *   AGREEMENT_FUZZ_SEEDS=1-40 AGREEMENT_FUZZ_STEPS=40 npx vitest run test/agreement-invariants.test.ts
 * A failure prints the shortest sequence it found, with the seed of each step.
 */
import { describe, expect, it } from 'vitest';
import { isSubstratError, StoreError } from '@substrat-run/contracts';
import { on, world, type Doc } from './agreement-world.js';

type World = Awaited<ReturnType<typeof world>>;
// What the operations refuse: a stale token, an entity merged or removed meanwhile, an input not allowed here.
const REFUSALS = new Set(['conflict', 'not_found', 'validation_failed']);
const NAMES = ['Bright Tiles Ltd', 'Calm Harbour Inn', 'Quiet Oak Studio', 'Amber Field Farm'];
const VALUES = ['+34 600 111 222', '+34 699 000 111'];
const DATES = ['2023-01-01', '2023-02-01', '2023-03-01', '2023-04-01', '2023-05-01', null];
// Reading is weighted up, and the first number and the rule on, so facts reach the limits often.
const OPS = ['read', 'read', 'read', 'read', 'read', 'read', 'read', 'read', 'read', 'read', 'read', 'read', 'on', 'copy', 'version', 'trash', 'restore', 'accept', 'reject', 'add', 'change', 'false',
  'source', 'confirm', 'notAutomatic', 'remove', 'merge', 'on', 'off', 'putBack', 'undo'] as const;
type Op = typeof OPS[number];
type Step = { op: Op; seed: number; undoAtOnce: boolean };

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sequence(seed: number, steps: number): Step[] {
  const r = rng(seed);
  // Starts on, so most runs reach automatic acceptances; a shrink may still drop it.
  return Array.from({ length: steps }, (_, i) => i === 0 ? { op: 'on' as Op, seed: 1, undoAtOnce: false } : ({ op: OPS[Math.floor(r() * OPS.length)]!, seed: Math.floor(r() * 2 ** 31), undoAtOnce: r() < 0.3 }));
}

type Claim = { id: string; file_id: string; version_id: string; subject_id: string; object_value: string; status: string;
  decided_by: string | null; valid_time: string | null; live: number; head: number; last: string | null };
type Undo = { kind: 'edit'; fileId: string; groupId: string; blocks?: string; about?: { subject: string; value: string } } | { kind: 'removal'; entityId: string; undoId: string };

/** One run; answers the first broken promise, or null. */
async function run(steps: Step[]): Promise<{ at: number; broken: string } | null> {
  const w: World = await world();
  const texts = new Map<string, string>();
  const docs: (Doc & { name: string; value: string; date: string | null })[] = [];
  const undos: Undo[] = [];
  // Facts a person took back: 'subject|value' → the undo group that takes it back, or '' for never.
  const blocked = new Map<string, string>();
  let ever = new Set<string>();
  let n = 0;

  const claims = () => w.db().prepare(
    `SELECT c.id, c.file_id, c.version_id, c.subject_id, c.object_value, c.status, c.decided_by, c.valid_time,
        f.state = 'live' AS live, f.current_version_id = c.version_id AS head,
        (SELECT l.action FROM graph_agreement_log l WHERE l.claim_id = c.id ORDER BY l.rowid DESC LIMIT 1) AS last
      FROM graph_claims c JOIN drive_files f ON f.id = c.file_id WHERE c.predicate = 'telephone' ORDER BY c.id`).all() as Claim[];
  const enabled = () => (w.db().prepare('SELECT enabled FROM graph_agreement_settings WHERE id = 1').get() as { enabled: number } | undefined)?.enabled === 1;
  const entities = () => (w.db().prepare("SELECT id FROM graph_entities WHERE merged_into IS NULL AND type = 'Organization' ORDER BY id").all() as { id: string }[]).map((e) => e.id);
  const canonical = (id: string) => {
    for (let i = 0; i < 10; i++) {
      const next = (w.db().prepare('SELECT merged_into FROM graph_entities WHERE id = ?').get(id) as { merged_into: string | null } | undefined)?.merged_into;
      if (!next) return id;
      id = next;
    }
    return id;
  };
  // Sometimes an id merged away into this one instead: a caller may still hold it (a second merge of duplicates in a row).
  const aliasOf = (id: string, r: () => number, chance = 0.4) => {
    if (r() >= chance) return id;
    const folded = (w.db().prepare('SELECT id FROM graph_entities WHERE merged_into IS NOT NULL ORDER BY id').all() as { id: string }[])
      .map((e) => e.id).filter((e) => canonical(e) === id);
    return folded.length ? folded[Math.floor(r() * folded.length)]! : id;
  };
  const token = async (c: Claim) => (await w.fileGraph(c.file_id)).find((g) => g.id === c.id)?.editToken;
  const snapshot = () => JSON.stringify(claims().map((c) => [c.id, c.status, c.decided_by, c.subject_id, c.object_value, c.valid_time]));

  const check = (wasOn: boolean): string | null => {
    const all = claims();
    const auto = all.filter((c) => c.status === 'accepted' && c.decided_by === 'auto:agreed');
    const facts = new Map<string, Claim[]>();
    for (const c of auto) facts.set(`${c.subject_id}|${c.object_value}`, [...(facts.get(`${c.subject_id}|${c.object_value}`) ?? []), c]);
    for (const [fact, rows] of facts) {
      if (rows.some((c) => !c.live || !c.head)) return `(a) ${fact}: an automatic reading is not live and current`;
      const copies = new Set(rows.map((c) => texts.get(c.version_id) ?? c.version_id));
      const files = new Set(rows.map((c) => c.file_id));
      if (copies.size !== files.size) return `(a) ${fact}: two copies of one text are both automatic`;
      const dates = new Set(rows.flatMap((c) => (c.valid_time ? [c.valid_time] : []))).size;
      if (!((files.size >= 3 && dates >= 3) || files.size >= 5)) return `(a) ${fact}: automatic on ${files.size} documents, ${dates} dates`;
    }
    if (!wasOn && !enabled()) for (const c of auto) if (!ever.has(c.id)) return `(b) ${c.id} became automatic while off`;
    for (const [fact] of blocked) {
      const [subject, value] = fact.split('|');
      if (auto.some((c) => canonical(c.subject_id) === canonical(subject!) && c.object_value === value)) return `(c) ${fact} is automatic again`;
    }
    for (const c of all.filter((c) => c.decided_by === 'auto:matched' && c.last === 'confirmed')) {
      if (!all.some((p) => p.status === 'accepted' && p.subject_id === c.subject_id && p.object_value === c.object_value && p.decided_by && !p.decided_by.startsWith('auto:')))
        return `(e) ${c.id} is shown as a person's, with no person's acceptance`;
    }
    // A removed entity's readings, and a trashed or earlier version's, are out of Memory until they are back, and that settles them.
    const removed = new Set((w.db().prepare('SELECT entity_id FROM graph_removals').all() as { entity_id: string }[]).map((r) => r.entity_id));
    if (enabled()) for (const c of all.filter((c) => c.status === 'accepted' && c.decided_by === 'auto:corroborates' && c.live && c.head && !removed.has(c.subject_id))) {
      if (!all.some((p) => p.status === 'accepted' && p.subject_id === c.subject_id && p.object_value === c.object_value && p.decided_by && !p.decided_by.startsWith('auto:')))
        return `(g) ${c.id} keeps a person's acceptance that is gone`;
    }
    for (const c of auto) ever.add(c.id);
    return null;
  };

  const act = async (step: Step): Promise<Undo | undefined> => {
    const r = rng(step.seed);
    const pick = <T>(xs: T[]): T | undefined => xs.length ? xs[Math.floor(r() * xs.length)] : undefined;
    const current = claims().filter((c) => c.live && c.head);
    // Some reading steps follow the state instead, so the rare chains get reached: an automatic
    // acceptance taken back, the taken-back reading edited, the entity behind it merged away.
    const waiting = current.filter((c) => c.status === 'suggested');
    const count = (subject: string, value: string) => current.filter((d) => canonical(d.subject_id) === subject && d.object_value === value).length;
    const shared = waiting.filter((c) => current.some((d) => d.object_value === c.object_value && canonical(d.subject_id) !== canonical(c.subject_id)
      && count(canonical(d.subject_id), c.object_value) > count(canonical(c.subject_id), c.object_value))
    // And it keeps another reading, so it stays in Memory to be merged.
    && current.some((d) => canonical(d.subject_id) === canonical(c.subject_id) && d.object_value !== c.object_value && d.status !== 'rejected'));
    // A subject with a value a person took back, and another with that value accepted automatically: merging
    // the first into the second brings the person's decision to it.
    const meets = [...blocked.keys()].flatMap((f) => {
      const [subject, value] = f.split('|'), from = canonical(subject!);
      return entities().includes(from) ? current.filter((c) => c.decided_by === 'auto:agreed' && c.object_value === value && canonical(c.subject_id) !== from)
        .map((c) => [from, canonical(c.subject_id)] as const) : [];
    });
    let op: Op = step.op, minority = false, pair = false, aim = false;
    // While an add that withdrew another subject's automatic acceptance waits to be undone: change that
    // subject's evidence, then undo, so the undo gives back readings whose evidence moved meanwhile.
    let evidence: 'trash' | 'reject' | null = null;
    const last = undos[undos.length - 1];
    const about = last?.kind === 'edit' ? last.about : undefined;
    if (op === 'read' && about && r() < 0.6) {
      const y = r();
      if (y < 0.3) evidence = 'trash'; else if (y < 0.6) evidence = 'reject'; else op = 'undo';
    }
    if (evidence) {
      const theirs = current.filter((c) => canonical(c.subject_id) === canonical(about!.subject) && c.object_value === about!.value);
      if (evidence === 'trash') {
        const c = pick(theirs);
        if (c) await w.human.invoke('drive/trash-file', { fileId: c.file_id });
        return;
      }
      // A new document for that subject, read now and rejected by a person.
      const from = docs.find((d) => theirs.some((c) => c.file_id === d.id));
      if (!from) return;
      const value = about!.value, text = `Letter ${++n} from ${from.name}. Phone: ${value}. Thank you.`;
      const d = await w.doc({ name: from.name, value, date: DATES[n % 5]!, confidence: 0.95 }, { text });
      texts.set(d.versionId, text);
      docs.push({ ...d, name: from.name, value, date: DATES[n % 5]! });
      const c = claims().find((g) => g.file_id === d.id && g.status === 'suggested');
      if (c) {
        await w.human.invoke('drive/decide-graph-claims', { fileId: d.id, claimIds: [c.id], decision: 'reject' });
        blocked.set(`${c.subject_id}|${c.object_value}`, '');
      }
      return;
    }
    if (op === 'read') {
      const x = r();
      // Taken back only once four readings carry it, so one edited away still leaves enough to matter.
      const agreed = current.filter((c) => c.decided_by === 'auto:agreed');
      if (x > 0.7 && meets.length) { op = 'merge'; pair = true; } else
      if (x > 0.6 && !about && agreed.length) { op = 'add'; aim = true; } else
      if (x < 0.15 && agreed.some((c) => agreed.filter((d) => d.subject_id === c.subject_id && d.object_value === c.object_value).length >= 4)) op = 'notAutomatic';
      else if (x < 0.3 && current.some((c) => c.decided_by?.startsWith('reopened:'))) op = r() < 0.5 ? 'source' : 'change';
      else if (x < 0.4 && blocked.size && agreed.length) op = 'merge';
      // And a number read for a subject that another is read with more often, rejected there.
      else if (x < 0.8 && shared.length) { op = 'reject'; minority = true; }
    }
    switch (op) {
      case 'read': case 'copy': {
        const from = op === 'copy' ? pick(docs) : undefined;
        if (op === 'copy' && !from) return;
        const x = r(), name = from?.name ?? NAMES[x < 0.6 ? 0 : x < 0.73 ? 1 : x < 0.86 ? 2 : 3]!, value = from?.value ?? (name === NAMES[0] ? (r() < 0.95 ? VALUES[0]! : VALUES[1]!) : (r() < 0.9 ? VALUES[1]! : VALUES[0]!));
        const date = from ? from.date : r() < 0.15 ? null : DATES[n % 5]!;
        const text = from ? texts.get(from.versionId)! : `Letter ${++n} from ${name}. Phone: ${value}. Thank you.`;
        const d = await w.doc({ name, value, date, confidence: r() < 0.1 ? 0.5 : 0.95 }, { text });
        texts.set(d.versionId, text);
        docs.push({ ...d, name, value, date });
        return;
      }
      case 'version': {
        const d = pick(docs);
        if (!d) return;
        const value = pick(VALUES)!, text = `Letter ${++n}, revised, from ${d.name}. Phone: ${value}.`;
        const versionId = await w.version(d.id, 'letter.txt', text);
        texts.set(versionId, text);
        await w.record({ id: d.id, versionId }, { name: d.name, value }, pick(DATES)!);
        Object.assign(d, { versionId, value });
        return;
      }
      case 'trash': case 'restore': {
        const d = pick(docs);
        if (d) await w.human.invoke(op === 'trash' ? 'drive/trash-file' : 'drive/restore-file', { fileId: d.id });
        return;
      }
      case 'accept': case 'reject': {
        // A rejection half the time of a number another subject is read with more often: it is that one's.
        const c = op === 'reject' && shared.length && (minority || r() < 0.5) ? pick(shared) : pick(waiting);
        if (!c) return;
        await w.human.invoke('drive/decide-graph-claims', { fileId: c.file_id, claimIds: [c.id], decision: op });
        if (op === 'reject') blocked.set(`${c.subject_id}|${c.object_value}`, '');
        return;
      }
      case 'add': {
        // Half the time an automatically accepted number, to another subject, in a document that does not name the first.
        const agreed = pick(current.filter((c) => c.decided_by === 'auto:agreed'));
        const other = agreed && pick(entities().filter((e) => e !== canonical(agreed.subject_id)));
        const aimed = agreed && other && (aim || r() < 0.5);
        const d = pick(docs.filter((d) => current.some((c) => c.file_id === d.id)
          && (!aimed || !current.some((c) => c.file_id === d.id && canonical(c.subject_id) === canonical(agreed.subject_id)))));
        const subject = aimed ? other : pick(entities());
        if (!d || !subject) return;
        const value = aimed ? agreed.object_value : pick(VALUES)!;
        const out = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: d.id, edit: { action: 'add', versionId: d.versionId,
          fact: { subject: { kind: 'existing', id: aliasOf(subject, r) }, predicate: 'telephone', object: { kind: 'value', value }, validTime: pick(DATES)! } } });
        return { kind: 'edit', fileId: d.id, groupId: out.undoId, ...(aimed ? { about: { subject: agreed.subject_id, value } } : {}) };
      }
      case 'change': case 'false': case 'source': {
        // Half the time a reading a person took back, when there is one: its mark must outlive the edit.
        const open = current.filter((c) => c.status === 'accepted' || c.status === 'suggested');
        const marked = open.filter((c) => c.decided_by?.startsWith('reopened:'));
        const c = marked.length && r() < 0.5 ? pick(marked) : pick(open);
        const expected = c && await token(c);
        if (!c || !expected) return;
        const edit = op === 'change'
          ? { action: 'change', versionId: c.version_id, claimId: c.id, expected, fact: { subject: { kind: 'existing', id: c.subject_id }, predicate: 'telephone',
            object: { kind: 'value', value: r() < 0.5 ? c.object_value : pick(VALUES)! }, validTime: pick(DATES)! } }
          : { action: op, claimId: c.id, expected };
        const out = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: c.file_id, edit });
        const fact = `${c.subject_id}|${c.object_value}`;
        if (op === 'false') blocked.set(fact, out.undoId);
        return { kind: 'edit', fileId: c.file_id, groupId: out.undoId, ...(op === 'false' ? { blocks: fact } : {}) };
      }
      case 'confirm': case 'notAutomatic': {
        const c = pick(current.filter((c) => c.decided_by === 'auto:agreed'));
        const expected = c && await token(c);
        if (!c || !expected) return;
        await w.human.invoke('drive/correct-graph-fact', { fileId: c.file_id, edit: { action: op === 'confirm' ? 'confirmAutomatic' : 'notAutomatic', claimId: c.id, expected } });
        if (op === 'notAutomatic') blocked.set(`${c.subject_id}|${c.object_value}`, '');
        return;
      }
      case 'remove': {
        const id = pick(entities());
        if (!id) return;
        const view = await w.human.invoke<{ removalToken: string }>('drive/graph-entity', { entityId: id, profile: true });
        const named = aliasOf(id, r);
        const out = await w.human.invoke<{ undoId: string }>('drive/remove-graph-entity', { entityId: named, expected: view.removalToken });
        return { kind: 'removal', entityId: named, undoId: out.undoId };
      }
      case 'merge': {
        const ids = entities();
        if (ids.length < 2) return;
        // Half the time the entity behind a fact a person took back goes into another: the mark must follow.
        const held = [...blocked.keys()].map((f) => canonical(f.split('|')[0]!)).filter((id) => ids.includes(id));
        const x = pair ? 0 : r(), away0 = held.length && x < 0.75 ? pick(held)! : pick(ids)!;
        // Otherwise now and then into the subject read most, so ids get folded into the one that reaches the limits.
        const most = ids.filter((i) => i !== away0).sort((a, b) => current.filter((c) => canonical(c.subject_id) === b).length - current.filter((c) => canonical(c.subject_id) === a).length)[0];
        const [away, kept] = meets.length && x < 0.5 ? pick(meets)! : [away0, most && r() < 0.5 ? most : pick(ids.filter((i) => i !== away0))!] as const;
        // Either side may be named by an id merged away before, with or without asking for the exact ids.
        const entityId = aliasOf(kept, r, meets.length && x < 0.5 ? 0.8 : 0.4), mergeIds = [aliasOf(away, r)];
        await w.human.invoke('drive/merge-graph-entities', { entityId, mergeIds, ...(r() < 0.5 ? { strictIds: true } : {}) });
        return;
      }
      case 'on': await on(w); return;
      case 'off': await w.human.invoke('drive/set-agreement', { enabled: false }); return;
      case 'putBack': {
        for (let i = 0, more = true; more && i < 50; i++)
          more = (await w.human.invoke<{ more: boolean }>('drive/set-agreement', { enabled: false, revert: true, ...(i ? { continue: true } : {}) })).more;
        ever = new Set();
        return;
      }
      case 'undo': {
        const u = undos.pop();
        if (u) await undo(u);
        return;
      }
    }
  };
  const undo = async (u: Undo) => {
    if (u.kind === 'removal') await w.human.invoke('drive/remove-graph-entity', { entityId: u.entityId, expected: u.undoId, undo: true });
    else await w.human.invoke('drive/correct-graph-fact', { fileId: u.fileId, edit: { action: 'undo', groupId: u.groupId } });
    if (u.kind === 'edit' && u.blocks && blocked.get(u.blocks) === u.groupId) blocked.delete(u.blocks);
  };

  for (const [at, step] of steps.entries()) {
    const wasOn = enabled(), before = snapshot();
    let made: Undo | undefined;
    try { made = await act(step); } catch (e) {
      // Refused, as an operation refuses what it may not do: nothing changed. Anything else is a failure
      // (a broken operation must not quietly remove the work). AGREEMENT_FUZZ_DEBUG=1 shows which.
      if (!isSubstratError(e) || e instanceof StoreError || !REFUSALS.has(e.code)) throw e;
      if (process.env.AGREEMENT_FUZZ_DEBUG) console.log(`refused ${e.code} ${step.op}: ${e.message.slice(0, 120)}`);
    }
    if (process.env.AGREEMENT_FUZZ_DEBUG) console.log(`${at} ${step.op} on=${enabled()} auto=${claims().filter((c) => c.decided_by === 'auto:agreed').length} claims=${claims().length} entities=${entities().length} ${claims().map((c) => c.status[0] + (c.decided_by ?? "-").slice(0, 6) + (c.live ? "" : "!T") + (c.head ? "" : "!V")).join(",")}`);
    const broken = check(wasOn);
    if (broken) return { at, broken };
    const stale = await w.stale();
    if (stale.length) return { at, broken: `(h) worked out from scratch, ${stale.length} claim(s) would change: ${stale.slice(0, 3).join('; ')}` };
    if (!made) continue;
    if (!step.undoAtOnce) { undos.push(made); continue; }
    const wasOnAgain = enabled();
    try { await undo(made); } catch (e) { return { at, broken: `(f) the undo was refused: ${(e as Error).message}` }; }
    const after = snapshot();
    if (after !== before) return { at, broken: `(f) do + undo changed the claims:\n  before ${before}\n  after  ${after}` };
    const again = check(wasOnAgain);
    if (again) return { at, broken: again };
    const staleAgain = await w.stale();
    if (staleAgain.length) return { at, broken: `(h) after the undo, worked out from scratch, ${staleAgain.length} claim(s) would change: ${staleAgain.slice(0, 3).join('; ')}` };
  }
  return null;
}

/** Drops steps while it still breaks a promise of the same letter. */
async function shrink(steps: Step[], first: { at: number; broken: string }) {
  let best = steps.slice(0, first.at + 1), found = first;
  const letter = first.broken.slice(0, 3);
  for (let i = best.length - 2; i >= 0; i--) {
    const fewer = [...best.slice(0, i), ...best.slice(i + 1)];
    const r = await run(fewer);
    if (r && r.broken.startsWith(letter)) { best = fewer.slice(0, r.at + 1); found = r; i = Math.min(i, best.length - 1); }
  }
  return { steps: best, broken: found.broken };
}

function seeds(): number[] {
  const s = process.env.AGREEMENT_FUZZ_SEEDS;
  // 84: a merge named by an id folded into the kept entity earlier, which once settled nothing there.
  // 75 and 215: an add undone after a document its withdrawal counted was trashed, or the number rejected in a new one.
  if (!s) return [1, 2, 3, 4, 84, 75, 215];
  return s.split(',').flatMap((part) => {
    const [a, b] = part.split('-').map(Number);
    return b ? Array.from({ length: b - a! + 1 }, (_, i) => a! + i) : [a!];
  });
}
const STEPS = Number(process.env.AGREEMENT_FUZZ_STEPS ?? 40);

describe('the promises hold after every step of random sequences', () => {
  it.each(seeds())('seed %i', async (seed) => {
    // AGREEMENT_FUZZ_REPLAY='on:1,read:318113669,change:412682946:u' replays a printed sequence.
    const replay = process.env.AGREEMENT_FUZZ_REPLAY?.split(',').map((s) => { const [op, n, u] = s.split(':'); return { op: op as Op, seed: Number(n), undoAtOnce: u === 'u' }; });
    const steps = replay ?? sequence(seed, STEPS);
    const failed = await run(steps);
    if (!failed) return;
    const small = await shrink(steps, failed);
    expect.fail(`seed ${seed}: ${small.broken}\nshortest sequence:\n${small.steps.map((s) => `  ${s.op} (seed ${s.seed}${s.undoAtOnce ? ', undone at once' : ''})`).join('\n')}`);
  }, 600_000);
});
