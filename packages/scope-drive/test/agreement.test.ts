/**
 * Accepting a Memory fact when documents agree (`src/agreement.ts`). Every name, number and file
 * here is invented.
 */
import { describe, expect, it } from 'vitest';
import { principalId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { DRIVE_PERM, ROOT_FOLDER_ID } from '../src/index.js';
import { AGREED_STATUS, PREDICATES, type AgreementPreview, type MemorySearchResult } from '../spec/model.js';
import { on, PHONE, STORED, world, type Doc, type Said } from './agreement-world.js';

describe('the vocabulary', () => {
  it('marks only phone and website, never a match key, a sensitive or a one-value predicate', () => {
    expect(PREDICATES.filter((p) => p.autoAccept).map((p) => p.id).sort()).toEqual(['telephone', 'url']);
    for (const p of PREDICATES.filter((p) => p.autoAccept)) {
      expect(p.matchKey).toBeUndefined();
      expect(p.sensitive).toBeUndefined();
      expect(p.cardinality).toBe('multi');
    }
  });
});

describe('the rule', () => {
  it('is off by default: three agreeing documents stay suggestions until it is turned on', async () => {
    const w = await world();
    for (let i = 0; i < 3; i++) await w.doc();
    expect(w.statuses()).toEqual(['suggested', 'suggested', 'suggested']);
    expect(w.db().prepare('SELECT COUNT(*) AS n FROM graph_agreement_settings').get()).toEqual({ n: 0 });
    expect((await w.preview()).wouldAccept).toMatchObject({ total: 1, dated: 1, many: 0 });
    expect(await on(w)).toBe(1);
    expect(w.claims().map((c) => [c.status, c.decided_by])).toEqual(Array(3).fill(['accepted', 'auto:agreed']));
  });

  it('once on, accepts at the third dated document as it is read', async () => {
    const w = await world();
    await on(w);
    await w.doc(); await w.doc();
    expect(w.statuses()).toEqual(['suggested', 'suggested']);
    await w.doc();
    expect(w.statuses()).toEqual(['accepted', 'accepted', 'accepted']);
  });

  it('needs three different dates, or five documents', async () => {
    const w = await world();
    await on(w);
    for (let i = 0; i < 3; i++) await w.doc({ date: i < 2 ? '2024-01-01' : '2024-02-01' });
    expect(w.statuses()).toEqual(Array(3).fill('suggested'));
    await w.doc({ date: null });
    expect(w.statuses()).toEqual(Array(4).fill('suggested'));
    await w.doc({ date: null });
    expect(w.statuses()).toEqual(Array(5).fill('accepted'));
  });

  it('counts a document without a date only toward five, and marks the fact as possibly old', async () => {
    const w = await world();
    await on(w);
    const docs: { id: string }[] = [];
    for (let i = 0; i < 4; i++) docs.push(await w.doc({ date: i === 0 ? '2022-05-05' : null }));
    expect(w.statuses()).toEqual(Array(4).fill('suggested'));
    docs.push(await w.doc({ date: null }));
    const shown = (await w.fileGraph(docs[0]!.id)).find((c) => c.predicate === 'telephone')!;
    expect(shown.agreement).toEqual({ documents: 5, dated: false, newestDate: '2022-05-05' });
    const found = await w.human.invoke<MemorySearchResult>('drive/find-in-memory', { query: 'Bright Tiles' });
    expect(found.matches[0]!.accepted[0]!.status).toBe(AGREED_STATUS.undated);
  });

  it('two documents only are not enough', async () => {
    const w = await world();
    await on(w);
    await w.doc(); await w.doc();
    expect(w.statuses()).toEqual(['suggested', 'suggested']);
    expect((await w.preview()).nearMisses.byReason).toEqual([{ reason: 'fewDocuments', count: 1 }]);
  });

  it('counts versions of one file once, and copies with the same text once', async () => {
    const w = await world();
    await on(w);
    const first = await w.doc({ date: '2023-01-01' });
    for (const [i, date] of ['2023-02-01', '2023-03-01'].entries()) {
      const versionId = await w.version(first.id, 'letter-1.txt', `Version ${i} of the letter. Phone: ${PHONE}.`);
      await w.record({ id: first.id, versionId }, {}, date);
    }
    expect(new Set(w.claims().map((c) => c.file_id)).size).toBe(1);
    expect(w.statuses()).not.toContain('accepted');
    const copy = 'The same letter, kept twice. Phone: ' + PHONE + '.';
    await w.doc({ date: '2023-04-01' }, { text: copy });
    await w.doc({ date: '2023-05-01' }, { text: copy });
    expect(w.statuses()).not.toContain('accepted');
  });

  it.each([['on', false], ['turned off, keeping what it accepted', true]])('a new copy of a document that counts never takes its acceptance away (%s)', async (_, off) => {
    const w = await world();
    await on(w);
    await w.doc({ date: '2023-01-01' }); await w.doc({ date: '2023-02-01' }); await w.doc({ date: '2023-03-01' });
    if (off) await w.human.invoke('drive/set-agreement', { enabled: false });
    await w.doc({ date: '2023-01-01' }, { text: `Letter number 1 from Bright Tiles Ltd. Phone: ${PHONE}. Thank you.` });
    expect(w.claims().map((c) => [c.status, c.decided_by])).toEqual([...Array(3).fill(['accepted', 'auto:agreed']), ['suggested', null]]);
  });

  it('turned off, waiting readings never keep it accepted on fewer than the limits: losing one of three puts all back', async () => {
    const w = await world();
    await on(w);
    const first = await w.doc({ date: '2023-01-01' }); await w.doc({ date: '2023-02-01' }); await w.doc({ date: '2023-03-01' });
    await w.human.invoke('drive/set-agreement', { enabled: false });
    await w.doc({ date: '2023-04-01' });
    expect(w.statuses()).toEqual([...Array(3).fill('accepted'), 'suggested']);
    await w.human.invoke('drive/trash-file', { fileId: first.id });
    expect(w.claims().map((c) => c.decided_by)).not.toContain('auto:agreed');
  });

  it('turned on, a document in the trash that once gave it does not keep it from being accepted', async () => {
    const w = await world();
    const trashed = await w.doc();
    await w.doc(); await w.doc(); await w.doc();
    await w.human.invoke('drive/trash-file', { fileId: trashed.id });
    expect((await w.preview()).wouldAccept.total).toBe(1);
    await on(w);
    expect(w.claims().slice(1).map((c) => c.decided_by)).toEqual(Array(3).fill('auto:agreed'));
  });

  it('a copy that stood in for a removed reading, the removal undone: the original counts again, the copy waits', async () => {
    const w = await world();
    await on(w);
    const first = await w.doc({ date: '2023-01-01' }); await w.doc({ date: '2023-02-01' }); await w.doc({ date: '2023-03-01' });
    await w.doc({ date: '2023-01-01' }, { text: `Letter number 1 from Bright Tiles Ltd. Phone: ${PHONE}. Thank you.` });
    const before = w.claims().map((c) => [c.status, c.decided_by]);
    const claim = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    const removed = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'source', claimId: claim.id, expected: claim.editToken } });
    expect(w.claims()[3]!.decided_by).toBe('auto:agreed');
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'undo', groupId: removed.undoId } });
    expect(w.claims().map((c) => [c.status, c.decided_by])).toEqual(before);
  });

  it('needs 0.90 confidence and a quote that is in the text, in each document that counts', async () => {
    const w = await world();
    await on(w);
    await w.doc(); await w.doc();
    await w.doc({ confidence: 0.89 });
    await w.doc({ quote: 'Phone: +34 600 999 999' });
    expect(w.statuses()).toEqual(Array(4).fill('suggested'));
    expect((await w.preview()).nearMisses.byReason.map((r) => r.reason)).toEqual(['fewDocuments', 'lowConfidence', 'quoteNotFound']);
    await w.doc({ confidence: 0.9 });
    expect(w.statuses()).toEqual(['accepted', 'accepted', 'suggested', 'suggested', 'accepted']);
  });

  it('never accepts what a person rejected', async () => {
    const w = await world();
    for (let i = 0; i < 3; i++) await w.doc();
    const fourth = await w.doc();
    const claim = (await w.fileGraph(fourth.id)).find((c) => c.predicate === 'telephone')!;
    await w.human.invoke('drive/decide-graph-claims', { fileId: fourth.id, claimIds: [claim.id], decision: 'reject' });
    expect((await w.preview()).wouldAccept.total).toBe(0);
    await on(w);
    expect(w.statuses()).toEqual(['suggested', 'suggested', 'suggested', 'rejected']);
  });

  it('never accepts a value held by or suggested for another subject', async () => {
    const w = await world();
    await on(w);
    await w.doc({ name: 'Calm Harbour Inn' });
    for (let i = 0; i < 3; i++) await w.doc();
    expect(w.statuses()).not.toContain('accepted');
    expect((await w.preview()).nearMisses.byReason).toEqual([{ reason: 'otherSubject', count: 1 }]);
  });

  it('never accepts a phone or website another contact card gives, however it is written there', async () => {
    const w = await world();
    await on(w);
    await w.human.invoke('drive/create-contact', { kind: 'org', organization: 'Calm Harbour Hotel',
      phones: [{ number: '+34 600 111 222' }], urls: [{ uri: 'https://QuietOak.example/' }] });
    for (let i = 0; i < 3; i++) await w.doc();
    for (let i = 0; i < 3; i++) await w.doc({ name: 'Quiet Oak Studio', predicate: 'url', value: 'https://quietoak.example', quote: 'quietoak.example' });
    expect([...w.statuses(), ...w.statuses('url')]).not.toContain('accepted');
    expect((await w.preview()).nearMisses.byReason).toEqual([{ reason: 'otherSubject', count: 2 }]);
  });

  it('another contact card giving the phone, then deleted: accepted again', async () => {
    const w = await world();
    await on(w);
    for (let i = 0; i < 3; i++) await w.doc();
    const card = await w.human.invoke<{ id: string }>('drive/create-contact', { kind: 'org', organization: 'Calm Harbour Hotel', phones: [{ number: '+34 600 111 222' }] });
    expect(w.statuses()).not.toContain('accepted');
    await w.human.invoke('drive/delete-contact', { contactId: card.id });
    expect(w.statuses()).toEqual(Array(3).fill('accepted'));
  });

  it('a contact card that gave the phone from the start, changed to another number: accepted', async () => {
    const w = await world();
    await on(w);
    const card = await w.human.invoke<{ id: string; revision: number }>('drive/create-contact', { kind: 'org', organization: 'Calm Harbour Hotel', phones: [{ number: '+34 600 111 222' }] });
    for (let i = 0; i < 3; i++) await w.doc();
    expect(w.statuses()).not.toContain('accepted');
    await w.human.invoke('drive/update-contact', { contactId: card.id, revision: card.revision, phones: [{ number: '+34 699 000 111' }] });
    expect(w.statuses()).toEqual(Array(3).fill('accepted'));
  });

  it('a contact made of an entity under another name: the namesake its old name blocked is accepted', async () => {
    const w = await world();
    await on(w);
    for (let i = 0; i < 3; i++) await w.doc({ name: 'Calm Harbour Inn', value: '+34 699 000 111' });
    const other = await w.doc({ name: 'Quiet Oak Studio', value: '+46 70 123 45 67' });
    const id = (await w.fileGraph(other.id)).find((c) => c.predicate === 'telephone')!.subject;
    const entityId = id.kind === 'entity' ? id.entity.id : '';
    // Under the same name as the inn, it makes whom the inn's phone is about unclear.
    const card = await w.human.invoke<{ id: string }>('drive/create-contact', { kind: 'org', organization: 'Calm Harbour Inn', entityId });
    await w.human.invoke('drive/delete-contact', { contactId: card.id });
    expect(w.statuses().filter((s) => s === 'accepted')).toEqual([]);
    // Made a contact again under its own name, by id: the inn is clear again.
    await w.human.invoke('drive/create-contact', { kind: 'org', organization: 'Quiet Oak Studio', entityId });
    expect(w.claims().filter((c) => c.name === 'Calm Harbour Inn').map((c) => c.status)).toEqual(Array(3).fill('accepted'));
  });

  it('a merge through an id folded away earlier settles the entity it stands for: a rejection brought in withdraws', async () => {
    const w = await world();
    await on(w);
    const inn = await w.doc({ name: 'Calm Harbour Inn' });
    const rejected = (await w.fileGraph(inn.id)).find((c) => c.predicate === 'telephone')!;
    await w.human.invoke('drive/decide-graph-claims', { fileId: inn.id, claimIds: [rejected.id], decision: 'reject' });
    await w.doc({ name: 'Calm Harbour Inn', value: '+34 611 222 333' }); // keeps the inn in Memory
    for (let i = 0; i < 3; i++) await w.doc();
    await w.doc({ name: 'Quiet Oak Studio', value: '+46 70 123 45 67' });
    const id = (name: string) => (w.db().prepare('SELECT id FROM graph_entities WHERE name = ?').get(name) as { id: string }).id;
    const kept = id('Bright Tiles Ltd'), folded = id('Quiet Oak Studio');
    await w.human.invoke('drive/merge-graph-entities', { entityId: kept, mergeIds: [folded] });
    expect(w.claims().filter((c) => c.decided_by === 'auto:agreed')).toHaveLength(3);
    // The kept entity named by the id folded into it: the inn's rejection of the phone comes with the merge.
    await w.human.invoke('drive/merge-graph-entities', { entityId: folded, mergeIds: [id('Calm Harbour Inn')] });
    expect(w.claims().map((c) => c.decided_by)).not.toContain('auto:agreed');
  });

  it('a merge through an id folded away earlier brings an open identity check on the other: it withdraws', async () => {
    const w = await world();
    await on(w);
    const inn = await w.doc({ name: 'Calm Harbour Inn', value: '+34 611 222 333' });
    const innId = (w.db().prepare("SELECT id FROM graph_entities WHERE name = 'Calm Harbour Inn'").get() as { id: string }).id;
    // An identity question on the inn, as an extraction leaves when a tax id and a name disagree.
    w.db().prepare(`INSERT INTO graph_claims (id, subject_type, subject_id, predicate, object_kind, object_value, file_id, version_id,
      extracted_by, ingest_time, status, decided_by, decided_at) VALUES (?, 'entity', ?, 'vatID', 'vatID', 'ESB00000000', ?, ?, 'test-model', 'now', 'suggested', 'check:name', 'now')`)
      .run(ulid(), innId, inn.id, inn.versionId);
    for (let i = 0; i < 3; i++) await w.doc();
    await w.doc({ name: 'Quiet Oak Studio', value: '+46 70 123 45 67' });
    const id = (name: string) => (w.db().prepare('SELECT id FROM graph_entities WHERE name = ?').get(name) as { id: string }).id;
    const folded = id('Quiet Oak Studio');
    await w.human.invoke('drive/merge-graph-entities', { entityId: id('Bright Tiles Ltd'), mergeIds: [folded] });
    expect(w.claims().filter((c) => c.decided_by === 'auto:agreed')).toHaveLength(3);
    await w.human.invoke('drive/merge-graph-entities', { entityId: folded, mergeIds: [innId] });
    expect(w.claims().map((c) => c.decided_by)).not.toContain('auto:agreed');
  });

  it('what the pass after a decision accepted goes back with its undo: a reading waiting before is waiting again', async () => {
    const w = await world();
    await on(w);
    const first = await w.doc({ date: '2023-01-01' });
    await w.doc({ date: '2023-02-01' });
    const claim = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    const subject = claim.subject.kind === 'entity' ? claim.subject.entity.id : '';
    // A person adds the number to another document: the two readings already there stay waiting.
    const noted = await w.doc({ date: '2023-06-01', value: '+34 699 000 111' });
    await w.human.invoke('drive/correct-graph-fact', { fileId: noted.id, edit: { action: 'add', versionId: noted.versionId,
      fact: { subject: { kind: 'existing', id: subject }, predicate: 'telephone', object: { kind: 'value', value: PHONE }, validTime: '2023-05-01' } } });
    // Read while the person's acceptance stands: these take it as theirs.
    await w.doc({ date: '2023-03-01' }); await w.doc({ date: '2023-04-01' });
    const before = w.claims().map((c) => [c.id, c.status, c.decided_by]);
    expect(before.filter((c) => c[1] === 'suggested')).toHaveLength(3); // the two, and the other number in the noting document
    const mine = (await w.fileGraph(noted.id)).find((c) => c.predicate === 'telephone' && c.status === 'accepted')!;
    const removed = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: noted.id, edit: { action: 'source', claimId: mine.id, expected: mine.editToken } });
    expect(w.claims().filter((c) => c.decided_by === 'auto:agreed')).toHaveLength(4);
    await w.human.invoke('drive/correct-graph-fact', { fileId: noted.id, edit: { action: 'undo', groupId: removed.undoId } });
    expect(w.claims().map((c) => [c.id, c.status, c.decided_by])).toEqual(before);
  });

  it('a document read again without the reading that blocked another subject: that fact is accepted at once', async () => {
    const w = await world();
    await on(w);
    for (let i = 0; i < 3; i++) await w.doc();
    const inn = await w.doc({ name: 'Calm Harbour Inn' });
    expect(w.claims().map((c) => c.decided_by)).not.toContain('auto:agreed');
    // The same version read again: this time it gives the inn another number.
    await w.record(inn, { name: 'Calm Harbour Inn', value: '+34 611 222 333' }, '2023-06-01');
    expect(w.claims().filter((c) => c.decided_by === 'auto:agreed')).toHaveLength(3);
  });

  for (const meanwhile of ['trashed', 'rejected'] as const) {
    it(`an add undone after ${meanwhile === 'trashed' ? 'a document it withdrew from was trashed' : 'the number was rejected in a new document'}: what the undo gives back is checked again`, async () => {
      const w = await world();
      await on(w);
      const a = await w.doc({ date: '2023-01-01' }); await w.doc({ date: '2023-02-01' }); await w.doc({ date: '2023-03-01' });
      expect(w.claims().filter((c) => c.decided_by === 'auto:agreed')).toHaveLength(3);
      // A person adds the number to another subject, in a document that does not name the first.
      const f = await w.doc({ name: 'Calm Harbour Inn', value: '+34 611 222 333' });
      const inn = (await w.fileGraph(f.id)).find((c) => c.predicate === 'telephone')!;
      const s = inn.subject.kind === 'entity' ? inn.subject.entity.id : '';
      const added = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: f.id, edit: { action: 'add', versionId: f.versionId,
        fact: { subject: { kind: 'existing', id: s }, predicate: 'telephone', object: { kind: 'value', value: PHONE }, validTime: '2023-04-01' } } });
      expect(w.claims().map((c) => c.decided_by)).not.toContain('auto:agreed');
      if (meanwhile === 'trashed') await w.human.invoke('drive/trash-file', { fileId: a.id });
      else {
        // In a document read after the add: rejected in A itself, A's withdrawal is not given back and
        // its log row still names the first subject, so the undo reaches it either way.
        const e = await w.doc({ date: '2023-05-01' });
        const mine = (await w.fileGraph(e.id)).find((c) => c.predicate === 'telephone')!;
        await w.human.invoke('drive/decide-graph-claims', { fileId: e.id, claimIds: [mine.id], decision: 'reject' });
      }
      await w.human.invoke('drive/correct-graph-fact', { fileId: f.id, edit: { action: 'undo', groupId: added.undoId } });
      expect(w.claims().map((c) => c.decided_by)).not.toContain('auto:agreed');
      expect(await w.stale()).toEqual([]);
    });
  }

  it('the check from scratch finds a fact left unsettled, and changes nothing itself', async () => {
    const w = await world();
    await on(w);
    for (let i = 0; i < 3; i++) await w.doc();
    expect(await w.stale()).toEqual([]);
    w.db().prepare("UPDATE graph_claims SET status = 'suggested', decided_by = NULL WHERE decided_by = 'auto:agreed'").run();
    const before = w.claims();
    expect(await w.stale()).toHaveLength(3);
    expect(w.claims()).toEqual(before);
  });

  it('a removal undone after a document it withdrew from was trashed: what the undo gives back is checked again', async () => {
    const w = await world();
    await on(w);
    const a = await w.doc({ date: '2023-01-01' }); await w.doc({ date: '2023-02-01' }); await w.doc({ date: '2023-03-01' });
    const id = (w.db().prepare("SELECT id FROM graph_entities WHERE name = 'Bright Tiles Ltd'").get() as { id: string }).id;
    const view = await w.human.invoke<{ removalToken: string }>('drive/graph-entity', { entityId: id, profile: true });
    const removed = await w.human.invoke<{ undoId: string }>('drive/remove-graph-entity', { entityId: id, expected: view.removalToken });
    expect(w.claims().map((c) => c.decided_by)).not.toContain('auto:agreed');
    await w.human.invoke('drive/trash-file', { fileId: a.id });
    await w.human.invoke('drive/remove-graph-entity', { entityId: id, expected: removed.undoId, undo: true });
    expect(w.claims().map((c) => c.decided_by)).not.toContain('auto:agreed');
  });

  it('a folder moved out of a restricted one: what its documents give counts, and is accepted', async () => {
    const w = await world();
    await on(w);
    w.db().prepare('UPDATE drive_folders SET restricted = 1 WHERE id = ?').run(w.vault.id);
    const inner = await w.human.invoke<{ id: string }>('drive/create-folder', { parentId: w.vault.id, name: 'Letters' });
    for (let i = 0; i < 3; i++) await w.doc({}, { folderId: inner.id });
    expect(w.statuses()).not.toContain('accepted');
    await w.human.invoke('drive/move-folder', { folderId: inner.id, parentId: ROOT_FOLDER_ID });
    expect(w.statuses()).toEqual(Array(3).fill('accepted'));
  });

  it('never accepts while whom it is about is open', async () => {
    const w = await world();
    await on(w);
    const first = await w.doc(); await w.doc();
    const subject = (w.db().prepare("SELECT subject_id FROM graph_claims WHERE predicate = 'telephone' LIMIT 1").get() as { subject_id: string }).subject_id;
    // An identity question on the subject, as an extraction leaves when a tax id and a name disagree.
    w.db().prepare(`INSERT INTO graph_claims (id, subject_type, subject_id, predicate, object_kind, object_value, file_id, version_id,
      extracted_by, ingest_time, status, decided_by, decided_at) VALUES (?, 'entity', ?, 'vatID', 'vatID', 'ESB00000000', ?, ?, 'test-model', 'now', 'suggested', 'check:name', 'now')`)
      .run(ulid(), subject, first.id, first.versionId);
    await w.doc();
    expect(w.statuses()).toEqual(Array(3).fill('suggested'));
  });

  it.each([['on', false], ['turned off, keeping what it accepted', true]])('goes back when a tax number it shares is confirmed for someone else, in another document, and comes back on undo (%s)', async (_, off) => {
    const w = await world();
    await on(w);
    await w.doc({ name: 'Calm Harbour Inn' }); await w.doc({ name: 'Calm Harbour Inn' }); await w.doc({ name: 'Calm Harbour Inn' });
    expect(w.statuses()).toEqual(Array(3).fill('accepted'));
    if (off) await w.human.invoke('drive/set-agreement', { enabled: false });
    const vat = { predicate: 'vatID', value: 'ESB12345674', quote: 'VAT ESB12345674' };
    const a = await w.doc({ name: 'Bright Tiles Ltd', ...vat });
    await w.doc({ name: 'Calm Harbour Inn', ...vat });
    const [held] = (await w.fileGraph(a.id)).filter((c) => c.predicate === 'vatID');
    const r = await w.human.invoke<{ undoId: string }>('drive/decide-graph-claims', { fileId: a.id, claimIds: [held!.id], decision: 'accept' });
    expect(w.claims('vatID').map((c) => [c.name, c.status])).toEqual([['Bright Tiles Ltd', 'accepted'], ['Calm Harbour Inn', 'superseded']]);
    expect(w.statuses()).toEqual(Array(3).fill('suggested'));
    await w.human.invoke('drive/correct-graph-fact', { fileId: a.id, edit: { action: 'undo', groupId: r.undoId } });
    expect(w.claims().map((c) => c.decided_by)).toEqual(Array(3).fill('auto:agreed'));
  });

  it('goes back when a namesake appears through another document, and comes back when it goes', async () => {
    const w = await world();
    await on(w);
    await w.doc({ name: 'Calm Harbour Inn' }); await w.doc({ name: 'Calm Harbour Inn' }); await w.doc({ name: 'Calm Harbour Inn' });
    const other = await w.doc({ name: 'Bright Tiles Ltd', value: '+34 699 000 111' });
    const added = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: other.id, edit: { action: 'add', versionId: other.versionId,
      fact: { subject: { kind: 'new', type: 'Organization', name: 'Calm Harbour Inn' }, predicate: 'url', object: { kind: 'value', value: 'https://calmharbour.example' }, validTime: null } } });
    expect(w.statuses().filter((x) => x === 'accepted')).toHaveLength(0);
    await w.human.invoke('drive/correct-graph-fact', { fileId: other.id, edit: { action: 'undo', groupId: added.undoId } });
    expect(w.claims().filter((c) => c.name === 'Calm Harbour Inn').map((c) => c.status)).toEqual(Array(3).fill('accepted'));
  });

  it('never accepts a bank account, an email, a VAT number or an address, however many documents agree', async () => {
    const w = await world();
    await on(w);
    const said: Said[] = [
      { predicate: 'iban', value: 'ES91 2100 0418 4502 0005 1332' },
      { predicate: 'email', value: 'billing@brighttiles.example' },
      { predicate: 'vatID', value: 'ESB58818501' },
      { predicate: 'address', value: '12 Mill Lane, Lowtown' },
    ];
    for (const s of said) for (let i = 0; i < 5; i++) await w.doc(s);
    for (const s of said) expect(w.statuses(s.predicate)).not.toContain('accepted');
    expect((await w.preview()).wouldAccept.total).toBe(0);
  });
});

