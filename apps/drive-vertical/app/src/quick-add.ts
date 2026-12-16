/**
 * Quick add: a new task's date, repeat, person and list, read from what is typed, in English and
 * Swedish — "beställa starlink imorgon +Anna #Ärenden", "call the bank every monday".
 *
 * As in Todoist, a date is plain words and needs no sign; `@` in front works too ("@today") and is
 * what the short, ambiguous forms need ("@fri", "@tom"), since "sat" or "sun" are words as well.
 * `+` picks a person of the space and `#` one of its lists, both by name; `/` one of its projects
 * ("/Altan", "/Bygga altan"). For something to buy, `$` says where: a kind of shop ("$bygg",
 * "$färg", "$paint", "$groceries") or one store of the space, which pins it there ("$IKEA",
 * "$Leroy Merlin"); a kind of shop wins a tie with a store of the same name. Each kind is read once:
 * the first date, repeat, person and list count, and the rest stays part of the title.
 *
 * Nothing here is final: every part read is a token the form shows, and the reader can turn one
 * back into plain text (`ignored`, by `tokenKey`), as with "Write the monthly report".
 *
 * Dates are local calendar dates (`YYYY-MM-DD`), reckoned from `today`. A weekday is the next one
 * after today; a weekday a task repeats on may be today.
 *
 * A time of day ("kl 9", "vid 14:30", "at 9am", "kl 10-11") makes it an appointment rather than
 * a task: the form adds it to the calendar. A bare number or range is not a time ("buy 9 apples",
 * "buy 2-3 apples", "page 3-4"): it needs `kl`, `klockan`, `vid`, `at` or `@` before it, or the
 * form of a time ("9:30", "9am", "14:00-15:00"). A repeating task keeps the time as words, since
 * events do not repeat yet.
 *
 * How long before it is due a task shows (`showBefore`, a lead time each repeat keeps): "visa 3
 * dagar innan", "visa 2 veckor innan", "show 3 days before", "visa samma dag", and "visa alltid" /
 * "always show" for one never held back. Or a day for a one-off (`showFrom`): "visa från 25/1",
 * "show from Jan 25", "show in 3 weeks" / "visa om 3 veckor". Any date the reader understands may
 * follow "från"/"from"; a time of day may not.
 */
import { addDays, dateAt, localDateOf } from './schedule-dates';
import type { TaskFrequency, TaskRecurrence } from './api';
import { MAX_SHOW_DAYS_BEFORE, STORE_TYPE_NAMES, STORE_TYPES, type StoreType } from '@canopy/scope-drive/spec/model';

interface Span { start: number; end: number; text: string }
export type QuickToken = Span & (
  | { kind: 'date'; due: string }
  | { kind: 'repeat'; recurrence: TaskRecurrence; due?: string }
  /** Wall times, `HH:mm`; `until` only when an end was said. One at or before `at` is the next day. */
  | { kind: 'time'; at: string; until?: string }
  | { kind: 'person'; principal: string; name: string }
  | { kind: 'list'; listId: string; name: string }
  | { kind: 'project'; projectId: string; name: string }
  /** Where to buy it: a kind of shop, or one store it is pinned to. */
  | { kind: 'store'; storeType: StoreType; storeId?: undefined; name: string }
  | { kind: 'store'; storeId: string; storeType?: undefined; name: string }
  /** A day to show from, or a lead time (`P3D`, `P2W`, `always`): one or the other. */
  | { kind: 'show'; showFrom: string; showBefore?: undefined }
  | { kind: 'show'; showBefore: string; showFrom?: undefined }
);
export type QuickKind = QuickToken['kind'];

export interface QuickAddContext {
  /** The viewer's local date. */
  today: string;
  /** Who a task can go to, by what they are called. */
  people?: readonly { principal: string; name: string; email?: string | null }[];
  /** The reader, for `+me` / `+jag`. */
  me?: string | null;
  lists?: readonly { id: string; name: string }[];
  /** The space's projects, for `/name`. */
  projects?: readonly { id: string; name: string }[];
  /** The project last picked from the suggestions: which one `/name` is when two share the name. */
  pickedProject?: string | null;
  /** The space's stores, for `$name`; `$` reads kinds of shop only when it is given. */
  stores?: readonly { id: string; name: string }[];
  /** Read only these kinds; the rest stays words. Everything when left out. */
  kinds?: ReadonlySet<QuickKind>;
  /** Parts the reader turned back into text, by `tokenKey`. */
  ignored?: ReadonlySet<string>;
  /** A repeat picked beside the field: the time stays words, as with one said in it. */
  repeating?: boolean;
}

