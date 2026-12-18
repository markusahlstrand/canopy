import { useState, type ReactNode } from 'react';
import type { ReadOf } from '@substrat-run/app-client';
import { useRead, type Space } from '../data';
import { Loading, ReadError } from '../ui';

export function Pages<T>({
  space,
  query,
  children,
  label,
}: {
  space: Space;
  query: ReadOf<T[]>;
  children: (row: T) => ReactNode;
  label: string;
}) {
  const [{ depth, previous }, setPage] = useState<{ depth: number; previous?: T[] }>({ depth: 1 });
  const { data, loading, error, hasMore } = useRead(space, query, depth);
  const rows = loading ? previous : data;
  const paging = loading && previous !== undefined;
  return (
    <>
      <ReadError space={space} name={label} error={error} />
      {rows?.map(children)}
      {loading && !paging ? (
        <Loading as="rows" rows={3}>{`Loading ${label}…`}</Loading>
      ) : paging || (hasMore && !error) ? (
        // Web Awesome blocks activation while loading. Native disabled would drop focus.
        <wa-button
          loading={paging}
          aria-disabled={paging ? 'true' : undefined}
          onClick={() => {
            if (!loading) setPage({ depth: depth + 1, previous: data });
          }}
        >
          More {label}
        </wa-button>
      ) : !error && !data?.length ? (
        <small className="row">No {label}</small>
      ) : null}
    </>
  );
}