describe('restricted folders and readers', () => {
  it('neither counts nor blocks with a hidden file, and shows each reader only their own count', async () => {
    const w = await world();
    w.db().prepare('UPDATE drive_folders SET restricted = 1 WHERE id = ?').run(w.vault.id);
    await on(w);
    await w.doc({}, { folderId: w.shared.id }); await w.doc();
    await w.doc({}, { folderId: w.vault.id });
    expect(w.statuses()).not.toContain('accepted');
    // Another subject holding it in a hidden file blocks nothing either.
    await w.doc({ name: 'Calm Harbour Inn' }, { folderId: w.vault.id });
    await w.doc();
    expect(w.claims().filter((c) => c.status === 'accepted').map((c) => c.name)).toEqual(Array(3).fill('Bright Tiles Ltd'));
    const hidden = w.claims().filter((c) => c.status !== 'accepted');
    expect(hidden).toHaveLength(2);
    const sharedFile = w.claims()[0]!.file_id;
    expect((await w.fileGraph(sharedFile, w.reader)).find((c) => c.predicate === 'telephone')!.agreement).toMatchObject({ documents: 1, dated: false });
    expect((await w.fileGraph(sharedFile)).find((c) => c.predicate === 'telephone')!.agreement).toMatchObject({ documents: 3, dated: true });
  });

  it('preview is for who may decide suggestions, and never names a hidden document', async () => {
    const w = await world();
    w.db().prepare('UPDATE drive_folders SET restricted = 1 WHERE id = ?').run(w.vault.id);
    await w.doc(); await w.doc(); await w.doc();
    await w.doc({}, { folderId: w.vault.id });
    const editor = await w.editor();
    const theirs = await w.preview(editor);
    expect(theirs).toEqual({ ...(await w.preview()), canChange: false });
    expect(theirs.examples[0]!.documents).toHaveLength(3);
    await expect(editor.invoke('drive/set-agreement', { enabled: true })).rejects.toThrow(/drive:manage/);
    // Who reads and writes one folder only does not decide the space's suggestions.
    await expect(w.preview(w.reader)).rejects.toThrow(/drive:write/);
  });
});

