import { expect, test } from 'vitest';
import type { FlowGraph } from '../../api';
import { allProblems, newGraph } from '../../flow-graph-edit';
import { endHere, insert, join, listed, mayJoin, outline, says, starter, sums, takeOut, type Line } from './steps';

const names = { space: (s: string) => s.toUpperCase(), category: (id: string) => id, folder: () => 'Invoices' };
const drawn = (line: Line): unknown => [...line.steps.map((s) => (s.no ? [s.node.id, drawn(s.no)] : s.node.id)), ...(line.joins ? ['→' + line.joins] : [])];
const seen = (graph: FlowGraph) => drawn(outline(graph));
const next = (from: string) => ({ from, branch: 'next' as const });

/** when → check → (yes) approval → copy, (no) label → copy */
const both = () => {
  let g = insert(newGraph(['home']), next('trigger'), 'check').graph;
  g = insert(g, { from: 'check-1', branch: 'yes' }, 'approval').graph;
  g = insert(g, next('approval-1'), 'copy').graph;
  g = insert(g, { from: 'check-1', branch: 'no' }, 'label').graph;
  return join(g, next('label-1'), 'copy-1');
};

test('a flow reads from the top, with what a no leads to beside it, and a shared step once', () => {
  expect(seen(newGraph(['home']))).toEqual([]);
  expect(seen(both())).toEqual([['check-1', ['label-1', '→copy-1']], 'approval-1', 'copy-1']);
});
test('a step goes in between, and a check keeps what followed on its yes', () => {
  const g = starter(newGraph(['home']));
  expect(seen(g)).toEqual(['approval-1', 'copy-1']);
  const { graph, id } = insert(g, next('trigger'), 'check');
  expect(id).toBe('check-1');
  expect(seen(graph)).toEqual([['check-1', []], 'approval-1', 'copy-1']);
  // Only the copy wants anything still: the steps themselves hang together.
  expect(allProblems(graph)).toEqual([{ message: 'Choose a space to copy to.', node: 'copy-1' }]);
});
test('taking a step out closes the gap', () => {
  expect(seen(takeOut(both(), 'approval-1'))).toEqual([['check-1', ['label-1', '→copy-1']], 'copy-1']);
  // What only a no led to goes with the check; what a yes leads to as well stays.
  expect(seen(takeOut(both(), 'check-1'))).toEqual(['approval-1', 'copy-1']);
  const onlyNo = insert(insert(newGraph(['home']), next('trigger'), 'check').graph, { from: 'check-1', branch: 'no' }, 'label').graph;
  expect(seen(takeOut(onlyNo, 'check-1'))).toEqual(['label-1']);
  expect(takeOut(both(), 'trigger')).toEqual(both());
  expect(takeOut(both(), 'check-1').edges.every((e) => e.from !== 'label-1')).toBe(true);
});
test('an end goes on to a step only where that is no way round', () => {
  expect(mayJoin(both(), next('copy-1')).map((n) => n.id)).toEqual([]);
  expect(mayJoin(both(), next('label-1')).map((n) => n.id)).toEqual(['approval-1', 'copy-1']);
  expect(seen(endHere(both(), next('label-1')))).toEqual([['check-1', ['label-1']], 'approval-1', 'copy-1']);
});
test('says what a flow does, with tags for labels', () => {
  expect(says({ id: 'l', type: 'label', value: 'review' }, names)).toBe('Add the tag ‘review’');
  expect(says({ id: 'c', type: 'check', condition: { field: 'label', value: 'review' } }, names)).toBe('Is it tagged ‘review’?');
  expect(sums(both(), names)).toBe('When a document arrives in HOME: copy to…, add a tag…, depending on a check, after you approve.');
});
test('reads a list as it is typed', () => {
  expect(listed(' .PDF, xml,, pdf ', true)).toEqual(['pdf', 'xml']);
  expect(listed('Invoices/{year}, Customers')).toEqual(['Invoices/{year}', 'Customers']);
});
