import { expect, test } from 'vitest';
import type { SpaceSettings } from '../../../../src/space-settings';
import { spaceSettingsSchema } from '../../../../src/space-settings';
import { addCommon, COMMON, flowsAsking, ready, refuseCategory, saveCategory, saveView } from './sorting';

const invoice = { id: 'invoice', name: 'Invoice', hint: 'Asks for payment' };
const year = { id: 'by-year', name: 'By year', groupBy: ['year' as const] };
const now: SpaceSettings = { name: 'Home', icon: 'home', color: '#3b82f6', autoLabel: true, categories: [invoice], views: [year], defaultView: 'by-year' };

test('a category is added, renamed under the same id, and removed, and nothing else changes', () => {
  const added = saveCategory(now, undefined, { name: ' Kvitto på köp ', hint: ' ' });
  expect(added).toEqual({ ...now, categories: [invoice, { id: 'kvitto-pa-kop', name: 'Kvitto på köp' }] });
  const renamed = saveCategory(now, invoice, { name: 'Bill', hint: '' });
  expect(renamed.categories).toEqual([{ id: 'invoice', name: 'Bill' }]);
  const { categories: _, ...rest } = now;
  expect(saveCategory(now, invoice, null)).toEqual(rest);
  expect(spaceSettingsSchema.safeParse(added).success).toBe(true);
});
test('someone else’s change is not written over', () => {
  const theirs = { ...now, categories: [{ ...invoice, name: 'Bills' }] };
  expect(() => saveCategory(theirs, invoice, { name: 'Mine', hint: '' })).toThrow('changed this category');
  expect(() => saveCategory(theirs, invoice, null)).toThrow('changed this category');
  expect(() => saveCategory({ ...now, categories: [] }, invoice, { name: 'Mine', hint: '' })).toThrow('removed this category');
  expect(() => saveCategory(now, undefined, { name: 'INVOICE', hint: '' })).toThrow('already a category');
  // Already gone is what was asked for.
  expect(saveCategory({ ...now, categories: undefined }, invoice, null).categories).toBeUndefined();
});
test('the common ones join what is there, once', () => {
  const all = addCommon(now);
  expect(all.categories).toHaveLength(COMMON.length);
  expect(all.categories![0]).toEqual(invoice);
  expect(addCommon(all)).toEqual(all);
  expect(spaceSettingsSchema.safeParse(all).success).toBe(true);
});
test('a suggestion said no to is kept once, and the list has an end', () => {
  const once = refuseCategory(refuseCategory(now, 'Manual'), ' manual ');
  expect(once).toEqual({ ...now, refusedCategories: ['manual'] });
  let many: SpaceSettings = now;
  for (let i = 0; i < 70; i++) many = refuseCategory(many, 'No ' + i);
  expect(many.refusedCategories).toHaveLength(60);
  expect(many.refusedCategories!.at(-1)).toBe('No 69');
  expect(spaceSettingsSchema.safeParse(many).success).toBe(true);
});
test('the space opens as a view for as long as it is there', () => {
  const byType = saveView(now, undefined, { name: 'By type', groupBy: ['type'], first: true });
  expect(byType.defaultView).toBe('by-type');
  expect(saveView(now, undefined, { name: 'By type', groupBy: ['type'], first: false }).defaultView).toBe('by-year');
  expect(saveView(now, year, { name: 'Years', groupBy: ['year'], first: false })).not.toHaveProperty('defaultView');
  const none = saveView(now, year, null);
  expect(none).not.toHaveProperty('views');
  expect(none).not.toHaveProperty('defaultView');
  expect(saveView(now, undefined, { name: 'Folders', groupBy: ['folder'], first: false }).views![1]!.id).toBe('folders-2');
});
test('views that are ready to add are those the space lacks', () => {
  expect(ready().map((v) => v.name)).toEqual(['By category', 'By tag', 'By type', 'By date']);
  expect(ready([{ id: 'x', name: 'Mine', groupBy: ['label'] }]).map((v) => v.name)).toEqual(['By category', 'By type', 'By date']);
});
test('names the flows that ask for a category in this space', () => {
  const flow = (name: string, space: string, values: string[]) => ({ name, graph: { nodes: [
    { type: 'trigger', spaces: [space] }, { type: 'check', condition: { field: 'category', values } },
  ] } }) as never;
  const flows = [flow('a', 'home', ['invoice']), flow('b', 'work', ['invoice']), flow('c', 'home', ['letter'])];
  expect(flowsAsking(flows, 'home', 'invoice').map((f) => f.name)).toEqual(['a']);
});
