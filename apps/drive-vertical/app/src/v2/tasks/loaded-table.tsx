import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { CellHandle, SubEntityTable } from '@substrat-run/elements/entity-table';
import type { TableQuery, TableSource } from '@substrat-run/elements/entity-table-model';

// What the tables of this section share: their rows are already loaded, and React draws some cells.

/**
 * Cells React draws in a `<sub-entity-table>`. `mount(column)` is the column's `mount`, and `draw`
 * puts each cell's content in its place. A cell knows its row by `id`, so what it shows follows the
 * rows of the last render rather than the ones the table was given.
 */
export function useCells<Row extends { id: string }, Key extends string>() {
  const [cells, setCells] = useState(new Map<string, { cell: HTMLElement; column: Key; id: string }>());
  const mount = useCallback(
    (column: Key) =>
      (cell: HTMLElement, row: Row): CellHandle<Row> => {
        const slot = cell.slot;
        const put = ({ id }: Row) => setCells((m) => new Map(m).set(slot, { cell, column, id }));
        put(row);
        return {
          update: put,
          unmount: () =>
            setCells((m) => {
              const next = new Map(m);
              next.delete(slot);
              return next;
            }),
        };
      },
    [],
  );
  const draw = (content: (column: Key, id: string) => ReactNode) =>
    [...cells.entries()].map(([slot, { cell, column, id }]) => createPortal(content(column, id), cell, slot));
  return { mount, draw };
}

/**
 * Serves a table from rows already in memory. `signature` is everything its plain columns show: when
 * it changes the table reads again. Cells React draws follow the rows on their own.
 */
export function useLoadedRows<Row, Sort extends string>(
  table: RefObject<SubEntityTable<Row, Sort> | null>,
  read: (query: TableQuery<Sort>) => Row[],
  signature: string,
) {
  const latest = useRef(read);
  latest.current = read;
  const source = useMemo<TableSource<Row, Sort>>(
    () => ({
      // No total: the table would print "N in all" under every section.
      read: async (query) => ({ entries: latest.current(query), next: null, total: null }),
      follow: async () => ({ entries: [], next: null, total: 0 }),
    }),
    [],
  );
  useEffect(() => {
    table.current!.source ??= source;
  }, [source]);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    void table.current?.reload();
  }, [signature]);
}

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
/** The rows by the header chosen, or as given when none is. */
export function sortRows<Row, Sort extends string>(
  rows: readonly Row[],
  query: TableQuery<Sort>,
  text: Record<Sort, (row: Row) => string>,
) {
  if (!query.sort) return [...rows];
  const of = text[query.sort];
  const sign = query.order === 'desc' ? -1 : 1;
  // Empty values last in either direction, so "no due date" never leads the list.
  return [...rows].sort((a, b) => {
    const x = of(a);
    const y = of(b);
    if (!x || !y) return x ? -1 : y ? 1 : 0;
    return sign * collator.compare(x, y);
  });
}

const phone = '(max-width: 690px)';
export function useNarrow() {
  const [narrow, setNarrow] = useState(() => matchMedia(phone).matches);
  useEffect(() => {
    const query = matchMedia(phone);
    const change = () => setNarrow(query.matches);
    query.addEventListener('change', change);
    return () => query.removeEventListener('change', change);
  }, []);
  return narrow;
}