export interface QuickAdd {
  /** What is left once the parts read are taken out. */
  title: string;
  tokens: QuickToken[];
  due?: string;
  recurrence?: TaskRecurrence;
  /** When in the day, which makes it an event: `at`, and `until` when an end was said. */
  time?: { at: string; until?: string };
  assignee?: string;
  listId?: string;
  projectId?: string;
  /** Where to buy it: a kind of shop, or one store. */
  storeType?: StoreType;
  storeId?: string;
  /** The day it is shown from. */
  showFrom?: string;
  /** How long before it is due it shows. */
  showBefore?: string;
}

/** What names a part to keep it as text: its kind and words, so it stays text while typing goes on. */
export const tokenKey = (token: Pick<QuickToken, 'kind' | 'text'>) => `${token.kind}:${token.text.toLowerCase().replace(/^@/, '')}`;

/** The longest step between repeats the scope accepts. */
const MAX_INTERVAL = 99;

/** Words for each kind of shop after `$`, beside its names: what someone would type in a hurry. */
const STORE_WORDS: Record<StoreType, readonly string[]> = {
  groceries: ['groceries', 'grocery', 'food', 'mat', 'livs', 'livsmedel', 'super', 'supermercado', 'comida'],
  diy: ['diy', 'hardware', 'bygg', 'byggvaruhus', 'järn', 'järnhandel', 'brico', 'ferretería', 'ferreteria'],
  paint: ['paint', 'färg', 'pintura'],
  electrical: ['electrical', 'el', 'electricity', 'electricidad'],
  garden: ['garden', 'trädgård', 'jardín', 'jardin'],
  furniture: ['furniture', 'möbler', 'inredning', 'home', 'muebles'],
  sport: ['sport', 'sports', 'deporte', 'deportes'],
  pharmacy: ['pharmacy', 'apotek', 'farmacia', 'chemist'],
  other: ['other', 'annat', 'otro', 'otros'],
};
const storeTypeNames = STORE_TYPES.flatMap(type => [STORE_TYPE_NAMES[type].en, STORE_TYPE_NAMES[type].sv, ...STORE_WORDS[type]]
  .map(key => ({ key, value: type })));

// Monday is 0, as the week is read in Spain and Sweden.
const WEEKDAYS: [full: string[], short: string[]][] = [
  [['monday', 'måndag'], ['mon', 'mån']],
  [['tuesday', 'tisdag'], ['tue', 'tues', 'tis']],
  [['wednesday', 'onsdag'], ['wed', 'ons']],
  [['thursday', 'torsdag'], ['thu', 'thur', 'thurs', 'tors']],
  [['friday', 'fredag'], ['fri', 'fre']],
  [['saturday', 'lördag'], ['sat', 'lör']],
  [['sunday', 'söndag'], ['sun', 'sön']],
];
const MONTHS: string[][] = [
  ['january', 'januari', 'jan'], ['february', 'februari', 'feb'], ['march', 'mars', 'mar'], ['april', 'apr'],
  ['may', 'maj'], ['june', 'juni', 'jun'], ['july', 'juli', 'jul'], ['august', 'augusti', 'aug'],
  ['september', 'sept', 'sep'], ['october', 'oktober', 'oct', 'okt'], ['november', 'nov'], ['december', 'dec'],
];
const UNITS: Record<string, TaskFrequency> = {
  day: 'daily', days: 'daily', dag: 'daily', dagar: 'daily',
  week: 'weekly', weeks: 'weekly', vecka: 'weekly', veckor: 'weekly',
  month: 'monthly', months: 'monthly', månad: 'monthly', månader: 'monthly',
  year: 'yearly', years: 'yearly', år: 'yearly', året: 'yearly',
};
const NUMBERS: Record<string, number> = {
  a: 1, an: 1, one: 1, en: 1, ett: 1, two: 2, två: 2, three: 3, tre: 3, four: 4, fyra: 4, five: 5, fem: 5, six: 6, sex: 6,
};

