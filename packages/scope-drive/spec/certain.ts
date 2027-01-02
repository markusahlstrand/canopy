/**
 * Which readings are plain enough that nobody has to be asked, and which say nothing worth asking.
 * Pure: the scope brings the rows (`src/certain.ts`).
 *
 * Only contact details: a wrong one is seen and undone. Never an identity number or a bank account (one
 * joins profiles, the other is where money goes), and never a relation between two parties.
 */
import { addressWords } from './addresses.js';

export const CONTACT_PREDICATES = ['email', 'telephone', 'url', 'address'] as const;
export const isContactPredicate = (predicate: string) => (CONTACT_PREDICATES as readonly string[]).includes(predicate);

const COUNTRY = / (?:spain|espana|spanien|sweden|sverige|suecia|schweden)$/;
/** An address without the country at its end, which one document writes and the next does not. */
const addressKey = (value: string) => addressWords(value).replace(COUNTRY, '');

/** Whether two values of one contact predicate are the same but for how they are written. */
export function sameContact(predicate: string, a: string, b: string): boolean {
  if (a === b) return true;
  if (predicate === 'address') return addressKey(a) === addressKey(b);
  if (predicate !== 'telephone') return false;
  // One with its country code and one without: the national number is the end of the other.
  const [short, long] = [a, b].sort((x, y) => x.length - y.length) as [string, string];
  if (short.startsWith('+') || !long.startsWith('+')) return false;
  const national = short.replace(/^0/, '');
  const code = long.length - 1 - national.length;
  return national.length >= 8 && code >= 1 && code <= 3 && long.endsWith(national);
}

/** Whether the quoted words hold the value itself, not only something near it. */
export function quoteHolds(predicate: string, value: string, quote: string | null): boolean {
  if (!quote) return false;
  if (predicate === 'telephone') return quote.replace(/\D/g, '').includes(value.replace(/\D/g, ''));
  if (predicate === 'address') {
    const said = new Set(addressWords(quote).split(' '));
    return addressWords(value).split(' ').every((word) => said.has(word));
  }
  return quote.toLowerCase().replace(/\s/g, '').includes(value.toLowerCase());
}

const LINK_WORDS = /^(?:calle|cl|c|av|avda|avenida|plaza|pza|paseo|de|del|la|las|los|el|n|no|num)$/;
/** "Mijas is located at 29650 Mijas": an address of a place that only says the place again. */
export function placeSaidAgain(name: string, address: string): boolean {
  const words = (text: string) => addressWords(text).split(' ').filter((w) => w && !LINK_WORDS.test(w));
  const place = words(name), said = words(address);
  const inside = (a: string[], b: string[]) => a.length > 0 && a.every((w) => b.includes(w));
  return inside(place, said) || inside(said.filter((w) => !/\d/.test(w)), place);
}

/** How sure the reading must be where several documents say it, and where one does. */
const SURE = 0.8, SURE_ALONE = 0.9;

export interface Reading {
  value: string;
  quote: string | null;
  confidence: number | null;
  /** The content it was read from: two copies of one document say it once. */
  content: string;
  /** It came by mail: anybody can send a mail that says anything. */
  mailed: boolean;
}

/**
 * Whether `readings`, all of one fact, make it certain. Two different documents that quote it do; for an
 * organisation so does one that is quite sure, as a letterhead is. Mail alone never does. Where a person
 * lives is always asked: people move, and an archive read today says where they lived then.
 */
export function certainReadings(predicate: string, subject: 'Person' | 'Organization', readings: readonly Reading[]): boolean {
  if (predicate === 'address' && subject === 'Person') return false;
  const strong = readings.filter((r) => (r.confidence ?? 0) >= SURE && quoteHolds(predicate, r.value, r.quote));
  if (new Set(strong.map((r) => r.content)).size >= 2 && strong.some((r) => !r.mailed)) return true;
  return subject === 'Organization' && strong.some((r) => !r.mailed && r.confidence! >= SURE_ALONE);
}
