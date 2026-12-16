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
  const [depth, setDepth] = useState(1);
  const { data, loading, error, hasMore } = useRead(space, query, depth);
  return (
    <>
      <ReadError space={space} name={label} error={error} />
      {data?.map(children)}
      {loading ? (
        <Loading />
      ) : hasMore && !error ? (
        <wa-button onClick={() => setDepth(depth + 1)}>More {label}</wa-button>
      ) : !error && !data?.length ? (
        <small className="row">No {label}</small>
      ) : null}
    </>
  );
}