const alt = (words: readonly string[]) => [...words].sort((a, b) => b.length - a.length).map(w => w.replace(/ /g, '\\s+')).join('|');
const FULL_DAYS = alt(WEEKDAYS.flatMap(([full]) => full));
const ANY_DAY = alt(WEEKDAYS.flat(2));
const MONTH = alt(MONTHS.flat());
const UNIT = alt(Object.keys(UNITS));
const NUMBER = `\\d{1,2}|${alt(Object.keys(NUMBERS))}`;

const weekdayOf = (word: string) => WEEKDAYS.findIndex(([full, short]) => [...full, ...short].includes(word.toLowerCase()));
const isShortDay = (word: string) => WEEKDAYS.some(([, short]) => short.includes(word.toLowerCase()));
const monthOf = (word: string) => MONTHS.findIndex(names => names.includes(word.toLowerCase()));
const numberOf = (word: string) => NUMBERS[word.toLowerCase()] ?? Number(word);
const weekday = (date: string) => (dateAt(date).getDay() + 6) % 7;
/** The coming `day`: after today, or from today on when `fromToday`. */
const nextWeekday = (today: string, day: number, fromToday = false) => {
  const ahead = (day - weekday(today) + 7) % 7;
  return addDays(today, ahead === 0 && !fromToday ? 7 : ahead);
};
function addMonthsTo(date: string, months: number): string {
  const at = dateAt(date), day = at.getDate();
  at.setDate(1);
  at.setMonth(at.getMonth() + months);
  // The 31st of a shorter month is its last day.
  at.setDate(Math.min(day, new Date(at.getFullYear(), at.getMonth() + 1, 0).getDate()));
  return localDateOf(at);
}
/** A day of a month, this year or, once it has passed, the next; null if there is no such day. */
function calendarDate(today: string, month: number, day: number, year?: number): string | null {
  const y = year ?? dateAt(today).getFullYear();
  const at = new Date(y, month, day);
  if (at.getMonth() !== month || at.getDate() !== day) return null;
  const date = localDateOf(at);
  return year === undefined && date < today ? calendarDate(today, month, day, y + 1) : date;
}
const fullYear = (text?: string) => (text === undefined ? undefined : text.length === 2 ? 2000 + Number(text) : Number(text));

type Read = { kind: 'date'; due: string } | { kind: 'repeat'; recurrence: TaskRecurrence; due?: string } | { kind: 'time'; at: string; until?: string };
interface Matcher {
  re: RegExp;
  read: (m: RegExpExecArray, today: string, at: boolean) => Read | null;
}
const matcher = (source: string, read: Matcher['read']): Matcher => ({ re: new RegExp(source, 'iuy'), read });
const date = (due: string | null): Read | null => (due ? { kind: 'date', due } : null);
const repeat = (frequency: TaskFrequency, interval: number, due?: string): Read | null =>
  (interval >= 1 && interval <= MAX_INTERVAL ? { kind: 'repeat', recurrence: { frequency, interval }, ...(due ? { due } : {}) } : null);

const pad = (n: number) => String(n).padStart(2, '0');
/** An hour, minutes and am/pm as a 24-hour wall time, or null when it is no time of day. */
function wallTime(hour: string, minutes: string | undefined, meridiem: string | undefined): { h: number; m: number } | null {
  let h = Number(hour);
  const m = minutes === undefined ? 0 : Number(minutes);
  if (m > 59) return null;
  if (meridiem) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (/^p/i.test(meridiem) ? 12 : 0);
  }
  return h > 23 ? null : { h, m };
}
const CLOCK = '(\\d{1,2})(?:[:.](\\d{2}))?(?:\\s*(am|pm|a\\.m\\.|p\\.m\\.))?';
/** "9", "9-10", "9:30–11", "2pm to 4pm", read from a match of `CLOCK` and, after it, an optional end. */
function timeOf(m: RegExpExecArray): Read | null {
  const start = wallTime(m[1]!, m[2], m[3]);
  if (!start) return null;
  if (m[4] === undefined) return { kind: 'time', at: `${pad(start.h)}:${pad(start.m)}` };
  // An end without am/pm takes the start's: "2-4pm" and "2pm-4" are both the afternoon.
  const end = wallTime(m[4], m[5], m[6] ?? m[3]);
  if (!end) return null;
  let startH = start.h;
  // "2-4pm", "12-1am": a start without am/pm takes the end's too, when it then still comes before it.
  if (m[6] && !m[3]) {
    const same = wallTime(m[1]!, m[2], m[6]);
    if (same && same.h * 60 + same.m < end.h * 60 + end.m) startH = same.h;
  }
  // "kl 9-5" is a working day, not an overnight: an end before the start reads in the afternoon when it can.
  let endH = end.h;
  if (!m[3] && !m[6] && endH * 60 + end.m <= startH * 60 + start.m && endH < 12 && (endH + 12) * 60 + end.m > startH * 60 + start.m) endH += 12;
  return { kind: 'time', at: `${pad(startH)}:${pad(start.m)}`, until: `${pad(endH)}:${pad(end.m)}` };
}
const RANGE = `(?:\\s*(?:-|–|—|to|till|until)\\s*${CLOCK})?`;

