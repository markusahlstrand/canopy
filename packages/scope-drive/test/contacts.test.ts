import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { driveManifest, driveModule, ROOT_FOLDER_ID } from '../src/index.js';
import { ROLES } from '../src/provision.js';
import {
  isBirthday, projectCard, writeCard,
  type Contact, type ContactDetail, type GraphClaim, type GraphEntity, type GraphExtraction,
} from '../spec/model.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'contacts-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'home', name: 'Home' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  await host.provisionBlobStore(staff, { tenantId: t, vertical: 'drive', binding: 'BLOBS' });
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  const as = async (roleKey: string) => {
    const who = principalId.parse(ulid());
    await host.admin.assignRole(staff, { principalId: who, roleKey, node: { tenantId: t, scopeId: s } });
    return { id: who, scope: await host.getScope(who, t, s) };
  };
  const owner = await as('owner'), member = await as('member');
  const bytes = await host.attachments(owner.id, t, s);
  const upload = async (name: string) => {
    const file = await owner.scope.invoke<{ id: string }>('drive/ensure-file', { folderId: ROOT_FOLDER_ID, name });
    const a = await bytes.upload({ entity: { entityType: 'file', entityId: file.id }, filename: name, contentType: 'text/plain', visibility: 'internal', body: new TextEncoder().encode(name) });
    const written = await owner.scope.invoke<{ current_version_id: string }>('drive/record-version', { fileId: file.id, location: { source: 'blob', blobRef: a.id } });
    return { id: file.id, versionId: written.current_version_id };
  };
  const record = (file: { id: string; versionId: string }, body: Omit<GraphExtraction, 'fileId' | 'versionId' | 'extractedBy'>) =>
    owner.scope.invoke('drive/record-graph-suggestions', { fileId: file.id, versionId: file.versionId, extractedBy: 'test-model', ...body });
  const claims = async (fileId: string) => (await owner.scope.invoke<{ claims: GraphClaim[] }>('drive/file-graph', { fileId })).claims;
  const create = (input: Record<string, unknown>, scope = owner.scope) => scope.invoke<Contact>('drive/create-contact', input);
  const list = (query?: string, scope = owner.scope) =>
    scope.invoke<{ contacts: Contact[]; canWrite: boolean }>('drive/list-contacts', query ? { query } : {});
  const get = (contactId: string) => owner.scope.invoke<ContactDetail>('drive/get-contact', { contactId });
  const update = (contactId: string, revision: number, change: Record<string, unknown>) =>
    owner.scope.invoke<Contact>('drive/update-contact', { contactId, revision, ...change });
  const accept = (fileId: string, claimIds: string[]) =>
    owner.scope.invoke('drive/decide-graph-claims', { fileId, claimIds, decision: 'accept' });
  return { owner, member, upload, record, claims, accept, create, list, get, update };
}

/** Which entity a file's claims name, by the name they were read under. */
const entityIds = (claims: GraphClaim[]) => new Set(claims.flatMap((c) => [c.subject, c.object])
  .flatMap((n) => (n.kind === 'entity' ? [n.entity.id] : [])));

