import { describe, expect, it, vi } from 'vitest';
import { Space } from '../data';
import { ApiError } from '../api.generated';
import {
  birthdayText,
  contacts,
  createOf,
  emptyForm,
  formOf,
  found,
  initials,
  nameOf,
  patchOf,
  problems,
  restoreDraft,
  shown,
  splitName,
  subline,
  unchanged,
  type Contact,
} from './model';

const card = (over: Partial<Contact> = {}): Contact => ({
  id: 'c1', kind: 'individual', name: 'Ada Green', givenName: 'Ada', surname: 'Green', organization: 'Maple Studio', title: 'Designer',
  emails: [{ address: 'ada@maple.example', label: 'work' }], phones: [{ number: '+34 600 111 222', label: 'mobile' }],
  addresses: [{ full: 'Carrer Gran 1\n08001 Barcelona', label: 'home' }], urls: [], birthday: '1990-04-23', notes: 'Met at the fair.', card: {},
  createdAt: '2026-12-01T10:00:00Z', createdBy: 'p1', updatedAt: '2026-12-01T10:00:00Z', updatedBy: 'p1', revision: 1, ...over,
});
const entry = (contact: Contact, name = 'Home') => ({ space: { site: { name } }, contact });

describe('finding and ordering', () => {
  it('finds every word, whatever the case and accents', () => {
    const c = card({ name: 'Åsa Lindström', organization: 'Café Norte' });
    expect(found(c, 'asa lindstrom')).toBe(true);
    expect(found(c, 'CAFE norte')).toBe(true);
    expect(found(c, 'asa zebra')).toBe(false);
    expect(found(c, '   ')).toBe(true);
  });
  it('finds a phone number and an email', () => {
    expect(found(card(), '600 111')).toBe(true);
    expect(found(card(), 'ada@maple')).toBe(true);
  });
  it('narrows to people or organisations and orders by name, then by what changed last', () => {
    const rows = [
      entry(card({ id: 'a', name: 'Zed', updatedAt: '2026-12-03T00:00:00Z' })),
      entry(card({ id: 'b', name: 'Maple Studio', kind: 'org', updatedAt: '2026-12-01T00:00:00Z' })),
      entry(card({ id: 'c', name: 'åke', updatedAt: '2026-12-02T00:00:00Z' })),
    ];
    expect(shown(rows, '', 'all', 'name').map((e) => e.contact.id)).toEqual(['c', 'b', 'a']);
    expect(shown(rows, '', 'org', 'name').map((e) => e.contact.id)).toEqual(['b']);
    expect(shown(rows, '', 'all', 'recent').map((e) => e.contact.id)).toEqual(['a', 'c', 'b']);
  });
  it('writes initials, a birthday with and without a year, and the line under a name', () => {
    expect(initials('Ada Green')).toBe('AG');
    expect(initials('  ')).toBe('?');
    expect(birthdayText('1990-04-23', 'en')).toBe('April 23, 1990');
    expect(birthdayText('--04-23', 'en')).toBe('April 23');
    expect(birthdayText(null)).toBe('');
    expect(subline(card())).toBe('Designer · Maple Studio');
    expect(subline(card({ title: '', organization: '' }))).toBe('ada@maple.example');
  });
});

describe('the form', () => {
  it('reads a name typed whole as first and last name', () => {
    expect(splitName('Ada Maria Green')).toEqual({ given: 'Ada Maria', surname: 'Green' });
    expect(splitName('Ada')).toEqual({ given: 'Ada', surname: '' });
    expect(formOf(card({ givenName: '', surname: '' })).givenName).toBe('Ada');
  });
  it('asks for a name, a real email and phone, and a real birthday', () => {
    expect(problems(emptyForm())).toEqual(['A person needs a first or last name.']);
    expect(problems(emptyForm('org'))).toEqual(['An organisation needs a name.']);
    const f = { ...formOf(card()), emails: [{ address: 'nope', label: 'work' as const }], phones: [{ number: 'abc', label: 'home' as const }], birthday: '1990-02-31' };
    expect(problems(f)).toHaveLength(3);
    expect(problems(formOf(card()))).toEqual([]);
  });
  it('makes a new contact from the filled fields only', () => {
    const f = { ...emptyForm(), givenName: ' Ada ', surname: 'Green', emails: [{ address: ' ada@x.example ', label: 'work' as const }, { address: ' ', label: 'home' as const }] };
    expect(nameOf(f)).toBe('Ada Green');
    expect(createOf(f, 'e1')).toEqual({
      kind: 'individual', name: 'Ada Green', givenName: 'Ada', surname: 'Green', emails: [{ address: 'ada@x.example', label: 'work' }], entityId: 'e1',
    });
    expect(createOf({ ...emptyForm('org'), name: 'Maple' })).toEqual({ kind: 'org', name: 'Maple' });
  });
  it('sends only what changed, and clears with empty values', () => {
    const was = card();
    expect(unchanged(patchOf(formOf(was), was))).toBe(true);
    const f = { ...formOf(was), title: '', notes: 'New', birthday: '', phones: [], surname: 'Greene' };
    expect(patchOf(f, was)).toEqual({ givenName: 'Ada', surname: 'Greene', name: 'Ada Greene', title: '', notes: 'New', birthday: null, phones: [] });
  });
  it('changes an organisation by its one name', () => {
    const was = card({ kind: 'org', name: 'Maple', givenName: '', surname: '' });
    expect(patchOf({ ...formOf(was), name: 'Maple Studio' }, was).name).toBe('Maple Studio');
  });
  it('puts back a deleted card with mobile kept to phones', () => {
    const draft = restoreDraft(card({ emails: [{ address: 'a@b.example', label: 'mobile' }] }));
    expect(draft.emails).toEqual([{ address: 'a@b.example', label: 'other' }]);
    expect(draft.phones).toEqual([{ number: '+34 600 111 222', label: 'mobile' }]);
  });
});