const MATCHERS: Matcher[] = [
  // "kl 9", "klockan 14.30", "vid 9", "at 9am", "@9", "kl 9-10".
  matcher(`(?:(?:kl\\.?|klockan|vid|at)\\s*)${CLOCK}${RANGE}`, m => timeOf(m)),
  matcher(`${CLOCK}${RANGE}`, (m, _, at) => {
    // Without a word before it, only what has the form of a time is one: "9:30", "9am", "14:00-15:00";
    // not "9" or "9.50", which are as often a count or a price.
    if (!at && !/^\d{1,2}:\d{2}/.test(m[0]) && m[3] === undefined && m[6] === undefined) return null;
    return timeOf(m);
  }),
  matcher('(?:today|idag|i\\s+dag|tod)', (m, today, at) => (m[0].toLowerCase() === 'tod' && !at ? null : date(today))),
  matcher('(?:day\\s+after\\s+tomorrow|i\\s+övermorgon|övermorgon)', (_, today) => date(addDays(today, 2))),
  matcher('(?:tomorrow|imorgon|i\\s+morgon|imorn|i\\s+morn|tmrw|tom)', (m, today, at) =>
    (['tom', 'tmrw'].includes(m[0].toLowerCase()) && !at ? null : date(addDays(today, 1)))),
  matcher('(?:next\\s+week|nästa\\s+vecka)', (_, today) => date(nextWeekday(today, 0))),
  matcher('(?:this\\s+weekend|i\\s+helgen)', (_, today) => date(nextWeekday(today, 5, true))),
  // "friday", "on friday", "på fredag", "next friday"; the short forms only after `@`.
  matcher(`(?:(?:on|next|this|på|nästa)\\s+)?(${ANY_DAY})`, (m, today, at) =>
    (isShortDay(m[1]!) && !at ? null : date(nextWeekday(today, weekdayOf(m[1]!))))),
  matcher(`(?:in|om)\\s+(${NUMBER})\\s+(${UNIT})`, (m, today) => {
    const n = numberOf(m[1]!), frequency = UNITS[m[2]!.toLowerCase()]!;
    if (!(n >= 1)) return null;
    return date(frequency === 'daily' ? addDays(today, n) : frequency === 'weekly' ? addDays(today, 7 * n)
      : addMonthsTo(today, frequency === 'monthly' ? n : 12 * n));
  }),
  // "5 dec", "5th of December 2027", "den 5 december"; "dec 5", "december 5th, 2027".
  matcher(`(?:(?:on|den)\\s+)?(\\d{1,2})(?:st|nd|rd|th|:e|:a)?\\s+(?:of\\s+)?(${MONTH})(?:\\s+(\\d{4}))?`, (m, today) =>
    date(calendarDate(today, monthOf(m[2]!), Number(m[1]), fullYear(m[3])))),
  matcher(`(?:on\\s+)?(${MONTH})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?`, (m, today) =>
    date(calendarDate(today, monthOf(m[1]!), Number(m[2]), fullYear(m[3])))),
  // Day first, as written in Sweden and Spain.
  matcher('(\\d{1,2})/(\\d{1,2})(?:/(\\d{4}|\\d{2}))?', (m, today) =>
    date(calendarDate(today, Number(m[2]) - 1, Number(m[1]), fullYear(m[3])))),
  matcher('(\\d{4})-(\\d{2})-(\\d{2})', (m, today) => date(calendarDate(today, Number(m[2]) - 1, Number(m[3]), Number(m[1])))),

  matcher('(?:daily|dagligen)', () => repeat('daily', 1)),
  matcher('(?:weekly|veckovis)', () => repeat('weekly', 1)),
  matcher('(?:monthly|månadsvis)', () => repeat('monthly', 1)),
  matcher('(?:yearly|annually|årligen)', () => repeat('yearly', 1)),
  matcher(`(?:every|varje)\\s+(${UNIT})`, m => repeat(UNITS[m[1]!.toLowerCase()]!, 1)),
  matcher(`(?:every\\s+(\\d{1,2})|var\\s+(\\d{1,2})(?::e|:a|e)?)\\s+(${UNIT})`, m => repeat(UNITS[m[3]!.toLowerCase()]!, Number(m[1] ?? m[2]))),
  matcher(`(?:every\\s+other|varannan|vartannat)\\s+(${UNIT})`, m => repeat(UNITS[m[1]!.toLowerCase()]!, 2)),
  matcher(`(?:every|varje)\\s+(${FULL_DAYS})`, (m, today) => repeat('weekly', 1, nextWeekday(today, weekdayOf(m[1]!), true))),
  matcher(`(?:every\\s+other|varannan)\\s+(${FULL_DAYS})`, (m, today) => repeat('weekly', 2, nextWeekday(today, weekdayOf(m[1]!), true))),
];