describe('shown and undone', () => {
  it('one click puts it back as a suggestion, and it is never accepted automatically again', async () => {
    const w = await world();
    await on(w);
    const first = await w.doc(); await w.doc(); await w.doc();
    const claim = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    expect(claim).toMatchObject({ status: 'accepted', decidedBy: 'auto:agreed', agreement: { documents: 3, dated: true } });
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'notAutomatic', claimId: claim.id, expected: claim.editToken } });
    expect(w.statuses()).toEqual(Array(3).fill('suggested'));
    await w.doc(); await w.doc();
    expect(w.statuses()).toEqual(Array(5).fill('suggested'));
    expect((await w.preview()).nearMisses.byReason.map((r) => r.reason)).toContain('reopened');
  });

  it('a person can confirm it: it is theirs then, and the other documents, waiting ones too, become its sources', async () => {
    const w = await world();
    await on(w);
    const first = await w.doc(); await w.doc(); await w.doc();
    await w.doc({ confidence: 0.5 });
    expect(w.statuses()).toEqual([...Array(3).fill('accepted'), 'suggested']);
    const claim = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    const entity = () => (w.db().prepare("SELECT status FROM graph_entities WHERE name = 'Bright Tiles Ltd'").get() as { status: string }).status;
    expect(entity()).toBe('suggested');
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'confirmAutomatic', claimId: claim.id, expected: claim.editToken } });
    expect(entity()).toBe('accepted');
    expect(w.statuses()).toEqual(Array(4).fill('accepted'));
    expect(w.claims().map((c) => c.decided_by)).toEqual([expect.not.stringContaining(':'), 'auto:matched', 'auto:matched', 'auto:matched']);
    const again = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    await expect(w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'confirmAutomatic', claimId: again.id, expected: again.editToken } })).rejects.toThrow();
  });

  it.each(['source', 'change'] as const)('made a suggestion again, the marked reading then edited (%s): never accepted automatically again', async (action) => {
    const w = await world();
    await on(w);
    const first = await w.doc(); await w.doc(); await w.doc(); await w.doc();
    const claim = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'notAutomatic', claimId: claim.id, expected: claim.editToken } });
    expect(w.statuses()).toEqual(Array(4).fill('suggested'));
    const marked = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    const subject = marked.subject.kind === 'entity' ? marked.subject.entity.id : '';
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: action === 'source'
      ? { action: 'source', claimId: marked.id, expected: marked.editToken }
      : { action: 'change', versionId: first.versionId, claimId: marked.id, expected: marked.editToken,
        fact: { subject: { kind: 'existing', id: subject }, predicate: 'telephone', object: { kind: 'value', value: '+34 611 222 333' }, validTime: null } } });
    expect(w.claims().map((c) => c.decided_by)).not.toContain('auto:agreed');
  });

  it('made a suggestion again, the marked reading removed, then whom it is about merged: never accepted automatically again', async () => {
    const w = await world();
    await on(w);
    const first = await w.doc(); await w.doc(); await w.doc(); await w.doc();
    await w.doc({ name: 'Calm Harbour Inn', value: '+34 699 000 111' });
    const claim = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'notAutomatic', claimId: claim.id, expected: claim.editToken } });
    const marked = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'source', claimId: marked.id, expected: marked.editToken } });
    const id = (name: string) => (w.db().prepare('SELECT id FROM graph_entities WHERE name = ?').get(name) as { id: string }).id;
    await w.human.invoke('drive/merge-graph-entities', { entityId: id('Calm Harbour Inn'), mergeIds: [id('Bright Tiles Ltd')] });
    expect(w.claims().map((c) => c.decided_by)).not.toContain('auto:agreed');
  });

  it('made a suggestion again, the marked reading removed, its document then in a restricted folder: the open documents decide', async () => {
    const w = await world();
    await on(w);
    const first = await w.doc({}, { folderId: w.vault.id }); await w.doc(); await w.doc(); await w.doc();
    const claim = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'notAutomatic', claimId: claim.id, expected: claim.editToken } });
    const marked = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'source', claimId: marked.id, expected: marked.editToken } });
    expect((await w.preview()).nearMisses.byReason.map((r) => r.reason)).toContain('reopened');
    w.db().prepare('UPDATE drive_folders SET restricted = 1 WHERE id = ?').run(w.vault.id);
    const seen = await w.preview();
    expect(seen.nearMisses.byReason.map((r) => r.reason)).not.toContain('reopened');
    expect(seen.wouldAccept.total).toBe(1);
  });

  it('made a suggestion again, reading the same version again adds no second suggestion', async () => {
    const w = await world();
    await on(w);
    const first = await w.doc(); await w.doc(); await w.doc();
    const claim = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'notAutomatic', claimId: claim.id, expected: claim.editToken } });
    await w.record(first, {}, '2023-02-11');
    expect(w.claims().filter((c) => c.file_id === first.id)).toHaveLength(1);
    expect(w.statuses()).toEqual(Array(3).fill('suggested'));
  });

  it.each([['on', false], ['turned off, keeping what it accepted', true]])('a person adding the same fact, undone, leaves it accepted automatically as before (%s)', async (_, off) => {
    const w = await world();
    await on(w);
    await w.doc(); await w.doc(); await w.doc();
    if (off) await w.human.invoke('drive/set-agreement', { enabled: false });
    const other = await w.doc({ name: 'Calm Harbour Inn', value: '+34 699 000 111' });
    const subject = (w.db().prepare("SELECT id FROM graph_entities WHERE name = 'Bright Tiles Ltd'").get() as { id: string }).id;
    const added = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: other.id, edit: { action: 'add', versionId: other.versionId,
      fact: { subject: { kind: 'existing', id: subject }, predicate: 'telephone', object: { kind: 'value', value: PHONE }, validTime: null } } });
    expect(w.claims().filter((c) => c.name === 'Bright Tiles Ltd').map((c) => c.decided_by)).toEqual(['auto:matched', 'auto:matched', 'auto:matched', expect.not.stringContaining(':')]);
    await w.human.invoke('drive/correct-graph-fact', { fileId: other.id, edit: { action: 'undo', groupId: added.undoId } });
    expect(w.claims().filter((c) => c.name === 'Bright Tiles Ltd').map((c) => c.decided_by)).toEqual(Array(3).fill('auto:agreed'));
  });

  it.each([['on', false], ['turned off, keeping what it accepted', true]])('removing whom it is about, undone, leaves it accepted automatically as before (%s)', async (_, off) => {
    const w = await world();
    await on(w);
    await w.doc(); await w.doc(); await w.doc();
    if (off) await w.human.invoke('drive/set-agreement', { enabled: false });
    const id = (w.db().prepare("SELECT id FROM graph_entities WHERE name = 'Bright Tiles Ltd'").get() as { id: string }).id;
    const view = await w.human.invoke<{ removalToken: string }>('drive/graph-entity', { entityId: id, profile: true });
    const { undoId } = await w.human.invoke<{ undoId: string }>('drive/remove-graph-entity', { entityId: id, expected: view.removalToken });
    expect(w.claims().map((c) => c.decided_by)).not.toContain('auto:agreed');
    await w.human.invoke('drive/remove-graph-entity', { entityId: id, expected: undoId, undo: true });
    expect(w.claims().map((c) => c.decided_by)).toEqual(Array(3).fill('auto:agreed'));
  });

  it.each([['on', false], ['turned off, keeping what it accepted', true]])('"the document does not say this" on one reading, undone, leaves it accepted automatically as before (%s)', async (_, off) => {
    const w = await world();
    await on(w);
    const first = await w.doc(); await w.doc(); await w.doc();
    if (off) await w.human.invoke('drive/set-agreement', { enabled: false });
    const claim = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    const removed = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'source', claimId: claim.id, expected: claim.editToken } });
    expect(w.claims().map((c) => c.decided_by)).not.toContain('auto:agreed');
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'undo', groupId: removed.undoId } });
    expect(w.claims().map((c) => [c.status, c.decided_by])).toEqual(Array(3).fill(['accepted', 'auto:agreed']));
  });

  it.each([['on', false], ['turned off, keeping what it accepted', true]])('a person changing one reading, undone, leaves it accepted automatically as before (%s)', async (_, off) => {
    const w = await world();
    await on(w);
    const first = await w.doc(); await w.doc(); await w.doc();
    if (off) await w.human.invoke('drive/set-agreement', { enabled: false });
    const claim = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    const subject = claim.subject.kind === 'entity' ? claim.subject.entity.id : '';
    const changed = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'change', versionId: first.versionId, claimId: claim.id,
      expected: claim.editToken, fact: { subject: { kind: 'existing', id: subject }, predicate: 'telephone', object: { kind: 'value', value: PHONE }, validTime: '2020-05-05' } } });
    expect(w.claims().map((c) => c.decided_by)).not.toContain('auto:agreed');
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'undo', groupId: changed.undoId } });
    expect(w.claims().filter((c) => c.status === 'accepted').map((c) => c.decided_by)).toEqual(Array(3).fill('auto:agreed'));
  });

  it.each([['accept', 'on', false], ['accept', 'turned off, keeping what it accepted', true], ['reject', 'on', false], ['reject', 'turned off, keeping what it accepted', true]] as const)(
    'a person deciding a waiting reading (%s), undone, leaves it accepted automatically as before (%s)', async (decision, _, off) => {
    const w = await world();
    await on(w);
    const low = await w.doc({ confidence: 0.5 });
    await w.doc(); await w.doc(); await w.doc();
    if (off) await w.human.invoke('drive/set-agreement', { enabled: false });
    const claim = (await w.fileGraph(low.id)).find((c) => c.predicate === 'telephone')!;
    const r = await w.human.invoke<{ undoId: string }>('drive/decide-graph-claims', { fileId: low.id, claimIds: [claim.id], decision });
    expect(w.claims().map((c) => c.decided_by)).not.toContain('auto:agreed');
    await w.human.invoke('drive/correct-graph-fact', { fileId: low.id, edit: { action: 'undo', groupId: r.undoId } });
    expect(w.claims().map((c) => [c.status, c.decided_by])).toEqual([['suggested', null], ...Array(3).fill(['accepted', 'auto:agreed'])]);
  });

  it('a person changing one reading, a document read meanwhile, undone: no reading is left handed to a person who is gone', async () => {
    const w = await world();
    await on(w);
    const first = await w.doc(); await w.doc(); await w.doc();
    const claim = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    const subject = claim.subject.kind === 'entity' ? claim.subject.entity.id : '';
    const changed = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'change', versionId: first.versionId, claimId: claim.id,
      expected: claim.editToken, fact: { subject: { kind: 'existing', id: subject }, predicate: 'telephone', object: { kind: 'value', value: PHONE }, validTime: '2020-05-05' } } });
    const fourth = await w.doc();
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'undo', groupId: changed.undoId } });
    // The fourth, read while the person's acceptance stood, inherited it; now the rule carries it like the rest.
    expect(w.claims().filter((c) => c.status === 'accepted').map((c) => c.decided_by)).toEqual(Array(4).fill('auto:agreed'));
    expect((await w.fileGraph(fourth.id)).find((c) => c.predicate === 'telephone')).toMatchObject({ status: 'accepted', decidedBy: 'auto:agreed' });
    await w.human.invoke('drive/set-agreement', { enabled: false, revert: true });
    expect(w.claims().filter((c) => c.status === 'accepted')).toEqual([]);
  });

  it('a reading that took a person\'s acceptance, that acceptance taken out of its document with the rule off, then turned on: a suggestion again', async () => {
    const w = await world();
    const first = await w.doc();
    const claim = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    await w.human.invoke('drive/decide-graph-claims', { fileId: first.id, claimIds: [claim.id], decision: 'accept' });
    const second = await w.doc();
    expect((await w.fileGraph(second.id)).find((c) => c.predicate === 'telephone')).toMatchObject({ status: 'accepted' });
    const again = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'source', claimId: again.id, expected: again.editToken } });
    await on(w);
    expect((await w.fileGraph(second.id)).find((c) => c.predicate === 'telephone')).toMatchObject({ status: 'suggested' });
  });

  it('a person changing the reading another one took its acceptance from, undone at once: that one has it again', async () => {
    const w = await world();
    await on(w);
    const first = await w.doc();
    const claim = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    await w.human.invoke('drive/decide-graph-claims', { fileId: first.id, claimIds: [claim.id], decision: 'accept' });
    await w.doc();
    const before = w.claims().map((c) => [c.id, c.status, c.decided_by]);
    expect(before.map((c) => c[2])).toContain('auto:corroborates');
    const again = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    const subject = again.subject.kind === 'entity' ? again.subject.entity.id : '';
    const changed = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'change', versionId: first.versionId, claimId: again.id,
      expected: again.editToken, fact: { subject: { kind: 'existing', id: subject }, predicate: 'telephone', object: { kind: 'value', value: '+34 699 000 111' }, validTime: '2021-01-01' } } });
    expect(w.claims().map((c) => c.decided_by)).not.toContain('auto:corroborates');
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'undo', groupId: changed.undoId } });
    expect(w.claims().map((c) => [c.id, c.status, c.decided_by])).toEqual(before);
  });

  it('a log step after a put-back is newer than it, even when an undo took the newest step away', async () => {
    const w = await world();
    await on(w);
    const first = await w.doc();
    const claim = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    await w.human.invoke('drive/decide-graph-claims', { fileId: first.id, claimIds: [claim.id], decision: 'accept' });
    await w.doc();
    const again = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    const removed = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'source', claimId: again.id, expected: again.editToken } });
    await w.human.invoke('drive/set-agreement', { enabled: false, revert: true });
    const cutoff = (w.db().prepare('SELECT reverted_through AS n FROM graph_agreement_settings').get() as { n: number }).n;
    expect(cutoff).toBeGreaterThan(0);
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'undo', groupId: removed.undoId } });
    const before = (w.db().prepare('SELECT COUNT(*) AS n FROM graph_agreement_log').get() as { n: number }).n;
    await on(w);
    for (let i = 0; i < 3; i++) await w.doc({ name: 'Calm Harbour Inn', value: '+34 699 000 111' });
    const fresh = w.db().prepare('SELECT rowid AS n FROM graph_agreement_log ORDER BY rowid').all().slice(before) as { n: number }[];
    expect(fresh.length).toBeGreaterThan(0);
    expect(Math.min(...fresh.map((r) => r.n))).toBeGreaterThan(cutoff);
  });

  it('a person changing one reading with the rule off, a document read meanwhile, undone: that reading is a suggestion again', async () => {
    const w = await world();
    await on(w);
    const first = await w.doc(); await w.doc(); await w.doc();
    await w.human.invoke('drive/set-agreement', { enabled: false });
    const claim = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    const subject = claim.subject.kind === 'entity' ? claim.subject.entity.id : '';
    const changed = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'change', versionId: first.versionId, claimId: claim.id,
      expected: claim.editToken, fact: { subject: { kind: 'existing', id: subject }, predicate: 'telephone', object: { kind: 'value', value: PHONE }, validTime: '2020-05-05' } } });
    const fourth = await w.doc();
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'undo', groupId: changed.undoId } });
    expect((await w.fileGraph(fourth.id)).find((c) => c.predicate === 'telephone')).toMatchObject({ status: 'suggested' });
    expect(w.claims().filter((c) => c.status === 'accepted').map((c) => c.decided_by)).toEqual(Array(3).fill('auto:agreed'));
  });

  it('confirmed, put back, the confirmed reading removed and that undone: as before, and put back still', async () => {
    const w = await world();
    await on(w);
    const first = await w.doc(); await w.doc(); await w.doc(); await w.doc();
    const claim = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'confirmAutomatic', claimId: claim.id, expected: claim.editToken } });
    await w.human.invoke('drive/set-agreement', { enabled: false, revert: true });
    const before = w.claims().map((c) => [c.status, c.decided_by]);
    const mine = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    const removed = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'source', claimId: mine.id, expected: mine.editToken } });
    expect(w.claims().slice(1).map((c) => c.status)).toEqual(Array(3).fill('suggested'));
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'undo', groupId: removed.undoId } });
    expect(w.claims().map((c) => [c.status, c.decided_by])).toEqual(before);
    const again = (await w.fileGraph(first.id)).find((c) => c.predicate === 'telephone')!;
    await w.human.invoke('drive/correct-graph-fact', { fileId: first.id, edit: { action: 'source', claimId: again.id, expected: again.editToken } });
    expect(w.claims().map((c) => c.decided_by)).not.toContain('auto:agreed');
  });

  it('a person accepting it wins: the automatic mark goes', async () => {
    const w = await world();
    await on(w);
    await w.doc(); await w.doc(); await w.doc();
    const fourth = await w.doc({ confidence: 0.5 });
    const claim = (await w.fileGraph(fourth.id)).find((c) => c.predicate === 'telephone')!;
    await w.human.invoke('drive/decide-graph-claims', { fileId: fourth.id, claimIds: [claim.id], decision: 'accept' });
    expect(w.claims().map((c) => c.decided_by)).not.toContain('auto:agreed');
    const found = await w.human.invoke<MemorySearchResult>('drive/find-in-memory', { query: 'Bright Tiles' });
    expect(found.matches[0]!.accepted[0]!.status).toBe('accepted');
  });

  it('is told to the assistant as accepted automatically, never as confirmed by a person', async () => {
    const w = await world();
    await on(w);
    await w.doc(); await w.doc(); await w.doc();
    const found = await w.human.invoke<MemorySearchResult>('drive/find-in-memory', { query: 'Bright Tiles' });
    expect(found.matches[0]!.accepted[0]).toMatchObject({ status: AGREED_STATUS.dated, documents: 3 });
  });

  it('goes back to a suggestion when its evidence goes away, and comes back with it', async () => {
    const w = await world();
    await on(w);
    const first = await w.doc(); await w.doc(); const third = await w.doc();
    await w.human.invoke('drive/trash-file', { fileId: third.id });
    expect(w.statuses().slice(0, 2)).toEqual(['suggested', 'suggested']);
    await w.human.invoke('drive/restore-file', { fileId: third.id });
    expect(w.statuses()).toEqual(Array(3).fill('accepted'));
    // A new version without it: that document no longer says it.
    await w.version(first.id, 'letter-1.txt', 'A new version that gives no phone.');
    expect(w.statuses().filter((s) => s === 'accepted')).toHaveLength(0);
  });

  it('goes back when a contradiction arrives, and is rejected with the value', async () => {
    const w = await world();
    await on(w);
    const first = await w.doc(); await w.doc(); await w.doc();
    await w.doc({ name: 'Calm Harbour Inn' });
    expect(w.statuses()).toEqual(Array(4).fill('suggested'));
    const w2 = await world();
    await on(w2);
    const a = await w2.doc(); await w2.doc(); await w2.doc();
    const claim = (await w2.fileGraph(a.id)).find((c) => c.predicate === 'telephone')!;
    await w2.human.invoke('drive/correct-graph-fact', { fileId: a.id, edit: { action: 'false', claimId: claim.id, expected: claim.editToken } });
    expect(w2.statuses()).toEqual(Array(3).fill('rejected'));
    expect(first).toBeTruthy();
  });
});

