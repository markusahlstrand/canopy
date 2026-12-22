import { MAX_CONTACT_ENTRIES, isBirthday, searchFold } from '@canopy/scope-drive/spec/model';
import { ApiError, type DriveClient } from '../api.generated';
import { Queue, type Change as Base, type Space } from '../data';

type Listed = Awaited<ReturnType<DriveClient['listContacts']>>;
export type Contact = Listed['contacts'][number];
export type Kind = Contact['kind'];
export type Draft = Parameters<DriveClient['createContact']>[0];
export type Patch = Omit<Parameters<DriveClient['updateContact']>[0], 'contactId' | 'revision'>;

/** What goes to the server for one change. Only one of the three is set. */
export type Change = Base & {
  create?: Draft;
  update?: Patch & { contactId: string; revision: number };
  remove?: { contactId: string; revision: number };
  /** The card as it was, for putting it back after a delete. */
  was?: Contact;
};

/** A contact in the list, with the space it belongs to. */
export type Entry<S = Space> = { space: S; contact: Contact; saving?: boolean };

export const NO_NAME = 'Unnamed';
export const LABELS = ['home', 'work', 'other'] as const;
export const PHONE_LABELS = ['home', 'work', 'mobile', 'other'] as const;
export type Label = 'home' | 'work' | 'mobile' | 'other';

export function contacts(space: Space) {
  return space.queue('contacts', () => new ContactSpace(space));
}

/** Put back what a delete took: the same fields, on the same Memory entity when it is still there. */
export function restoreDraft(was: Contact): Draft {
  return {
    kind: was.kind,
    name: was.name,
    givenName: was.givenName,
    surname: was.surname,
    organization: was.organization,
    title: was.title,
    emails: was.emails.map(({ address, label }) => ({ address, label: label === 'mobile' ? 'other' : label })),
    phones: was.phones,
    addresses: was.addresses.map(({ full, label }) => ({ full, label: label === 'mobile' ? 'other' : label })),
    urls: was.urls.map(({ uri, label }) => ({ uri, label: label === 'mobile' ? 'other' : label })),
    birthday: was.birthday,
    notes: was.notes,
  };
}

/** What the person sees of a change before the server has it. */
export function drawn(was: Contact | undefined, change: Change, me: string): Contact | undefined {
  const now = new Date().toISOString();
  if (change.create) {
    const c = change.create;
    const kind = c.kind ?? 'individual';
    const name = c.name?.trim() || [c.givenName, c.surname].filter(Boolean).join(' ').trim();
    return {
      id: change.id,
      kind,
      name,
      givenName: c.givenName ?? '',
      surname: c.surname ?? '',
      organization: c.organization ?? '',
      title: c.title ?? '',
      emails: (c.emails ?? []).map((e) => ({ address: e.address, label: e.label ?? 'other' })),
      phones: (c.phones ?? []).map((p) => ({ number: p.number, label: p.label ?? 'other' })),
      addresses: (c.addresses ?? []).map((a) => ({ full: a.full, label: a.label ?? 'other' })),
      urls: (c.urls ?? []).map((u) => ({ uri: u.uri, label: u.label ?? 'other' })),
      birthday: c.birthday ?? null,
      notes: c.notes ?? '',
      card: {},
      createdAt: now,
      createdBy: me,
      updatedAt: now,
      updatedBy: me,
      revision: 0,
    };
  }
  if (!was || !change.update) return was;
  const { contactId: _id, revision: _revision, ...patch } = change.update;
  const next: Contact = { ...was, updatedAt: now };
  const set = <K extends keyof Contact>(key: K, value: Contact[K] | undefined) => {
    if (value !== undefined) next[key] = value;
  };
  set('givenName', patch.givenName);
  set('surname', patch.surname);
  set('organization', patch.organization);
  set('title', patch.title);
  set('notes', patch.notes);
  set('birthday', patch.birthday);
  set('name', patch.name);
  if (patch.emails) next.emails = patch.emails.map((e) => ({ address: e.address, label: e.label ?? 'other' }));
  if (patch.phones) next.phones = patch.phones.map((p) => ({ number: p.number, label: p.label ?? 'other' }));
  if (patch.addresses) next.addresses = patch.addresses.map((a) => ({ full: a.full, label: a.label ?? 'other' }));
  if (patch.urls) next.urls = patch.urls.map((u) => ({ uri: u.uri, label: u.label ?? 'other' }));
  if (patch.name === undefined && (patch.givenName !== undefined || patch.surname !== undefined)) {
    next.name = [next.givenName, next.surname].filter(Boolean).join(' ') || was.name;
  }
  return next;
}