/** What leads a show-from date: "visa från", "show from", or "show"/"visa" before "in 3 weeks"/"om 3 veckor". */
const SHOW = /(?:shows?|visas?|syns)\s+(?:(?:from|från)\s+|(?=(?:in|om)\s))/iuy;
const SHOWS = '(?:shows?|visas?|syns)';
/** A lead time: "visa 3 dagar innan", "show 2 weeks before", "visa samma dag", "visa alltid". */
const LEAD = new RegExp(
  `${SHOWS}\\s+(?:(${NUMBER})\\s+(days|day|dagar|dag|weeks|week|veckor|vecka)\\s+(?:before|ahead|innan|före|i\\s+förväg)|(on\\s+the\\s+day|the\\s+same\\s+day|same\\s+day|samma\\s+dag)|(always|alltid))`
  + `|(always\\s+show|alltid\\s+synlig)`, 'iuy');
function leadOf(m: RegExpExecArray): string | null {
  if (m[4] || m[5]) return 'always';
  if (m[3]) return 'P0D';
  const n = numberOf(m[1]!), weeks = /^(?:w|v)/i.test(m[2]!);
  if (!Number.isInteger(n) || n < 0 || n * (weeks ? 7 : 1) > MAX_SHOW_DAYS_BEFORE) return null;
  return `P${n}${weeks ? 'W' : 'D'}`;
}

const startsWord = (text: string, i: number) => i === 0 || /[\s(]/u.test(text[i - 1]!);
/** A possible reference needs its lookup before it can be parsed as a name or literal text. */
export function hasQuickReference(text: string, prefix: '$' | '/' | '+'): boolean {
  for (let i = text.indexOf(prefix); i >= 0; i = text.indexOf(prefix, i + 1)) {
    if (startsWord(text, i) && /\S/u.test(text[i + 1] ?? '')) return true;
  }
  return false;
}

const endsWord = (text: string, i: number) => i === text.length || /[\s,.;:!?)]/u.test(text[i]!);

/** The longest of `names` that `text` reads at `from`, as a whole word or words. */
function longestName<T>(text: string, from: number, names: readonly { key: string; value: T }[]): { end: number; values: T[] } | null {
  const rest = text.slice(from).toLowerCase();
  let best: { end: number; values: T[] } | null = null;
  for (const { key, value } of names) {
    const name = key.toLowerCase();
    if (!name || !rest.startsWith(name) || !endsWord(text, from + name.length)) continue;
    const end = from + name.length;
    if (!best || end > best.end) best = { end, values: [value] };
    else if (end === best.end && !best.values.includes(value)) best.values.push(value);
  }
  return best;
}

function personNames(ctx: QuickAddContext) {
  const names: { key: string; value: { principal: string; name: string } }[] = [];
  for (const person of ctx.people ?? []) {
    const value = { principal: person.principal, name: person.name };
    names.push({ key: person.name, value }, { key: person.name.split(/\s+/)[0]!, value });
    if (person.email) names.push({ key: person.email, value }, { key: person.email.split('@')[0]!, value });
  }
  if (ctx.me) {
    const self = ctx.people?.find(p => p.principal === ctx.me);
    for (const key of ['me', 'mig', 'jag']) names.push({ key, value: { principal: ctx.me, name: self?.name ?? 'You' } });
  }
  return names;
}

