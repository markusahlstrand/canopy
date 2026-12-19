import { expect, it } from 'vitest';
import { sortProjects, STATUS_ORDER } from '../../task-options';
import { sortRows } from './loaded-table';

const row = (space: string, name: string, status: keyof typeof STATUS_ORDER, target = '') => ({ id: space + ':1', name, status, target });
const rows = [row('home', 'Porch', 'planned', '2026-09-01'), row('home', 'beds', 'active'), row('studio', 'Show', 'active', '2026-07-01'), row('studio', 'porch', 'planned')];
const text = { name: (r: (typeof rows)[0]) => r.name, target: (r: (typeof rows)[0]) => r.target };
const ids = (found: typeof rows) => found.map((r) => r.id + ' ' + r.name);

it('orders projects of several spaces by status, then name, then space', () => {
  expect(ids(sortProjects(rows))).toEqual(['home:1 beds', 'studio:1 Show', 'home:1 Porch', 'studio:1 porch']);
});
it('sorts by the chosen column, with empty values last either way', () => {
  expect(ids(sortRows(rows, { sort: 'target', order: 'asc' } as never, text)).slice(0, 2)).toEqual(['studio:1 Show', 'home:1 Porch']);
  expect(ids(sortRows(rows, { sort: 'target', order: 'desc' } as never, text)).slice(0, 2)).toEqual(['home:1 Porch', 'studio:1 Show']);
  expect(sortRows(rows, {} as never, text)).toEqual(rows);
});