export class ContactSpace extends Queue<Change> {
  /** What the server last answered for a change of ours, until a read newer than the save has it too. `null`: it is gone. */
  private confirmed = new Map<string, { version: number; at: number; contact: Contact | null }>();
  /** A delete that was done and can still be undone, by contact id. */
  readonly undoable = new Map<string, Contact>();
  constructor(space: Space) {
    super(space, async (api, change) => {
      // Taken after the write: Queue counts the save right after this returns, and another may have finished meanwhile.
      const version = () => space.saveVersion + 1;
      if (change.create) {
        let made: Contact;
        try {
          made = await api.createContact(change.create);
        } catch (error) {
          // A card put back after a delete keeps its Memory entity when it can see it, and otherwise is made as new.
          if (!(change.was && error instanceof ApiError && error.status === 404 && change.create.entityId)) throw error;
          made = await api.createContact({ ...change.create, entityId: undefined });
        }
        const v = version();
        this.confirmed.set(change.id, { version: v, at: Date.now(), contact: null });
        this.confirmed.set(made.id, { version: v, at: Date.now(), contact: made });
        if (change.was) this.undoable.delete(change.was.id);
      } else if (change.update) {
        const { contactId, ...rest } = change.update;
        const made = await api.updateContact({ contactId, ...rest });
        this.confirmed.set(contactId, { version: version(), at: Date.now(), contact: made });
      } else if (change.remove) {
        await api.deleteContact({ contactId: change.remove.contactId });
        this.confirmed.set(change.remove.contactId, { version: version(), at: Date.now(), contact: null });
        if (change.was) this.undoable.set(change.was.id, change.was);
      }
    });
  }
  /** What the read answered, with what has been saved since and what is being saved drawn over it. */
  view(rows: Contact[], asOf: number | undefined, me: string): Contact[] {
    const byId = new Map(rows.map((c) => [c.id, c]));
    for (const [id, { version, at, contact }] of this.confirmed) {
      // Readers catch up one by one: each is given the answer only until its own read has the save.
      // They are let go after a while, not when one reader is past them.
      if (Date.now() - at > 5 * 60_000) this.confirmed.delete(id);
      else if (asOf !== undefined && version <= asOf) continue;
      else if (contact) byId.set(id, contact);
      else byId.delete(id);
    }
    for (const change of this.optimistic) {
      if (change.create) {
        const made = drawn(undefined, change, me);
        if (made) byId.set(change.id, made);
      } else if (change.update) {
        const row = byId.get(change.update.contactId);
        const next = row && drawn(row, change, me);
        if (next) byId.set(row.id, next);
      } else if (change.remove) {
        byId.delete(change.remove.contactId);
      }
    }
    return [...byId.values()];
  }
  /** Is this contact only drawn, not yet kept by the server? */
  isSaving(id: string) {
    return this.pending.has(id) || this.optimistic.some((c) => c.id === id || c.update?.contactId === id);
  }
}

/* ── finding and ordering ───────────────────────────────────────────────── */

export type Order = 'name' | 'recent';
export type Show = 'all' | Kind;