describe('put back as suggestions, then something undone', () => {
  // Every way back to an automatic acceptance checks the last put-back, in whichever batch it was.
  const revert = (w: Awaited<ReturnType<typeof world>>) => w.human.invoke('drive/set-agreement', { enabled: false, revert: true });
  const setup = async () => {
    const w = await world();
    await on(w);
    const docs = [await w.doc(), await w.doc(), await w.doc()];
    const telephone = async (d: Doc) => (await w.fileGraph(d.id)).find((c) => c.predicate === 'telephone')!;
    const subject = (w.db().prepare("SELECT id FROM graph_entities WHERE name = 'Bright Tiles Ltd'").get() as { id: string }).id;
    const waiting = () => expect(w.claims().filter((c) => c.name === 'Bright Tiles Ltd').map((c) => [c.status, c.decided_by])).toEqual(Array(3).fill(['suggested', null]));
    return { w, docs, telephone, subject, waiting };
  };

  it('confirmed, put back, then "the document does not say this" on the confirmed one: the others stay suggestions', async () => {
    const { w, docs, telephone } = await setup();
    await w.doc();
    const claim = await telephone(docs[0]!);
    await w.human.invoke('drive/correct-graph-fact', { fileId: docs[0]!.id, edit: { action: 'confirmAutomatic', claimId: claim.id, expected: claim.editToken } });
    await revert(w);
    const mine = await telephone(docs[0]!);
    await w.human.invoke('drive/correct-graph-fact', { fileId: docs[0]!.id, edit: { action: 'source', claimId: mine.id, expected: mine.editToken } });
    expect(w.claims().map((c) => c.decided_by)).not.toContain('auto:agreed');
    expect(w.claims().slice(1).map((c) => c.status)).toEqual(Array(3).fill('suggested'));
  });

  it('a fact added, put back, then undone: all suggestions', async () => {
    const { w, subject, waiting } = await setup();
    const other = await w.doc({ name: 'Calm Harbour Inn', value: '+34 699 000 111' });
    const added = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: other.id, edit: { action: 'add', versionId: other.versionId,
      fact: { subject: { kind: 'existing', id: subject }, predicate: 'telephone', object: { kind: 'value', value: PHONE }, validTime: null } } });
    await revert(w);
    await w.human.invoke('drive/correct-graph-fact', { fileId: other.id, edit: { action: 'undo', groupId: added.undoId } });
    waiting();
  });

  it('one reading changed, put back, then undone: all suggestions, none split off', async () => {
    const { w, docs, telephone, subject, waiting } = await setup();
    const claim = await telephone(docs[0]!);
    const changed = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: docs[0]!.id, edit: { action: 'change', versionId: docs[0]!.versionId, claimId: claim.id,
      expected: claim.editToken, fact: { subject: { kind: 'existing', id: subject }, predicate: 'telephone', object: { kind: 'value', value: PHONE }, validTime: '2020-05-05' } } });
    await revert(w);
    await w.human.invoke('drive/correct-graph-fact', { fileId: docs[0]!.id, edit: { action: 'undo', groupId: changed.undoId } });
    waiting();
  });

  it('whom it is about removed, put back, then the removal undone: all suggestions', async () => {
    const { w, subject, waiting } = await setup();
    const view = await w.human.invoke<{ removalToken: string }>('drive/graph-entity', { entityId: subject, profile: true });
    const { undoId } = await w.human.invoke<{ undoId: string }>('drive/remove-graph-entity', { entityId: subject, expected: view.removalToken });
    await revert(w);
    await w.human.invoke('drive/remove-graph-entity', { entityId: subject, expected: undoId, undo: true });
    waiting();
  });

  it.each([['in two batches', false], ['started with continue, the rule already off', true]])('a put-back %s counts as well', async (_, started) => {
    const { w, docs, telephone, waiting } = await setup();
    const claim = await telephone(docs[0]!);
    const removed = await w.human.invoke<{ undoId: string }>('drive/correct-graph-fact', { fileId: docs[0]!.id, edit: { action: 'source', claimId: claim.id, expected: claim.editToken } });
    if (started) await w.human.invoke('drive/set-agreement', { enabled: false });
    else await revert(w);
    await w.human.invoke('drive/set-agreement', { enabled: false, revert: true, continue: true });
    await w.human.invoke('drive/correct-graph-fact', { fileId: docs[0]!.id, edit: { action: 'undo', groupId: removed.undoId } });
    waiting();
  });

  it('turned on again after a put-back, it accepts as usual, also what was handed to a person before', async () => {
    const { w, docs, telephone } = await setup();
    await revert(w);
    expect(w.statuses()).toEqual(Array(3).fill('suggested'));
    await on(w);
    expect(w.claims().map((c) => c.decided_by)).toEqual(Array(3).fill('auto:agreed'));
    await w.doc();
    const claim = await telephone(docs[0]!);
    await w.human.invoke('drive/correct-graph-fact', { fileId: docs[0]!.id, edit: { action: 'confirmAutomatic', claimId: claim.id, expected: claim.editToken } });
    await revert(w);
    await on(w);
    const mine = await telephone(docs[0]!);
    await w.human.invoke('drive/correct-graph-fact', { fileId: docs[0]!.id, edit: { action: 'source', claimId: mine.id, expected: mine.editToken } });
    expect(w.claims().slice(1).map((c) => [c.status, c.decided_by])).toEqual(Array(3).fill(['accepted', 'auto:agreed']));
  });
});

