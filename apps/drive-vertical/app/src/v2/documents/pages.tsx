import { useState, type ReactNode } from 'react';
import type { ReadOf } from '@substrat-run/app-client';
import { unlessLost, useReads, type Result, type Space } from '../data';
import { Loading, ReadError } from '../ui';

/**
 * A paged read, live, as deep as has been asked for. The rows already read stay while the next page loads,
 * and when that page cannot be read. Not those of this browser's copy, once it was taken away. Without `ask` there is nothing to read.
 */
export function usePaged<T>(space: Space, query: ReadOf<T[]>, ask = true) {
  const key = JSON.stringify(query);
  const [state, set] = useState<{ key: string; depth: number; previous?: Result<T[]> }>({ key, depth: 1 });
  // Another question starts from its first page.
  const page = state.key === key ? state : { key, depth: 1, previous: undefined };
  const result: Result<T[]> = useReads(ask ? [space] : [], query, page.depth)[0] ?? { space, loading: false };
  const { data, loading, error, denied, hasMore, asOf } = result;
  const before = page.previous && unlessLost(page.previous);
  const shown = data === undefined && (loading || (error && !denied)) ? before : result;
  const rows = shown?.data;
  const paging = loading && before?.data !== undefined;
  return {
    rows,
    loading: loading && !paging,
    paging,
    error,
    hasMore: paging || (!!hasMore && !error),
    asOf,
    /** As `Result.cached`, for the rows. */
    cached: shown?.cached,
    more: () => {
      if (!loading) set({ key, depth: page.depth + 1, previous: result });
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