/** The words a search looks in, folded as the server folds them. */
export function haystack(c: Contact) {
  return searchFold(
    [c.name, c.organization, c.title, ...c.emails.map((e) => e.address), ...c.phones.map((p) => p.number), ...c.addresses.map((a) => a.full)].join(' '),
  );
}
/** Every word typed is somewhere in the contact, whatever case and accents. */
export function found(c: Contact, query: string) {
  const words = searchFold(query).split(' ').filter(Boolean);
  if (!words.length) return true;
  const text = haystack(c);
  return words.every((w) => text.includes(w));
}
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
export function shown<S extends { site: { name: string } }>(entries: Entry<S>[], query: string, show: Show, order: Order): Entry<S>[] {
  const list = entries.filter((e) => (show === 'all' || e.contact.kind === show) && found(e.contact, query));
  return list.sort((a, b) => {
    if (order === 'recent' && a.contact.updatedAt !== b.contact.updatedAt) return a.contact.updatedAt < b.contact.updatedAt ? 1 : -1;
    return (
      collator.compare(a.contact.name || NO_NAME, b.contact.name || NO_NAME) ||
      collator.compare(a.space.site.name, b.space.site.name) ||
      (a.contact.id < b.contact.id ? -1 : 1)
    );
  });
}
/** Two letters for a round badge. */
export function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  const first = [...parts[0]!][0]!;
  const last = parts.length > 1 ? [...parts[parts.length - 1]!][0]! : '';
  return (first + last).toLocaleUpperCase();
}
/** The birthday as a person writes it. A date without a year has none. */
export function birthdayText(value: string | null, locale?: string) {
  if (!value) return '';
  const year = !value.startsWith('--');
  const [y, m, d] = value.startsWith('--') ? [2000, ...value.slice(2).split('-').map(Number)] : value.split('-').map(Number);
  const date = new Date(Date.UTC(y!, m! - 1, d!));
  return date.toLocaleDateString(locale, { timeZone: 'UTC', day: 'numeric', month: 'long', ...(year ? { year: 'numeric' } : {}) });
}
/** The line under a name in the list: organisation and title, else the first email or phone. */
export function subline(c: Contact) {
  const work = [c.title, c.organization].filter(Boolean).join(' · ');
  return work || c.emails[0]?.address || c.phones[0]?.number || '';
}

/* ── the form ───────────────────────────────────────────────────────────── */

type Row<K extends string> = { [P in K]: string } & { label: Label };
export type Form = {
  kind: Kind;
  name: string;
  givenName: string;
  surname: string;
  organization: string;
  title: string;
  emails: Row<'address'>[];
  phones: Row<'number'>[];
  addresses: Row<'full'>[];
  urls: Row<'uri'>[];
  birthday: string;
  notes: string;
};
export const emptyForm = (kind: Kind = 'individual', name = ''): Form => {
  const parts = kind === 'individual' ? splitName(name) : { given: '', surname: '' };
  return { kind, name: kind === 'org' ? name : '', givenName: parts.given, surname: parts.surname, organization: '', title: '', emails: [], phones: [], addresses: [], urls: [], birthday: '', notes: '' };
};
/** A name typed whole, read as first name and the rest. */
export function splitName(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return { given: words[0] ?? '', surname: '' };
  return { given: words.slice(0, -1).join(' '), surname: words[words.length - 1]! };
}
export function formOf(c: Contact): Form {
  const parts = c.kind === 'individual' && !c.givenName && !c.surname ? splitName(c.name) : { given: c.givenName, surname: c.surname };
  return {
    kind: c.kind,
    name: c.kind === 'org' ? c.name : '',
    givenName: parts.given,
    surname: parts.surname,
    organization: c.organization,
    title: c.title,
    emails: c.emails.map((e) => ({ ...e })),
    phones: c.phones.map((p) => ({ ...p })),
    addresses: c.addresses.map((a) => ({ ...a })),
    urls: c.urls.map((u) => ({ ...u })),
    birthday: c.birthday ?? '',
    notes: c.notes,
  };
}
const clean = <T extends { label: Label }>(rows: T[], main: keyof T) =>
  rows.map((r) => ({ ...r, [main]: String(r[main]).trim() })).filter((r) => r[main as keyof typeof r]);
const entries = (f: Form) => ({
  emails: clean(f.emails, 'address').map((e) => ({ address: e.address, label: e.label === 'mobile' ? 'other' : e.label })) as NonNullable<Draft['emails']>,
  phones: clean(f.phones, 'number').map((p) => ({ number: p.number, label: p.label })) as NonNullable<Draft['phones']>,
  addresses: clean(f.addresses, 'full').map((a) => ({ full: a.full, label: a.label === 'mobile' ? 'other' : a.label })) as NonNullable<Draft['addresses']>,
  urls: clean(f.urls, 'uri').map((u) => ({ uri: u.uri, label: u.label === 'mobile' ? 'other' : u.label })) as NonNullable<Draft['urls']>,
});
/** The name a form gives its contact. */
export const nameOf = (f: Form) => (f.kind === 'org' ? f.name.trim() : [f.givenName.trim(), f.surname.trim()].filter(Boolean).join(' '));