describe('a connected source', () => {
  type W = Awaited<ReturnType<typeof world>>;
  const connect = (w: W) => w.human.invoke('drive/record-source', { provider: 'canopy.s3', connectionId: 'c', account: 'ACME', folder: '', canUpload: true });
  const upsert = (name: string) => ({ connectionId: 'c', itemId: name, kind: 'file' as const, path: name, name, change: 'upsert' as const,
    previousPath: null, size: 5, contentType: 'text/plain', lastModifiedAt: null, webUrl: null, content: 'follows' as const });
  const land = (w: W, change: object) => w.connector.invoke<{ entity: { entityType: string; entityId: string } }>('drive/land-source-change', change);
  /** A document the source brings, its content landed, read and recorded. */
  const landed = async (w: W, i: number) => {
    const name = `statement-${i}.txt`;
    const { entity } = await land(w, upsert(name));
    const attachment = await w.sourceBytes.upload({ entity, filename: name, contentType: 'text/plain', visibility: 'internal',
      body: new TextEncoder().encode(`Statement ${i} from Bright Tiles Ltd. Phone: ${PHONE}. Thank you.`) });
    await land(w, { ...upsert(name), change: 'content', attachment, replaces: null });
    await w.due();
    const versionId = (await w.human.invoke<{ file: { current_version_id: string } }>('drive/get-file', { fileId: entity.entityId })).file.current_version_id;
    await w.record({ id: entity.entityId, versionId }, {}, `2024-0${i}-15`);
    return { id: entity.entityId, name };
  };
  const accepted = (w: W) => w.statuses().filter((s) => s === 'accepted').length;

  it('settles the file a landing changed: a delete withdraws it, and the file coming back accepts it again', async () => {
    const w = await world();
    await connect(w); await on(w);
    const docs = [await landed(w, 1), await landed(w, 2), await landed(w, 3)];
    expect(accepted(w)).toBe(3);
    await land(w, { ...upsert(docs[2]!.name), change: 'delete', reason: 'deleted' });
    expect(accepted(w)).toBe(0);
    await land(w, upsert(docs[2]!.name));
    expect(accepted(w)).toBe(3);
  });

  it('settles a delete the source finished: the file goes, and so does the acceptance it carried', async () => {
    const w = await world();
    await connect(w); await on(w);
    const docs = [await landed(w, 1), await landed(w, 2), await landed(w, 3)];
    const asked = await w.human.invoke<{ change: { id: string } }>('drive/trash-file', { fileId: docs[2]!.id, confirm: 'delete-for-good' });
    expect(accepted(w)).toBe(3);
    // The object went from the storage while a version it never got kept the file here (`outlivesObject`).
    w.db().prepare('DELETE FROM drive_source_items WHERE entity_id = ?').run(docs[2]!.id);
    const key = `change:${asked.change.id}`;
    await w.connector.invoke('drive/source-write-journal', { key });
    await w.connector.invoke('drive/source-write-journal', { key, value: { error: null } });
    expect(w.db().prepare('SELECT state FROM drive_files WHERE id = ?').get(docs[2]!.id)).toEqual({ state: 'trashed' });
    expect(accepted(w)).toBe(0);
  });
});