const space = () => new Space({ slug: 'home', name: 'Home' } as never);
const answer = (api: Record<string, unknown>, s: Space) => vi.spyOn(s, 'client').mockReturnValue(api as never);
const never = () => new Promise<never>(() => {});

describe('what was asked is drawn over the list', () => {
  it('shows a new contact, an edit and a delete at once, and an edit that was refused is not drawn', async () => {
    const s = space();
    answer({ createContact: never, updateContact: never, deleteContact: never }, s);
    const q = contacts(s);
    const rows = [card(), card({ id: 'c2', name: 'Bo Brown', givenName: 'Bo', surname: 'Brown' })];
    void q.send({ id: 'new1', key: 'k1', title: 'Add', create: { name: 'Cy Cole', givenName: 'Cy', surname: 'Cole' } });
    void q.send({ id: 'c1', key: 'k2', title: 'Save', update: { contactId: 'c1', revision: 1, title: 'Lead', givenName: 'Adah', surname: 'Green' } });
    void q.send({ id: 'c2', key: 'k3', title: 'Delete', remove: { contactId: 'c2', revision: 1 }, was: rows[1] });
    const out = q.view(rows, 0, 'p1');
    expect(out.map((c) => c.name).sort()).toEqual(['Adah Green', 'Cy Cole']);
    expect(out.find((c) => c.id === 'c1')!.title).toBe('Lead');
    expect(q.isSaving('c1')).toBe(true);
    q.pending.set('c1', { ...q.pending.get('c1')!, error: 'Changed elsewhere.', refusal: 409 });
    expect(q.view(rows, 0, 'p1').find((c) => c.id === 'c1')!.title).toBe('Designer');
  });

  it('keeps what the server answered until a read newer than the save has it', async () => {
    const s = space();
    const made = card({ id: 'real', name: 'Cy Cole', revision: 1 });
    answer({ createContact: async () => made }, s);
    const q = contacts(s);
    await q.send({ id: 'new1', key: 'k', title: 'Add', create: { name: 'Cy Cole' } });
    expect(q.pending.size).toBe(0);
    // A read from before the save does not have it; the answer stands in, once.
    expect(q.view([], 0, 'p1').map((c) => c.id)).toEqual(['real']);
    // A read taken after has it: the answer is let go.
    expect(q.view([made], s.saveVersion, 'p1').map((c) => c.id)).toEqual(['real']);
    expect(q.view([], s.saveVersion, 'p1')).toEqual([]);
  });

  it('gives each reader the answer until its own read has the save, however far another is', async () => {
    const s = space();
    const made = card({ id: 'real', name: 'Cy Cole' });
    answer({ createContact: async () => made, deleteContact: async () => ({ ok: true }) }, s);
    const q = contacts(s);
    await q.send({ id: 'n', key: 'k', title: 'Add', create: { name: 'Cy Cole' } });
    await q.send({ id: 'c1', key: 'k2', title: 'Delete', remove: { contactId: 'c1', revision: 1 }, was: card() });
    // One reader is past both saves; the other read before them.
    expect(q.view([made], s.saveVersion, 'p1').map((c) => c.id)).toEqual(['real']);
    expect(q.view([card()], 0, 'p1').map((c) => c.id)).toEqual(['real']);
  });

  it('keeps a deleted contact off the list, and offers it back once the server has deleted it', async () => {
    const s = space();
    let release = () => {};
    answer({ deleteContact: () => new Promise<{ ok: true }>((r) => (release = () => r({ ok: true }))) }, s);
    const q = contacts(s);
    const was = card();
    const sent = q.send({ id: 'c1', key: 'k', title: 'Delete', remove: { contactId: 'c1', revision: 1 }, was });
    expect(q.undoable.has('c1')).toBe(false);
    release();
    await sent;
    expect(q.undoable.get('c1')).toEqual(was);
    expect(q.view([was], 0, 'p1')).toEqual([]);
  });

  it('puts a card back on its own entity, or as a new one when that entity cannot be seen', async () => {
    const s = space();
    const createContact = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(404, 'entity not found', {}))
      .mockResolvedValueOnce(card({ id: 'fresh' }));
    answer({ createContact }, s);
    const q = contacts(s);
    const was = card();
    q.undoable.set(was.id, was);
    await q.send({ id: 'r1', key: 'k', title: 'Restore', create: { ...restoreDraft(was), entityId: was.id }, was });
    expect(createContact).toHaveBeenCalledTimes(2);
    expect(createContact.mock.calls[0]![0].entityId).toBe('c1');
    expect(createContact.mock.calls[1]![0].entityId).toBeUndefined();
    expect(q.undoable.size).toBe(0);
  });
});
