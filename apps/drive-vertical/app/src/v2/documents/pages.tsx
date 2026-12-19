import { useState, type ReactNode } from 'react';
import type { ReadOf } from '@substrat-run/app-client';
import { useRead, type Space } from '../data';
import { Loading, ReadError } from '../ui';

/**
 * A paged read, live, as deep as has been asked for. The rows already read stay while the next page loads,
 * and when that page cannot be read.
 */
export function usePaged<T>(space: Space, query: ReadOf<T[]>) {
  const key = JSON.stringify(query);
  const [state, set] = useState<{ key: string; depth: number; previous?: T[] }>({ key, depth: 1 });
  // Another question starts from its first page.
  const page = state.key === key ? state : { key, depth: 1, previous: undefined };
  const { data, loading, error, denied, hasMore, asOf } = useRead(space, query, page.depth);
  const rows = data ?? (loading || (error && !denied) ? page.previous : undefined);
  const paging = loading && page.previous !== undefined;
  return {
    rows,
    loading: loading && !paging,
    paging,
    error,
    hasMore: paging || (!!hasMore && !error),
    asOf,
    more: () => {
      if (!loading) set({ key, depth: page.depth + 1, previous: data });
    },
  };
}
export function Pages<T>({
  space,
  query,
  children,
  label,
  empty,
}: {
  space: Space;
  query: ReadOf<T[]>;
  children: (row: T) => ReactNode;
  label: string;
  /** What to say when there is nothing. */
  empty?: ReactNode;
}) {
  const { rows, loading, paging, error, hasMore, more } = usePaged(space, query);
  return (
    <>
      {error && <ReadError space={space} name={label} error={error} />}
      {rows?.map(children)}
      {loading && !paging ? (
        <Loading as="rows" rows={3}>{`Loading ${label}…`}</Loading>
      ) : paging || (hasMore && !error) ? (
        // Web Awesome blocks activation while loading. Native disabled would drop focus.
        <wa-button loading={paging} aria-disabled={paging ? 'true' : undefined} onClick={more}>
          More {label}
        </wa-button>
      ) : !error && !rows?.length ? (
        (empty ?? <small className="row">No {label}</small>)
      ) : null}
    </>
  );
}