describe('the cost of showing it', () => {
  it('a profile works out how many documents carry an automatic fact once per fact, not once per reading', async () => {
    const w = await world();
    await on(w);
    for (let i = 0; i < 5; i++) await w.doc();
    const subject = (w.db().prepare("SELECT subject_id FROM graph_claims WHERE predicate = 'telephone' LIMIT 1").get() as { subject_id: string }).subject_id;
    // Counted where the space's database prepares it: the query that reads every accepted reading of the fact.
    const db = w.db() as unknown as { prepare: (sql: string) => unknown };
    const prepare = db.prepare;
    let reads = 0;
    db.prepare = function (sql: string) {
      if (sql.includes('SELECT c.file_id, c.valid_time FROM graph_claims c JOIN drive_files f')) reads++;
      return prepare.call(this, sql);
    };
    try {
      await w.human.invoke('drive/graph-entity', { entityId: subject, profile: true });
    } finally { db.prepare = prepare; }
    expect(w.statuses()).toEqual(Array(5).fill('accepted'));
    expect(reads).toBe(1);
  });

  it('with the rule off, settling a document reads each reading of a fact once, never the fact\'s other readings per reading', async () => {
    const w = await world();
    const db = w.db() as unknown as { prepare: (sql: string) => { all: (...a: unknown[]) => { detail: string }[] } };
    const prepare = db.prepare;
    const seen: string[] = [];
    db.prepare = function (sql: string) {
      if (sql.includes('given(id) AS')) seen.push(sql);
      return prepare.call(this, sql);
    };
    try { for (let i = 0; i < 3; i++) await w.doc(); } finally { db.prepare = prepare; }
    expect(seen.length).toBeGreaterThan(0);
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${seen[0]}`).all(...Array(seen[0]!.split('?').length - 1).fill('[]')).map((r) => r.detail);
    expect(plan.filter((d) => /^SEARCH a\b/.test(d))).toEqual([]);
  });

  it('recording how a folder check went settles nothing: it changes no evidence', async () => {
    const w = await world();
    await on(w);
    for (let i = 0; i < 3; i++) await w.doc();
    const db = w.db() as unknown as { prepare: (sql: string) => unknown };
    const prepare = db.prepare;
    let sweeps = 0;
    db.prepare = function (sql: string) {
      if (sql.includes('given(id) AS')) sweeps++;
      return prepare.call(this, sql);
    };
    try {
      await w.human.invoke('drive/settle-folder-refresh', { folderId: w.shared.id, outcome: 'checked' });
    } finally { db.prepare = prepare; }
    expect(sweeps).toBe(0);
  });
});

describe('the preview', () => {
  it('counts exactly what turning on accepts, by way and predicate, with examples and near misses', async () => {
    const w = await world();
    for (let i = 0; i < 3; i++) await w.doc();
    for (let i = 0; i < 5; i++) await w.doc({ name: 'Quiet Oak Studio', value: '+46 70 123 45 67', date: null });
    for (let i = 0; i < 3; i++) await w.doc({ name: 'Quiet Oak Studio', predicate: 'url', value: 'https://quietoak.example', quote: 'quietoak.example' });
    await w.doc({ name: 'Lone Pine Farm', value: '+44 20 7946 0000' }); await w.doc({ name: 'Lone Pine Farm', value: '+44 20 7946 0000' });
    const seen = await w.preview();
    expect(seen).toMatchObject({ enabled: false, canChange: true, acceptedNow: 0,
      wouldAccept: { total: 3, dated: 2, many: 1 }, nearMisses: { total: 1, byReason: [{ reason: 'fewDocuments', count: 1 }] } });
    expect(seen.wouldAccept.byPredicate.sort((a, b) => a.predicate.localeCompare(b.predicate)))
      .toEqual([{ predicate: 'telephone', dated: 1, many: 1 }, { predicate: 'url', dated: 1, many: 0 }]);
    expect(seen.examples.map((e) => [e.subject, e.value, e.path, e.documents.length]).sort()).toEqual([
      ['Bright Tiles Ltd', STORED, 'dated', 3], ['Quiet Oak Studio', '+46701234567', 'many', 5], ['Quiet Oak Studio', 'quietoak.example', 'dated', 3],
    ].sort());
    expect(w.statuses()).not.toContain('accepted');
    expect(await on(w)).toBe(3);
    expect(await w.preview()).toMatchObject({ acceptedNow: 3, wouldAccept: { total: 0 } });
    expect(w.claims('telephone').filter((c) => c.status === 'accepted')).toHaveLength(8);
  });

  it('a later batch never changes the setting: it stops when someone turned it off meanwhile', async () => {
    const w = await world();
    await w.doc(); await w.doc(); await w.doc();
    const r = await w.human.invoke<{ enabled: boolean; applied: number; stopped?: boolean }>('drive/set-agreement', { enabled: true, continue: true });
    expect(r).toMatchObject({ enabled: false, applied: 0, stopped: true });
    expect(w.statuses()).toEqual(Array(3).fill('suggested'));
    expect(w.db().prepare('SELECT COUNT(*) AS n FROM graph_agreement_settings').get()).toEqual({ n: 0 });
  });

  it('turns off without changing anything, or puts every automatic acceptance back', async () => {
    const w = await world();
    await on(w);
    await w.doc(); await w.doc(); await w.doc();
    await w.human.invoke('drive/set-agreement', { enabled: false });
    expect(w.statuses()).toEqual(Array(3).fill('accepted'));
    const r = await w.human.invoke<{ withdrawn: number }>('drive/set-agreement', { enabled: false, revert: true });
    expect(r.withdrawn).toBe(1);
    expect(w.statuses()).toEqual(Array(3).fill('suggested'));
    expect((w.db().prepare('SELECT COUNT(*) AS n FROM graph_agreement_log').get() as { n: number }).n).toBe(6);
  });
});
