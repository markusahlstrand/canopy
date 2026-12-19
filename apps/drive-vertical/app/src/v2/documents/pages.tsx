import { useEffect, useState, type ReactNode } from 'react';
import type { ReadOf } from '@substrat-run/app-client';
import { useRead, type Space } from '../data';
import { Loading, ReadError } from '../ui';

export function Pages<T>({
  space,
  query,
  children,
  label,
  table,
  empty,
  onCount,
}: {
  space: Space;
  query: ReadOf<T[]>;
  children: (row: T) => ReactNode;
  label: string;
  /** Inside a role=table body: what is not a row is wrapped in one. */
  table?: boolean;
  /** What to say when there is nothing; null says nothing (the caller does). */
  empty?: ReactNode;
  /** The number of rows once they are known; undefined while they are not. */
  onCount?: (count: number | undefined) => void;
}) {
  const [{ depth, previous }, setPage] = useState<{ depth: number; previous?: T[] }>({ depth: 1 });
  const { data, loading, error, hasMore } = useRead(space, query, depth);
  const rows = loading ? previous : data;
  const paging = loading && previous !== undefined;
  const count = error ? undefined : loading && !paging ? undefined : data?.length;
  useEffect(() => onCount?.(count), [onCount, count]);
  const extra = (node: ReactNode) =>
    table ? (
      <div role="row">
        <div role="cell" aria-colspan={2}>
          {node}
        </div>
      </div>
    ) : (
      node
    );
  return (
    <>
      {error && extra(<ReadError space={space} name={label} error={error} />)}
      {rows?.map(children)}
      {loading && !paging ? (
        extra(
          <Loading as="rows" rows={3}>{`Loading ${label}…`}</Loading>,
        )
      ) : paging || (hasMore && !error) ? (
        // Web Awesome blocks activation while loading. Native disabled would drop focus.
        extra(
          <wa-button
            loading={paging}
            aria-disabled={paging ? 'true' : undefined}
            onClick={() => {
              if (!loading) setPage({ depth: depth + 1, previous: data });
            }}
          >
            More {label}
          </wa-button>,
        )
      ) : !error && !data?.length && empty !== null ? (
        extra(empty ?? <small className="row">No {label}</small>)
      ) : null}
    </>
  );
}