/** The longest date, repeat or time `text` reads at `from`; `at` when a `@` came before it. */
function readAt(text: string, from: number, today: string, at: boolean): { end: number; read: Read } | null {
  let best: { end: number; read: Read } | null = null;
  for (const { re, read } of MATCHERS) {
    re.lastIndex = from;
    const m = re.exec(text);
    if (!m || !endsWord(text, re.lastIndex) || (best && re.lastIndex <= best.end)) continue;
    const result = read(m, today, at);
    if (result) best = { end: re.lastIndex, read: result };
  }
  return best;
}

/** Read the parts of `text` that say when, how often, for whom and on which list. */
export function parseQuickAdd(text: string, ctx: QuickAddContext): QuickAdd {
  const ignored = ctx.ignored ?? new Set<string>();
  const people = personNames(ctx);
  const lists = (ctx.lists ?? []).map(list => ({ key: list.name, value: list }));
  const projects = (ctx.projects ?? []).map(project => ({ key: project.name, value: project }));
  const stores = (ctx.stores ?? []).map(store => ({ key: store.name, value: store }));
  const reads = (kind: QuickKind) => !ctx.kinds || ctx.kinds.has(kind);
  const tokens: QuickToken[] = [];
  // A kind is read once its first part is seen, even one turned back into text: a later part of
  // that kind stays words, so it cannot overrule what the reader picked beside the field.
  const seen = new Set<QuickKind>();
  const has = (kind: QuickKind) => seen.has(kind);
  // A part turned back into text stays text as a whole: "every monday" does not become "monday".
  const keep = (token: QuickToken) => { seen.add(token.kind); if (!ignored.has(tokenKey(token))) tokens.push(token); };

  for (let i = 0; i < text.length; i++) {
    if (!startsWord(text, i)) continue;
    const sign = text[i];
    if (sign === '/' && reads('project') && i + 1 < text.length && !/\s/u.test(text[i + 1]!)) {
      if (has('project')) continue;
      const found = longestName(text, i + 1, projects);
      // Two projects of one name: the one picked from the suggestions, or neither.
      const chosen = !found ? undefined : found.values.length === 1 ? found.values[0] : found.values.find(p => p.id === ctx.pickedProject);
      if (!found || !chosen) continue;
      const { id, name } = chosen;
      keep({ start: i, end: found.end, text: text.slice(i, found.end), kind: 'project', projectId: id, name });
      i = found.end - 1;
      continue;
    }
    if (sign === '$' && reads('store') && i + 1 < text.length) {
      if (has('store')) continue;
      const type = longestName(text, i + 1, storeTypeNames);
      const store = longestName(text, i + 1, stores);
      // A kind of shop wins a tie: "$Apotek" is any pharmacy, not the one store of that name.
      if (store && store.values.length === 1 && (!type || store.end > type.end)) {
        const { id, name } = store.values[0]!;
        keep({ start: i, end: store.end, text: text.slice(i, store.end), kind: 'store', storeId: id, name });
        i = store.end - 1;
      } else if (type && type.values.length === 1) {
        const storeType = type.values[0]!;
        keep({ start: i, end: type.end, text: text.slice(i, type.end), kind: 'store', storeType, name: STORE_TYPE_NAMES[storeType].en });
        i = type.end - 1;
      }
      continue;
    }
    if ((sign === '+' || sign === '#') && i + 1 < text.length && reads(sign === '+' ? 'person' : 'list')) {
      const kind = sign === '+' ? 'person' : 'list';
      if (has(kind)) continue;
      if (kind === 'person') {
        const found = longestName(text, i + 1, people);
        // Two people answer to "Anna": the reader says which by more of the name.
        if (!found || found.values.length !== 1) continue;
        const { principal, name } = found.values[0]!;
        keep({ start: i, end: found.end, text: text.slice(i, found.end), kind, principal, name });
        i = found.end - 1;
      } else {
        const found = longestName(text, i + 1, lists);
        if (!found || found.values.length !== 1) continue;
        const { id, name } = found.values[0]!;
        keep({ start: i, end: found.end, text: text.slice(i, found.end), kind, listId: id, name });
        i = found.end - 1;
      }
      continue;
    }
    if (!reads('date') && !reads('show')) continue;
    LEAD.lastIndex = i;
    const lead = LEAD.exec(text);
    const before = lead && endsWord(text, LEAD.lastIndex) ? leadOf(lead) : null;
    if (lead && before) {
      // A second one stays words, as a second day to show from does; so does one not read here.
      if (!has('show') && reads('show')) keep({ start: i, end: LEAD.lastIndex, text: text.slice(i, LEAD.lastIndex), kind: 'show', showBefore: before });
      i = LEAD.lastIndex - 1;
      continue;
    }
    SHOW.lastIndex = i;
    if (SHOW.exec(text)) {
      // What follows is a date even in its short forms: "visa från fre" says which word it is.
      const lead = SHOW.lastIndex + (text[SHOW.lastIndex] === '@' ? 1 : 0);
      const found = readAt(text, lead, ctx.today, true);
      if (found?.read.kind === 'date') {
        // A second one stays words, date and all: it is not a due date. So does one not read here.
        if (!has('show') && reads('show')) keep({ start: i, end: found.end, text: text.slice(i, found.end), kind: 'show', showFrom: found.read.due });
        i = found.end - 1;
        continue;
      }
    }
    const at = sign === '@';
    const best = readAt(text, at ? i + 1 : i, ctx.today, at);
    if (best) {
      // A later part of a kind already read stays words as a whole: "every tuesday" after
      // "every monday" does not leave "tuesday" to be read as a date. A kind not read here stays
      // words as a whole too: "every week" is not a date because repeats are not read.
      if (!has(best.read.kind) && reads(best.read.kind)) keep({ start: i, end: best.end, text: text.slice(i, best.end), ...best.read });
      i = best.end - 1;
    }
  }

  // Events do not repeat yet: with a repeat, the time stays part of the title of the task.
  if (ctx.repeating || tokens.some(t => t.kind === 'repeat')) tokens.splice(0, tokens.length, ...tokens.filter(t => t.kind !== 'time'));
  tokens.sort((a, b) => a.start - b.start);
  let title = '', last = 0;
  for (const token of tokens) { title += `${text.slice(last, token.start)} `; last = token.end; }
  // Taking a part out leaves no space before what followed it: "Buy milk tomorrow." is "Buy milk.".
  title = (title + text.slice(last)).replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+([,.;:!?)])/g, '$1').trim();

  const dateToken = tokens.find(t => t.kind === 'date');
  const repeatToken = tokens.find(t => t.kind === 'repeat');
  const timeToken = tokens.find(t => t.kind === 'time');
  const person = tokens.find(t => t.kind === 'person');
  const list = tokens.find(t => t.kind === 'list');
  const show = tokens.find(t => t.kind === 'show');
  const project = tokens.find(t => t.kind === 'project');
  const store = tokens.find(t => t.kind === 'store');
  // A said date wins over the weekday a repeat starts on.
  const due = dateToken?.due ?? repeatToken?.due;
  return {
    title, tokens,
    ...(due ? { due } : {}),
    ...(repeatToken ? { recurrence: repeatToken.recurrence } : {}),
    ...(timeToken ? { time: timeToken.until ? { at: timeToken.at, until: timeToken.until } : { at: timeToken.at } } : {}),
    ...(person ? { assignee: person.principal } : {}),
    ...(list ? { listId: list.listId } : {}),
    ...(project ? { projectId: project.projectId } : {}),
    ...(store?.storeType ? { storeType: store.storeType } : {}),
    ...(store?.storeId ? { storeId: store.storeId } : {}),
    ...(show?.showFrom ? { showFrom: show.showFrom } : {}),
    ...(show?.showBefore ? { showBefore: show.showBefore } : {}),
  };
}

/**
 * The `+name` or `#list` being typed where the caret is, so the form can offer what it may be:
 * its sign, what is typed after it, and where it starts.
 */
export function completing(text: string, caret: number): { kind: 'person' | 'list' | 'project'; query: string; start: number } | null {
  const before = text.slice(0, caret);
  const m = /(?:^|\s)([+#/])([^\s+#@/]*)$/u.exec(before);
  if (!m) return null;
  return { kind: m[1] === '+' ? 'person' : m[1] === '#' ? 'list' : 'project', query: m[2]!, start: caret - m[2]!.length - 1 };
}
