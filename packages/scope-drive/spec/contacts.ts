/**
 * A space's contacts: the people and organisations it keeps an address book of.
 *
 * Stored as JSContact (RFC 9553), the JSON sibling of the JSCalendar the tasks and calendar are
 * shaped after. The full card is kept as it was written, and the flat shape a list or form reads
 * (`contact`) is projected from it. So a vCard (RFC 6350) import or a CardDAV sync later converts
 * by RFC 9555 into the one stored shape, and a card property this app does not edit (a photo, a
 * nickname, a second organisation) is carried through an edit untouched: an update rewrites only
 * the properties it was sent.
 *
 * A contact IS an entity of the space's graph: the contact's id is the graph entity's id, an
 * `individual` a `Person` and an `org` an `Organization`. The graph never keeps a second identity
 * for someone the space has a card for: a document naming the contact (by email, else by name)
 * lands its claims on the contact's id, and a contact made for someone the documents already name
 * takes that entity's id. That is why `kind` does not change after a contact is made — a person
 * does not become a company under the claims already said about them.
 *
 * Everything here is pure and synchronous, like `ontology.ts`, so the scope and the app read the
 * same rules.
 */
import { z } from '@substrat-run/contracts';
import type { EntityType } from './ontology.js';
import { normalizeValue } from './ontology.js';

/** JSContact's `kind` for the two a space keeps: a person, or an organisation. */
export const CONTACT_KINDS = ['individual', 'org'] as const;
export type ContactKind = (typeof CONTACT_KINDS)[number];

/** The graph type a contact of this kind is. */
export const contactEntityType = (kind: ContactKind): EntityType => (kind === 'org' ? 'Organization' : 'Person');
/** The contact kind a graph entity of this type would be, or null for one that cannot be a contact (a place). */
export const entityContactKind = (type: EntityType): ContactKind | null =>
  type === 'Person' ? 'individual' : type === 'Organization' ? 'org' : null;

/**
 * How an email, phone, address or website is labelled in a form. JSContact says it with
 * `contexts` (`private`, `work`) and, for a phone, `features` (`mobile`); `other` is neither.
 */
export const CONTACT_LABELS = ['home', 'work', 'mobile', 'other'] as const;
export type ContactLabel = (typeof CONTACT_LABELS)[number];

/** How many of each a card holds through this API: an address book, not a CRM. */
export const MAX_CONTACT_ENTRIES = 20;
/** How many words a contact search takes; a longer one is refused rather than cut. */
export const MAX_CONTACT_QUERY_WORDS = 8;

const label = z.enum(CONTACT_LABELS);
/** `mobile` is a phone's feature in JSContact; an email, address or website is home, work or other. */
const entryLabel = z.enum(['home', 'work', 'other']);
const entries = <T extends z.ZodType>(item: T) => z.array(item).max(MAX_CONTACT_ENTRIES);

export const contactEmail = z.object({ address: z.string(), label });
export const contactPhone = z.object({ number: z.string(), label });
export const contactAddress = z.object({ full: z.string(), label });
export const contactUrl = z.object({ uri: z.string(), label });
export type ContactEmail = z.infer<typeof contactEmail>;
export type ContactPhone = z.infer<typeof contactPhone>;
export type ContactAddress = z.infer<typeof contactAddress>;
export type ContactUrl = z.infer<typeof contactUrl>;