describe('the card (JSContact)', () => {
  it('writes a JSContact card and reads it back as the flat contact', () => {
    const card = writeCard({ uid: 'urn:uuid:1' }, 'individual', {
      givenName: 'Anna', surname: 'Svensson', organization: 'Acme', title: 'CFO',
      emails: [{ address: 'anna@acme.se', label: 'work' }, { address: 'anna@home.se', label: 'home' }],
      phones: [{ number: '+46 70 123 45 67', label: 'mobile' }],
      addresses: [{ full: 'Storgatan 1, Stockholm', label: 'home' }],
      urls: [{ uri: 'https://acme.se', label: 'work' }],
      birthday: '--05-03', notes: 'Met at the fair',
    }, '2026-12-02T10:00:00.000Z');
    expect(card).toMatchObject({
      '@type': 'Card', version: '1.0', kind: 'individual', uid: 'urn:uuid:1', updated: '2026-12-02T10:00:00.000Z',
      name: { components: [{ kind: 'given', value: 'Anna' }, { kind: 'surname', value: 'Svensson' }], full: 'Anna Svensson' },
      organizations: { o1: { name: 'Acme' } }, titles: { t1: { name: 'CFO' } },
      emails: { e1: { address: 'anna@acme.se', contexts: { work: true }, pref: 1 }, e2: { address: 'anna@home.se', contexts: { private: true } } },
      phones: { p1: { number: '+46 70 123 45 67', features: { mobile: true } } },
      links: { l1: { uri: 'https://acme.se', contexts: { work: true } } },
      anniversaries: { birth: { kind: 'birth', date: { '@type': 'PartialDate', month: 5, day: 3 } } },
      notes: { n1: { note: 'Met at the fair' } },
    });
    expect(projectCard(card)).toMatchObject({
      kind: 'individual', name: 'Anna Svensson', givenName: 'Anna', surname: 'Svensson', organization: 'Acme', title: 'CFO',
      emails: [{ address: 'anna@acme.se', label: 'work' }, { address: 'anna@home.se', label: 'home' }],
      phones: [{ number: '+46 70 123 45 67', label: 'mobile' }],
      addresses: [{ full: 'Storgatan 1, Stockholm', label: 'home' }],
      birthday: '--05-03', notes: 'Met at the fair',
    });
  });

  it('keeps what an edit does not touch: properties the form never shows, and what an entry carried', () => {
    const imported = {
      '@type': 'Card', version: '1.0', uid: 'urn:uuid:2', kind: 'individual',
      name: { full: 'Bo Ek' }, nicknames: { k1: { name: 'Boffe' } },
      emails: { a: { address: 'bo@ek.se', label: 'office', pref: 2 }, b: { address: 'bo@old.se', pref: 1 } },
    };
    const card = writeCard(imported, 'individual', { emails: [{ address: 'bo@old.se', label: 'other' }, { address: 'bo@ek.se', label: 'work' }], title: 'Chef' }, 'now');
    expect(card.nicknames).toEqual({ k1: { name: 'Boffe' } });
    expect(card.name).toEqual({ full: 'Bo Ek' });
    expect(card.emails).toEqual({ e1: { address: 'bo@old.se', pref: 1 }, e2: { address: 'bo@ek.se', label: 'office', contexts: { work: true } } });
    // Read in `pref` order, as a phone lists them.
    expect(projectCard(imported).emails.map((e) => e.address)).toEqual(['bo@old.se', 'bo@ek.se']);
  });

  it('keeps a full name a person typed when only the parts change, and removes what is emptied', () => {
    const named = writeCard({}, 'individual', { name: 'Dr. Anna Svensson', givenName: 'Anna', surname: 'Svensson', organization: 'Acme' }, 'now');
    expect(writeCard(named, 'individual', { surname: 'Berg' }, 'now').name).toEqual({
      components: [{ kind: 'given', value: 'Anna' }, { kind: 'surname', value: 'Berg' }], full: 'Dr. Anna Svensson',
    });
    const composed = writeCard({}, 'individual', { givenName: 'Anna', surname: 'Svensson' }, 'now');
    expect((writeCard(composed, 'individual', { surname: 'Berg' }, 'now').name as { full: string }).full).toBe('Anna Berg');
    expect(writeCard(named, 'individual', { organization: '' }, 'now').organizations).toBeUndefined();
  });

  it('accepts real birthdays, with or without a year', () => {
    expect(['1980-05-03', '--02-29', '2024-02-29'].every(isBirthday)).toBe(true);
    expect(['1981-02-29', '--13-01', '3 May'].some(isBirthday)).toBe(false);
  });
});