/** What is wrong with the form, as the server would refuse it: said before anything is sent. */
export function problems(f: Form): string[] {
  const out: string[] = [];
  if (!nameOf(f)) out.push(f.kind === 'org' ? 'An organisation needs a name.' : 'A person needs a first or last name.');
  const e = entries(f);
  for (const { address } of e.emails) if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address.replace(/^mailto:/i, ''))) out.push(`“${address}” is not an email address.`);
  for (const { number } of e.phones) if (!/\d/.test(number)) out.push(`“${number}” is not a phone number.`);
  for (const key of ['emails', 'phones', 'addresses', 'urls'] as const)
    if (f[key].length > MAX_CONTACT_ENTRIES) out.push(`At most ${MAX_CONTACT_ENTRIES} of each.`);
  if (f.birthday.trim() && !isBirthday(f.birthday.trim())) out.push('Write the birthday as YYYY-MM-DD, or --MM-DD without a year.');
  return [...new Set(out)];
}
/** The form a refused new contact is corrected in. */
export function formOfDraft(d: Draft): Form {
  const kind = d.kind ?? 'individual';
  const base = emptyForm(kind);
  const given = d.givenName ?? (kind === 'individual' && d.name && d.surname === undefined ? splitName(d.name).given : '');
  const surname = d.surname ?? (kind === 'individual' && d.name && d.givenName === undefined ? splitName(d.name).surname : '');
  return {
    ...base,
    name: kind === 'org' ? (d.name ?? '') : '',
    givenName: given,
    surname,
    organization: d.organization ?? '',
    title: d.title ?? '',
    emails: (d.emails ?? []).map((e) => ({ address: e.address, label: e.label ?? 'other' })),
    phones: (d.phones ?? []).map((p) => ({ number: p.number, label: p.label ?? 'other' })),
    addresses: (d.addresses ?? []).map((a) => ({ full: a.full, label: a.label ?? 'other' })),
    urls: (d.urls ?? []).map((u) => ({ uri: u.uri, label: u.label ?? 'other' })),
    birthday: d.birthday ?? '',
    notes: d.notes ?? '',
  };
}
/** A new contact, from a form. `entityId` ties it to someone Memory already knows. */
export function createOf(f: Form, entityId?: string): Draft {
  const e = entries(f);
  return {
    kind: f.kind,
    ...(f.kind === 'org' ? { name: f.name.trim() } : { name: nameOf(f), givenName: f.givenName.trim(), surname: f.surname.trim() }),
    ...(f.organization.trim() && { organization: f.organization.trim() }),
    ...(f.title.trim() && { title: f.title.trim() }),
    ...(e.emails.length && { emails: e.emails }),
    ...(e.phones.length && { phones: e.phones }),
    ...(e.addresses.length && { addresses: e.addresses }),
    ...(e.urls.length && { urls: e.urls }),
    ...(f.birthday.trim() && { birthday: f.birthday.trim() }),
    ...(f.notes.trim() && { notes: f.notes }),
    ...(entityId && { entityId }),
  };
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** Only what the person changed: a field left out stays as it is on the card, and an empty one clears it. */
export function patchOf(f: Form, was: Contact): Patch {
  const e = entries(f);
  const patch: Patch = {};
  const before = formOf(was);
  if (f.kind === 'org') {
    if (f.name.trim() !== was.name) patch.name = f.name.trim();
  } else if (f.givenName.trim() !== before.givenName.trim() || f.surname.trim() !== before.surname.trim()) {
    patch.givenName = f.givenName.trim();
    patch.surname = f.surname.trim();
    patch.name = nameOf(f);
  }
  if (f.organization.trim() !== was.organization) patch.organization = f.organization.trim();
  if (f.title.trim() !== was.title) patch.title = f.title.trim();
  const old = entries(before);
  if (!same(e.emails, old.emails)) patch.emails = e.emails;
  if (!same(e.phones, old.phones)) patch.phones = e.phones;
  if (!same(e.addresses, old.addresses)) patch.addresses = e.addresses;
  if (!same(e.urls, old.urls)) patch.urls = e.urls;
  if ((f.birthday.trim() || null) !== was.birthday) patch.birthday = f.birthday.trim() || null;
  if (f.notes !== was.notes) patch.notes = f.notes;
  return patch;
}
export const unchanged = (patch: Patch) => !Object.keys(patch).length;