/** A birthday with or without its year: `YYYY-MM-DD`, or `--MM-DD` as vCard writes one. */
export function isBirthday(value: string): boolean {
  const m = /^(\d{4}|-)-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const year = m[1] === '-' ? 2000 : Number(m[1]); // a leap year, so 29 February without a year is a day
  const month = Number(m[2]), day = Number(m[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** The flat contact a list and a form read, projected from the stored card. */
export const contact = z.object({
  /** The contact's id, and the id of the graph entity it is. */
  id: z.string(),
  kind: z.enum(CONTACT_KINDS),
  /** What to call them: the card's full name, else its name parts, else its organisation. */
  name: z.string(),
  givenName: z.string(),
  surname: z.string(),
  organization: z.string(),
  title: z.string(),
  emails: z.array(contactEmail),
  phones: z.array(contactPhone),
  addresses: z.array(contactAddress),
  urls: z.array(contactUrl),
  /** `YYYY-MM-DD`, `--MM-DD` without a year, or null. */
  birthday: z.string().nullable(),
  notes: z.string(),
  /** The stored JSContact card, as written: what an export writes and an import replaces. */
  card: z.record(z.string(), z.unknown()),
  createdAt: z.string(), createdBy: z.string(),
  updatedAt: z.string(), updatedBy: z.string(),
  revision: z.number().int(),
});
export type Contact = z.infer<typeof contact>;

/** One contact read on its own: the contact, and how many documents the caller can read name it. */
export const contactDetail = contact.extend({ documents: z.number().int() });
export type ContactDetail = z.infer<typeof contactDetail>;

const text = (max: number) => z.string().trim().max(max);
const emailInput = z.object({
  // A card holds an addr-spec (RFC 9553 §2.3.1): a `mailto:` someone pasted is taken off.
  address: z.string().trim().max(261).transform((v) => v.replace(/^mailto:/i, '').trim())
    .refine((v) => v.length <= 254 && normalizeValue('email', v) !== null, { message: 'an email address' }),
  label: entryLabel.default('other'),
});
const phoneInput = z.object({
  number: z.string().trim().min(1).max(50).refine((v) => /\d/.test(v), { message: 'a phone number' }),
  label: label.default('other'),
});
const addressInput = z.object({ full: z.string().trim().min(1).max(500), label: entryLabel.default('other') });
const urlInput = z.object({ uri: z.string().trim().min(1).max(2000), label: entryLabel.default('other') });

/** What a form or an assistant writes. Each property left out stays as the card has it; an empty one removes it. */
const contactFields = {
  /** The name to show. For a person it may be left out and made from `givenName` and `surname`. */
  name: text(300).optional(),
  givenName: text(200).optional(),
  surname: text(200).optional(),
  organization: text(300).optional(),
  title: text(200).optional(),
  emails: entries(emailInput).optional(),
  phones: entries(phoneInput).optional(),
  addresses: entries(addressInput).optional(),
  urls: entries(urlInput).optional(),
  birthday: z.string().refine(isBirthday, { message: 'a date, as YYYY-MM-DD or --MM-DD' }).nullable().optional(),
  notes: z.string().max(10_000).optional(),
};
export type ContactFields = { [K in keyof typeof contactFields]?: z.input<(typeof contactFields)[K]> };

export const createContactInput = z.object({
  kind: z.enum(CONTACT_KINDS).default('individual'),
  ...contactFields,
  /**
   * The graph entity this contact is: someone the space's documents already name. Left out, the
   * contact still takes the id of an entity it matches (by email, else by name) when there is one.
   */
  entityId: z.string().min(1).max(100).optional(),
});
export const updateContactInput = z.object({ contactId: z.string(), revision: z.number().int(), ...contactFields });
export const listContactsInput = z.object({
  /** Words to find in a name, organisation, email or phone: at most `MAX_CONTACT_QUERY_WORDS`, every one must match. */
  query: z.string().trim().max(200)
    .refine((v) => v.split(/\s+/).filter(Boolean).length <= MAX_CONTACT_QUERY_WORDS, { message: `at most ${MAX_CONTACT_QUERY_WORDS} words` })
    .optional(),
  limit: z.number().int().min(1).max(1000).optional(),
});

/* ── the card ──────────────────────────────────────────────────────────────── */

/** A JSContact card as stored: known properties typed loosely, everything else carried along. */
export type Card = Record<string, unknown>;
type Entries = Record<string, Record<string, unknown>>;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown) => (typeof value === 'string' ? value : '');
/** A card's map of entries (`emails`, `phones`, …) in `pref` order, then by id: the order a form lists them. */
function ordered(map: unknown): [string, Record<string, unknown>][] {
  if (!isObject(map)) return [];
  const rows = Object.entries(map).filter((e): e is [string, Record<string, unknown>] => isObject(e[1]));
  const pref = (v: Record<string, unknown>) => (typeof v.pref === 'number' ? v.pref : 101);
  return rows.sort((a, b) => pref(a[1]) - pref(b[1]) || a[0].localeCompare(b[0], 'en', { numeric: true }));
}
const flag = (map: unknown, key: string) => isObject(map) && map[key] === true;

function labelOf(entry: Record<string, unknown>, phone = false): ContactLabel {
  if (phone && flag(entry.features, 'mobile')) return 'mobile';
  if (flag(entry.contexts, 'work')) return 'work';
  if (flag(entry.contexts, 'private')) return 'home';
  return 'other';
}
/** The `contexts` (and a phone's `features`) a label is written as. */
function labelled(entry: Record<string, unknown>, value: ContactLabel, phone = false): Record<string, unknown> {
  const out = { ...entry };
  delete out.contexts;
  if (value === 'home') out.contexts = { private: true };
  if (value === 'work') out.contexts = { work: true };
  if (phone) {
    const features = isObject(out.features) ? { ...out.features } : {};
    delete features.mobile;
    if (value === 'mobile') features.mobile = true;
    if (Object.keys(features).length) out.features = features; else delete out.features;
  }
  return out;
}

/** The name parts a card's `name.components` holds. */
function nameParts(card: Card): { given: string; surname: string } {
  const components = isObject(card.name) && Array.isArray(card.name.components) ? card.name.components.filter(isObject) : [];
  const part = (kind: string) => components.filter((c) => c.kind === kind).map((c) => str(c.value)).filter(Boolean).join(' ');
  return { given: part('given'), surname: part('surname') };
}

/** What to call a card: its full name, its name parts, or its first organisation. */
export function cardName(card: Card): string {
  const full = isObject(card.name) ? str(card.name.full).trim() : '';
  if (full) return full;
  const { given, surname } = nameParts(card);
  const joined = [given, surname].filter(Boolean).join(' ').trim();
  if (joined) return joined;
  return str(ordered(card.organizations)[0]?.[1].name).trim();
}

function birthdayOf(card: Card): string | null {
  for (const [, a] of ordered(card.anniversaries)) {
    if (a.kind !== 'birth' || !isObject(a.date)) continue;
    const d = a.date;
    if (d['@type'] === 'Timestamp' && typeof d.utc === 'string') return d.utc.slice(0, 10);
    const pad = (n: unknown) => String(n).padStart(2, '0');
    if (typeof d.month !== 'number' || typeof d.day !== 'number') continue;
    const value = `${typeof d.year === 'number' ? String(d.year).padStart(4, '0') : '-'}-${pad(d.month)}-${pad(d.day)}`;
    if (isBirthday(value)) return value;
  }
  return null;
}

/** The flat fields a card reads as. */
export function projectCard(card: Card): Omit<Contact, 'id' | 'card' | 'createdAt' | 'createdBy' | 'updatedAt' | 'updatedBy' | 'revision'> {
  const { given, surname } = nameParts(card);
  return {
    kind: card.kind === 'org' ? 'org' : 'individual',
    name: cardName(card),
    givenName: given, surname,
    organization: str(ordered(card.organizations)[0]?.[1].name),
    title: str(ordered(card.titles)[0]?.[1].name),
    emails: ordered(card.emails).map(([, e]) => ({ address: str(e.address), label: labelOf(e) })).filter((e) => e.address),
    phones: ordered(card.phones).map(([, p]) => ({ number: str(p.number), label: labelOf(p, true) })).filter((p) => p.number),
    addresses: ordered(card.addresses).map(([, a]) => ({ full: addressText(a), label: labelOf(a) })).filter((a) => a.full),
    urls: ordered(card.links).map(([, l]) => ({ uri: str(l.uri), label: labelOf(l) })).filter((l) => l.uri),
    birthday: birthdayOf(card),
    notes: ordered(card.notes).map(([, n]) => str(n.note)).filter(Boolean).join('\n\n'),
  };
}

/** An address as one line: its `full`, else its components in order. */
function addressText(a: Record<string, unknown>): string {
  const full = str(a.full).trim();
  if (full) return full;
  // With separators the card spells out its own punctuation; without, the parts are read with commas.
  const components = Array.isArray(a.components) ? a.components.filter(isObject) : [];
  const separated = components.some((c) => c.kind === 'separator');
  return components.map((c) => str(c.value)).filter(Boolean).join(separated ? '' : ', ').trim();
}

/**
 * A card's entries rewritten from a form's list: the first gets `pref: 1`, and each keeps what
 * else the old entry at its place had (a `label` text, a `calendarScale`, …) when it is the same
 * value — so editing one email does not strip the others of what the form never showed.
 */
function rewrite<T>(before: unknown, prefix: string, rows: readonly T[], value: (row: T) => string, read: (entry: Record<string, unknown>) => string,
  write: (entry: Record<string, unknown>, row: T) => Record<string, unknown>): Entries | undefined {
  if (!rows.length) return undefined;
  const old = ordered(before);
  const out: Entries = {};
  rows.forEach((row, i) => {
    const kept = old.find(([, e]) => read(e) === value(row))?.[1] ?? {};
    const entry = write({ ...kept }, row);
    delete entry.pref;
    if (rows.length > 1 && i === 0) entry.pref = 1;
    out[`${prefix}${i + 1}`] = entry;
  });
  return out;
}

function set(card: Card, key: string, value: unknown): void {
  if (value === undefined || value === '' || (isObject(value) && !Object.keys(value).length)) delete card[key];
  else card[key] = value;
}

/** The input after defaults, as `createContactInput`/`updateContactInput` parse it. */
export type ParsedContactFields = {
  name?: string; givenName?: string; surname?: string; organization?: string; title?: string;
  emails?: { address: string; label: ContactLabel }[]; phones?: { number: string; label: ContactLabel }[];
  addresses?: { full: string; label: ContactLabel }[]; urls?: { uri: string; label: ContactLabel }[];
  birthday?: string | null; notes?: string;
};

/**
 * The card after a write: `base` (the stored card, or a new one) with each property the input
 * names rewritten and the rest as they were. `updated` is the instant the change was made.
 */
export function writeCard(base: Card, kind: ContactKind, input: ParsedContactFields, updated: string): Card {
  const card: Card = { ...base, '@type': 'Card', version: str(base.version) || '1.0', kind };

  if (input.givenName !== undefined || input.surname !== undefined || input.name !== undefined) {
    const was = nameParts(base);
    const given = input.givenName ?? was.given;
    const surname = input.surname ?? was.surname;
    const components = [
      ...(given ? [{ kind: 'given', value: given }] : []),
      ...(surname ? [{ kind: 'surname', value: surname }] : []),
    ];
    const composed = [given, surname].filter(Boolean).join(' ');
    // A full name the person typed stays theirs; one left out is the parts read together.
    const previousFull = isObject(base.name) ? str(base.name.full) : '';
    const full = input.name !== undefined ? input.name : previousFull && previousFull !== [was.given, was.surname].filter(Boolean).join(' ') ? previousFull : composed;
    const name: Record<string, unknown> = isObject(base.name) ? { ...base.name } : {};
    delete name.components; delete name.full;
    if (components.length) name.components = components;
    if (full) name.full = full;
    set(card, 'name', Object.keys(name).length ? name : undefined);
  }
  if (input.organization !== undefined) {
    const [first, ...rest] = ordered(base.organizations);
    set(card, 'organizations', input.organization
      ? { [first?.[0] ?? 'o1']: { ...(first?.[1] ?? {}), name: input.organization }, ...Object.fromEntries(rest) }
      : rest.length ? Object.fromEntries(rest) : undefined);
  }
  if (input.title !== undefined) {
    const [first, ...rest] = ordered(base.titles);
    set(card, 'titles', input.title
      ? { [first?.[0] ?? 't1']: { ...(first?.[1] ?? {}), name: input.title }, ...Object.fromEntries(rest) }
      : rest.length ? Object.fromEntries(rest) : undefined);
  }
  if (input.emails !== undefined) {
    set(card, 'emails', rewrite(base.emails, 'e', input.emails, (r) => r.address, (e) => str(e.address),
      (e, r) => labelled({ ...e, address: r.address }, r.label)));
  }
  if (input.phones !== undefined) {
    set(card, 'phones', rewrite(base.phones, 'p', input.phones, (r) => r.number, (p) => str(p.number),
      (p, r) => labelled({ ...p, number: r.number }, r.label, true)));
  }
  if (input.addresses !== undefined) {
    // The form holds an address as one line; components a sync wrote go when the line changes.
    set(card, 'addresses', rewrite(base.addresses, 'a', input.addresses, (r) => r.full, addressText,
      (a, r) => {
        if (addressText(a) !== r.full) delete a.components;
        return labelled({ ...a, full: r.full }, r.label);
      }));
  }
  if (input.urls !== undefined) {
    set(card, 'links', rewrite(base.links, 'l', input.urls, (r) => r.uri, (l) => str(l.uri),
      (l, r) => labelled({ ...l, uri: r.uri }, r.label)));
  }
  if (input.birthday !== undefined) {
    const others = ordered(base.anniversaries).filter(([, a]) => a.kind !== 'birth');
    const m = input.birthday ? /^(\d{4}|-)-(\d{2})-(\d{2})$/.exec(input.birthday) : null;
    const date = m ? { '@type': 'PartialDate', ...(m[1] !== '-' ? { year: Number(m[1]) } : {}), month: Number(m[2]), day: Number(m[3]) } : null;
    set(card, 'anniversaries', date || others.length
      ? { ...Object.fromEntries(others), ...(date ? { birth: { '@type': 'Anniversary', kind: 'birth', date } } : {}) }
      : undefined);
  }
  if (input.notes !== undefined) {
    set(card, 'notes', input.notes.trim() ? { n1: { note: input.notes } } : undefined);
  }
  card.updated = updated;
  return card;
}

/** Lowercase, accents gone, spaces collapsed: what a search compares. */
export function searchFold(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** The emails a contact is found by in documents, normalised as the graph stores an email claim. */
export function contactEmailKeys(emails: readonly { address: string }[]): string[] {
  return [...new Set(emails.map((e) => normalizeValue('email', e.address)?.value).filter((v): v is string => !!v))];
}
