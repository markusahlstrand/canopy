/**
 * What a shopping list suggests buying again, learnt from what was bought.
 *
 * A shopping list keeps no purchase log of its own: an item ticked off IS the record that it was
 * bought, by whom and when (`completedAt`). Reading those back by item gives each one a rhythm —
 * toilet paper about once a month, milk twice a week — and an item whose rhythm says it is about
 * due, and that is not on the list already, is suggested.
 *
 * Learnt, not set: a repeating task is a schedule someone chose; this is a guess from habit, so it
 * only ever suggests and never adds anything by itself. It needs two purchases to see a rhythm at
 * all, and lets an item go quiet once it has been missing for far longer than it ever was, because
 * by then the household has most likely stopped buying it.
 *
 * Pure: the scope reads the rows and passes them in, so the rules are tested here without one.
 */

const DAY_MS = 86_400_000;
/** Ticks this close together are one shopping trip, not two purchases. */
const SAME_TRIP_MS = 12 * 3_600_000;
/** How many of the latest gaps the rhythm is read from, so a changed habit is picked up. */
const RECENT_GAPS = 8;
/** Suggested a little before the rhythm says, so it is on the list before it runs out. */
const EARLY = 0.9;
/** Past this many rhythms (and a couple of weeks), an item is taken to be no longer bought. */
const STALE_RHYTHMS = 3;
const STALE_GRACE_DAYS = 14;
/** The most suggestions one read gives, and the most items it offers to complete a name with. */
export const MAX_SUGGESTIONS = 12;
export const MAX_KNOWN_ITEMS = 300;

/**
 * The name an item is known by, so "Toapapper", "toapapper " and "TOAPAPPER" are one item. Only
 * case and spacing: "milk" and "oat milk" are different things to buy.
 */
export function itemKey(title: string): string {
  return title.normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

/** An item ticked off in the list: bought. */
export interface Purchase { title: string; completedAt: string }
/** "Not now" for an item: no suggestion before `until`, unless it is bought again after `at`. */
export interface Snooze { key: string; until: string; at: string }

export interface KnownItem {
  key: string;
  /** As it was written the last time it was bought. */
  title: string;
  /** Shopping trips it was bought on. */
  times: number;
  lastBoughtAt: string;
}

export interface Suggestion extends KnownItem {
  /** The usual days between purchases: the median of the latest gaps. */
  everyDays: number;
  /** Days since it was last bought. */
  sinceDays: number;
}

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

const round1 = (value: number) => Math.round(value * 10) / 10;

/** Every item bought before, most often bought first, for completing a name being typed. */
export function knownItems(purchases: readonly Purchase[]): KnownItem[] {
  return [...trips(purchases).values()]
    .map(({ title, at }) => ({ key: itemKey(title), title, times: at.length, lastBoughtAt: new Date(at.at(-1)!).toISOString() }))
    .sort((a, b) => b.times - a.times || b.lastBoughtAt.localeCompare(a.lastBoughtAt) || a.key.localeCompare(b.key))
    .slice(0, MAX_KNOWN_ITEMS);
}

/** Each item's shopping trips, oldest first, and the title it was last bought under. */
function trips(purchases: readonly Purchase[]): Map<string, { title: string; at: number[] }> {
  const byKey = new Map<string, { title: string; at: number[]; last: number }>();
  for (const purchase of [...purchases].sort((a, b) => a.completedAt.localeCompare(b.completedAt))) {
    const at = Date.parse(purchase.completedAt);
    const key = itemKey(purchase.title);
    if (!Number.isFinite(at) || !key) continue;
    const item = byKey.get(key);
    if (!item) { byKey.set(key, { title: purchase.title.trim(), at: [at], last: at }); continue; }
    item.title = purchase.title.trim();
    if (at - item.last >= SAME_TRIP_MS) item.at.push(at);
    item.last = at;
  }
  return byKey;
}

/**
 * What is about due again, most overdue (against its own rhythm) first. `open` are the keys of
 * items on the list now: those are already going to be bought.
 */
export function suggestPurchases(purchases: readonly Purchase[], open: ReadonlySet<string>, snoozes: readonly Snooze[], now: string): Suggestion[] {
  const nowMs = Date.parse(now);
  const snoozed = new Map(snoozes.map(s => [s.key, s]));
  const suggestions: Suggestion[] = [];
  for (const [key, { title, at }] of trips(purchases)) {
    if (at.length < 2 || open.has(key)) continue;
    const gaps = at.slice(1).map((t, i) => (t - at[i]!) / DAY_MS).slice(-RECENT_GAPS);
    const everyDays = median(gaps);
    const last = at.at(-1)!;
    const sinceDays = (nowMs - last) / DAY_MS;
    if (sinceDays < everyDays * EARLY) continue;
    if (sinceDays > everyDays * STALE_RHYTHMS + STALE_GRACE_DAYS) continue;
    const snooze = snoozed.get(key);
    // A snooze holds until its date, and only over the purchase it was made after.
    if (snooze && Date.parse(snooze.until) > nowMs && Date.parse(snooze.at) >= last) continue;
    suggestions.push({
      key, title, times: at.length, lastBoughtAt: new Date(last).toISOString(),
      everyDays: round1(everyDays), sinceDays: round1(sinceDays),
    });
  }
  return suggestions
    .sort((a, b) => b.sinceDays / b.everyDays - a.sinceDays / a.everyDays || a.key.localeCompare(b.key))
    .slice(0, MAX_SUGGESTIONS);
}

/** How long "not now" holds for an item: one of its rhythms, between a day and three months. */
export function snoozeDays(everyDays: number | null): number {
  if (everyDays === null) return 7;
  return Math.min(90, Math.max(1, Math.round(everyDays)));
}