describe('contacts', () => {
  it('adds, finds, changes and removes a contact, space-wide', async () => {
    const w = await world();
    const anna = await w.create({ givenName: 'Anna', surname: 'Svensson', organization: 'Acme', emails: [{ address: 'Anna@Acme.se', label: 'work' }], phones: [{ number: '070-123 45 67' }] });
    await w.create({ kind: 'org', name: 'Ödegårdens Bageri' });
    expect(anna).toMatchObject({ name: 'Anna Svensson', kind: 'individual', revision: 1, createdBy: w.owner.id });
    expect(anna.card).toMatchObject({ '@type': 'Card', kind: 'individual' });
    expect(String(anna.card.uid)).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);

    expect((await w.list()).contacts.map((c) => c.name)).toEqual(['Anna Svensson', 'Ödegårdens Bageri']);
    expect((await w.list('acme')).contacts.map((c) => c.name)).toEqual(['Anna Svensson']);
    expect((await w.list('0701234567')).contacts.map((c) => c.name)).toEqual(['Anna Svensson']);
    expect((await w.list('odegarden')).contacts.map((c) => c.name)).toEqual(['Ödegårdens Bageri']);
    expect((await w.list('anna 100%')).contacts).toEqual([]);

    // A member reads the address book with the space, and cannot write it.
    expect((await w.list(undefined, w.member.scope))).toMatchObject({ canWrite: false });
    await expect(w.create({ name: 'Nope' }, w.member.scope)).rejects.toMatchObject({ code: 'permission_denied' });

    const changed = await w.update(anna.id, anna.revision, { surname: 'Berg', notes: 'Prefers mornings' });
    expect(changed).toMatchObject({ name: 'Anna Berg', notes: 'Prefers mornings', organization: 'Acme', revision: 2 });
    await expect(w.update(anna.id, anna.revision, { title: 'CFO' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(w.update(anna.id, changed.revision, { givenName: '', surname: '', organization: '' })).rejects.toMatchObject({ code: 'validation_failed' });

    await w.owner.scope.invoke('drive/delete-contact', { contactId: anna.id });
    expect((await w.list()).contacts.map((c) => c.name)).toEqual(['Ödegårdens Bageri']);
    await expect(w.get(anna.id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('refuses a contact with no name and a bad email', async () => {
    const w = await world();
    await expect(w.create({ emails: [{ address: 'a@b.se' }] })).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(w.create({ name: 'Anna', emails: [{ address: 'not an email' }] })).rejects.toBeTruthy();
  });
});

describe('a contact is a graph entity', () => {
  it('is shown in the graph under its own id before any document names it', async () => {
    const w = await world();
    const anna = await w.create({ name: 'Anna Svensson' });
    const read = await w.owner.scope.invoke<{ entity: GraphEntity }>('drive/graph-entity', { entityId: anna.id });
    expect(read.entity).toEqual({ id: anna.id, type: 'Person', name: 'Anna Svensson', status: 'accepted' });
  });

  it('takes what a document says about one of its emails, whatever name the document uses', async () => {
    const w = await world();
    const anna = await w.create({ name: 'Anna Svensson', emails: [{ address: 'anna@acme.se' }] });
    const file = await w.upload('mail.pdf');
    await w.record(file, {
      entities: [{ ref: 'p', type: 'Person', name: 'A. Svensson-Berg' }],
      claims: [{ subject: 'p', predicate: 'email', object: { value: 'ANNA@acme.se' } }],
    });
    expect(entityIds(await w.claims(file.id))).toEqual(new Set([anna.id]));
    expect(await w.get(anna.id)).toMatchObject({ documents: 1 });
  });

  it('takes the id of the entity the documents already know it as, by name or by email', async () => {
    const w = await world();
    const invoice = await w.upload('invoice.pdf');
    await w.record(invoice, {
      entities: [{ ref: 'o', type: 'Organization', name: 'Acme, S.L.' }, { ref: 'p', type: 'Person', name: 'Bo Ek' }],
      claims: [
        { subject: 'document', predicate: 'provider', object: { ref: 'o' } },
        { subject: 'p', predicate: 'email', object: { value: 'bo@ek.se' } },
      ],
    });
    const [acmeId, boId] = ['Acme, S.L.', 'Bo Ek'].map((name) => (w.claims(invoice.id)).then((list) =>
      list.flatMap((c) => [c.subject, c.object]).find((n) => n.kind === 'entity' && n.entity.name === name)));
    const acmeEntity = await acmeId, boEntity = await boId;

    const acme = await w.create({ kind: 'org', name: 'ACME SL' });
    expect(acme.id).toBe(acmeEntity?.kind === 'entity' && acmeEntity.entity.id);
    const bo = await w.create({ name: 'Bosse Ek', emails: [{ address: 'bo@ek.se' }] });
    expect(bo.id).toBe(boEntity?.kind === 'entity' && boEntity.entity.id);
    expect(await w.get(acme.id)).toMatchObject({ documents: 1 });

    // The entity reads as the contact now: accepted, under the name on the card.
    const read = await w.owner.scope.invoke<{ entity: GraphEntity }>('drive/graph-entity', { entityId: acme.id });
    expect(read.entity).toMatchObject({ name: 'ACME SL', status: 'accepted', type: 'Organization' });

    // Named explicitly: refused when it already is a contact or is another kind.
    await expect(w.create({ name: 'Acme again', entityId: acme.id })).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(w.create({ kind: 'org', name: 'Acme again', entityId: acme.id })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('is still found by the name it had before a rename', async () => {
    const w = await world();
    const anna = await w.create({ name: 'Anna Svensson' });
    await w.update(anna.id, anna.revision, { name: 'Anna Berg' });
    const file = await w.upload('old-letter.pdf');
    // A bare mention shows no one in Memory (main since #417): the document says something about them.
    await w.record(file, {
      entities: [{ ref: 'p', type: 'Person', name: 'anna svensson' }],
      claims: [{ subject: 'p', predicate: 'telephone', object: { value: '+46 70 111 11 11' } }],
    });
    expect(entityIds(await w.claims(file.id))).toEqual(new Set([anna.id]));
    const entities = await w.owner.scope.invoke<{ entities: { entity: GraphEntity }[] }>('drive/graph-entities', {});
    expect(entities.entities.map((e) => e.entity.name)).toEqual(['Anna Berg']);
  });

  it('keeps the contact in a merge, whichever was picked, and never merges two contacts', async () => {
    const w = await world();
    const anna = await w.create({ name: 'Anna Svensson' });
    const file = await w.upload('note.pdf');
    await w.record(file, {
      entities: [{ ref: 'p', type: 'Person', name: 'Annie S.' }, { ref: 'q', type: 'Person', name: 'Bo Ek' }],
      claims: [
        { subject: 'p', predicate: 'telephone', object: { value: '+46 70 111 11 11' } },
        { subject: 'q', predicate: 'telephone', object: { value: '+46 70 222 22 22' } },
      ],
    });
    const found = await w.owner.scope.invoke<{ entities: { entity: GraphEntity }[] }>('drive/graph-entities', {});
    const annie = found.entities.find((e) => e.entity.name === 'Annie S.')!.entity;

    const merged = await w.owner.scope.invoke<{ entity: GraphEntity }>('drive/merge-graph-entities', { entityId: annie.id, mergeIds: [anna.id] });
    expect(merged.entity.id).toBe(anna.id);
    expect(entityIds(await w.claims(file.id)).has(anna.id)).toBe(true);

    const bo = await w.create({ name: 'Bo Ek' });
    await expect(w.owner.scope.invoke('drive/merge-graph-entities', { entityId: anna.id, mergeIds: [bo.id] }))
      .rejects.toMatchObject({ code: 'validation_failed' });
  });

  it('comes back on its id when made again after being removed', async () => {
    const w = await world();
    const anna = await w.create({ name: 'Anna Svensson' });
    await w.owner.scope.invoke('drive/delete-contact', { contactId: anna.id });
    const again = await w.create({ name: 'Anna Svensson', emails: [{ address: 'anna@new.se' }] });
    expect(again.id).toBe(anna.id);
    expect(again.revision).toBeGreaterThan(anna.revision);
    expect(again.emails).toEqual([{ address: 'anna@new.se', label: 'other' }]);
  });
});

describe('a contact beside what Memory learned since', () => {
  const entityNamed = (claims: GraphClaim[], name: string) =>
    claims.flatMap((c) => [c.subject, c.object]).flatMap((n) => (n.kind === 'entity' && n.entity.name === name ? [n.entity.id] : []))[0];

  it('gives way to a tax id a person confirmed: an email can be shared, a tax id has one holder', async () => {
    const w = await world();
    const first = await w.upload('invoice-1.pdf');
    await w.record(first, {
      entities: [{ ref: 'o', type: 'Organization', name: 'Acme SL' }],
      claims: [{ subject: 'o', predicate: 'vatID', object: { value: 'ESB58818501' } }],
    });
    await w.accept(first.id, (await w.claims(first.id)).map((c) => c.id));
    const acme = entityNamed(await w.claims(first.id), 'Acme SL')!;
    // The gestoría's shared inbox is on another organisation's card.
    const agency = await w.create({ kind: 'org', name: 'Gestoría Norte', emails: [{ address: 'facturas@norte.es' }] });

    const second = await w.upload('invoice-2.pdf');
    await w.record(second, {
      entities: [{ ref: 'o', type: 'Organization', name: 'Acme SL' }],
      claims: [
        { subject: 'o', predicate: 'vatID', object: { value: 'ESB58818501' } },
        { subject: 'o', predicate: 'email', object: { value: 'facturas@norte.es' } },
      ],
    });
    expect(entityIds(await w.claims(second.id))).toEqual(new Set([acme]));
    expect(await w.get(agency.id)).toMatchObject({ documents: 0 });
  });

  it('is not removed from Memory behind the address book, and does not bring back one Memory removed', async () => {
    const w = await world();
    const anna = await w.create({ name: 'Anna Svensson' });
    const view = await w.owner.scope.invoke<{ removalToken: string }>('drive/graph-entity', { entityId: anna.id, profile: true });
    await expect(w.owner.scope.invoke('drive/remove-graph-entity', { entityId: anna.id, expected: view.removalToken }))
      .rejects.toMatchObject({ code: 'validation_failed' });

    const file = await w.upload('letter.pdf');
    await w.record(file, {
      entities: [{ ref: 'p', type: 'Person', name: 'Bo Ek' }],
      claims: [{ subject: 'p', predicate: 'telephone', object: { value: '+46 70 222 22 22' } }],
    });
    await w.accept(file.id, (await w.claims(file.id)).map((c) => c.id));
    const bo = entityNamed(await w.claims(file.id), 'Bo Ek')!;
    const profile = await w.owner.scope.invoke<{ removalToken: string }>('drive/graph-entity', { entityId: bo, profile: true });
    await w.owner.scope.invoke('drive/remove-graph-entity', { entityId: bo, expected: profile.removalToken });
    // Removed from Memory: a card by the same name is someone new, and naming it by id finds nothing.
    expect((await w.create({ name: 'Bo Ek' })).id).not.toBe(bo);
    await expect(w.create({ name: 'Bo Ek', entityId: bo })).rejects.toMatchObject({ code: 'not_found' });
    await expect(w.create({ name: 'Nobody', entityId: 'no-such-entity' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('is kept by a merge that names its ids strictly', async () => {
    const w = await world();
    const anna = await w.create({ name: 'Anna Svensson' });
    const file = await w.upload('note.pdf');
    await w.record(file, {
      entities: [{ ref: 'p', type: 'Person', name: 'Annie S.' }],
      claims: [{ subject: 'p', predicate: 'telephone', object: { value: '+46 70 111 11 11' } }],
    });
    const annie = entityNamed(await w.claims(file.id), 'Annie S.')!;
    const merged = await w.owner.scope.invoke<{ entity: GraphEntity }>('drive/merge-graph-entities',
      { entityId: annie, mergeIds: [anna.id], strictIds: true });
    expect(merged.entity).toMatchObject({ id: anna.id, name: 'Anna Svensson' });
    // The other name now finds the contact, as a merge's names always do.
    const later = await w.upload('later.pdf');
    await w.record(later, {
      entities: [{ ref: 'p', type: 'Person', name: 'Annie S.' }],
      claims: [{ subject: 'p', predicate: 'telephone', object: { value: '+46 70 333 33 33' } }],
    });
    expect(entityIds(await w.claims(later.id))).toEqual(new Set([anna.id]));
  });

  it('lets a contact email win over the exact name a tax id nobody holds falls back to', async () => {
    const w = await world();
    const first = await w.upload('invoice-1.pdf');
    await w.record(first, {
      entities: [{ ref: 'o', type: 'Organization', name: 'Acme SL' }],
      claims: [{ subject: 'o', predicate: 'telephone', object: { value: '+34 600 000 000' } }],
    });
    const acme = entityNamed(await w.claims(first.id), 'Acme SL')!;
    const agency = await w.create({ kind: 'org', name: 'Gestoría Norte', emails: [{ address: 'shared@norte.es' }] });
    const second = await w.upload('invoice-2.pdf');
    await w.record(second, {
      entities: [{ ref: 'o', type: 'Organization', name: 'Acme SL' }],
      claims: [
        { subject: 'o', predicate: 'vatID', object: { value: 'ESB58818501' } },
        { subject: 'o', predicate: 'email', object: { value: 'shared@norte.es' } },
      ],
    });
    expect(entityIds(await w.claims(second.id))).toEqual(new Set([agency.id]));
    expect(acme).not.toBe(agency.id);
  });
});

describe('what a contact input accepts', () => {
  it('stores an email, not a mailto: link, and keeps mobile for phones only', async () => {
    const w = await world();
    const anna = await w.create({ name: 'Anna', emails: [{ address: 'MAILTO:Anna@Acme.se', label: 'work' }] });
    expect(anna.emails).toEqual([{ address: 'Anna@Acme.se', label: 'work' }]);
    expect(JSON.stringify(anna.card)).not.toMatch(/mailto/i);
    await expect(w.create({ name: 'Bo', emails: [{ address: 'bo@ek.se', label: 'mobile' }] })).rejects.toBeTruthy();
    await expect(w.create({ name: 'Bo', urls: [{ uri: 'https://ek.se', label: 'mobile' }] })).rejects.toBeTruthy();
    expect((await w.create({ name: 'Bo', phones: [{ number: '+46 70 1', label: 'mobile' }] })).phones).toEqual([{ number: '+46 70 1', label: 'mobile' }]);
  });

  it('refuses a search longer than it can apply instead of dropping words', async () => {
    const w = await world();
    await w.create({ name: 'a b c d e f g h' });
    expect((await w.list('a b c d e f g h')).contacts).toHaveLength(1);
    await expect(w.list('a b c d e f g h missing')).rejects.toBeTruthy();
  });
});
