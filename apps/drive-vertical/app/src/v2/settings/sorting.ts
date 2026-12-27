import { VIEW_KEYS, type SpaceCategory, type SpaceSettings, type SpaceView, type ViewKey } from '../../../../src/space-settings';
import type { FlowView } from '../../api';
import { categoryIdFor, viewIdFor } from '../../space-views';

export const MOST_CATEGORIES = 30;
export const MOST_VIEWS = 12;
export const MOST_LEVELS = 4;

type Kept = { id: string; name: string };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const called = (a: string) => a.trim().toLowerCase();

/**
 * One of a list, put in place of what the person began from (`base`, unset for a new one), or taken out (`mine` null).
 * Somebody else's change to the same one stands until it has been seen.
 */
function replaced<T extends Kept>(list: readonly T[], what: string, base: T | undefined, mine: T | null): T[] {
  const there = base && list.find((one) => one.id === base.id);
  if (base && !there) {
    if (!mine) return [...list];
    throw new Error(`Someone removed this ${what} meanwhile. Nothing was saved.`);
  }
  if (base && !same(there, base)) throw new Error(`Someone changed this ${what} meanwhile. Nothing was saved. Close this and look again.`);
  if (!mine) return list.filter((one) => one.id !== base?.id);
  if (list.some((one) => one.id !== base?.id && called(one.name) === called(mine.name))) throw new Error(`There is already a ${what} with that name.`);
  return base ? list.map((one) => (one.id === base.id ? mine : one)) : [...list, mine];
}

const withCategories = ({ categories: _, ...rest }: SpaceSettings, categories: SpaceCategory[]): SpaceSettings =>
  categories.length ? { ...rest, categories } : rest;

export type CategoryDraft = { name: string; hint: string };
export function saveCategory(now: SpaceSettings, base: SpaceCategory | undefined, draft: CategoryDraft | null): SpaceSettings {
  const list = now.categories ?? [];
  const hint = draft?.hint.trim();
  const mine = draft && { id: base?.id ?? categoryIdFor(draft.name, list.map((c) => c.id)), name: draft.name.trim(), ...(hint ? { hint } : {}) };
  return withCategories(now, replaced(list, 'category', base, mine));
}

const MOST_REFUSED = 60;
/** Says no to a suggested category, so it is not suggested again. The oldest no gives way when there are many. */
export const refuseCategory = (now: SpaceSettings, name: string): SpaceSettings => ({
  ...now,
  refusedCategories: [...(now.refusedCategories ?? []).filter((one) => called(one) !== called(name)), name.trim()].slice(-MOST_REFUSED),
});

/** Where most start. What each holds is told to the model, so two of them are not mixed up. */
export const COMMON: readonly CategoryDraft[] = [
  { name: 'Invoice', hint: 'A bill that asks for payment, sent or received.' },
  { name: 'Receipt', hint: 'Shows that something has been paid.' },
  { name: 'Contract', hint: 'An agreement between parties, signed or not.' },
  { name: 'Statement', hint: 'What went in and out of an account over a period.' },
  { name: 'Certificate', hint: 'An authority or company certifies something.' },
  { name: 'Letter', hint: 'A message or notice to somebody that is none of the others.' },
];
export const addCommon = (now: SpaceSettings) =>
  COMMON.filter((one) => !now.categories?.some((c) => called(c.name) === called(one.name))).reduce((all, one) => saveCategory(all, undefined, one), now);

export type ViewDraft = { name: string; groupBy: ViewKey[]; first: boolean };
export function saveView(now: SpaceSettings, base: SpaceView | undefined, draft: ViewDraft | null): SpaceSettings {
  const { views = [], defaultView: before, ...rest } = now;
  const mine = draft && { id: base?.id ?? viewIdFor(draft.name, views.map((v) => v.id)), name: draft.name.trim(), groupBy: draft.groupBy };
  const next = replaced(views, 'view', base, mine);
  // The one the space opens as has to be there still. Without one it opens as the folders.
  const wanted = mine && draft.first ? mine.id : before === mine?.id ? undefined : before;
  const first = next.some((v) => v.id === wanted) ? wanted : undefined;
  return { ...rest, ...(next.length ? { views: next } : {}), ...(first ? { defaultView: first } : {}) };
}

export const READY: readonly Omit<ViewDraft, 'first'>[] = [
  { name: 'By category', groupBy: ['category', 'year'] },
  { name: 'By tag', groupBy: ['label'] },
  { name: 'By type', groupBy: ['type', 'year'] },
  { name: 'By date', groupBy: ['year', 'month'] },
];
/** Those the space does not have yet. */
export const ready = (views: readonly SpaceView[] = []) =>
  READY.filter((one) => !views.some((v) => called(v.name) === called(one.name) || same(v.groupBy, one.groupBy)));
export const unused = (groupBy: readonly ViewKey[]) => VIEW_KEYS.filter((key) => !groupBy.includes(key));

/** The flows that ask for a category in this space: without it they no longer match. */
export const flowsAsking = (flows: readonly FlowView[], slug: string, category: string) =>
  flows.filter(
    (flow) =>
      flow.graph.nodes.some((node) => node.type === 'trigger' && node.spaces.includes(slug)) &&
      flow.graph.nodes.some((node) => node.type === 'check' && node.condition.field === 'category' && node.condition.values.includes(category)),
  );
